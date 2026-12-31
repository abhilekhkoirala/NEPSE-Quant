// Accounts: sign in with Google, and keep one portfolio per person. There are no
// passwords. Everything about a person is in one document, accounts/{uid}:
//   email, portfolio, params (backtest settings), createdAt,
//   sessions  { hash of a cookie: when it ends }, one for each logged-in browser
// The cookie itself is never stored. Old sessions are dropped at the next login,
// so nothing has to be cleaned up.
import { createHash, randomBytes } from "crypto";
import { createFirestoreStore, createMemoryStore } from "./accountStore.js";
import { createVerifier, signInConfig } from "./googleSignIn.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const SESSION_TTL = 90 * DAY, MAX_SESSIONS = 20;
const LOGINS_PER_HOUR = 30; // from one address
const CACHE_MS = MINUTE, MAX_CACHED = 500;
const MAX_ACCOUNT_BYTES = 900_000; // one Firestore document holds 1 MiB
const TOKEN_RE = /^([A-Za-z0-9]{1,128})\.([a-f0-9]{64})$/;

const sha = s => createHash("sha256").update(s).digest("hex");
const fail = (code, message) => Object.assign(new Error(message), { code });

let _store = null, _verify = null, _web = null, _looked = false, _ready = null;
const _hits = new Map();     // address -> times
const _accounts = new Map(); // uid -> { data, at }

// Login is offered only when Google sign-in is set up and storage answers.
// Locally, LOGIN_DEV=true keeps accounts in memory instead of Firestore.
function _setUp() {
  if (_looked) return !!_store;
  _looked = true;
  const config = signInConfig();
  if (!config) return false;
  if (process.env.K_SERVICE) _store = createFirestoreStore({ database: config.database, project: config.web.projectId });
  else if (process.env.LOGIN_DEV === "true") _store = createMemoryStore();
  else return false;
  _web = config.web;
  _verify = createVerifier(config.web.projectId);
  return true;
}

function configureForTests({ store, verify, web = { projectId: "demo" } }) {
  _looked = true; _store = store; _verify = verify; _web = web; _ready = null;
  _hits.clear(); _accounts.clear();
}

// The public settings the browser needs to open Google's window, or null.
async function signInSettings() {
  if (!_setUp()) return null;
  if (!_ready || (!_ready.ok && Date.now() - _ready.at >= 5 * MINUTE)) {
    try {
      await _store.get("accounts", "setup-check");
      _ready = { ok: true, at: Date.now() };
    } catch (err) {
      console.error("[login] Storage is not ready, so login stays hidden:", err.message);
      _ready = { ok: false, at: Date.now() };
    }
  }
  return _ready.ok ? _web : null;
}

function _allow(key) {
  const now = Date.now(), recent = (_hits.get(key) || []).filter(t => now - t < HOUR);
  if (recent.length >= LOGINS_PER_HOUR) return false;
  recent.push(now);
  _hits.delete(key);
  _hits.set(key, recent);
  while (_hits.size > 2000) _hits.delete(_hits.keys().next().value);
  return true;
}

function _remember(uid, data) {
  _accounts.delete(uid);
  _accounts.set(uid, { data, at: Date.now() });
  while (_accounts.size > MAX_CACHED) _accounts.delete(_accounts.keys().next().value);
}

const _live = (sessions = {}) => Object.entries(sessions).filter(([, until]) => until > Date.now()).sort((a, b) => b[1] - a[1]);

// Starts a session for whoever Google says signed in. `guest` is what this
// browser had before: it is kept if the account has nothing of its own yet.
async function logIn(idToken, ip, guest = null) {
  if (!_allow(ip)) throw fail("TOO_MANY_LOGINS", "Too many tries. Please wait a while and try again.");
  const who = await _verify(idToken);
  if (!who) throw fail("BAD_SIGN_IN", "Google couldn't confirm that sign-in. Please try again.");
  const secret = randomBytes(32).toString("hex");
  const data = await _change(who.uid, old => {
    const base = old || { portfolio: null, params: guest?.params ?? null, createdAt: Date.now() };
    return {
      ...base, email: who.email, portfolio: base.portfolio || guest?.portfolio || null,
      sessions: Object.fromEntries([[sha(secret), Date.now() + SESSION_TTL], ..._live(base.sessions)].slice(0, MAX_SESSIONS)),
    };
  });
  return { token: `${who.uid}.${secret}`, account: { uid: who.uid, ...data } };
}

async function _read(uid) {
  const hit = _accounts.get(uid);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const doc = await _store.get("accounts", uid);
  if (!doc) return null;
  _remember(uid, doc.data);
  return doc.data;
}

async function _change(uid, edit) {
  for (let i = 0; i < 4; i++) {
    const doc = await _store.get("accounts", uid);
    const next = edit(doc?.data ?? null);
    if (!next || next === doc?.data) return next;
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_ACCOUNT_BYTES) throw fail("PORTFOLIO_TOO_LARGE", "That portfolio is too large to save.");
    if (await _store.set("accounts", uid, next, { version: doc?.version ?? null })) {
      _remember(uid, next);
      return next;
    }
  }
  throw fail("BUSY", "Your account is being changed somewhere else. Please try again.");
}

// The account that is logged in with this cookie, or null. `renewed` says that
// the 90 days were started again, so the cookie should be sent again too.
async function accountFor(token) {
  const [, uid, secret] = TOKEN_RE.exec(token || "") || [];
  if (!uid || !_setUp()) return null;
  const key = sha(secret);
  let data = await _read(uid), renewed = false;
  const until = data?.sessions?.[key];
  if (!until || until < Date.now()) return null;
  if (until - Date.now() < SESSION_TTL - DAY) {
    data = await _change(uid, old => (old?.sessions?.[key]
      ? { ...old, sessions: { ...old.sessions, [key]: Date.now() + SESSION_TTL } } : old));
    if (!data?.sessions?.[key]) return null; // logged out at this very moment
    renewed = true;
  }
  return { uid, ...data, renewed };
}

async function saveToAccount(account, patch) {
  const saved = await _change(account.uid, old => (old ? { ...old, ...patch } : null));
  if (!saved) throw fail("LOGGED_OUT", "Please log in again.");
  Object.assign(account, patch);
}

async function logOut(token) {
  const [, uid, secret] = TOKEN_RE.exec(token || "") || [];
  if (!uid || !_setUp()) return;
  await _change(uid, old => {
    if (!old?.sessions?.[sha(secret)]) return old;
    const { [sha(secret)]: _gone, ...sessions } = old.sessions;
    return { ...old, sessions };
  });
}

export { SESSION_TTL, signInSettings, logIn, logOut, accountFor, saveToAccount, configureForTests };
