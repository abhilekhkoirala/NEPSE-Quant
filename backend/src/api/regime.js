// Market regime data — the Regime tab. The rolling regime series, the
// homology (β1 persistence) curve, and the precomputed regime-terrain
// geometry (classical-MDS point cloud + density field) that used to be
// recalculated in the browser on every render (see RegimeTerrain in the
// original src/App.jsx) — now computed once per pipeline run in
// pipelineService.js.
import { Router } from "express";
import { sendError } from "./_utils.js";
import { getCurrent } from "../services/pipelineService.js";
import { getVisitor } from "../services/visitorSession.js";
import { buildMarketHistory, buildSectorPaths } from "../quant/marketHistory.js";

const router = Router();

function requireCurrent(req, res) {
  const result = getCurrent(getVisitor(req)?.params);
  if (!result) { sendError(res, 409, "NO_PIPELINE_RESULT", "Pipeline has not run yet — call POST /api/backtests first."); return null; }
  return result;
}

// GET /api/regime — current regime, correlation matrix (for the
// Heatmap chart), homology curve, and terrain geometry.
router.get("/", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  res.json({
    asOf: result.computedAt,
    lastRegime: result.lastRegime,
    tickers: result.tickers,
    corr: Array.from(result.corr),
    homoData: result.homoData,
    terrain: result.terrain,
  });
});

// GET /api/regime/history — the rolling regime series over time (chart
// data for the Regime tab's history view).
router.get("/history", (req, res) => {
  const result = requireCurrent(req, res); if (!result) return;
  // A reading at `day` uses returns before that index, so its last known
  // close is dates[day].
  const regimeSeries = result.regimeSeries.map(p => ({ ...p, date: result.dates?.[p.day] ?? null }));
  const market = buildMarketHistory({
    benchmarkSeries: result.benchmarkSeries, dates: result.dates, regimeSeries: result.regimeSeries,
    lastLevel: result.benchmarkLastLevel, label: result.benchmarkLabel,
  });
  res.json({
    regimeSeries,
    market: market && { ...market, sectors: buildSectorPaths(result) },
    asOfDate: result.dates?.[result.dates.length - 1] ?? null,
  });
});

export default router;
