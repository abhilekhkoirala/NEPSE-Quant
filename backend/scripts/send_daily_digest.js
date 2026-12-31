#!/usr/bin/env node
// Daily NEPSE Close Wrap — Telegram Digest Sender
// ===============================================
// Runs inside `.github/workflows/daily-nepse-data.yml` right after official
// closing prices, Brain 2 filings, and the live Paper Ledger publish.
//
// Holiday guard:
//   When PREV_PRICE_DATE is provided (the last price date before today's scrape),
//   skips sending if today's scrape did not add a newer trading date — keeping
//   Nepal public holidays silent unless --force / FORCE_DIGEST=true is passed.
//
// Usage:
//   node backend/scripts/send_daily_digest.js [--dry-run] [--force]

import { loadRaw, loadPaperLedger } from "../src/services/dataService.js";
import { loadNews } from "../src/services/newsService.js";
import { runPipeline } from "../src/services/pipelineService.js";
import { DEFAULT_PARAMS } from "../src/config/constants.js";
import { buildDailyWrapMessage, sendTelegramMessage } from "../src/quant/alerts.js";

const dryRun = process.argv.includes("--dry-run");
const force = process.argv.includes("--force") || String(process.env.FORCE_DIGEST || "").toLowerCase() === "true";

async function main() {
  const raw = loadRaw();
  if (!raw) {
    console.error("[digest] Missing price/sector CSVs in backend/data/.");
    process.exit(1);
  }

  const latestDate = raw.dates?.[raw.dates.length - 1] || "";
  const prevDate = String(process.env.PREV_PRICE_DATE || "").trim();
  if (!force && prevDate && latestDate && latestDate <= prevDate) {
    console.log(`[digest] No new trading date (${latestDate} <= ${prevDate}) — holiday or unchanged close, skipping.`);
    return;
  }

  const news = loadNews();
  const result = await runPipeline(raw, DEFAULT_PARAMS, news?.items || []);
  const ledger = loadPaperLedger();
  const message = buildDailyWrapMessage({
    result,
    ledger,
    watchlist: process.env.WATCHLIST_TICKERS || "",
    siteUrl: process.env.SITE_URL || "https://n-quant.cloud.run",
  });

  if (dryRun) {
    console.log("[digest] --dry-run preview:\n");
    console.log(message);
    return;
  }

  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!botToken || !chatId) {
    console.log("[digest] TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set — skipping delivery.");
    return;
  }

  const res = await sendTelegramMessage({ botToken, chatId, htmlText: message });
  if (!res.ok) {
    console.error(`[digest] Telegram delivery failed: ${res.error}`);
    process.exit(1);
  }
  console.log(`[digest] Sent Telegram daily wrap for ${latestDate} (message_id=${res.messageId}).`);
}

main().catch(err => {
  console.error("[digest] Unexpected error:", err);
  process.exit(1);
});
