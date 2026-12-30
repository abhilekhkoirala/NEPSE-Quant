// Zero-Lookahead Live Out-of-Sample Paper-Trading Ledger & Signal IC Tracker
// ===========================================================================
// Runs once per NEPSE trading day (via GitHub Actions right after market close):
//   1. Marks yesterday's locked target portfolios (`topLeaders`, `peerCatchUp`,
//      `balanced`) to market against today's real NEPSE closes — applying NEPSE
//      0.45%/side fees, dated CGT (5.0% / 3.75%), and M3 lower-circuit locks.
//   2. Computes realized cross-sectional Spearman Rank IC between yesterday's
//      factor/signal scores and today's realized returns so signal health &
//      alpha decay are measured transparently over time.
//   3. Locks today's new target weights for tomorrow's session (idempotent on
//      duplicate runs for the same trading date).

import { NEPSE_15PCT_LIMIT_DATE, getCgtRates } from "../config/constants.js";
import { buildStockPicks } from "./stockPicker.js";

const LEDGER_VERSION = 1;
const MAX_STORED_ENTRIES = 500;

function _averageRanks(arr) {
  const n = arr.length;
  const order = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Float64Array(n);
  for (let k = 0; k < n; ) {
    let j = k;
    while (j + 1 < n && order[j + 1].v === order[k].v) j++;
    const avg = (k + j) / 2;
    for (let m = k; m <= j; m++) ranks[order[m].i] = avg;
    k = j + 1;
  }
  return ranks;
}

function computeSpearmanIC(scoresByTicker, returnsByTicker) {
  if (!scoresByTicker || !returnsByTicker) return null;
  const xs = [];
  const ys = [];
  for (const [t, s] of Object.entries(scoresByTicker)) {
    const r = returnsByTicker[t];
    if (Number.isFinite(s) && Number.isFinite(r)) {
      xs.push(s);
      ys.push(r);
    }
  }
  const n = xs.length;
  if (n < 8) return null;
  const rx = _averageRanks(xs);
  const ry = _averageRanks(ys);
  const mx = (n - 1) / 2;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - mx;
    const dy = ry[i] - mx;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  const denom = Math.sqrt(vx * vy);
  return denom > 1e-12 ? +Math.max(-1, Math.min(1, cov / denom)).toFixed(4) : 0;
}

function _isLowerCircuitLockedSimple(simpleRet, tradeDate) {
  if (!Number.isFinite(simpleRet)) return false;
  const limit = (tradeDate && tradeDate >= NEPSE_15PCT_LIMIT_DATE) ? 0.15 : 0.10;
  return simpleRet <= -(limit * 0.95);
}

function _isLongTerm(entryDate, sellDate) {
  const t0 = Date.parse(entryDate || "");
  const t1 = Date.parse(sellDate || "");
  return Number.isFinite(t0) && Number.isFinite(t1) && (t1 - t0) > 365 * 86400000;
}

function _initPortfolioState(initialWeights, pricesByTicker, dateStr) {
  const positions = {};
  for (const [t, w] of Object.entries(initialWeights || {})) {
    if (w > 1e-5) {
      positions[t] = {
        weight: +w.toFixed(6),
        wacc: Number.isFinite(pricesByTicker?.[t]) && pricesByTicker[t] > 0 ? pricesByTicker[t] : 100,
        entryDate: dateStr,
      };
    }
  }
  return {
    equity: 1.0,
    peak: 1.0,
    maxDD: 0.0,
    txDrag: 0.0,
    cgtDrag: 0.0,
    circuitLocks: 0,
    positions,
  };
}

// Mark yesterday's locked `prevState.positions` to market on `tradeDate`, then
// rebalance into `nextTargetWeights` while respecting NEPSE fees, CGT, and M3 lower-circuit lock.
function stepPaperPortfolio(
  prevState,
  nextTargetWeights,
  returnsByTicker,
  pricesByTicker,
  tradeDate,
  { txCost = 0.0045, lowerCircuitExitLock = true } = {}
) {
  const held = prevState.positions || {};
  let gross = 0;
  const postW = {};

  for (const [t, pos] of Object.entries(held)) {
    const wi = pos.weight || 0;
    if (wi <= 1e-9) continue;
    const r = Number.isFinite(returnsByTicker[t]) ? returnsByTicker[t] : 0;
    gross += wi * r;
    postW[t] = wi * (1 + r);
  }

  const denom = Math.max(1e-9, 1 + gross);
  const drifted = {};
  for (const [t, pw] of Object.entries(postW)) {
    drifted[t] = pw / denom;
  }

  // Rebalance drifted holdings toward nextTargetWeights at today's close (respecting lower-circuit lock on sells)
  const allTickers = new Set([...Object.keys(drifted), ...Object.keys(nextTargetWeights || {})]);
  const nextPositions = {};
  let turnover = 0;
  let cgtFrac = 0;
  let circuitLocks = 0;
  const cgtRates = getCgtRates(tradeDate, "individual");

  // First pass: check lower-circuit locked sells so we never exceed 100% gross exposure
  const planned = {};
  let lockedExtra = 0;
  for (const t of allTickers) {
    const curW = drifted[t] || 0;
    const tgtW = (nextTargetWeights?.[t] ?? 0) > 1e-5 ? nextTargetWeights[t] : 0;
    const r = returnsByTicker[t];
    if (lowerCircuitExitLock && tgtW < curW - 1e-5 && _isLowerCircuitLockedSimple(r, tradeDate)) {
      planned[t] = curW;
      lockedExtra += curW - tgtW;
      circuitLocks++;
    } else {
      planned[t] = tgtW;
    }
  }

  if (lockedExtra > 0) {
    const grossPlan = Object.values(planned).reduce((a, b) => a + b, 0);
    if (grossPlan > 1.0 + 1e-9) {
      let buySum = 0;
      for (const t of allTickers) {
        const curW = drifted[t] || 0;
        if (planned[t] > curW + 1e-9) buySum += planned[t] - curW;
      }
      if (buySum > 1e-9) {
        const cutFrac = Math.min(1.0, (grossPlan - 1.0) / buySum);
        for (const t of allTickers) {
          const curW = drifted[t] || 0;
          if (planned[t] > curW + 1e-9) {
            planned[t] -= (planned[t] - curW) * cutFrac;
          }
        }
      }
    }
  }

  for (const t of allTickers) {
    const curW = drifted[t] || 0;
    const newW = planned[t] || 0;
    const dw = newW - curW;
    turnover += Math.abs(dw);
    const oldPos = held[t];
    const px = Number.isFinite(pricesByTicker?.[t]) && pricesByTicker[t] > 0
      ? pricesByTicker[t]
      : (oldPos?.wacc || 100) * (1 + (Number.isFinite(returnsByTicker[t]) ? returnsByTicker[t] : 0));

    if (dw < -1e-6 && oldPos && oldPos.wacc > 0 && px > oldPos.wacc) {
      const gainFrac = (-dw) * ((px - oldPos.wacc) / px);
      const rate = _isLongTerm(oldPos.entryDate, tradeDate) ? cgtRates.longTerm : cgtRates.shortTerm;
      cgtFrac += gainFrac * rate;
    }

    if (newW > 1e-5) {
      if (!oldPos || curW <= 1e-6 || oldPos.wacc <= 0) {
        nextPositions[t] = { weight: +newW.toFixed(6), wacc: +px.toFixed(4), entryDate: tradeDate };
      } else if (dw > 1e-6) {
        const newWacc = (curW * oldPos.wacc + dw * px) / newW;
        nextPositions[t] = { weight: +newW.toFixed(6), wacc: +newWacc.toFixed(4), entryDate: oldPos.entryDate };
      } else {
        nextPositions[t] = { weight: +newW.toFixed(6), wacc: oldPos.wacc, entryDate: oldPos.entryDate };
      }
    }
  }

  const tcFrac = turnover * txCost;
  const netRet = gross - tcFrac - cgtFrac;
  const nextEq = Math.max(1e-6, prevState.equity * (1 + netRet));
  const nextPeak = Math.max(prevState.peak || 1.0, nextEq);
  const dd = nextPeak > 0 ? ((nextEq - nextPeak) / nextPeak) * 100 : 0;
  const nextMaxDD = Math.min(prevState.maxDD || 0, dd);

  return {
    state: {
      equity: +nextEq.toFixed(6),
      peak: +nextPeak.toFixed(6),
      maxDD: +nextMaxDD.toFixed(2),
      txDrag: +(prevState.txDrag + tcFrac * 100).toFixed(3),
      cgtDrag: +(prevState.cgtDrag + cgtFrac * 100).toFixed(3),
      circuitLocks: (prevState.circuitLocks || 0) + circuitLocks,
      positions: nextPositions,
    },
    dailyRet: +netRet.toFixed(6),
    turnover: +turnover.toFixed(4),
  };
}

function _buildWeightsFromLive(result, picks) {
  const topLeaders = {};
  let sumL = 0;
  for (const d of result.signalData) {
    const w = d.fullBullWeight ?? 0;
    if (w > 1e-5) { topLeaders[d.ticker] = w; sumL += w; }
  }
  if (sumL > 0) {
    for (const t of Object.keys(topLeaders)) topLeaders[t] = +(topLeaders[t] / sumL).toFixed(6);
  }

  const peerCatchUp = {};
  const cu = picks.catchUp || [];
  if (cu.length > 0) {
    const ew = 1 / cu.length;
    for (const p of cu) peerCatchUp[p.ticker] = +ew.toFixed(6);
  }

  const balanced = {};
  for (const d of result.signalData) {
    if ((d.weight ?? 0) > 1e-5) balanced[d.ticker] = +d.weight.toFixed(6);
  }

  return { topLeaders, peerCatchUp, balanced };
}

function _buildPendingScores(result, picks) {
  const idxByTicker = Object.fromEntries(result.tickers.map((t, i) => [t, i]));
  const scores = { near52w: {}, lowVol: {}, peerLead20: {}, peerCatchUp: {}, topo: {}, catalysts: {} };
  for (const d of result.signalData) {
    const ti = idxByTicker[d.ticker];
    if (result.liquidMask && ti != null && !result.liquidMask[ti]) continue;
    if (d.factors) {
      if (Number.isFinite(d.factors.near52w)) scores.near52w[d.ticker] = d.factors.near52w;
      if (Number.isFinite(d.factors.lowVol)) scores.lowVol[d.ticker] = d.factors.lowVol;
      if (Number.isFinite(d.factors.topo)) scores.topo[d.ticker] = d.factors.topo;
    }
    const peer = picks.peerByTicker?.[d.ticker];
    if (peer?.peerAvg20d != null) scores.peerLead20[d.ticker] = peer.peerAvg20d;
    if (peer?.catchUpGap != null && peer.peerAvg20d > 0 && peer.own20d > -0.08) {
      scores.peerCatchUp[d.ticker] = peer.catchUpGap;
    }
    if (d.catalyst && Number.isFinite(d.catalyst.score)) {
      scores.catalysts[d.ticker] = d.catalyst.score;
    }
  }
  return scores;
}

function _summarizeRollingIC(entries, window = 20) {
  const slice = (entries || []).slice(-window);
  const keys = ["near52w", "lowVol", "peerLead20", "peerCatchUp", "topo", "catalysts"];
  const out = {};
  for (const k of keys) {
    const vals = slice.map(e => e.factorIC?.[k]).filter(Number.isFinite);
    if (vals.length === 0) {
      out[k] = { meanIC: null, hitRate: null, samples: 0 };
    } else {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const hits = vals.filter(v => v > 0).length / vals.length;
      out[k] = {
        meanIC: +mean.toFixed(4),
        hitRate: +(hits * 100).toFixed(1),
        samples: vals.length,
      };
    }
  }
  return out;
}

function updatePaperLedger(existingLedger, currentResult, opts = {}) {
  const asOfDate = currentResult.dates?.[currentResult.dates.length - 1];
  if (!asOfDate) {
    throw new Error("Cannot update paper ledger: missing asOfDate in pipeline result.");
  }

  const picks = buildStockPicks(currentResult);
  const pricesByTicker = Object.fromEntries(currentResult.tickers.map((t, i) => [t, currentResult.lastPrices?.[i] ?? null]));
  const lastIdx = currentResult.nD - 1;
  const returnsByTicker = {};
  for (let i = 0; i < currentResult.tickers.length; i++) {
    const lr = currentResult.returns[i]?.[lastIdx];
    if (Number.isFinite(lr)) returnsByTicker[currentResult.tickers[i]] = Math.exp(lr) - 1;
  }
  const benchLogRet = currentResult.benchmarkSeries?.[lastIdx];
  const benchRet = Number.isFinite(benchLogRet) ? Math.exp(benchLogRet) - 1 : 0;

  const nextTargets = _buildWeightsFromLive(currentResult, picks);
  const nextScores = _buildPendingScores(currentResult, picks);

  // Day 0 initialization (zero fabricated historical backfill)
  if (!existingLedger || !existingLedger.lastDate) {
    const portfolios = {
      topLeaders: _initPortfolioState(nextTargets.topLeaders, pricesByTicker, asOfDate),
      peerCatchUp: _initPortfolioState(nextTargets.peerCatchUp, pricesByTicker, asOfDate),
      balanced: _initPortfolioState(nextTargets.balanced, pricesByTicker, asOfDate),
    };
    const day0Entry = {
      date: asOfDate,
      regime: currentResult.lastRegime || "calm",
      trendState: currentResult.trendGateState?.currentState || "bull",
      combinedScale: currentResult.combinedScale ?? 0,
      equities: { topLeaders: 1.0, peerCatchUp: 1.0, balanced: 1.0, benchmark: 1.0 },
      dailyReturns: { topLeaders: 0, peerCatchUp: 0, balanced: 0, benchmark: 0 },
      factorIC: null,
      lockedTopLeaders: Object.keys(nextTargets.topLeaders).slice(0, 12),
      lockedPeerCatchUp: Object.keys(nextTargets.peerCatchUp),
    };
    const ledger = {
      version: LEDGER_VERSION,
      inceptionDate: asOfDate,
      lastDate: asOfDate,
      updatedAt: new Date().toISOString(),
      sessions: 0,
      benchmarkEquity: 1.0,
      portfolios,
      pendingScores: nextScores,
      rollingFactorIC: _summarizeRollingIC([]),
      entries: [day0Entry],
    };
    return { ledger, updated: true, reason: "initialized" };
  }

  // Strictly idempotent: skip if already recorded for asOfDate or older
  if (asOfDate <= existingLedger.lastDate) {
    return { ledger: existingLedger, updated: false, reason: "already_recorded" };
  }

  const stepLeaders = stepPaperPortfolio(existingLedger.portfolios.topLeaders, nextTargets.topLeaders, returnsByTicker, pricesByTicker, asOfDate, opts);
  const stepCatchUp = stepPaperPortfolio(existingLedger.portfolios.peerCatchUp, nextTargets.peerCatchUp, returnsByTicker, pricesByTicker, asOfDate, opts);
  const stepBalanced = stepPaperPortfolio(existingLedger.portfolios.balanced, nextTargets.balanced, returnsByTicker, pricesByTicker, asOfDate, opts);
  const nextBenchEq = +Math.max(1e-6, (existingLedger.benchmarkEquity || 1.0) * (1 + benchRet)).toFixed(6);

  const factorIC = {};
  for (const [k, scoreMap] of Object.entries(existingLedger.pendingScores || {})) {
    factorIC[k] = computeSpearmanIC(scoreMap, returnsByTicker);
  }

  const newEntry = {
    date: asOfDate,
    regime: currentResult.lastRegime || "calm",
    trendState: currentResult.trendGateState?.currentState || "bull",
    combinedScale: currentResult.combinedScale ?? 0,
    equities: {
      topLeaders: +stepLeaders.state.equity.toFixed(4),
      peerCatchUp: +stepCatchUp.state.equity.toFixed(4),
      balanced: +stepBalanced.state.equity.toFixed(4),
      benchmark: +nextBenchEq.toFixed(4),
    },
    dailyReturns: {
      topLeaders: +(stepLeaders.dailyRet * 100).toFixed(3),
      peerCatchUp: +(stepCatchUp.dailyRet * 100).toFixed(3),
      balanced: +(stepBalanced.dailyRet * 100).toFixed(3),
      benchmark: +(benchRet * 100).toFixed(3),
    },
    factorIC,
    lockedTopLeaders: Object.keys(nextTargets.topLeaders).slice(0, 12),
    lockedPeerCatchUp: Object.keys(nextTargets.peerCatchUp),
  };

  const entries = [...(existingLedger.entries || []), newEntry].slice(-MAX_STORED_ENTRIES);
  const ledger = {
    version: LEDGER_VERSION,
    inceptionDate: existingLedger.inceptionDate || entries[0].date,
    lastDate: asOfDate,
    updatedAt: new Date().toISOString(),
    sessions: (existingLedger.sessions || 0) + 1,
    benchmarkEquity: nextBenchEq,
    portfolios: {
      topLeaders: stepLeaders.state,
      peerCatchUp: stepCatchUp.state,
      balanced: stepBalanced.state,
    },
    pendingScores: nextScores,
    rollingFactorIC: _summarizeRollingIC(entries.slice(1), 20),
    entries,
  };
  return { ledger, updated: true, reason: "stepped" };
}

export {
  LEDGER_VERSION,
  computeSpearmanIC,
  stepPaperPortfolio,
  updatePaperLedger,
};
