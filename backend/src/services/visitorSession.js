// Private per-visitor state: the uploaded portfolio and the parameters of a
// custom backtest. The site has no accounts, so a visitor is an unguessable
// random id in an HttpOnly cookie, created only when there is something to keep.
// Held in memory: a server restart forgets it and the visitor sees the defaults.
import { randomBytes } from "crypto";

const COOKIE = "nq_visitor";
const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_VISITORS = 500;
const ID_RE = /^[a-f0-9]{32}$/;

const _visitors = new Map(); // id -> { portfolio, params, seenAt }, least recently used first

function _readCookieId(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === COOKIE) {
      const id = part.slice(eq + 1).trim();
      return ID_RE.test(id) ? id : null;
    }
  }
  return null;
}

// Returns the visitor's state, or null when they have none.
function getVisitor(req) {
  const id = _readCookieId(req);
  const state = id ? _visitors.get(id) : null;
  if (!state) return null;
  _visitors.delete(id);
  if (Date.now() - state.seenAt > TTL_MS) return null;
  state.seenAt = Date.now();
  _visitors.set(id, state);
  return state;
}

function updateVisitor(req, res, patch) {
  let state = getVisitor(req);
  if (!state) {
    const id = randomBytes(16).toString("hex");
    state = { portfolio: null, params: null, seenAt: Date.now() };
    _visitors.set(id, state);
    // A frontend on another domain (listed in FRONTEND_ORIGIN) needs SameSite=None
    const crossSite = req.secure && req.headers["sec-fetch-site"] === "cross-site";
    res.cookie(COOKIE, id, {
      httpOnly: true, secure: req.secure, sameSite: crossSite ? "none" : "lax", maxAge: TTL_MS, path: "/api",
    });
    while (_visitors.size > MAX_VISITORS) _visitors.delete(_visitors.keys().next().value);
  }
  Object.assign(state, patch);
  return state;
}

export { getVisitor, updateVisitor };
