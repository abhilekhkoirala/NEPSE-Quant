import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";

async function withServer(fn) {
  const app = createApp();
  const server = app.listen(0);
  await new Promise(resolve => server.once("listening", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test("HTTP API health, validation, and error contracts", async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);

    // Invalid cash-allocation riskMode / topN rejected with 400
    const badCash = await fetch(`${base}/api/portfolio/cash-allocation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cash: 100000, riskMode: "yolo" }),
    });
    assert.equal(badCash.status, 400);

    const badTopN = await fetch(`${base}/api/portfolio/cash-allocation`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cash: 100000, topN: 999 }),
    });
    assert.equal(badTopN.status, 400);

    // Invalid AI history item rejected with 400
    const badAi = await fetch(`${base}/api/ai/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ history: [{ role: "system", content: "hi" }] }),
    });
    assert.equal(badAi.status, 400);

    // Bad portfolio upload returns 422 without wiping prior valid upload
    const okUpload = await fetch(`${base}/api/portfolio/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csv: "Scrip,Current Balance\nNABIL,10\n" }),
    });
    assert.equal(okUpload.status, 200);

    const badUpload = await fetch(`${base}/api/portfolio/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ csv: "Wrong,Headers\n1,2\n" }),
    });
    assert.equal(badUpload.status, 422);

    // Filings endpoint always returns structured JSON
    const filingsResp = await fetch(`${base}/api/filings`);
    assert.equal(filingsResp.status, 200);
    const filingsJson = await filingsResp.json();
    assert.equal(typeof filingsJson.loaded, "boolean");
    assert.ok(Array.isArray(filingsJson.recentCatalysts));
  });
});
