# NEPSE-Quant — Roadmap & Future Ideas

Ideas for taking **NEPSE-Quant** ([n-quant.cloud.run](https://n-quant.cloud.run)) from a clean v1 quant + hybrid-AI platform into a full-featured, production-grade NEPSE research and portfolio tool.

---

## 1. Brain 1 — Quant Engine & Backtest Realism

- **Survivorship-free historical universe (`C8`)**: Archive delisted, merged, and acquired NEPSE companies (especially commercial bank & microfinance mergers) into a point-in-time constituent table so multi-year backtests eliminate survivorship bias.
- **Corporate-action-adjusted price history**: Separate true price drops from bonus-share / right-share book-closure price adjustments (instead of winsorizing/masking extreme single-day drops) so total return includes dividends and adjusted share counts accurately.
- **T+2 settlement & spread slippage modeling**: Extend the `M3` next-session + lower-circuit exit model to track Nepal's T+2 cash settlement lock and liquidity-tiered bid-ask slippage (tighter for commercial banks, wider for thinly traded microcaps).
- **Factor research & ablation lab**:
  - Test value/quality fundamentals (historical P/E, ROE, NPL ratio, EPS growth) once point-in-time `fundamentals_history/` accumulates enough quarters.
  - Evaluate turnover-adjusted momentum, volume-dry-up breakouts, and adaptive trend-gate smoothing to reduce whipsaw drag in choppy NEPSE sideways markets.
- **Live paper-trading track record**: Automatically log each trading day's model Top-18 weights and realized next-day NEPSE close returns to `data-snapshot` so the site displays a verified, zero-lookahead **live out-of-sample equity curve** alongside the historical backtest.

---

## 2. Brain 2 — Inkling-2-Mini Intelligence & Automation

- **Historical Brain 2 backtesting**: Once `data-snapshot/data/filings_history/` accumulates 60–180+ trading days (or after backfilling dated Merolagani notices), run an event-study and walk-forward ablation measuring the exact Sharpe / alpha lift of Brain 2 catalysts and NRB macro scaling.
- **Zero-touch Colab → Cloud Run sync**: Wire Colab Cell 6 to push fresh `latest_filing_features.json` directly into the `data-snapshot` branch (or a `BRAIN2_FEATURES_URL` secret) so Brain 2 updates hit `n-quant.cloud.run` within 30 minutes with zero manual file copying.
- **Legacy Preeti → Unicode Nepali conversion**: Add a Preeti/Kantipur font transliterator before PDF parsing so older NRB Monetary Policy reviews and NEPSE notices published in Preeti font can be extracted instead of skipped.
- **Quarterly financial PDF parsing**: Expand Brain 2 beyond short Merolagani notices to parse quarterly financial statement tables (Net Profit, EPS, NPL %, Capital Adequacy Ratio, Distributable Profit per Share) for banks, hydros, and insurers.
- **Grow SFT dataset & benchmark GRPO**: Once clean point-in-time filings exceed 500+ diverse examples, evaluate held-out extraction accuracy against the deterministic parser and test whether calculator-graded GRPO improves complex multi-ratio dilution and Nepali macro extraction.

---

## 3. Real-World NEPSE Portfolio & Execution Tools

- **One-click MeroShare / TMS CSV import**: Auto-detect raw MeroShare "My Portfolio" and "My WACC" exports directly (no manual column renaming) and merge cost basis + holding days automatically for exact `5.0%` vs `3.75%` CGT estimates.
- **Cash-flow-only rebalancing ("Add NPR X without selling")**: Let long-term investors deploy monthly savings into underweight Top-18 names without triggering unnecessary CGT or broker fees on existing winners.
- **Book-closure, AGM & lock-in calendar**: Surface upcoming dividend book-closure dates, right-share issue windows, and promoter/local lock-in expiry countdowns for both portfolio holdings and Top-18 candidates.
- **Custom stress-test simulator**: Let users test how their current holdings would behave under specific Nepal shocks (e.g., NRB tightening policy rate +150 bps, hydropower dry-season drawdown, or a 2021–2022 NEPSE bear replay).

---

## 4. Alerts, Monitoring & Infrastructure

- **Daily 4:15 PM NPT market digest (Telegram / Email)**: Send a concise post-close alert only when something actionable happens:
  - Market regime change (`calm` ↔ `stress` ↔ `crisis`) or Trend Gate flip
  - A stock in your portfolio hits its stop-loss or drops out of the rank buffer
  - Brain 2 detects a red flag, lock-in expiry warning, or major bonus/right-share announcement on a held or top-ranked ticker
- **Scraper health & freshness monitoring**: Surface the last successful scrape timestamp, per-source status (Merolagani, NRB, ShareSansar, NepseAlpha), and automatic retry notifications if a source breaks its HTML/API schema.
- **User login so a portfolio follows you across devices**: Uploaded holdings and custom backtest settings are currently tied to one browser (an anonymous cookie, kept in server memory for up to 12 hours and lost on every restart or deploy). Add sign-in and save them per account, so the same portfolio shows on phone and laptop. Include sign-out and a way to delete saved holdings.
- **Optional persistence & multi-portfolio support**: If expanding beyond a single personal workspace, add Firebase Auth + Firestore (or Postgres) for saved watchlists, multiple strategies (`Preserve` / `Balanced` / `Growth`), and personal trade journals.

---

## 5. Product, UX & Performance

- **Bundle code-splitting for Nepal mobile networks**: Split the ~704 kB JS bundle by route/chart (`Recharts`, `RegimeMountains`, `Analyst`) so `Today` loads near-instantly on mobile 4G.
- **Per-stock research tearsheets (`/stock/:ticker`)**: Shareable single-stock view combining price history, 4-factor contribution breakdown, fundamentals, Brain 2 filing timeline, and sector correlation neighbors.
- **Interactive Brain 2 catalyst feed**: Add filtering by catalyst type (`dividend`, `bonus_share`, `right_share_dilution`, `lockin_expiry`, `red_flag`) and direct links to the source Merolagani notice / NRB PDF on the `Regime` and `Signals` views.
- **Nepali / English toggle**: Optional bilingual labels for key market concepts, NRB policy terms, and CGT explanations to make the tool accessible to a wider NEPSE audience.
