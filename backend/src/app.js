// Express app assembly: CORS, JSON body parsing, route mounting, and the
// central error handler. Split out from server.js so tests (or a future
// serverless entry point) can import the app without also starting the
// scheduler / listening on a port.
import express from "express";
import { existsSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import stocksRouter from "./api/stocks.js";
import signalsRouter from "./api/signals.js";
import regimeRouter from "./api/regime.js";
import backtestsRouter from "./api/backtests.js";
import portfolioRouter from "./api/portfolio.js";
import newsRouter from "./api/news.js";
import iposRouter from "./api/ipos.js";
import aiRouter from "./api/ai.js";
import filingsRouter from "./api/filings.js";
import paperLedgerRouter from "./api/paperLedger.js";
import alertsRouter from "./api/alerts.js";
import accountRouter, { loadAccount } from "./api/account.js";
import { waitForFreshData } from "./services/freshData.js";
import { errorMiddleware } from "./api/_utils.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIST_DIR = join(__dirname, "..", "..", "frontend", "dist");

function createApp() {
  const app = express();
  app.disable("x-powered-by");
  // Cloud Run puts exactly one proxy in front, so req.ip is the real visitor
  // (needed by the AI rate limit) and req.secure is right. Never trust it locally.
  if (process.env.K_SERVICE) app.set("trust proxy", 1);
  app.use((req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "strict-origin-when-cross-origin",
    });
    // API answers can depend on the visitor's cookie: keep them out of shared caches.
    if (req.path.startsWith("/api/")) res.set("Cache-Control", "private, no-cache");
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  // CORS — restricted to the configured frontend origin(s), not "*".
  // FRONTEND_ORIGIN can be a comma-separated list for multiple dev ports.
  const allowedOrigins = (process.env.FRONTEND_ORIGIN || "http://localhost:5173")
    .split(",").map(s => s.trim()).filter(Boolean);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    res.vary("Origin");
    if (origin && allowedOrigins.includes(origin)) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Access-Control-Allow-Credentials", "true");
    }
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
    res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  app.get("/api/health", (req, res) => res.json({ ok: true }));

  app.use("/api", waitForFreshData);
  app.use("/api", loadAccount);
  app.use("/api/account", accountRouter);
  app.use("/api/stocks", stocksRouter);
  app.use("/api/signals", signalsRouter);
  app.use("/api/regime", regimeRouter);
  app.use("/api/backtests", backtestsRouter);
  app.use("/api/portfolio", portfolioRouter);
  app.use("/api/news", newsRouter);
  app.use("/api/ipos", iposRouter);
  app.use("/api/ai", aiRouter);
  app.use("/api/filings", filingsRouter);
  app.use("/api/paper-ledger", paperLedgerRouter);
  app.use("/api/alerts", alertsRouter);

  // Serve built Vite SPA when present (enables single-service Cloud Run deploys)
  const indexHtml = join(FRONTEND_DIST_DIR, "index.html");
  if (existsSync(indexHtml)) {
    app.use(express.static(FRONTEND_DIST_DIR));
    app.get(/^(?!\/(?:api|assets)(?:\/|$)).*/, (req, res) => res.sendFile(indexHtml));
  }

  app.use(errorMiddleware);
  return app;
}

export { createApp };
