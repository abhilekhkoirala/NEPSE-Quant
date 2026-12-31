#!/usr/bin/env node
// Pre-market heads-up sender. The before-open run of daily-nepse-data.yml calls it
// after refreshing news, IPOs and filings.
//
// Usage:
//   node backend/scripts/send_heads_up.js [--dry-run] [--force]
//
// PREV_NEWS_FILE is the news file from before this run's scrape; without it no
// headline can be called new, so headlines are left out. Skips weekends and
// anything after the 15:00 close, in case GitHub starts the run very late.

import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { DATA_DIR, loadRaw } from "../src/services/dataService.js";
import { loadNews } from "../src/services/newsService.js";
import { runPipeline } from "../src/services/pipelineService.js";
import { DEFAULT_PARAMS } from "../src/config/constants.js";
import { getNptParts, sendTelegramMessage } from "../src/quant/alerts.js";
import { buildHeadsUpMessage } from "../src/quant/headsUp.js";

const dryRun = process.argv.includes("--dry-run");
const force = process.argv.includes("--force");

function readJson(path) {
  try {
    return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
  } catch (e) {
    console.warn(`[heads-up] Could not read ${path}: ${e.message}`);
    return null;
  }
}

// Notices are often published weeks before the date they announce, and the newest
// scrape holds only the last 100, so read the archived scrapes as well.
function loadNotices(todayIso) {
  const dir = join(DATA_DIR, "filings_history");
  const files = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".json")).sort() : [];
  const notices = [];
  const seenUrls = new Set();
  for (const f of files) {
    const items = readJson(join(dir, f))?.announcements || [];
    notices.push(...items);
    if (f.slice(0, 10) < todayIso) for (const n of items) seenUrls.add(n.url);
  }
  const latest = readJson(join(DATA_DIR, "nepse_filings_raw.json"))?.announcements || [];
  // With no earlier scrape to compare against, nothing can be called new
  if (seenUrls.size === 0) for (const n of latest) seenUrls.add(n.url);
  return { notices: [...latest, ...notices], seenUrls };
}

async function main() {
  const now = new Date();
  const npt = getNptParts(now);
  if (!force && (!npt.isTradingDay || npt.hour >= 15)) {
    console.log(`[heads-up] ${npt.date} ${npt.timeLabel} is not before or during a session, skipping.`);
    return;
  }
  const raw = loadRaw();
  if (!raw) {
    console.error("[heads-up] Missing price/sector CSVs in backend/data/.");
    process.exit(1);
  }
  const news = loadNews()?.items || [];
  const message = buildHeadsUpMessage({
    result: await runPipeline(raw, DEFAULT_PARAMS, news),
    ...loadNotices(npt.date),
    news,
    previousNews: readJson(process.env.PREV_NEWS_FILE)?.items ?? null,
    watchlist: process.env.WATCHLIST_TICKERS || "",
    siteUrl: process.env.SITE_URL || "https://n-quant.cloud.run",
    now,
  });

  if (dryRun) {
    console.log(message);
    return;
  }
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!botToken || !chatId) {
    console.log("::warning::Heads-up not sent: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set.");
    return;
  }
  const res = await sendTelegramMessage({ botToken, chatId, htmlText: message });
  if (!res.ok) {
    console.error(`[heads-up] Telegram delivery failed: ${res.error}`);
    process.exit(1);
  }
  console.log(`[heads-up] Sent for ${npt.date} (message_id=${res.messageId}).`);
}

main().catch(err => {
  console.error("[heads-up] Unexpected error:", err);
  process.exit(1);
});
