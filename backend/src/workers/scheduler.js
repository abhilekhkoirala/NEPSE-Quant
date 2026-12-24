// Daily auto-scrape scheduler. Isolated here (rather than inline in
// server.js, where it originally lived) per the brief's section 15 —
// background tasks live under backend/workers/ so they can later move to
// a real scheduler (cron, APScheduler, etc.) without touching the API
// layer. For now it's the same setInterval-based check the original app
// used, moved verbatim, just calling back into dataService.runScraper().
import { runScraper, loadRaw, runFundamentalsScraper, shouldRefreshFundamentals, runFilingsRefresh } from "../services/dataService.js";
import { runPipeline, getCurrent } from "../services/pipelineService.js";
import { loadNews } from "../services/newsService.js";
import { runIpoScraper } from "../services/ipoService.js";
import { DEFAULT_PARAMS } from "../config/constants.js";

// NEPSE market closes at 3:00 PM NPT (UTC+5:45). Scrapes at 4:00 PM NPT to
// ensure data is published. Checked every minute across a 15-minute window
// (16:00–16:14 NPT) so event-loop jitter can never skip the day's run.
let lastScheduledScrape = null;

function shouldScrapeNow(now = new Date()) {
  const nepalOffset = 5 * 60 + 45;
  const nepalMs = now.getTime() + nepalOffset * 60 * 1000;
  const nepalDate = new Date(nepalMs);
  const nepalHour = nepalDate.getUTCHours();
  const nepalMin = nepalDate.getUTCMinutes();
  const dayOfWeek = nepalDate.getUTCDay();
  const dateStr = nepalDate.toISOString().slice(0, 10);

  const isNepseWeekday = dayOfWeek >= 0 && dayOfWeek <= 4; // Sun–Thu
  const isTargetWindow = nepalHour === 16 && nepalMin < 15;
  const notYetRunToday = lastScheduledScrape !== dateStr;

  return isNepseWeekday && isTargetWindow && notYetRunToday;
}

async function runDailyRefreshCycle(dateStr) {
  console.log(`[scheduler] Triggering scheduled scrape + pipeline recompute for ${dateStr}...`);
  const status = await runScraper();
  if (status === "already_running") {
    console.log("[scheduler] Scraper already running; skipping duplicate cycle.");
    return;
  }

  // Weekly best-effort fundamentals snapshot (used strictly as a live overlay, never historical)
  if (shouldRefreshFundamentals(7)) {
    try {
      await runFundamentalsScraper();
    } catch (fundErr) {
      console.warn("[scheduler] Best-effort fundamentals refresh skipped/failed:", fundErr.message);
    }
  }

  // Daily best-effort NRB PDF + corporate notice extraction (builds point-in-time archive)
  try {
    await runFilingsRefresh();
  } catch (filErr) {
    console.warn("[scheduler] Best-effort filings extraction skipped/failed:", filErr.message);
  }

  // Automatically re-run the quant pipeline on the freshly scraped prices, filings & news
  const raw = loadRaw();
  if (raw) {
    const activeParams = getCurrent()?.params || DEFAULT_PARAMS;
    const news = loadNews();
    await runPipeline(raw, activeParams, news.items || []);
    console.log("[scheduler] Pipeline automatically recomputed on fresh data.");
  }

  // Best-effort IPO refresh (does not fail the daily price cycle)
  try {
    await runIpoScraper();
  } catch (ipoErr) {
    console.warn("[scheduler] Best-effort IPO refresh skipped/failed:", ipoErr.message);
  }
}

function startScheduler() {
  setInterval(() => {
    if (shouldScrapeNow()) {
      const nepalMs = Date.now() + (5 * 60 + 45) * 60 * 1000;
      const dateStr = new Date(nepalMs).toISOString().slice(0, 10);
      lastScheduledScrape = dateStr;
      runDailyRefreshCycle(dateStr)
        .then(() => console.log("[scheduler] Daily refresh cycle completed successfully."))
        .catch(err => {
          console.error("[scheduler] Daily refresh cycle failed:", err.message);
          lastScheduledScrape = null;
        });
    }
  }, 60 * 1000);
  console.log("[scheduler] Auto-scrape + auto-recompute active — runs daily at 4:00 PM NPT (Sun–Thu)");
}

function getLastScheduledScrape() { return lastScheduledScrape; }

export { startScheduler, getLastScheduledScrape, shouldScrapeNow };
