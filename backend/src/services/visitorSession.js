// Private per-visitor state: the uploaded portfolio and the parameters of a
// custom backtest. For someone who is logged in this is their account (see
// accountService.js). For everyone else it is an unguessable random id in an
// HttpOnly cookie, created only when there is something to keep, and held in
// memory: a server restart forgets it and the visitor sees the defaults.
import { randomBytes } from "crypto";
import { saveToAccount } from "./accountService.js";

const COOKIE = "nq_visitor";
const TTL_MS = 12 * 60 * 60 * 1000;
const MAX_VISITORS = 500;
const ID_RE = /^[a-f0-9]{32}$/;

const _visitors = new Map(); // id -> { portfolio, params, seenAt }, least recently used first

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function _readCookieId(req) {
  const id = readCookie(req, COOKIE);
  return ID_RE.test(id || "") ? id : null;
}

function cookieOptions(req, maxAge) {
  // A frontend on another domain (listed in FRONTEND_ORIGIN) needs SameSite=None
  const crossSite = req.secure && req.headers["sec-fetch-site"] === "cross-site";
  return { httpOnly: true, secure: req.secure, sameSite: crossSite ? "none" : "lax", path: "/api", ...(maxAge ? { maxAge } : {}) };
}

// Returns the visitor's state, or null when they have none.
function getVisitor(req) {
  return req.account || getGuest(req);
}

function getGuest(req) {
  const id = _readCookieId(req);
  const state = id ? _visitors.get(id) : null;
  if (!state) return null;
  _visitors.delete(id);
  if (Date.now() - state.seenAt > TTL_MS) return null;
  state.seenAt = Date.now();
  _visitors.set(id, state);
  return state;
}

async function updateVisitor(req, res, patch) {
  if (req.account) return saveToAccount(req.account, patch);
  let state = getGuest(req);
  if (!state) {
    const id = randomBytes(16).toString("hex");
    state = { portfolio: null, params: null, seenAt: Date.now() };
    _visitors.set(id, state);
    res.cookie(COOKIE, id, cookieOptions(req, TTL_MS));
    while (_visitors.size > MAX_VISITORS) _visitors.delete(_visitors.keys().next().value);
  }
  Object.assign(state, patch);
}

function forgetVisitor(req, res) {
  const id = _readCookieId(req);
  if (!id) return;
  _visitors.delete(id);
  res.clearCookie(COOKIE, cookieOptions(req));
}

export { getVisitor, getGuest, updateVisitor, forgetVisitor, readCookie, cookieOptions };
