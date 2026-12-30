// AI Analyst — proxies to Gemini with server-assembled context (current
// quant metrics + regime + news), so the frontend only ever sends chat
// history, never builds the system prompt itself and never sees the API
// key. See services/geminiService.js.
import { Router } from "express";
import { asyncRoute, sendError } from "./_utils.js";
import { ask } from "../services/geminiService.js";
import { getVisitor } from "../services/visitorSession.js";

const router = Router();

const MAX_HISTORY_ITEMS = 30;
const MAX_MSG_CHARS = 4000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQ = 20;
const RATE_MAX_KEYS = 1000;
const _rateHits = new Map();

function checkRateLimit(key) {
  const now = Date.now();
  const hits = (_rateHits.get(key) || []).filter(ts => now - ts < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX_REQ) {
    _rateHits.set(key, hits);
    return false;
  }
  if (_rateHits.size > RATE_MAX_KEYS) {
    for (const [k, ts] of _rateHits) {
      if (now - ts[ts.length - 1] >= RATE_WINDOW_MS) _rateHits.delete(k);
    }
  }
  hits.push(now);
  _rateHits.set(key, hits);
  return true;
}

// POST /api/ai/analyze — body: { history: [{role:"user"|"assistant", content}, ...] }
router.post("/analyze", asyncRoute(async (req, res) => {
  const clientKey = req.ip || "local";
  if (!checkRateLimit(clientKey)) {
    return sendError(res, 429, "RATE_LIMITED", "Too many AI requests — please wait a minute and try again.");
  }
  const history = req.body?.history;
  if (!Array.isArray(history) || history.length === 0) {
    return sendError(res, 400, "BAD_REQUEST", "Body must include a non-empty `history` array.");
  }
  if (history.length > MAX_HISTORY_ITEMS) {
    return sendError(res, 400, "BAD_REQUEST", `Chat history exceeds limit of ${MAX_HISTORY_ITEMS} messages.`);
  }
  const cleanHistory = [];
  for (const m of history) {
    if (!m || typeof m !== "object" || !["user", "assistant"].includes(m.role)) {
      return sendError(res, 400, "BAD_REQUEST", "Each history entry must have role 'user' or 'assistant'.");
    }
    if (typeof m.content !== "string" || !m.content.trim()) {
      return sendError(res, 400, "BAD_REQUEST", "Each history entry must include non-empty string `content`.");
    }
    cleanHistory.push({ role: m.role, content: m.content.trim().slice(0, MAX_MSG_CHARS) });
  }
  const reply = await ask(cleanHistory, getVisitor(req)?.params);
  res.json({ role: "assistant", content: reply });
}));

export default router;
