// Per-ticker signal construction: ensemble (topology-diffusion) signal,
// momentum/mean-reversion/short-term-reversion snapshots, and the
// quality/liquidity/low-cap eligibility filters. Moved verbatim from
// src/App.jsx.
import { corrMatEWMA, corrMatFromFlat, buildL, diffuse } from "./correlation.js";
import { EWMA_LAMBDA } from "../config/constants.js";

function zscore(scores, activeMask = null) {
  const valid = [];
  for (let i = 0; i < scores.length; i++) {
    if ((!activeMask || activeMask[i]) && Number.isFinite(scores[i])) valid.push(scores[i]);
  }
  if (valid.length === 0) return new Array(scores.length).fill(0);
  const mu = valid.reduce((a, b) => a + b, 0) / valid.length;
  const sd = Math.sqrt(valid.reduce((a, b) => a + (b - mu) ** 2, 0) / valid.length) || 1e-9;
  return scores.map((s, i) => ((!activeMask || activeMask[i]) && Number.isFinite(s)) ? (s - mu) / sd : 0);
}

// Identify tickers that are actually listed and trading by index `te`
// (at least `minObs` finite return observations in the lookback window).
function activeMaskAt(rets, te, lookback = 60, minObs = 15) {
  const ts = Math.max(0, te - lookback);
  return rets.map(r => {
    let cnt = 0;
    for (let t = ts; t < te; t++) {
      if (Number.isFinite(r[t])) cnt++;
    }
    return cnt >= Math.min(minObs, Math.max(1, te - ts));
  });
}

function ensembleSignal(rets, te, dA, dS, corrCache = null, dates = null) {
  const windows = [{ win: 10, w: 0.45 }, { win: 30, w: 0.35 }, { win: 90, w: 0.20 }];
  const nS = rets.length;
  const combined = new Array(nS).fill(0);
  for (const { win, w } of windows) {
    const ts = Math.max(0, te - win);
    if (te <= ts) continue;
    const cacheKey = `${ts}:${te}`;
    let C;
    if (corrCache && corrCache[cacheKey]) {
      C = corrCache[cacheKey];
    } else {
      C = corrMatEWMA(rets, ts, te, EWMA_LAMBDA, dates);
      if (corrCache) corrCache[cacheKey] = C;
    }
    const L = buildL(corrMatFromFlat(C, nS));
    const decay = EWMA_LAMBDA;
    const T = te - ts;
    const wts = Array.from({ length: T }, (_, t) => Math.pow(decay, T - 1 - t));
    const active = new Array(nS).fill(false);
    const rec = rets.map((row, idx) => {
      let wsum = 0, s = 0, cnt = 0;
      for (let t = 0; t < T; t++) {
        const x = row[ts + t];
        if (!Number.isFinite(x)) continue;
        wsum += wts[t];
        s += wts[t] * x;
        cnt++;
      }
      if (cnt >= 2 && wsum > 0) { active[idx] = true; return s / wsum; }
      return 0;
    });
    const dif = diffuse(rec, L, dA, dS);
    const sig = rec.map((r, i) => active[i] ? (r - dif[i]) : 0);
    const z = zscore(sig, active);
    for (let i = 0; i < nS; i++) combined[i] += z[i] * w;
  }
  return combined;
}

// Adaptive gradient quality filter: penalises tail volatility relative to the
// current cross-sectional median volatility (so thresholds auto-adjust if
// NEPSE shifts into a higher- or lower-vol regime) plus negative return skew.
function qualityFilter(rets, te, lookback = 40) {
  const ts = Math.max(0, te - lookback);
  const stats = rets.map(r => {
    const vals = [];
    for (let t = ts; t < te; t++) {
      if (Number.isFinite(r[t])) vals.push(r[t]);
    }
    if (vals.length < 5) return null;
    const mu = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mu) ** 2, 0) / vals.length) || 1e-9;
    const skew = vals.reduce((a, b) => a + ((b - mu) / sd) ** 3, 0) / vals.length;
    return { sd, skew };
  });

  const validSds = stats.filter(Boolean).map(s => s.sd).sort((a, b) => a - b);
  const medSd = validSds.length > 0 ? validSds[Math.floor(validSds.length / 2)] : 0.025;
  const hiVol1 = Math.max(0.045, medSd * 2.0);
  const hiVol2 = Math.max(0.075, medSd * 3.0);

  return stats.map(st => {
    if (!st) return 1.0;
    let q = 1.0;
    if (st.sd > hiVol1) q *= 0.7;
    if (st.sd > hiVol2) q *= 0.5;
    if (st.skew < -1.5) q *= 0.6;
    if (st.skew < -2.5) q *= 0.4;
    return q;
  });
}

// Apply positive filter multipliers m_i in [0, 1] to signed z-score signals
// WITHOUT sign inversion on negative z-scores. Shifting relative to the
// cross-sectional floor guarantees that a lower multiplier m_i ALWAYS reduces
// (or preserves at the floor) a stock's score, never boosts negative signals.
function applyFilterMultipliers(signals, multipliers) {
  if (!signals || signals.length === 0) return [];
  let floor = Infinity;
  for (let i = 0; i < signals.length; i++) {
    if (Number.isFinite(signals[i]) && signals[i] < floor) floor = signals[i];
  }
  if (!Number.isFinite(floor)) return signals.slice();
  return signals.map((s, i) => {
    if (!Number.isFinite(s)) return floor;
    const m = Math.max(0, Math.min(1, Number.isFinite(multipliers[i]) ? multipliers[i] : 1));
    return floor + (s - floor) * m;
  });
}

function stockVols(rets, s, e) {
  return rets.map(r => {
    const vals = [];
    for (let t = Math.max(0, s); t < e; t++) {
      if (Number.isFinite(r[t])) vals.push(r[t]);
    }
    if (vals.length < 2) return 0.02;
    const mu = vals.reduce((a, b) => a + b, 0) / vals.length;
    return Math.sqrt(vals.reduce((a, b) => a + (b - mu) ** 2, 0) / vals.length) || 1e-9;
  });
}

function estimateBetas(rets, marketRets, s, e) {
  const start = Math.max(0, s);
  return rets.map(r => {
    const xs = [], ms = [];
    for (let t = start; t < e; t++) {
      if (Number.isFinite(r[t]) && Number.isFinite(marketRets[t])) {
        xs.push(r[t]);
        ms.push(marketRets[t]);
      }
    }
    if (xs.length < 5) return 1.0;
    const muR = xs.reduce((a, b) => a + b, 0) / xs.length;
    const muM = ms.reduce((a, b) => a + b, 0) / ms.length;
    let cov = 0, varM = 0;
    for (let t = 0; t < xs.length; t++) {
      const dm = ms[t] - muM;
      cov += (xs[t] - muR) * dm;
      varM += dm * dm;
    }
    if (varM <= 1e-12) return 1.0;
    return Math.max(-2, Math.min(4, cov / varM));
  });
}

// Blended 60-day downside semideviation + 120-day volatility (inverted z-score).
// When `sectors` and `nSectors` are provided, z-scores within each sector so low-vol
// selects the lowest-downside-risk leaders across ALL sectors rather than only banks.
function lowVolSignal(rets, te, sectors = null, nSectors = 0) {
  const nS = rets.length;
  const active = new Array(nS).fill(false);
  const scores = new Array(nS).fill(0);
  const ts60 = Math.max(0, te - 60);
  const ts120 = Math.max(0, te - 120);

  for (let i = 0; i < nS; i++) {
    const r = rets[i];
    const vals120 = [];
    for (let t = ts120; t < te; t++) {
      if (Number.isFinite(r[t])) vals120.push(r[t]);
    }
    if (vals120.length < 20) continue;

    let dsSum = 0, dsCnt = 0;
    for (let t = ts60; t < te; t++) {
      const x = r[t];
      if (Number.isFinite(x)) {
        dsCnt++;
        if (x < 0) dsSum += x * x;
      }
    }
    const ds60 = dsCnt >= 10 ? Math.sqrt(dsSum / dsCnt) : 0.02;
    const mu120 = vals120.reduce((a, b) => a + b, 0) / vals120.length;
    const sd120 = Math.sqrt(vals120.reduce((a, b) => a + (b - mu120) ** 2, 0) / vals120.length) || 1e-9;

    active[i] = true;
    scores[i] = -(0.60 * ds60 + 0.40 * sd120);
  }

  const globalZ = zscore(scores, active);
  if (!sectors || !nSectors || nSectors < 2) return globalZ;

  // Sector-neutralize when sector has >= 3 active stocks; fall back to globalZ for tiny sectors
  const out = globalZ.slice();
  for (let sec = 0; sec < nSectors; sec++) {
    const idxs = [];
    for (let i = 0; i < nS; i++) {
      if (sectors[i] === sec && active[i]) idxs.push(i);
    }
    if (idxs.length < 3) continue;
    const mu = idxs.reduce((a, i) => a + scores[i], 0) / idxs.length;
    const sd = Math.sqrt(idxs.reduce((a, i) => a + (scores[i] - mu) ** 2, 0) / idxs.length) || 1e-9;
    for (const i of idxs) out[i] = (scores[i] - mu) / sd;
  }
  return zscore(out, active);
}

// Distance to trailing 52-week (252-day) high in log-price space (George & Hwang 2004).
// Empirically NEPSE's strongest cross-sectional anomaly across both H1 & H2 OOS halves.
function near52wHighSignal(rets, te, lookback = 252) {
  const nS = rets.length;
  const active = new Array(nS).fill(false);
  const scores = new Array(nS).fill(0);
  const ts = Math.max(0, te - lookback);

  for (let i = 0; i < nS; i++) {
    const r = rets[i];
    let cum = 0, peak = 0, cnt = 0;
    for (let t = ts; t < te; t++) {
      const x = r[t];
      if (Number.isFinite(x)) {
        cum += x;
        if (cum > peak) peak = cum;
        cnt++;
      }
    }
    if (cnt < 30) continue;
    active[i] = true;
    scores[i] = cum - peak; // <= 0; 0 means at trailing 52-week high
  }
  return zscore(scores, active);
}

// 60-day cross-sectional sector relative strength so capital rotates toward leading sectors.
function sectorMomentumSignal(rets, sectors, nSectors, te, lookback = 60) {
  const nS = rets.length;
  const ts = Math.max(0, te - lookback);
  const secSums = new Array(nSectors).fill(0);
  const secCnts = new Array(nSectors).fill(0);
  const stockActive = new Array(nS).fill(false);

  for (let i = 0; i < nS; i++) {
    const r = rets[i];
    let s = 0, cnt = 0;
    for (let t = ts; t < te; t++) {
      if (Number.isFinite(r[t])) { s += r[t]; cnt++; }
    }
    if (cnt >= 10) {
      stockActive[i] = true;
      const sec = sectors[i];
      if (sec >= 0 && sec < nSectors) {
        secSums[sec] += s;
        secCnts[sec]++;
      }
    }
  }

  const secAvg = secSums.map((s, k) => (secCnts[k] > 0 ? s / secCnts[k] : 0));
  const scores = new Array(nS).fill(0);
  for (let i = 0; i < nS; i++) {
    if (stockActive[i]) scores[i] = secAvg[sectors[i]] ?? 0;
  }
  return zscore(scores, stockActive);
}

// Hard-floor tradeability eligibility mask using 20-day median daily NPR turnover.
// Excludes only the bottom `floorPct` (default 15%) illiquid / zero-turnover scrips
// so orders remain fillable WITHOUT biasing alpha away from mid-cap winners toward
// overcrowded mega-caps. Falls back to `activeMask` when turnover CSV is absent.
function turnoverLiquidityMask(turnover, rets, te, activeMask, { lookback = 20, floorPct = 0.15 } = {}) {
  const am = activeMask || activeMaskAt(rets, te, 60, 15);
  const ts = Math.max(0, te - lookback);
  if (!turnover || turnover.length !== rets.length) {
    // Without turnover, a price that never moved in the whole window means a halted
    // stock. Left in, its zero volatility would rank it first on the low-vol factor.
    return am.map((ok, i) => ok && rets[i].slice(ts, te).some(r => Number.isFinite(r) && Math.abs(r) > 1e-7));
  }
  const medians = rets.map((r, i) => {
    if (!am[i]) return 0;
    const vals = [];
    for (let t = ts; t < te; t++) {
      if (Number.isFinite(r[t])) {
        const v = turnover[i][t];
        vals.push(Number.isFinite(v) && v > 0 ? v : 0);
      }
    }
    if (vals.length < 3) return 0;
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
  });

  const pos = medians.filter(v => v > 0).sort((a, b) => a - b);
  if (pos.length < 5) return am.slice();
  const floor = pos[Math.floor(pos.length * floorPct)] ?? 0;
  return am.map((ok, i) => ok && medians[i] > 0 && medians[i] >= floor);
}

// LIVE PORTFOLIO ONLY — NEVER call inside historical walkForward() to guarantee zero lookahead!
// Applies a bounded quality/value adjustment using current scraped Merolagani fundamentals
// (ROE, EPS, P/E, P/B). Missing data scores 0 (neutral).
function fundamentalQualityOverlay(tickers, fundamentals) {
  const nS = tickers.length;
  const adj = new Array(nS).fill(0);
  if (!fundamentals) return adj;
  const table = fundamentals.bySymbol || fundamentals.items || fundamentals;
  if (!table || typeof table !== "object") return adj;

  for (let i = 0; i < nS; i++) {
    const f = table[tickers[i]];
    if (!f || typeof f !== "object") continue;
    let score = 0;
    const { pe, eps, roe, pb } = f;

    if (Number.isFinite(eps)) {
      if (eps <= 0) score -= 0.45;
      else if (eps >= 15) score += 0.15;
    }
    if (Number.isFinite(roe)) {
      if (roe >= 15) score += 0.30;
      else if (roe >= 10) score += 0.15;
      else if (roe < 0) score -= 0.35;
    }
    if (Number.isFinite(pe)) {
      if (pe <= 0) score -= 0.30;
      else if (pe < 25) score += 0.25;
      else if (pe < 38) score += 0.10;
      else if (pe > 80) score -= 0.35;
      else if (pe > 55) score -= 0.15;
    }
    if (Number.isFinite(pb) && pb > 0) {
      if (pb < 3.0) score += 0.10;
      else if (pb > 10.0) score -= 0.15;
    }

    adj[i] = Math.max(-0.85, Math.min(0.85, score));
  }
  return adj;
}

export {
  zscore, activeMaskAt, applyFilterMultipliers,
  ensembleSignal, lowVolSignal, near52wHighSignal, sectorMomentumSignal,
  qualityFilter, turnoverLiquidityMask,
  fundamentalQualityOverlay, stockVols, estimateBetas,
};
