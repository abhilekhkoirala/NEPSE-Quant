// Pre-market heads-up: what is due today and what came in since the last session.
// ==============================================================================
// Pure logic used by backend/scripts/send_heads_up.js, which the before-open data
// run calls. Every line comes from a dated company notice, a new notice, a new
// headline or the trend gate's own rule. Nothing here predicts prices.

import { classifyAnnouncementTitle, escapeHtml, getNptParts, parseWatchlist } from "./alerts.js";
import { buildStockPicks } from "./stockPicker.js";

const DAY_MS = 86400_000;
const SOON_DAYS = 3;
const NEW_NOTICE_MAX_AGE_DAYS = 5;
const TREND_BAND = 0.015; // the band runPipeline passes to computeTrendGate

// ── Nepali (Bikram Sambat) dates ──────────────────────────────────────────
// Notices give dates like "Poush 30, 2083". Month lengths differ every year and
// can't be computed, so each year needs its row here. Poush 2083 has 30 days:
// some published tables say 29, but companies have called AGMs for Poush 30.
const BS_FIRST_YEAR = 2083;
const BS_FIRST_DAY_MS = Date.UTC(2026, 3, 14); // Baisakh 1, 2083
const BS_MONTH_DAYS = [
  [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], // 2083
  [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30], // 2084
];
const BS_MONTHS = [
  "baisakh|baishakh", "jestha|jeth", "ashadh|asadh|ashad|asar", "shrawan|sawan", "bhadra|bhadau",
  "ashwin|aswin|asoj|ashoj", "kartik", "mangsir|mangshir", "poush|paush|push", "magh", "falgun|phalgun|fagun", "chaitra|chait",
];
const MONTH = `(${BS_MONTHS.join("|")})`;
const DAY = "(\\d{1,2})(?:st|nd|rd|th)?";

const isoDay = ms => new Date(ms).toISOString().slice(0, 10);

function bsToIso(year, monthName, day) {
  return bsNumbersToIso(year, BS_MONTHS.findIndex(names => names.split("|").includes(String(monthName).toLowerCase())) + 1, day);
}

// Month 1 is Baisakh
function bsNumbersToIso(year, monthNumber, day) {
  const month = monthNumber - 1;
  const months = BS_MONTH_DAYS[year - BS_FIRST_YEAR];
  if (!months || !(month in months) || !(day >= 1) || day > months[month]) return null;
  const before = BS_MONTH_DAYS.slice(0, year - BS_FIRST_YEAR).flat().concat(months.slice(0, month));
  return isoDay(BS_FIRST_DAY_MS + (before.reduce((a, b) => a + b, 0) + day - 1) * DAY_MS);
}

// "17th Poush - 7th Magh, 2083" or "21st - 24 Poush, 2083"
function parseBsRange(text) {
  const m = text.match(new RegExp(`\\b${DAY}\\s*${MONTH}?\\s*(?:-|–|to)\\s*${DAY}\\s*${MONTH},?\\s*(\\d{4})`, "i"));
  if (!m) return null;
  const endYear = Number(m[5]);
  const startMonth = m[2] || m[4];
  const end = bsToIso(endYear, m[4], Number(m[3]));
  let start = bsToIso(endYear, startMonth, Number(m[1]));
  if (!start || (end && start > end)) start = bsToIso(endYear - 1, startMonth, Number(m[1]));
  return end ? { start, end } : null;
}

// "Poush 30, 2083"
function parseBsDate(text) {
  const m = text.match(new RegExp(`\\b${MONTH}\\s+(\\d{1,2}),?\\s*(\\d{4})`, "i"));
  return m ? bsToIso(Number(m[3]), m[1], Number(m[2])) : null;
}

// ── Notices ───────────────────────────────────────────────────────────────
const noticeText = n => String(n?.text || n?.title || "").replace(/\s+/g, " ").trim();
const noticeId = n => Number(String(n?.url || "").match(/id=(\d+)/)?.[1]) || 0;

// The name in the notice, not its ticker tag: "Upper Balephi Hydropower" is tagged BHL, a different company.
function companyName(text) {
  const afterDash = text.match(/ - ([^-]+?)\s*(?:Limited|Ltd\.?)?\s*\([A-Z0-9]+\)$/);
  if (afterDash) return afterDash[1].trim();
  return text.split(/\s+(?:Limited|Ltd\.?)\b|\s+(?:has|have|is|are)\s/i)[0].trim().slice(0, 60);
}

function offerName(text) {
  if (/\bright\s+shares?\b/i.test(text)) return /promoter\s+shareholders/i.test(text) ? "right share issue for promoters" : "right share issue";
  if (/\bpromoter\s+shares\b/i.test(text)) return "promoter share sale";
  if (/\bmutual\s+fund\b/i.test(text)) return "mutual fund offer";
  if (/\bdebentures?\b|\bbonds?\b/i.test(text)) return "debenture offer";
  const kind = /\bFPO\b/.test(text) ? "FPO" : /\bIPO\b/.test(text) ? "IPO" : null;
  if (!kind) return null;
  if (/working\s+abroad|foreign\s+employment/i.test(text)) return `${kind} for Nepalis working abroad`;
  if (/local\s+residents/i.test(text)) return `${kind} for local residents`;
  return kind;
}

// Dated events in one notice: [{ date, what, rank }]. A lower rank matters more.
function noticeEvents(notice) {
  const text = noticeText(notice);
  if (/\bhas\s+(?:distributed|allotted)\b|\bminutes\b/i.test(text)) return [];

  const range = parseBsRange(text);
  const offer = range && offerName(text);
  if (offer) {
    return [
      range.start && { date: range.start, what: `${offer} opens`, rank: 1 },
      { date: range.end, what: `${offer} closes`, rank: 1 },
    ].filter(Boolean);
  }
  const date = parseBsDate(text);
  if (!date) return [];
  if (/\bbook\s+clos(?:ure|e|ing)\b/i.test(text)) {
    const why = /\bright\s+share/i.test(text) ? " for its right share" : /\bbonus|\bdividend/i.test(text) ? " for its dividend or bonus"
      : /\bAGM\b/.test(text) ? " for its AGM" : "";
    return [{ date, what: `book closure${why}`, rank: 0 }];
  }
  // Meetings of unlisted companies don't move anything that trades
  const meeting = text.match(/\b([AS]GM)s?\b/);
  if (meeting && notice.tickers?.length > 0 && /schedul|sheduled|held\s+on|proclaimed/i.test(text)) {
    return [{ date, what: meeting[1], rank: 2, meeting: true }];
  }
  return [];
}

// Every upcoming event, with a rescheduled or postponed meeting replacing its old date.
function collectEvents(notices, { fromIso, toIso }) {
  const byUrl = new Map(notices.filter(n => noticeText(n)).map(n => [n.url || noticeText(n), n]));
  const newestFirst = [...byUrl.values()].sort((a, b) => noticeId(b) - noticeId(a));
  const movedMeetings = new Set();
  const events = new Map();
  for (const n of newestFirst) {
    const text = noticeText(n);
    const company = companyName(text);
    const meetingKey = `${company}|${text.match(/\b([AS]GM)s?\b/)?.[1]}`;
    for (const e of noticeEvents(n)) {
      if (e.meeting && movedMeetings.has(meetingKey)) continue;
      if (e.date < fromIso || e.date > toIso) continue;
      const key = `${company}|${e.what}|${e.date}`;
      if (!events.has(key)) events.set(key, { ...e, company, tickers: n.tickers || [], url: n.url });
    }
    if (/\b[AS]GMs?\b/.test(text) && /postpone|reschedul|cancel/i.test(text)) movedMeetings.add(meetingKey);
  }
  return [...events.values()];
}

// Notices that no earlier day's scrape had, limited to the kinds that tend to matter.
function newNotices(notices, seenUrls, todayIso) {
  const oldest = isoDay(Date.parse(todayIso) - NEW_NOTICE_MAX_AGE_DAYS * DAY_MS);
  const out = new Map();
  for (const n of notices) {
    const text = noticeText(n);
    if (seenUrls.has(n.url) || !n.tickers?.length || (n.published_at && n.published_at < oldest)) continue;
    if (/\bhas\s+distributed\b|\brequested\b.*\bshareholders\b/i.test(text)) continue;
    const cls = classifyAnnouncementTitle(text);
    if (!cls) continue;
    const company = companyName(text);
    const key = `${company}|${cls.type}`;
    if (!out.has(key)) out.set(key, { company, what: cls.label, type: cls.type, urgent: cls.priority === "urgent", tickers: n.tickers, url: n.url });
  }
  return [...out.values()];
}

// Drop a suspension warning once a newer "trading resumed" notice lifts it. Other
// warnings on the stock stay, and so does any suspension newer than the resumption.
function clearLiftedSuspensions(signalData, notices) {
  const newest = { red_flag: new Map(), resumed: new Map() };
  for (const n of notices) {
    const byTicker = newest[classifyAnnouncementTitle(noticeText(n))?.type];
    if (byTicker) for (const t of n.tickers || []) byTicker.set(t, Math.max(byTicker.get(t) ?? 0, noticeId(n)));
  }
  return signalData.map(d => {
    const resumedId = newest.resumed.get(d.ticker);
    if (!resumedId || !d.catalyst?.types?.includes("red_flag")) return d;
    const warningId = Math.max(newest.red_flag.get(d.ticker) ?? 0, noticeId({ url: d.catalyst.sourceUrl }));
    if (warningId > resumedId) return d;
    return { ...d, catalyst: { ...d.catalyst, types: d.catalyst.types.filter(t => t !== "red_flag") } };
  });
}

// ── Headlines ─────────────────────────────────────────────────────────────
const POLICY_RE = /\bNRB\b|\bRastra\s+Bank\b|\bmonetary\s+policy\b|\binterest\s+rates?\b|\bSEBON\b|\bmargin\s+lending\b|\bcapital\s+gains?\b|\bNEPSE\b|\bNepal\s+Stock\s+Exchange\b/i;
// Price recaps and evergreen pages: the after-close wrap already covers the day's moves
const ROUTINE_RE = /\b\d+(?:\.\d+)?\s+points\b|\bclosing\b|\bdaily\b|\btoday\b|\banalysis\b|\bhistory\b|\bexchange\s+rates?\b|\bshare\s+price\b|\bhow\s+to\b|\bupcoming\s+IPOs\b|\bopens\s+the\s+week\b|\bindex:?$/i;
const headlineKey = t => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 60);

// Goes by date alone. Comparing with the last snapshot would hide the evening's
// headlines whenever the after-close run started late and had already saved them.
function recentHeadlines(items, focus, todayIso) {
  const seen = new Set();
  const isRepeat = i => seen.size === seen.add(headlineKey(i.title)).size;
  // Monday covers the weekend; the other days cover the evening before
  const back = new Date(`${todayIso}T00:00:00Z`).getUTCDay() === 1 ? 3 : 1;
  const oldest = isoDay(Date.parse(todayIso) - back * DAY_MS);
  return items
    .filter(i => i.date >= oldest && i.date <= todayIso && i.source !== "Merolagani" && !ROUTINE_RE.test(i.title) && !isRepeat(i))
    .map(i => ({ ...i, mine: (i.tickers_mentioned || []).some(t => focus.has(t)) }))
    .filter(i => i.mine || POLICY_RE.test(i.title))
    .sort((a, b) => Number(b.mine) - Number(a.mine));
}

// ── Trend gate ────────────────────────────────────────────────────────────
function describeTrend(result) {
  const tg = result.trendGateState;
  const level = result.benchmarkLastLevel;
  if (!tg || !(tg.maLen > 0) || !Number.isFinite(tg.pctVsMA) || !(level > 0)) return null;
  const inCash = tg.currentState === "bear";
  const line = Math.round((level / (1 + tg.pctVsMA / 100)) * (inCash ? 1 + TREND_BAND : 1 - TREND_BAND));
  const need = tg.confirmDays ?? 3;
  const streak = (inCash ? tg.upStreak : tg.downStreak) ?? 0;
  const side = inCash ? "above" : "below";
  // bearFloor is the share the model keeps in stocks while the trend is down
  const floorPct = Math.round((result.params?.bearFloor ?? 0) * 100);
  const capped = `at most ${floorPct}% in stocks`;
  const move = inCash ? (floorPct > 0 ? `back above ${floorPct}% in stocks` : "back into stocks") : floorPct > 0 ? `to ${capped}` : "to cash";
  const stay = !inCash ? "in stocks" : floorPct > 0 ? capped : "in cash";
  const at = `NEPSE is at ${Math.round(level).toLocaleString("en-US")}`;
  const lineTxt = line.toLocaleString("en-US");
  if (streak >= need - 1) {
    return { couldSwitch: true, text: `${at}. If it closes ${side} about ${lineTxt} today, the model moves ${move}.` };
  }
  return {
    couldSwitch: false,
    text: `${at}. The model stays ${stay} today. It moves ${move} after ${need} closes in a row ${side} about ${lineTxt}${streak > 0 ? ` (${streak} so far)` : ""}.`,
  };
}

// ── Message ───────────────────────────────────────────────────────────────
function linked(label, url) {
  const safe = /^https:\/\/[^\s"<>]+$/.test(String(url || "")) ? url : null;
  return safe ? `<a href="${escapeHtml(safe)}">${escapeHtml(label)}</a>` : escapeHtml(label);
}

function listLines(items, limit, format) {
  const lines = items.slice(0, limit).map(i => `• ${format(i)}`);
  if (items.length > limit) lines.push(`• and ${items.length - limit} more`);
  return lines;
}

function buildHeadsUpMessage({
  result, notices = [], seenUrls = new Set(), news = [],
  watchlist = [], siteUrl = "https://n-quant.cloud.run", now = new Date(),
}) {
  const today = getNptParts(now).date;
  const soonEnd = isoDay(Date.parse(today) + SOON_DAYS * DAY_MS);
  const watch = new Set(parseWatchlist(watchlist));
  const focus = new Set([...watch, ...(result.signalData || []).slice(0, result.params?.topN ?? 18).map(d => d.ticker)]);
  const weight = e => ((e.tickers || []).some(t => watch.has(t)) ? 0 : (e.tickers || []).some(t => focus.has(t)) ? 1 : 2);
  const star = e => (weight(e) === 0 ? " (on your watchlist)" : "");

  const events = collectEvents(notices, { fromIso: today, toIso: soonEnd })
    .sort((a, b) => a.rank - b.rank || weight(a) - weight(b) || a.company.localeCompare(b.company));
  const dueToday = events.filter(e => e.date === today);
  const soon = events.filter(e => e.date > today && !e.meeting).sort((a, b) => a.date.localeCompare(b.date));
  const fresh = newNotices(notices, seenUrls, today).sort((a, b) => Number(b.urgent) - Number(a.urgent) || weight(a) - weight(b));
  const headlines = recentHeadlines(news, focus, today);
  const trend = describeTrend(result);
  const signalData = clearLiftedSuspensions(result.signalData || [], notices);
  const cautions = buildStockPicks({ ...result, signalData }).cautions || [];

  const niceDate = iso => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const lines = [`<b>Heads-up for ${niceDate(today)}</b>`];
  const section = (title, body) => { if (body.length > 0) lines.push("", `<b>${title}</b>`, ...body); };

  if (trend?.couldSwitch) section("Could change today", [`• ${escapeHtml(trend.text)}`]);
  section("Due today", dueToday.length > 0
    ? listLines(dueToday, 6, e => `${linked(e.company, e.url)}: ${escapeHtml(e.what)}${star(e)}`)
    : ["Nothing dated for today in the company notices."]);
  section("New since the last session", [
    ...listLines(fresh, 5, e => `${linked(e.company, e.url)}: ${escapeHtml(e.what.toLowerCase())}${star(e)}`),
    ...headlines.slice(0, 3).map(h => `• News: ${linked(h.title.slice(0, 140), h.url)}`),
  ]);
  section("Coming up", listLines(soon, 4, e => `${niceDate(e.date)}: ${linked(e.company, e.url)}, ${escapeHtml(e.what)}${star(e)}`));
  section("Watch out", listLines(cautions.slice(0, 3), 3, c => `${escapeHtml(c.ticker)}: ${escapeHtml(c.short || "caution")}`));
  if (trend && !trend.couldSwitch) section("Market trend", [escapeHtml(trend.text)]);
  lines.push("", escapeHtml(siteUrl));
  return lines.join("\n");
}

export { bsToIso, bsNumbersToIso, parseBsRange, parseBsDate, companyName, collectEvents, newNotices, recentHeadlines, clearLiftedSuspensions, describeTrend, buildHeadsUpMessage };
