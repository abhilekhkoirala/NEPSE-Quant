// Runs the full quant pipeline (signals + regime + walk-forward backtest +
// portfolio weights) with a given set of parameters, and serves the last
// run's backtest curve/metrics without recomputing. This is the
// POST-to-get-a-run_id / GET-the-result pattern the brief suggests
// (section 18) for a long-running computation — except here run_id isn't
// needed for polling, because the run itself is awaited synchronously
// (same as the original "RUN" button, which just showed a spinner while
// computeWithData() finished in the browser). It's kept as an id anyway so
// the frontend can tell whether the params it's looking at are stale.
import { Router } from "express";
import { asyncRoute, sendError } from "./_utils.js";
import { getOrRunCustom, getCurrent } from "../services/pipelineService.js";
import { loadRaw } from "../services/dataService.js";
import { getVisitor, updateVisitor } from "../services/visitorSession.js";
import { DEFAULT_PARAMS, CGT_SHORT_TERM_RATE } from "../config/constants.js";
import { bootstrapEquityBand, equityAtOrBefore } from "../quant/backtest.js";

const router = Router();

// Per-period tax/cost breakdown (Estimated CGT overlay on top of the
// txn-cost-aware curve). Moved from the TaxCostBreakdown component — same
// formula, applied once here instead of recomputed on every render.
//
// p.startDay/p.endDay are raw-index positions into the returns/curve
// arrays, NOT dates (see backend/src/quant/backtest.js) — they used to be
// rendered directly in the UI, which is meaningless once nD gets into the
// thousands (a 4-digit day-index looks like a plausible year by
// coincidence). `dates[i]` is the calendar date of price row i, and
// returns[t] = log(price[t+1]/price[t]), so the date a given index t
// actually corresponds to is dates[t+1]. `dates` is optional (the
// synthetic generateData() fallback always provides one, but guard anyway)
// — rows fall back to the raw indices if it's missing.
function withTaxBreakdown(periods, curve, dates) {
  const dateFor = i => dates?.[i + 1];
  const rows = periods.map(p => {
    const eStart = equityAtOrBefore(curve, p.startDay);
    const eEnd = equityAtOrBefore(curve, p.endDay);
    // Curve equity is now net of BOTH txCost AND realized sell CGT (C9)
    const netOfTax = (eEnd.equity / eStart.equity - 1) * 100;
    const cgt = Number.isFinite(p.cgtFrac) ? +(p.cgtFrac * 100).toFixed(4) : 0;
    const net = netOfTax + cgt;
    const startDate = dateFor(p.startDay);
    const endDate = dateFor(p.endDay);
    return { ...p, net, cgt, netOfTax, startDate, endDate };
  });
  const compound = key => rows.reduce((acc, r) => acc * (1 + r[key] / 100), 1);
  const totals = {
    gross: (compound("grossRet") - 1) * 100,
    net: (compound("net") - 1) * 100,
    netOfTax: (compound("netOfTax") - 1) * 100,
    totalTxCost: rows.reduce((a, r) => a + r.txCostFrac * 100, 0),
    totalCGT: rows.reduce((a, r) => a + r.cgt, 0),
  };
  return { rows, totals };
}

const PARAM_BOUNDS = {
  diffAlpha:   [0.01, 0.50],
  diffSteps:   [1, 40],
  win:         [40, 500],
  emb:         [5, 80],
  txCost:      [0, 0.05],
  momBlend:    [0, 0.80],
  crisisScale: [0, 1.0],
  stressScale: [0, 1.2],
  ddFloor:     [0.03, 0.60],
  stopLoss:    [0.02, 0.50],
  maxPos:      [0.05, 0.50],
  targetVol:   [0.05, 0.60],
  topN:        [5, 60],
  trendMA:     [0, 250],
  bearFloor:   [0, 1.0],
  cashYield:   [0, 0.12],
};

const INT_PARAMS = new Set(["diffSteps", "win", "emb", "topN", "trendMA"]);

function sanitizeParams(input) {
  const out = { ...DEFAULT_PARAMS };
  if (!input || typeof input !== "object") return { params: out, error: null };
  for (const [k, [min, max]] of Object.entries(PARAM_BOUNDS)) {
    const given = input[k];
    // A blank field means "use the default". Number(null), Number("") and
    // Number(false) are all 0, which used to turn e.g. trading fees off.
    if (given === undefined || given === null || (typeof given === "string" && !given.trim())) continue;
    const val = typeof given === "number" || typeof given === "string" ? Number(given) : NaN;
    if (!Number.isFinite(val)) {
      return { params: null, error: `Parameter '${k}' must be a finite number.` };
    }
    out[k] = INT_PARAMS.has(k)
      ? Math.round(Math.max(min, Math.min(max, val)))
      : Math.max(min, Math.min(max, val));
  }
  return { params: out, error: null };
}

function shapeBacktestResponse(result) {
  const { rows, totals } = withTaxBreakdown(result.periods, result.curve, result.dates);
  return {
    id: result.id,
    computedAt: result.computedAt,
    params: result.params,
    metrics: result.m,
    factorWeights: result.factorWeights ?? null,
    combinedScale: result.combinedScale ?? null,
    scaleParts: result.scaleParts ?? null,
    nrbMacro: result.nrbMacro ?? null,
    trendGateState: result.trendGateState ?? null,
    benchmarkLabel: result.benchmarkLabel ?? "Equal-Weight",
    survivorshipBiasWarning: result.survivorshipBiasWarning ?? null,
    yearlyBreakdown: result.yearlyBreakdown ?? [],
    splitHalfMetrics: result.splitHalfMetrics ?? [],
    curve: result.curve.map(c => ({ ...c, date: result.dates?.[c.day + 1] ?? null })),
    periods: rows,
    periodTotals: totals,
    cgtShortTermRate: CGT_SHORT_TERM_RATE,
    lastRegime: result.lastRegime,
  };
}

// POST /api/backtests — result for validated params (or DEFAULT_PARAMS). Custom
// parameters are remembered for this visitor only, so their other tabs match.
router.post("/", asyncRoute(async (req, res) => {
  const raw = loadRaw();
  if (!raw) return sendError(res, 404, "NO_DATA", "No price data loaded yet — call POST /api/stocks/refresh first.");
  const { params, error } = sanitizeParams(req.body?.params);
  if (error) return sendError(res, 400, "INVALID_PARAMS", error);
  const result = await getOrRunCustom(params);
  const isCustom = result !== getCurrent();
  if (isCustom || getVisitor(req)?.params) await updateVisitor(req, res, { params: isCustom ? params : null });
  res.json(shapeBacktestResponse(result));
}));

// GET /api/backtests/current — last computed run, no recompute.
router.get("/current", (req, res) => {
  const result = getCurrent(getVisitor(req)?.params);
  if (!result) return sendError(res, 409, "NO_PIPELINE_RESULT", "Pipeline has not run yet — call POST /api/backtests first.");
  res.json(shapeBacktestResponse(result));
});

// GET /api/backtests/current/risk-band — bootstrapped equity percentile
// band for the current run's curve (used by the equity chart's shaded
// confidence band). Split out from the main payload since it's a
// resample, not part of the deterministic backtest result.
router.get("/current/risk-band", (req, res) => {
  const result = getCurrent(getVisitor(req)?.params);
  if (!result) return sendError(res, 409, "NO_PIPELINE_RESULT", "Pipeline has not run yet — call POST /api/backtests first.");
  res.json({ band: bootstrapEquityBand(result.curve) });
});

export { sanitizeParams };
export default router;
