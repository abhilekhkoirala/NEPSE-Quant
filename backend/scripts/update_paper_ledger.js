#!/usr/bin/env node
// Daily Paper-Trading Ledger Updater
// ==================================
// Run inside GitHub Actions right after daily NEPSE scraping + Brain 2 sync
// (or manually via `node backend/scripts/update_paper_ledger.js [--dry-run]`).
// Marks yesterday's locked picks to market and locks today's new picks into
// `backend/data/paper_ledger.json`.

import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { loadRaw, PAPER_LEDGER_OUT } from "../src/services/dataService.js";
import { loadNews } from "../src/services/newsService.js";
import { runPipeline } from "../src/services/pipelineService.js";
import { DEFAULT_PARAMS } from "../src/config/constants.js";
import { updatePaperLedger } from "../src/quant/paperLedger.js";

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const raw = loadRaw();
  if (!raw) {
    console.error("[paper-ledger] Missing price/sector CSVs in backend/data/. Run scrape_nepse.py first.");
    process.exit(1);
  }
  const news = loadNews();
  const result = await runPipeline(raw, DEFAULT_PARAMS, news?.items || []);

  let existing = null;
  if (existsSync(PAPER_LEDGER_OUT)) {
    try {
      existing = JSON.parse(readFileSync(PAPER_LEDGER_OUT, "utf8"));
    } catch (e) {
      console.warn("[paper-ledger] Warning: existing paper_ledger.json unreadable, re-initializing:", e.message);
    }
  }

  const { ledger, updated, reason } = updatePaperLedger(existing, result);
  console.log(
    `[paper-ledger] date=${ledger.lastDate} sessions=${ledger.sessions} status=${reason} ` +
    `topLeaders=${((ledger.portfolios.topLeaders.equity - 1) * 100).toFixed(2)}% ` +
    `peerCatchUp=${((ledger.portfolios.peerCatchUp.equity - 1) * 100).toFixed(2)}% ` +
    `balanced=${((ledger.portfolios.balanced.equity - 1) * 100).toFixed(2)}% ` +
    `nepse=${((ledger.benchmarkEquity - 1) * 100).toFixed(2)}%`
  );

  if (dryRun) {
    console.log("[paper-ledger] --dry-run set: leaving disk untouched.");
    return;
  }
  if (!updated && existsSync(PAPER_LEDGER_OUT)) {
    console.log("[paper-ledger] Already recorded for", ledger.lastDate, "— no write needed.");
    return;
  }

  const tmp = `${PAPER_LEDGER_OUT}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(ledger, null, 2), "utf8");
  renameSync(tmp, PAPER_LEDGER_OUT);
  console.log("[paper-ledger] Saved:", PAPER_LEDGER_OUT);
}

main().catch(err => {
  console.error("[paper-ledger] Failed:", err);
  process.exit(1);
});
