import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { createApp } from "../src/app.js";
import { configureForTests } from "../src/services/accountService.js";
import { createFirestoreStore, createMemoryStore } from "../src/services/accountStore.js";
import { mailConfig, sendMail } from "../src/services/mailer.js";
import { refreshDefault } from "../src/services/pipelineService.js";

// Moves the clock on, so one address can ask for several codes in a test.
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;

async function withSite(fn, store = createMemoryStore()) {
  const mails = [];
  configureForTests({ store, send: async m => { mails.push(m); } });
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
    const code = () => mails.at(-1).subject.slice(0, 6);
    return { call, jar, logIn: async email => {
      ahead += 31_000;
      assert.equal((await call("/api/account/code", { email })).status, 200);
      return call("/api/account/login", { code: code() });
    } };
  };
  try { await fn(browser, mails); } finally { await new Promise(r => server.close(r)); }
}
const csv = rows => ({ csv: `Scrip,Current Balance\n${rows}\n` });
const wrong = code => String((Number(code) + 1) % 1_000_000).padStart(6, "0");

test("Login is hidden until it is set up", async () => {
  configureForTests({ store: null, send: null });
  const server = createApp().listen(0);
  await new Promise(r => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api/account`;
  try {
    assert.deepEqual(await (await fetch(base)).json(), { available: false, user: null });
    const res = await fetch(`${base}/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"email":"a@example.com"}' });
    assert.equal(res.status, 503);
  } finally { await new Promise(r => server.close(r)); }
});

test("One account never sees another's portfolio, and it follows its owner across devices", async () => {
  await refreshDefault();
  await withSite(async browser => {
    const laptop = browser(), phone = browser(), other = browser(), guest = browser();
    await laptop.call("/api/portfolio/upload", csv("NABIL,1234\nNTC,5"));
    const login = await laptop.logIn("Anna@Example.com ");
    assert.deepEqual(login.json, { available: true, user: { email: "anna@example.com", holdings: 2 } }, "what was uploaded before login is kept");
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

test("A code works once, only in the browser that asked, and for five tries", async () => {
  await withSite(async (browser, mails) => {
    const a = browser(), thief = browser();
    await a.call("/api/account/code", { email: "a@example.com" });
    const code = mails[0].subject.slice(0, 6);
    assert.equal((await thief.call("/api/account/login", { code })).json.error.code, "CODE_EXPIRED");
    assert.equal((await a.call("/api/account/login", { code: wrong(code) })).json.error.code, "WRONG_CODE");
    const loginId = a.jar.get("nq_login");
    assert.equal((await a.call("/api/account/login", { code: `${code.slice(0, 3)} ${code.slice(3)}` })).status, 200);
    a.jar.set("nq_login", loginId);
    assert.equal((await a.call("/api/account/login", { code })).json.error.code, "CODE_EXPIRED", "used once");

    const b = browser();
    await b.call("/api/account/code", { email: "b@example.com" });
    const right = mails.at(-1).subject.slice(0, 6);
    const tries = await Promise.all(Array.from({ length: 30 }, () => b.call("/api/account/login", { code: wrong(right) })));
    assert.ok(tries.every(t => t.status >= 400));
    for (let i = 0; i < 5; i++) await b.call("/api/account/login", { code: wrong(right) });
    assert.equal((await b.call("/api/account/login", { code: right })).json.error.code, "CODE_EXPIRED", "five wrong tries end it");

    const now = Date.now;
    try {
      const c = browser();
      await c.call("/api/account/code", { email: "c@example.com" });
      const late = mails.at(-1).subject.slice(0, 6);
      Date.now = () => now() + 16 * 60_000;
      assert.equal((await c.call("/api/account/login", { code: late })).json.error.code, "CODE_EXPIRED");
      Date.now = now;
      const d = browser();
      await d.logIn("d@example.com");
      Date.now = () => now() + 60 * 86400_000;
      assert.ok((await d.call("/api/account")).set.some(x => x.startsWith("nq_session=")), "a visit starts the 90 days again");
      Date.now = () => now() + 140 * 86400_000;
      assert.equal((await d.call("/api/account")).json.user.email, "d@example.com");
      Date.now = () => now() + 240 * 86400_000;
      assert.equal((await d.call("/api/account")).json.user, null);
    } finally { Date.now = now; }
  });
});

test("Bad addresses, repeated requests and requests from other sites are refused", async () => {
  await withSite(async (browser, mails) => {
    const a = browser();
    for (const email of ["", "nope", "a@b", "a@example.com\r\nBcc: x@example.com", "a b@example.com", "<a@example.com>", { x: 1 }]) {
      assert.equal((await a.call("/api/account/code", { email })).status, 400);
    }
    assert.equal(mails.length, 0);
    assert.equal((await a.call("/api/account/code", { email: "a@example.com" })).status, 200);
    assert.equal((await browser().call("/api/account/code", { email: "a@example.com" })).status, 429);
    assert.equal((await a.call("/api/account/logout", {}, { "Content-Type": "text/plain" })).status, 415);
  });
  await withSite(async (browser, mails) => {
    const statuses = [];
    for (let i = 0; i < 20; i++) statuses.push((await browser().call("/api/account/code", { email: `p${i}@example.com` })).status);
    assert.equal(mails.length, 15);
    assert.equal(statuses.at(-1), 429);
  });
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
    if (o.method === "GET") return d ? reply(200, d) : reply(404, { error: { status: "NOT_FOUND", message: "Document not found." } });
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

test("The mailer speaks SMTP and reports a refusal without the password", async () => {
  const run = async refuse => {
    const got = [];
    const server = net.createServer(sock => {
      let data = false; sock.write("220 hi\r\n");
      sock.setEncoding("utf8");
      sock.on("error", () => {});
      sock.on("data", chunk => {
        for (const line of chunk.split("\r\n").slice(0, -1)) {
          got.push(line);
          if (data) { if (line === ".") { data = false; sock.write("250 queued\r\n"); } continue; }
          if (line.startsWith("EHLO")) sock.write("250-a\r\n250 AUTH PLAIN\r\n");
          else if (line.startsWith("AUTH")) sock.write(refuse ? "535 bad login\r\n" : "235 ok\r\n");
          else if (line === "DATA") { data = true; sock.write("354 go\r\n"); }
          else if (line === "QUIT") sock.end("221 bye\r\n");
          else sock.write("250 ok\r\n");
        }
      });
    }).listen(0);
    await new Promise(r => server.once("listening", r));
    const config = { ...mailConfig({ LOGIN_EMAIL_USER: "site@example.com", LOGIN_EMAIL_PASSWORD: "abcd efgh" }), host: "127.0.0.1", port: server.address().port };
    try { await sendMail({ to: "a@example.com", subject: "Hi", text: "one\n.two" }, config, net.connect); return got; }
    finally { server.close(); }
  };
  const got = await run(false);
  assert.ok(got.includes(`AUTH PLAIN ${Buffer.from("\0site@example.com\0abcdefgh").toString("base64")}`));
  assert.ok(got.includes("RCPT TO:<a@example.com>") && got.includes("..two"));
  await assert.rejects(run(true), err => /535/.test(err.message) && !err.message.includes("abcd"));
  await assert.rejects(sendMail({ to: "a@example.com\r\nX: 1", subject: "Hi", text: "" }, { user: "u", pass: "p" }), /Unsafe/);
});
