import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createApp } from "../src/app.js";
import { configureForTests } from "../src/services/accountService.js";
import { createFirestoreStore, createMemoryStore } from "../src/services/accountStore.js";
import { createVerifier, signInConfig } from "../src/services/googleSignIn.js";
import { refreshDefault } from "../src/services/pipelineService.js";

// Moves the clock on.
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const DAY = 86400_000;

// Stands in for Google: the "token" is the email itself.
const uidOf = email => createHash("sha256").update(email).digest("hex").slice(0, 28);
const verify = async t => (/^.+@.+$/.test(t || "") ? { uid: uidOf(t.trim().toLowerCase()), email: t.trim().toLowerCase() } : null);

async function withSite(fn, store = createMemoryStore()) {
  configureForTests({ store, verify });
  const server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = () => {
    const jar = new Map();
    const call = async (path, body, headers = {}) => {
      const res = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", Cookie: [...jar].map(c => c.join("=")).join("; "), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.getSetCookie();
      for (const c of set) {
        const [pair] = c.split(";"), eq = pair.indexOf("=");
        if (/Expires=Thu, 01 Jan 1970/.test(c)) jar.delete(pair.slice(0, eq)); else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
      return { status: res.status, json: await res.json(), set };
    };
    return { call, jar, logIn: email => call("/api/account/login", { idToken: email }) };
  };
  try { await fn(browser); } finally { await new Promise(r => server.close(r)); }
}
const csv = rows => ({ csv: `Scrip,Current Balance\n${rows}\n` });
const { CERT, KEY } = (() => {
  const pem = execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-subj", "/CN=test", "-days", "1"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { CERT: pem.slice(pem.indexOf("-----BEGIN CERTIFICATE")), KEY: pem.slice(0, pem.indexOf("-----BEGIN CERTIFICATE")) };
})();

test("Login is hidden until it is set up", async () => {
  configureForTests({ store: null });
  const server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api/account`;
  try {
    assert.deepEqual(await (await fetch(base)).json(), { google: null, user: null });
    const res = await fetch(`${base}/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"idToken":"a@example.com"}' });
    assert.equal(res.status, 503);
  } finally { await new Promise(r => server.close(r)); }
});

test("One account never sees another's portfolio, and it follows its owner across devices", async () => {
  await refreshDefault();
  await withSite(async browser => {
    const laptop = browser(), phone = browser(), other = browser(), guest = browser();
    await laptop.call("/api/portfolio/upload", csv("NABIL,1234\nNTC,5"));
    const login = await laptop.logIn("Anna@Example.com ");
    assert.deepEqual(login.json, { google: { projectId: "demo" }, user: { email: "anna@example.com", holdings: 2 } }, "what was uploaded before login is kept");
    const cookie = login.set.find(c => c.startsWith("nq_session="));
    assert.match(cookie, /HttpOnly/i); assert.match(cookie, /SameSite=Lax/i); assert.match(cookie, /Path=\/api/i);
    assert.ok(!laptop.jar.has("nq_visitor"), "nothing stays behind for the next person");

    await phone.logIn("anna@example.com");
    assert.equal((await phone.call("/api/portfolio/holdings")).json.count, 2);

    await other.logIn("bina@example.com");
    for (const who of [other, guest]) {
      for (const path of ["holdings", "bridge-trades", "optimal-holdings"]) {
        const res = await who.call(`/api/portfolio/${path}`);
        assert.equal(res.status, 200);
        assert.ok(!JSON.stringify(res.json).includes("1234"), path);
      }
    }
    await other.call("/api/portfolio/upload", csv("EBL,77"));
    assert.equal((await phone.call("/api/portfolio/holdings")).json.count, 2);

    // Logging in with something uploaded never replaces what the account has
    const work = browser();
    await work.call("/api/portfolio/upload", csv("EBL,9"));
    assert.equal((await work.logIn("anna@example.com")).json.user.holdings, 2);

    // Logging out ends that browser only, and the old cookie stops working
    const old = laptop.jar.get("nq_session");
    await laptop.call("/api/account/logout", {});
    assert.equal((await laptop.call("/api/portfolio/holdings")).json.count, 0);
    laptop.jar.set("nq_session", old);
    assert.equal((await laptop.call("/api/account")).json.user, null);
    assert.equal((await phone.call("/api/portfolio/holdings")).json.count, 2);

    assert.equal((await phone.call("/api/account/delete-holdings", {})).json.user.holdings, 0);
    assert.equal((await work.call("/api/portfolio/holdings")).json.count, 0);
    assert.equal((await other.call("/api/portfolio/holdings")).json.count, 1);
    assert.equal((await guest.call("/api/account/delete-holdings", {})).status, 401);
  });
});

test("A session lasts 90 days from the last visit, and only the 20 newest are kept", async () => {
  const store = createMemoryStore();
  await withSite(async browser => {
    const d = browser();
    await d.logIn("d@example.com");
    ahead += 60 * DAY;
    assert.ok((await d.call("/api/account")).set.some(x => x.startsWith("nq_session=")), "a visit starts the 90 days again");
    ahead += 80 * DAY;
    assert.equal((await d.call("/api/account")).json.user.email, "d@example.com");
    ahead += 100 * DAY;
    assert.equal((await d.call("/api/account")).json.user, null);
    for (let i = 0; i < 25; i++) await browser().logIn("d@example.com");
    const { data } = await store.get("accounts", uidOf("d@example.com"));
    assert.equal(Object.keys(data.sessions).length, 20);
    const [uid] = d.jar.get("nq_session").split(".");
    assert.ok(!JSON.stringify(data).includes(d.jar.get("nq_session").split(".")[1]), "the cookie is not stored");
    d.jar.set("nq_session", `${uid}.${"0".repeat(64)}`);
    assert.equal((await d.call("/api/account")).json.user, null, "knowing someone's id is not enough");
  }, store);
});

test("Refused sign-ins, repeated tries and requests from other sites", async () => {
  await withSite(async browser => {
    const a = browser();
    for (const body of [{}, { idToken: "nope" }, { email: "a@example.com" }]) assert.equal((await a.call("/api/account/login", body)).status, 401);
    assert.equal((await a.call("/api/account/logout", {}, { "Content-Type": "text/plain" })).status, 415);
    for (let i = 0; i < 27; i++) await a.call("/api/account/login", {});
    assert.equal((await a.call("/api/account/login", {})).status, 429);
  });
});

test("Only a fresh Google token for this project with a verified email is accepted", async () => {
  // A throwaway certificate and key, made for this test
  const verify = createVerifier("demo", async () => new Response(JSON.stringify({ k1: CERT }), { headers: { "cache-control": "public, max-age=600" } }));
  const now = Math.floor(Date.now() / 1000);
  const good = { aud: "demo", iss: "https://securetoken.google.com/demo", exp: now + 3600, iat: now, auth_time: now, sub: "abc123", email: "Anna@Example.com", email_verified: true, firebase: { sign_in_provider: "google.com" } };
  const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
  const make = (claims = {}, head = {}, key = KEY) => {
    const body = `${b64({ alg: "RS256", kid: "k1", ...head })}.${b64({ ...good, ...claims })}`;
    return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
  };
  assert.deepEqual(await verify(make()), { uid: "abc123", email: "anna@example.com" });
  const bad = {
    "another project": { aud: "other" }, "another issuer": { iss: "https://accounts.google.com" }, "expired": { exp: now - 1 },
    "from the future": { iat: now + 600 }, "an old sign-in": { auth_time: now - 3600 }, "no id": { sub: "" }, "an id with a path": { sub: "a/b" },
    "an unverified email": { email_verified: false }, "a text instead of true": { email_verified: "true" }, "no email": { email: undefined },
    "another way to sign in": { firebase: { sign_in_provider: "password" } },
  };
  for (const [name, claims] of Object.entries(bad)) assert.equal(await verify(make(claims)), null, name);
  assert.equal(await verify(make({}, { kid: "k2" })), null, "an unknown key");
  assert.equal(await verify(make({}, { alg: "none" })), null, "another algorithm");
  assert.equal(await verify(make({}, {}, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey)), null, "signed by someone else");
  const [h, , sig] = make().split(".");
  assert.equal(await verify(`${h}.${b64({ ...good, email: "bina@example.com" })}.${sig}`), null, "changed after signing");
  for (const junk of [null, {}, "", "a.b", "a.b.c", "x".repeat(9000)]) assert.equal(await verify(junk), null);
});

test("Firebase settings are read, and broken ones keep login hidden", () => {
  const c = signInConfig({ FIREBASE_APPLET_CONFIG: '{"apiKey":"k","projectId":"demo","appId":"1","firestoreDatabaseId":"db","other":"x"}' });
  assert.deepEqual(c, { web: { apiKey: "k", projectId: "demo", appId: "1", authDomain: "demo.firebaseapp.com" }, database: "db" });
  for (const raw of ["{", '{"projectId":"demo"}']) assert.equal(signInConfig({ FIREBASE_APPLET_CONFIG: raw }), null);
  assert.equal(signInConfig({}, "/nowhere"), null);
});

test("When storage is down, market pages work and the portfolio says so", async () => {
  await refreshDefault();
  const store = createMemoryStore();
  await withSite(async browser => {
    const a = browser();
    await a.logIn("a@example.com");
    store.get = async () => { throw new Error("down"); };
    ahead += 2 * 60_000;
    assert.equal((await a.call("/api/signals")).status, 200);
    assert.equal((await a.call("/api/portfolio/holdings")).status, 503);
    assert.equal((await a.call("/api/portfolio/upload", csv("EBL,1"))).status, 503);
  }, store);
});

test("The Firestore store reads, writes and notices conflicts", async () => {
  const docs = new Map(); let n = 0; const seen = [];
  const reply = (status, body) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  const fetchImpl = async (url, o = {}) => {
    seen.push(url);
    if (url.includes("project-id")) return reply(200, "demo");
    if (url.includes("/token")) return reply(200, { access_token: "t", expires_in: 3600 });
    assert.equal(o.headers.Authorization, "Bearer t");
    const u = new URL(url), d = docs.get(u.pathname), q = u.searchParams;
    if (o.method === "GET") return d ? reply(200, d) : reply(404, { error: { status: "NOT_FOUND", message: `Document "${u.pathname.replace(/^\/v1\//, "")}" not found.` } });
    if (o.method === "DELETE") { docs.delete(u.pathname); return reply(200, {}); }
    if (q.get("currentDocument.exists") === "false" && d) return reply(409, { error: { status: "ALREADY_EXISTS", message: "Document already exists" } });
    if (q.has("currentDocument.updateTime") && q.get("currentDocument.updateTime") !== d?.updateTime) return reply(400, { error: { status: "FAILED_PRECONDITION", message: "the stored version does not match" } });
    docs.set(u.pathname, { ...JSON.parse(o.body), updateTime: `2026-01-01T00:00:00.00000${++n}Z` });
    return reply(200, {});
  };
  const s = createFirestoreStore({ fetchImpl, database: "(default)" });
  assert.equal(await s.get("accounts", "x"), null);
  assert.equal(await s.set("accounts", "x", { a: 1 }, { version: null }), true);
  assert.equal(await s.set("accounts", "x", { a: 2 }, { version: null }), false);
  const { data, version } = await s.get("accounts", "x");
  assert.deepEqual(data, { a: 1 });
  assert.equal(await s.set("accounts", "x", { a: 3 }, { version }), true);
  assert.equal(await s.set("accounts", "x", { a: 4 }, { version }), false);
  await s.remove("accounts", "x");
  assert.equal(await s.get("accounts", "x"), null);
  assert.equal(seen.filter(u => u.includes("/token")).length, 1, "the token is reused");
  const none = createFirestoreStore({ fetchImpl: async u => (u.includes("project-id") ? reply(200, "demo") : u.includes("/token") ? reply(200, { access_token: "t", expires_in: 3600 }) : reply(404, { error: { status: "NOT_FOUND", message: "The database (default) does not exist for project demo" } })) });
  await assert.rejects(none.get("accounts", "x"), /does not exist/);
});

