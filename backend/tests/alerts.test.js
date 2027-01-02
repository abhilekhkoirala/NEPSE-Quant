import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import {
  parseLatestMarketHtml,
  classifyAnnouncementTitle,
  evaluateIntradayAlerts,
  buildDailyWrapMessage,
  sendTelegramMessage,
} from "../src/quant/alerts.js";
import {
  getNptWindow,
  selectTriggersWithPriority,
  runIntradayCycle,
} from "../../alerts-worker/src/index.js";

test("parseLatestMarketHtml parses quotes, timestamp, and filters debentures", () => {
  const html = `
    <div>As of 2026/12/31 12:15:00</div>
    <table>
      <tr><td><a href="/CompanyDetail.aspx?symbol=NABIL">NABIL</a></td><td>560.00</td><td>-5.80</td><td>590</td><td>558</td><td>589</td><td>12,400</td></tr>
      <tr><td><a href="/CompanyDetail.aspx?symbol=ADBLD83">ADBLD83</a></td><td>1020.00</td><td>+6.00</td><td>1020</td><td>1000</td><td>1000</td><td>5,000</td></tr>
    </table>
  `;
  const parsed = parseLatestMarketHtml(html, ["NABIL", "SCB"]);
  assert.equal(parsed.marketDate, "2026-12-31");
  assert.ok(parsed.quotes.NABIL);
  assert.equal(parsed.quotes.NABIL.ltp, 560);
  assert.equal(parsed.quotes.NABIL.pctChange, -5.8);
  assert.equal(parsed.quotes.NABIL.qty, 12400);
  assert.equal(parsed.quotes.ADBLD83, undefined, "Debentures outside allowedTickers must be filtered out");
});

test("classifyAnnouncementTitle drops Price Adjusted noise and flags urgent filings", () => {
  assert.equal(classifyAnnouncementTitle("Price Adjusted to Rs. 520 for 15% Bonus Share of NABIL"), null);
  assert.equal(classifyAnnouncementTitle("NABIL proposed 15% bonus share and 5% cash dividend")?.type, "bonus_share");
  assert.equal(classifyAnnouncementTitle("Trading of XYZ Limited (XYZ) suspended by NEPSE")?.priority, "urgent");
  assert.equal(classifyAnnouncementTitle("Promoter lock-in period expiring next week for ABC")?.type, "lockin_expiry");
  assert.equal(classifyAnnouncementTitle("Transactions released for NIL by NEPSE")?.type, "resumed");
});

test("evaluateIntradayAlerts seeds watermark silently on first run, then fires tiered moves and filtered filings", () => {
  const nD = 20;
  const result = {
    tickers: ["NABIL", "SCB"],
    sectors: [0, 0],
    sectorNames: ["Commercial Bank"],
    returns: [new Array(nD).fill(0.001), new Array(nD).fill(0.001)],
    nD,
    dates: Array.from({ length: nD + 1 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`),
    corr: new Float64Array([1, 0.5, 0.5, 1]),
    lastPrices: [560, 610],
    vols: [0.015, 0.014],
    liquidMask: [true, true],
    benchmarkSeries: new Array(nD).fill(0.001),
    combinedScale: 1,
    lastRegime: "calm",
    trendGateState: { currentState: "bull", maLen: 50, pctVsMA: 2.0 },
    nrbMacro: { stance: "neutral" },
    params: { topN: 10 },
    signalData: [
      { ticker: "NABIL", sector: "Commercial Bank", signal: 1.0, weight: 0.5, fullBullWeight: 0.5, liquid: true, factors: { near52w: 0.5, lowVol: 0.5 } },
      { ticker: "SCB", sector: "Commercial Bank", signal: 0.8, weight: 0.5, fullBullWeight: 0.5, liquid: true, factors: { near52w: 0.4, lowVol: 0.4 } },
    ],
  };

  // Thursday 2026-12-31 12:15 NPT = 06:30 UTC
  const now = new Date("2026-12-31T06:30:00Z");
  const liveMarket = {
    marketDate: "2026-12-31",
    quotes: {
      NABIL: { ticker: "NABIL", ltp: 500, pctChange: -10.5, qty: 8000 },
      SCB: { ticker: "SCB", ltp: 645, pctChange: 5.7, qty: 200 }, // below minQty 500 -> skip
    },
  };
  const announcements = [
    { id: 1001, title: "Price Adjusted to Rs. 550 for 10% Bonus Share (NABIL)", url: "https://merolagani.com/AnnouncementDetail.aspx?id=1001", tickers: ["NABIL"] },
    { id: 1002, title: "NEPSE suspended trading of NABIL pending clarification", url: "https://merolagani.com/AnnouncementDetail.aspx?id=1002", tickers: ["NABIL"] },
  ];

  // First run: watermark uninitialized -> no filing spam, only live move on NABIL
  const first = evaluateIntradayAlerts({ result, liveMarket, announcements, watchlist: ["NABIL", "SCB"], lastSeenAnnouncementId: null, now });
  assert.equal(first.watermarkSeeded, true);
  assert.equal(first.maxAnnouncementId, 1002);
  assert.equal(first.triggers.filter(t => t.kind === "filing").length, 0);
  assert.equal(first.triggers.filter(t => t.kind === "watchlist_move").length, 1);
  assert.equal(first.triggers[0].id, "move:2026-12-31:NABIL:down10");
  assert.equal(first.triggers[0].priority, "urgent");

  // Second run after watermark 1000: fires urgent filing 1002, skips Price Adjusted 1001
  const second = evaluateIntradayAlerts({ result, liveMarket, announcements, watchlist: ["NABIL"], lastSeenAnnouncementId: 1000, now });
  const filings = second.triggers.filter(t => t.kind === "filing");
  assert.equal(filings.length, 1);
  assert.equal(filings[0].id, "filing:1002");
  assert.equal(filings[0].priority, "urgent");

  // Holiday check: yesterday's marketDate silences price move triggers
  const holiday = evaluateIntradayAlerts({
    result,
    liveMarket: { ...liveMarket, marketDate: "2026-12-30" },
    announcements: [],
    watchlist: ["NABIL"],
    lastSeenAnnouncementId: 1002,
    now,
  });
  assert.equal(holiday.marketOpenToday, false);
  assert.equal(holiday.triggers.length, 0);
});

test("buildDailyWrapMessage formats Trend Gate early warning and live Paper Ledger cleanly", () => {
  const nD = 20;
  const result = {
    tickers: ["NABIL"],
    sectors: [0],
    sectorNames: ["Commercial Bank"],
    returns: [new Array(nD).fill(0.001)],
    nD,
    dates: Array.from({ length: nD + 1 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`),
    corr: new Float64Array([1]),
    lastPrices: [560],
    vols: [0.015],
    liquidMask: [true],
    benchmarkSeries: new Array(nD).fill(0.001),
    combinedScale: 0,
    lastRegime: "calm",
    regimeSeries: [{ regime: "calm" }, { regime: "calm" }],
    trendGateState: { currentState: "bear", prevState: "bear", upStreak: 2, downStreak: 0, confirmDays: 3, maLen: 50, pctVsMA: 2.1 },
    nrbMacro: { stance: "neutral" },
    params: { topN: 10 },
    signalData: [
      { ticker: "NABIL", sector: "Commercial Bank", signal: 1.0, weight: 0, fullBullWeight: 1, liquid: true, factors: { near52w: 0.5, lowVol: 0.5 } },
    ],
  };
  const ledger = {
    sessions: 2,
    benchmarkEquity: 0.9933,
    portfolios: {
      topLeaders: { equity: 0.9861 },
      peerCatchUp: { equity: 0.9990 },
      balanced: { equity: 1.0 },
    },
  };
  const msg = buildDailyWrapMessage({ result, ledger, watchlist: ["NABIL"] });
  assert.ok(msg.includes("EARLY WARNING: Close #2 of 3 above 50d MA"));
  assert.ok(msg.includes("Live Paper Ledger (2 days)"));
  assert.ok(msg.includes("Watchlist ranks:</b> NABIL #1"));

  const flip = combinedScale => buildDailyWrapMessage({
    result: { ...result, combinedScale, trendGateState: { ...result.trendGateState, prevState: "bull" } },
    ledger: { ...ledger, model: { since: "2027-01-04" }, modelHistory: [{}] },
  });
  assert.ok(flip(0.2375).includes("BRAKE ON: NEPSE confirmed 3 closes below 50d MA — model cutting back to 24% in shares."));
  assert.ok(flip(0).includes("model moving fully to cash."));
  assert.ok(flip(0).includes("Balanced +0.00% (new rules since 2027-01-04) · NEPSE"));
});

test("POST /api/alerts/intraday-check fails closed when unconfigured and rejects invalid secret", async () => {
  const prev = process.env.ALERTS_WEBHOOK_SECRET;
  const app = createApp();
  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    delete process.env.ALERTS_WEBHOOK_SECRET;
    const unconf = await fetch(`${base}/api/alerts/intraday-check`, { method: "POST" });
    assert.equal(unconf.status, 503);

    process.env.ALERTS_WEBHOOK_SECRET = "super-secret-test-key";
    const bad = await fetch(`${base}/api/alerts/intraday-check`, {
      method: "POST",
      headers: { "X-Alert-Secret": "wrong-key" },
    });
    assert.equal(bad.status, 401);
  } finally {
    if (prev === undefined) delete process.env.ALERTS_WEBHOOK_SECRET;
    else process.env.ALERTS_WEBHOOK_SECRET = prev;
    await new Promise(resolve => server.close(resolve));
  }
});

test("Cloudflare Worker enforces Mon-Fri NPT window, urgent cap bypass, and post-delivery KV marking", async () => {
  // Thu 2026-12-31 12:00 NPT = 06:15 UTC -> inside window
  assert.equal(getNptWindow(new Date("2026-12-31T06:15:00Z")).inMarketWindow, true);
  // Thu 2026-12-31 10:55 NPT = 05:10 UTC -> before open
  assert.equal(getNptWindow(new Date("2026-12-31T05:10:00Z")).inMarketWindow, false);
  // Sun 2026-12-27 12:00 NPT = 06:15 UTC -> Sunday closed since April 2026
  assert.equal(getNptWindow(new Date("2026-12-27T06:15:00Z")).inMarketWindow, false);

  // Priority cap: urgent alert bypasses full routine cap
  const picked = selectTriggersWithPriority(
    [
      { id: "r1", priority: "normal" },
      { id: "u1", priority: "urgent" },
    ],
    6,
    6
  );
  assert.deepEqual(picked.selected.map(t => t.id), ["u1"]);
  assert.equal(picked.droppedRoutineCount, 1);

  // Mock KV + failed Telegram send must NOT mark sent or advance watermark
  const store = new Map();
  const kv = {
    get: async k => store.get(k) ?? null,
    put: async (k, v) => { store.set(k, v); },
  };
  const env = {
    BACKEND_URL: "https://n-quant.cloud.run",
    ALERTS_WEBHOOK_SECRET: "sec",
    TELEGRAM_BOT_TOKEN: "tok",
    TELEGRAM_CHAT_ID: "123",
    ALERTS_KV: kv,
  };
  const failFetch = async url => {
    if (url.includes("/api/alerts/intraday-check")) {
      return new Response(JSON.stringify({
        ok: true,
        marketOpenToday: true,
        maxAnnouncementId: 500,
        triggers: [{ id: "filing:500", kind: "filing", priority: "urgent", headline: "NABIL suspended", detail: "...", url: "https://example.com" }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: false, description: "Bad Gateway" }), { status: 502 });
  };
  const failed = await runIntradayCycle(env, { now: new Date("2026-12-31T06:30:00Z"), fetchImpl: failFetch });
  assert.equal(failed.ok, false);
  assert.equal(store.has("sent:filing:500"), false, "Failed send must NOT mark alert sent");
  assert.equal(store.has("last_ann_id"), false, "Failed send must NOT advance watermark");

  // Successful Telegram send marks sent AND advances watermark
  const okFetch = async url => {
    if (url.includes("/api/alerts/intraday-check")) {
      return new Response(JSON.stringify({
        ok: true,
        marketOpenToday: true,
        maxAnnouncementId: 500,
        triggers: [{ id: "filing:500", kind: "filing", priority: "urgent", headline: "NABIL suspended", detail: "...", url: "https://example.com" }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 });
  };
  const ok = await runIntradayCycle(env, { now: new Date("2026-12-31T06:30:00Z"), fetchImpl: okFetch });
  assert.equal(ok.ok, true);
  assert.equal(ok.sentCount, 1);
  assert.equal(store.get("sent:filing:500"), "1");
  assert.equal(store.get("last_ann_id"), "500");

  // Shadow mode (no Telegram credentials): logs triggers to KV shadow_log:<date> and advances watermark
  const shadowStore = new Map();
  const shadowKv = {
    get: async k => shadowStore.get(k) ?? null,
    put: async (k, v) => { shadowStore.set(k, v); },
  };
  const shadowRes = await runIntradayCycle(
    { BACKEND_URL: "https://n-quant.cloud.run", ALERTS_WEBHOOK_SECRET: "sec", ALERTS_KV: shadowKv },
    { now: new Date("2026-12-31T06:30:00Z"), fetchImpl: okFetch }
  );
  assert.equal(shadowRes.ok, true);
  assert.equal(shadowRes.mode, "shadow");
  assert.equal(shadowRes.sentCount, 1);
  assert.ok(shadowStore.has("shadow_log:2026-12-31"));
  assert.equal(shadowStore.get("last_ann_id"), "500");

  // sendTelegramMessage unit test
  const tgOk = await sendTelegramMessage({
    botToken: "tok",
    chatId: "123",
    htmlText: "<b>Hi</b>",
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 }),
  });
  assert.deepEqual(tgOk, { ok: true, messageId: 9 });
});
