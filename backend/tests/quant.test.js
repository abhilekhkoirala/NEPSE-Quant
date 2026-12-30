import test from "node:test";
import assert from "node:assert/strict";

import { buildL, diffuse, corrMatEWMA } from "../src/quant/correlation.js";
import { applyFilterMultipliers, fundamentalQualityOverlay, ensembleSignal } from "../src/quant/signals.js";
import { applyNewsSentimentOverlay } from "../src/quant/newsSentiment.js";
import { rollingRegime, buildRegimeMap, regimeScale, computeTrendGate } from "../src/quant/regime.js";
import { buildWeights, buildTopNWeights, computeERCWeights } from "../src/quant/portfolioWeights.js";
import { walkForward } from "../src/quant/backtest.js";
import { calcNEPSECost } from "../src/quant/costs.js";
import { build5YearProjection, buildEqualWeightProjection } from "../src/quant/projections.js";
import { scoreIPO } from "../src/quant/ipoScoring.js";
import { buildBridgeTrades } from "../src/quant/portfolioTools.js";
import { parseCSVData, parseIndexCSV, parseTurnoverCSV, generateData } from "../src/data/csv.js";
import { runPipeline } from "../src/services/pipelineService.js";
import { parsePortfolioCSV } from "../src/services/dataService.js";
import { buildSystemContext } from "../src/services/geminiService.js";
import { shouldScrapeNow } from "../src/workers/scheduler.js";
import { filingCatalystOverlay, computeNrbMacroScale } from "../src/quant/filingsOverlay.js";
import { shouldAcceptRemoteFilingFeatures } from "../src/services/dataService.js";

test("Normalized Laplacian diffusion stays bounded at N=300 stocks", () => {
  for (const n of [15, 150, 300]) {
    const corr = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => (i === j ? 1 : 0.35))
    );
    const L = buildL(corr);
    const x = Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 0.01 : -0.01));
    const dif = diffuse(x, L, 0.15, 8);
    const maxAbs = Math.max(...dif.map(Math.abs));
    assert.ok(Number.isFinite(maxAbs), `diffuse must be finite for n=${n}`);
    assert.ok(maxAbs <= 0.01 + 1e-12, `diffusion must be contractive (got ${maxAbs} for n=${n})`);
  }
});

test("Filter multipliers and news overlay never invert negative z-scores", () => {
  const z = [2.0, 1.0, 0.0, -1.0, -2.0];
  const penalized = applyFilterMultipliers(z, [1.0, 1.0, 1.0, 0.2, 1.0]);
  assert.ok(penalized[3] < z[3], "penalizing a negative z-score must lower it, not raise it");
  assert.ok(penalized[4] <= z[4] + 1e-12, "floor element stays at floor");

  const today = new Date().toISOString().slice(0, 10);
  const news = [
    { title: "Bad news for NEG", tickers_mentioned: ["NEG"], sentiment_hint: "negative", date: today },
    { title: "Good news for POS", tickers_mentioned: ["POS"], sentiment_hint: "positive", date: today },
    { title: "Undated rumor for POS", tickers_mentioned: ["UNDATED"], sentiment_hint: "negative" },
  ];
  const overlaid = applyNewsSentimentOverlay([-1.5, -1.5, -1.5], ["NEG", "POS", "UNDATED"], news);
  assert.ok(overlaid[0] < -1.5, "negative news must lower even a negative z-score");
  assert.ok(overlaid[1] > -1.5, "positive news must raise even a negative z-score");
  assert.equal(overlaid[2], -1.5, "undated news must not count as recent (M10)");
});

test("rollingRegime is strictly causal (future data never changes past regimes)", async () => {
  const raw = generateData(600);
  const full = await rollingRegime(raw.returns, 120, 20);
  const truncatedReturns = raw.returns.map(r => r.slice(0, 420));
  const partial = await rollingRegime(truncatedReturns, 120, 20);

  assert.ok(partial.length > 5);
  for (let i = 0; i < partial.length; i++) {
    assert.equal(
      partial[i].regime,
      full[i].regime,
      `Regime at step ${i} (day ${partial[i].day}) changed when future data was added — lookahead bias!`
    );
  }
});

test("computeTrendGate is strictly causal and detects bull/bear switches cleanly", () => {
  // 120 up days (+0.2%/d), then 80 down days (-0.4%/d), then 80 up days (+0.4%/d)
  const rets = [
    ...Array.from({ length: 120 }, () => 0.002),
    ...Array.from({ length: 80 }, () => -0.004),
    ...Array.from({ length: 80 }, () => 0.004),
  ];
  const full = computeTrendGate(rets, { maLen: 50, band: 0.005, confirmDays: 2, bearFloor: 0.0 });
  const partial = computeTrendGate(rets.slice(0, 160), { maLen: 50, band: 0.005, confirmDays: 2, bearFloor: 0.0 });

  // Causality: truncating future returns must produce identical past states & scales
  for (let t = 0; t < 160; t++) {
    assert.equal(partial.states[t], full.states[t], `trendGate state at day ${t} leaked future data!`);
    assert.equal(partial.scales[t], full.scales[t], `trendGate scale at day ${t} leaked future data!`);
  }
  // Should enter bear during the downtrend and recover to bull during the uptrend
  assert.ok(full.states.slice(140, 200).includes("bear"), "trendGate must switch to bear during sustained drop");
  assert.equal(full.currentState, "bull", "trendGate must return to bull after sustained rally");
  assert.ok(full.switches >= 2, `expected >= 2 switches, got ${full.switches}`);
});

test("buildWeights strictly respects maxPos and SECTOR_CAP", () => {
  const sig = [2, 1.5, 1, 0.5, 0.4, 0.3];
  const sectors = [0, 0, 1, 1, 2, 2];
  const vols = [0.005, 0.005, 0.05, 0.05, 0.05, 0.05];
  const maxPos = 0.19;
  const w = buildWeights(sig, sectors, vols, 3, null, "calm", maxPos);
  for (const wi of w) {
    assert.ok(wi <= maxPos + 1e-9, `weight ${wi} exceeded maxPos ${maxPos}`);
  }
  for (let sec = 0; sec < 3; sec++) {
    const secSum = w.reduce((s, wi, i) => s + (sectors[i] === sec ? wi : 0), 0);
    assert.ok(secSum <= 0.44 + 1e-9, `sector ${sec} weight ${secSum} exceeded 0.44`);
  }
});

test("buildTopNWeights enforces topN, maxPos, 35% sectorCap, and reduces turnover via rank-buffer hysteresis", () => {
  const n = 40;
  const sectors = Array.from({ length: n }, (_, i) => i % 5);
  const vols = Array.from({ length: n }, (_, i) => 0.015 + (i % 4) * 0.004);
  const sig1 = Array.from({ length: n }, (_, i) => n - i); // 0 is best, 39 worst

  const w1 = buildTopNWeights(sig1, sectors, vols, 5, { topN: 10, holdBuffer: 2.0, maxPos: 0.15, sectorCap: 0.35 });
  const held1 = w1.filter(x => x > 1e-6).length;
  assert.ok(held1 <= 10, `must hold <= topN (10), got ${held1}`);
  for (const wi of w1) {
    assert.ok(wi <= 0.15 + 1e-9, `weight ${wi} exceeded maxPos 0.15`);
  }
  for (let sec = 0; sec < 5; sec++) {
    const secSum = w1.reduce((s, wi, i) => s + (sectors[i] === sec ? wi : 0), 0);
    assert.ok(secSum <= 0.35 + 1e-9, `sector ${sec} weight ${secSum} exceeded 0.35`);
  }

  // Slightly perturb rankings so prior #5..#9 slip to ranks #11..#15 (still inside 2x buffer = 20)
  const sig2 = sig1.map((s, i) => (i >= 5 && i <= 9 ? s - 7 : s));
  const wNoBuf = buildTopNWeights(sig2, sectors, vols, 5, { topN: 10, holdBuffer: 1.0, prevW: w1, maxPos: 0.15, sectorCap: 0.35 });
  const wWithBuf = buildTopNWeights(sig2, sectors, vols, 5, { topN: 10, holdBuffer: 2.0, prevW: w1, maxPos: 0.15, sectorCap: 0.35 });

  const turnNoBuf = w1.reduce((s, x, i) => s + Math.abs(wNoBuf[i] - x), 0);
  const turnWithBuf = w1.reduce((s, x, i) => s + Math.abs(wWithBuf[i] - x), 0);
  assert.ok(turnWithBuf < turnNoBuf, `rank-buffer hysteresis must reduce turnover (${turnWithBuf.toFixed(3)} vs ${turnNoBuf.toFixed(3)})`);
});

test("pipelineService preserves combinedScale and zero-lookahead isolation of live fundamentals", async () => {
  const raw = generateData(300);
  const res = await runPipeline(raw, { crisisScale: 0.15, stressScale: 0.50 }, []);
  const totalWeight = res.signalData.reduce((s, d) => s + d.weight, 0);
  assert.ok(totalWeight <= res.combinedScale + 0.02, `weights sum ${totalWeight} should respect combinedScale ${res.combinedScale}`);
  if (res.lastRegime === "crisis") {
    assert.ok(totalWeight < 0.25, `crisis regime must scale down live weights (got ${totalWeight})`);
  }
  // Gemini system context should include actual top signals and Trend Gate state
  const ctx = buildSystemContext(res);
  assert.ok(ctx.includes("Top 15 Quant Signals"), "Gemini context must include per-ticker quant signals");
  assert.ok(ctx.includes("Dual-Momentum Trend Gate"), "Gemini context must include Trend Gate state");
  assert.ok(ctx.includes(res.signalData[0].ticker), "Gemini context must include top-ranked ticker");

  // Live fundamentalQualityOverlay should reward high-ROE/low-PE and penalize loss-making/bubble tickers
  const fundAdj = fundamentalQualityOverlay(["GOOD", "BAD", "MISSING"], {
    items: {
      GOOD: { eps: 30, roe: 18, pe: 16, pb: 2.1 },
      BAD:  { eps: -5, roe: -4, pe: 120, pb: 14 },
    },
  });
  assert.ok(fundAdj[0] > 0.3, `GOOD ticker should get positive fundamental boost (got ${fundAdj[0]})`);
  assert.ok(fundAdj[1] < -0.5, `BAD ticker should get negative fundamental penalty (got ${fundAdj[1]})`);
  assert.equal(fundAdj[2], 0, "MISSING ticker must stay neutral (0)");
});

test("walkForward realizes stop-loss day loss (no lookahead), skips no days, and outputs split-half diagnostics", async () => {
  const nD = 120;
  // 4 stocks in 2 sectors; stock 0 crashes -30% on day 70
  const rets = Array.from({ length: 4 }, (_, i) =>
    Array.from({ length: nD }, (_, d) => (i === 0 && d === 70 ? Math.log(0.70) : 0.0005))
  );
  const sectors = [0, 0, 1, 1];
  const regimeMap = new Array(nD).fill("calm");
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2024, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const out = await walkForward(rets, sectors, 2, regimeMap, 40, 40, 10, 0.15, 4, 0.004, 0.3, 0.3, 0.9, 0.20, 0.10, 0.35, 0.25, {
    dates, topN: 4, trendMA: 0, bearFloor: 0.0, cashYield: 0.0,
  });

  // Verify day 70 is present in curve and equity drops on day 70 rather than magically skipping the loss
  const d69 = out.curve.find(c => c.day === 69);
  const d70 = out.curve.find(c => c.day === 70);
  assert.ok(d69 && d70, "crash day 70 must appear in curve");
  assert.ok(d70.equity < d69.equity, `equity must drop on stop-loss trigger day (${d69.equity} -> ${d70.equity})`);

  // Verify no 0-day phantom periods
  for (const p of out.periods) {
    assert.ok(p.endDay > p.startDay, `period ${p.startDay}-${p.endDay} must span >= 1 day`);
  }
  const fw = out.factorWeights;
  assert.ok(fw && Math.abs(fw.lowVol + fw.near52w + fw.sectorMom + fw.topo - 1) < 1e-3, "4-factor weights must sum to 1");
  assert.equal(out.splitHalfMetrics.length, 2, "splitHalfMetrics must contain H1 and H2");
  assert.ok(out.yearlyBreakdown.length >= 1, "yearlyBreakdown must be populated when dates are provided");
});

test("calcNEPSECost enforces Rs. 10 min broker commission and does not double-count NEPSE fee", () => {
  const small = calcNEPSECost(1000);
  assert.equal(small.broker, 10);
  assert.equal(small.total, small.broker + small.sebon + small.dp);

  const large = calcNEPSECost(100_000);
  assert.equal(large.broker, 330);
  assert.equal(large.nepse, 66);
  assert.equal(large.total, large.broker + large.sebon + large.dp);
});

test("parseCSVData does not backfill pre-IPO nulls, winsorizes >±11.5% glitches, and parses index/turnover", () => {
  const lines = ["Date,OLD,NEWIPO"];
  const idxLines = ["Date,NEPSE"];
  const turnLines = ["Date,OLD,NEWIPO"];
  for (let i = 0; i < 15; i++) {
    const day = String(i + 1).padStart(2, "0");
    // Simulate an unadjusted 50% split glitch on day 5 for OLD
    const oldPrice = i >= 5 ? (100 + i) * 0.5 : 100 + i;
    const newPrice = i >= 10 ? 500 + (i - 10) * 10 : "";
    lines.push(`2025-01-${day},${oldPrice},${newPrice}`);
    idxLines.push(`2025-01-${day},${2500 + i * 10}`);
    turnLines.push(`2025-01-${day},${1_000_000 + i * 10000},${i >= 10 ? 500_000 : 0}`);
  }
  const parsed = parseCSVData(lines.join("\n"));
  assert.ok(Number.isNaN(parsed.returns[1][0]), "pre-IPO return must be NaN, not 0 from future backfill");
  assert.ok(Number.isFinite(parsed.returns[1][10]), "post-IPO return must be finite");
  assert.ok(parsed.corporateActionFlags.length >= 1, "unadjusted 50% jump must be flagged in corporateActionFlags (M2)");
  assert.ok(Number.isNaN(parsed.returns[0][4]), "extreme unadjusted 50% split must be excluded as NaN (R6)");

  const bench = parseIndexCSV(idxLines.join("\n"), parsed.dates);
  assert.ok(bench && bench.length === parsed.nD && bench.every(Number.isFinite), "parseIndexCSV must align NEPSE returns");

  const turn = parseTurnoverCSV(turnLines.join("\n"), parsed.tickers, parsed.dates);
  assert.ok(turn && turn.length === 2 && turn[0][0] > 0 && turn[1][0] === 0, "parseTurnoverCSV must align turnover matrix");

  const C = corrMatEWMA(parsed.returns, 0, parsed.nD);
  for (let i = 0; i < C.length; i++) {
    assert.ok(Number.isFinite(C[i]), "correlation matrix must contain only finite numbers");
  }
});

test("build5YearProjection has no double-Itô bias and distinct Y1..Y5 labels", () => {
  const rets = [Array.from({ length: 100 }, () => 0.001)];
  const pts = build5YearProjection(rets, [1.0], 100_000, "Test", 50, 1);
  const labels = pts.map(p => p.label).filter(Boolean);
  assert.deepEqual(labels, ["Now", "Y1", "Y2", "Y3", "Y4", "Y5"]);
  const skewedRets = [
    Array.from({ length: 100 }, () => 0.002),
    Array.from({ length: 100 }, () => -0.002),
  ];
  const pWeighted = buildEqualWeightProjection(skewedRets, ["A", "B"], ["A", "B"], 100_000, { A: 95_000, B: 5_000 });
  const pEqual = buildEqualWeightProjection(skewedRets, ["A", "B"], ["A", "B"], 100_000);
  assert.ok(pWeighted.at(-1).p50 > pEqual.at(-1).p50, "value-weighted projection must reflect actual portfolio weights");
});

test("scoreIPO strips HTML tags from NepseAlpha status", () => {
  const closedHtml = scoreIPO({ status: '<span style="color:#E81E62">Closed</span>', type: "IPO", sector: "Hydropower" }, { lastRegime: "calm", signalData: [] });
  const openHtml = scoreIPO({ status: "<b>Open</b>", type: "IPO", sector: "Hydropower" }, { lastRegime: "calm", signalData: [] });
  assert.equal(closedHtml.statScore, 0);
  assert.equal(openHtml.statScore, 20);
});

test("buildBridgeTrades uses consistent non-negative units for SELL trades", () => {
  const out = buildBridgeTrades({
    signalData: [{ ticker: "NABIL", weight: 0.2, signal: 1.0, sector: "Commercial Bank" }],
    tickers: ["NABIL"],
    lastPrices: [500],
    userPortfolio: [
      { symbol: "NABIL", quantity: 100 },
      { symbol: "ORPHAN", quantity: 50 },
    ],
    fallbackPrices: { ORPHAN: 200 },
  });
  for (const row of out.bridge) {
    if (row.units !== null) {
      assert.ok(row.units >= 0, `units for ${row.ticker} (${row.action}) must be non-negative, got ${row.units}`);
    }
  }
});

test("buildBridgeTrades sells every share of a stock whose target is zero", () => {
  const quantities = [110, 90, 7, 333, 1];
  const names = quantities.map((_, i) => `S${i}`);
  const out = buildBridgeTrades({
    signalData: names.map(ticker => ({ ticker, weight: 0, signal: 0.1, sector: "Other" })),
    tickers: names,
    lastPrices: [431.7, 612.3, 1023.9, 88.1, 210],
    userPortfolio: names.map((symbol, i) => ({ symbol, quantity: quantities[i] })),
  });
  assert.deepEqual(names.map(t => out.bridge.find(b => b.ticker === t).units), quantities);
  assert.ok(out.bridge.every(b => b.action === "SELL"), "a holding under 1% is sold too");
});

test("scheduler shouldScrapeNow uses drift-safe 15-minute window at 4 PM NPT", () => {
  assert.equal(shouldScrapeNow(new Date("2026-12-21T10:22:00Z")), true, "Monday");
  assert.equal(shouldScrapeNow(new Date("2026-12-25T10:20:00Z")), true, "Friday is a trading day since April 2026");
  assert.equal(shouldScrapeNow(new Date("2026-12-26T10:20:00Z")), false, "Saturday");
  assert.equal(shouldScrapeNow(new Date("2026-12-27T10:20:00Z")), false, "Sunday");
  assert.equal(shouldScrapeNow(new Date("2026-12-21T10:35:00Z")), false);
});

import { getCgtRates } from "../src/config/constants.js";

test("filingCatalystOverlay and computeNrbMacroScale stay bounded, expire stale/undated records (M10), and penalize lock-in/dilution", () => {
  const today = new Date().toISOString().slice(0, 10);
  const features = {
    date: today,
    nrbMacro: { stance: "tightening", margin_lending_stance: "tightening", macro_exposure_scale: 0.40, published_at: today },
    bySymbol: {
      DIVCO: { catalyst_score: 0.55, lockin_expiry_warning: false, dilution_pressure: 0, date: today },
      LOCKCO: { catalyst_score: 0.10, lockin_expiry_warning: true, dilution_pressure: 0.7, date: today },
      STALECO: { catalyst_score: 0.80, lockin_expiry_warning: false, dilution_pressure: 0, date: "2020-01-01" },
      UNDATEDCO: { catalyst_score: 0.80, lockin_expiry_warning: false, dilution_pressure: 0, date: null },
    },
  };
  const adj = filingCatalystOverlay(["DIVCO", "LOCKCO", "STALECO", "UNDATEDCO", "NONE"], features);
  assert.ok(adj[0] > 0.4 && adj[0] <= 0.65, `DIVCO should receive bounded positive overlay (got ${adj[0]})`);
  assert.ok(adj[1] <= -0.55 && adj[1] >= -0.85, `LOCKCO lock-in expiry must receive strong negative overlay (got ${adj[1]})`);
  assert.equal(adj[2], 0, "stale filing (>30d old) must expire to 0 (M10)");
  assert.equal(adj[3], 0, "undated filing must not inherit snapshot date forever (M10)");
  assert.equal(adj[4], 0, "untagged stock stays neutral");

  const macro = computeNrbMacroScale(features);
  assert.equal(macro.stance, "tightening");
  assert.equal(macro.scale, 0.75, "macro scale must clamp conservatively to [0.75, 1.0]");

  const undatedMacro = computeNrbMacroScale({ date: today, nrbMacro: { stance: "tightening", macro_exposure_scale: 0.8, published_at: null } });
  assert.equal(undatedMacro.stale, true, "undated NRB macro doc must revert to neutral rather than inheriting scrape date");
  assert.equal(undatedMacro.scale, 1.0);
});

test("C9 dated NEPSE CGT rates, WACC CSV upload parsing, and sell tax handling", () => {
  assert.deepEqual(getCgtRates("2026-06-01"), { shortTerm: 0.075, longTerm: 0.05 });
  assert.deepEqual(getCgtRates("2026-08-01"), { shortTerm: 0.10, longTerm: 0.075 });
  assert.deepEqual(getCgtRates("2026-10-01"), { shortTerm: 0.05, longTerm: 0.0375 });
  assert.deepEqual(getCgtRates("2026-10-01", "institutional"), { shortTerm: 0.10, longTerm: 0.10 });

  // Portfolio CSV upload parses optional WACC and Holding Days columns (C9)
  const uploaded = parsePortfolioCSV("Scrip,Current Balance,WACC,Holding Days\nNABIL,100,400,400\nNICA,50,300,120\n");
  assert.equal(uploaded[0].wacc, 400);
  assert.equal(uploaded[0].holdingDays, 400);
  assert.equal(uploaded[1].wacc, 300);
  assert.equal(uploaded[1].holdingDays, 120);

  // Sell with unknown cost basis flags cgtIncluded=false explicitly
  const noBasis = calcNEPSECost(100_000, { isSell: true });
  assert.equal(noBasis.cgt, 0);
  assert.equal(noBasis.cgtIncluded, false);
  assert.ok(noBasis.cgtNote && noBasis.cgtNote.includes("CGT not included"));

  // Sell with profit charges 5.0% short-term / 3.75% long-term on profit
  const stSell = calcNEPSECost(100_000, { isSell: true, profitRs: 20_000, longTerm: false, tradeDate: "2026-10-01" });
  const ltSell = calcNEPSECost(100_000, { isSell: true, profitRs: 20_000, longTerm: true, tradeDate: "2026-10-01" });
  assert.equal(stSell.cgt, 1000);
  assert.equal(ltSell.cgt, 750);
  assert.equal(stSell.cgtIncluded, true);

  // buildBridgeTrades passes WACC cost basis when present
  const bridgeOut = buildBridgeTrades({
    signalData: [{ ticker: "NABIL", weight: 0.0, signal: -1.0, sector: "Commercial Bank" }],
    tickers: ["NABIL"],
    lastPrices: [600],
    userPortfolio: [{ symbol: "NABIL", quantity: 100, wacc: 400 }],
  });
  assert.ok(bridgeOut.bridge[0].costData.cgt > 0, "SELL bridge trade with WACC must include CGT");
});

test("M2 date-based NEPSE ±15% circuit limit from 2026-04-20 preserves 27.75% 2-day loss without ±11.5% clipping", () => {
  const lines = ["Date,STK"];
  for (let d = 10; d <= 19; d++) lines.push(`2026-04-${d},100`);
  lines.push("2026-04-20,85");
  lines.push("2026-04-21,72.25");
  const parsed = parseCSVData(lines.join("\n"));
  const nD = parsed.returns[0].length;
  const twoDayRet = Math.exp(parsed.returns[0][nD - 2] + parsed.returns[0][nD - 1]) - 1;
  assert.ok(Math.abs(twoDayRet - (-0.2775)) < 1e-4, `Expected -27.75% 2-day move preserved, got ${(twoDayRet * 100).toFixed(2)}%`);
  assert.equal(parsed.corporateActionFlags.length, 0, "Legitimate -15% sessions from 2026-04-20 must not be flagged");
});

test("M4 & C9 walkForward charges CGT on profitable sells and period-table txCost matches headline txDrag", async () => {
  const nD = 180;
  // Uptrending stocks for 100 days (generating unrealized profit), then bear drop triggering bear-gate exit
  const rets = Array.from({ length: 4 }, () =>
    Array.from({ length: nD }, (_, d) => (d < 110 ? 0.004 : -0.008))
  );
  const sectors = [0, 0, 1, 1];
  const regimeMap = new Array(nD).fill("calm");
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const out = await walkForward(rets, sectors, 2, regimeMap, 40, 30, 10, 0.15, 4, 0.0045, 0.55, 0.45, 0.95, 0.25, 0.28, 0.35, 0.30, {
    dates, topN: 4, trendMA: 20, bearFloor: 0.0, cashYield: 0.0,
  });

  const periodTxSum = out.periods.reduce((a, p) => a + p.txCostFrac * 100, 0);
  assert.ok(
    Math.abs(periodTxSum - out.m.txDrag) <= 0.02,
    `M4: period-table txCost (${periodTxSum.toFixed(3)}%) must match headline txDrag (${out.m.txDrag}%)`
  );
  assert.ok(out.m.cgtDrag > 0, `C9: profitable sells must incur positive CGT drag (got ${out.m.cgtDrag}%)`);
  assert.ok(typeof out.survivorshipBiasWarning === "string" && out.survivorshipBiasWarning.includes("survivorship"));
});

test("S2 comma-formatted portfolio CSV numbers (WACC, quantity, holding days) parse accurately for CGT", () => {
  const csv = [
    "Scrip,Current Balance,WACC,Holding Days",
    'NABIL,"1,000","1,200.50","1,400"',
    'NICA,"100","1,200.50","400"',
  ].join("\n");
  const parsed = parsePortfolioCSV(csv);
  assert.equal(parsed[0].quantity, 1000);
  assert.equal(parsed[0].wacc, 1200.5);
  assert.equal(parsed[0].holdingDays, 1400);
  assert.equal(parsed[1].wacc, 1200.5);
  assert.equal(parsed[1].holdingDays, 400);

  // 100 shares bought at 1,200.50, sold at 1,300, held 400 days -> profit 9,950 -> 3.75% CGT = ~373.13 (NOT ~4,871!)
  const bridgeOut = buildBridgeTrades({
    signalData: [{ ticker: "NICA", weight: 0.0, signal: -1.0, sector: "Commercial Bank" }],
    tickers: ["NICA"],
    lastPrices: [1300],
    userPortfolio: [parsed[1]],
  });
  const cgt = bridgeOut.bridge[0].costData.cgt;
  assert.ok(Math.abs(cgt - 373.125) < 1.0, `Expected ~373.13 CGT for WACC 1,200.50, got ${cgt}`);
});

test("M2 corrMatEWMA, ensembleSignal, and rollingRegime propagate dates for post-2026-04-20 ±15% circuit threshold", async () => {
  // Build 3 stocks over 35 days: normal days have negatively-correlated moves;
  // day nD - 2 has a +12% jump (above 9.5% pre-2026-04-20 limit, below 13.5% post-2026-04-20 limit).
  const nD = 35;
  const jumpDay = nD - 2;
  const rets = [
    Array.from({ length: nD }, (_, t) => (t === jumpDay ? 0.12 : (t % 2 === 0 ? 0.01 : -0.01))),
    Array.from({ length: nD }, (_, t) => (t === jumpDay ? 0.12 : (t % 2 === 0 ? -0.01 : 0.01))),
    Array.from({ length: nD }, (_, t) => (t === jumpDay ? 0.12 : (t % 3 === 0 ? 0.015 : -0.008))),
  ];
  const preDates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10));
  const postDates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 4, 1) + i * 86400000).toISOString().slice(0, 10));

  // Direct corrMatEWMA: post-2026-04-20 should NOT downweight the +12% day, producing higher positive corr[0,1]
  const Cpre = corrMatEWMA(rets, 0, nD, 0.94, preDates);
  const Cpost = corrMatEWMA(rets, 0, nD, 0.94, postDates);
  assert.ok(
    Cpost[1] > Cpre[1] + 0.05,
    `M2: post-2026-04-20 corrMatEWMA must not downweight 12% move (pre=${Cpre[1].toFixed(4)}, post=${Cpost[1].toFixed(4)})`
  );

  // Caller 1: ensembleSignal propagates dates into corrMatEWMA
  const sigPre = ensembleSignal(rets, nD, 0.15, 4, null, preDates);
  const sigPost = ensembleSignal(rets, nD, 0.15, 4, null, postDates);
  const maxSigDiff = Math.max(...sigPre.map((v, i) => Math.abs(v - sigPost[i])));
  assert.ok(maxSigDiff > 1e-4, `M2: ensembleSignal must reflect dated correlation threshold (diff=${maxSigDiff})`);

  // Caller 2: rollingRegime propagates dates into corrMatEWMA (step=1 hits t=nD-1 whose window includes jumpDay)
  const regPre = await rollingRegime(rets, 25, 1, preDates);
  const regPost = await rollingRegime(rets, 25, 1, postDates);
  const lastPre = regPre[regPre.length - 1];
  const lastPost = regPost[regPost.length - 1];
  assert.ok(
    lastPost.avgCorr > lastPre.avgCorr + 0.05,
    `M2: rollingRegime must propagate dates (pre avgCorr=${lastPre.avgCorr.toFixed(4)}, post=${lastPost.avgCorr.toFixed(4)})`
  );
});

test("computeERCWeights downweights highly correlated cluster relative to uncorrelated asset of equal vol", () => {
  // 3 equal-volatility assets: assets 0 & 1 are 0.90 correlated; asset 2 is uncorrelated (0.0)
  const corrFlat = new Float64Array([
    1.0, 0.9, 0.0,
    0.9, 1.0, 0.0,
    0.0, 0.0, 1.0,
  ]);
  const vols = [0.02, 0.02, 0.02];
  const budgets = [1, 1, 1];
  const w = computeERCWeights([0, 1, 2], corrFlat, 3, vols, budgets, 0.006, 0.25);
  const sum = w.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6, `ERC weights must sum to 1 (got ${sum})`);
  assert.ok(
    w[2] > w[0] + 0.05 && w[2] > w[1] + 0.05,
    `Uncorrelated asset 2 (${w[2].toFixed(3)}) must get higher ERC weight than correlated pair (${w[0].toFixed(3)}, ${w[1].toFixed(3)})`
  );
});

test("M3 next-session stop-loss fills and NEPSE lower-circuit exit lock trap sellers until an unlocked session", async () => {
  const nD = 90;
  // Stock 0 hits -10% lower circuit on days 60, 61, 62 (pre-2026-04-20 limit = -10%), then unlocks on day 63.
  // Stop-loss (12%) triggers at day 61 close; with M3 enabled, day 62 is lower-circuit locked (-10%) so exit cannot fill until day 63!
  const rets = Array.from({ length: 4 }, (_, i) =>
    Array.from({ length: nD }, (_, d) => {
      if (i === 0 && (d === 60 || d === 61 || d === 62)) return Math.log(0.90);
      return 0.0005;
    })
  );
  const sectors = [0, 0, 1, 1];
  const regimeMap = new Array(nD).fill("calm");
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10));

  const m3 = await walkForward(rets, sectors, 2, regimeMap, 40, 45, 10, 0.15, 4, 0.0045, 0.3, 0.3, 0.9, 0.25, 0.12, 0.35, 0.25, {
    dates, topN: 4, trendMA: 0, bearFloor: 0.0, cashYield: 0.0,
    nextSessionStopFills: true, lowerCircuitExitLock: true,
  });
  const ideal = await walkForward(rets, sectors, 2, regimeMap, 40, 45, 10, 0.15, 4, 0.0045, 0.3, 0.3, 0.9, 0.25, 0.12, 0.35, 0.25, {
    dates, topN: 4, trendMA: 0, bearFloor: 0.0, cashYield: 0.0,
    nextSessionStopFills: false, lowerCircuitExitLock: false,
  });

  assert.ok(m3.executionModel.nextSessionStopExits >= 1, `Expected >=1 next-session stop exit, got ${m3.executionModel.nextSessionStopExits}`);
  assert.ok(m3.executionModel.circuitLockDelays >= 1, `Expected >=1 lower-circuit delay on day 62, got ${m3.executionModel.circuitLockDelays}`);
  const d62m3 = m3.curve.find(c => c.day === 62);
  const d62ideal = ideal.curve.find(c => c.day === 62);
  assert.ok(
    d62m3.equity < d62ideal.equity,
    `M3 trapped equity on locked day 62 (${d62m3.equity}) must be lower than instant same-day exit (${d62ideal.equity})`
  );

  // M4 invariant: period table txCost must still match headline txDrag under M3
  const periodTxSum = m3.periods.reduce((a, p) => a + p.txCostFrac * 100, 0);
  assert.ok(Math.abs(periodTxSum - m3.m.txDrag) <= 0.02, `M4 mismatch under M3: ${periodTxSum} vs ${m3.m.txDrag}`);

  // Date-aware post-2026-04-20 ±15% circuit: a -10% drop on 2026-05-01 is NOT lower-circuit locked!
  const postDates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 3, 25) + i * 86400000).toISOString().slice(0, 10));
  const m3Post = await walkForward(rets, sectors, 2, regimeMap, 40, 45, 10, 0.15, 4, 0.0045, 0.3, 0.3, 0.9, 0.25, 0.12, 0.35, 0.25, {
    dates: postDates, topN: 4, trendMA: 0, bearFloor: 0.0, cashYield: 0.0,
    nextSessionStopFills: true, lowerCircuitExitLock: true,
  });
  assert.equal(m3Post.executionModel.circuitLockDelays, 0, "Post-2026-04-20 -10% day is above -14.25% lock threshold");
});

test("shouldAcceptRemoteFilingFeatures protects live Inkling-2 features from deterministic or older overwrites", () => {
  const llmOld = { extractor_mode: "inkling-2 (sft)", extractor_counts: { inkling_2: 39 }, extracted_at: "2026-12-30T06:57:00Z", nrbMacro: { stance: "neutral" } };
  const llmNew = { extractor_mode: "inkling-2 (sft)", extractor_counts: { inkling_2: 40 }, extracted_at: "2026-12-31T06:57:00Z", nrbMacro: { stance: "accommodative" } };
  const detNew = { extractor_mode: "deterministic", extractor_counts: { inkling_2: 0 }, extracted_at: "2026-12-31T10:25:00Z", nrbMacro: { stance: "neutral" } };

  assert.equal(shouldAcceptRemoteFilingFeatures(llmOld, detNew), false, "Must never downgrade live Inkling-2 features to deterministic");
  assert.equal(shouldAcceptRemoteFilingFeatures(detNew, llmOld), true, "Must upgrade deterministic features to Inkling-2");
  assert.equal(shouldAcceptRemoteFilingFeatures(llmNew, llmOld), false, "Must reject older Inkling-2 snapshot");
  assert.equal(shouldAcceptRemoteFilingFeatures(llmOld, llmNew), true, "Must accept newer Inkling-2 snapshot");
  assert.equal(shouldAcceptRemoteFilingFeatures(llmOld, { bad: true }), false, "Must reject malformed payload without nrbMacro");
});

test("buildMarketHistory lines up dates, levels and the regime in force", async () => {
  const { buildMarketHistory } = await import("../src/quant/marketHistory.js");
  const dates = Array.from({ length: 101 }, (_, i) => `d${i}`);
  const benchmarkSeries = new Array(100).fill(0.01);
  const regimeSeries = [{ day: 40, regime: "calm" }, { day: 60, regime: "stress" }, { day: 80, regime: "calm" }];
  const out = buildMarketHistory({ benchmarkSeries, dates, regimeSeries, lastLevel: 2500 }, 50);
  assert.equal(out.points.length, 50);
  const last = out.points[49];
  assert.equal(last.date, "d100");
  assert.equal(last.level, 2500);
  assert.ok(Math.abs(out.points[48].level - 2500 * Math.exp(-0.01)) < 0.01);
  assert.equal(out.points.find(p => p.date === "d70").regime, "stress");
  assert.equal(out.points.find(p => p.date === "d80").regime, "stress");
  assert.equal(out.currentRegimeSince, "d81", "first session shown in the new regime");
  const switched = buildMarketHistory({ benchmarkSeries, dates, regimeSeries: [...regimeSeries, { day: 100, regime: "stress" }], lastLevel: 2500 }, 50);
  assert.equal(switched.currentRegimeSince, "d100", "a reading after the last close counts from today");
  assert.equal(out.rebased, false);
  assert.equal(buildMarketHistory({ benchmarkSeries, dates, regimeSeries }, 50).rebased, true);
  assert.equal(buildMarketHistory({ benchmarkSeries: [], dates, regimeSeries }), null);
});

test("buildSectorPaths averages each sector, skips gaps and drops very small sectors", async () => {
  const { buildSectorPaths } = await import("../src/quant/marketHistory.js");
  const returns = [[0.01, 0.01, 0.01], [0.03, NaN, 0.03], [0.02, 0.01, 0.02], [0.5, 0.5, 0.5]];
  const out = buildSectorPaths({ returns, sectors: [0, 0, 0, 1], sectorNames: ["Banks", "Tiny"] }, 2);
  assert.deepEqual(out.map(s => s.name), ["Banks"]);
  assert.equal(out[0].path.length, 2);
  assert.ok(Math.abs(out[0].path[0] - Math.exp(0.01)) < 1e-4);
  assert.ok(Math.abs(out[0].path[1] - Math.exp(0.03)) < 1e-4);
  assert.deepEqual(buildSectorPaths({ returns: [], sectors: [], sectorNames: ["Banks"] }), []);
});

test("lastIndexLevel ignores closes after the last price date", async () => {
  const { lastIndexLevel } = await import("../src/data/csv.js");
  const csv = "date,close\n2026-01-01,100\n2026-01-02,110\n2026-01-05,120";
  assert.equal(lastIndexLevel(csv, ["2026-01-01", "2026-01-02"]), 110);
  assert.equal(lastIndexLevel("", ["2026-01-01"]), null);
});

test("buildStockPicks surfaces healthy Peer Catch-Up setups and rejects falling knives and red flags", async () => {
  const { buildStockPicks } = await import("../src/quant/stockPicker.js");
  const nD = 60;
  const tickers = ["LEAD1", "LEAD2", "CATCH", "KNIFE", "FLAGGED", "UTIL1"];
  const sectors = [0, 0, 0, 0, 0, 1];
  const sectorNames = ["Commercial Banks", "Hydro"];
  const makeRow = (last20Daily) => Array.from({ length: nD }, (_, d) => (d >= nD - 20 ? last20Daily : 0.0005));
  const returns = [
    makeRow(0.004),   // LEAD1: ~+8.3% in 20d
    makeRow(0.0035),  // LEAD2: ~+7.3% in 20d
    makeRow(0.0008),  // CATCH: ~+1.6% in 20d (healthy laggard)
    makeRow(-0.006),  // KNIFE: ~-11.3% in 20d (falling knife -> must reject)
    makeRow(0.0005),  // FLAGGED: healthy price but red_flag -> must reject
    makeRow(-0.001),  // UTIL1: lagging sector
  ];
  const nS = tickers.length;
  const corr = new Float64Array(nS * nS);
  for (let i = 0; i < nS; i++) {
    for (let j = 0; j < nS; j++) {
      if (i === j) corr[i * nS + j] = 1;
      else if (sectors[i] === sectors[j]) corr[i * nS + j] = (i === 3 || j === 3) ? 0.15 : 0.65;
      else corr[i * nS + j] = 0.1;
    }
  }
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 9, 1) + i * 86400000).toISOString().slice(0, 10));
  const result = {
    tickers,
    sectors,
    sectorNames,
    returns,
    nD,
    dates,
    corr,
    lastPrices: [500, 480, 420, 200, 350, 300],
    vols: [0.015, 0.016, 0.014, 0.035, 0.015, 0.02],
    betas: [1.0, 0.95, 0.9, 1.4, 0.95, 0.8],
    liquidMask: [true, true, true, true, true, true],
    benchmarkSeries: new Array(nD).fill(0.0002),
    combinedScale: 0,
    lastRegime: "calm",
    trendGateState: { currentState: "bear", maLen: 50, pctVsMA: -2.5 },
    nrbMacro: { stance: "neutral" },
    params: { topN: 4 },
    signalData: [
      { ticker: "LEAD1", sector: "Commercial Banks", signal: 1.2, weight: 0, fullBullWeight: 0.35, factors: { near52w: 0.9, lowVol: 0.6, sectorMom: 0.7, topo: 0.2 }, factorZ: { near52w: 1.64, lowVol: 2.4 }, overlays: { qualityMult: 1 }, catalyst: { score: 0.45, bonusPct: 15, types: ["bonus_share"] } },
      { ticker: "LEAD2", sector: "Commercial Banks", signal: 1.0, weight: 0, fullBullWeight: 0.30, factors: { near52w: 0.7, lowVol: 0.5, sectorMom: 0.7, topo: 0.1 }, factorZ: { near52w: 1.27, lowVol: 2.0 }, overlays: { qualityMult: 1 }, catalyst: null },
      { ticker: "CATCH", sector: "Commercial Banks", signal: 0.6, weight: 0, fullBullWeight: 0.20, factors: { near52w: 0.2, lowVol: 0.45, sectorMom: 0.7, topo: 0.0 }, factorZ: { near52w: 0.36, lowVol: 1.8 }, overlays: { qualityMult: 1 }, catalyst: null },
      { ticker: "FLAGGED", sector: "Commercial Banks", signal: 0.1, weight: 0, fullBullWeight: 0.0, factors: { near52w: 0.2, lowVol: 0.4, sectorMom: 0.7, topo: 0.0 }, factorZ: { near52w: 0.36, lowVol: 1.6 }, overlays: { qualityMult: 1 }, catalyst: { score: -0.85, types: ["red_flag"] } },
      { ticker: "UTIL1", sector: "Hydro", signal: -0.1, weight: 0, fullBullWeight: 0.15, factors: { near52w: -0.2, lowVol: 0.1, sectorMom: -0.3, topo: 0.0 }, factorZ: { near52w: -0.36, lowVol: 0.4 }, overlays: { qualityMult: 1 }, catalyst: null },
      { ticker: "KNIFE", sector: "Commercial Banks", signal: -1.1, weight: 0, fullBullWeight: 0.0, factors: { near52w: -1.5, lowVol: -1.2, sectorMom: 0.7, topo: -0.2 }, factorZ: { near52w: -2.73, lowVol: -4.8 }, overlays: { qualityMult: 1 }, catalyst: null },
    ],
  };

  const picks = buildStockPicks(result);
  const catchTickers = picks.catchUp.map(p => p.ticker);
  assert.ok(catchTickers.includes("CATCH"), `Expected healthy laggard CATCH in peer catch-up, got ${catchTickers}`);
  assert.ok(!catchTickers.includes("KNIFE"), "Falling knife must be excluded from peer catch-up");
  assert.ok(!catchTickers.includes("FLAGGED"), "Red-flag stock must be excluded from peer catch-up");
  const catchEntry = picks.catchUp.find(p => p.ticker === "CATCH");
  assert.ok(catchEntry.why.includes("LEAD1"), `Expected peer ticker LEAD1 in plain-English thesis: ${catchEntry.why}`);
  assert.match(catchEntry.short, /^LEAD1 and LEAD2 have moved first\. It trails similar stocks by \d+\.\d points\.$/);
  assert.equal(picks.catalysts.find(p => p.ticker === "LEAD1").short, "Recent 15% bonus share.");
  assert.ok([...picks.leaders, ...picks.cautions].every(p => p.short?.endsWith(".")), "Every pick needs a short reason");
  assert.ok(picks.catalysts.some(p => p.ticker === "LEAD1"), "Positive bonus share stock must appear in catalysts");
  assert.ok(picks.cautions.some(p => p.ticker === "FLAGGED"), "Red-flag stock must appear in cautions");
  assert.ok(picks.cautions.some(p => p.ticker === "KNIFE"), "Sharp high-vol drop must appear in cautions");
});

test("buildStockTearsheet and _computeRiskShares return valid ERC risk shares and same-sector competitors", async () => {
  const { buildStockTearsheet, _computeRiskShares } = await import("../src/quant/tearsheet.js");
  const nS = 3;
  const corr = new Float64Array([
    1.0, 0.6, 0.1,
    0.6, 1.0, 0.1,
    0.1, 0.1, 1.0,
  ]);
  const vols = [0.02, 0.02, 0.015];
  const rawWeights = [0.35, 0.35, 0.30];
  const shares = _computeRiskShares(rawWeights, corr, vols, nS);
  const totalShare = Object.values(shares).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(totalShare - 100) <= 0.3, `ERC risk shares must sum to ~100%, got ${totalShare}`);

  const nD = 30;
  const dates = Array.from({ length: nD + 1 }, (_, i) => new Date(Date.UTC(2026, 10, 1) + i * 86400000).toISOString().slice(0, 10));
  const result = {
    tickers: ["AAA", "BBB", "CCC"],
    sectors: [0, 0, 1],
    sectorNames: ["Banks", "Hydro"],
    returns: [new Array(nD).fill(0.002), new Array(nD).fill(0.004), new Array(nD).fill(0.001)],
    nD,
    dates,
    corr,
    lastPrices: [400, 500, 300],
    vols,
    betas: [1.0, 1.1, 0.8],
    liquidMask: [true, true, true],
    liquidityPct: [80, 90, 60],
    rawWeights,
    benchmarkSeries: new Array(nD).fill(0.001),
    combinedScale: 1,
    lastRegime: "calm",
    trendGateState: { currentState: "bull", maLen: 50, pctVsMA: 3.1 },
    nrbMacro: { stance: "accommodative" },
    params: { topN: 3 },
    prevSignals: { AAA: 0.7 },
    signalData: [
      { ticker: "AAA", sector: "Banks", signal: 0.9, weight: 0.35, fullBullWeight: 0.35, factors: { near52w: 0.4, lowVol: 0.5, sectorMom: 0.3, topo: 0.1 }, factorZ: { near52w: 0.73, lowVol: 2.0 }, overlays: { news: 0, fundamentals: 0.1, catalyst: 0, qualityMult: 1 } },
      { ticker: "BBB", sector: "Banks", signal: 0.8, weight: 0.35, fullBullWeight: 0.35, factors: { near52w: 0.6, lowVol: 0.3, sectorMom: 0.3, topo: 0.0 }, factorZ: { near52w: 1.09, lowVol: 1.2 }, overlays: { news: 0, fundamentals: 0, catalyst: 0, qualityMult: 1 } },
      { ticker: "CCC", sector: "Hydro", signal: 0.5, weight: 0.30, fullBullWeight: 0.30, factors: { near52w: 0.1, lowVol: 0.6, sectorMom: -0.1, topo: 0.2 }, factorZ: { near52w: 0.18, lowVol: 2.4 }, overlays: { news: 0, fundamentals: 0, catalyst: 0, qualityMult: 1 } },
    ],
  };

  const ts = buildStockTearsheet("aaa", result, { announcementsExtracted: [] }, []);
  assert.equal(ts.ticker, "AAA");
  assert.equal(ts.competitors.length, 1);
  assert.equal(ts.competitors[0].ticker, "BBB", "Competitors must only include same-sector peers excluding self");
  assert.equal(ts.priceHistory.length, nD);
  assert.equal(ts.competitors[0].path.length, nD, "Peers carry a price shape for the chart");
  assert.equal(buildStockTearsheet("UNKNOWN", result), null);
});

test("paperLedger initializes Day 0, skips duplicate dates, steps with fees/CGT/circuit-lock, and computes Spearman IC", async () => {
  const { computeSpearmanIC, stepPaperPortfolio, updatePaperLedger } = await import("../src/quant/paperLedger.js");
  const { shouldAcceptRemotePaperLedger } = await import("../src/services/dataService.js");

  const scores = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`S${i}`, i + 1]));
  const sameOrder = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`S${i}`, (i + 1) * 0.01]));
  const revOrder = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`S${i}`, -(i + 1) * 0.01]));
  assert.equal(computeSpearmanIC(scores, sameOrder), 1);
  assert.equal(computeSpearmanIC(scores, revOrder), -1);

  // Lower-circuit lock on -15% day prevents forced sale of LOCKED stock
  const prevState = {
    equity: 1.0, peak: 1.0, maxDD: 0, txDrag: 0, cgtDrag: 0, circuitLocks: 0,
    positions: {
      LOCKED: { weight: 0.5, wacc: 100, entryDate: "2026-10-01" },
      GAIN: { weight: 0.5, wacc: 100, entryDate: "2026-10-01" },
    },
  };
  const stepped = stepPaperPortfolio(
    prevState,
    { NEWCO: 1.0 },
    { LOCKED: -0.15, GAIN: 0.10, NEWCO: 0.0 },
    { LOCKED: 85, GAIN: 110, NEWCO: 200 },
    "2026-12-30"
  );
  assert.equal(stepped.state.circuitLocks, 1, "Lower-circuit -15% sell must be locked");
  assert.ok(stepped.state.positions.LOCKED && stepped.state.positions.LOCKED.weight > 0.3, "LOCKED must remain held");
  assert.ok(stepped.state.cgtDrag > 0, "Profitable exit of GAIN must incur CGT drag");
  assert.ok(stepped.state.txDrag > 0, "Rebalance must incur NEPSE transaction cost drag");

  // Full updatePaperLedger Day 0 -> idempotent repeat -> Day 1 step
  const nD = 25;
  const makeResult = (lastDate, lastRet) => ({
    tickers: ["A", "B", "C", "D", "E", "F", "G", "H"],
    sectors: [0, 0, 0, 0, 1, 1, 1, 1],
    sectorNames: ["Banks", "Hydro"],
    returns: Array.from({ length: 8 }, (_, idx) => {
      const row = new Array(nD).fill(0.001);
      row[nD - 1] = lastRet + idx * 0.001;
      return row;
    }),
    nD,
    dates: [...Array.from({ length: nD }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`), lastDate],
    corr: new Float64Array(64).fill(0.4),
    lastPrices: [100, 110, 120, 130, 140, 150, 160, 170],
    vols: new Array(8).fill(0.015),
    betas: new Array(8).fill(1.0),
    liquidMask: new Array(8).fill(true),
    benchmarkSeries: new Array(nD).fill(0.001),
    combinedScale: 1.0,
    lastRegime: "calm",
    trendGateState: { currentState: "bull", maLen: 50, pctVsMA: 2.0 },
    nrbMacro: { stance: "neutral" },
    params: { topN: 4 },
    signalData: ["A", "B", "C", "D", "E", "F", "G", "H"].map((t, i) => ({
      ticker: t, sector: i < 4 ? "Banks" : "Hydro", signal: 1 - i * 0.2,
      weight: i < 4 ? 0.25 : 0, fullBullWeight: i < 4 ? 0.25 : 0,
      factors: { near52w: 1 - i * 0.2, lowVol: 0.5, sectorMom: 0.2, topo: 0.1 },
      overlays: { qualityMult: 1 },
    })),
  });

  const day0 = updatePaperLedger(null, makeResult("2026-12-29", 0.002));
  assert.equal(day0.updated, true);
  assert.equal(day0.ledger.sessions, 0);

  const dup = updatePaperLedger(day0.ledger, makeResult("2026-12-29", 0.002));
  assert.equal(dup.updated, false);
  assert.equal(dup.reason, "already_recorded");

  const day1 = updatePaperLedger(day0.ledger, makeResult("2026-12-30", 0.01));
  assert.equal(day1.updated, true);
  assert.equal(day1.ledger.sessions, 1);
  assert.equal(day1.ledger.entries.length, 2);

  // Sync guard protects newer local ledger from stale remote overwrite
  assert.equal(shouldAcceptRemotePaperLedger(day1.ledger, day0.ledger), false);
  assert.equal(shouldAcceptRemotePaperLedger(day0.ledger, day1.ledger), true);
  assert.equal(shouldAcceptRemotePaperLedger(day0.ledger, { bad: true }), false);
});

