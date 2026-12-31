// Market-regime detection: rolling topological-homology regime classifier
// (persistent homology β1 on the correlation graph), the position-size
// regime scaler, and the classical-MDS + density-field geometry used to
// render the "regime terrain" visualization. Moved verbatim from
// src/App.jsx — only the MDS/density functions (previously computed in the
// browser on every render) are new to this module's *location*, not their
// logic.
import { corrMatEWMA } from "./correlation.js";
import { EWMA_LAMBDA } from "../config/constants.js";

// Periodic yield inside long rolling-window loops — harmless on the backend
// event loop too (lets other requests interleave during a long computation).
// Same helper `rollingRegime` relied on when this ran in the browser.
const sleep = ms => new Promise(r => setTimeout(r, ms));

function computeHomology(C) {
  // C is a flat Float64Array (row-major n×n) from corrMatEWMA
  const n = Math.round(Math.sqrt(C.length));
  const edges=[];
  for(let i=0;i<n;i++) for(let j=i+1;j<n;j++) {
    const d = Math.sqrt(Math.max(0, 2*(1 - C[i*n+j])));
    edges.push({i,j,d});
  }
  edges.sort((a,b)=>a.d-b.d);
  const par=Array.from({length:n},(_,i)=>i),rnk=new Array(n).fill(0);
  const find=x=>par[x]===x?x:(par[x]=find(par[x]));
  const unite=(a,b)=>{a=find(a);b=find(b);if(a===b)return false;
    if(rnk[a]<rnk[b]){let t=a;a=b;b=t;}par[b]=a;if(rnk[a]===rnk[b])rnk[a]++;return true;};
  let ei=0,comps=n,cyc=0;
  return Array.from({length:41},(_,k)=>{
    const eps=k/20;
    while(ei<edges.length&&edges[ei].d<=eps){if(unite(edges[ei].i,edges[ei].j))comps--;else cyc++;ei++;}
    return{eps:+eps.toFixed(2),β0:comps,β1:cyc};
  });
}


function topoFeatures(C) {
  const n = Math.round(Math.sqrt(C.length));
  const h=computeHomology(C);
  const intEps = h.find(p=>p.β0<=1)?.eps ?? 2.0;
  const cycBirth = h.find(p=>p.β1>0)?.eps ?? 2.0;
  const clust = h[20]?.β0 ?? 1;
  // avgCorr: mean pairwise correlation. Rises during crises (stocks fall together).
  // Much more discriminative than intEps/cycBirth on large universes (200+ tickers).
  let s = 0, cnt = 0;
  for (let i = 0; i < n; i++) for (let j = i+1; j < n; j++) { s += C[i*n+j]; cnt++; }
  const avgCorr = cnt > 0 ? s / cnt : 0;
  return { intEps, cycBirth, clust, avgCorr };
}

// ADAPTIVE: rolling percentile regime classification — hybrid 4-feature classifier
// Features used:
//   1. intEps    — epsilon at which graph fully connects (lower = more correlated = crisis)
//   2. cycBirth  — epsilon at first cycle (lower = denser graph = crisis)
//   3. avgCorr   — mean pairwise correlation (higher = crisis; robust on large universes)
//   4. realisedVol — 20-day annualised vol of equal-weight market return (higher = stress/crisis)
//
// Crisis/stress detection uses a SCORING approach (0-4 points) rather than AND/OR logic,
// so partial signals still register and no single feature dominates.

async function rollingRegime(rets, win=180, step=20, dates=null) {
  const nD = rets[0]?.length || 0;
  // Pre-compute equal-weight market returns across active (listed) tickers only
  const mRets = Array.from({ length: nD }, (_, t) => {
    let s = 0, cnt = 0;
    for (let i = 0; i < rets.length; i++) {
      const v = rets[i][t];
      if (Number.isFinite(v)) { s += v; cnt++; }
    }
    return cnt > 0 ? s / cnt : 0;
  });

  // Readings every `step` sessions, plus one after the last close, so the live
  // regime is never up to step-1 sessions old. Nothing in the backtest uses the
  // extra one: it only applies from the session after the data ends.
  const evalDays = [];
  for (let t = win; t < nD; t += step) evalDays.push(t);
  if (nD > win) evalDays.push(nD);

  const features = [];
  for (const t of evalDays) {
    const C = corrMatEWMA(rets, t - win, t, EWMA_LAMBDA, dates);
    const topo = topoFeatures(C);
    // Realised total vol (for display) + downside semivariance vol (for risk gating)
    const volSlice = mRets.slice(Math.max(0, t - 20), t);
    const volMu = volSlice.reduce((a, b) => a + b, 0) / (volSlice.length || 1);
    const realisedVol = Math.sqrt(volSlice.reduce((a, x) => a + (x - volMu) ** 2, 0) / (volSlice.length || 1)) * Math.sqrt(252);
    // Scaled by sqrt(2) so symmetric distributions match total vol, while upside rallies score lower
    const downsideVol = Math.sqrt(volSlice.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (volSlice.length || 1)) * Math.sqrt(504);
    const trendSlice = mRets.slice(Math.max(0, t - 60), t);
    const trend60 = trendSlice.reduce((a, b) => a + b, 0);
    features.push({ day: t, ...topo, realisedVol, downsideVol, trend60 });
    if (features.length % 5 === 0) await sleep(0);
  }

  // Score each step against its own rolling 60-step historical percentiles (strictly causal)
  const raw = features.map((f, k) => {
    const lb = features.slice(Math.max(0, k - 60), k + 1);
    if (lb.length < 10) return { ...f, regime: "calm" };

    const pct = (arr, val) => {
      // Midpoint rank: the graph features sit on a 0.05 grid, so ties are common
      // and must not push a typical value to the top of its range.
      let below = 0, equal = 0;
      for (const x of arr) { if (x < val) below++; else if (x === val) equal++; }
      return (below + equal / 2) / arr.length;
    };

    // For crisis features: low intEps/cycBirth = bad, high avgCorr/downsideVol = bad
    const epsP    = pct(lb.map(x => x.intEps),      f.intEps);       // low = crisis
    const cycP    = pct(lb.map(x => x.cycBirth),    f.cycBirth);     // low = crisis
    const corrP   = pct(lb.map(x => x.avgCorr),     f.avgCorr);      // high = crisis
    const volP    = pct(lb.map(x => x.downsideVol), f.downsideVol);  // high downside vol = crisis

    const crisisScore =
      (epsP  < 0.15 ? 1 : 0) +
      (cycP  < 0.15 ? 1 : 0) +
      (corrP > 0.85 ? 2 : corrP > 0.75 ? 1 : 0) +
      (volP  > 0.85 ? 2 : volP  > 0.75 ? 1 : 0);
    const stressScore =
      (epsP  < 0.30 ? 1 : 0) +
      (cycP  < 0.30 ? 1 : 0) +
      (corrP > 0.70 ? 2 : corrP > 0.60 ? 1 : 0) +
      (volP  > 0.70 ? 2 : volP  > 0.60 ? 1 : 0);

    // Fragmented: intEps unusually HIGH (disconnected graph) AND avgCorr is LOW
    const isFragmented = epsP > 0.90 && corrP < 0.40;

    // Trend gate: broad bull rallies naturally raise pairwise correlation and
    // total volatility. Do not misclassify a confirmed uptrend (> +4% over 60d)
    // as stress/crisis unless downside volatility itself is extreme (> 90th pct).
    const isConfirmedUptrend = f.trend60 > 0.04 && volP <= 0.90;
    if (isConfirmedUptrend) {
      return { ...f, regime: isFragmented ? "fragmented" : "calm" };
    }

    if (crisisScore >= 4) return { ...f, regime: "crisis" };
    if (stressScore >= 3) return { ...f, regime: "stress" };
    if (isFragmented)     return { ...f, regime: "fragmented" };
    return { ...f, regime: "calm" };
  });

  // Strictly causal confirmation: entering crisis requires 2 consecutive
  // past/current crisis readings (raw[k-1] and raw[k]). A single-step spike
  // downgrades to stress rather than peeking ahead at raw[k+1]. The two readings
  // must be at least half a step apart: the extra final reading can fall a day or
  // two after a regular one, which would be the same spike counted twice.
  const series = [];
  let confirmed = "calm";
  for (let k = 0; k < raw.length; k++) {
    const cur = raw[k].regime;
    let j = k - 1;
    while (j >= 0 && raw[k].day - raw[j].day < step / 2) j--;
    const prevRaw = j >= 0 ? raw[j].regime : null;
    if (cur !== confirmed) {
      if (cur === "crisis" && prevRaw !== "crisis") {
        confirmed = "stress";
      } else {
        confirmed = cur;
      }
    }
    series.push({ ...raw[k], regime: confirmed });
  }
  return series;
}

function buildRegimeMap(regimeSeries, nD) {
  const map = new Array(nD).fill("calm");
  for (let k = 0; k < regimeSeries.length; k++) {
    const dayA = regimeSeries[k].day;
    const dayB = k+1 < regimeSeries.length ? regimeSeries[k+1].day : nD;
    for (let d = dayA; d < dayB; d++) map[d] = regimeSeries[k].regime;
  }
  return map;
}


function regimeScale(regime, riskVol = null, targetVol = 0.24, crisisScale = 0.3, stressScale = 0.9) {
  // Long-only cash-account cap at 1.0 (NEPSE has no automatic retail margin leverage);
  // vol-targeting scales exposure DOWN when downside-equivalent vol exceeds targetVol.
  const base = (riskVol != null && riskVol > 0) ? Math.min(1.0, targetVol / riskVol) : 1.0;
  if (regime === "crisis") return Math.min(1.0, base * crisisScale);
  if (regime === "stress") return Math.min(1.0, base * stressScale);
  if (regime === "fragmented") return Math.min(1.0, base * 1.0);
  return base;
}


function powerIterEig(B, n, iters = 50) {
  let v = new Float64Array(n);
  for (let i = 0; i < n; i++) v[i] = 1 + i * 1e-3; // deterministic, non-degenerate seed
  let norm0 = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1e-9;
  for (let i = 0; i < n; i++) v[i] /= norm0;
  for (let it = 0; it < iters; it++) {
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) { let s = 0; const off = i * n; for (let j = 0; j < n; j++) s += B[off + j] * v[j]; w[i] = s; }
    const norm = Math.sqrt(w.reduce((a, x) => a + x * x, 0)) || 1e-9;
    for (let i = 0; i < n; i++) v[i] = w[i] / norm;
  }
  const Bv = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; const off = i * n; for (let j = 0; j < n; j++) s += B[off + j] * v[j]; Bv[i] = s; }
  const lambda = v.reduce((a, x, i) => a + x * Bv[i], 0);
  return { vec: v, val: lambda };
}

function classicalMDS2D(corrFlat, n) {
  if (!n || n < 2) return Array.from({ length: n || 0 }, () => ({ x: 0.5, y: 0.5 }));
  // Same distance metric as computeHomology: d = sqrt(2(1-ρ))
  const D2 = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (i === j) { D2[i * n + j] = 0; continue; }
    const d = Math.sqrt(Math.max(0, 2 * (1 - corrFlat[i * n + j])));
    D2[i * n + j] = d * d;
  }
  const rowMean = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; const off = i * n; for (let j = 0; j < n; j++) s += D2[off + j]; rowMean[i] = s / n; }
  let grand = 0; for (let i = 0; i < n; i++) grand += rowMean[i]; grand /= n;
  const B = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) B[i * n + j] = -0.5 * (D2[i * n + j] - rowMean[i] - rowMean[j] + grand);
  const { vec: v1, val: l1 } = powerIterEig(B, n);
  const B2 = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) B2[i * n + j] = B[i * n + j] - l1 * v1[i] * v1[j];
  const { vec: v2, val: l2 } = powerIterEig(B2, n);
  const s1 = Math.sqrt(Math.max(0, l1)), s2 = Math.sqrt(Math.max(0, l2));
  const raw = Array.from({ length: n }, (_, i) => ({ x: v1[i] * s1, y: v2[i] * s2 }));
  const xs = raw.map(p => p.x), ys = raw.map(p => p.y);
  const xMin = Math.min(...xs), xMax = Math.max(...xs), yMin = Math.min(...ys), yMax = Math.max(...ys);
  const xR = (xMax - xMin) || 1, yR = (yMax - yMin) || 1;
  return raw.map(p => ({ x: (p.x - xMin) / xR, y: (p.y - yMin) / yR }));
}
// Gaussian-kernel density estimate of the point cloud over a coarse grid —
// rendered as discrete elevation bands (not a blurred gradient) for a terrain-map read.

function densityField(points, cols, rows, bandwidth = 0.11) {
  const grid = new Float64Array(cols * rows);
  for (let gy = 0; gy < rows; gy++) {
    const cy = (gy + 0.5) / rows;
    for (let gx = 0; gx < cols; gx++) {
      const cx = (gx + 0.5) / cols;
      let s = 0;
      for (let p = 0; p < points.length; p++) {
        const dx = points[p].x - cx, dy = points[p].y - cy;
        s += Math.exp(-(dx * dx + dy * dy) / (2 * bandwidth * bandwidth));
      }
      grid[gy * cols + gx] = s;
    }
  }
  let max = 0; for (let i = 0; i < grid.length; i++) if (grid[i] > max) max = grid[i];
  return { grid, max: max || 1 };
}

// Strictly causal Dual-Momentum NEPSE Index trend gate.
// For trading day `t`, uses ONLY index returns up to `t - 1` (cumulative level P[t]
// known at the prior close) versus its trailing `maLen`-day SMA with a +/- `band`
// deadband and `confirmDays` consecutive days outside the band to confirm switches.
// Also evaluates the live post-close state at index `nD` (for live target weights).
function computeTrendGate(benchmarkRets, { maLen = 50, band = 0.015, confirmDays = 3, bearFloor = 0.0 } = {}) {
  const nD = benchmarkRets?.length || 0;
  const safeBearFloor = Math.max(0, Math.min(1, Number.isFinite(bearFloor) ? bearFloor : 0));
  const safeBand = Math.max(0, Number.isFinite(band) ? band : 0.015);
  const safeConfirm = Math.max(1, Math.round(Number.isFinite(confirmDays) ? confirmDays : 3));
  const safeMA = Math.max(0, Math.round(Number.isFinite(maLen) ? maLen : 50));

  if (nD === 0 || safeMA <= 0) {
    return {
      scales: new Array(nD).fill(1.0),
      states: new Array(nD).fill("bull"),
      switches: 0,
      currentState: "bull",
      currentScale: 1.0,
      pctVsMA: 0,
      maLen: safeMA,
    };
  }

  // P[k] = index level after return k-1 (so P[0]=1, P[t] depends ONLY on benchmarkRets[0..t-1])
  const P = new Float64Array(nD + 1);
  P[0] = 1.0;
  for (let k = 1; k <= nD; k++) {
    const r = benchmarkRets[k - 1];
    P[k] = P[k - 1] * Math.exp(Number.isFinite(r) ? r : 0);
  }

  const scales = new Array(nD).fill(1.0);
  const states = new Array(nD).fill("bull");

  let state = "bull";
  let upStreak = 0;
  let downStreak = 0;
  let switches = 0;
  let runningSum = 0;
  let lastPctVsMA = 0;

  let prevState = state;
  // Evaluate k = 0..nD:
  //   k < nD gives the causal gate active during trading day `k` (using P[0..k]).
  //   k === nD gives the live post-close state after the final observed day `nD - 1`.
  for (let k = 0; k <= nD; k++) {
    if (k === nD) prevState = state;
    runningSum += P[k];
    if (k >= safeMA) {
      runningSum -= P[k - safeMA];
    }

    if (k >= safeMA - 1) {
      const sma = runningSum / safeMA;
      const level = P[k];
      const pct = sma > 0 ? (level / sma) - 1 : 0;
      lastPctVsMA = pct;

      if (level > sma * (1 + safeBand)) {
        upStreak++;
        downStreak = 0;
      } else if (level < sma * (1 - safeBand)) {
        downStreak++;
        upStreak = 0;
      } else {
        upStreak = 0;
        downStreak = 0;
      }

      if (state !== "bull" && upStreak >= safeConfirm) {
        state = "bull";
        switches++;
      } else if (state !== "bear" && downStreak >= safeConfirm) {
        state = "bear";
        switches++;
      }
    }

    if (k < nD) {
      states[k] = state;
      scales[k] = state === "bull" ? 1.0 : safeBearFloor;
    }
  }

  return {
    scales,
    states,
    switches,
    currentState: state,
    prevState,
    upStreak,
    downStreak,
    confirmDays: safeConfirm,
    currentScale: state === "bull" ? 1.0 : safeBearFloor,
    pctVsMA: +(lastPctVsMA * 100).toFixed(2),
    maLen: safeMA,
  };
}

export {
  computeHomology, topoFeatures, rollingRegime, buildRegimeMap, regimeScale,
  computeTrendGate, powerIterEig, classicalMDS2D, densityField,
};
