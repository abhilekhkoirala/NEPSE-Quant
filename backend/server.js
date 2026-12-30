// Backend entry point. Run with:
//   node --env-file=.env server.js
// (Node 20.6+loads .env natively — no dotenv dependency needed. The
// original server.js never actually loaded .env at all, which is why
// GEMINI_API_KEY was silently undefined even though a key existed in the
// frontend's .env under the wrong name — see README "Known issues fixed".)
import { createApp } from "./src/app.js";
import { startScheduler } from "./src/workers/scheduler.js";
import { isRemoteSyncMode, syncRemoteData, MODEL_INPUT_FILES } from "./src/services/dataService.js";
import { refreshCache as refreshIpoCache } from "./src/services/ipoService.js";
import { getCurrent, refreshAll } from "./src/services/pipelineService.js";

const PORT = process.env.PORT || 3001;

const app = createApp();
app.listen(PORT, () => console.log(`[server] Running on http://localhost:${PORT}`));

async function _runRemoteSyncCycle() {
  try {
    const res = await syncRemoteData();
    if (res.updatedFiles?.length > 0) {
      refreshIpoCache();
      // The ledger and IPO list are display-only, so they don't need a new model run
      if (getCurrent() && res.updatedFiles.some(f => MODEL_INPUT_FILES.includes(f))) await refreshAll();
    }
  } catch (err) {
    console.warn("[sync] Periodic remote sync error:", err.message);
  }
}

if (isRemoteSyncMode()) {
  const intervalMs = Math.max(5 * 60_000, Number(process.env.REMOTE_SYNC_INTERVAL_MS) || 30 * 60_000);
  console.log(`[sync] Remote data sync active (every ${Math.round(intervalMs / 60_000)}m).`);
  setTimeout(_runRemoteSyncCycle, 2_000).unref();
  setInterval(_runRemoteSyncCycle, intervalMs).unref();
} else if (process.env.DISABLE_SCHEDULER !== "true") {
  startScheduler();
}
