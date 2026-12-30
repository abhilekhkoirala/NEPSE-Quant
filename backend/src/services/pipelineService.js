// Orchestrates one full quant-engine run: regime detection -> walk-forward
// backtest -> ensemble signal -> news overlay -> final portfolio weights.
// This is the same sequence that used to run in the browser inside
// src/App.jsx's computeWithData() on every page load and every "RUN" click
// — moved here verbatim (see quant/*.js for the individual formulas), with
// the result cached in memory so the various /api/* read-endpoints can
// serve slices of it without recomputing.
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
import { filingCatalystOverlay, computeNrbMacroScale } from "../quant/filingsOverlay.js";
import { loadFundamentals, loadFilingFeatures } from "./dataService.js";
import { EWMA_LAMBDA, DEFAULT_PARAMS } from "../config/constants.js";

let _current = null; // the last computed pipeline result (in-memory cache)
let _runCounter = 0;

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
  // Per-stock contribution of each factor to the blend above, for display only.
  const factorParts = rawBlended.map((_, i) => ({
    near52w: +(near52wFinal[i] * w52).toFixed(3),
    lowVol: +(lowVolFinal[i] * wLV).toFixed(3),
    sectorMom: +(sectorMomFinal[i] * wSM).toFixed(3),
    topo: +(topoSig[i] * wTopo).toFixed(3),
  }));

  // Apply live news sentiment + live-only fundamentals + live-only Inkling-2 filing catalysts (zero historical lookahead)
  const rawOverlaid = applyNewsSentimentOverlay(blendedFinal, raw.tickers, newsItems);
  const fundamentals = loadFundamentals();
  const filingFeatures = loadFilingFeatures();
  const fundAdj = fundamentalQualityOverlay(raw.tickers, fundamentals);
  const catalystAdj = filingCatalystOverlay(raw.tickers, filingFeatures);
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

  const newsSentiment = computeNewsSentimentRegimeScale(newsItems);
  const nrbMacro = computeNrbMacroScale(filingFeatures);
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
      const cat = filingTable[t];
      return {
        ticker: t,
        signal: +filteredFinal[i].toFixed(5),
        rawSignal: +overlaidSignal[i].toFixed(5),
        weight: +weights[i].toFixed(4),
        fullBullWeight: +rawWfinal[i].toFixed(4),
        sector: raw.sectorNames[raw.sectors[i]] ?? "Other",
        sparkline60: sparkline60ByTicker[t],
        factors: factorParts[i],
        overlays: {
          news: +((rawOverlaid[i] - blendedFinal[i])).toFixed(3),
          fundamentals: +(fundAdj[i] * 0.35).toFixed(3),
          catalyst: +(catalystAdj[i] * 0.30).toFixed(3),
          qualityMult: +qualityFinal[i].toFixed(3),
        },
        fundamentals: f ? {
          pe: Number.isFinite(f.pe) ? f.pe : null,
          roe: Number.isFinite(f.roe) ? f.roe : null,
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
    .sort((a, b) => b.signal - a.signal);

  const prevSignals = _current
    ? Object.fromEntries(_current.signalData.map(d => [d.ticker, d.signal]))
    : {};

  const homoData = computeHomology(Cfinal);

  const n = raw.tickers.length;
  const terrainPoints = classicalMDS2D(Cfinal, n);
  const { grid, max } = densityField(terrainPoints, 22, 14);
  const benchmarkLabel = raw.benchmarkReturns ? "NEPSE Index" : "Equal-Weight";

  _runCounter += 1;
  _current = {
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
    prevSignals,
    terrain: { points: terrainPoints, density: { grid: Array.from(grid), max, cols: 22, rows: 14 } },
    computedAt: new Date().toISOString(),
  };
  return _current;
}

function getCurrent() {
  return _current;
}

export { runPipeline, getCurrent };
