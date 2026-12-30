"""
NEPSE Historical Price Scraper — Full Universe
===============================================
1. Fetches the full company list from Merolagani (~1630 tickers)
2. Scrapes daily closing prices for every ticker via the chart API
3. Filters to liquid stocks (>=400 trading days, >=45% coverage)
4. Saves nepse_prices.csv and nepse_sectors.csv for the NEPSEQuant app

Requirements:
    pip install requests pandas

Usage:
    python scrape_nepse.py

Output:
    nepse_prices.csv   (dates as rows, tickers as columns)
    nepse_sectors.csv  (ticker -> sector name mapping)
"""

import requests
import pandas as pd
import time
import sys
import re
import csv
import json
import os
from datetime import datetime, timedelta

try:
    from bs4 import BeautifulSoup
    HAS_BS4 = True
except ImportError:
    HAS_BS4 = False

# ── Liquidity filter settings ──────────────────────────────────────────────
MIN_TRADING_DAYS  = 400    # Must have at least this many days of raw data
MIN_COVERAGE_PCT  = 0.45   # Must have traded on ≥45% of available calendar days
MAX_STOCKS        = 300    # Cap at 300 most liquid stocks to keep CSV manageable
MAX_STALE_DAYS    = 45     # Exclude stocks whose last trade is older than this many calendar days
# A scrape below these limits is treated as an outage and the previous files are
# kept. Same limits as backend/src/data/validate.js.
MIN_UNIVERSE      = 150
MAX_UNIVERSE_DROP = 0.20
# ───────────────────────────────────────────────────────────────────────────

# ── News scraping settings ─────────────────────────────────────────────────
NEWS_MAX_ITEMS    = 60     # Max news items to keep in nepse_news.json
NEWS_LOOKBACK_DAYS = 14   # Only keep news from the last N days
NEWS_OUTPUT_FILE  = "nepse_news.json"

NEWS_SOURCES = [
    # ShareSansar — reliable NEPSE news aggregator
    "https://www.sharesansar.com/news",
    # NepseAlpha — NEPSE-specific analysis & news
    "https://nepsealpha.com/news",
]
# ───────────────────────────────────────────────────────────────────────────


def get_portfolio_tickers():
    tickers = set()
    try:
        with open("portfolio.csv", mode="r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                scrip = row["Scrip"].strip()
                if scrip and scrip != "Total :":
                    tickers.add(scrip)
    except Exception as e:
        print(f"  Warning: Could not read portfolio.csv: {e}")
    return tickers

PORTFOLIO_TICKERS = get_portfolio_tickers()
print(f"  Portfolio tickers loaded: {len(PORTFOLIO_TICKERS)}")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
    "Referer": "https://merolagani.com/",
}

# Rolling 6-year history window so CSV size and compute time stay bounded over time
LOOKBACK_YEARS = 6
RANGE_END   = int(datetime.now().timestamp()) + 86400
RANGE_START = int((datetime.now() - timedelta(days=365 * LOOKBACK_YEARS)).timestamp())

AUTOSUGGEST_URL = (
    "https://merolagani.com/handlers/AutoSuggestHandler.ashx?type=Company"
)

API_URL = (
    "https://merolagani.com/handlers/TechnicalChartHandler.ashx"
    "?type=get_advanced_chart"
    "&symbol={symbol}"
    "&resolution=1D"
    f"&rangeStartDate={RANGE_START}"
    f"&rangeEndDate={RANGE_END}"
    "&from=&isAdjust=1&currencyCode=NPR"
)

# ── Sector classification by keyword in company name ──────────────────────
SECTOR_RULES = [
    ("Mutual Fund",        ["mutual fund", "scheme"]),
    ("Development Bank",   ["development bank", "bikash bank", "bikas bank"]),
    ("Microfinance",       ["microfinance", "laghubitta"]),
    ("Life Insurance",     ["life insurance", "jeevan"]),
    ("Non-Life Insurance", ["insurance", "beema"]),
    ("Hydropower",         ["hydropower", "hydro", "jalvidhyut", "jalbidhyut", "pariyojana", "bijuli", "power", "energy", "electricity"]),
    ("Finance",            ["finance"]),
    ("Commercial Bank",    ["bank"]),
    ("Manufacturing",      ["brewery", "cement", "sugar", "flour", "dairy", "tobacco",
                            "lube", "spinning", "salt", "noodles", "bottlers", "manufacturing", "distillery"]),
    ("Hotels & Tourism",   ["hotel", "resort", "tourism"]),
    ("Trading",            ["trading", "trade"]),
    ("Infrastructure",     ["infrastructure", "infra", "telecom", "cable"]),
    ("Investment",         ["investment", "holdings", "capital"]),
]

# Class-A Commercial Banks whose legal names contain "Development Bank" etc.
SECTOR_OVERRIDES = {
    "ADBL": "Commercial Bank",
}

INDEX_SYMBOLS = {
    "NEPSE", "SENSITIVE", "FLOAT", "SENFLOAT",
    "BANKING", "DEVBANK", "FINANCE", "HOTELS", "HYDRO", "HYDROPOWER",
    "INVESTMENT", "LIFEINSU", "MANUFAC", "MICROFIN", "MUTUAL", "NONLIFE",
    "OTHERS", "TRADING",
}

_NON_EQUITY_NAME_RE = re.compile(
    r"\b(?:fund|closed[\s-]*end|open[\s-]*end|scheme|yojana|"
    r"debenture|bond|promot[eo]r|preference|stock\s+exchange|sub[\s-]*index|index)\b",
    re.IGNORECASE,
)
_DEBENTURE_SYM_RE = re.compile(r"^[A-Z]{1,6}D?\d{2,4}[A-Z]?$")


def is_ordinary_equity(symbol: str, name: str) -> bool:
    """Return True only for ordinary tradeable NEPSE equities (exclude indices,
    debentures/bonds, promoter/promotor shares, preference shares, and mutual funds).
    Note (C8): Merolagani's live listing omits historical delisted/merged companies,
    so backtest results on this scraped universe carry survivorship bias."""
    sym = symbol.upper().strip()
    if sym in INDEX_SYMBOLS:
        return False
    if sym.endswith("PO") or _DEBENTURE_SYM_RE.match(sym):
        return False
    if _NON_EQUITY_NAME_RE.search(name or ""):
        return False
    return True


def classify_sector(name: str, symbol: str = "") -> str:
    sym = symbol.upper().strip()
    if sym in SECTOR_OVERRIDES:
        return SECTOR_OVERRIDES[sym]
    n = name.lower()
    for sector, keywords in SECTOR_RULES:
        if any(k in n for k in keywords):
            return sector
    return "Other"


def fetch_all_tickers() -> "list[dict]":
    """
    Returns a list of ordinary-equity dicts: [{symbol, name, sector}, ...]
    """
    print("  Fetching full company list from Merolagani...", end="", flush=True)
    resp = requests.get(AUTOSUGGEST_URL, headers=HEADERS, timeout=20)
    resp.raise_for_status()
    raw = resp.json()

    companies = []
    excluded = []
    for item in raw:
        # Format: "ADBL (Agriculture Development Bank Limited)"
        text = list(item.values())[0] if isinstance(item, dict) else str(item)
        match = re.match(r"^([A-Z0-9]+)\s*\((.+)\)$", text.strip())
        if match:
            symbol = match.group(1).strip()
            name   = match.group(2).strip()
            if not is_ordinary_equity(symbol, name) and symbol not in PORTFOLIO_TICKERS:
                excluded.append(f"{symbol} ({name})")
                continue
            sector = classify_sector(name, symbol)
            companies.append({"symbol": symbol, "name": name, "sector": sector})

    print(f" {len(companies)} ordinary equities found ({len(excluded)} non-equities excluded)")
    if excluded:
        sample = ", ".join(excluded[:10])
        print(f"  Excluded sample: {sample}" + (" ..." if len(excluded) > 10 else ""))
    return companies


from concurrent.futures import ThreadPoolExecutor, as_completed
import threading

_TLS = threading.local()

def _get_session() -> requests.Session:
    sess = getattr(_TLS, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update(HEADERS)
        _TLS.session = sess
    return sess


def session_dates(timestamps) -> pd.DatetimeIndex:
    """Trading day of each chart timestamp.

    Merolagani stamps a session at 20:45 UTC of that same day (the 15:00 Nepal
    close with the +5:45 offset added instead of subtracted), so the UTC calendar
    date is the session date. Converting to Nepal time lands on the next day.
    """
    return pd.to_datetime(timestamps, unit="s", utc=True).normalize().tz_localize(None)


def has_late_dates(index, lookback: int = 60) -> bool:
    """NEPSE never trades on Saturday, so several recent Saturdays mean the chart
    timestamps changed meaning and every date is off by one."""
    return int(sum(1 for d in index[-lookback:] if d.dayofweek == 5)) >= 3


def scrape_ticker_ohlcv(symbol: str, attempts: int = 2) -> "tuple[pd.Series, pd.Series]":
    """
    Fetches daily closing prices AND daily NPR turnover (close * volume) from
    Merolagani chart API in a single request.
    Returns (close_series, turnover_series) with normalized date index.
    """
    url = API_URL.format(symbol=symbol)

    data = None
    for attempt in range(1, attempts + 1):
        try:
            resp = _get_session().get(url, timeout=20)
            resp.raise_for_status()
            data = resp.json()
            break
        except Exception:
            if attempt < attempts:
                time.sleep(1.5 * attempt)
    if not isinstance(data, dict):
        empty = pd.Series(dtype=float, name=symbol)
        return empty, empty

    timestamps = data.get("t", [])
    closes     = data.get("c", [])
    volumes    = data.get("v", [])

    if not timestamps or not closes:
        empty = pd.Series(dtype=float, name=symbol)
        return empty, empty

    dates = session_dates(timestamps)
    close_s = pd.Series(closes, index=dates, name=symbol, dtype=float)
    close_s = close_s[~close_s.index.duplicated(keep="last")].sort_index()

    if volumes and len(volumes) == len(closes):
        turn_vals = [float(c) * float(v) if (c is not None and v is not None) else 0.0 for c, v in zip(closes, volumes)]
        turn_s = pd.Series(turn_vals, index=dates, name=symbol, dtype=float)
        turn_s = turn_s[~turn_s.index.duplicated(keep="last")].sort_index()
    else:
        turn_s = pd.Series(0.0, index=close_s.index, name=symbol, dtype=float)

    return close_s, turn_s


def scrape_ticker(symbol: str) -> pd.Series:
    close_s, _ = scrape_ticker_ohlcv(symbol)
    return close_s


def is_liquid(series: pd.Series) -> bool:
    """Returns True if the stock meets the minimum liquidity requirements."""
    if len(series) < MIN_TRADING_DAYS:
        return False
    # Coverage = raw trading days / total calendar days in range
    total_days = (series.index[-1] - series.index[0]).days
    if total_days == 0:
        return False
    coverage = len(series) / total_days
    return coverage >= MIN_COVERAGE_PCT


def is_active(series: pd.Series) -> bool:
    """Returns True if the stock has traded recently (not closed/delisted/halted).
    A stock is considered closed if its last data point is older than MAX_STALE_DAYS."""
    if series.empty:
        return False
    days_since_last_trade = (pd.Timestamp.now() - series.index[-1]).days
    return days_since_last_trade <= MAX_STALE_DAYS


def scrape_news(tickers: "list[str]") -> "list[dict]":
    """
    Scrapes recent NEPSE market news from ShareSansar and NepseAlpha.
    Returns a list of news dicts:
        { title, url, date, source, tickers_mentioned, sentiment_hint }

    Requires: pip install beautifulsoup4
    If bs4 is missing, returns an empty list with a warning.
    """
    if not HAS_BS4:
        print("  ⚠  beautifulsoup4 not installed — skipping news scrape.")
        print("      Run: pip install beautifulsoup4")
        return []

    ticker_set = set(tickers)
    cutoff     = datetime.now() - timedelta(days=NEWS_LOOKBACK_DAYS)
    all_items  = []

    # ── Source 1: ShareSansar ──────────────────────────────────────────────
    try:
        print("  Fetching news from ShareSansar…", end="", flush=True)
        resp = requests.get(NEWS_SOURCES[0], headers=HEADERS, timeout=20)
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")

        # ShareSansar wraps each story in <div class="featured-news-list">
        # or <div class="media"> blocks — try both selectors
        blocks = (
            soup.select("div.featured-news-list") or
            soup.select("div.media") or
            soup.select("article")
        )
        for block in blocks[:NEWS_MAX_ITEMS]:
            a_tag   = block.find("a", href=True)
            if not a_tag:
                continue
            title   = a_tag.get_text(strip=True)
            href    = a_tag["href"]
            link    = href if href.startswith("http") else "https://www.sharesansar.com" + href

            # Date: look for a <span> or <time> near the block
            date_el = block.find("time") or block.find("span", class_=re.compile(r"date|time|ago", re.I))
            date_str = date_el.get_text(strip=True) if date_el else ""

            # Tag tickers explicitly mentioned in the headline
            title_upper     = title.upper()
            mentioned       = sorted({t for t in ticker_set if re.search(r'\b' + re.escape(t) + r'\b', title_upper)})

            # Lightweight sentiment hint from keywords
            sentiment = _sentiment_hint(title)

            all_items.append({
                "title":             title,
                "url":               link,
                "date":              date_str,
                "source":            "ShareSansar",
                "tickers_mentioned": mentioned,
                "sentiment_hint":    sentiment,
            })

        print(f" {len(all_items)} items")
    except Exception as e:
        print(f" FAILED ({e})")

    # ── Source 2: NepseAlpha ───────────────────────────────────────────────
    try:
        print("  Fetching news from NepseAlpha…", end="", flush=True)
        resp2 = requests.get(NEWS_SOURCES[1], headers=HEADERS, timeout=20)
        resp2.raise_for_status()
        soup2 = BeautifulSoup(resp2.text, "html.parser")

        blocks2 = (
            soup2.select("div.news-item") or
            soup2.select("article") or
            soup2.select("div.card")
        )
        before = len(all_items)
        for block in blocks2[:NEWS_MAX_ITEMS]:
            a_tag = block.find("a", href=True)
            if not a_tag:
                continue
            title   = a_tag.get_text(strip=True)
            if not title or len(title) < 10:
                continue
            href    = a_tag["href"]
            link    = href if href.startswith("http") else "https://nepsealpha.com" + href

            date_el  = block.find("time") or block.find("span", class_=re.compile(r"date|time|ago", re.I))
            date_str = date_el.get_text(strip=True) if date_el else ""

            title_upper = title.upper()
            mentioned   = sorted({t for t in ticker_set if re.search(r'\b' + re.escape(t) + r'\b', title_upper)})
            sentiment   = _sentiment_hint(title)

            all_items.append({
                "title":             title,
                "url":               link,
                "date":              date_str,
                "source":            "NepseAlpha",
                "tickers_mentioned": mentioned,
                "sentiment_hint":    sentiment,
            })

        print(f" {len(all_items) - before} items")
    except Exception as e:
        print(f" FAILED ({e})")

    # Deduplicate by title prefix (first 60 chars)
    seen, deduped = set(), []
    for item in all_items:
        key = item["title"][:60].lower().strip()
        if key not in seen:
            seen.add(key)
            deduped.append(item)

    # Trim to max
    result = deduped[:NEWS_MAX_ITEMS]
    print(f"  Total unique news items: {len(result)}")
    return result


def _sentiment_hint(title: str) -> str:
    """
    Returns 'positive', 'negative', or 'neutral' based on keyword scan.
    This is purely lexical — NOT a true NLP model.
    The AI analysis layer should apply proper contextual reasoning.
    """
    words = set(re.findall(r"[a-z]+", title.lower()))
    pos_kw = {"surge", "rally", "gain", "profit", "dividend", "bonus", "growth",
              "record", "bullish", "rise", "soar", "increase", "expand", "upgrade",
              "buyback", "strong", "beat", "recover", "ipo", "fpo", "approved"}
    neg_kw = {"fall", "drop", "loss", "decline", "bearish", "crash", "default",
              "suspend", "halt", "delist", "probe", "fraud", "risk",
              "penalty", "fine", "miss", "warn", "debt"}
    score = len(words & pos_kw) - len(words & neg_kw)
    if score > 0:   return "positive"
    if score < 0:   return "negative"
    return "neutral"


def liquidity_score(series: pd.Series) -> float:
    """Higher score = longer history & higher non-zero trading-day coverage."""
    if series.empty:
        return 0.0
    total_days = max(1, (series.index[-1] - series.index[0]).days)
    coverage = len(series) / total_days
    nonzero_moves = int((series.pct_change().abs() > 1e-7).sum())
    return nonzero_moves * coverage


def drop_holiday_rows(df: pd.DataFrame, min_moved_ratio: float = 0.10) -> pd.DataFrame:
    """Drop weekend/holiday/phantom rows where fewer than `min_moved_ratio` of
    listed stocks experienced any price change (always preserves the first row)."""
    if len(df) <= 2:
        return df
    listed = df.notna().sum(axis=1)
    moved = (df.diff().abs() > 1e-7).sum(axis=1)
    keep = (moved / listed.clip(lower=1)) >= min_moved_ratio
    keep.iloc[0] = True
    dropped = int((~keep).sum())
    if dropped > 0:
        print(f"  Dropped {dropped} holiday/phantom zero-move date rows (<{min_moved_ratio*100:.0f}% stocks moved)")
    return df.loc[keep]


def previous_tickers(path: str = "nepse_prices.csv") -> list:
    """Ticker columns of the last good price file ([] when there is none)."""
    try:
        with open(path, encoding="utf-8") as f:
            return [h.strip() for h in f.readline().rstrip("\r\n").split(",")[1:] if h.strip()]
    except OSError:
        return []


def find_scrape_problems(prices: pd.DataFrame, index_series: pd.Series, prev_tickers: list) -> list:
    """Reasons this scrape must not replace the previous files ([] when it is good)."""
    problems = []
    n = len(prices.columns)
    if n < MIN_UNIVERSE:
        problems.append(f"only {n} stocks scraped (need {MIN_UNIVERSE})")
    if prev_tickers and n < len(prev_tickers) * (1 - MAX_UNIVERSE_DROP):
        problems.append(f"{n} stocks scraped, down from {len(prev_tickers)} in the previous file")
    if has_late_dates(prices.index):
        problems.append("recent price dates fall on Saturdays, so the dates are off by one")
    if index_series.empty:
        problems.append("the NEPSE index could not be fetched")
    elif len(prices) and index_series.index[-1] != prices.index[-1]:
        problems.append(
            f"the NEPSE index ends {index_series.index[-1].date()} but prices end {prices.index[-1].date()}"
        )
    return problems


def write_together(files: "dict[str, str]") -> None:
    """Write every file to a temporary name first, then swap them all in."""
    for path, text in files.items():
        with open(path + ".tmp", "w", encoding="utf-8", newline="") as f:
            f.write(text)
    for path in files:
        os.replace(path + ".tmp", path)


def main():
    print("=" * 60)
    print("  NEPSE Full-Universe Scraper — Merolagani Chart API")
    print(f"  Min days: {MIN_TRADING_DAYS}  |  Min coverage: {MIN_COVERAGE_PCT*100:.0f}%  |  Max stocks: {MAX_STOCKS}  |  Lookback: {LOOKBACK_YEARS}y")
    print(f"  Started: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}")
    print("=" * 60)

    # Step 1: Get ordinary-equity tickers
    companies = fetch_all_tickers()

    # Step 2: Scrape each ticker (prices + NPR turnover) and rank by liquidity
    portfolio_entries = []  # (close_s, turn_s, co)
    liquid_candidates = []  # (score, close_s, turn_s, co)
    illiquid    = 0
    failed      = 0
    total       = len(companies)

    portfolio_cos = [c for c in companies if c["symbol"] in PORTFOLIO_TICKERS]
    other_cos     = [c for c in companies if c["symbol"] not in PORTFOLIO_TICKERS]
    ordered_companies = portfolio_cos + other_cos

    def _fetch_one(co):
        symbol = co["symbol"]
        close_s, turn_s = scrape_ticker_ohlcv(symbol)
        time.sleep(0.08)
        return co, close_s, turn_s

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_fetch_one, co) for co in ordered_companies]
        for i, fut in enumerate(as_completed(futures), 1):
            try:
                co, close_s, turn_s = fut.result()
                symbol = co["symbol"]
                is_portfolio = symbol in PORTFOLIO_TICKERS
                if close_s.empty:
                    failed += 1
                elif not is_portfolio and not is_active(close_s):
                    illiquid += 1
                elif not is_portfolio and not is_liquid(close_s):
                    illiquid += 1
                else:
                    if is_portfolio:
                        portfolio_entries.append((close_s, turn_s, co))
                    else:
                        liquid_candidates.append((liquidity_score(close_s), close_s, turn_s, co))
                if i % 100 == 0 or i == total:
                    print(f"  [{i:4d}/{total}] liquid={len(liquid_candidates)} forced={len(portfolio_entries)} skipped={illiquid} failed={failed}", flush=True)
            except Exception as e:
                print(f"  ERROR: {e}", flush=True)
                failed += 1

    # Retain all forced portfolio holdings + the top liquid stocks up to MAX_STOCKS
    liquid_candidates.sort(key=lambda item: item[0], reverse=True)
    slots_left = max(0, MAX_STOCKS - len(portfolio_entries))
    selected = portfolio_entries + [(c, t, co) for _, c, t, co in liquid_candidates[:slots_left]]
    all_series  = [c for c, _, _ in selected]
    all_turns   = [t for _, t, _ in selected]
    liquid_meta = [co for _, _, co in selected]

    if not all_series:
        print("\nNo liquid stocks found. Check your internet connection.")
        sys.exit(1)

    # Step 3: Build DataFrames (forward-fill only after first trade date; never backfill pre-IPO)
    df = pd.concat(all_series, axis=1, sort=True).sort_index().ffill().dropna(how="all")
    df = drop_holiday_rows(df, min_moved_ratio=0.10)

    turn_df = pd.concat(all_turns, axis=1, sort=True).sort_index().reindex(df.index).fillna(0.0)

    # Step 4: Fetch the true NEPSE index benchmark
    nepse_idx, _ = scrape_ticker_ohlcv("NEPSE", attempts=4)

    # Step 5: Refuse a partial scrape. Missing stocks would look like delistings to
    # the paper ledger, and an index that lags the prices would record 0% returns.
    problems = find_scrape_problems(df, nepse_idx, previous_tickers())
    if problems:
        print("\n  ERROR: incomplete scrape, keeping the previous files untouched:")
        for p in problems:
            print(f"    - {p}")
        sys.exit(1)

    # Step 6: Save the four market files together
    prices_path, turnover_path = "nepse_prices.csv", "nepse_turnover.csv"
    sectors_path, index_path = "nepse_sectors.csv", "nepse_index.csv"
    df.index.name = "Date"
    turn_df.index.name = "Date"
    idx_df = nepse_idx.rename("NEPSE").to_frame()
    idx_df.index.name = "Date"
    sector_df = pd.DataFrame(liquid_meta)[["symbol", "name", "sector"]]
    write_together({
        prices_path: df.to_csv(),
        turnover_path: turn_df.to_csv(),
        sectors_path: sector_df.to_csv(index=False),
        index_path: idx_df.to_csv(),
    })

    print("\n" + "=" * 60)
    print(f"  Done!")
    print(f"  Liquid equities:  {len(all_series)}")
    print(f"  Illiquid skipped: {illiquid}")
    print(f"  Failed/no data:   {failed}")
    print(f"  Trading days:     {len(df)}")
    print(f"  Date range:       {df.index[0].date()} → {df.index[-1].date()}")
    print(f"\n  Saved: {prices_path}")
    print(f"  Saved: {turnover_path}")
    print(f"  Saved: {sectors_path}")
    print(f"  Saved: {index_path}  ({len(idx_df)} index trading days)")

    # Step 7: Scrape and save news
    print("\n" + "=" * 60)
    print("  Scraping NEPSE market news…")
    all_symbols = [c["symbol"] for c in liquid_meta]
    news = scrape_news(all_symbols)
    if not news:
        print(f"  No news scraped, keeping the previous {NEWS_OUTPUT_FILE}")
        print("=" * 60)
        return
    news_meta = {
        "scraped_at": datetime.now().isoformat(),
        "item_count": len(news),
        "items": news,
    }
    with open(NEWS_OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump(news_meta, f, ensure_ascii=False, indent=2)
    print(f"  Saved: {NEWS_OUTPUT_FILE}  ({len(news)} items)")
    print("=" * 60)


if __name__ == "__main__":
    main()