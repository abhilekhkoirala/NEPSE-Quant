// Secret-protected endpoint invoked every 5 minutes during NEPSE trading hours
// (Mon-Fri 11:00-15:15 NPT) by the Cloudflare Worker in `alerts-worker/`.
// Always computes against the canonical DEFAULT_PARAMS model (never visitor-mutated
// custom runs) and refuses every request if ALERTS_WEBHOOK_SECRET is unset.
import { timingSafeEqual } from "crypto";
import { Router } from "express";
import { asyncRoute, sendError } from "./_utils.js";
import { refreshDefault } from "../services/pipelineService.js";
import {
  fetchLiveMarketQuotes,
  fetchLiveAnnouncements,
  evaluateIntradayAlerts,
  parseWatchlist,
} from "../quant/alerts.js";

const router = Router();

function _isAuthorized(req) {
  const expected = String(process.env.ALERTS_WEBHOOK_SECRET || "").trim();
  if (!expected) return { ok: false, unconfigured: true };
  const provided = String(req.get("x-alert-secret") || "").trim();
  if (!provided) return { ok: false, unconfigured: false };
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  if (a.length !== b.length) return { ok: false, unconfigured: false };
  return { ok: timingSafeEqual(a, b), unconfigured: false };
}

router.post("/intraday-check", asyncRoute(async (req, res) => {
  const auth = _isAuthorized(req);
  if (auth.unconfigured) {
    return sendError(res, 503, "ALERTS_NOT_CONFIGURED", "ALERTS_WEBHOOK_SECRET is not set on this server.");
  }
  if (!auth.ok) {
    return sendError(res, 401, "UNAUTHORIZED", "Invalid or missing X-Alert-Secret header.");
  }

  // Always use the canonical default-params model (waits for single-flight run if cold-started)
  const result = await refreshDefault();
  if (!result) {
    return sendError(res, 503, "NO_DATA", "Market data is not available yet.");
  }

  const body = req.body && typeof req.body === "object" ? req.body : {};
  const watchlist = parseWatchlist(
    body.watchlist && body.watchlist.length ? body.watchlist : process.env.WATCHLIST_TICKERS || ""
  );
  const lastSeenAnnouncementId = Number.isFinite(Number(body.lastSeenAnnouncementId))
    ? Number(body.lastSeenAnnouncementId)
    : null;

  const knownTickers = new Set(result.tickers || []);
  const warnings = [];
  const [liveMarket, announcements] = await Promise.all([
    fetchLiveMarketQuotes(knownTickers).catch(err => {
      warnings.push(`LatestMarket fetch failed: ${err.message}`);
      return null;
    }),
    fetchLiveAnnouncements(knownTickers).catch(err => {
      warnings.push(`Announcements fetch failed: ${err.message}`);
      return [];
    }),
  ]);

  const evaluated = evaluateIntradayAlerts({
    result,
    liveMarket,
    announcements,
    watchlist,
    lastSeenAnnouncementId,
  });

  res.json({
    ok: true,
    asOfDate: result.dates?.[result.dates.length - 1] ?? null,
    watchlistCount: watchlist.length,
    quotesParsed: Object.keys(liveMarket?.quotes || {}).length,
    announcementsParsed: announcements.length,
    warnings,
    ...evaluated,
  });
}));

export default router;
