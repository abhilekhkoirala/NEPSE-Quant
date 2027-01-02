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
//
// If the job missed one or more trading days, every missed session is marked to
// market first with the old holdings (no trades, because nobody ran the model),
// and only the latest session is rebalanced. New picks are bought at the same
// close they were computed from, so treat results as "filled at the close".

import { DEFAULT_PARAMS, NEPSE_15PCT_LIMIT_DATE, getCgtRates } from "../config/constants.js";
import { isIsoDate } from "../data/validate.js";
import { getStockPicks } from "./stockPicker.js";

// v2 (Dec 2026): session dates are the real NEPSE trading dates (v1 dates came
// from a scraper bug and were one calendar day late), Day-0 purchases pay the
// entry fee, and positions carry `lastPrice` so gaps in the price file are safe.
const LEDGER_VERSION = 2;

// The rules that decide how much the model (`balanced`) keeps in shares. When one
// changes, its record is closed into `modelHistory` and starts again at 1.0, so
// one figure never mixes two rules. The leaders and catch-up picks are always
// fully invested, so they carry on.
const MODEL_RULES = ["trendMA", "bearFloor", "crisisScale", "stressScale", "targetVol"];
const UNSTAMPED_RULES = { bearFloor: 0 }; // ledgers from before rules were stored went fully to cash
const MAX_STORED_ENTRIES = 500;
const DAY_MS = 86400000;

// A held stock missing from the price file is frozen, not sold. If it is still
// missing after this many sessions it is written out at its last known price.
const MAX_MISSING_SESSIONS = 20;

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

function _validPrice(p) {
  return Number.isFinite(p) && p > 0;
}

function _initPortfolioState(initialWeights, pricesByTicker, dateStr, txCost) {
  const positions = {};
  let invested = 0;
  for (const [t, w] of Object.entries(initialWeights || {})) {
    if (w > 1e-5) {
      const px = _validPrice(pricesByTicker?.[t]) ? pricesByTicker[t] : 100;
      positions[t] = { weight: +w.toFixed(6), wacc: px, lastPrice: px, entryDate: dateStr };
      invested += w;
    }
  }
  const entryFee = invested * txCost;
  return {
    equity: +(1 - entryFee).toFixed(6),
    peak: 1.0,
    maxDD: +(-entryFee * 100).toFixed(2),
    txDrag: +(entryFee * 100).toFixed(3),
    cgtDrag: 0.0,
    circuitLocks: 0,
    positions,
  };
}

// Mark yesterday's locked `prevState.positions` to market on `tradeDate`, then
// rebalance into `nextTargetWeights` while respecting NEPSE fees, CGT, and M3 lower-circuit lock.
// Pass `nextTargetWeights = null` to mark to market only (no trades, no fees).
// A holding whose ticker is absent from `pricesByTicker` cannot be traded that day.
function stepPaperPortfolio(
  prevState,
  nextTargetWeights,
  returnsByTicker,
  pricesByTicker,
  tradeDate,
  { txCost = 0.0045, lowerCircuitExitLock = true } = {}
) {
  const held = prevState.positions || {};
  const holdOnly = nextTargetWeights === null;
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
    if (holdOnly) {
      planned[t] = curW;
      continue;
    }
    const tgtW = (nextTargetWeights?.[t] ?? 0) > 1e-5 ? nextTargetWeights[t] : 0;
    const r = returnsByTicker[t];
    const missing = held[t] && !_validPrice(pricesByTicker?.[t]);
    if (missing && (held[t].missingSessions || 0) + 1 < MAX_MISSING_SESSIONS) {
      planned[t] = curW;
      if (tgtW < curW) lockedExtra += curW - tgtW;
      continue;
    }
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
    const hasPrice = _validPrice(pricesByTicker?.[t]);
    const px = hasPrice ? pricesByTicker[t] : (oldPos?.lastPrice || oldPos?.wacc || 100);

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
      nextPositions[t].lastPrice = +px.toFixed(4);
      if (!hasPrice) {
        nextPositions[t].missingSessions = (oldPos?.missingSessions || 0) + 1;
        nextPositions[t].missingSince = oldPos?.missingSince || prevState.markedDate || null;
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
      markedDate: tradeDate,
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

// v1 ledgers stamped every session one calendar day late and skipped the Day-0
// entry fee. Shift the dates back, and charge the fee if no session has been
// recorded since (later equity already compounds, so it is left alone).
function migrateLedger(ledger, { txCost = DEFAULT_PARAMS.txCost } = {}) {
  if (!ledger || (ledger.version || 1) >= 2) return ledger;
  const shift = d => {
    const ms = Date.parse(d || "");
    return Number.isFinite(ms) ? new Date(ms - DAY_MS).toISOString().slice(0, 10) : d;
  };
  const chargeEntry = (ledger.sessions || 0) === 0;
  const lastDate = shift(ledger.lastDate);
  const portfolios = {};
  for (const [name, p] of Object.entries(ledger.portfolios || {})) {
    const positions = {};
    let invested = 0;
    for (const [t, pos] of Object.entries(p.positions || {})) {
      positions[t] = { ...pos, entryDate: shift(pos.entryDate) };
      invested += pos.weight || 0;
    }
    const fee = chargeEntry ? invested * txCost : 0;
    portfolios[name] = {
      ...p,
      equity: +(p.equity * (1 - fee)).toFixed(6),
      maxDD: +Math.min(p.maxDD || 0, -fee * 100).toFixed(2),
      txDrag: +((p.txDrag || 0) + fee * 100).toFixed(3),
      markedDate: lastDate,
      positions,
    };
  }
  const entries = (ledger.entries || []).map(e => ({ ...e, date: shift(e.date) }));
  if (chargeEntry && entries.length === 1) {
    entries[0] = _withDay0Equities(entries[0], portfolios);
  }
  return { ...ledger, version: LEDGER_VERSION, inceptionDate: shift(ledger.inceptionDate), lastDate, portfolios, entries };
}

function _withDay0Equities(entry, portfolios) {
  const equities = { benchmark: 1.0 };
  const dailyReturns = { benchmark: 0 };
  for (const [name, p] of Object.entries(portfolios)) {
    equities[name] = +p.equity.toFixed(4);
    dailyReturns[name] = +((p.equity - 1) * 100).toFixed(3);
  }
  return { ...entry, equities, dailyReturns };
}

// Structural check used before stepping an existing ledger, so a damaged file
// is reported instead of being silently replaced by a new Day 0.
function isValidLedger(ledger) {
  if (!ledger || typeof ledger !== "object" || Array.isArray(ledger)) return false;
  if (!isIsoDate(ledger.lastDate) || !isIsoDate(ledger.inceptionDate)) return false;
  if (!Array.isArray(ledger.entries) || ledger.entries.length === 0) return false;
  if (!Number.isFinite(ledger.benchmarkEquity) || ledger.benchmarkEquity <= 0) return false;
  return ["topLeaders", "peerCatchUp", "balanced"].every(k => {
    const p = ledger.portfolios?.[k];
    return p && Number.isFinite(p.equity) && p.equity > 0 && p.positions && typeof p.positions === "object";
  });
}

// Simple returns for every ticker on return index `t`. A held ticker that was
// missing from earlier price files gets its whole gap return on the day it is back.
function _returnsAt(result, t, positions = {}) {
  const out = {};
  for (let i = 0; i < result.tickers.length; i++) {
    const row = result.returns[i];
    let lr = row?.[t];
    if (!Number.isFinite(lr)) continue;
    const since = positions[result.tickers[i]]?.missingSince;
    if (since) {
      for (let d = t - 1; d >= 0 && result.dates[d + 1] > since; d--) {
        if (Number.isFinite(row[d])) lr += row[d];
      }
    }
    out[result.tickers[i]] = Math.exp(lr) - 1;
  }
  return out;
}

// Closing prices after return index `t`, rebuilt from the latest price and returns.
function _pricesAt(result, t) {
  const out = {};
  for (let i = 0; i < result.tickers.length; i++) {
    const last = result.lastPrices?.[i];
    if (!_validPrice(last)) continue;
    let sum = 0;
    for (let d = result.nD - 1; d > t; d--) {
      const r = result.returns[i]?.[d];
      if (Number.isFinite(r)) sum += r;
    }
    out[result.tickers[i]] = last * Math.exp(-sum);
  }
  return out;
}

function _modelRules(result) {
  return Object.fromEntries(MODEL_RULES.map(k => [k, result.params?.[k] ?? DEFAULT_PARAMS[k]]));
}

const PORTFOLIO_KEYS = ["topLeaders", "peerCatchUp", "balanced"];

function updatePaperLedger(rawLedger, currentResult, opts = {}) {
  const dates = currentResult.dates;
  const asOfDate = dates?.[dates.length - 1];
  if (!asOfDate) {
    throw new Error("Cannot update paper ledger: missing asOfDate in pipeline result.");
  }
  const txCost = opts.txCost ?? currentResult.params?.txCost ?? DEFAULT_PARAMS.txCost;
  const stepOpts = { ...opts, txCost };

  const picks = getStockPicks(currentResult);
  const lastIdx = currentResult.nD - 1;
  const nextTargets = _buildWeightsFromLive(currentResult, picks);
  const nextScores = _buildPendingScores(currentResult, picks);
  const rules = _modelRules(currentResult);

  // Day 0 initialization (zero fabricated historical backfill)
  if (!rawLedger || !rawLedger.lastDate) {
    const pricesByTicker = _pricesAt(currentResult, lastIdx);
    const portfolios = Object.fromEntries(
      PORTFOLIO_KEYS.map(k => [k, { ..._initPortfolioState(nextTargets[k], pricesByTicker, asOfDate, txCost), markedDate: asOfDate }])
    );
    const day0Entry = _withDay0Equities({
      date: asOfDate,
      regime: currentResult.lastRegime || "calm",
      trendState: currentResult.trendGateState?.currentState || "bull",
      combinedScale: currentResult.combinedScale ?? 0,
      equities: null,
      dailyReturns: null,
      factorIC: null,
      lockedTopLeaders: Object.keys(nextTargets.topLeaders).slice(0, 12),
      lockedPeerCatchUp: Object.keys(nextTargets.peerCatchUp),
    }, portfolios);
    const ledger = {
      version: LEDGER_VERSION,
      inceptionDate: asOfDate,
      lastDate: asOfDate,
      updatedAt: new Date().toISOString(),
      sessions: 0,
      benchmarkEquity: 1.0,
      model: { since: asOfDate, rules, sessionsAtStart: 0, benchmarkAtStart: 1.0 },
      modelHistory: [],
      portfolios,
      pendingScores: nextScores,
      rollingFactorIC: _summarizeRollingIC([]),
      entries: [day0Entry],
    };
    return { ledger, updated: true, reason: "initialized", sessionsAdded: 0 };
  }

  const existing = migrateLedger(rawLedger, { txCost });
  const migrated = existing !== rawLedger;

  // Strictly idempotent: skip if already recorded for asOfDate or older
  if (asOfDate <= existing.lastDate) {
    return { ledger: existing, updated: migrated, reason: migrated ? "migrated" : "already_recorded", sessionsAdded: 0 };
  }

  // Find the last session already in the ledger. dates[k + 1] is the session of
  // return k, so the first unrecorded return is the index of that date itself.
  let prevIdx = dates.length - 1;
  while (prevIdx >= 0 && dates[prevIdx] > existing.lastDate) prevIdx--;
  if (prevIdx < 0) {
    throw new Error(`Cannot update paper ledger: price history starts after the last recorded session (${existing.lastDate}).`);
  }

  let states = existing.portfolios;
  let benchEq = existing.benchmarkEquity;
  let entries = existing.entries || [];
  const lastEntry = entries[entries.length - 1] || {};
  const sessionsAdded = lastIdx - prevIdx + 1;
  const sessions = (existing.sessions || 0) + sessionsAdded;
  let model = existing.model
    || { since: existing.inceptionDate, rules: { ...rules, ...UNSTAMPED_RULES }, sessionsAtStart: 0, benchmarkAtStart: 1.0 };
  let modelHistory = existing.modelHistory || [];
  const rulesChanged = MODEL_RULES.some(k => model.rules[k] !== rules[k]);

  for (let t = prevIdx; t <= lastIdx; t++) {
    const isFinal = t === lastIdx;
    const date = dates[t + 1];
    const pricesByTicker = _pricesAt(currentResult, t);
    const marketReturns = _returnsAt(currentResult, t);
    const benchLogRet = currentResult.benchmarkSeries?.[t];
    const benchRet = Number.isFinite(benchLogRet) ? Math.exp(benchLogRet) - 1 : 0;
    benchEq = +Math.max(1e-6, benchEq * (1 + benchRet)).toFixed(6);

    const steps = Object.fromEntries(PORTFOLIO_KEYS.map(k => [k, stepPaperPortfolio(
      states[k], isFinal ? nextTargets[k] : null, _returnsAt(currentResult, t, states[k].positions), pricesByTicker, date, stepOpts
    )]));
    const restartModel = isFinal && rulesChanged;
    if (restartModel) {
      // Mark the old holdings to this close without trading, file that record,
      // then buy the new targets as on Day 0.
      const closed = stepPaperPortfolio(states.balanced, null, _returnsAt(currentResult, t, states.balanced.positions), pricesByTicker, date, stepOpts).state;
      modelHistory = [...modelHistory, {
        from: model.since, to: date, rules: model.rules, sessions: sessions - model.sessionsAtStart,
        equity: closed.equity, maxDD: closed.maxDD, benchmark: +(benchEq / model.benchmarkAtStart).toFixed(6),
      }];
      model = { since: date, rules, sessionsAtStart: sessions, benchmarkAtStart: benchEq };
      const state = { ..._initPortfolioState(nextTargets.balanced, pricesByTicker, date, txCost), markedDate: date };
      steps.balanced = { state, dailyRet: state.equity - 1 };
    }
    states = Object.fromEntries(PORTFOLIO_KEYS.map(k => [k, steps[k].state]));

    // Scores were locked for the very next session, so only that one is graded.
    let factorIC = null;
    if (t === prevIdx) {
      factorIC = {};
      for (const [k, scoreMap] of Object.entries(existing.pendingScores || {})) {
        factorIC[k] = computeSpearmanIC(scoreMap, marketReturns);
      }
    }

    const entry = {
      date,
      regime: isFinal ? currentResult.lastRegime || "calm" : lastEntry.regime || "calm",
      trendState: isFinal ? currentResult.trendGateState?.currentState || "bull" : lastEntry.trendState || "bull",
      combinedScale: isFinal ? currentResult.combinedScale ?? 0 : lastEntry.combinedScale ?? 0,
      equities: {
        ...Object.fromEntries(PORTFOLIO_KEYS.map(k => [k, +steps[k].state.equity.toFixed(4)])),
        benchmark: +benchEq.toFixed(4),
      },
      dailyReturns: {
        ...Object.fromEntries(PORTFOLIO_KEYS.map(k => [k, +(steps[k].dailyRet * 100).toFixed(3)])),
        benchmark: +(benchRet * 100).toFixed(3),
      },
      factorIC,
      lockedTopLeaders: isFinal ? Object.keys(nextTargets.topLeaders).slice(0, 12) : lastEntry.lockedTopLeaders || [],
      lockedPeerCatchUp: isFinal ? Object.keys(nextTargets.peerCatchUp) : lastEntry.lockedPeerCatchUp || [],
    };
    if (!isFinal) entry.catchUpSession = true; // job did not run that day: marked to market only
    if (restartModel) entry.modelRestarted = true; // `balanced` starts again at 1.0 here
    entries = [...entries, entry];
  }

  entries = entries.slice(-MAX_STORED_ENTRIES);
  const ledger = {
    version: LEDGER_VERSION,
    inceptionDate: existing.inceptionDate || entries[0].date,
    lastDate: asOfDate,
    updatedAt: new Date().toISOString(),
    sessions,
    benchmarkEquity: benchEq,
    model,
    modelHistory,
    portfolios: states,
    pendingScores: nextScores,
    rollingFactorIC: _summarizeRollingIC(entries.filter(e => e.factorIC), 20),
    entries,
  };
  return { ledger, updated: true, reason: "stepped", sessionsAdded };
}

export {
  LEDGER_VERSION,
  MAX_MISSING_SESSIONS,
  computeSpearmanIC,
  stepPaperPortfolio,
  updatePaperLedger,
  migrateLedger,
  isValidLedger,
};
