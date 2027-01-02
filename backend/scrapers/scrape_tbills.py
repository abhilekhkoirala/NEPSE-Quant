"""
Nepal 91-day T-bill auction rates (Public Debt Management Office)
=================================================================
Reads the auction result PDFs listed on pdmo.gov.np and adds any new 91-day
auctions to tbill_rates.json. Dates stay in the Nepali calendar, as published;
backend/src/quant/tbill.js converts them.

Saved rates are never changed or removed. If the site can't be read or a number
looks wrong, the file is left as it was and the exit code is 1. `checked_at`
moves only after a good read, so the site can show when rates were last checked.
"""

import io
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from urllib.parse import urljoin, urlsplit

import requests
from bs4 import BeautifulSoup
from pypdf import PdfReader

OUT = "tbill_rates.json"
RESULTS_PAGE = "https://pdmo.gov.np/category/t-bill-series/"
HEADERS = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"}
NPT = timezone(timedelta(hours=5, minutes=45))
MAX_PDFS = 2     # newest first. Each covers a Nepali fiscal year, so two bridge the change of year
MAX_RATE = 20.0  # % a year. The highest in the last five years was about 10.7
MAX_STEP = 4.0   # largest believable change between two auctions, in points

# "33 NPTB09101795 91 9/7/2083 12/9/2083 ... 0.2774 0.6695 0.7498": tenor, issue date
# (month first), maturity date, and at the end the lowest, average and highest rate.
# Rows for cancelled auctions have no rates and don't match.
ROW = re.compile(r"NPTB\d+\s+91\s+(\d{1,2})/(\d{1,2})/(20\d\d)\s+\d{1,2}/\d{1,2}/20\d\d\s.*?\s(\d+\.\d{4})\s+(\d+\.\d{4})\s+(\d+\.\d{4})\s*$")


def find_pdfs(html, base=RESULTS_PAGE):
    """PDF links in page order (newest first), on government addresses only."""
    links = [urljoin(base, a["href"].strip()) for a in BeautifulSoup(html, "html.parser").find_all("a", href=True)]
    ok = [u for u in links if urlsplit(u).path.lower().endswith(".pdf")
          and urlsplit(u).scheme == "https" and (urlsplit(u).hostname or "").endswith(".gov.np")]
    return list(dict.fromkeys(ok))


def parse_auctions(text):
    rows = []
    for line in text.splitlines():
        m = ROW.search(line)
        if m:
            month, day, year = (int(x) for x in m.groups()[:3])
            low, rate, high = (float(x) for x in m.groups()[3:])
            rows.append({"date_bs": f"{year}-{month:02d}-{day:02d}", "low": low, "rate": rate, "high": high})
    return rows


def merge(prev, auctions, now):
    """The saved file plus any newer auctions. Raises ValueError if the results don't add up."""
    known = prev["rates"]
    newest = known[-1]["date_bs"] if known else ""
    by_date = {}
    for a in auctions:
        by_date.setdefault(a["date_bs"], a)
    if not by_date or max(by_date) < newest:
        raise ValueError(f"no 91-day auction as new as the saved one ({newest or 'none'})")
    added = [by_date[d] for d in sorted(by_date) if d > newest]
    last = known[-1]["rate"] if known else None
    for a in added:
        if not 0 < a["low"] <= a["rate"] <= a["high"] <= MAX_RATE:
            raise ValueError(f"rates don't make sense: {a}")
        if last is not None and abs(a["rate"] - last) > MAX_STEP:
            raise ValueError(f"rate jumped from {last} to {a['rate']} on {a['date_bs']}")
        last = a["rate"]
    return {
        "checked_at": now.isoformat(timespec="seconds"),
        "source": RESULTS_PAGE,
        "rates": known + [{"date_bs": a["date_bs"], "rate": a["rate"]} for a in added],
    }


def load_previous(path=OUT):
    if not os.path.exists(path):
        return {"rates": []}
    with open(path, encoding="utf-8") as f:
        prev = json.load(f)
    if not isinstance(prev, dict) or not isinstance(prev.get("rates"), list):
        raise ValueError(f"{path} is damaged")
    return prev


def _get(url):
    r = requests.get(url, headers=HEADERS, timeout=30)
    r.raise_for_status()
    return r


def fetch_auctions():
    pdfs = find_pdfs(_get(RESULTS_PAGE).text)[:MAX_PDFS]
    if not pdfs:
        raise ValueError("no result PDFs listed")
    auctions = []
    for url in pdfs:
        reader = PdfReader(io.BytesIO(_get(url).content))
        auctions += parse_auctions("\n".join(page.extract_text() or "" for page in reader.pages))
    return auctions


def main():
    try:
        prev = load_previous()
        out = merge(prev, fetch_auctions(), datetime.now(NPT))
        tmp = f"{OUT}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(out, f, indent=2)
        os.replace(tmp, OUT)
    except Exception as e:
        print(f"[tbills] Not updated, keeping the last good rates: {e}")
        return 1
    last = out["rates"][-1]
    print(f"[tbills] {len(out['rates']) - len(prev['rates'])} new auctions. Latest 91-day rate: {last['rate']}% ({last['date_bs']} BS)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
