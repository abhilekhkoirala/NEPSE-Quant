// Orchestrates one full quant-engine run: regime detection -> walk-forward
// backtest -> ensemble signal -> news overlay -> final portfolio weights.
// This is the same sequence that used to run in the browser inside
// src/App.jsx's computeWithData() on every page load and every "RUN" click
// — moved here verbatim (see quant/*.js for the individual formulas), with
// the result cached in memory so the various /api/* read-endpoints can
// serve slices of it without recomputing.
//
// Two kinds of result are kept apart: the shared one always uses
// DEFAULT_PARAMS on the latest data and is what every visitor sees; a run with
// custom parameters is only returned to the visitor who asked for it.
import { corrMatEWMA } from "../quant/correlation.js";
import {
  zscore, activeMaskAt, applyFilterMultipliers,
  ensembleSignal, lowVolSignal, near52wHighSignal, sectorMomentumSignal,
  qualityFilter, turnoverLiquidityMask, fundamentalQualityOverlay,
  stockVols, estimateBetas,
} from "../quant/signals.js";
import { rollingRegime, buildRegimeMap, regimeScale, computeTrendGate, computeHomology, classicalMDS2D, densityField } from "../quant/regime.js";
import { walkForward } from "../quant/backtest.js";
import { buildTopNWeights } from "../quant/portfolioWeights.js";
import { applyNewsSentimentOverlay, computeNewsSentimentRegimeScale } from "../quant/newsSentiment.js";
import { filingCatalystOverlay, computeNrbMacroScale, isFreshFilingRecord } from "../quant/filingsOverlay.js";
import { loadFundamentals, loadFilingFeatures, loadRaw, getDataVersion } from "./dataService.js";
import { loadNews } from "./newsService.js";
import { EWMA_LAMBDA, DEFAULT_PARAMS } from "../config/constants.js";

let _current = null;          // shared result: DEFAULT_PARAMS on the latest data
let _runCounter = 0;
const _customRuns = new Map(); // params key -> result, oldest first
const MAX_CUSTOM_RUNS = 8;
const MAX_WAITING_RUNS = 12;

let _queue = Promise.resolve(); // one heavy computation at a time
let _waiting = 0;
const _inFlight = new Map();    // identical requests share one computation

// Computes one result. Pure with respect to the shared caches above.
// The source page has no return on equity, so it is worked out from earnings and
// book value per share. Display only: the ranking still reads the scraped field.
function returnOnEquity(f) {
  if (Number.isFinite(f.roe)) return f.roe;
  return Number.isFinite(f.eps) && f.bookValue > 0 ? (f.eps / f.bookValue) * 100 : null;
}

async function runPipeline(rawData, params = DEFAULT_PARAMS, newsItems = []) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const raw = rawData;
  const winSize = Math.max(20, Math.min(p.win, Math.floor(raw.nD * 0.25)));
  const rebalStep = Math.max(10, Math.min(80, Math.round(p.emb || 60)));

  const regimeSeries = await rollingRegime(raw.returns, winSize, 20, raw.dates || null);
  const regimeMap = buildRegimeMap(regimeSeries, raw.nD);

  // NOTE: walkForward NEVER receives live fundamentals or live filings — guarantees zero lookahead bias!
  const {
    curve, periods, yearlyBreakdown, splitHalfMetrics, survivorshipBiasWarning, trendGate, m, factorWeights,
  } = await walkForward(
    raw.returns, raw.sectors, raw.sectorNames.length, regimeMap,
    winSize, rebalStep, p.emb, p.diffAlpha, p.diffSteps, p.txCost,
    p.momBlend, p.crisisScale, p.stressScale, p.ddFloor, p.stopLoss, p.maxPos, p.targetVol,
    {
      benchmarkReturns: raw.benchmarkReturns || null,
      turnover: raw.turnover || null,
      dates: raw.dates || null,
      topN: p.topN,
      trendMA: p.trendMA,
      bearFloor: p.bearFloor,
      cashYield: p.cashYield,
    }
  );

  // ── Live Snapshot (day = nD) ─────────────────────────────────────────────
  const corrEnd2 = raw.nD;
  const activeFinal = activeMaskAt(raw.returns, corrEnd2, Math.min(60, winSize), 15);
  const liquidFinal = turnoverLiquidityMask(raw.turnover || null, raw.returns, corrEnd2, activeFinal, { lookback: 20, floorPct: 0.15 });
  const Cfinal = corrMatEWMA(raw.returns, Math.max(0, corrEnd2 - winSize), corrEnd2, EWMA_LAMBDA, raw.dates || null);
  const lowVolFinal = lowVolSignal(raw.returns, corrEnd2, raw.sectors, raw.sectorNames.length);
  const near52wFinal = near52wHighSignal(raw.returns, corrEnd2, 252);
  const sectorMomFinal = sectorMomentumSignal(raw.returns, raw.sectors, raw.sectorNames.length, corrEnd2, 60);
  const topoSig = ensembleSignal(raw.returns, corrEnd2, p.diffAlpha, p.diffSteps, null, raw.dates || null);
  const lastRegime = regimeSeries[regimeSeries.length - 1]?.regime || "calm";

  const wLV = factorWeights?.lowVol ?? 0.25;
  const w52 = factorWeights?.near52w ?? 0.55;
  const wSM = factorWeights?.sectorMom ?? 0.12;
  const wTopo = factorWeights?.topo ?? 0.08;

  const rawBlended = lowVolFinal.map((lv, i) => lv * wLV + near52wFinal[i] * w52 + sectorMomFinal[i] * wSM + topoSig[i] * wTopo);
  const blendedFinal = zscore(rawBlended, liquidFinal);
  // Plain z-scores, for rules that must not move when the blend weights adapt.
  const factorZ = rawBlended.map((_, i) => ({ near52w: +near52wFinal[i].toFixed(3), lowVol: +lowVolFinal[i].toFixed(3) }));
  // Per-stock contribution of each factor to the blend above, for display only.
  const factorParts = rawBlended.map((_, i) => ({
    near52w: +(near52wFinal[i] * w52).toFixed(3),
    lowVol: +(lowVolFinal[i] * wLV).toFixed(3),
    sectorMom: +(sectorMomFinal[i] * wSM).toFixed(3),
    topo: +(topoSig[i] * wTopo).toFixed(3),
  }));

  // Freshness is measured from the last price date, not the server clock, so the
  // website and the daily paper-ledger job score the same data the same way.
  const lastDateMs = Date.parse(raw.dates?.[raw.dates.length - 1] || "");
  const nowMs = Number.isFinite(lastDateMs) ? lastDateMs + 86400000 - 1 : Date.now();

  // Apply live news sentiment + live-only fundamentals + live-only Inkling-2 filing catalysts (zero historical lookahead)
  const rawOverlaid = applyNewsSentimentOverlay(blendedFinal, raw.tickers, newsItems, { nowMs });
  const fundamentals = loadFundamentals();
  const filingFeatures = loadFilingFeatures();
  const fundAdj = fundamentalQualityOverlay(raw.tickers, fundamentals);
  const catalystAdj = filingCatalystOverlay(raw.tickers, filingFeatures, { nowMs });
  const withOverlays = rawOverlaid.map((s, i) => s + fundAdj[i] * 0.35 + catalystAdj[i] * 0.30);
  const overlaidSignal = zscore(withOverlays, liquidFinal);

  const qualityFinal = qualityFilter(raw.returns, corrEnd2, 40);
  const filteredFinal = applyFilterMultipliers(overlaidSignal, qualityFinal);

  const volsFinal = stockVols(raw.returns, Math.max(0, corrEnd2 - 60), corrEnd2);
  const mRetsFinal = Array.from({ length: raw.nD }, (_, t) => {
    let s = 0, cnt = 0;
    for (let i = 0; i < raw.returns.length; i++) {
      if (Number.isFinite(raw.returns[i][t])) { s += raw.returns[i][t]; cnt++; }
    }
    return cnt > 0 ? s / cnt : 0;
  });
  const benchRetsFinal = Array.from({ length: raw.nD }, (_, t) =>
    (raw.benchmarkReturns && Number.isFinite(raw.benchmarkReturns[t])) ? raw.benchmarkReturns[t] : mRetsFinal[t]
  );

  const finalBetas = estimateBetas(raw.returns, benchRetsFinal, Math.max(0, corrEnd2 - winSize), corrEnd2);
  const rawWfinal = buildTopNWeights(filteredFinal, raw.sectors, volsFinal, raw.sectorNames.length, {
    topN: p.topN,
    holdBuffer: 1.0,
    maxPos: p.maxPos,
    sectorCap: 0.35,
    betas: finalBetas,
    regime: lastRegime,
    activeMask: liquidFinal,
    corrFlat: Cfinal,
  });

  // Display-only 20-day turnover liquidity percentile per ticker (for tearsheets)
  const avgTurn20 = raw.tickers.map((_, i) => {
    const row = raw.turnover?.[i];
    if (!row) return null;
    let sum = 0, cnt = 0;
    for (let d = Math.max(0, corrEnd2 - 20); d < corrEnd2; d++) {
      if (Number.isFinite(row[d]) && row[d] > 0) { sum += row[d]; cnt++; }
    }
    return cnt > 0 ? sum / cnt : 0;
  });
  const validTurns = avgTurn20.filter(v => v != null && v > 0).sort((a, b) => a - b);
  const liquidityPct = avgTurn20.map(v => {
    if (v == null || validTurns.length === 0) return null;
    let below = 0;
    for (const x of validTurns) if (x <= v) below++;
    return +(below / validTurns.length * 100).toFixed(0);
  });

  const last60 = benchRetsFinal.slice(-60);
  const downsideVolFinal = Math.sqrt(last60.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (last60.length || 1)) * Math.sqrt(504);
  let rscale = regimeScale(lastRegime, downsideVolFinal, p.targetVol, p.crisisScale, p.stressScale);

  // M6 parity: apply the same 10-day downside-vol crash switch used in walkForward()
  const recent10 = last60.slice(-10);
  const recentDownVol = Math.sqrt(recent10.reduce((a, x) => a + (x < 0 ? x * x : 0), 0) / (recent10.length || 1)) * Math.sqrt(504);
  if (downsideVolFinal > 1e-6 && recent10.reduce((a, b) => a + b, 0) < -0.02 && recentDownVol > downsideVolFinal * 2.0) {
    rscale *= 0.50;
  }

  const liveTrendGate = trendGate || computeTrendGate(benchRetsFinal, {
    maLen: p.trendMA,
    band: 0.015,
    confirmDays: 3,
    bearFloor: p.bearFloor,
  });

  const newsSentiment = computeNewsSentimentRegimeScale(newsItems, { nowMs });
  const nrbMacro = computeNrbMacroScale(filingFeatures, { nowMs });
  const combinedScale = Math.max(0, Math.min(1.0, rscale * liveTrendGate.currentScale * newsSentiment.scale * nrbMacro.scale));
  const weights = rawWfinal.map(x => x * combinedScale);

  const sparkline60ByTicker = {};
  raw.tickers.forEach((t, i) => {
    const winSlice = raw.returns[i].slice(-60);
    let cum = 1;
    const path = [1];
    for (const r of winSlice) {
      if (Number.isFinite(r)) cum *= Math.exp(r);
      path.push(cum);
    }
    sparkline60ByTicker[t] = path;
  });

  const fundTable = fundamentals?.bySymbol || fundamentals?.items || fundamentals || {};
  const filingTable = filingFeatures?.bySymbol || {};
  const signalData = raw.tickers
    .map((t, i) => {
      const f = fundTable[t];
      const cat = isFreshFilingRecord(filingTable[t], { nowMs }) ? filingTable[t] : null;
      return {
        ticker: t,
        signal: +filteredFinal[i].toFixed(5),
        rawSignal: +overlaidSignal[i].toFixed(5),
        weight: +weights[i].toFixed(4),
        fullBullWeight: +rawWfinal[i].toFixed(4),
        sector: raw.sectorNames[raw.sectors[i]] ?? "Other",
        sparkline60: sparkline60ByTicker[t],
        factors: factorParts[i],
        factorZ: factorZ[i],
        liquid: Boolean(liquidFinal[i]),
        overlays: {
          news: +((rawOverlaid[i] - blendedFinal[i])).toFixed(3),
          fundamentals: +(fundAdj[i] * 0.35).toFixed(3),
          catalyst: +(catalystAdj[i] * 0.30).toFixed(3),
          qualityMult: +qualityFinal[i].toFixed(3),
        },
        fundamentals: f ? {
          pe: Number.isFinite(f.pe) ? f.pe : null,
          roe: returnOnEquity(f),
          eps: Number.isFinite(f.eps) ? f.eps : null,
          pb: Number.isFinite(f.pb) ? f.pb : null,
        } : null,
        catalyst: cat ? {
          types: cat.catalyst_types || [],
          score: cat.catalyst_score ?? 0,
          lockinWarning: Boolean(cat.lockin_expiry_warning),
          dilutionPressure: cat.dilution_pressure ?? 0,
          summary: cat.summary || "",
          bonusPct: cat.bonus_pct ?? null,
          cashDivPct: cat.cash_div_pct ?? null,
          rightShareRatio: cat.right_share_ratio ?? null,
          sourceUrl: cat.source_url || null,
        } : null,
      };
    })
    // Illiquid stocks score a neutral 0, which would otherwise rank them above real, tradeable names.
    .sort((a, b) => (Number(b.liquid) - Number(a.liquid)) || (b.signal - a.signal));

  const homoData = computeHomology(Cfinal);

  const n = raw.tickers.length;
  const terrainPoints = classicalMDS2D(Cfinal, n);
  const { grid, max } = densityField(terrainPoints, 22, 14);
  const benchmarkLabel = raw.benchmarkReturns ? "NEPSE Index" : "Equal-Weight";

  _runCounter += 1;
  return {
    id: _runCounter,
    params: p,
    tickers: raw.tickers,
    sectors: raw.sectors,
    sectorNames: raw.sectorNames,
    returns: raw.returns,
    nD: raw.nD,
    lastPrices: raw.lastPrices,
    dates: raw.dates,
    corr: Cfinal,
    vols: volsFinal,
    betas: finalBetas,
    liquidMask: liquidFinal,
    liquidityPct,
    rawWeights: rawWfinal,
    homoData,
    regimeSeries,
    curve,
    periods,
    yearlyBreakdown,
    splitHalfMetrics,
    survivorshipBiasWarning,
    trendGateState: liveTrendGate,
    nrbMacro,
    benchmarkLabel,
    m,
    factorWeights,
    combinedScale: +combinedScale.toFixed(4),
    scaleParts: {
      regime: +rscale.toFixed(4),
      trend: +liveTrendGate.currentScale.toFixed(4),
      news: +newsSentiment.scale.toFixed(4),
      nrb: +nrbMacro.scale.toFixed(4),
    },
    benchmarkSeries: benchRetsFinal,
    benchmarkLastLevel: raw.benchmarkReturns ? raw.benchmarkLastLevel ?? null : null,
    signalData,
    lastRegime,
    newsSentiment,
    prevSignals: {},
    terrain: { points: terrainPoints, density: { grid: Array.from(grid), max, cols: 22, rows: 14 } },
    computedAt: new Date().toISOString(),
  };
}

const _signalMap = result => Object.fromEntries(result.signalData.map(d => [d.ticker, d.signal]));
const _lastDate = result => result.dates?.[result.dates.length - 1] || "";

function _paramsKey(params) {
  const p = { ...DEFAULT_PARAMS, ...params };
  return Object.keys(DEFAULT_PARAMS).map(k => `${k}=${p[k]}`).join("&");
}
const _DEFAULT_KEY = _paramsKey(DEFAULT_PARAMS);

function _enqueue(key, job) {
  const running = _inFlight.get(key);
  if (running) return running;
  if (_waiting >= MAX_WAITING_RUNS) {
    return Promise.reject(Object.assign(new Error("Too many calculations are waiting, please try again in a minute."), { code: "BUSY" }));
  }
  _waiting += 1;
  const p = _queue.then(job).finally(() => {
    _waiting -= 1;
    _inFlight.delete(key);
  });
  _inFlight.set(key, p);
  _queue = p.catch(() => {});
  return p;
}

// Computes (or reuses) the shared result on the latest data. `prevSignals` holds
// the scores from the previous trading day, so recomputing the same day's data
// does not reset every change to zero.
async function refreshDefault() {
  const version = getDataVersion();
  if (_current && _current.dataVersion === version) return _current;
  await _enqueue(`default@${version}`, async () => {
    if (_current && _current.dataVersion === getDataVersion()) return;
    const raw = loadRaw();
    if (!raw) return;
    const startedAt = getDataVersion();
    const result = await runPipeline(raw, DEFAULT_PARAMS, loadNews().items || []);
    result.dataVersion = startedAt;
    if (_current) {
      result.prevSignals = _lastDate(result) > _lastDate(_current) ? _signalMap(_current) : _current.prevSignals;
    }
    _current = result;
  });
  // Files changed while this was computing: go round once more on the new data.
  if (_current && _current.dataVersion !== getDataVersion()) return refreshDefault();
  return _current;
}

// Result for one visitor's parameters. Changes are shown against the shared result.
async function getOrRunCustom(params) {
  const key = _paramsKey(params);
  const base = await refreshDefault();
  if (key === _DEFAULT_KEY || !base) return base;
  const version = getDataVersion();
  const cached = _customRuns.get(key);
  if (cached?.dataVersion === version) return cached;
  return _enqueue(`${key}@${version}`, async () => {
    const result = await runPipeline(loadRaw(), params, loadNews().items || []);
    result.dataVersion = version;
    result.prevSignals = _signalMap(_current);
    _customRuns.delete(key);
    _customRuns.set(key, result);
    while (_customRuns.size > MAX_CUSTOM_RUNS) _customRuns.delete(_customRuns.keys().next().value);
    return result;
  });
}

// Called after new data lands: updates the shared result, then the custom runs
// that visitors still have open.
async function refreshAll() {
  const base = await refreshDefault();
  for (const old of [..._customRuns.values()]) {
    if (old.dataVersion !== getDataVersion()) await getOrRunCustom(old.params);
  }
  return base;
}

// The visitor's own run while it is cached, otherwise the shared result.
function getCurrent(params = null) {
  if (params) {
    const own = _customRuns.get(_paramsKey(params));
    if (own) return own;
  }
  return _current;
}

export { runPipeline, returnOnEquity, refreshDefault, refreshAll, getOrRunCustom, getCurrent };
