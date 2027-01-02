// NEPSE-Quant Alerts Engine (Intraday Triggers + Daily Close Wrap + Telegram)
// ============================================================================
// Pure, testable alert logic shared by:
//   1. POST /api/alerts/intraday-check (called every 5 min Mon-Fri 11:00-15:15 NPT
//      by the Cloudflare Worker during NEPSE trading hours)
//   2. backend/scripts/send_daily_digest.js (called by GitHub Actions after the
//      official NEPSE close scrape & paper ledger update)
//
// Trigger discipline (informed by 120-session NEPSE replay):
//   - Intraday ONLY alerts on high-signal events:
//       (a) Watchlist / held stock moves >= ±5% (normal) and >= ±10% (urgent)
//       (b) Breaking corporate filings (suspensions/red flags, lock-in expiry,
//           new right shares, new bonus/dividend proposals), strictly excluding
//           post-event "Price Adjusted to Rs..." notices and keyed by notice ID.
//   - Daily wrap carries official close rankings, 52-week-high leaders, Trend
//     Gate flips or 2nd-close warnings (matching the real 3-close ±1.5% rule),
//     filtered filings, and the live Paper Ledger score.

import { buildStockPicks } from "./stockPicker.js";

const NPT_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;
const LATEST_MARKET_URL = "https://merolagani.com/LatestMarket.aspx";
const ANNOUNCEMENTS_API_URL =
  "https://merolagani.com/handlers/webrequesthandler.ashx?type=get_announcements&symbol=&sectorID=0&fiscalYear=&pageNumber=1&pageSize=30";

const FETCH_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Accept": "text/html,application/json,text/plain,*/*",
  "Referer": "https://merolagani.com/",
};

function getNptParts(now = new Date()) {
  const npt = new Date(now.getTime() + NPT_OFFSET_MS);
  const year = npt.getUTCFullYear();
  const month = String(npt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(npt.getUTCDate()).padStart(2, "0");
  const hour = npt.getUTCHours();
  const minute = npt.getUTCMinutes();
  const dow = npt.getUTCDay(); // 0=Sun, 1=Mon..5=Fri, 6=Sat
  return {
    date: `${year}-${month}-${day}`,
    timeLabel: `${String(hour % 12 || 12)}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"} NPT`,
    hour,
    minute,
    dow,
    isTradingDay: dow >= 1 && dow <= 5,
  };
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseWatchlist(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(s => String(s || "").trim().toUpperCase()).filter(s => /^[A-Z0-9._-]{1,20}$/.test(s)))];
  }
  return [...new Set(
    String(raw || "")
      .split(/[,\s]+/)
      .map(s => s.trim().toUpperCase())
      .filter(s => /^[A-Z0-9._-]{1,20}$/.test(s))
  )];
}

// Parse Merolagani LatestMarket.aspx HTML into { marketDate, marketTimestamp, quotes }.
// Only keeps ordinary equities present in `allowedTickers` when provided (filters out debentures).
function parseLatestMarketHtml(html, allowedTickers = null) {
  const text = String(html || "");
  const tsMatch = text.match(/As\s+of\s+(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}:\d{2}:\d{2})/i);
  const marketDate = tsMatch ? `${tsMatch[1]}-${tsMatch[2]}-${tsMatch[3]}` : null;
  const marketTimestamp = tsMatch ? `${marketDate} ${tsMatch[4]} NPT` : null;

  const allowed = allowedTickers ? new Set(allowedTickers) : null;
  const quotes = {};
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRe.exec(text)) !== null) {
    const rowHtml = m[1];
    const symMatch = rowHtml.match(/CompanyDetail\.aspx\?symbol=([A-Z0-9._-]+)/i);
    if (!symMatch) continue;
    const ticker = symMatch[1].toUpperCase();
    if (allowed && !allowed.has(ticker)) continue;

    const cells = [];
    const tdRe = /<td[^>]*>([\s\S]*?)<\/td>/gi;
    let c;
    while ((c = tdRe.exec(rowHtml)) !== null) {
      cells.push(c[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim());
    }
    // Verified LatestMarket.aspx columns: [Symbol, LTP, %Change, High, Low, Open, Qty, ...]
    if (cells.length < 7) continue;
    const num = s => {
      const v = parseFloat(String(s || "").replace(/,/g, ""));
      return Number.isFinite(v) ? v : null;
    };
    const ltp = num(cells[1]);
    const pctChange = num(cells[2]);
    const high = num(cells[3]);
    const low = num(cells[4]);
    const open = num(cells[5]);
    const qty = num(cells[6]) ?? 0;
    if (ltp == null || ltp <= 0 || pctChange == null) continue;
    quotes[ticker] = { ticker, ltp, pctChange, high, low, open, qty };
  }

  return { marketDate, marketTimestamp, quotes };
}

// Node title classifier for real-time corporate filing alerts (mirrors extract_features.py rules,
// while explicitly filtering out post-event "Price Adjusted to Rs..." noise).
const PRICE_ADJUSTED_RE = /\bprice\s+adjust(?:ed|ment)\b|\badjusted\s+price\b/i;
const RESUMED_RE = /\btransactions?\s+released\b|\btrading\s+resum(?:ed|ption)\b|\bsuspension\s+(?:lifted|revoked|released)\b/i;
const RED_FLAG_RE = /\bsuspend(?:ed|ing|sion)?\b|\btrading\s+halt\b|\bsebon\s+(?:warning|action|fine|penalty)\b|\bfraud\b|\bdelist(?:ed|ing)?\b|\bnegative\s+net\s+worth\b/i;
const LOCKIN_RE = /\block[\s-]*in\s+(?:period\s+)?(?:expir|end|complet|unlock|lift)/i;
const RIGHT_SHARE_RE = /\bright\s+share\b|\brights?\s+issue\b/i;
const BONUS_RE = /\bbonus\s+share\b/i;
const DIVIDEND_RE = /\bcash\s+dividend\b|\bdividend\b/i;

function classifyAnnouncementTitle(title) {
  const clean = String(title || "").replace(/\s+/g, " ").trim();
  if (!clean || clean.length < 12) return null;
  if (PRICE_ADJUSTED_RE.test(clean)) return null; // post-event adjustment, not breaking news
  if (RESUMED_RE.test(clean)) return { type: "resumed", priority: "normal", label: "Trading resumed" };
  if (RED_FLAG_RE.test(clean)) return { type: "red_flag", priority: "urgent", label: "Suspension / warning" };
  if (LOCKIN_RE.test(clean)) return { type: "lockin_expiry", priority: "urgent", label: "Lock-in expiry" };
  if (RIGHT_SHARE_RE.test(clean)) return { type: "right_share_dilution", priority: "normal", label: "Right share" };
  if (BONUS_RE.test(clean)) return { type: "bonus_share", priority: "normal", label: "Bonus share" };
  if (DIVIDEND_RE.test(clean)) return { type: "dividend", priority: "normal", label: "Dividend" };
  return null;
}

function extractTickersFromTitle(title, knownTickers) {
  const found = [];
  const text = String(title || "");
  const parenRe = /\(([A-Z0-9]{2,12})\)/g;
  let m;
  while ((m = parenRe.exec(text)) !== null) {
    if (knownTickers.has(m[1]) && !found.includes(m[1])) found.push(m[1]);
  }
  if (found.length > 0) return found;
  const wordRe = /\b([A-Z]{2,10})\b/g;
  while ((m = wordRe.exec(text)) !== null) {
    if (knownTickers.has(m[1]) && !found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

async function fetchLiveMarketQuotes(allowedTickers = null, fetchImpl = fetch, timeoutMs = 8000) {
  const res = await fetchImpl(LATEST_MARKET_URL, {
    headers: FETCH_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`LatestMarket HTTP ${res.status}`);
  const html = await res.text();
  return parseLatestMarketHtml(html, allowedTickers);
}

async function fetchLiveAnnouncements(knownTickers, fetchImpl = fetch, timeoutMs = 8000) {
  const res = await fetchImpl(ANNOUNCEMENTS_API_URL, {
    headers: {
      ...FETCH_HEADERS,
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "Referer": "https://merolagani.com/AnnouncementList.aspx",
      "X-Requested-With": "XMLHttpRequest",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Announcements HTTP ${res.status}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) return [];
  const known = knownTickers instanceof Set ? knownTickers : new Set(knownTickers || []);
  return rows
    .map(r => {
      const id = Number(r?.announcementID);
      const title = String(r?.announcementDetail || "").replace(/\s+/g, " ").trim();
      if (!Number.isFinite(id) || id <= 0 || !title) return null;
      return {
        id,
        title,
        date: r?.announcementDateAD ? String(r.announcementDateAD).slice(0, 10) : null,
        url: `https://merolagani.com/AnnouncementDetail.aspx?id=${id}`,
        tickers: extractTickersFromTitle(title, known),
      };
    })
    .filter(Boolean);
}

// Evaluate high-signal intraday alerts:
//   1. Watchlist moves: ±5% (normal) and ±10% (urgent) on >= minQty traded shares.
//   2. Breaking corporate filings newer than `lastSeenAnnouncementId` (first run seeds
//      the watermark silently without spamming old notices).
function evaluateIntradayAlerts({
  result,
  liveMarket = null,
  announcements = [],
  watchlist = [],
  lastSeenAnnouncementId = null,
  now = new Date(),
  minQty = 500,
} = {}) {
  const npt = getNptParts(now);
  const picks = result ? buildStockPicks(result) : null;
  const watchSet = new Set(parseWatchlist(watchlist));
  const topFocusSet = new Set([
    ...watchSet,
    ...(picks?.leaders || []).map(p => p.ticker),
    ...(picks?.catchUp || []).map(p => p.ticker),
    ...(result?.signalData || []).filter(d => d.liquid !== false).slice(0, 25).map(d => d.ticker),
  ]);
  const rankByTicker = Object.fromEntries((result?.signalData || []).map((d, i) => [d.ticker, i + 1]));

  const triggers = [];
  const marketDate = liveMarket?.marketDate || null;
  const marketOpenToday = Boolean(marketDate && marketDate === npt.date);

  // 1. Watchlist intraday moves (±5% normal, ±10% urgent) — only when live tape is from today NPT
  if (marketOpenToday && liveMarket?.quotes && watchSet.size > 0) {
    for (const ticker of watchSet) {
      const q = liveMarket.quotes[ticker];
      if (!q || q.qty < minQty) continue;
      const pct = q.pctChange;
      const absPct = Math.abs(pct);
      if (absPct < 5) continue;

      const dir = pct > 0 ? "up" : "down";
      const tier = absPct >= 10 ? 10 : 5;
      const priority = tier >= 10 ? "urgent" : "normal";
      const sign = pct > 0 ? "+" : "";
      const rankNote = rankByTicker[ticker] ? ` · rank #${rankByTicker[ticker]}` : "";
      triggers.push({
        id: `move:${marketDate}:${ticker}:${dir}${tier}`,
        kind: "watchlist_move",
        priority,
        ticker,
        headline: `${ticker} ${sign}${pct.toFixed(1)}% intraday (Rs ${q.ltp.toFixed(1)})`,
        detail: `Vol ${q.qty.toLocaleString("en-US")} shares${rankNote}`,
        url: `https://n-quant.cloud.run/stock/${encodeURIComponent(ticker)}`,
      });
    }
  }

  // 2. Breaking corporate filings keyed strictly by Merolagani announcementID
  const validIds = (announcements || []).map(a => a.id).filter(Number.isFinite);
  const maxAnnouncementId = validIds.length > 0 ? Math.max(...validIds) : lastSeenAnnouncementId;
  const watermarkInitialized = Number.isFinite(Number(lastSeenAnnouncementId)) && Number(lastSeenAnnouncementId) > 0;

  if (watermarkInitialized) {
    const cutoff = Number(lastSeenAnnouncementId);
    const fresh = (announcements || [])
      .filter(a => a.id > cutoff)
      .sort((a, b) => a.id - b.id);

    for (const ann of fresh) {
      const cls = classifyAnnouncementTitle(ann.title);
      if (!cls) continue;
      const matched = (ann.tickers || []).filter(t => topFocusSet.has(t));
      const inWatchlist = matched.some(t => watchSet.has(t));
      // Only send resumed-trading notices if the user specifically watches that ticker
      if (cls.type === "resumed" && !inWatchlist) continue;
      // Ignore un-tracked stocks unless it's an urgent suspension/lock-in on a top/watched name
      if (matched.length === 0) continue;

      const primary = matched.find(t => watchSet.has(t)) || matched[0];
      const priority = inWatchlist || cls.priority === "urgent" ? "urgent" : "normal";
      const cleanTitle = ann.title.length > 140 ? `${ann.title.slice(0, 137)}...` : ann.title;
      triggers.push({
        id: `filing:${ann.id}`,
        kind: "filing",
        priority,
        ticker: primary,
        headline: `${primary} — ${cls.label}${inWatchlist ? " (Watchlist)" : ""}`,
        detail: cleanTitle,
        url: ann.url,
      });
    }
  }

  return {
    todayNpt: npt.date,
    timeLabel: npt.timeLabel,
    marketDate,
    marketOpenToday,
    watermarkSeeded: !watermarkInitialized && maxAnnouncementId != null,
    maxAnnouncementId,
    triggers,
  };
}

function formatIntradayTelegramHtml(triggers, { timeLabel = "", siteUrl = "https://n-quant.cloud.run" } = {}) {
  const hasUrgent = triggers.some(t => t.priority === "urgent");
  const header = hasUrgent
    ? `<b>NEPSEQuant URGENT · ${escapeHtml(timeLabel)}</b>`
    : `<b>NEPSEQuant Live · ${escapeHtml(timeLabel)}</b>`;

  const lines = [header, ""];
  for (const t of triggers) {
    const tag = t.priority === "urgent" ? "[URGENT] " : "";
    lines.push(`• ${tag}<b>${escapeHtml(t.headline)}</b>`);
    if (t.detail) lines.push(`  ${escapeHtml(t.detail)}`);
    if (t.url) lines.push(`  ${escapeHtml(t.url)}`);
  }
  if (!triggers.some(t => t.url && t.url.startsWith(siteUrl))) {
    lines.push("", escapeHtml(siteUrl));
  }
  return lines.join("\n");
}

// Find liquid top-30 stocks closing at/within 0.1% of their 252-session closing high
function findNew52wHighCloses(result, limit = 3) {
  const out = [];
  const { tickers, returns, nD, liquidMask, signalData } = result || {};
  if (!tickers || !returns || !nD || nD < 60) return out;
  const idxByTicker = Object.fromEntries(tickers.map((t, i) => [t, i]));
  const topCandidates = (signalData || []).filter(d => d.liquid !== false).slice(0, 30);

  for (const d of topCandidates) {
    const idx = idxByTicker[d.ticker];
    if (idx == null || (liquidMask && !liquidMask[idx])) continue;
    const row = returns[idx];
    const from = Math.max(0, nD - 252);
    let cum = 0;
    let prevPeak = -Infinity;
    let obs = 0;
    for (let t = from; t < nD - 1; t++) {
      if (Number.isFinite(row[t])) {
        cum += row[t];
        obs++;
        if (cum > prevPeak) prevPeak = cum;
      }
    }
    const lastR = row[nD - 1];
    if (obs < 60 || !Number.isFinite(lastR) || lastR <= 0) continue;
    const finalCum = cum + lastR;
    if (finalCum > prevPeak + 1e-6) {
      out.push({ ticker: d.ticker, dayPct: (Math.exp(lastR) - 1) * 100 });
      if (out.length >= limit) break;
    }
  }
  return out;
}

function buildDailyWrapMessage({ result, ledger = null, watchlist = [], siteUrl = "https://n-quant.cloud.run" }) {
  const picks = buildStockPicks(result);
  const asOf = picks.asOfDate || result.dates?.[result.dates.length - 1] || "latest";
  const tg = result.trendGateState || {};
  const investedPct = Math.round((result.combinedScale ?? 0) * 100);
  const regime = result.lastRegime || "calm";
  const nrbStance = result.nrbMacro?.stance || "neutral";

  const lines = [`<b>NEPSEQuant Daily Wrap · ${escapeHtml(asOf)}</b>`];

  // 1. Brake / Regime Event Alerts (real 3-close ±1.5% Trend Gate, never noisy 0.25% flips)
  const alerts = [];
  if (tg.prevState && tg.currentState && tg.prevState !== tg.currentState) {
    alerts.push(
      tg.currentState === "bull"
        ? `BRAKE OFF: NEPSE confirmed 3 closes above 50d MA — model deploying (${investedPct}% invested).`
        : `BRAKE ON: NEPSE confirmed 3 closes below 50d MA — model ${investedPct > 0 ? `cutting back to ${investedPct}% in shares` : "moving fully to cash"}.`
    );
  } else if (tg.confirmDays >= 2) {
    if (tg.currentState !== "bull" && tg.upStreak === tg.confirmDays - 1) {
      alerts.push(`EARLY WARNING: Close #${tg.upStreak} of ${tg.confirmDays} above 50d MA (+1.5% band). One more turns the brake off.`);
    } else if (tg.currentState !== "bear" && tg.downStreak === tg.confirmDays - 1) {
      alerts.push(`EARLY WARNING: Close #${tg.downStreak} of ${tg.confirmDays} below 50d MA (-1.5% band). One more turns the brake on.`);
    }
  }

  const rs = result.regimeSeries || [];
  if (rs.length >= 2 && rs[rs.length - 1].regime !== rs[rs.length - 2].regime) {
    alerts.push(`REGIME SHIFT: ${rs[rs.length - 2].regime} -> ${rs[rs.length - 1].regime}.`);
  }

  for (const a of alerts) {
    lines.push(`<b>ALERT:</b> ${escapeHtml(a)}`);
  }

  const maDiff = Number.isFinite(tg.pctVsMA) ? `${tg.pctVsMA >= 0 ? "+" : ""}${tg.pctVsMA.toFixed(1)}% vs ${tg.maLen || 50}d MA` : "";
  lines.push(
    `Market: ${escapeHtml(regime)} · ${investedPct}% invested${maDiff ? ` (${escapeHtml(maDiff)})` : ""} · NRB: ${escapeHtml(nrbStance)}`
  );

  // 2. Top Leaders
  const leaders = (picks.leaders || []).slice(0, 5);
  if (leaders.length > 0) {
    lines.push("", `<b>Top Leaders:</b> ${escapeHtml(leaders.map(p => p.ticker).join(", "))}`);
  }

  // 3. Peer Catch-Up (clearly distinguishing stock rank vs sector name)
  const catchUp = (picks.catchUp || []).slice(0, 3);
  if (catchUp.length > 0) {
    lines.push("", "<b>Peer Catch-Up:</b>");
    for (const p of catchUp) {
      const peersTxt = (p.leadingPeers || [])
        .slice(0, 2)
        .map(lp => `${lp.ticker} ${lp.ret20d >= 0 ? "+" : ""}${(lp.ret20d * 100).toFixed(1)}%`)
        .join(", ");
      const gapTxt = p.catchUpGap != null ? `+${(p.catchUpGap * 100).toFixed(1)}% gap` : "";
      lines.push(
        `• <b>${escapeHtml(p.ticker)}</b> (#${p.rank}, ${escapeHtml(p.sector)}) — ${escapeHtml(peersTxt)}${gapTxt ? ` (${escapeHtml(gapTxt)})` : ""}`
      );
    }
  }

  // 4. Fresh 52-week closing highs among liquid top-30 leaders
  const highs = findNew52wHighCloses(result, 3);
  if (highs.length > 0) {
    const highTxt = highs.map(h => `${h.ticker} (+${h.dayPct.toFixed(1)}%)`).join(", ");
    lines.push("", `<b>New 52w Highs:</b> ${escapeHtml(highTxt)}`);
  }

  // 5. Watchlist note if configured
  const watchSet = new Set(parseWatchlist(watchlist));
  if (watchSet.size > 0) {
    const rankMap = Object.fromEntries((result.signalData || []).map((d, i) => [d.ticker, i + 1]));
    const watchedList = [...watchSet]
      .filter(t => rankMap[t] != null)
      .slice(0, 6)
      .map(t => `${t} #${rankMap[t]}`);
    if (watchedList.length > 0) {
      lines.push("", `<b>Watchlist ranks:</b> ${escapeHtml(watchedList.join(" · "))}`);
    }
  }

  // 6. Actionable Filings (fresh positive catalysts + active cautions)
  const posCats = (picks.catalysts || []).slice(0, 3).map(c => `${c.ticker} (${c.short || "catalyst"})`);
  const cautions = (picks.cautions || []).slice(0, 2).map(c => `${c.ticker} (${c.short || "caution"})`);
  if (posCats.length > 0 || cautions.length > 0) {
    lines.push("", "<b>Filings:</b>");
    if (posCats.length > 0) lines.push(`• Positive: ${escapeHtml(posCats.join(" · "))}`);
    if (cautions.length > 0) lines.push(`• Watch out: ${escapeHtml(cautions.join(" · "))}`);
  }

  // 7. Live Paper Ledger
  if (ledger && ledger.portfolios) {
    const pct = eq => {
      const v = ((eq ?? 1) - 1) * 100;
      return `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
    };
    const sess = ledger.sessions ?? 0;
    const since = ledger.modelHistory?.length ? ` (new rules since ${ledger.model?.since})` : "";
    lines.push(
      "",
      `<b>Live Paper Ledger (${sess} day${sess === 1 ? "" : "s"}):</b>`,
      `Leaders ${pct(ledger.portfolios.topLeaders?.equity)} · Catch-Up ${pct(ledger.portfolios.peerCatchUp?.equity)} · Balanced ${pct(ledger.portfolios.balanced?.equity)}${escapeHtml(since)} · NEPSE ${pct(ledger.benchmarkEquity)}`
    );
  }

  lines.push("", escapeHtml(siteUrl));
  return lines.join("\n");
}

async function sendTelegramMessage({
  botToken,
  chatId,
  htmlText,
  disablePreview = true,
  fetchImpl = fetch,
  timeoutMs = 10_000,
}) {
  if (!botToken || !chatId) {
    return { ok: false, error: "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not configured" };
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(chatId),
      text: htmlText,
      parse_mode: "HTML",
      disable_web_page_preview: disablePreview,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body?.ok) {
    return {
      ok: false,
      status: res.status,
      error: body?.description || `Telegram HTTP ${res.status}`,
    };
  }
  return { ok: true, messageId: body.result?.message_id ?? null };
}

export {
  getNptParts,
  escapeHtml,
  parseWatchlist,
  parseLatestMarketHtml,
  classifyAnnouncementTitle,
  extractTickersFromTitle,
  fetchLiveMarketQuotes,
  fetchLiveAnnouncements,
  evaluateIntradayAlerts,
  formatIntradayTelegramHtml,
  findNew52wHighCloses,
  buildDailyWrapMessage,
  sendTelegramMessage,
};
