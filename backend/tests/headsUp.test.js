import test from "node:test";
import assert from "node:assert/strict";
import { bsToIso, buildHeadsUpMessage, collectEvents, companyName, clearLiftedSuspensions, describeTrend, newNotices, parseBsDate, parseBsRange, recentHeadlines } from "../src/quant/headsUp.js";

const notice = (id, text, tickers = [], published_at = null) =>
  ({ text, tickers, published_at, url: `https://merolagani.com/AnnouncementDetail.aspx?id=${id}` });
const RIGHTS = notice(68997, "NIC Asia Bank Limited is going to issue its 2:1 ratio right share (7,45,87,835.00 units @ Rs.100.00 per unit) to its shareholders starting from 17th Poush - 7th Magh, 2083", ["NICA"]);
const IPO = notice(69023, "Kantipur Pharmaceuticals Lab Limited is going to issue its 7,29,000.00 units of IPO shares to the general public starting from 17th - 22nd Poush, 2083");
const result = (gate = {}) => ({
  tickers: ["NICA"], sectors: [0], sectorNames: ["Commercial Bank"], returns: [new Array(20).fill(0.001)], nD: 20,
  dates: Array.from({ length: 21 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`),
  corr: new Float64Array([1]), lastPrices: [400], vols: [0.015], liquidMask: [true], benchmarkSeries: new Array(20).fill(0.001),
  combinedScale: 0, lastRegime: "calm", regimeSeries: [], nrbMacro: { stance: "neutral" }, params: { topN: 10 }, benchmarkLastLevel: 2600,
  trendGateState: { currentState: "bear", upStreak: 0, downStreak: 0, confirmDays: 3, maLen: 50, pctVsMA: -2, ...gate },
  signalData: [{ ticker: "NICA", sector: "Commercial Bank", signal: 1, weight: 0, fullBullWeight: 1, liquid: true, factors: {} }],
});

test("Nepali dates convert to the right day, and unknown ones to nothing", () => {
  assert.equal(bsToIso(2083, "Baisakh", 1), "2026-04-14");
  assert.equal(bsToIso(2083, "Poush", 17), "2027-01-01");
  assert.equal(bsToIso(2083, "Magh", 1), "2027-01-15");
  assert.equal(bsToIso(2084, "Baisakh", 1), "2027-04-14");
  assert.equal(bsToIso(2083, "Poush", 31), null);
  assert.equal(bsToIso(2090, "Poush", 1), null);
  assert.deepEqual(parseBsRange("from 17th Poush - 7th Magh, 2083"), { start: "2027-01-01", end: "2027-01-21" });
  assert.deepEqual(parseBsRange("from 21st - 24 Poush, 2083"), { start: "2027-01-05", end: "2027-01-08" });
  assert.deepEqual(parseBsRange("from 28th Chaitra - 3rd Baisakh, 2084"), { start: "2027-04-11", end: "2027-04-16" });
  assert.equal(parseBsDate("scheduled for Poush 30, 2083 and"), "2027-01-14");
});

test("Events keep only what is dated in the window, and a moved meeting drops its old date", () => {
  const events = collectEvents([
    RIGHTS, { ...RIGHTS }, IPO,
    notice(1, "Alpha Hydro Limited has notified that its 4th AGM is scheduled for Poush 17, 2083", ["ALPHA"]),
    notice(2, "Alpha Hydro Limited has rescheduled its postponed 4th AGM to Poush 28, 2083", ["ALPHA"]),
    notice(3, "Beta Power Limited has published a notice to its shareholders regarding a book closure date for its upcoming 1:0.664 ratio right share on Poush 18, 2083", ["BETA"]),
    notice(4, "Gamma Limited has distributed its 90,000.00 units of IPO shares on Poush 17, 2083"),
    notice(5, "Some Bank Limited has published a notice regarding new interest rate which is going to be effective from Poush 17, 2083", ["SOME"]),
  ], { fromIso: "2027-01-01", toIso: "2027-01-04" });
  assert.deepEqual(events.map(e => `${e.date} ${e.company}: ${e.what}`).sort(), [
    "2027-01-01 Kantipur Pharmaceuticals Lab: IPO opens",
    "2027-01-01 NIC Asia Bank: right share issue opens",
    "2027-01-02 Beta Power: book closure for its right share",
  ]);
});

test("Only unseen, recent notices that matter count as new", () => {
  const released = notice(10, "Transactions Released - Neco Insurance Limited (NIL)", ["NIL"], "2026-12-31");
  const list = [
    released,
    notice(11, "Old Bank Limited has proposed a 5% cash dividend", ["OLD"], "2026-12-20"),
    notice(12, "Seen Bank Limited has proposed a 5% cash dividend", ["SEEN"], "2026-12-31"),
    notice(13, "Price Adjusted to Rs.288.86 for 5% Bonus shares - Singati Hydro Energy Limited (SHEL)", ["SHEL"], "2026-12-31"),
  ];
  const fresh = newNotices(list, new Set([list[2].url]), "2027-01-01");
  assert.deepEqual(fresh.map(n => `${n.company}: ${n.what}`), ["Neco Insurance: Trading resumed"]);
  assert.equal(companyName("Upper Balephi Hydropower Limited has notified"), "Upper Balephi Hydropower");
});

test("Headlines cover yesterday and today once each, without routine market recaps", () => {
  const items = ["NRB cuts policy rate", "NEPSE falls 19.98 points", "SEBON approves new rules", "Football final tonight", "NRB cuts policy rate"]
    .map(title => ({ title, date: "2026-12-31", source: "X", tickers_mentioned: [] }));
  assert.deepEqual(recentHeadlines(items, new Set(), "2027-01-01").map(i => i.title), ["NRB cuts policy rate", "SEBON approves new rules"]);
  assert.deepEqual(recentHeadlines(items, new Set(), "2027-01-02"), []);
});

test("The trend line says a switch is possible today only when one more close would do it", () => {
  assert.equal(describeTrend(result({ upStreak: 1 })).couldSwitch, false);
  const near = describeTrend(result({ upStreak: 2, pctVsMA: 2 }));
  assert.equal(near.couldSwitch, true);
  assert.match(near.text, /closes above about 2,587 today, the model moves back into stocks/);
  assert.match(describeTrend(result({ currentState: "bull", downStreak: 2 })).text, /below about 2,613 today, the model moves to cash/);
});

test("With a trend floor, the wording gives the share kept in stocks instead of cash", () => {
  const at = gate => describeTrend({ ...result(gate), params: { topN: 10, bearFloor: 0.25 } }).text;
  assert.match(at({}), /stays at most 25% in stocks today\. It moves back above 25% in stocks after/);
  assert.match(at({ currentState: "bull", downStreak: 2 }), /the model moves to at most 25% in stocks/);
});

test("A resumed notice clears only an older suspension warning", () => {
  const released = notice(100, "Transactions Released - NIC Asia Bank Limited (NICA)", ["NICA"]);
  const suspended = id => notice(id, "NIC Asia Bank Limited trading suspended by NEPSE", ["NICA"]);
  const cautions = (catalyst, notices) => {
    const r = result();
    r.signalData[0].catalyst = { score: -0.3, types: ["red_flag"], sourceUrl: suspended(90).url, ...catalyst };
    return buildHeadsUpMessage({ result: r, notices, now: new Date("2027-01-01T03:30:00Z") }).match(/NICA: .*/)?.[0];
  };
  assert.match(cautions({}, [suspended(90)]), /red flag/);
  assert.equal(cautions({}, [suspended(90), released]), undefined);
  assert.match(cautions({}, [released, suspended(110)]), /red flag/);
  assert.match(cautions({ sourceUrl: suspended(110).url }, [released]), /red flag/);
  assert.match(cautions({ lockinWarning: true }, [suspended(90), released]), /Lock-in expiry/);
  assert.match(cautions({ types: ["right_share"], dilutionPressure: 0.5, rightShareRatio: 0.5 }, [released]), /dilution/);
  assert.deepEqual(clearLiftedSuspensions([{ ticker: "X" }], [released]), [{ ticker: "X" }]);
});

test("The message lists today's events with safe links, and says so when there are none", () => {
  const now = new Date("2027-01-01T03:30:00Z");
  const busy = buildHeadsUpMessage({ result: result(), notices: [RIGHTS, IPO], watchlist: "NICA", now });
  assert.match(busy, /^<b>Heads-up for Fri, Jan 1<\/b>/);
  assert.match(busy, /id=68997">NIC Asia Bank<\/a>: right share issue opens \(on your watchlist\)/);
  assert.match(busy, /The model stays in cash today/);
  const quiet = buildHeadsUpMessage({ result: result(), notices: [notice(1, "A <b>Limited has published its 5th AGM minutes.")], now });
  assert.match(quiet, /Nothing dated for today/);
  assert.doesNotMatch(quiet, /New since|Coming up/);
});
