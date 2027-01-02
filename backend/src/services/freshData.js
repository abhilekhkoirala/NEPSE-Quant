// Keeps the site on the newest published snapshot. Cloud Run gives this server
// almost no CPU while no request is open, so a download started by a timer stalls
// until it times out, and a new server then keeps the older files it was deployed
// with. Downloads therefore run while an API request waits for them.
import { isRemoteSyncMode, syncRemoteData, MODEL_INPUT_FILES } from "./dataService.js";
import { refreshCache as refreshIpoCache } from "./ipoService.js";
import { getCurrent, refreshAll } from "./pipelineService.js";

const CHECK_EVERY_MS = Math.max(5 * 60_000, Number(process.env.REMOTE_SYNC_INTERVAL_MS) || 30 * 60_000);
const RETRY_AFTER_MS = 60_000;
const MAX_WAIT_MS = 20_000; // longer than one download may take, so a slow GitHub can't hang the site

async function applySync(res) {
  if (!res.updatedFiles?.length) return;
  refreshIpoCache();
  // The ledger and IPO list are display-only, so they don't need a new model run
  if (getCurrent() && res.updatedFiles.some(f => MODEL_INPUT_FILES.includes(f))) await refreshAll();
}

function createFreshData({ enabled = isRemoteSyncMode, sync = syncRemoteData, apply = applySync, now = Date.now, maxWaitMs = MAX_WAIT_MS } = {}) {
  let running = null;
  let nextAt = 0;
  let failed = false;

  async function run() {
    let ok = false;
    try {
      const res = await sync();
      if (res.status === "already_running") return; // someone pressed refresh: look again on the next request
      ok = res.ok;
      if (!ok) console.warn(`[sync] Failed, trying again in a minute: ${res.errors.map(e => `${e.file}: ${e.error}`).join("; ")}`);
      nextAt = now() + (ok ? CHECK_EVERY_MS : RETRY_AFTER_MS);
      failed = !ok;
      await apply(res);
    } catch (err) {
      console.warn("[sync] Error:", err.message);
      if (!ok) { nextAt = now() + RETRY_AFTER_MS; failed = true; }
    }
  }

  // Resolves once the newest files are in use, the download failed, or time is up.
  async function ensure() {
    if (!enabled()) return;
    if (!running) {
      if (now() < nextAt) return;
      running = run().finally(() => { running = null; });
    }
    let timer;
    await Promise.race([running, new Promise(r => { timer = setTimeout(r, maxWaitMs); })]);
    clearTimeout(timer);
  }

  return { ensure, updateFailed: () => failed };
}

const freshData = createFreshData();

// The refresh routes download for themselves, and logging in needs no prices.
const SKIP = /^\/(?:stocks\/refresh|account)/;
function waitForFreshData(req, res, next) {
  if (SKIP.test(req.path)) return next();
  freshData.ensure().then(() => next(), next);
}

const isUpdateFailed = () => freshData.updateFailed();

export { createFreshData, waitForFreshData, isUpdateFailed };
