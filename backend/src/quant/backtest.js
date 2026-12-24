// Walk-forward backtest engine (out-of-sample, regime-gated, cost-aware)
// plus the equity-curve helpers used to report/chart its results:
// equityAtOrBefore (binary-search lookup on the sparse curve) and
// bootstrapEquityBand (resampled percentile risk band). Moved verbatim
// from src/App.jsx.
import {
  zscore, activeMaskAt, applyFilterMultipliers,
  ensembleSignal, lowVolSignal, near52wHighSignal, sectorMomentumSignal,
  qualityFilter, turnoverLiquidityMask, stockVols, estimateBetas,
} from "./signals.js";
import { regimeScale, computeTrendGate } from "./regime.js";
import { buildTopNWeights } from "./portfolioWeights.js";
import { mkRng } from "./random.js";

// Same rationale as regime.js: periodic yield inside the long walk-forward
// loop, harmless (and mildly useful) on the backend event loop.
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Cross-sectional Pearson correlation (Information Coefficient) between a
// past factor vector and subsequent realized stock returns over [startD, endD].
function crossSectionalIC(factor, rets, startD, endD, activeMask) {
  const xs = [], ys = [];
  for (let i = 0; i < factor.length; i++) {
    if (activeMask && !activeMask[i]) continue;
    if (!Number.isFinite(factor[i])) continue;
    let cumLog = 0, valid = 0;
    for (let d = startD; d <= endD; d++) {
      if (Number.isFinite(rets[i][d])) { cumLog += rets[i][d]; valid++; }
    }
    if (valid < 2) continue;
    xs.push(factor[i]);
    ys.push(Math.exp(cumLog) - 1);
  }
  if (xs.length < 5) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0, vx = 0, vy = 0;
  for (let k = 0; k < xs.length; k++) {
    const dx = xs[k] - mx, dy = ys[k] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom > 1e-12 ? Math.max(-1, Math.min(1, cov / denom)) : 0;
}

// Convert base prior weights + trailing EWMA factor ICs into bounded adaptive
// factor weights. Strictly causal (only uses past realized periods) and
// shrunk toward the prior so noisy periods cannot whipsaw factor weights.
function adaptFactorWeights(baseWeights, emaIC) {
  const tilted = baseWeights.map((bw, k) => {
    const tilt = Math.exp(Math.max(-0.55, Math.min(0.55, emaIC[k] * 2.5)));
    return Math.max(0.05, bw * tilt);
  });
  const sum = tilted.reduce((a, b) => a + b, 0) || 1;
  return tilted.map(x => x / sum);
}

// Derive the 4-factor prior weights [lowVol, near52w, sectorMom, topo] from momBlend.
// At default momBlend=0.55 -> near52w ~55%, sector-neutral lowVol ~25%, sectorMom ~12%, topo ~8%.
function buildBaseFactorWeights(momBlend = 0.55) {
  const mb = Math.max(0, Math.min(0.80, Number.isFinite(momBlend) ? momBlend : 0.55));
  const trendBudget = Math.max(0.25, Math.min(0.80, 0.25 + mb * 0.78));
  const wNear52w = trendBudget * 0.82;
  const wSectorMom = trendBudget * 0.18;
  const rem = Math.max(0.15, 1 - trendBudget);
  const wLowVol = rem * 0.76;
  const wTopo = rem * 0.24;
  const sum = wLowVol + wNear52w + wSectorMom + wTopo;
  return [wLowVol / sum, wNear52w / sum, wSectorMom / sum, wTopo / sum];
}

function computeYearlyBreakdown(curve, dates) {
  if (!curve || curve.length < 3 || !dates || dates.length < 2) return [];
  const byYear = new Map();
  for (let i = 1; i < curve.length; i++) {
    const prev = curve[i - 1];
    const cur = curve[i];
    const dt = dates[cur.day + 1] || dates[cur.day];
    if (!dt || dt.length < 4) continue;
    const yr = dt.slice(0, 4);
    if (!byYear.has(yr)) {
      byYear.set(yr, { year: yr, startEq: prev.equity, endEq: cur.equity, startBen: prev.benchmark, endBen: cur.benchmark, peak: prev.equity, maxDD: 0, days: 0 });
    }
    const rec = byYear.get(yr);
    rec.endEq = cur.equity;
    rec.endBen = cur.benchmark;
    if (cur.equity > rec.peak) rec.peak = cur.equity;
    const dd = rec.peak > 0 ? ((cur.equity - rec.peak) / rec.peak) * 100 : 0;
    if (dd < rec.maxDD) rec.maxDD = dd;
    rec.days++;
  }
  return [...byYear.values()].map(r => {
    const stratRet = r.startEq > 0 ? (r.endEq / r.startEq - 1) * 100 : 0;
    const benRet = r.startBen > 0 ? (r.endBen / r.startBen - 1) * 100 : 0;
    return {
      year: r.year,
      stratRet: +stratRet.toFixed(2),
      benRet: +benRet.toFixed(2),
      alpha: +(stratRet - benRet).toFixed(2),
      maxDD: +r.maxDD.toFixed(2),
      days: r.days,
    };
  });
}

function computeSplitHalfMetrics(curve, daily, dates) {
  if (!curve || curve.length < 20 || !daily || daily.length < 16) return [];
  const mid = Math.floor(daily.length / 2);
  const slices = [
    { label: "H1 (First Half)", sIdx: 0, eIdx: mid },
    { label: "H2 (Second Half)", sIdx: mid, eIdx: daily.length },
  ];
  return slices.map(({ label, sIdx, eIdx }) => {
    const sub = daily.slice(sIdx, eIdx);
    const n = sub.length || 1;
    const cStart = curve[sIdx];
    const cEnd = curve[eIdx];
    const stratRet = cStart && cEnd && cStart.equity > 0 ? (cEnd.equity / cStart.equity - 1) * 100 : 0;
    const benRet = cStart && cEnd && cStart.benchmark > 0 ? (cEnd.benchmark / cStart.benchmark - 1) * 100 : 0;
    const mu = sub.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(sub.reduce((a, b) => a + (b - mu) ** 2, 0) / n) || 1e-9;
    const annR = Math.pow(Math.max(1e-6, (cEnd?.equity || 1) / (cStart?.equity || 1)), 252 / n) - 1;
    const annV = sd * Math.sqrt(252);
    const sharpe = Number.isFinite(annR / annV) ? +(annR / annV).toFixed(2) : 0;
    let peak = cStart?.equity || 1, maxDD = 0;
    for (let k = sIdx + 1; k <= eIdx && k < curve.length; k++) {
      const e = curve[k].equity;
      if (e > peak) peak = e;
      const dd = peak > 0 ? ((e - peak) / peak) * 100 : 0;
      if (dd < maxDD) maxDD = dd;
    }
    const startDate = dates?.[curve[sIdx + 1]?.day + 1] || dates?.[curve[sIdx + 1]?.day] || null;
    const endDate = dates?.[cEnd?.day + 1] || dates?.[cEnd?.day] || null;
    return {
      label,
      startDate,
      endDate,
      stratRet: +stratRet.toFixed(2),
      benRet: +benRet.toFixed(2),
      alpha: +(stratRet - benRet).toFixed(2),
      sharpe,
      maxDD: +maxDD.toFixed(2),
      days: n,
    };
  });
}

async function walkForward(
  rets, sectors, nSectors, regimeMap,
  win = 180, step = 60, emb = 60, dA = 0.15, dS = 8, txCost = 0.0045,
  momBlend = 0.55, crisisScale = 0.45, stressScale = 0.95, ddFloor = 0.25,
  stopLoss = 0.28, maxPos = 0.15, targetVol = 0.30,
  extraOpts = {}
) {
  const {
    benchmarkReturns = null,
    turnover = null,
    dates = null,
    topN = 18,
    trendMA = 50,
    bearFloor = 0.0,
    cashYield = 0.0,
  } = extraOpts || {};

  const nS = rets.length;
  const nD = rets[0]?.length || 0;
  // Equal-weight market return across actively listed tickers on each day
  const mRets = Array.from({ length: nD }, (_, t) => {
    let s = 0, cnt = 0;
    for (let i = 0; i < nS; i++) {
      if (Number.isFinite(rets[i][t])) { s += rets[i][t]; cnt++; }
    }
    return cnt > 0 ? s / cnt : 0;
  });

  // Use true NEPSE Index returns when available, falling back per-day to equal-weight
  const benchRets = Array.from({ length: nD }, (_, t) =>
    (benchmarkReturns && Number.isFinite(benchmarkReturns[t])) ? benchmarkReturns[t] : mRets[t]
  );

  // Strictly causal Dual-Momentum NEPSE Index trend gate (day d uses ONLY 0..d-1)
  const trendGate = computeTrendGate(benchRets, {
    maLen: trendMA,
    band: 0.015,
    confirmDays: 3,
    bearFloor,
  });

  const dailyCashRate = Math.max(0, Number.isFinite(cashYield) ? cashYield : 0) / 252;
  const effectiveStep = Math.max(10, Math.round(Number.isFinite(step) ? step : 60));

  let eq = 1, peak = 1, benEq = 1;
  const curve = [{ day: 0, equity: 1, dd: 0, benchmark: 1 }], daily = [], periods = [];
  let stepCount = 0;

  const baseFactorWeights = buildBaseFactorWeights(momBlend);
  const emaIC = [0, 0, 0, 0];
  let factorWeights = [...baseFactorWeights];
  let prevFactorSnap = null; // { day, lowVol, near52w, sectorMom, topo, activeMask }

  // Actual portfolio holdings carried across rebalances for true turnover & rank-buffer hysteresis
  let prevW = new Array(nS).fill(0);
  const eqHistory = [1];
  let totalTxCostSum = 0;

  let t = Math.max(20, win);
  while (t < nD - 2) {
    const te = t, ts = Math.max(0, te - win);

    // Strictly causal IC update using the previous period's realized returns [prevDay+1 .. te]
    if (prevFactorSnap && (te - prevFactorSnap.day) >= Math.max(10, Math.min(effectiveStep, Math.floor((emb || 20) / 2)))) {
      const startEval = prevFactorSnap.day + 1;
      const ic0 = crossSectionalIC(prevFactorSnap.lowVol, rets, startEval, te, prevFactorSnap.activeMask);
      const ic1 = crossSectionalIC(prevFactorSnap.near52w, rets, startEval, te, prevFactorSnap.activeMask);
      const ic2 = crossSectionalIC(prevFactorSnap.sectorMom, rets, startEval, te, prevFactorSnap.activeMask);
      const ic3 = crossSectionalIC(prevFactorSnap.topo, rets, startEval, te, prevFactorSnap.activeMask);
      const icDecay = 0.85;
      emaIC[0] = icDecay * emaIC[0] + (1 - icDecay) * ic0;
      emaIC[1] = icDecay * emaIC[1] + (1 - icDecay) * ic1;
      emaIC[2] = icDecay * emaIC[2] + (1 - icDecay) * ic2;
      emaIC[3] = icDecay * emaIC[3] + (1 - icDecay) * ic3;
      factorWeights = adaptFactorWeights(baseFactorWeights, emaIC);
    }

    // Active trend gate for the opening day (t + 1) of this rebalance period (strictly causal: uses benchRets[0..t])
    const periodTrendState = trendGate.states[t + 1] || "bull";
    const periodTrendScale = trendGate.scales[t + 1] ?? 1.0;

    const regime = regimeMap[te] || "calm";
    const mSlice = benchRets.slice(Math.max(0, te - 60), te);
    const downsideVol60 = Math.sqrt(mSlice.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (mSlice.length || 1)) * Math.sqrt(504);
    const trend20 = mSlice.slice(-20).reduce((a, b) => a + b, 0);

    let scale = regimeScale(regime, downsideVol60, targetVol, crisisScale, stressScale);
    scale *= periodTrendScale;

    // DD SHIELD — when Trend Gate is OFF (trendMA===0), provides full drawdown protection;
    // when Trend Gate is ON, stays gentle to avoid double-cutting exposure during bull recoveries.
    const rollingPeak = eqHistory.slice(-126).reduce((a, b) => (b > a ? b : a), eq);
    const rollingDD = rollingPeak > 0 ? (rollingPeak - eq) / rollingPeak : 0;
    let ddMult = 1.0;
    if (trendMA <= 0) {
      if      (rollingDD > ddFloor)        ddMult = 0.35;
      else if (rollingDD > ddFloor * 0.74) ddMult = 0.60;
      else if (rollingDD > ddFloor * 0.47) ddMult = 0.80;
    } else if (rollingDD > ddFloor) {
      ddMult = 0.65;
    }
    if (trend20 > 0.03 && ddMult < 1.0) ddMult = Math.min(1.0, ddMult + 0.25);
    scale *= ddMult;

    // DOWNSIDE VOL-SPIKE KILL SWITCH — only fires on severe downside selling spikes
    const recentSlice = mSlice.slice(-10);
    const recentDownVol = Math.sqrt(recentSlice.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (recentSlice.length || 1)) * Math.sqrt(504);
    const longDownVol = downsideVol60;
    if (longDownVol > 1e-6 && recentSlice.reduce((a, b) => a + b, 0) < -0.02) {
      if (recentDownVol > longDownVol * 2.0) scale *= 0.50;
    }
    scale = Math.max(0, Math.min(1.0, scale));

    const endD = Math.min(t + effectiveStep, nD);
    if (scale < 0.001) {
      const exitTurnover = prevW.reduce((a, x) => a + Math.abs(x), 0);
      const exitTc = exitTurnover * txCost;
      totalTxCostSum += exitTc;
      prevW.fill(0);
      let charged = false;
      let brokeEarly = false;
      for (let d = t + 1; d < endD; d++) {
        const tc = charged ? 0 : exitTc;
        charged = true;
        const netDay = dailyCashRate - tc;
        eq *= (1 + netDay);
        if (eq < 1e-6) eq = 1e-6;
        peak = Math.max(peak, eq);
        eqHistory.push(eq);
        benEq *= Math.exp(benchRets[d] || 0);
        curve.push({ day: d, equity: +eq.toFixed(4), dd: +(-(peak - eq) / peak * 100).toFixed(3), benchmark: +benEq.toFixed(4) });
        daily.push(netDay);

        // Causal next-day trend-gate check: after day `d` closes, check if tomorrow's gate flips back to bull
        if (d + 1 < nD && trendGate.states[d + 1] !== periodTrendState) {
          t = d;
          brokeEarly = true;
          break;
        }
      }
      if (!brokeEarly) {
        t = endD - 1;
        if (endD >= nD) break;
      }
    } else {
      const corrCache = {};
      const activeMask = activeMaskAt(rets, te, Math.min(60, win), 15);
      // Hard-floor tradeability mask (excludes bottom 15% illiquid scrips without mega-cap bias)
      const liquidMask = turnoverLiquidityMask(turnover, rets, te, activeMask, { lookback: 20, floorPct: 0.15 });
      const lowVol = lowVolSignal(rets, te, sectors, nSectors);
      const near52w = near52wHighSignal(rets, te, 252);
      const sectorMom = sectorMomentumSignal(rets, sectors, nSectors, te, 60);
      const topoSig = ensembleSignal(rets, te, dA, dS, corrCache);
      prevFactorSnap = { day: te, lowVol, near52w, sectorMom, topo: topoSig, activeMask: liquidMask };

      const [wLV, w52, wSM, wTopo] = factorWeights;
      const rawBlended = lowVol.map((lv, i) => lv * wLV + near52w[i] * w52 + sectorMom[i] * wSM + topoSig[i] * wTopo);
      const blended = zscore(rawBlended, liquidMask);

      // Monotonic tail-risk quality filter
      const quality = qualityFilter(rets, te, 40);
      const filtered = applyFilterMultipliers(blended, quality);

      const vols = stockVols(rets, Math.max(0, te - 60), te);
      const betas = estimateBetas(rets, benchRets, ts, te);
      const rawW = buildTopNWeights(filtered, sectors, vols, nSectors, {
        topN,
        holdBuffer: 2.0,
        prevW,
        maxPos,
        sectorCap: 0.35,
        betas,
        regime,
        activeMask: liquidMask,
      });
      const targetW = rawW.map(x => x * scale);

      // Turnover deadband (2.0%): skip tiny noisy rebalances on retained holdings to save NEPSE fees
      const DEADBAND = 0.02;
      const w = targetW.map((tw, i) => {
        if (tw > 0 && prevW[i] > 0 && Math.abs(tw - prevW[i]) < DEADBAND) {
          return Math.min(maxPos, prevW[i]);
        }
        return tw;
      });
      const wSum = w.reduce((a, b) => a + b, 0);
      if (wSum > scale + 1e-9 && wSum > 0) {
        const s = scale / wSum;
        for (let i = 0; i < nS; i++) w[i] *= s;
      }

      // True one-way rebalance turnover relative to drifted prior holdings
      let rebalanceTurnover = 0;
      for (let i = 0; i < nS; i++) rebalanceTurnover += Math.abs(w[i] - prevW[i]);
      const tcCharge = rebalanceTurnover * txCost;

      const activeW = [...w];
      const cumAssetMult = new Array(nS).fill(1);
      let totalPeriodTc = 0;
      let totalPeriodTurnover = 0;
      let turned = false;
      const periodStart = t;
      let periodGrossMult = 1;
      let lastD = t;

      // Adaptive downside-only intra-period vol trigger (only extreme crashes)
      const adaptiveIntraDownVolLimit = Math.max(targetVol * 1.9, longDownVol * 2.0, 0.34);

      let brokeEarly = false;
      for (let d = t + 1; d < endD; d++) {
        let gross = 0;
        let stopExitTurnover = 0;
        let investedW = 0;
        const postRetW = new Array(nS).fill(0);

        for (let i = 0; i < nS; i++) {
          const wi = activeW[i];
          if (wi === 0) continue;
          investedW += wi;
          const sRet = Number.isFinite(rets[i][d]) ? Math.exp(rets[i][d]) - 1 : 0;
          gross += wi * sRet;
          cumAssetMult[i] *= (1 + sRet);
          postRetW[i] = wi * (1 + sRet);
        }

        const cashFrac = Math.max(0, 1 - investedW);
        const cashIncome = cashFrac * dailyCashRate;

        const denom = Math.max(1e-9, 1 + gross + cashIncome);
        for (let i = 0; i < nS; i++) {
          if (activeW[i] === 0) continue;
          const drifted = postRetW[i] / denom;
          if ((cumAssetMult[i] - 1) < -stopLoss) {
            stopExitTurnover += Math.abs(drifted);
            activeW[i] = 0;
          } else {
            activeW[i] = drifted;
          }
        }

        const tcRebal = turned ? 0 : tcCharge;
        if (!turned) {
          turned = true;
          totalPeriodTurnover += rebalanceTurnover;
        }
        const tcStop = stopExitTurnover * txCost;
        totalPeriodTurnover += stopExitTurnover;
        const tc = tcRebal + tcStop;
        totalPeriodTc += tc;
        totalTxCostSum += tc;

        const netDay = gross + cashIncome - tc;
        eq *= (1 + netDay);
        if (eq < 1e-6) eq = 1e-6;
        peak = Math.max(peak, eq);
        eqHistory.push(eq);
        benEq *= Math.exp(benchRets[d] || 0);
        periodGrossMult *= (1 + gross + cashIncome);
        lastD = d;

        curve.push({ day: d, equity: +eq.toFixed(4), dd: +(-(peak - eq) / peak * 100).toFixed(3), benchmark: +benEq.toFixed(4) });
        daily.push(netDay);

        // Causal next-day rebalance triggers checked AFTER day d closes (for day d+1)
        const trendFlip = trendMA > 0 && d + 1 < nD && trendGate.states[d + 1] !== periodTrendState;
        const regimeFlip = regime === "calm" && regimeMap[d] === "crisis";
        const slice5 = benchRets.slice(Math.max(0, d - 4), d + 1);
        const slice5Sum = slice5.reduce((a, b) => a + b, 0);
        const intraDownVol = Math.sqrt(slice5.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (slice5.length || 1)) * Math.sqrt(504);
        const volBreak = slice5Sum < -0.04 && intraDownVol > adaptiveIntraDownVolLimit && regime !== "crisis";

        if (trendFlip || regimeFlip || volBreak) {
          t = d;
          brokeEarly = true;
          break;
        }
      }

      prevW = [...activeW];
      if (lastD > periodStart) {
        periods.push({
          startDay: periodStart,
          endDay: lastD,
          regime,
          trendState: periodTrendState,
          grossRet: +((periodGrossMult - 1) * 100).toFixed(3),
          turnoverFrac: +totalPeriodTurnover.toFixed(4),
          txCostFrac: +totalPeriodTc.toFixed(4),
        });
      }
      if (!brokeEarly) {
        t = endD - 1;
        if (endD >= nD) break;
      }
    }
    stepCount++;
    if (stepCount % 5 === 0) await sleep(0);
  }

  const n = daily.length || 1;
  const hits = daily.filter(r => r > 1e-7).length;
  const flats = daily.filter(r => Math.abs(r) <= 1e-7).length;
  const mu = daily.reduce((a, b) => a + b, 0) / n;
  const sg = Math.sqrt(daily.reduce((a, b) => a + (b - mu) ** 2, 0) / n) || 1e-9;
  const ar = Math.pow(eq, 252 / n) - 1;
  const av = sg * Math.sqrt(252);
  const mdd = Math.min(...curve.map(c => c.dd));
  const sortedDaily = [...daily].sort((a, b) => a - b);
  const cvarCut = Math.max(1, Math.floor(n * 0.05));
  const cvar = +(sortedDaily.slice(0, cvarCut).reduce((a, b) => a + b, 0) / cvarCut * 100).toFixed(2);
  const sharpe = Number.isFinite(ar / av) ? +(ar / av).toFixed(2) : 0;
  const calmar = Number.isFinite(ar / (Math.abs(mdd / 100) + 1e-9)) ? +(ar / (Math.abs(mdd / 100) + 1e-9)).toFixed(2) : 0;

  const yearlyBreakdown = computeYearlyBreakdown(curve, dates);
  const splitHalfMetrics = computeSplitHalfMetrics(curve, daily, dates);

  return {
    curve,
    periods,
    yearlyBreakdown,
    splitHalfMetrics,
    trendGate: {
      currentState: trendGate.currentState,
      currentScale: trendGate.currentScale,
      pctVsMA: trendGate.pctVsMA,
      switches: trendGate.switches,
      maLen: trendGate.maLen,
    },
    factorWeights: {
      lowVol: +factorWeights[0].toFixed(4),
      near52w: +factorWeights[1].toFixed(4),
      sectorMom: +factorWeights[2].toFixed(4),
      topo: +factorWeights[3].toFixed(4),
      emaIC: emaIC.map(x => +x.toFixed(4)),
    },
    m: {
      totRet: +((eq - 1) * 100).toFixed(2),
      benRet: +((benEq - 1) * 100).toFixed(2),
      annRet: +(ar * 100).toFixed(2),
      annVol: +(av * 100).toFixed(2),
      sharpe,
      maxDD: +mdd.toFixed(2),
      calmar,
      hitRate: +((hits / n) * 100).toFixed(1),
      flatRate: +((flats / n) * 100).toFixed(1),
      cvar5: cvar,
      txDrag: +(totalTxCostSum * 100).toFixed(2),
    },
  };
}


function equityAtOrBefore(curve, day) {
  let lo = 0, hi = curve.length - 1, ans = curve[0];
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (curve[mid].day <= day) { ans = curve[mid]; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
// Bootstrap percentile band from the REALIZED daily net returns underlying the
// actual curve (resampling with replacement — captures path/sequencing risk
// inherent to this return distribution, not a forward forecast).

function bootstrapEquityBand(curve, nSim = 200, seed = 41) {
  const rng = mkRng(seed);
  const n = curve.length;
  if (n < 30) return [];
  const rets = [];
  for (let i = 1; i < n; i++) {
    const r = Math.log(curve[i].equity / curve[i - 1].equity);
    if (isFinite(r)) rets.push(r);
  }
  if (rets.length < 10) return [];
  const sims = Array.from({ length: nSim }, () => {
    let v = 1;
    return Array.from({ length: rets.length }, () => { v *= Math.exp(rets[Math.floor(rng() * rets.length)]); return v; });
  });
  const step = Math.max(1, Math.floor(rets.length / 130));
  const bands = [];
  for (let d = 0; d < rets.length; d += step) {
    const vals = sims.map(s => s[d]).sort((a, b) => a - b);
    const pct = p => vals[Math.min(Math.floor(vals.length * p), vals.length - 1)];
    bands.push({ day: curve[d + 1].day, p10: pct(0.10), p25: pct(0.25), p50: pct(0.50), p75: pct(0.75), p90: pct(0.90) });
  }
  return bands;
}


export { walkForward, equityAtOrBefore, bootstrapEquityBand };
