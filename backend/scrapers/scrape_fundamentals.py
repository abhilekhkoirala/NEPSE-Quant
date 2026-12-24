"""
NEPSE Fundamental Snapshot Scraper — Merolagani CompanyDetail
=============================================================
Scrapes live fundamental metrics (P/E, EPS, ROE, Book Value, P/B, Paid-up /
Market Cap) for every ordinary equity in nepse_sectors.csv.

Outputs:
  - nepse_fundamentals.json               (latest live snapshot)
  - fundamentals_history/YYYY-MM-DD.json  (append-only point-in-time archive)

Note: Live fundamentals are used ONLY as a live portfolio overlay — never
leaked backward into historical price backtests (zero lookahead bias).
"""

import csv
import json
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

import requests

SECTORS_FILE = "nepse_sectors.csv"
OUTPUT_FILE = "nepse_fundamentals.json"
HISTORY_DIR = "fundamentals_history"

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


def _extract_number(clean_html: str, *labels: str):
    for label in labels:
        pattern = re.compile(
            label + r"[\s\S]{0,800}?>\s*(?:Rs\.?\s*)?(-?[\d][\d,]*\.?\d*)\s*%?\s*<",
            re.IGNORECASE,
        )
        m = pattern.search(clean_html)
        if m:
            try:
                val = float(m.group(1).replace(",", ""))
                return val
            except ValueError:
                pass
    return None


def fetch_fundamentals(symbol: str) -> "dict | None":
    url = f"https://merolagani.com/CompanyDetail.aspx?symbol={symbol}"
    try:
        resp = _get_session().get(url, timeout=15)
        if not resp.ok:
            return None
        clean = resp.text.replace("&nbsp;", " ")
        price = _extract_number(clean, r"Market\s+Price")
        pe = _extract_number(clean, r"P/E\s+Ratio", r"PE\s+Ratio", r"Price\s+Earnings\s+Ratio")
        eps = _extract_number(clean, r"\bEPS\b", r"Earnings\s+Per\s+Share")
        roe = _extract_number(clean, r"Return\s+on\s+Equity", r"\bROE\b")
        pb = _extract_number(clean, r"P/B\s+Ratio", r"PB\s+Ratio", r"Price\s+to\s+Book")
        bv = _extract_number(clean, r"Book\s+Value")
        shares = _extract_number(clean, r"Shares\s+Outstanding", r"Listed\s+Shares")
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
        return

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

    now_iso = datetime.now(timezone.utc).isoformat()
    payload = {
        "scraped_at": now_iso,
        "count": len(items),
        "bySymbol": items,
    }
    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    os.makedirs(HISTORY_DIR, exist_ok=True)
    snap_path = os.path.join(HISTORY_DIR, f"{now_iso[:10]}.json")
    with open(snap_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False)

    print(f"  Saved {len(items)} fundamental profiles -> {OUTPUT_FILE} (+ {snap_path})")


if __name__ == "__main__":
    main()
