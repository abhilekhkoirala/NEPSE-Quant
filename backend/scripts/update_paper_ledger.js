#!/usr/bin/env node
// Daily Paper-Trading Ledger Updater
// ==================================
// Run inside GitHub Actions right after daily NEPSE scraping + Brain 2 sync
// (or manually via `node backend/scripts/update_paper_ledger.js [--dry-run]`).
// Marks yesterday's locked picks to market and locks today's new picks into
// `backend/data/paper_ledger.json`.
//
// Exit codes:
//   0  updated, or nothing new to record
//   1  the existing ledger is damaged, or an unexpected error (needs a person)
//   3  today's data is incomplete, so nothing was written. Safe: the next good
//      run records every missed session.

import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { loadRaw, PAPER_LEDGER_OUT } from "../src/services/dataService.js";
import { loadNews } from "../src/services/newsService.js";
import { runPipeline } from "../src/services/pipelineService.js";
import { DEFAULT_PARAMS } from "../src/config/constants.js";
import { updatePaperLedger, isValidLedger } from "../src/quant/paperLedger.js";
import { findLedgerInputProblems } from "../src/data/validate.js";

const EXIT_INPUTS_INCOMPLETE = 3;

const dryRun = process.argv.includes("--dry-run");

async function main() {
  const raw = loadRaw();
  if (!raw) {
    console.error("[paper-ledger] Missing price/sector CSVs in backend/data/. Run scrape_nepse.py first.");
    process.exit(1);
  }

  // Never replace a damaged track record with a fresh Day 0.
  let existing = null;
  if (existsSync(PAPER_LEDGER_OUT)) {
    let parseError = "unexpected structure";
    try {
      existing = JSON.parse(readFileSync(PAPER_LEDGER_OUT, "utf8"));
    } catch (e) {
      parseError = e.message;
    }
    if (!isValidLedger(existing)) {
      console.error(
        `[paper-ledger] ${PAPER_LEDGER_OUT} exists but is damaged (${parseError}). ` +
        "Repair it, or delete it on the data-snapshot branch to start a new track record."
      );
      process.exit(1);
    }
  }

  const heldTickers = [...new Set(Object.values(existing?.portfolios || {}).flatMap(p => Object.keys(p.positions || {})))];
  const problems = findLedgerInputProblems(raw, { heldTickers });
  if (problems.length > 0) {
    console.error(`[paper-ledger] Skipped, today's data is incomplete: ${problems.join("; ")}.`);
    process.exit(EXIT_INPUTS_INCOMPLETE);
  }

  const news = loadNews();
  const result = await runPipeline(raw, DEFAULT_PARAMS, news?.items || []);

  const { ledger, updated, reason, sessionsAdded } = updatePaperLedger(existing, result);
  console.log(
    `[paper-ledger] date=${ledger.lastDate} sessions=${ledger.sessions} status=${reason} added=${sessionsAdded} ` +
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
