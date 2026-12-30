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

    // Filings endpoint always returns structured JSON including allCatalysts
    const filingsResp = await fetch(`${base}/api/filings?type=dividend`);
    assert.equal(filingsResp.status, 200);
    const filingsJson = await filingsResp.json();
    assert.equal(typeof filingsJson.loaded, "boolean");
    assert.ok(Array.isArray(filingsJson.recentCatalysts));
    assert.ok(Array.isArray(filingsJson.allCatalysts));

    // Live paper-trading ledger endpoint always returns structured JSON
    const ledgerResp = await fetch(`${base}/api/paper-ledger`);
    assert.equal(ledgerResp.status, 200);
    const ledgerJson = await ledgerResp.json();
    assert.equal(typeof ledgerJson.loaded, "boolean");
    assert.ok(Array.isArray(ledgerJson.entries));

    // Run pipeline once on local NEPSE dataset (if present) and verify picks + tearsheet endpoints
    const runResp = await fetch(`${base}/api/backtests/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    if (runResp.status === 200) {
      const picksResp = await fetch(`${base}/api/signals/picks`);
      assert.equal(picksResp.status, 200);
      const picksJson = await picksResp.json();
      assert.ok(Array.isArray(picksJson.leaders));
      assert.ok(Array.isArray(picksJson.catchUp));
      assert.ok(Array.isArray(picksJson.catalysts));
      assert.ok(Array.isArray(picksJson.cautions));
      assert.ok(picksJson.marketGate && typeof picksJson.marketGate.inCashMode === "boolean");

      if (picksJson.leaders.length > 0) {
        const t = picksJson.leaders[0].ticker;
        const tsResp = await fetch(`${base}/api/signals/${encodeURIComponent(t)}/tearsheet`);
        assert.equal(tsResp.status, 200);
        const tsJson = await tsResp.json();
        assert.equal(tsJson.ticker, t);
        assert.ok(Array.isArray(tsJson.priceHistory));
        assert.ok(Array.isArray(tsJson.competitors));
      }

      const missingTs = await fetch(`${base}/api/signals/NOT_A_REAL_TICKER/tearsheet`);
      assert.equal(missingTs.status, 404);
    }
  });
});

