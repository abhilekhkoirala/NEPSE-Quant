# NEPSE-Quant

A full-stack quantitative research & hybrid AI platform for the Nepal Stock Exchange (NEPSE) combining a multi-factor + topological quant engine (**Brain 1**) with an Inkling-2-Mini document-intelligence pipeline (**Brain 2**) for Nepal Rastra Bank (NRB) monetary policy PDFs and listed-company corporate filings.

**Live app:** [n-quant.cloud.run](https://n-quant.cloud.run)

---

## Overview

NEPSE-Quant runs all quantitative modeling, scraping, and AI orchestration server-side (Node.js/Express + Python) with a clean, text-led React/Vite dashboard (`Today`, `Backtest`, `Signals`, `Regime`, `Portfolio`, `IPO`, `Analyst`).

- **Brain 1 — Quantitative Engine**:
  - Multi-factor NEPSE alpha model combining **Near-52-Week-High**, **Low-Volatility**, **Sector Momentum**, and **Topological Graph-Laplacian Diffusion** with causal **Spearman Rank IC** adaptive weighting
  - **Ledoit-Wolf shrinkage covariance + Equal Risk Contribution (ERC)** portfolio weighting over the EWMA correlation matrix (enforcing `15%` max single-stock and `35%` sector caps)
  - Topological market regime detection (persistent homology $\beta_1$, graph connectivity $\varepsilon$, EWMA pairwise correlation, and downside volatility) + live 10-day downside-volatility crash-switch parity
  - Walk-forward backtesting with **`M3` next-session stop-loss fills & date-aware NEPSE lower-circuit exit locks**, subperiod stability breakdown, block-bootstrap confidence bands, trend gate, drawdown shield, and NEPSE-accurate fees + dated Nepal Capital Gains Tax (CGT)
  - Portfolio optimization, cash allocation, and bridge-trade rebalancing (with optional WACC & holding-days CSV upload for exact sell CGT)
  - IPO scoring against live sector signals and market regime
- **Brain 2 — Document & Catalyst Intelligence (`backend/ml/`)**:
  - Scrapes official NRB Monetary Policy / Review PDFs (auto-skipping legacy non-Unicode Preeti PDFs and selecting the newest policy review first) and paginated Merolagani corporate announcements (`--backfill` mode) with point-in-time archiving
  - Extracts structured NRB macro rates (`policy_rate_pct`, `interbank_rate_pct`, `bank_rate_pct`, stance, margin-lending stance) and per-ticker corporate catalysts (bonus share, cash dividend, right-share dilution, lock-in expiry, red flags) via **Inkling-2-Mini** (Unsloth QLoRA on Google Colab with **incremental caching & lazy GPU loading**) or deterministic offline Nepali/English parsing (`PARSER_VERSION = 5`)
  - Applies filings, fundamentals, and news overlays **strictly to the live portfolio** (never injected into historical walk-forward backtests to prevent lookahead bias)
- **AI Analyst & Automated Daily Data Sync**:
  - Gemini-powered AI analyst with full backend quant/regime/news context
  - Automated Mon–Fri GitHub Actions workflow, before the open (news, IPOs and filings) and after the close, from 4:05 PM NPT (everything) ([`.github/workflows/daily-nepse-data.yml`](.github/workflows/daily-nepse-data.yml)) publishing live snapshots to the orphan `data-snapshot` branch, synced automatically by Cloud Run when the site is used (local scheduler runs at 4:00 PM NPT outside Cloud Run)

---

## Architecture

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Frontend (React / Vite — served by Express in single-service prod)   │
│  Today · Backtest · Signals · Regime · Portfolio · IPO · Analyst     │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ HTTP / JSON
┌──────────────────────────────────▼───────────────────────────────────┐
│ Backend (Node.js / Express)                                          │
│  API Layer:      /stocks /signals /regime /backtests /portfolio      │
│                  /news /ipos /filings /ai                            │
│  Services Layer: pipeline · data (+ remote sync) · portfolio         │
│                  news · ipo · gemini                                 │
│  Quant Engine:   correlation · signals · regime · backtest (M3)      │
│                  portfolioWeights (ERC) · marketHistory · costs      │
│                  projections · ipoScoring · newsSentiment · filings  │
├──────────────────────────────────────────────────────────────────────┤
│ Python Scrapers & Brain 2 ML Pipeline (backend/scrapers, backend/ml) │
│  Scrapers: scrape_nepse · scrape_news · scrape_ipo                   │
│            scrape_fundamentals · scrape_filings                      │
│  ML:       extract_features (incremental cache) · sft_grpo_pipeline  │
│            generate_gold_sft · train_sft_colab · train_grpo_colab    │
│            colab_run_daily_inference                                 │
└──────────────────────────────────────────────────────────────────────┘
```

---

## Key Features

### Multi-Factor & Topological Signal Engine
The quant engine builds cross-sectional z-scores across the active, liquid NEPSE equity universe (excluding mutual funds, debentures, and promoter shares):

1. **Near-52-Week-High** (`~55%` base weight): Proximity to 252-day highs (captures NEPSE momentum leadership)
2. **Low-Volatility** (`~25%` base weight): Sector-neutral inverse-volatility factor
3. **Sector Momentum** (`~12%` base weight): 60-day relative sector strength
4. **Topological Diffusion** (`~8%` base weight): Multi-window (10d / 30d / 90d) graph-Laplacian diffusion over date-aware EWMA correlation matrices

Adaptive factor weights update causally via **Spearman Rank IC**, and top-N holdings are sized via **Ledoit-Wolf shrinkage covariance + Equal Risk Contribution (ERC)** to prevent correlated clusters from dominating portfolio risk. Live signals additionally incorporate **turnover liquidity masking**, **quality filtering**, and **live-only overlays** (news sentiment, Merolagani fundamentals, and Inkling-2 filing catalysts/NRB macro scale).

### Market Regime Detection
Combines 4 rolling features over EWMA correlation graphs — connectivity $\varepsilon$, first-cycle birth $\beta_1$, mean pairwise correlation, and 20-day realised/downside volatility — into `calm`, `stress`, `crisis`, and `fragmented` regimes.

### Walk-Forward Backtest & NEPSE Market Rules
Evaluates walk-forward **subperiod stability** (explicitly disclosing survivorship bias on the currently listed universe and shared parameters across halves):

- **NEPSE Daily Price Limits & Lower-Circuit Exit Lock (`M2`/`M3`)**: Date-aware circuit handling — $\pm 10\%$ before `2026-04-20`, upgraded to $\pm 15\%$ from `2026-04-20` onward. Stop-losses execute on the **next trading session (`d + 1`)**, and bear-gate exits / rebalance trims / stop-losses stay trapped in the seller queue whenever a stock hits lower circuit (`<= -9.5%` / `<= -14.25%`) until an unlocked session clears it.
- **Transaction Costs**: Tiered NEPSE broker commission (`0.36%` down to `0.24%`, min Rs. 10), SEBON fee (`0.015%`), and DP charge (`Rs. 25`)
- **Dated Nepal Capital Gains Tax (CGT)** for resident individuals (and `10%` institutional):
  - Before `2026-07-17`: `7.5%` short-term ($\le 365$ days) / `5.0%` long-term ($> 365$ days)
  - `2026-07-17` to `2026-09-21`: `10.0%` short-term / `7.5%` long-term
  - From `2026-09-22` onward: `5.0%` short-term / `3.75%` long-term
- **Risk Controls**: Regime-gated exposure scaling, market trend gate (keeps 25% of the normal position while NEPSE is below its 50-day average), progressive drawdown shield, 10-day downside-vol crash switch, per-stock stop-loss, proportional no-trade deadband, and block-bootstrap confidence bands
- **Paper record**: If the rules for how much the model keeps in shares change, its old record is closed into `modelHistory` and a new one starts at the next close. The T-bill line beside it is worked out from the 91-day auction rates in `backend/src/quant/tbill.js`, plus new auctions the after-close run adds to `tbill_rates.json`. If that fails, the last good rates stay, and the site says when they were last checked once that is more than 10 days ago.

### Portfolio Tools
| Tool | Description |
|------|-------------|
| **Optimal Holdings** | Target whole-share allocation from live ERC signal weights |
| **Cash Allocator** | Deploys fresh cash across top-N signals respecting concentration & sector caps |
| **Bridge Trades** | Rebalancing diff between uploaded holdings and model targets with NEPSE fees and CGT (supports optional `WACC` and `Holding Days` CSV columns, including comma-formatted values like `"1,200.50"`; explicitly flags `"CGT not included"` when cost basis is omitted) |

### Brain 2: Inkling-2-Mini SFT & Filings Intelligence
See [`backend/ml/README.md`](backend/ml/README.md) and the Colab notebook [`backend/ml/NEPSE_Inkling2_Mini_SFT_GRPO.ipynb`](backend/ml/NEPSE_Inkling2_Mini_SFT_GRPO.ipynb) for the full QLoRA SFT training and incremental daily L4 inference workflow.

---

## Data Pipeline

| Scraper | Source | Output |
|---------|--------|--------|
| `scrape_nepse.py` | Merolagani API | `nepse_prices.csv`, `nepse_sectors.csv`, `nepse_turnover.csv`, `nepse_index.csv` |
| `scrape_news.py` | Google RSS, Merolagani, ShareSansar, NRB | `nepse_news.json` |
| `scrape_ipo.py` | Merolagani, NepseAlpha, SEBON | `ipo_data.json` |
| `scrape_tbills.py` | Public Debt Management Office (91-day auction results) | `tbill_rates.json` |
| `scrape_fundamentals.py` | Merolagani company pages | `nepse_fundamentals.json` |
| `scrape_filings.py` | Merolagani JSON API announcements & NRB macro PDFs (`--backfill` supported) | `nepse_filings_raw.json`, `filings_history/`, `filings_pdfs/` |

Automated daily snapshots run via GitHub Actions ([`.github/workflows/daily-nepse-data.yml`](.github/workflows/daily-nepse-data.yml)) every NEPSE trading day (Mon–Fri) and publish to the `data-snapshot` orphan branch. The workflow starts every hour because GitHub can run hours late, and `.github/scripts/run_mode.py` lets one run of each kind through per trading day. The after-close run (from 4:05 PM NPT) refreshes everything. The before-open run refreshes only news, IPOs and filings between 7:00 and 11:00 AM NPT, then sends a Telegram heads-up (`backend/scripts/send_heads_up.js`) with what is due that day, new notices and headlines, and how close NEPSE is to the trend line; prices, the paper ledger and the Telegram wrap wait for the close. The newest Inkling-2 extraction is kept unless it is more than 7 days old, in which case the rule-based parser takes over. An incomplete price scrape keeps the previous files and marks the run as failed; the paper ledger records any missed sessions on the next good run. Cloud Run syncs from `data-snapshot` without redeploys: the first request after 30 minutes, or after a restart, downloads the new files before it answers, because Cloud Run stalls downloads while no request is open. A failed download is retried after a minute, and the site says when its prices may be old.

---

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/stocks` | `GET` | Ticker universe with latest prices and signals |
| `/api/stocks/refresh` | `POST` | Trigger local scrape or Cloud Run remote snapshot sync |
| `/api/stocks/refresh-status` | `GET` | Local scheduler & Cloud Run remote sync status |
| `/api/stocks/:ticker/fundamentals` | `GET` | Live fundamentals for a ticker |
| `/api/signals` | `GET` | Ranked multi-factor signals with factor breakdown & delta tracking |
| `/api/regime` | `GET` | Current regime, correlation matrix, terrain geometry |
| `/api/regime/history` | `GET` | Rolling regime history & dated index history |
| `/api/backtests` | `POST` | Run the full quant pipeline |
| `/api/backtests/current` | `GET` | Latest cached pipeline result |
| `/api/backtests/current/risk-band` | `GET` | Block-bootstrap equity confidence band |
| `/api/portfolio/holdings` | `GET` | Your uploaded portfolio with live pricing (saved to your account when logged in, otherwise kept per browser, in memory, for 12 hours) |
| `/api/account` | `GET` | Whether login is set up, and who is logged in |
| `/api/account/login` | `POST` | Log in with a Google sign-in (90-day session cookie) |
| `/api/account/logout` | `POST` | End this browser's session |
| `/api/account/delete-holdings` | `POST` | Delete the saved portfolio |
| `/api/portfolio/upload` | `POST` | Upload portfolio CSV (supports optional `WACC`, `Holding Days`) |
| `/api/portfolio/optimal-holdings` | `GET` | Target whole-share allocation |
| `/api/portfolio/cash-allocation` | `POST` | Deploy fresh cash across top-N signals |
| `/api/portfolio/bridge-trades` | `GET` | Rebalancing trades with NEPSE fees & CGT |
| `/api/news` | `GET` | Scraped news feed & sentiment summary |
| `/api/filings` | `GET` | NRB macro regime & corporate filing catalysts |
| `/api/filings/refresh` | `POST` | Refresh filings & Brain 2 features |
| `/api/ipos` | `GET` | IPO pipeline with composite 0–100 scores |
| `/api/ai/analyze` | `POST` | Gemini AI analyst query |

---

## Setup, Deployment & Verification

### Prerequisites
- Node.js 22+
- Python 3.11+ (`requests`, `pandas`, `beautifulsoup4`, `pypdf`; optional `pdfplumber`, `playwright` for IPO PDF fallbacks)

### Installation & Local Run
```bash
git clone https://github.com/abhilekhkoirala/NEPSE-Quant.git
cd NEPSE-Quant

npm --prefix backend install
npm --prefix frontend install

# Local dev (two terminals):
npm --prefix backend start
npm --prefix frontend run dev

# Single-service production run (builds frontend/dist and serves both UI & API via Express):
npm run build && npm start
```
The root `.gcloudignore` and `package.json` (`npm start`) support single-service **Google Cloud Run** (`--no-build --base-image=nodejs22`) deployments directly from the repository root.

### Login (optional)
People sign in with Google. Login is hidden until this is set up in the site's Google Cloud project:
1. Turn on **Google** sign-in in Firebase Authentication, and authorize the site's domains.
2. Create a **Firestore** database (Native mode). Lock its rules with `allow read, write: if false;`, because only the server uses it, with its own service account.
3. Save the web app's public settings as `backend/firebase-applet-config.json` before deploying. It needs `apiKey`, `authDomain`, `projectId`, `appId` and `firestoreDatabaseId`. The file is not committed.

To try it locally, add the same file and run the backend with `LOGIN_DEV=true`, which keeps accounts in memory.

### Running Tests & Checks
```bash
# Node quant, execution, alerts, login & API regression tests (68 tests)
npm --prefix backend test

# Python ML parser, cache, verifier & scraper regression tests (31 tests)
python3 -m unittest backend/tests/test_ml_and_scrapers.py -v

# SFT/GRPO pipeline self-test & syntax check
python3 backend/ml/sft_grpo_pipeline.py --self-test
python3 -m py_compile backend/ml/*.py backend/scrapers/*.py

# Frontend production build
npm --prefix frontend run build
```

### Known Limitations
- **Survivorship bias**: Historical backtests currently run on today's listed NEPSE universe (`scrape_nepse.py`); delisted/merged companies are not yet included in a point-in-time historical constituent table. Results are explicitly labeled as survivorship-biased in both the API and UI.
- **Execution assumptions**: The backtest decides after one session's close and trades at the next session's close, so new holdings never earn the return of the day they were bought. (The live paper record still fills at the close its picks were computed from.) Stop-losses fill on the next session (`d + 1`) and sells respect NEPSE lower-circuit queues (`M3`), but intraday bid-ask spread slippage and T+2 cash settlement locks are not separately simulated.