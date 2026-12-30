# NEPSE-Quant

A full-stack quantitative research & hybrid AI platform for the Nepal Stock Exchange (NEPSE) combining a multi-factor + topological quant engine (**Brain 1**) with an Inkling-2-Mini document-intelligence pipeline (**Brain 2**) for Nepal Rastra Bank (NRB) monetary policy PDFs and listed-company corporate filings.

---

## Overview

NEPSE-Quant runs all quantitative modeling, scraping, and AI orchestration server-side (Node.js/Express + Python) with a React/Vite dashboard.

- **Brain 1 — Quantitative Engine**:
  - Multi-factor NEPSE alpha model combining **Near-52-Week-High**, **Low-Volatility**, **Sector Momentum**, and **Topological Graph-Laplacian Diffusion** with causal **Spearman Rank IC** adaptive weighting
  - **Ledoit-Wolf shrinkage covariance + Equal Risk Contribution (ERC)** portfolio weighting over the EWMA correlation matrix (enforcing `15%` max single-stock and `35%` sector caps)
  - Topological market regime detection (persistent homology $\beta_1$, graph connectivity $\varepsilon$, EWMA pairwise correlation, and downside volatility) + live 10-day downside-volatility crash-switch parity
  - Walk-forward backtesting with subperiod stability breakdown, block-bootstrap confidence bands, trend gate, drawdown shield, per-stock stop-loss, and NEPSE-accurate fees + dated Nepal Capital Gains Tax (CGT)
  - Portfolio optimization, cash allocation, and bridge-trade rebalancing (with optional WACC & holding-days CSV upload for exact sell CGT)
  - IPO scoring against live sector signals and market regime
- **Brain 2 — Document & Catalyst Intelligence (`backend/ml/`)**:
  - Scrapes official NRB Monetary Policy / Review PDFs (auto-skipping legacy non-Unicode Preeti PDFs and selecting the newest policy review first) and paginated Merolagani corporate announcements (`--backfill` mode) with point-in-time archiving
  - Extracts structured NRB macro rates (`policy_rate_pct`, `interbank_rate_pct`, `bank_rate_pct`, stance, margin-lending stance) and per-ticker corporate catalysts (bonus share, cash dividend, right-share dilution, lock-in expiry, red flags) via **Inkling-2-Mini** (Unsloth QLoRA on Google Colab) or deterministic offline Nepali/English parsing (`PARSER_VERSION = 5`)
  - Applies filings, fundamentals, and news overlays **strictly to the live portfolio** (never injected into historical walk-forward backtests to prevent lookahead bias)
- **AI Analyst & Scheduler**:
  - Gemini-powered AI analyst with full backend quant/regime/news context
  - Automated daily scraping at 4:00 PM NPT (automatically disabled on Cloud Run via `K_SERVICE`)

---

## Architecture

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Frontend (React / Vite — served by Express in single-service prod)   │
│  Dashboard · Signals · Regime · Backtests · Portfolio · News · IPOs  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ HTTP / JSON
┌──────────────────────────────────▼───────────────────────────────────┐
│ Backend (Node.js / Express)                                          │
│  API Layer:      /stocks /signals /regime /backtests /portfolio      │
│                  /news /ipos /filings /ai                            │
│  Services Layer: pipeline · data · portfolio · news · ipo · gemini   │
│  Quant Engine:   correlation · signals · regime · backtest           │
│                  portfolioWeights (ERC) · costs · projections        │
│                  ipoScoring · newsSentiment · filingsOverlay         │
├──────────────────────────────────────────────────────────────────────┤
│ Python Scrapers & Brain 2 ML Pipeline (backend/scrapers, backend/ml) │
│  Scrapers: scrape_nepse · scrape_news · scrape_ipo                   │
│            scrape_fundamentals · scrape_filings                      │
│  ML:       extract_features · sft_grpo_pipeline · generate_gold_sft  │
│            train_sft_colab · train_grpo_colab · colab_run_daily_...  │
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

- **NEPSE Daily Price Limits**: Date-aware circuit handling — $\pm 10\%$ before `2026-04-20`, upgraded to $\pm 15\%$ from `2026-04-20` onward (propagated through CSV return parsing and EWMA correlation down-weighting)
- **Transaction Costs**: Tiered NEPSE broker commission (`0.36%` down to `0.24%`, min Rs. 10), SEBON fee (`0.015%`), and DP charge (`Rs. 25`)
- **Dated Nepal Capital Gains Tax (CGT)** for resident individuals (and `10%` institutional):
  - Before `2026-07-17`: `7.5%` short-term ($\le 365$ days) / `5.0%` long-term ($> 365$ days)
  - `2026-07-17` to `2026-09-21`: `10.0%` short-term / `7.5%` long-term
  - From `2026-09-22` onward: `5.0%` short-term / `3.75%` long-term
- **Risk Controls**: Regime-gated exposure scaling, market trend gate, progressive drawdown shield, 10-day downside-vol crash switch, per-stock stop-loss, proportional no-trade deadband, and block-bootstrap confidence bands

### Portfolio Tools
| Tool | Description |
|------|-------------|
| **Optimal Holdings** | Target whole-share allocation from live ERC signal weights |
| **Cash Allocator** | Deploys fresh cash across top-N signals respecting concentration & sector caps |
| **Bridge Trades** | Rebalancing diff between uploaded holdings and model targets with NEPSE fees and CGT (supports optional `WACC` and `Holding Days` CSV columns, including comma-formatted values like `"1,200.50"`; explicitly flags `"CGT not included"` when cost basis is omitted) |

### Brain 2: Inkling-2-Mini SFT & Filings Intelligence
See [`backend/ml/README.md`](backend/ml/README.md) and the Colab notebook [`backend/ml/NEPSE_Inkling2_Mini_SFT_GRPO.ipynb`](backend/ml/NEPSE_Inkling2_Mini_SFT_GRPO.ipynb) for the full QLoRA SFT training and daily L4 inference workflow.

---

## Data Pipeline

| Scraper | Source | Output |
|---------|--------|--------|
| `scrape_nepse.py` | Merolagani API | `nepse_prices.csv`, `nepse_sectors.csv`, `nepse_turnover.csv`, `nepse_index.csv` |
| `scrape_news.py` | Google RSS, Merolagani, ShareSansar, NRB | `nepse_news.json` |
| `scrape_ipo.py` | Merolagani, NepseAlpha, SEBON | `ipo_data.json` |
| `scrape_fundamentals.py` | Merolagani company pages | `nepse_fundamentals.json` |
| `scrape_filings.py` | Merolagani JSON API announcements & NRB macro PDFs (`--backfill` supported) | `nepse_filings_raw.json`, `filings_history/`, `filings_pdfs/` |

---

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/stocks` | `GET` | Ticker universe with latest prices and signals |
| `/api/stocks/refresh` | `POST` | Trigger price & news scrape |
| `/api/stocks/:ticker/fundamentals` | `GET` | Live fundamentals for a ticker |
| `/api/signals` | `GET` | Ranked multi-factor signals with delta tracking |
| `/api/regime` | `GET` | Current regime, correlation matrix, terrain geometry |
| `/api/regime/history` | `GET` | Rolling regime history |
| `/api/backtests` | `POST` | Run the full quant pipeline |
| `/api/backtests/current` | `GET` | Latest cached pipeline result |
| `/api/backtests/current/risk-band` | `GET` | Block-bootstrap equity confidence band |
| `/api/portfolio/holdings` | `GET` | Current uploaded portfolio with live pricing |
| `/api/portfolio/upload` | `POST` | Upload portfolio CSV (supports optional `WACC`, `Holding Days`) |
| `/api/portfolio/optimal-holdings` | `GET` | Target whole-share allocation |
| `/api/portfolio/cash-allocation` | `POST` | Deploy fresh cash across top-N signals |
| `/api/portfolio/bridge-trades` | `GET` | Rebalancing trades with NEPSE fees & CGT |
| `/api/news` | `GET` | Scraped news feed & sentiment summary |
| `/api/filings` | `GET` | NRB macro regime & corporate filing catalysts |
| `/api/filings/refresh` | `POST` | Scrape filings and run feature extraction |
| `/api/ipos` | `GET` | IPO pipeline with composite 0–100 scores |
| `/api/ai/analyze` | `POST` | Gemini AI analyst query |

---

## Setup, Deployment & Verification

### Prerequisites
- Node.js 22+
- Python 3.11+ (`requests`, `pandas`, `beautifulsoup4`, `pypdf`, `pdfplumber`, `playwright`)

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
The root `.gcloudignore` and `package.json` (`npm start`) also support single-service **Google Cloud Run** (`--no-build --base-image=nodejs22`) deployments directly from the repository root.

### Running Tests & Checks
```bash
# Node quant & API regression tests (23 tests)
npm --prefix backend test

# Python ML parser, verifier & scraper regression tests (18 tests)
python3 -m unittest backend/tests/test_ml_and_scrapers.py -v

# SFT/GRPO pipeline self-test & syntax check
python3 backend/ml/sft_grpo_pipeline.py --self-test
python3 -m py_compile backend/ml/*.py backend/scrapers/*.py

# Frontend production build
npm --prefix frontend run build
```

### Known Limitations
- **Survivorship bias**: Historical backtests currently run on today's listed NEPSE universe (`scrape_nepse.py`); delisted/merged companies are not yet included in a point-in-time historical constituent table. Results are explicitly labeled as survivorship-biased in both the API and UI.
- **Execution assumptions**: Backtest trades execute at session close without T+2 settlement delay, slippage, or unsellable limit-down queues.