"""
NEPSE Corporate Filings, Notices & NRB Macro PDF Scraper
=========================================================
Stage 1A of the Inkling-2 Hybrid Architecture.

Collects real, point-in-time unstructured NEPSE documents:
  1. Merolagani Corporate Announcements (AGMs, bonus/cash dividends,
     right shares, promoter lock-in expiries, quarterly/annual reports).
  2. Nepal Rastra Bank (NRB) official Monetary Policy Reviews &
     Macroeconomic PDFs (downloads & extracts UTF-8 Devanagari/English
     text via pypdf, caching PDFs locally to avoid repeat downloads).

Outputs (written to current working directory, normally backend/data/):
  - nepse_filings_raw.json
  - filings_history/YYYY-MM-DD.json   (append-only point-in-time archive)
  - filings_pdfs/*.pdf                (cached official NRB PDFs)

Usage:
    cd backend/data && python3 ../scrapers/scrape_filings.py
"""

import csv
import hashlib
import io
import json
import os
import re
from datetime import datetime
from urllib.parse import urljoin

import requests
from bs4 import BeautifulSoup

try:
    from pypdf import PdfReader
    HAS_PYPDF = True
except ImportError:
    HAS_PYPDF = False

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

NRB_HOME_URL = "https://www.nrb.org.np/"
MEROLAGANI_ANNOUNCEMENTS_URL = "https://merolagani.com/AnnouncementList.aspx"
RAW_OUT = "nepse_filings_raw.json"
HISTORY_DIR = "filings_history"
PDF_CACHE_DIR = "filings_pdfs"
MAX_NRB_PDFS = 3
MAX_PDF_PAGES = 12


def load_ticker_aliases(sectors_csv: str = "nepse_sectors.csv"):
    """Build symbol set and normalized company-name -> symbol map from nepse_sectors.csv."""
    symbols = set()
    aliases = {}
    if not os.path.exists(sectors_csv):
        return symbols, aliases

    stop_suffixes = re.compile(
        r"\b(?:limited|ltd\.?|company|co\.?|nepal|nepal\s+ltd|bittiya\s+sanstha|"
        r"laghubitta|jalbidhyut|jalvidhyut|hydropower|bank|insurance)\b",
        re.IGNORECASE,
    )
    with open(sectors_csv, "r", encoding="utf-8") as f:
        for row in csv.DictReader(f):
            sym = (row.get("symbol") or "").strip().upper()
            name = (row.get("name") or "").strip()
            if not sym:
                continue
            symbols.add(sym)
            if name:
                norm_full = re.sub(r"\s+", " ", name.lower()).strip()
                if len(norm_full) >= 6:
                    aliases[norm_full] = sym
                # Also index without trailing "limited"/"ltd"
                short = re.sub(r"\b(?:limited|ltd\.?)\b", "", norm_full).strip(" ,.-")
                if len(short) >= 6:
                    aliases[short] = sym
                core = re.sub(r"\s+", " ", stop_suffixes.sub("", norm_full)).strip(" ,.-")
                if len(core) >= 8:
                    aliases.setdefault(core, sym)
    return symbols, aliases


def tag_tickers(text: str, symbols: set, aliases: dict) -> list:
    """Word-bounded ticker + longest-first company-name matcher (avoids nested
    name false positives like 'Nepal Life' matching inside 'Sun Nepal Life')."""
    found = set()
    upper = text.upper()
    for sym in symbols:
        if len(sym) >= 2 and re.search(r"\b" + re.escape(sym) + r"\b", upper):
            found.add(sym)
    remaining = re.sub(r"\s+", " ", text.lower())
    for alias, sym in sorted(aliases.items(), key=lambda kv: len(kv[0]), reverse=True):
        if len(alias) < 7:
            continue
        pat = r"(?<!\w)" + re.escape(alias) + r"(?!\w)"
        if re.search(pat, remaining):
            found.add(sym)
            remaining = re.sub(pat, " ", remaining)
    return sorted(found)


def scrape_merolagani_announcements(symbols: set, aliases: dict, max_items: int = 50) -> list:
    """Fetch recent corporate announcements from Merolagani AnnouncementList.aspx."""
    items = []
    seen_urls = set()
    try:
        resp = requests.get(MEROLAGANI_ANNOUNCEMENTS_URL, headers=HEADERS, timeout=20)
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        for block in soup.select(".media-body"):
            a_tag = block.find("a", href=True)
            title = " ".join(block.get_text(" ", strip=True).split())
            if not title or len(title) < 15:
                continue
            href = urljoin("https://merolagani.com/", a_tag["href"]) if a_tag else MEROLAGANI_ANNOUNCEMENTS_URL
            if href in seen_urls and href != MEROLAGANI_ANNOUNCEMENTS_URL:
                continue
            seen_urls.add(href)

            # Extract date if present inside small/span tags
            date_el = block.find("small") or block.find("span", class_=re.compile(r"date|time", re.I))
            date_str = date_el.get_text(" ", strip=True) if date_el else datetime.now().strftime("%Y-%m-%d")

            tickers = tag_tickers(title, symbols, aliases)
            doc_id = hashlib.sha1(f"{href}|{title[:120]}".encode("utf-8")).hexdigest()[:16]
            items.append({
                "id": doc_id,
                "source": "Merolagani",
                "doc_type": "corporate_announcement",
                "title": title[:300],
                "text": title,
                "url": href,
                "date": date_str,
                "tickers": tickers,
            })
            if len(items) >= max_items:
                break
    except Exception as e:
        print(f"  Warning: Merolagani announcements scrape failed: {e}")
    return items


def _extract_pdf_text(pdf_bytes: bytes, max_pages: int = MAX_PDF_PAGES) -> tuple:
    """Return (text, page_count) extracted via pypdf."""
    if not HAS_PYPDF:
        return "", 0
    try:
        reader = PdfReader(io.BytesIO(pdf_bytes))
        n_pages = len(reader.pages)
        chunks = []
        for page in reader.pages[:max_pages]:
            txt = page.extract_text() or ""
            if txt.strip():
                chunks.append(txt.strip())
        return "\n\n".join(chunks), n_pages
    except Exception as e:
        print(f"  Warning: PDF text extraction failed: {e}")
        return "", 0


def scrape_nrb_macro_documents() -> list:
    """Discover and parse recent NRB Monetary Policy & Macroeconomic PDFs."""
    docs = []
    os.makedirs(PDF_CACHE_DIR, exist_ok=True)
    try:
        resp = requests.get(NRB_HOME_URL, headers=HEADERS, timeout=20)
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")

        candidates = []
        seen_urls = set()
        for a in soup.find_all("a", href=True):
            href = urljoin(NRB_HOME_URL, a["href"].strip())
            title = " ".join(a.get_text(" ", strip=True).split())
            if not title or href in seen_urls:
                continue
            low_h = href.lower()
            low_t = title.lower()
            is_policy_pdf = low_h.endswith(".pdf") and any(
                k in low_h or k in low_t or k in title
                for k in ["monetary", "macro", "मौद्रिक", "directive", "circular", "economic"]
            )
            if is_policy_pdf:
                seen_urls.add(href)
                # Prioritize quarterly review & monetary policy over older notices
                priority = 0
                if "review" in low_h or "review" in low_t:
                    priority = 3
                elif "monetary" in low_h or "मौद्रिक" in title:
                    priority = 2
                else:
                    priority = 1
                candidates.append((priority, title, href))

        candidates.sort(key=lambda x: x[0], reverse=True)
        for _, title, href in candidates[:MAX_NRB_PDFS]:
            fname = os.path.basename(href.split("?")[0]) or f"nrb_{hashlib.md5(href.encode()).hexdigest()[:10]}.pdf"
            cache_path = os.path.join(PDF_CACHE_DIR, fname)
            pdf_bytes = None
            if os.path.exists(cache_path) and os.path.getsize(cache_path) > 1024:
                with open(cache_path, "rb") as f:
                    pdf_bytes = f.read()
            else:
                try:
                    pr = requests.get(href, headers=HEADERS, timeout=30)
                    pr.raise_for_status()
                    pdf_bytes = pr.content
                    with open(cache_path, "wb") as f:
                        f.write(pdf_bytes)
                except Exception as e:
                    print(f"  Warning: Could not download NRB PDF {href}: {e}")
                    continue

            text, n_pages = _extract_pdf_text(pdf_bytes)
            doc_id = hashlib.sha1(href.encode("utf-8")).hexdigest()[:16]
            docs.append({
                "id": doc_id,
                "source": "NRB",
                "doc_type": "nrb_monetary_policy",
                "title": title[:240],
                "url": href,
                "pdf_path": cache_path,
                "pages": n_pages,
                "date": datetime.now().strftime("%Y-%m-%d"),
                "text": text[:28000],  # bounded excerpt for LLM context & JSON storage
            })
            print(f"  Parsed NRB PDF: {fname} ({n_pages} pages, {len(text)} chars)")
    except Exception as e:
        print(f"  Warning: NRB macro discovery failed: {e}")
    return docs


def main():
    print("=" * 60)
    print("  NEPSE Filings & NRB Macro PDF Scraper")
    print(f"  Started: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}  |  pypdf={'yes' if HAS_PYPDF else 'no'}")
    print("=" * 60)

    symbols, aliases = load_ticker_aliases()
    print(f"  Loaded {len(symbols)} equity symbols ({len(aliases)} company-name aliases)")

    announcements = scrape_merolagani_announcements(symbols, aliases, max_items=50)
    tagged_cnt = sum(1 for a in announcements if a["tickers"])
    print(f"  Merolagani announcements: {len(announcements)} scraped ({tagged_cnt} ticker-tagged)")

    nrb_docs = scrape_nrb_macro_documents()
    print(f"  NRB macro/policy PDFs:    {len(nrb_docs)} parsed")

    today_str = datetime.now().strftime("%Y-%m-%d")
    payload = {
        "scraped_at": datetime.now().isoformat(),
        "date": today_str,
        "announcement_count": len(announcements),
        "nrb_doc_count": len(nrb_docs),
        "nrb_documents": nrb_docs,
        "announcements": announcements,
    }

    with open(RAW_OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    os.makedirs(HISTORY_DIR, exist_ok=True)
    hist_path = os.path.join(HISTORY_DIR, f"{today_str}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(f"\n  Saved: {RAW_OUT}")
    print(f"  Archived point-in-time snapshot: {hist_path}")
    print("=" * 60)


if __name__ == "__main__":
    main()
