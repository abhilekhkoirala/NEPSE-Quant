// The visitor's own uploaded (or default) holdings, and the three portfolio
// calculations that used to run inside React components: Optimal
// Holdings, Cash Allocator, and Bridge Trades (Live Mirror). See
// services/portfolioService.js for the orchestration and
// quant/portfolioTools.js for the actual formulas.
//
// The brief's example API (section 8) lists GET /api/portfolio/risk as an
// illustrative endpoint; the original app never had a distinct "risk"
// view beyond the sector-concentration breakdown already returned inside
// optimal-holdings, so that endpoint isn't added here (section 8: "do not
// create endpoints for features that do not exist yet").
import { Router } from "express";
import { asyncRoute, sendError } from "./_utils.js";
import {
  getHoldings, getOptimalHoldings,
  getCashAllocation, getBridgeTrades,
} from "../services/portfolioService.js";
import { parsePortfolioCSV } from "../services/dataService.js";
import { getVisitor, updateVisitor } from "../services/visitorSession.js";

const MAX_CSV_CHARS = 500_000;

const router = Router();

// Logged in, but the account can't be read right now: say so, instead of
// showing an empty portfolio or saving an upload somewhere else.
router.use((req, res, next) => {
  if (req.accountUnavailable) return sendError(res, 503, "ACCOUNT_UNAVAILABLE", "Your saved portfolio can't be reached right now. Please try again in a minute.");
  next();
});

function handlePipelineError(err, res) {
  if (err.code === "NO_PIPELINE_RESULT") { sendError(res, 409, err.code, err.message); return true; }
  return false;
}

// GET /api/portfolio/holdings — current portfolio, priced.
router.get("/holdings", (req, res) => {
  try { res.json(getHoldings(getVisitor(req))); }
  catch (err) { if (!handlePipelineError(err, res)) throw err; }
});

// POST /api/portfolio/upload — body: { csv: "<raw portfolio CSV text>" }.
// Replaces the client-side PortfolioUpload parser (which used a weaker,
// non-quote-aware split(",")) with the same quote-aware parser the
// default portfolio.csv load path always used — see
// dataService.parsePortfolioCSV.
router.post("/upload", asyncRoute(async (req, res) => {
  const csv = req.body?.csv;
  if (typeof csv !== "string" || !csv.trim()) {
    return sendError(res, 400, "BAD_REQUEST", "Body must include a non-empty `csv` string.");
  }
  if (csv.length > MAX_CSV_CHARS) {
    return sendError(res, 413, "CSV_TOO_LARGE", "That CSV is too large to be a portfolio export.");
  }
  const holdings = parsePortfolioCSV(csv);
  if (holdings.length === 0) {
    return sendError(res, 422, "UNPARSEABLE_CSV", "Could not find Scrip / Current Balance columns in that CSV.");
  }
  await updateVisitor(req, res, { portfolio: holdings });
  res.json({ ok: true, count: holdings.length });
}));

// GET /api/portfolio/optimal-holdings
router.get("/optimal-holdings", asyncRoute(async (req, res) => {
  try { res.json(await getOptimalHoldings(getVisitor(req))); }
  catch (err) { if (!handlePipelineError(err, res)) throw err; }
}));

const VALID_RISK_MODES = new Set(["conservative", "balanced", "aggressive"]);

// POST /api/portfolio/cash-allocation — body: { cash, topN?, riskMode? }
router.post("/cash-allocation", (req, res) => {
  const { cash, topN, riskMode } = req.body || {};
  if (typeof cash !== "number" || !Number.isFinite(cash) || !(cash > 0)) {
    return sendError(res, 400, "BAD_REQUEST", "Body must include a positive numeric `cash` amount.");
  }
  if (topN !== undefined && (typeof topN !== "number" || !Number.isFinite(topN) || topN < 1 || topN > 50)) {
    return sendError(res, 400, "BAD_REQUEST", "`topN` must be a number between 1 and 50.");
  }
  if (riskMode !== undefined && !VALID_RISK_MODES.has(riskMode)) {
    return sendError(res, 400, "BAD_REQUEST", "`riskMode` must be one of: conservative, balanced, aggressive.");
  }
  try { res.json(getCashAllocation(getVisitor(req), { cash, topN, riskMode })); }
  catch (err) { if (!handlePipelineError(err, res)) throw err; }
});

// GET /api/portfolio/bridge-trades
router.get("/bridge-trades", asyncRoute(async (req, res) => {
  try { res.json(await getBridgeTrades(getVisitor(req))); }
  catch (err) { if (!handlePipelineError(err, res)) throw err; }
}));

export default router;
