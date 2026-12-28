"""
NEPSE Fundamental Snapshot Scraper — Merolagani CompanyDetail
=============================================================
Scrapes live fundamental metrics (P/E, EPS, ROE, Book Value, P/B, Paid-up /
Market Cap) for every ordinary equity in nepse_sectors.csv.

Safety guarantees:
  - M16: Parses table rows (`<tr><th>...</th><td>...</td></tr>`) via BeautifulSoup
    so a blank cell returns None instead of bleeding into the next metric's value,
    and cross-checks `P/E * EPS ≈ Price`.
  - M11: Never overwrites last good `nepse_fundamentals.json` on failure; exits
    non-zero if fewer than `MIN_PROFILES` are scraped.
"""

import csv
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone, timedelta

import requests
from bs4 import BeautifulSoup

SECTORS_FILE = "nepse_sectors.csv"
OUTPUT_FILE = "nepse_fundamentals.json"
HISTORY_DIR = "fundamentals_history"
MIN_PROFILES = 10
NPT_TZ = timezone(timedelta(hours=5, minutes=45))

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

_TLS = threading.local()


def _get_session() -> requests.Session:
    sess = getattr(_TLS, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update(HEADERS)
        _TLS.session = sess
    return sess


def _parse_cell_number(text: str) -> "float | None":
    """Parse the first numeric value strictly inside a single table cell.
    Returns None for blank cells, dashes, 'N/A', etc. (M16)."""
    if not text:
        return None
    s = text.replace("&nbsp;", " ").strip()
    if not s or s in ("-", "--", "N/A", "NA", "n/a"):
        return None
    m = re.search(r"(?:Rs\.?\s*)?(-?\d[\d,]*(?:\.\d+)?)", s, re.IGNORECASE)
    if not m:
        return None
    try:
        return float(m.group(1).replace(",", ""))
    except ValueError:
        return None


def parse_fundamentals_html(symbol: str, html: str) -> "dict | None":
    """Row-scoped HTML table parser for Merolagani CompanyDetail (M16)."""
    if not html:
        return None
    soup = BeautifulSoup(html, "html.parser")
    rows = []
    for tr in soup.find_all("tr"):
        th = tr.find("th")
        td = tr.find("td")
        if th and td:
            label = " ".join(th.get_text(" ", strip=True).split())
            val_txt = " ".join(td.get_text(" ", strip=True).split())
            rows.append((label, val_txt))

    def lookup(*patterns: str) -> "float | None":
        for pat in patterns:
            rx = re.compile(pat, re.IGNORECASE)
            for label, val_txt in rows:
                if rx.search(label):
                    return _parse_cell_number(val_txt)
        return None

    price = lookup(r"\bMarket\s+Price\b")
    pe = lookup(r"\bP/E\s+Ratio\b", r"\bPE\s+Ratio\b", r"\bPrice\s+Earnings\b")
    eps = lookup(r"\bEPS\b", r"\bEarnings\s+Per\s+Share\b")
    roe = lookup(r"\bReturn\s+on\s+Equity\b", r"\bROE\b")
    pb = lookup(r"\bP/B\s+Ratio\b", r"\bPB\s+Ratio\b", r"\bPrice\s+to\s+Book\b")
    bv = lookup(r"\bBook\s+Value\b")
    shares = lookup(r"\bShares\s+Outstanding\b", r"\bListed\s+Shares\b")

    # M16 consistency check: P/E * EPS should approximate Market Price
    if price and pe and eps and price > 0 and pe > 0 and eps > 0:
        implied = pe * eps
        if abs(implied - price) / price > 0.35:
            # Drop suspicious P/E rather than poisoning downstream fundamentals/GRPO prompts
            pe = None

    mcap = (price * shares) if (price and shares and price > 0 and shares > 0) else None
    if pb is None and price and bv and bv > 0:
        pb = round(price / bv, 2)
    if price is None and pe is None and roe is None and eps is None:
        return None
    return {
        "symbol": symbol,
        "price": price,
        "pe": pe,
        "eps": eps,
        "roe": roe,
        "pb": pb,
        "bookValue": bv,
        "sharesOutstanding": shares,
        "marketCap": mcap,
    }


def fetch_fundamentals(symbol: str) -> "dict | None":
    url = f"https://merolagani.com/CompanyDetail.aspx?symbol={symbol}"
    try:
        resp = _get_session().get(url, timeout=15)
        if not resp.ok:
            return None
        return parse_fundamentals_html(symbol, resp.text)
    except Exception:
        return None


def load_symbols() -> "list[str]":
    symbols = []
    if not os.path.exists(SECTORS_FILE):
        return symbols
    with open(SECTORS_FILE, encoding="utf-8") as f:
        for row in csv.DictReader(f):
            sym = (row.get("symbol") or "").strip().upper()
            if sym:
                symbols.append(sym)
    return symbols


def main():
    symbols = load_symbols()
    if not symbols:
        print(f"[fundamentals] No symbols found in {SECTORS_FILE} — run scrape_nepse.py first.")
        sys.exit(1)

    print("=" * 60)
    print(f"  NEPSE Fundamentals Scraper — {len(symbols)} symbols")
    print("=" * 60)

    def _work(sym):
        res = fetch_fundamentals(sym)
        time.sleep(0.08)
        return sym, res

    items = {}
    ok = 0
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(_work, s) for s in symbols]
        for idx, fut in enumerate(as_completed(futs), 1):
            sym, data = fut.result()
            if data:
                items[sym] = data
                ok += 1
            if idx % 50 == 0 or idx == len(symbols):
                print(f"  [{idx:3d}/{len(symbols)}] parsed={ok}", flush=True)

    # M11: Preserve last good file and exit non-zero on scrape failure
    if len(items) < min(MIN_PROFILES, len(symbols)):
        print(f"  ERROR: Only {len(items)} fundamental profiles parsed. Keeping previous {OUTPUT_FILE} untouched.")
        sys.exit(1)

    now_npt = datetime.now(NPT_TZ)
    payload = {
        "scraped_at": now_npt.isoformat(),
        "count": len(items),
        "bySymbol": items,
    }
    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    os.makedirs(HISTORY_DIR, exist_ok=True)
    snap_path = os.path.join(HISTORY_DIR, f"{now_npt.strftime('%Y-%m-%d_%H%M%S')}.json")
    with open(snap_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)

    print(f"  Saved {len(items)} fundamental profiles -> {OUTPUT_FILE} (+ {snap_path})")


if __name__ == "__main__":
    main()
