// Ensemble signal data — the Signals tab. Requires a pipeline run (POST
// /api/backtests) since the signal only exists as part of that run's
// output.
import { Router } from "express";
import { sendError } from "./_utils.js";
import { getCurrent } from "../services/pipelineService.js";
import { getVisitor } from "../services/visitorSession.js";
import { loadFilingFeatures } from "../services/dataService.js";
import { loadNews } from "../services/newsService.js";
import { getStockPicks } from "../quant/stockPicker.js";
import { buildStockTearsheet } from "../quant/tearsheet.js";

const router = Router();

function requireCurrent(req, res) {
  const result = getCurrent(getVisitor(req)?.params);
  if (!result) { sendError(res, 409, "NO_PIPELINE_RESULT", "Pipeline has not run yet — call POST /api/backtests first."); return null; }
  return result;
}

// GET /api/signals — full ranked signal list + prevSignals (for the ΔSIG
// column the Signals tab shows against the previous run).
router.get("/", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  const { standings } = getStockPicks(result);
  const signalData = result.signalData.map(d => ({ ...d, short: standings[d.ticker] ?? null }));
  res.json({ asOf: result.computedAt, signalData, prevSignals: result.prevSignals });
});

// Fixed path /picks MUST precede /:ticker so Express does not match "picks" as a ticker.
// GET /api/signals/picks — Plain-English Stock Picker (Top Leaders, Peer Catch-Up, Catalysts, Cautions)
router.get("/picks", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  const picks = getStockPicks(result);
  res.json({
    asOfDate: picks.asOfDate,
    bench20: picks.bench20,
    marketGate: picks.marketGate,
    sectorRankings: picks.sectorRankings,
    leaders: picks.leaders,
    catchUp: picks.catchUp,
    catalysts: picks.catalysts,
    cautions: picks.cautions,
  });
});

// GET /api/signals/:ticker/tearsheet — full quantitative dossier for one stock
router.get("/:ticker/tearsheet", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  const filingFeatures = loadFilingFeatures();
  const news = loadNews();
  const sheet = buildStockTearsheet(req.params.ticker, result, filingFeatures, news?.items || []);
  if (!sheet) return sendError(res, 404, "NOT_FOUND", `No signal for ${req.params.ticker.toUpperCase()}`);
  res.json(sheet);
});

// GET /api/signals/:ticker
router.get("/:ticker", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  const ticker = req.params.ticker.toUpperCase();
  const d = result.signalData.find(x => x.ticker === ticker);
  if (!d) return sendError(res, 404, "NOT_FOUND", `No signal for ${ticker}`);
  res.json({ ...d, prevSignal: result.prevSignals[ticker] ?? null });
});

export default router;
