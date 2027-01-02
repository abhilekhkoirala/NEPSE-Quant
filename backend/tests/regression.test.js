// Regression tests for the December 2026 audit. Runs on its own temporary data
// folder with a synthetic market, so it never touches backend/data.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = mkdtempSync(join(tmpdir(), "nepse-test-"));
process.env.NEPSE_DATA_DIR = DIR;
test.after(() => rmSync(DIR, { recursive: true, force: true }));

const { createApp } = await import("../src/app.js");
const data = await import("../src/services/dataService.js");
const pipeline = await import("../src/services/pipelineService.js");
const ledgerMod = await import("../src/quant/paperLedger.js");
const { updatePaperLedger, stepPaperPortfolio, migrateLedger, isValidLedger, MAX_MISSING_SESSIONS } = ledgerMod;
const { computeERCWeights, buildShrunkCov } = await import("../src/quant/portfolioWeights.js");
const { _computeRiskShares, buildStockTearsheet } = await import("../src/quant/tearsheet.js");
const { walkForward } = await import("../src/quant/backtest.js");
const { rollingRegime, computeTrendGate } = await import("../src/quant/regime.js");
const { corrMatEWMA } = await import("../src/quant/correlation.js");
const { turnoverLiquidityMask, activeMaskAt } = await import("../src/quant/signals.js");
const { parseCSVData, parseSectorCSV } = await import("../src/data/csv.js");
const { hasLateDates, findLedgerInputProblems } = await import("../src/data/validate.js");
const { sanitizeParams } = await import("../src/api/backtests.js");
const { buildStockPicks } = await import("../src/quant/stockPicker.js");
const { mkRng } = await import("../src/quant/random.js");
const { DEFAULT_PARAMS } = await import("../src/config/constants.js");

// ── Synthetic market: Mon–Fri sessions ending on `lastDate` ────────────────
function weekdaysEnding(lastDate, n) {
  const out = [];
  for (let ms = Date.parse(lastDate); out.length < n; ms -= 86400000) {
    const dow = new Date(ms).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out.reverse();
}
const ALL_DATES = weekdaysEnding("2026-12-31", 330);
const TICKERS = Array.from({ length: 160 }, (_, i) => `T${String(i).padStart(3, "0")}X`);
const SECTORS = ["Banks", "Hydro", "Life", "Finance", "Hotels"];
const MARKET = (() => {
  const rng = mkRng(7);
  const index = [2000];
  const prices = TICKERS.map(() => [200 + rng() * 300]);
  for (let d = 1; d < ALL_DATES.length; d++) {
    const m = (rng() - 0.48) * 0.02;
    index.push(index[d - 1] * (1 + m));
    prices.forEach(p => p.push(p[d - 1] * (1 + m + (rng() - 0.5) * 0.02)));
  }
  return { index, prices };
})();

// CSV files as they would look after a scrape on `lastDate`
function csvFiles(lastDate, { tickers = TICKERS } = {}) {
  const n = ALL_DATES.indexOf(lastDate) + 1;
  const rows = (head, cell) => [head, ...ALL_DATES.slice(0, n).map((d, i) => cell(d, i))].join("\n") + "\n";
  const idx = tickers.map(t => TICKERS.indexOf(t));
  return {
    "nepse_prices.csv": rows(["Date", ...tickers].join(","), (d, i) => [d, ...idx.map(k => MARKET.prices[k][i].toFixed(4))].join(",")),
    "nepse_turnover.csv": rows(["Date", ...tickers].join(","), (d, i) => [d, ...idx.map(k => 1e6 + k * 1000 + i)].join(",")),
    "nepse_index.csv": rows("Date,NEPSE", (d, i) => `${d},${MARKET.index[i].toFixed(4)}`),
    "nepse_sectors.csv": ["symbol,name,sector", ...tickers.map((t, i) => `${t},Company ${i},${SECTORS[i % 5]}`)].join("\n") + "\n",
  };
}
function writeFiles(files) {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(DIR, name), text);
  data.invalidateRaw();
}
async function resultFor(lastDate, opts) {
  writeFiles(csvFiles(lastDate, opts));
  return pipeline.runPipeline(data.loadRaw(), DEFAULT_PARAMS, []);
}
const day = k => ALL_DATES[ALL_DATES.length - 1 - k];

// ── Paper ledger ───────────────────────────────────────────────────────────
test("C5: a run after missed days records every session, with the same index return and no phantom trades", async () => {
  const day0 = updatePaperLedger(null, await resultFor(day(6))).ledger;
  const start = updatePaperLedger(day0, await resultFor(day(5))).ledger;
  const jumped = updatePaperLedger(start, await resultFor(day(0)));
  assert.equal(jumped.sessionsAdded, 5);
  assert.equal(jumped.ledger.sessions, 6);
  assert.deepEqual(jumped.ledger.entries.slice(2).map(e => e.date), [day(4), day(3), day(2), day(1), day(0)]);

  const i0 = ALL_DATES.indexOf(day(5));
  assert.ok(Math.abs(jumped.ledger.benchmarkEquity - MARKET.index.at(-1) / MARKET.index[i0 - 1]) < 1e-4, "index return covers every session");

  // The targets locked on day 5 trade at the first missed close, then are held
  const first = jumped.ledger.entries[2].equities.topLeaders;
  const weights = start.pendingTargets.topLeaders;
  let expected = 1;
  for (const [t, w] of Object.entries(weights)) {
    const row = MARKET.prices[TICKERS.indexOf(t)];
    expected += w * (row[i0 + 5] / row[i0 + 1] - 1);
  }
  const held = jumped.ledger.entries[6].equities.topLeaders;
  assert.ok(Math.abs(held - first * expected) < 2e-3, `${held} vs ${first * expected}`);
  assert.deepEqual(Object.keys(jumped.ledger.portfolios.topLeaders.positions).sort(), Object.keys(weights).sort());
  const missed = jumped.ledger.entries.slice(2, 6);
  assert.ok(missed.every(e => e.catchUpSession === true));
  assert.equal(jumped.ledger.entries[6].catchUpSession, undefined);
  // Signals were locked for the next session only, so only that one is graded
  assert.ok(missed[0].factorIC && Number.isFinite(missed[0].factorIC.near52w));
  assert.ok(missed.slice(1).every(e => e.factorIC === null));
  assert.equal(jumped.ledger.rollingFactorIC.near52w.samples, 2);
});

test("A change to the model's cash rule closes its record and starts a new one, without touching the picks", async () => {
  const bear = r => ({ ...r, trendGateState: { currentState: "bear", maLen: 50, pctVsMA: -3 } });
  const scaled = (r, f) => bear({ ...r, combinedScale: f, params: { ...r.params, bearFloor: f }, signalData: r.signalData.map(d => ({ ...d, weight: d.fullBullWeight * f })) });
  const [r0, r1, r2, r3] = [await resultFor(day(3)), await resultFor(day(2)), await resultFor(day(1)), await resultFor(day(0))];
  const before = updatePaperLedger(updatePaperLedger(null, scaled(r0, 0)).ledger, scaled(r1, 0)).ledger;
  assert.deepEqual(before.modelHistory, []);

  // The live ledger predates stored rules, and must be read as the all-cash rule
  const { model, modelHistory, ...unstamped } = before;
  for (const ledger of [before, unstamped]) {
    const same = updatePaperLedger(ledger, scaled(r2, 0)).ledger;
    assert.deepEqual(same.modelHistory, [], "same rule, same record");

    const next = updatePaperLedger(ledger, scaled(r2, 0.25)).ledger;
    assert.equal(next.modelHistory.length, 1);
    const [old] = next.modelHistory;
    assert.deepEqual([old.from, old.to, old.sessions, old.equity, old.rules.bearFloor], [day(3), day(1), 2, 1, 0]);
    assert.equal(old.benchmark, next.benchmarkEquity);
    assert.deepEqual([next.model.since, next.model.rules.bearFloor], [day(1), 0.25]);
    assert.equal(next.entries.at(-1).modelRestarted, true);
    assert.deepEqual([next.portfolios.balanced.equity, next.portfolios.balanced.positions], [1, {}], "starts in cash");
    for (const k of ["topLeaders", "peerCatchUp"]) assert.deepEqual(next.portfolios[k], same.portfolios[k]);

    const later = updatePaperLedger(next, scaled(r3, 0.25)).ledger;
    const invested = Object.values(later.portfolios.balanced.positions).reduce((x, p) => x + p.weight, 0);
    assert.ok(invested > 0.2 && invested < 0.26);
    assert.ok(Math.abs(later.portfolios.balanced.equity - (1 - invested * 0.0045)) < 1e-5, "buys at the next close and pays the fee from 1.0");
    assert.equal(later.modelHistory.length, 1, "restarts once");
    assert.equal(later.entries.at(-1).modelRestarted, undefined);

    // Changing it back closes a record that held shares, at that day's prices
    const back = updatePaperLedger(next, scaled(r3, 0)).ledger;
    assert.equal(back.modelHistory.length, 2);
    assert.notEqual(back.modelHistory[1].equity, next.portfolios.balanced.equity);
    assert.equal(back.modelHistory[1].sessions, 1);
    assert.equal(back.portfolios.balanced.equity, 1);
  }
});

test("The site's defaults and its Balanced preset match the backend's", async () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "frontend", "src");
  const { DEFAULT_PARAMS: site } = await import(join(src, "lib", "api", "defaultParams.js"));
  const { presetOf } = await import(join(src, "features", "backtests", "presets.js"));
  assert.deepEqual(site, DEFAULT_PARAMS);
  assert.equal(presetOf(DEFAULT_PARAMS), "balanced");
});

test("Day 0 only locks the picks: they are bought at the next close, with the run's own fee", async () => {
  const [r0, r1, r2] = [await resultFor(day(2)), await resultFor(day(1)), await resultFor(day(0))];
  const { ledger: d0 } = updatePaperLedger(null, r0);
  assert.deepEqual([d0.portfolios.topLeaders.equity, d0.portfolios.topLeaders.positions], [1, {}]);
  const free = r => ({ ...r, params: { ...r.params, txCost: 0 } });
  const d1 = updatePaperLedger(d0, r1).ledger;
  const p = d1.portfolios.topLeaders;
  const invested = Object.values(p.positions).reduce((a, x) => a + x.weight, 0);
  // Only the fee shows on the day they are bought, not that day's return
  assert.ok(invested > 0.99 && Math.abs(p.equity - (1 - invested * 0.0045)) < 1e-5);
  assert.equal(updatePaperLedger(d0, free(r1)).ledger.portfolios.topLeaders.equity, 1);
  const [t, pos] = Object.entries(p.positions)[0];
  assert.ok(Math.abs(pos.wacc - MARKET.prices[TICKERS.indexOf(t)][ALL_DATES.indexOf(day(1))]) < 1e-3);

  // A record from before this rule holds its shares for one session, then carries on
  const { pendingTargets, ...oldRecord } = d1;
  const next = updatePaperLedger(oldRecord, r2).ledger;
  assert.equal(next.portfolios.topLeaders.txDrag, p.txDrag, "no trades");
  assert.deepEqual(Object.keys(next.portfolios.topLeaders.positions), Object.keys(p.positions));
  assert.ok(next.pendingTargets.topLeaders);
  assert.equal(next.inceptionDate, d0.inceptionDate);
});

test("A locked pick with no price that day is not bought", () => {
  const cash = { equity: 1, peak: 1, maxDD: 0, txDrag: 0, cgtDrag: 0, circuitLocks: 0, positions: {} };
  const s = stepPaperPortfolio(cash, { AAA: 0.5, BBB: 0.5 }, {}, { BBB: 100 }, "2026-12-21").state;
  assert.deepEqual(Object.keys(s.positions), ["BBB"]);
  assert.ok(Math.abs(s.equity - (1 - 0.5 * 0.0045)) < 1e-9);
});

test("C6: a held stock missing from the price file is frozen, not sold, and catches up when it returns", () => {
  const state = { equity: 1, peak: 1, maxDD: 0, txDrag: 0, cgtDrag: 0, circuitLocks: 0, markedDate: "2026-12-20",
    positions: { AAA: { weight: 0.5, wacc: 100, lastPrice: 100, entryDate: "2026-12-01" }, BBB: { weight: 0.5, wacc: 100, lastPrice: 100, entryDate: "2026-12-01" } } };
  const s1 = stepPaperPortfolio(state, { BBB: 1 }, { BBB: 0 }, { BBB: 100 }, "2026-12-21");
  assert.equal(s1.turnover, 0, "AAA cannot be sold, so there is no cash to buy BBB");
  assert.equal(s1.state.positions.AAA.weight, 0.5);
  assert.equal(s1.state.positions.AAA.missingSince, "2026-12-20");
  assert.equal(s1.state.txDrag, 0);

  const back = stepPaperPortfolio(s1.state, null, { AAA: 0.1, BBB: 0 }, { AAA: 110, BBB: 100 }, "2026-12-22");
  assert.ok(Math.abs(back.state.equity - 1.05) < 1e-9);
  assert.equal(back.state.positions.AAA.missingSince, undefined);

  // Gone for good: sold at the last known price, with tax on the real gain
  let s = { ...state, positions: { AAA: { weight: 1, wacc: 50, lastPrice: 100, entryDate: "2026-12-01" } } };
  for (let i = 1; i < MAX_MISSING_SESSIONS; i++) s = stepPaperPortfolio(s, {}, {}, {}, "2026-12-21").state;
  assert.ok(s.positions.AAA);
  s = stepPaperPortfolio(s, {}, {}, {}, "2026-12-21").state;
  assert.equal(s.positions.AAA, undefined);
  assert.ok(Math.abs(s.cgtDrag - 2.5) < 1e-6, `5% tax on a 50% gain (got ${s.cgtDrag})`);
});

test("The T-bill line holds each bill for 91 days, then rolls into the newest rate", async () => {
  const { tbillGrowth } = await import("../src/quant/tbill.js");
  const rates = [{ date: "2026-01-01", rate: 3.65 }, { date: "2026-02-01", rate: 7.3 }];
  assert.equal(tbillGrowth("2026-01-01", "2026-01-01", rates).value, 1);
  const held = tbillGrowth("2026-01-01", "2026-04-01", rates); // day 90, still the first bill
  assert.ok(Math.abs(held.value - 1.009) < 1e-9);
  assert.equal(held.rate, 3.65);
  const rolled = tbillGrowth("2026-01-01", "2026-04-12", rates); // 91 days, then 10 in the next bill
  assert.ok(Math.abs(rolled.value - 1.0091 * 1.002) < 1e-9);
  assert.equal(rolled.rateDate, "2026-02-01");
  assert.equal(tbillGrowth(null, "2026-04-12", rates), null);
});

test("Fetched T-bill auctions join the built-in rates, and bad rows or a missing file change nothing", async () => {
  const { tbillRates, TBILL_RATES } = await import("../src/quant/tbill.js");
  assert.deepEqual(tbillRates(null), { rates: TBILL_RATES, checkedAt: "2027-01-02" });
  const file = { checked_at: "2027-03-25T17:00:00+05:45", rates: [
    { date_bs: "2083-09-07", rate: 0.6695 }, { date_bs: "2083-12-09", rate: 1.2 },
    { date_bs: "2083-12-16", rate: 50 }, { date_bs: "2083-13-01", rate: 1 }, { date_bs: null, rate: 1 },
  ] };
  const { rates, checkedAt } = tbillRates(file);
  assert.deepEqual(rates, [...TBILL_RATES, { date: "2027-03-23", rate: 1.2 }]);
  assert.equal(checkedAt, "2027-03-25");
});

test("The live record API compares each record with T-bills from its own first day", async () => {
  const p = { equity: 1, maxDD: 0, positions: {} };
  writeFileSync(join(DIR, "paper_ledger.json"), JSON.stringify({
    version: 2, inceptionDate: "2026-12-23", lastDate: "2027-01-22", sessions: 2, benchmarkEquity: 1,
    portfolios: { topLeaders: p, peerCatchUp: p, balanced: p },
    model: { since: "2027-01-04", rules: {}, sessionsAtStart: 1, benchmarkAtStart: 1 },
    modelHistory: [{ from: "2026-12-23", to: "2027-01-04", sessions: 1, rules: {}, equity: 1, maxDD: 0, benchmark: 1 }],
    entries: ["2026-12-23", "2027-01-22"].map(date => ({ date, equities: { topLeaders: 1, benchmark: 1 } })),
  }));
  const server = createApp().listen(0);
  try {
    await new Promise(r => server.once("listening", r));
    const d = await fetch(`http://127.0.0.1:${server.address().port}/api/paper-ledger`).then(r => r.json());
    assert.deepEqual(d.summary.tbill, { retPct: 0.06, rate: 0.6695, rateDate: "2026-12-22", checkedAt: "2027-01-02" });
    assert.deepEqual([d.modelTbillRetPct, d.modelHistory[0].tbillRetPct], [0.03, 0.02]);
    assert.deepEqual(d.entries.map(e => e.equities.tbill), [1, 1.00055]);
  } finally {
    await new Promise(r => server.close(r));
    rmSync(join(DIR, "paper_ledger.json"));
  }
});

test("Old ledgers move back one day, pay the Day-0 fee once, and are valid", () => {
  const p = { equity: 1, peak: 1, maxDD: 0, txDrag: 0, cgtDrag: 0, circuitLocks: 0, positions: { AAA: { weight: 1, wacc: 10, entryDate: "2026-12-24" } } };
  const v1 = { version: 1, inceptionDate: "2026-12-24", lastDate: "2026-12-24", sessions: 0, benchmarkEquity: 1,
    portfolios: { topLeaders: p, peerCatchUp: p, balanced: { ...p, positions: {} } }, entries: [{ date: "2026-12-24", equities: {}, dailyReturns: {} }] };
  const v2 = migrateLedger(v1);
  assert.equal(v2.lastDate, "2026-12-23");
  assert.equal(v2.portfolios.topLeaders.positions.AAA.entryDate, "2026-12-23");
  assert.equal(v2.portfolios.topLeaders.equity, 0.9955);
  assert.equal(v2.portfolios.balanced.equity, 1);
  assert.equal(migrateLedger(v2), v2);
  assert.ok(isValidLedger(v2));
  assert.equal(migrateLedger({ ...v1, sessions: 3 }).portfolios.topLeaders.equity, 1, "equity with recorded sessions is left alone");
});

test("C6: the ledger script refuses damaged ledgers and incomplete data without writing", () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "update_paper_ledger.js");
  const run = () => spawnSync(process.execPath, [script], { env: { ...process.env, NEPSE_DATA_DIR: DIR }, encoding: "utf8" });
  const file = join(DIR, "paper_ledger.json");
  writeFiles(csvFiles(day(1)));

  writeFileSync(file, "{ broken");
  assert.equal(run().status, 1);
  assert.equal(readFileSync(file, "utf8"), "{ broken");
  rmSync(file);

  assert.equal(run().status, 0);
  const good = readFileSync(file, "utf8");
  writeFiles(csvFiles(day(0), { tickers: TICKERS.slice(0, 60) }));
  assert.equal(run().status, 3, "partial scrape");
  writeFiles({ ...csvFiles(day(0)), "nepse_index.csv": csvFiles(day(1))["nepse_index.csv"] });
  assert.equal(run().status, 3, "index file from an earlier day");
  assert.equal(readFileSync(file, "utf8"), good);
  writeFiles(csvFiles(day(0)));
  assert.equal(run().status, 0);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).sessions, 1);
  rmSync(file);
});

test("Price files with the old one-day-late dates are recognised", () => {
  const good = ALL_DATES.slice(-60);
  const late = good.map(d => new Date(Date.parse(d) + 86400000).toISOString().slice(0, 10));
  assert.equal(hasLateDates(good), false);
  assert.equal(hasLateDates(late), true);
  assert.ok(findLedgerInputProblems({ dates: late, tickers: TICKERS, benchmarkReturns: [], benchmarkLastDate: late.at(-1) }).some(p => p.includes("one day late")));
});

// ── Quant math ─────────────────────────────────────────────────────────────
test("C7: ERC hits its risk budgets even for strongly negative correlations", () => {
  const cases = [{ corr: [1, -0.95, -0.95, 1], vols: [0.02, 0.08], b: [1, 1.86] }];
  const rng = mkRng(3);
  for (let k = 0; k < 60; k++) {
    const M = 2 + Math.floor(rng() * 10);
    const F = Array.from({ length: M }, () => [rng() - 0.5, rng() - 0.5, rng() - 0.5]);
    const corr = [];
    for (let i = 0; i < M; i++) for (let j = 0; j < M; j++) {
      const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      corr.push(i === j ? 1 : dot(F[i], F[j]) / Math.sqrt(dot(F[i], F[i]) * dot(F[j], F[j])));
    }
    cases.push({ corr, vols: F.map(() => 0.01 + rng() * 0.05), b: F.map(() => 0.7 + rng() * 0.6) });
  }
  for (const { corr, vols, b } of cases) {
    const M = vols.length, sel = vols.map((_, i) => i);
    const w = computeERCWeights(sel, corr, M, vols, b);
    const cov = buildShrunkCov(sel, corr, M, vols, 0.25);
    const contrib = sel.map(i => w[i] * sel.reduce((s, j) => s + cov[i * M + j] * w[j], 0));
    const tot = contrib.reduce((x, y) => x + y, 0), bSum = b.reduce((x, y) => x + y, 0);
    sel.forEach(i => assert.ok(Math.abs(contrib[i] / tot - b[i] / bSum) < 1e-4, `asset ${i} of ${M}`));
  }
  // H2: the tearsheet reports those same shares
  const { corr, vols } = cases[0];
  const w = computeERCWeights([0, 1], corr, 2, vols, [1, 1], 0.006, 0.15);
  assert.deepEqual(_computeRiskShares(w, corr, vols, 2, 0.15), { 0: 50, 1: 50 });
});

test("C8: Sharpe is 0, not minus two million, when the model never leaves cash", async () => {
  const nD = 260;
  const rets = Array.from({ length: 12 }, () => new Array(nD).fill(-0.002));
  const out = await walkForward(rets, rets.map((_, i) => i % 3), 3, new Array(nD).fill("calm"), 60, 20, 20, 0.15, 8, 0.0045,
    0.55, 0.45, 0.95, 0.25, 0.28, 0.15, 0.3, { benchmarkReturns: new Array(nD).fill(-0.002), trendMA: 20 });
  assert.equal(out.m.sharpe, 0);
  assert.equal(out.m.returnOverVol, 0);
  assert.ok(out.splitHalfMetrics.every(h => h.sharpe === 0));
});

test("H1: the regime series ends with a reading on the latest close and past readings do not move", async () => {
  const raw = (writeFiles(csvFiles(day(0))), data.loadRaw());
  const full = await rollingRegime(raw.returns, 60, 20, raw.dates);
  assert.equal(full.at(-1).day, raw.nD);
  const cut = raw.nD - 7;
  const part = await rollingRegime(raw.returns.map(r => r.slice(0, cut)), 60, 20, raw.dates);
  for (const p of part.slice(0, -1)) assert.deepEqual(full.find(x => x.day === p.day), p);
});

test("H4: the backtest never uses returns after the rebalance close", async () => {
  const raw = data.loadRaw();
  const run = rets => walkForward(rets, raw.sectors, raw.sectorNames.length, new Array(raw.nD).fill("calm"), 60, 20, 20, 0.15, 8,
    0.0045, 0.55, 0.45, 0.95, 0.25, 0.28, 0.15, 0.3, { dates: raw.dates, trendMA: 20 });
  const a = await run(raw.returns);
  const cut = 200;
  const b = await run(raw.returns.map(r => r.map((x, t) => (t > cut ? -x : x))));
  for (let k = 0; a.curve[k].day <= cut; k++) assert.deepEqual(b.curve[k], a.curve[k]);
});

test("H5: illiquid stocks rank below every tradeable stock", async () => {
  const res = await resultFor(day(0));
  const firstIlliquid = res.signalData.findIndex(d => !d.liquid);
  assert.ok(firstIlliquid > 0, "the synthetic market has illiquid stocks");
  assert.ok(res.signalData.slice(firstIlliquid).every(d => !d.liquid));
});

test("Correlation of a recent IPO uses only shared days", () => {
  const rng = mkRng(5);
  const a = Array.from({ length: 60 }, (_, t) => (rng() - 0.5) * (t < 40 ? 0.001 : 0.05));
  const b = a.map((x, t) => (t < 40 ? NaN : 2 * x));
  const C = corrMatEWMA([a, b, a.map((x, t) => (t < 55 ? NaN : x))], 0, 60);
  assert.ok(Math.abs(C[1] - 1) < 1e-9, `perfectly correlated pair (got ${C[1]})`);
  assert.equal(C[2], 0, "five shared days are too few");
});

test("Halted stocks are excluded when there is no turnover file", () => {
  const rets = [new Array(60).fill(0), Array.from({ length: 60 }, (_, t) => (t % 2 ? 0.01 : -0.01))];
  assert.deepEqual(turnoverLiquidityMask(null, rets, 60, activeMaskAt(rets, 60)), [false, true]);
});

test("Unmapped tickers become Other, and tearsheets start at the first real price", async () => {
  const files = csvFiles(day(0));
  const meta = parseSectorCSV(files["nepse_sectors.csv"].split("\n").filter(l => !l.startsWith("T003X")).join("\n"));
  const raw = parseCSVData(files["nepse_prices.csv"], meta);
  assert.equal(raw.sectorNames[raw.sectors[3]], "Other");
  assert.equal(raw.sectorNames[raw.sectors[4]], SECTORS[4]);

  const res = await resultFor(day(0));
  const t = res.signalData[0].ticker, i = res.tickers.indexOf(t);
  const returns = res.returns.map((r, k) => (k === i ? r.map((x, d) => (d < res.nD - 30 ? NaN : x)) : r));
  assert.equal(buildStockTearsheet(t, { ...res, returns }).priceHistory.length, 30);
});

test("Cash-mode wording matches whether the index is above or below its average", async () => {
  const res = await resultFor(day(0));
  const note = pct => buildStockPicks({ ...res, combinedScale: 0, trendGateState: { currentState: "bear", maLen: 50, pctVsMA: pct } }).marketGate.note;
  assert.match(note(-2.5), /2\.5% below its 50-day average/);
  assert.match(note(0.8), /0\.8% above its 50-day average, but the uptrend is not confirmed/);
  const part = buildStockPicks({ ...res, combinedScale: 0.24, trendGateState: { currentState: "bear", maLen: 50, pctVsMA: -2.5 } });
  assert.equal(part.marketGate.inCashMode, false);
  assert.match(part.marketGate.note, /^NEPSE is 2\.5% below its 50-day average, so the model keeps only 24% in shares/);
});

// ── API and data sync ──────────────────────────────────────────────────────
test("Blank backtest settings use the default instead of 0", () => {
  for (const blank of [null, "", "  "]) assert.equal(sanitizeParams({ txCost: blank }).params.txCost, DEFAULT_PARAMS.txCost);
  assert.ok(sanitizeParams({ txCost: false }).error);
  assert.equal(sanitizeParams({ txCost: 0 }).params.txCost, 0);
  assert.equal(sanitizeParams({ topN: "12" }).params.topN, 12);
});

test("Portfolio CSV parsing takes linear time and still handles quotes", () => {
  const started = Date.now();
  data.parsePortfolioCSV("Scrip,Current Balance\n" + '"a",'.repeat(120_000));
  data.parsePortfolioCSV("Scrip,Current Balance\n" + '"a",\n'.repeat(80_000));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
  assert.deepEqual(data.parsePortfolioCSV('"Scrip","Current Balance","WACC"\r\n"NABIL","1,234","456.5"\r\n'),
    [{ symbol: "NABIL", quantity: 1234, wacc: 456.5 }]);
});

test("H6: sync guards reject wiped, junk-dated and undated files", () => {
  const p = { equity: 1.02, positions: {} };
  const ledger = (over = {}) => ({ version: 2, inceptionDate: "2026-12-01", lastDate: "2026-12-24", sessions: 9, benchmarkEquity: 1,
    portfolios: { topLeaders: p, peerCatchUp: p, balanced: p }, entries: [{}], ...over });
  const ok = data.shouldAcceptRemotePaperLedger;
  assert.equal(ok(ledger(), ledger({ lastDate: "2026-12-25", sessions: 10 })), true);
  assert.equal(ok(ledger(), ledger({ lastDate: "2026-12-30", sessions: 0 })), false, "wiped");
  assert.equal(ok(ledger(), ledger({ lastDate: "zzz", sessions: 10 })), false);
  assert.equal(ok(null, ledger({ lastDate: "zzz" })), false);
  assert.equal(ok(ledger({ version: 1 }), ledger({ lastDate: "2026-12-23" })), true, "date-corrected upgrade");
  assert.equal(ok(ledger(), ledger({ version: 1, lastDate: "2026-12-30" })), false);

  const feat = (mode, at) => ({ extractor_mode: mode, extracted_at: at, nrbMacro: { stance: "neutral" } });
  const accept = data.shouldAcceptRemoteFilingFeatures;
  assert.equal(accept(feat("deterministic", "2026-12-24"), feat("deterministic", undefined)), false);
  assert.equal(accept(feat("inkling-2", "2026-12-24"), feat("deterministic", "2026-12-26")), false);
  assert.equal(accept(feat("inkling-2", "2026-12-01"), feat("deterministic", "2026-12-26")), true, "LLM file frozen for weeks");
  assert.equal(accept(feat("deterministic", "2026-12-26"), feat("inkling-2", "2026-12-01")), false);
});

const respond = files => async url => {
  const text = files[url.split("/").pop()];
  return text === undefined ? { ok: false, status: 404 } : { ok: true, text: async () => text };
};

test("H6: market CSVs are replaced together or not at all", async () => {
  writeFiles(csvFiles(day(1)));
  const before = readFileSync(join(DIR, "nepse_prices.csv"), "utf8");
  const fresh = csvFiles(day(0));
  const sync = files => data.syncRemoteData({ baseUrl: "http://snapshot", brain2Url: "", fetchImpl: respond(files) });

  const { ["nepse_turnover.csv"]: _gone, ...partial } = fresh;
  let res = await sync(partial);
  assert.equal(res.ok, false);
  assert.equal(res.status, "failed");
  res = await sync({ ...fresh, "nepse_turnover.csv": csvFiles(day(1))["nepse_turnover.csv"] });
  assert.equal(res.ok, false, "files from different days");
  res = await sync(csvFiles(day(0), { tickers: TICKERS.slice(0, 40) }));
  assert.equal(res.ok, false, "40 stocks is not a full scrape");
  assert.equal(readFileSync(join(DIR, "nepse_prices.csv"), "utf8"), before);

  const version = data.getDataVersion();
  res = await sync(fresh);
  assert.equal(res.ok, true);
  assert.equal(res.status, "partial", "optional files were missing");
  assert.equal(data.loadRaw().dates.at(-1), day(0));
  assert.ok(data.getDataVersion() > version);
});

test("New prices download while a request waits, and a failed download is retried after a minute", async () => {
  const { createFreshData } = await import("../src/services/freshData.js");
  let clock = 0, calls = 0, applied = 0, reply = { ok: false, status: "failed", errors: [{ file: "x", error: "timeout" }] };
  const sync = async () => { calls++; return reply; };
  const fresh = createFreshData({ enabled: () => true, sync, apply: async () => { applied++; }, now: () => clock });

  await Promise.all([fresh.ensure(), fresh.ensure()]);
  assert.equal(calls, 1, "requests share one download");
  assert.equal(fresh.updateFailed(), true);
  clock = 59_000; await fresh.ensure();
  assert.equal(calls, 1);
  reply = { ok: true, status: "updated", updatedFiles: ["nepse_prices.csv"], errors: [] };
  clock = 60_000; await fresh.ensure();
  assert.equal(calls, 2);
  assert.equal(fresh.updateFailed(), false);
  assert.equal(applied, 2, "the request also waits for the new files to be used");
  clock += 29 * 60_000; await fresh.ensure();
  assert.equal(calls, 2);
  clock += 60_000; await fresh.ensure();
  assert.equal(calls, 3);

  // A download that hangs must not hang the page, and a thrown error counts as a failure
  const stuck = createFreshData({ enabled: () => true, sync: () => new Promise(() => {}), maxWaitMs: 5 });
  await stuck.ensure();
  const broken = createFreshData({ enabled: () => true, sync: async () => { throw new Error("no"); } });
  await broken.ensure();
  assert.equal(broken.updateFailed(), true);
  const off = createFreshData({ enabled: () => false, sync: () => assert.fail("local runs never download") });
  await off.ensure();
});

test("The site says when its prices are old", async () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "frontend", "src", "lib", "freshness.js");
  const { oldPricesNotice } = await import(src);
  const at = iso => Date.parse(iso);
  assert.equal(oldPricesNotice({ asOfDate: "2027-01-01" }, at("2027-01-04T12:00:00Z")), null, "a weekend is not old");
  assert.equal(oldPricesNotice({ asOfDate: "2027-01-01" }, at("2027-01-06T12:00:00Z")), null);
  assert.match(oldPricesNotice({ asOfDate: "2026-12-24" }, at("2027-01-02T12:00:00Z")), /^These prices are old\. They are from Dec 24/);
  assert.match(oldPricesNotice({ asOfDate: "2027-01-01", updateFailed: true }, at("2027-01-02T12:00:00Z")), /could not be downloaded.*Jan 1/);
  assert.equal(oldPricesNotice({ asOfDate: null, updateFailed: true }), null);
});

async function withServer(fn) {
  const server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  // A tiny browser: remembers its own cookie
  const visitor = () => {
    let cookie = "";
    return async (path, body) => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.get("set-cookie");
      if (set) cookie = set.split(";")[0];
      return { status: res.status, headers: res.headers, json: await res.json(), cookie: set };
    };
  };
  try { await fn(visitor); } finally { await new Promise(r => server.close(r)); }
}

test("C9: portfolios and custom settings stay with the visitor who sent them", async () => {
  writeFiles(csvFiles(day(0)));
  await withServer(async visitor => {
    const anna = visitor(), bina = visitor();
    const first = await anna("/api/backtests", {});
    assert.equal(first.status, 200);
    assert.equal(first.cookie, null, "no cookie until there is something to keep");

    const up = await anna("/api/portfolio/upload", { csv: `Scrip,Current Balance,WACC\n${TICKERS[0]},1234,456\n` });
    assert.match(up.cookie, /HttpOnly/i);
    assert.match(up.cookie, /SameSite=Lax/i);
    assert.equal((await anna("/api/portfolio/holdings")).json.count, 1);
    const other = await bina("/api/portfolio/holdings");
    assert.equal(other.json.count, 0);
    assert.ok(!JSON.stringify(other.json).includes("1234"));
    assert.ok(!JSON.stringify((await bina("/api/portfolio/bridge-trades")).json).includes('"units":1234'));

    const custom = await anna("/api/backtests", { params: { topN: 7, trendMA: 0 } });
    assert.equal(custom.json.params.topN, 7);
    assert.equal((await anna("/api/backtests/current")).json.params.topN, 7);
    assert.equal((await bina("/api/backtests/current")).json.params.topN, DEFAULT_PARAMS.topN);
    const held = r => r.json.signalData.filter(d => d.fullBullWeight > 0).length;
    assert.ok(held(await anna("/api/signals")) <= 7);
    assert.ok(held(await bina("/api/signals")) > 7);

    // New data keeps each visitor on their own settings; reset returns to the shared run
    writeFiles(csvFiles(day(0)));
    await pipeline.refreshAll();
    assert.equal((await anna("/api/backtests/current")).json.params.topN, 7);
    await anna("/api/backtests", {});
    assert.equal((await anna("/api/backtests/current")).json.params.topN, DEFAULT_PARAMS.topN);
    assert.equal((await anna("/api/portfolio/holdings")).json.count, 1, "reset keeps the upload");
  });
});

test("H9: signal changes compare trading days, not reruns, and identical requests share one run", async () => {
  writeFiles(csvFiles(day(1)));
  const d1 = await pipeline.refreshDefault();
  writeFiles(csvFiles(day(0)));
  const [a, b] = await Promise.all([pipeline.refreshDefault(), pipeline.refreshDefault()]);
  assert.equal(a, b);
  const yesterday = Object.fromEntries(d1.signalData.map(d => [d.ticker, d.signal]));
  assert.deepEqual(a.prevSignals, yesterday);
  data.invalidateRaw();
  const again = await pipeline.refreshDefault();
  assert.notEqual(again, a);
  assert.deepEqual(again.prevSignals, yesterday, "recomputing the same day keeps yesterday's scores");
});

test("Bad input and damaged files give clear answers, not crashes", async () => {
  await withServer(async visitor => {
    const v = visitor();
    assert.equal((await v("/api/stocks/..%2Fx/fundamentals")).status, 400);
    assert.equal((await v("/api/portfolio/upload", { csv: "x".repeat(600_000) })).status, 413);
    writeFileSync(join(DIR, "nepse_news.json"), '{"items": [');
    writeFileSync(join(DIR, "ipo_data.json"), "{");
    const news = await v("/api/news");
    assert.equal(news.status, 200);
    assert.deepEqual(news.json.items, []);
    assert.equal((await v("/api/ipos/status")).json.unreadable, true);
    assert.equal(news.headers.get("vary"), "Origin");
    assert.equal(news.headers.get("x-content-type-options"), "nosniff");
  });
  assert.ok(existsSync(join(DIR, "nepse_prices.csv")));
});

test("H7: on the hosted site the IPO button syncs the published list instead of running a scraper", async () => {
  const { runIpoScraper } = await import("../src/services/ipoService.js");
  const realFetch = globalThis.fetch;
  process.env.REMOTE_DATA_BASE_URL = "http://snapshot";
  globalThis.fetch = respond({ "ipo_data.json": JSON.stringify({ items: [{ id: 1, name: "New IPO" }] }) });
  try {
    assert.equal((await runIpoScraper())[0].name, "New IPO");
    globalThis.fetch = respond({});
    await assert.rejects(runIpoScraper(), /IPO sync failed/);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.REMOTE_DATA_BASE_URL;
  }
});

test("Return on equity comes from earnings and book value when the source has none", async () => {
  const { returnOnEquity } = await import("../src/services/pipelineService.js");
  assert.equal(returnOnEquity({ roe: 12, eps: 1, bookValue: 100 }), 12);
  assert.ok(Math.abs(returnOnEquity({ roe: null, eps: 33.89, bookValue: 233.9 }) - 14.49) < 0.01);
  assert.ok(returnOnEquity({ roe: null, eps: -58, bookValue: 109 }) < 0);
  assert.equal(returnOnEquity({ roe: null, eps: 10, bookValue: -5 }), null);
  assert.equal(returnOnEquity({ roe: null, eps: null, bookValue: 100 }), null);
});

test("a rebalance trades at the next close: new holdings earn nothing on the day after the decision", async () => {
  const nS = 30, nD = 130, win = 60;
  const jump = win + 1; // the session after the first decision
  const rets = Array.from({ length: nS }, (_, i) => Array.from({ length: nD }, (_, d) =>
    d === jump ? 0.05 : d === jump + 1 ? 0.03 : 0.002 + 0.006 * Math.sin(i * 7 + d * (1 + i % 5))));
  const txCost = 0.0045;
  const out = await walkForward(rets, rets.map((_, i) => i % 5), 5, new Array(nD).fill("calm"), win, 20, 20, 0.15, 8, txCost,
    0.55, 0.45, 0.95, 0.25, 0.28, 0.15, 0.30, { trendMA: 0, topN: 18 });
  const [start, tradeDay, firstHeld] = out.curve;
  assert.equal(tradeDay.day, jump);
  // Fully bought at the close: only the fee shows, never that day's 5% jump.
  assert.ok(Math.abs(tradeDay.equity - (start.equity - txCost)) < 2e-4, `equity ${tradeDay.equity}`);
  assert.ok(firstHeld.equity / tradeDay.equity > 1.025, "the next session's return is earned");
});

test("a fall on the day after the trend turns down still hits the old holdings", async () => {
  const nS = 30, nD = 160, win = 60, fall = 100;
  const make = crash => Array.from({ length: nS }, (_, i) => Array.from({ length: nD }, (_, d) =>
    d >= fall && d < fall + 12 ? -0.012 : d === crash ? -0.06 : 0.002 + 0.006 * Math.sin(i * 7 + d * (1 + i % 5))));
  const run = (rets, bench) => walkForward(rets, rets.map((_, i) => i % 5), 5, new Array(nD).fill("calm"), win, 90, 20, 0.15, 8, 0.0045,
    0.55, 0.45, 0.95, 0.25, 0.28, 0.15, 0.30, { trendMA: 50, bearFloor: 0.25, topN: 18, benchmarkReturns: bench });
  const bench = make(-1)[0];
  const gate = computeTrendGate(bench, { maLen: 50, band: 0.015, confirmDays: 3, bearFloor: 0.25 });
  const signalDay = gate.states.findIndex((s, k) => k > fall && s === "bear") - 1; // bear known after this close
  assert.ok(signalDay > fall, "the trend turns down");
  const at = (out, day) => out.curve.find(c => c.day === day).equity;
  const fallOn = async day => {
    const crashed = await run(make(-1).map(row => row.map((r, d) => (d === day ? r - 0.06 : r))), bench);
    return at(crashed, day) / at(base, day) - 1;
  };
  const base = await run(make(-1), bench);
  assert.ok(await fallOn(signalDay + 1) < -0.045, "the day after the signal is still fully invested");
  assert.ok(await fallOn(signalDay + 2) > -0.02, "from then on only a quarter is");
});
