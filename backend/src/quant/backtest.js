// Walk-forward backtest engine (causal signals, regime-gated, cost & CGT aware;
// subperiod splits measure stability under shared parameters, not pure OOS proof)
// plus the equity-curve helpers used to report/chart its results:
// equityAtOrBefore (binary-search lookup on the sparse curve) and
// bootstrapEquityBand (resampled percentile risk band). Moved verbatim
// from src/App.jsx.
import {
  zscore, activeMaskAt, applyFilterMultipliers,
  ensembleSignal, lowVolSignal, near52wHighSignal, sectorMomentumSignal,
  qualityFilter, turnoverLiquidityMask, stockVols, estimateBetas,
} from "./signals.js";
import { corrMatEWMA } from "./correlation.js";
import { regimeScale, computeTrendGate } from "./regime.js";
import { buildTopNWeights } from "./portfolioWeights.js";
import { mkRng } from "./random.js";
import { EWMA_LAMBDA, getCgtRates, RISK_FREE_RATE } from "../config/constants.js";

// Same rationale as regime.js: periodic yield inside the long walk-forward
// loop, harmless (and mildly useful) on the backend event loop.
const sleep = ms => new Promise(r => setTimeout(r, ms));

function _averageRanks(arr) {
  const n = arr.length;
  const order = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Float64Array(n);
  let k = 0;
  while (k < n) {
    let j = k;
    while (j + 1 < n && order[j + 1].v === order[k].v) j++;
    const avg = (k + j) / 2;
    for (let m = k; m <= j; m++) ranks[order[m].i] = avg;
    k = j + 1;
  }
  return ranks;
}

// Cross-sectional Spearman Rank Information Coefficient between a past factor
// vector and subsequent realized stock returns over [startD, endD].
// Rank correlation prevents single NEPSE microcap spikes from hijacking IC weights.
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
  const n = xs.length;
  if (n < 5) return 0;
  const rx = _averageRanks(xs);
  const ry = _averageRanks(ys);
  const mx = (n - 1) / 2;
  let cov = 0, vx = 0, vy = 0;
  for (let k = 0; k < n; k++) {
    const dx = rx[k] - mx, dy = ry[k] - mx;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom > 1e-12 ? Math.max(-1, Math.min(1, cov / denom)) : 0;
}

// Convert base prior weights + trailing EWMA Spearman Rank ICs into bounded
// strictly causal adaptive factor weights (shrunk toward prior for stability).
function adaptFactorWeights(baseWeights, emaIC) {
  const tilted = baseWeights.map((bw, k) => {
    const ic = Number.isFinite(emaIC[k]) ? emaIC[k] : 0;
    const tilt = Math.exp(Math.max(-0.55, Math.min(0.55, ic * 2.5)));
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
    { label: "H1 (Subperiod 1)", sIdx: 0, eIdx: mid },
    { label: "H2 (Subperiod 2)", sIdx: mid, eIdx: daily.length },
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
    const sharpe = Number.isFinite((annR - RISK_FREE_RATE) / annV) ? +((annR - RISK_FREE_RATE) / annV).toFixed(2) : 0;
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

function _isLongTermHold(entryDay, sellDay, dates) {
  if (dates && dates[entryDay + 1] && dates[sellDay + 1]) {
    const t0 = Date.parse(dates[entryDay + 1]);
    const t1 = Date.parse(dates[sellDay + 1]);
    if (Number.isFinite(t0) && Number.isFinite(t1)) {
      return (t1 - t0) > 365 * 86400000;
    }
  }
  return (sellDay - entryDay) > 252;
}

function _realizeSellCgt(soldW, cumP, waccP, entryDay, sellDay, dates) {
  if (soldW <= 1e-9 || cumP <= 0 || waccP <= 0) return 0;
  const gainFrac = soldW * ((cumP - waccP) / cumP);
  if (gainFrac <= 0) return 0;
  const sellDate = dates?.[sellDay + 1] || dates?.[sellDay] || null;
  const rates = getCgtRates(sellDate, "individual");
  const rate = _isLongTermHold(entryDay, sellDay, dates) ? rates.longTerm : rates.shortTerm;
  return gainFrac * rate;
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
  const mRets = Array.from({ length: nD }, (_, t) => {
    let s = 0, cnt = 0;
    for (let i = 0; i < nS; i++) {
      if (Number.isFinite(rets[i][t])) { s += rets[i][t]; cnt++; }
    }
    return cnt > 0 ? s / cnt : 0;
  });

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
  let prevFactorSnap = null;

  // Actual portfolio holdings & WACC cost basis carried across rebalances (C9)
  let prevW = new Array(nS).fill(0);
  const cumPrice = new Array(nS).fill(1.0);
  const waccPrice = new Array(nS).fill(0.0);
  const entryDay = new Array(nS).fill(0);
  let prevRegime = null;
  let prevScale = 1.0;

  const eqHistory = [1];
  let totalTxCostSum = 0;
  let totalCgtSum = 0;

  let t = Math.max(20, win);
  while (t < nD - 2) {
    const te = t, ts = Math.max(0, te - win);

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

    const periodTrendState = trendGate.states[t + 1] || "bull";
    const periodTrendScale = trendGate.scales[t + 1] ?? 1.0;

    const regime = regimeMap[te] || "calm";
    const mSlice = benchRets.slice(Math.max(0, te - 60), te);
    const downsideVol60 = Math.sqrt(mSlice.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (mSlice.length || 1)) * Math.sqrt(504);
    const trend20 = mSlice.slice(-20).reduce((a, b) => a + b, 0);

    let scale = regimeScale(regime, downsideVol60, targetVol, crisisScale, stressScale);
    scale *= periodTrendScale;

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

    const recentSlice = mSlice.slice(-10);
    const recentDownVol = Math.sqrt(recentSlice.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (recentSlice.length || 1)) * Math.sqrt(504);
    const longDownVol = downsideVol60;
    if (longDownVol > 1e-6 && recentSlice.reduce((a, b) => a + b, 0) < -0.02) {
      if (recentDownVol > longDownVol * 2.0) scale *= 0.50;
    }
    scale = Math.max(0, Math.min(1.0, scale));

    const endD = Math.min(t + effectiveStep, nD);
    if (scale < 0.001) {
      let exitTurnover = 0;
      let exitCgt = 0;
      for (let i = 0; i < nS; i++) {
        if (prevW[i] > 1e-9) {
          exitTurnover += prevW[i];
          exitCgt += _realizeSellCgt(prevW[i], cumPrice[i], waccPrice[i], entryDay[i], t, dates);
          waccPrice[i] = 0;
        }
      }
      const exitTc = exitTurnover * txCost;
      totalTxCostSum += exitTc;
      totalCgtSum += exitCgt;
      prevW.fill(0);
      prevRegime = regime;
      prevScale = scale;

      let charged = false;
      let brokeEarly = false;
      const periodStart = t;
      let periodGrossMult = 1;
      let lastD = t;

      for (let d = t + 1; d < endD; d++) {
        // Keep cumPrice synced for all stocks while in cash
        for (let i = 0; i < nS; i++) {
          if (Number.isFinite(rets[i][d])) cumPrice[i] *= Math.exp(rets[i][d]);
        }
        const tc = charged ? 0 : exitTc;
        const cgtDay = charged ? 0 : exitCgt;
        charged = true;
        const netDay = dailyCashRate - tc - cgtDay;
        eq *= (1 + netDay);
        if (eq < 1e-6) eq = 1e-6;
        peak = Math.max(peak, eq);
        eqHistory.push(eq);
        benEq *= Math.exp(benchRets[d] || 0);
        periodGrossMult *= (1 + dailyCashRate);
        lastD = d;
        curve.push({ day: d, equity: +eq.toFixed(4), dd: +(-(peak - eq) / peak * 100).toFixed(3), benchmark: +benEq.toFixed(4) });
        daily.push(netDay);

        if (d + 1 < nD && trendGate.states[d + 1] !== periodTrendState) {
          t = d;
          brokeEarly = true;
          break;
        }
      }
      // M4: Record bear-exit periods so period table txCost & CGT match headline totals exactly
      if (lastD > periodStart) {
        periods.push({
          startDay: periodStart,
          endDay: lastD,
          regime,
          trendState: periodTrendState,
          grossRet: +((periodGrossMult - 1) * 100).toFixed(3),
          turnoverFrac: +exitTurnover.toFixed(4),
          txCostFrac: +exitTc.toFixed(6),
          cgtFrac: +exitCgt.toFixed(6),
        });
      }
      if (!brokeEarly) {
        t = endD - 1;
        if (endD >= nD) break;
      }
    } else {
      const corrCache = {};
      const activeMask = activeMaskAt(rets, te, Math.min(60, win), 15);
      const liquidMask = turnoverLiquidityMask(turnover, rets, te, activeMask, { lookback: 20, floorPct: 0.15 });
      const lowVol = lowVolSignal(rets, te, sectors, nSectors);
      const near52w = near52wHighSignal(rets, te, 252);
      const sectorMom = sectorMomentumSignal(rets, sectors, nSectors, te, 60);
      const topoSig = ensembleSignal(rets, te, dA, dS, corrCache, dates);
      prevFactorSnap = { day: te, lowVol, near52w, sectorMom, topo: topoSig, activeMask: liquidMask };

      const [wLV, w52, wSM, wTopo] = factorWeights;
      const rawBlended = lowVol.map((lv, i) => lv * wLV + near52w[i] * w52 + sectorMom[i] * wSM + topoSig[i] * wTopo);
      const blended = zscore(rawBlended, liquidMask);

      const quality = qualityFilter(rets, te, 40);
      const filtered = applyFilterMultipliers(blended, quality);

      const vols = stockVols(rets, Math.max(0, te - 60), te);
      const betas = estimateBetas(rets, benchRets, ts, te);
      const corr90Key = `${Math.max(0, te - 90)}:${te}`;
      const corrFlat = corrCache[corr90Key] || corrMatEWMA(rets, Math.max(0, te - 90), te, EWMA_LAMBDA, dates);
      const sectorCap = 0.35;
      const rawW = buildTopNWeights(filtered, sectors, vols, nSectors, {
        topN,
        holdBuffer: 2.0,
        prevW,
        maxPos,
        sectorCap,
        betas,
        regime,
        activeMask: liquidMask,
        corrFlat,
      });
      const targetW = rawW.map(x => x * scale);

      // M5: Proportional no-trade band bypassed on regime/exposure shifts, then re-enforce caps
      const bypassDeadband = (prevRegime !== null && regime !== prevRegime) || Math.abs(scale - prevScale) > 0.05;
      const w = targetW.map((tw, i) => {
        if (!bypassDeadband && tw > 0 && prevW[i] > 0) {
          const band = Math.min(0.01, tw * 0.20);
          if (Math.abs(tw - prevW[i]) < band) return Math.min(maxPos, prevW[i]);
        }
        return tw;
      });
      // Re-enforce sectorCap and gross scale cap after deadband
      const secSums = new Array(nSectors).fill(0);
      for (let i = 0; i < nS; i++) if (w[i] > 0) secSums[sectors[i]] += w[i];
      for (let sec = 0; sec < nSectors; sec++) {
        const cap = sectorCap * scale;
        if (secSums[sec] > cap + 1e-9) {
          const f = cap / secSums[sec];
          for (let i = 0; i < nS; i++) if (sectors[i] === sec) w[i] *= f;
        }
      }
      const wSum = w.reduce((a, b) => a + b, 0);
      if (wSum > scale + 1e-9 && wSum > 0) {
        const s = scale / wSum;
        for (let i = 0; i < nS; i++) w[i] *= s;
      }

      // Compute one-way rebalance turnover AND WACC-based sell CGT (C9)
      let rebalanceTurnover = 0;
      let rebalanceCgt = 0;
      for (let i = 0; i < nS; i++) {
        const dw = w[i] - prevW[i];
        rebalanceTurnover += Math.abs(dw);
        if (dw < -1e-9) {
          rebalanceCgt += _realizeSellCgt(-dw, cumPrice[i], waccPrice[i], entryDay[i], t, dates);
          if (w[i] <= 1e-9) waccPrice[i] = 0;
        } else if (dw > 1e-9) {
          if (prevW[i] <= 1e-9 || waccPrice[i] <= 0) {
            waccPrice[i] = cumPrice[i];
            entryDay[i] = t;
          } else {
            waccPrice[i] = (prevW[i] * waccPrice[i] + dw * cumPrice[i]) / w[i];
          }
        }
      }
      const tcCharge = rebalanceTurnover * txCost;
      prevRegime = regime;
      prevScale = scale;

      const activeW = [...w];
      const cumAssetMult = new Array(nS).fill(1);
      let totalPeriodTc = 0;
      let totalPeriodCgt = 0;
      let totalPeriodTurnover = 0;
      let turned = false;
      const periodStart = t;
      let periodGrossMult = 1;
      let lastD = t;

      const adaptiveIntraDownVolLimit = Math.max(targetVol * 1.9, longDownVol * 2.0, 0.34);

      let brokeEarly = false;
      for (let d = t + 1; d < endD; d++) {
        let gross = 0;
        let stopExitTurnover = 0;
        let stopExitCgt = 0;
        let investedW = 0;
        const postRetW = new Array(nS).fill(0);

        for (let i = 0; i < nS; i++) {
          const sRet = Number.isFinite(rets[i][d]) ? Math.exp(rets[i][d]) - 1 : 0;
          cumPrice[i] *= (1 + sRet);
          const wi = activeW[i];
          if (wi === 0) continue;
          investedW += wi;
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
            stopExitCgt += _realizeSellCgt(drifted, cumPrice[i], waccPrice[i], entryDay[i], d, dates);
            waccPrice[i] = 0;
            activeW[i] = 0;
          } else {
            activeW[i] = drifted;
          }
        }

        const tcRebal = turned ? 0 : tcCharge;
        const cgtRebal = turned ? 0 : rebalanceCgt;
        if (!turned) {
          turned = true;
          totalPeriodTurnover += rebalanceTurnover;
        }
        const tcStop = stopExitTurnover * txCost;
        totalPeriodTurnover += stopExitTurnover;
        const tc = tcRebal + tcStop;
        const cgtDay = cgtRebal + stopExitCgt;
        totalPeriodTc += tc;
        totalPeriodCgt += cgtDay;
        totalTxCostSum += tc;
        totalCgtSum += cgtDay;

        const netDay = gross + cashIncome - tc - cgtDay;
        eq *= (1 + netDay);
        if (eq < 1e-6) eq = 1e-6;
        peak = Math.max(peak, eq);
        eqHistory.push(eq);
        benEq *= Math.exp(benchRets[d] || 0);
        periodGrossMult *= (1 + gross + cashIncome);
        lastD = d;

        curve.push({ day: d, equity: +eq.toFixed(4), dd: +(-(peak - eq) / peak * 100).toFixed(3), benchmark: +benEq.toFixed(4) });
        daily.push(netDay);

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
          txCostFrac: +totalPeriodTc.toFixed(6),
          cgtFrac: +totalPeriodCgt.toFixed(6),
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
  // M7: Excess-return Sharpe (subtracting Nepal T-bill proxy) + explicit returnOverVol
  const returnOverVol = Number.isFinite(ar / av) ? +(ar / av).toFixed(2) : 0;
  const sharpe = Number.isFinite((ar - RISK_FREE_RATE) / av) ? +((ar - RISK_FREE_RATE) / av).toFixed(2) : 0;
  const calmar = Number.isFinite(ar / (Math.abs(mdd / 100) + 1e-9)) ? +(ar / (Math.abs(mdd / 100) + 1e-9)).toFixed(2) : 0;

  const yearlyBreakdown = computeYearlyBreakdown(curve, dates);
  const splitHalfMetrics = computeSplitHalfMetrics(curve, daily, dates);

  return {
    curve,
    periods,
    yearlyBreakdown,
    splitHalfMetrics,
    survivorshipBiasWarning:
      "Scraped stock universe reflects currently listed NEPSE equities (omitting historical delistings/mergers). " +
      "Treat backtest returns as survivorship-biased and subperiod splits as stability diagnostics, not pure OOS proof.",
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
      returnOverVol,
      riskFreeRate: +(RISK_FREE_RATE * 100).toFixed(2),
      maxDD: +mdd.toFixed(2),
      calmar,
      hitRate: +((hits / n) * 100).toFixed(1),
      flatRate: +((flats / n) * 100).toFixed(1),
      cvar5: cvar,
      txDrag: +(totalTxCostSum * 100).toFixed(2),
      cgtDrag: +(totalCgtSum * 100).toFixed(2),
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

// N4: Circular block bootstrap (blockSize=10 trading days) preserves NEPSE volatility clustering.
function bootstrapEquityBand(curve, nSim = 200, seed = 41, blockSize = 10) {
  const rng = mkRng(seed);
  const n = curve.length;
  if (n < 30) return [];
  const rets = [];
  for (let i = 1; i < n; i++) {
    const r = Math.log(curve[i].equity / curve[i - 1].equity);
    if (isFinite(r)) rets.push(r);
  }
  const m = rets.length;
  if (m < 10) return [];
  const bLen = Math.max(1, Math.min(blockSize, Math.floor(m / 3)));

  const sims = Array.from({ length: nSim }, () => {
    let v = 1;
    const path = new Array(m);
    let idx = 0;
    while (idx < m) {
      const start = Math.floor(rng() * m);
      for (let k = 0; k < bLen && idx < m; k++, idx++) {
        v *= Math.exp(rets[(start + k) % m]);
        path[idx] = v;
      }
    }
    return path;
  });

  const step = Math.max(1, Math.floor(m / 130));
  const bands = [];
  for (let d = 0; d < m; d += step) {
    const vals = sims.map(s => s[d]).sort((a, b) => a - b);
    const pct = p => vals[Math.min(Math.floor(vals.length * p), vals.length - 1)];
    bands.push({ day: curve[d + 1].day, p10: pct(0.10), p25: pct(0.25), p50: pct(0.50), p75: pct(0.75), p90: pct(0.90) });
  }
  return bands;
}


export { walkForward, equityAtOrBefore, bootstrapEquityBand };
