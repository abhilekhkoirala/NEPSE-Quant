// Serves structured NEPSE corporate filings & NRB macro features extracted
// by Inkling-2 (or deterministic offline parser), plus on-demand refresh.
import { Router } from "express";
import { asyncRoute } from "./_utils.js";
import {
  loadFilingFeatures,
  runFilingsRefresh,
  isFilingsScraperRunning,
  loadRaw,
} from "../services/dataService.js";
import { loadNews } from "../services/newsService.js";
import { getCurrent, runPipeline } from "../services/pipelineService.js";

const router = Router();

// GET /api/filings — latest extracted NRB macro stance & per-ticker corporate catalysts
router.get("/", (req, res) => {
  const features = loadFilingFeatures();
  if (!features) {
    return res.json({
      loaded: false,
      running: isFilingsScraperRunning(),
      extractor_mode: "not_run",
      inkling_configured: Boolean(process.env.INKLING_BASE_URL),
      nrbMacro: null,
      ticker_count: 0,
      recentCatalysts: [],
      allCatalysts: [],
      bySymbol: {},
    });
  }
  const typeFilter = String(req.query.type || "").trim().toLowerCase();
  const tagged = (features.announcementsExtracted || [])
    .filter(a => Array.isArray(a.tickers) && a.tickers.length > 0)
    .reverse();
  const allCatalysts = (typeFilter
    ? tagged.filter(a => String(a.catalyst_type || "").toLowerCase() === typeFilter)
    : tagged
  ).slice(0, 60);

  res.json({
    loaded: true,
    running: isFilingsScraperRunning(),
    ...features,
    allCatalysts,
  });
});

// POST /api/filings/refresh — scrape live NRB PDFs + Merolagani notices & extract features
router.post("/refresh", asyncRoute(async (req, res) => {
  if (isFilingsScraperRunning()) {
    return res.status(202).json({
      status: "already_running",
      message: "Filings & NRB macro extraction is already in progress.",
    });
  }
  const status = await runFilingsRefresh();
  const features = loadFilingFeatures();

  // Recompute live pipeline so signals & NRB macro stance reflect the fresh extraction
  const cur = getCurrent();
  const raw = loadRaw();
  if (cur && raw) {
    const news = loadNews();
    await runPipeline(raw, cur.params, news.items || []);
  }

  res.json({
    status,
    loaded: Boolean(features),
    extracted_at: features?.extracted_at || null,
    extractor_mode: features?.extractor_mode || "deterministic",
    ticker_count: features?.ticker_count || 0,
    nrbMacro: features?.nrbMacro || null,
    recentCatalysts: features?.recentCatalysts || [],
  });
}));

export default router;
