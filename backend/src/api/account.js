// Logging in and out, and what is saved. See services/accountService.js.
import { Router } from "express";
import { asyncRoute, sendError } from "./_utils.js";
import { CODE_TTL, SESSION_TTL, isAvailable, sendCode, logIn, logOut, accountFor, saveToAccount } from "../services/accountService.js";
import { cookieOptions, forgetVisitor, getGuest, readCookie } from "../services/visitorSession.js";

const SESSION_COOKIE = "nq_session", LOGIN_COOKIE = "nq_login";
const STATUS = { BAD_EMAIL: 400, WRONG_CODE: 400, CODE_EXPIRED: 410, TOO_MANY_CODES: 429, MAIL_FAILED: 502, LOGGED_OUT: 401 };
const router = Router();

// Runs before every API route. Someone who is logged in gets req.account, and
// everything that reads a visitor's portfolio then uses the account instead.
const loadAccount = asyncRoute(async (req, res, next) => {
  const token = readCookie(req, SESSION_COOKIE);
  if (token) {
    try {
      req.account = await accountFor(token);
      if (req.account?.renewed) res.cookie(SESSION_COOKIE, token, cookieOptions(req, SESSION_TTL));
    } catch (err) {
      console.error("[login] Could not read an account:", err.message);
      req.accountUnavailable = true; // market pages still work, portfolio routes say so
    }
  }
  next();
});

const answer = async account => ({
  available: account ? true : await isAvailable(),
  user: account ? { email: account.email, holdings: account.portfolio?.length ?? 0 } : null,
});

router.get("/", asyncRoute(async (req, res) => {
  if (req.accountUnavailable) return sendError(res, 503, "ACCOUNT_UNAVAILABLE", "Accounts can't be reached right now.");
  res.json(await answer(req.account));
}));

// Only JSON is accepted, which another website cannot send with your cookies.
router.use((req, res, next) => {
  if (req.method === "POST" && !req.is("application/json")) return sendError(res, 415, "JSON_ONLY", "Send this request as JSON.");
  next();
});

const step = fn => asyncRoute(async (req, res) => {
  try { await fn(req, res); }
  catch (err) {
    if (!STATUS[err.code]) throw err;
    sendError(res, STATUS[err.code], err.code, err.message);
  }
});

router.post("/code", step(async (req, res) => {
  if (!await isAvailable()) return sendError(res, 503, "LOGIN_NOT_SET_UP", "Login isn't set up on this server yet.");
  res.cookie(LOGIN_COOKIE, await sendCode(req.body?.email, req.ip), cookieOptions(req, CODE_TTL));
  res.json({ ok: true });
}));

router.post("/login", step(async (req, res) => {
  if (!await isAvailable()) return sendError(res, 503, "LOGIN_NOT_SET_UP", "Login isn't set up on this server yet.");
  const { token, account } = await logIn(readCookie(req, LOGIN_COOKIE), req.body?.code, getGuest(req));
  // The holdings are in the account now: nothing stays behind in this browser.
  forgetVisitor(req, res);
  res.clearCookie(LOGIN_COOKIE, cookieOptions(req));
  res.cookie(SESSION_COOKIE, token, cookieOptions(req, SESSION_TTL));
  res.json(await answer(account));
}));

router.post("/logout", step(async (req, res) => {
  await logOut(readCookie(req, SESSION_COOKIE));
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
  res.json({ ok: true });
}));

router.post("/delete-holdings", step(async (req, res) => {
  if (!req.account) return sendError(res, 401, "LOGGED_OUT", "Please log in again.");
  await saveToAccount(req.account, { portfolio: null });
  res.json(await answer(req.account));
}));

export { loadAccount };
export default router;
