// Accounts: log in with a 6-digit code sent by email, and keep one portfolio per
// person. There are no passwords. What is stored:
//   accounts/{hash of email}   the email, holdings and backtest settings
//   sessions/{hash of cookie}  who is logged in on one browser, for 90 days
//   logins/{hash of cookie}    a code that was sent and not used yet
//   codeLimits/{hash of email} when codes were last sent to this address
// Cookies and codes are stored only as hashes. A code works only in the browser
// that asked for it, so nobody else can use one, even if they are told it.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "crypto";
import { createFirestoreStore, createMemoryStore } from "./accountStore.js";
import { mailConfig, sendMail } from "./mailer.js";

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const CODE_TTL = 15 * MINUTE, MAX_ATTEMPTS = 5;
const EMAIL_PER_HOUR = 5, EMAIL_PER_DAY = 10, EMAIL_GAP = 30_000;
const IP_PER_HOUR = 15, SITE_PER_DAY = 400; // Gmail stops a personal account at 500 a day
const SESSION_TTL = 90 * DAY;
const CACHE_MS = MINUTE, MAX_CACHED = 500;
const MAX_ACCOUNT_BYTES = 900_000; // one Firestore document holds 1 MiB
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

const sha = s => createHash("sha256").update(s).digest("hex");
const newId = () => randomBytes(32).toString("hex");
const fail = (code, message) => Object.assign(new Error(message), { code });

let _store = null, _send = sendMail, _ready = null;
const _hits = new Map();     // rate-limit key -> times
const _sessions = new Map(); // session hash -> { uid, at }
const _accounts = new Map(); // uid -> { data, at }

// Login is offered only when both email and storage are set up. Locally,
// LOGIN_DEV=true keeps accounts in memory and prints codes in the terminal.
function _setUp() {
  if (_store) return true;
  if (process.env.K_SERVICE) {
    if (!mailConfig()) return false;
    _store = createFirestoreStore();
  } else if (process.env.LOGIN_DEV === "true") {
    _store = createMemoryStore();
    _send = async ({ to, text }) => console.log(`[login] to ${to}: ${text.split("\n")[0]}`);
  } else return false;
  return true;
}

function configureForTests({ store, send }) {
  _store = store; _send = send; _ready = null;
  _hits.clear(); _sessions.clear(); _accounts.clear();
}

async function isAvailable() {
  if (!_setUp()) return false;
  if (_ready && (_ready.ok || Date.now() - _ready.at < 5 * MINUTE)) return _ready.ok;
  try {
    await _store.get("accounts", "setup-check");
    _ready = { ok: true, at: Date.now() };
  } catch (err) {
    console.error("[login] Storage is not ready, so login stays hidden:", err.message);
    _ready = { ok: false, at: Date.now() };
  }
  return _ready.ok;
}

function _allow(key, max, windowMs) {
  const now = Date.now(), recent = (_hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) return false;
  recent.push(now);
  _hits.delete(key);
  _hits.set(key, recent);
  while (_hits.size > 2000) _hits.delete(_hits.keys().next().value);
  return true;
}

function _cached(map, key) {
  const hit = map.get(key);
  return hit && Date.now() - hit.at < CACHE_MS ? hit : null;
}
function _remember(map, key, value) {
  map.delete(key);
  map.set(key, { ...value, at: Date.now() });
  while (map.size > MAX_CACHED) map.delete(map.keys().next().value);
}

// Emails a code and returns the id that this browser must bring back with it.
async function sendCode(rawEmail, ip) {
  const email = String(rawEmail ?? "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) throw fail("BAD_EMAIL", "That doesn't look like an email address.");
  const wait = () => fail("TOO_MANY_CODES", "Too many codes were sent. Please wait a while and try again.");
  if (!_allow(`ip:${ip}`, IP_PER_HOUR, HOUR)) throw wait();

  const uid = sha(email), now = Date.now();
  const limit = await _store.get("codeLimits", uid);
  const sent = (limit?.data.sent || []).filter(t => now - t < DAY);
  if (sent.length && now - sent.at(-1) < EMAIL_GAP) throw fail("TOO_MANY_CODES", "A code was just sent. Please wait half a minute before asking for another.");
  if (sent.length >= EMAIL_PER_DAY || sent.filter(t => now - t < HOUR).length >= EMAIL_PER_HOUR) throw wait();
  if (!_allow("site", SITE_PER_DAY, DAY)) throw wait();
  if (!await _store.set("codeLimits", uid, { sent: [...sent, now] }, { version: limit?.version ?? null, expiresAt: now + DAY })) throw wait();

  const loginId = newId(), code = String(randomInt(1_000_000)).padStart(6, "0");
  await _store.set("logins", sha(loginId), { email, codeHash: sha(`${loginId}:${code}`), attempts: 0, until: now + CODE_TTL }, { version: null, expiresAt: now + CODE_TTL });
  try {
    await _send({
      to: email, subject: `${code} is your NEPSEQuant code`,
      text: `Your NEPSEQuant login code is ${code}.\n\nIt works for 15 minutes, in the browser where you asked for it.\nIf you didn't ask for this, you can ignore this email. Never share the code with anyone.\n`,
    });
  } catch (err) {
    console.error("[login] Could not send a code:", err.message);
    await _store.remove("logins", sha(loginId)).catch(() => {});
    throw fail("MAIL_FAILED", "The email could not be sent. Please try again in a few minutes.");
  }
  return loginId;
}

// Checks a code and starts a session. `guest` is what this browser had before
// logging in: it is kept if the account has nothing of its own yet.
async function logIn(loginId, rawCode, guest = null) {
  const expired = () => fail("CODE_EXPIRED", "That code no longer works. Please ask for a new one.");
  if (!loginId) throw expired();
  const key = sha(loginId), doc = await _store.get("logins", key);
  if (!doc || doc.data.until < Date.now() || doc.data.attempts >= MAX_ATTEMPTS) throw expired();
  // Count the try before looking at the code. Only one of several tries made at
  // the same moment can count itself, and the others are turned away.
  const attempts = doc.data.attempts + 1;
  if (!await _store.set("logins", key, { ...doc.data, attempts }, { version: doc.version, expiresAt: doc.data.until })) {
    throw fail("WRONG_CODE", "Please try that code again.");
  }
  const given = sha(`${loginId}:${String(rawCode ?? "").replace(/\D/g, "")}`);
  if (!timingSafeEqual(Buffer.from(given), Buffer.from(doc.data.codeHash))) {
    if (attempts >= MAX_ATTEMPTS) throw expired();
    throw fail("WRONG_CODE", "That code isn't right. Please check it and try again.");
  }
  await _store.remove("logins", key);

  const { email } = doc.data, uid = sha(email);
  await _change(uid, old => {
    if (!old) return { email, portfolio: guest?.portfolio ?? null, params: guest?.params ?? null, createdAt: Date.now() };
    return !old.portfolio && guest?.portfolio ? { ...old, portfolio: guest.portfolio } : old;
  });
  const token = newId();
  await _store.set("sessions", sha(token), { uid, until: Date.now() + SESSION_TTL }, { version: null, expiresAt: Date.now() + SESSION_TTL });
  return { token, account: await _account(uid) };
}

async function _account(uid) {
  const hit = _cached(_accounts, uid);
  if (hit) return { uid, ...hit.data };
  const doc = await _store.get("accounts", uid);
  if (!doc) return null;
  _remember(_accounts, uid, { data: doc.data });
  return { uid, ...doc.data };
}

async function _change(uid, edit) {
  for (let i = 0; i < 4; i++) {
    const doc = await _store.get("accounts", uid);
    const next = edit(doc?.data ?? null);
    if (!next || next === doc?.data) return next;
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_ACCOUNT_BYTES) throw fail("PORTFOLIO_TOO_LARGE", "That portfolio is too large to save.");
    if (await _store.set("accounts", uid, next, { version: doc?.version ?? null })) {
      _remember(_accounts, uid, { data: next });
      return next;
    }
  }
  throw fail("BUSY", "Your account is being changed somewhere else. Please try again.");
}

// The account that is logged in with this cookie, or null. `renewed` says that
// the 90 days were started again, so the cookie should be sent again too.
async function accountFor(token) {
  if (!/^[a-f0-9]{64}$/.test(token || "") || !_setUp()) return null;
  const key = sha(token);
  let uid = _cached(_sessions, key)?.uid, renewed = false;
  if (!uid) {
    const doc = await _store.get("sessions", key);
    if (!doc || doc.data.until < Date.now()) return null;
    uid = doc.data.uid;
    if (doc.data.until - Date.now() < SESSION_TTL - DAY) {
      const until = Date.now() + SESSION_TTL;
      // If this fails, the session was just ended or renewed elsewhere.
      renewed = await _store.set("sessions", key, { uid, until }, { version: doc.version, expiresAt: until });
    }
    _remember(_sessions, key, { uid });
  }
  const account = await _account(uid);
  return account && { ...account, renewed };
}

async function saveToAccount(account, patch) {
  const saved = await _change(account.uid, old => (old ? { ...old, ...patch } : null));
  if (!saved) throw fail("LOGGED_OUT", "Please log in again.");
  Object.assign(account, patch);
}

async function logOut(token) {
  if (!token || !_setUp()) return;
  _sessions.delete(sha(token));
  await _store.remove("sessions", sha(token));
}

export { SESSION_TTL, CODE_TTL, isAvailable, sendCode, logIn, logOut, accountFor, saveToAccount, configureForTests };
