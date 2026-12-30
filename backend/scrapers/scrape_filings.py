"""
NEPSE Corporate Filings, Notices & NRB Macro PDF Scraper
=========================================================
Stage 1A of the Inkling-2 Hybrid Architecture.

Collects real, point-in-time unstructured NEPSE documents:
  1. Merolagani Corporate Announcements (AGMs, bonus/cash dividends,
     right shares, promoter lock-in expiries, quarterly/annual reports).
  2. Nepal Rastra Bank (NRB) official Monetary Policy Reviews &
     Macroeconomic PDFs (downloads & validates `%PDF` magic bytes + non-empty
     pypdf extraction BEFORE caching to disk — M12).

Safety guarantees:
  - M9: Matches ticker symbols ONLY in original uppercase (never uppercases prose),
    and matches full company names longest-first consuming matched spans.
  - M10: Records `published_at` (null if unknown) and `first_seen_at` (Nepal Time)
    separately, and archives unique timestamped history files.
  - M11: Never overwrites good data with an empty payload on network failure;
    exits non-zero when all sources fail.
"""

import argparse
import csv
import hashlib
import io
import json
import os
import re
import sys
from datetime import datetime, timezone, timedelta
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

NPT_TZ = timezone(timedelta(hours=5, minutes=45))
NRB_HOME_URL = "https://www.nrb.org.np/"
NRB_MONETARY_ARCHIVE_URL = "https://www.nrb.org.np/category/monetary-policy/"
MEROLAGANI_ANNOUNCEMENTS_URL = "https://merolagani.com/AnnouncementList.aspx"
MEROLAGANI_ANNOUNCEMENTS_API = "https://merolagani.com/handlers/webrequesthandler.ashx"
RAW_OUT = "nepse_filings_raw.json"
HISTORY_DIR = "filings_history"
PDF_CACHE_DIR = "filings_pdfs"
MAX_NRB_PDFS = 4
MAX_PDF_PAGES = 12


def load_ticker_aliases(sectors_csv: str = "nepse_sectors.csv"):
    """Build symbol set and normalized full company-name -> symbol map from nepse_sectors.csv.
    Does NOT strip sector nouns like 'bank'/'insurance' into ambiguous single words (M9)."""
    symbols = set()
    aliases = {}
    if not os.path.exists(sectors_csv):
        return symbols, aliases

    legal_suffix = re.compile(r"\b(?:limited|ltd\.?|company|co\.?)\b", re.IGNORECASE)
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
                short = re.sub(r"\s+", " ", legal_suffix.sub("", norm_full)).strip(" ,.-")
                if len(short) >= 6:
                    aliases[short] = sym
    return symbols, aliases


def tag_tickers(text: str, symbols: set, aliases: dict) -> list:
    """Case-sensitive ticker + longest-first full company-name matcher (M9).

    - Ticker symbols are matched ONLY against original uppercase tokens in `text`
      so lowercase English words like 'upper' or 'shine' never trigger `UPPER`/`SHINE`.
    - Company names are matched longest-first and consumed from the working string
      so 'Sun Nepal Life Insurance' cannot also tag `NLIC` and 'Himalayan Life
      Insurance' cannot tag `HBL`.
    """
    if not text:
        return []
    found = set()

    # 1. Exact original-case uppercase ticker symbols
    for sym in symbols:
        if len(sym) >= 2 and re.search(r"\b" + re.escape(sym) + r"\b", text):
            found.add(sym)

    # 2. Longest-first full company names consuming matched spans
    remaining = re.sub(r"\s+", " ", text.lower())
    for alias, sym in sorted(aliases.items(), key=lambda kv: len(kv[0]), reverse=True):
        if len(alias) < 6:
            continue
        pat = r"(?<!\w)" + re.escape(alias) + r"(?!\w)"
        if re.search(pat, remaining):
            found.add(sym)
            remaining = re.sub(pat, " ", remaining)
    return sorted(found)


def _extract_iso_date(text: str, max_date: "str | None" = None) -> "str | None":
    """Extract an ISO YYYY-MM-DD date from text (R4/S5).

    Supports ISO, slash, and English month-name dates including 'Sept 22, 2026'.
    When `max_date` (YYYY-MM-DD) is supplied, dates strictly after `max_date`
    (such as future AGM/event dates in titles) are ignored.
    """
    if not text:
        return None
    # S5: Normalize 'Sept.'/'Sept' and dotted 3-letter month abbreviations for strptime
    norm = re.sub(r"\bSept\.?(?=\s)", "Sep", text, flags=re.IGNORECASE)
    norm = re.sub(r"\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\.(?=\s)", r"\1", norm, flags=re.IGNORECASE)

    def _accept(iso_str: str) -> "str | None":
        if max_date and iso_str > max_date:
            return None
        return iso_str

    # No \b after the day: Merolagani sends "2026-12-30T00:00:00" and "0T" has no word boundary
    for m in re.finditer(r"(?<!\d)(20\d{2}-\d{2}-\d{2})(?!\d)", norm):
        try:
            datetime.strptime(m.group(1), "%Y-%m-%d")
        except ValueError:
            continue
        cand = _accept(m.group(1))
        if cand:
            return cand
    for m2 in re.finditer(r"\b(20\d{2})/(\d{1,2})/(\d{1,2})\b", norm):
        try:
            iso = datetime(int(m2.group(1)), int(m2.group(2)), int(m2.group(3))).strftime("%Y-%m-%d")
        except ValueError:
            continue
        cand = _accept(iso)
        if cand:
            return cand
    # R4/S5: Handle English text dates like "Dec 27, 2026", "Sept 22, 2026", "27 Dec 2026"
    for pat, fmts in [
        (r"\b([A-Za-z]{3,9}\s+\d{1,2},?\s+20\d{2})\b", ("%b %d, %Y", "%B %d, %Y", "%b %d %Y", "%B %d %Y")),
        (r"\b(\d{1,2}\s+[A-Za-z]{3,9}\s+20\d{2})\b", ("%d %b %Y", "%d %B %Y")),
    ]:
        for mt in re.finditer(pat, norm):
            raw_d = re.sub(r"\s+", " ", mt.group(1).strip())
            for fmt in fmts:
                try:
                    iso = datetime.strptime(raw_d, fmt).strftime("%Y-%m-%d")
                except ValueError:
                    continue
                cand = _accept(iso)
                if cand:
                    return cand
    return None


def scrape_merolagani_announcements(
    symbols: set,
    aliases: dict,
    max_items: int = 100,
    pages: int = 2,
    page_size: int = 50,
) -> "tuple[list, bool]":
    """Fetch recent/historical corporate announcements from Merolagani.

    Uses Merolagani's paginated JSON API (`type=get_announcements`) which provides
    exact AD publication dates (`announcementDateAD`) and supports multi-page
    backfills (`--backfill`), falling back to `AnnouncementList.aspx` HTML if needed.
    """
    items = []
    seen_urls = set()
    now_dt = datetime.now(NPT_TZ)
    now_npt = now_dt.isoformat()
    today_npt = now_dt.strftime("%Y-%m-%d")

    api_headers = {
        **HEADERS,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Referer": MEROLAGANI_ANNOUNCEMENTS_URL,
        "X-Requested-With": "XMLHttpRequest",
    }
    api_ok = False
    for page_num in range(1, max(1, pages) + 1):
        try:
            resp = requests.get(
                MEROLAGANI_ANNOUNCEMENTS_API,
                params={
                    "type": "get_announcements",
                    "symbol": "",
                    "sectorID": 0,
                    "fiscalYear": "",
                    "pageNumber": page_num,
                    "pageSize": page_size,
                },
                headers=api_headers,
                timeout=20,
            )
            resp.raise_for_status()
            rows = resp.json()
            if not isinstance(rows, list) or len(rows) == 0:
                if page_num == 1:
                    break
                api_ok = True
                break
            api_ok = True
            for row in rows:
                title = " ".join(str(row.get("announcementDetail") or "").split())
                if not title or len(title) < 15:
                    continue
                ann_id = row.get("announcementID")
                href = (
                    f"https://merolagani.com/AnnouncementDetail.aspx?id={ann_id}"
                    if ann_id is not None
                    else MEROLAGANI_ANNOUNCEMENTS_URL
                )
                if href in seen_urls and href != MEROLAGANI_ANNOUNCEMENTS_URL:
                    continue
                seen_urls.add(href)

                raw_date = str(row.get("announcementDateAD") or "")
                published_at = _extract_iso_date(raw_date, max_date=today_npt) or _extract_iso_date(
                    title, max_date=today_npt
                )
                tickers = tag_tickers(title, symbols, aliases)
                doc_id = hashlib.sha1(f"{href}|{title[:120]}".encode("utf-8")).hexdigest()[:16]
                items.append({
                    "id": doc_id,
                    "source": "Merolagani",
                    "doc_type": "corporate_announcement",
                    "title": title[:300],
                    "text": title,
                    "url": href,
                    "published_at": published_at,
                    "first_seen_at": now_npt,
                    "date": published_at,
                    "tickers": tickers,
                })
                if len(items) >= max_items:
                    return items, True
        except Exception as e:
            print(f"  Warning: Merolagani JSON API page {page_num} failed: {e}")
            break

    if api_ok and items:
        return items, True

    # Fallback: scrape page-1 HTML directly from AnnouncementList.aspx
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

            # Leave published_at as None when date is unknown; reject future title event dates (M10/S5)
            date_el = block.find("small") or block.find("span", class_=re.compile(r"date|time", re.I))
            raw_date = date_el.get_text(" ", strip=True) if date_el else ""
            published_at = _extract_iso_date(raw_date, max_date=today_npt) or _extract_iso_date(title, max_date=today_npt)

            tickers = tag_tickers(title, symbols, aliases)
            doc_id = hashlib.sha1(f"{href}|{title[:120]}".encode("utf-8")).hexdigest()[:16]
            items.append({
                "id": doc_id,
                "source": "Merolagani",
                "doc_type": "corporate_announcement",
                "title": title[:300],
                "text": title,
                "url": href,
                "published_at": published_at,
                "first_seen_at": now_npt,
                "date": published_at,
                "tickers": tickers,
            })
            if len(items) >= max_items:
                break
        return items, True
    except Exception as e:
        print(f"  Warning: Merolagani announcements scrape failed: {e}")
        return items, False


def _is_valid_pdf_bytes(pdf_bytes: bytes) -> bool:
    """Require genuine %PDF header signature (prevents caching HTML error pages — M12)."""
    return bool(pdf_bytes and len(pdf_bytes) >= 1024 and pdf_bytes[:5] == b"%PDF-")


def _extract_pdf_text(pdf_bytes: bytes, max_pages: int = MAX_PDF_PAGES) -> tuple:
    """Return (text, page_count) extracted via pypdf."""
    if not HAS_PYPDF or not _is_valid_pdf_bytes(pdf_bytes):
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


def recent_year_tags(now_dt: datetime) -> tuple:
    """This year and last year, in both AD and Bikram Sambat, as they appear in NRB
    titles and links. The BS year starts in mid-April."""
    ad = now_dt.year
    bs = ad + (57 if (now_dt.month, now_dt.day) >= (4, 14) else 56)
    return str(ad), str(ad - 1), str(bs), str(bs - 1)


def scrape_nrb_macro_documents(max_pdfs: int = MAX_NRB_PDFS) -> "tuple[list, bool]":
    """Discover and parse recent NRB Monetary Policy & Macroeconomic PDFs from
    both the NRB homepage and the Monetary Policy archive (including English PDFs
    served via /ofg/ and /red/ redirect endpoints)."""
    docs = []
    os.makedirs(PDF_CACHE_DIR, exist_ok=True)
    now_dt = datetime.now(NPT_TZ)
    now_npt = now_dt.isoformat()
    today_npt = now_dt.strftime("%Y-%m-%d")
    recent_years = recent_year_tags(now_dt)

    candidates = []
    seen_urls = set()
    any_page_ok = False
    for page_url in (NRB_HOME_URL, NRB_MONETARY_ARCHIVE_URL):
        try:
            resp = requests.get(page_url, headers=HEADERS, timeout=20)
            resp.raise_for_status()
            any_page_ok = True
            soup = BeautifulSoup(resp.text, "html.parser")
            for a in soup.find_all("a", href=True):
                href = urljoin(page_url, a["href"].strip())
                title = " ".join(a.get_text(" ", strip=True).split())
                if not title or len(title) < 8 or href in seen_urls:
                    continue
                low_h = href.lower()
                low_t = title.lower()
                is_direct_pdf = low_h.endswith(".pdf")
                is_nrb_doc_redirect = ("/ofg/" in low_h or "/red/" in low_h) and "/departments/" not in low_h
                matches_topic = any(
                    k in low_h or k in low_t or k in title
                    for k in ["monetary", "macro", "मौद्रिक", "economic"]
                )
                if (is_direct_pdf or is_nrb_doc_redirect) and matches_topic:
                    seen_urls.add(href)
                    is_eng = "english" in low_h or "english" in low_t or "macroeconomic report" in low_t
                    is_rev = "review" in low_h or "review" in low_t
                    is_recent = any(y in low_h or y in low_t for y in recent_years)
                    priority = (
                        (5 if is_recent else 0)
                        + (4 if is_eng else 0)
                        + (3 if is_rev else (2 if ("monetary" in low_h or "मौद्रिक" in title) else 1))
                    )
                    candidates.append((priority, title, href))
        except Exception as e:
            print(f"  Warning: NRB discovery page failed ({page_url}): {e}")

    if not any_page_ok:
        return docs, False

    candidates.sort(key=lambda x: x[0], reverse=True)
    seen_final_urls = set()
    for _, title, href in candidates:
        if len(docs) >= max_pdfs:
            break
        # Named by link, not by file name: two reports can share a file name, and
        # redirect links have none. The .url file remembers where a redirect led.
        fname = f"nrb_{hashlib.md5(href.encode()).hexdigest()[:16]}.pdf"
        cache_path = os.path.join(PDF_CACHE_DIR, fname)
        url_path = cache_path + ".url"
        pdf_bytes = None
        from_cache = False
        final_url = href

        if os.path.exists(cache_path):
            with open(cache_path, "rb") as f:
                cached = f.read()
            if _is_valid_pdf_bytes(cached):
                pdf_bytes = cached
                from_cache = True
                if os.path.exists(url_path):
                    with open(url_path, encoding="utf-8") as f:
                        final_url = f.read().strip() or href
            else:
                print(f"  Warning: Removing invalid cached non-PDF file {cache_path}")
                os.remove(cache_path)

        if pdf_bytes is None:
            try:
                pr = requests.get(href, headers=HEADERS, timeout=30, allow_redirects=True)
                pr.raise_for_status()
                final_url = pr.url or href
                if final_url in seen_final_urls:
                    continue
                candidate_bytes = pr.content
                if not _is_valid_pdf_bytes(candidate_bytes):
                    continue
                pdf_bytes = candidate_bytes
            except Exception as e:
                print(f"  Warning: Could not download NRB PDF {href}: {e}")
                continue

        if final_url in seen_final_urls:
            continue
        seen_final_urls.add(final_url)

        text, n_pages = _extract_pdf_text(pdf_bytes)
        if not text.strip():
            print(f"  Warning: Skipping unparseable/empty NRB PDF {final_url} (not caching)")
            continue

        # M12: Cache to disk ONLY after %PDF signature and successful text extraction
        if not from_cache:
            with open(cache_path, "wb") as f:
                f.write(pdf_bytes)
            with open(url_path, "w", encoding="utf-8") as f:
                f.write(final_url)

        published_at = _extract_iso_date(title, max_date=today_npt) or _extract_iso_date(final_url, max_date=today_npt)
        doc_id = hashlib.sha1(final_url.encode("utf-8")).hexdigest()[:16]
        docs.append({
            "id": doc_id,
            "source": "NRB",
            "doc_type": "nrb_monetary_policy",
            "title": title[:240],
            "url": final_url,
            "pdf_path": cache_path,
            "pages": n_pages,
            "published_at": published_at,
            "first_seen_at": now_npt,
            "date": published_at,
            "text": text[:28000],
        })
        print(f"  Parsed NRB PDF: {fname} ({n_pages} pages, {len(text)} chars)")
    return docs, True


def preserve_first_seen_timestamps(items: list, prev_items: "list | None") -> list:
    """Keep the earliest first_seen_at timestamp when an item id already existed
    in the previous scrape payload so undated notices naturally expire (S4/M10)."""
    if not prev_items:
        return items
    prev_by_id = {}
    for p in prev_items:
        pid = p.get("id")
        pfs = p.get("first_seen_at")
        if pid and pfs:
            if pid not in prev_by_id or pfs < prev_by_id[pid]:
                prev_by_id[pid] = pfs
    out = []
    for it in items:
        iid = it.get("id")
        old_fs = prev_by_id.get(iid)
        cur_fs = it.get("first_seen_at")
        if old_fs and (not cur_fs or old_fs < cur_fs):
            out.append({**it, "first_seen_at": old_fs})
        else:
            out.append(it)
    return out


def merge_with_previous_on_partial_outage(
    announcements: list,
    ann_ok: bool,
    nrb_docs: list,
    nrb_ok: bool,
    prev_raw: "dict | None",
) -> "tuple[list, list, list]":
    """Carry forward last good source payload if one source fails so partial outages
    never wipe good NRB PDFs or corporate announcements (M11)."""
    stale = []
    out_anns = announcements
    out_nrb = nrb_docs
    if not ann_ok or len(out_anns) == 0:
        stale.append("merolagani")
        if prev_raw and prev_raw.get("announcements"):
            out_anns = prev_raw["announcements"]
    if not nrb_ok or len(out_nrb) == 0:
        stale.append("nrb")
        if prev_raw and prev_raw.get("nrb_documents"):
            out_nrb = prev_raw["nrb_documents"]
    return out_anns, out_nrb, stale


def main():
    parser = argparse.ArgumentParser(description="NEPSE Filings & NRB Macro PDF Scraper")
    parser.add_argument("--backfill", action="store_true", help="Paginate Merolagani (12 pages = 600 notices) & fetch up to 10 NRB PDFs")
    parser.add_argument("--pages", type=int, default=2, help="Number of Merolagani announcement pages to fetch")
    parser.add_argument("--page-size", type=int, default=50, help="Announcements per page")
    parser.add_argument("--max-nrb", type=int, default=MAX_NRB_PDFS, help="Max NRB PDFs to download/parse")
    args = parser.parse_args()

    pages = 12 if args.backfill else max(1, args.pages)
    page_size = 50 if args.backfill else max(10, args.page_size)
    max_items = pages * page_size
    max_nrb = 10 if args.backfill else max(1, args.max_nrb)

    now_npt = datetime.now(NPT_TZ)
    print("=" * 60)
    print("  NEPSE Filings & NRB Macro PDF Scraper")
    print(f"  Started (NPT): {now_npt.strftime('%Y-%m-%d %H:%M:%S %Z')}  |  pypdf={'yes' if HAS_PYPDF else 'no'}  |  pages={pages}x{page_size}, max_nrb={max_nrb}")
    print("=" * 60)

    symbols, aliases = load_ticker_aliases()
    # C6: Fail loudly instead of silently tagging zero tickers on a fresh Colab/VM
    if not symbols:
        print("  ERROR: Loaded 0 symbols — nepse_sectors.csv is missing or empty! Copy nepse_sectors.csv or run scrape_nepse.py first.")
        sys.exit(1)
    print(f"  Loaded {len(symbols)} equity symbols ({len(aliases)} company-name aliases)")

    prev_raw = None
    if os.path.exists(RAW_OUT):
        try:
            with open(RAW_OUT, "r", encoding="utf-8") as f:
                prev_raw = json.load(f)
        except Exception:
            prev_raw = None

    announcements, ann_ok = scrape_merolagani_announcements(
        symbols, aliases, max_items=max_items, pages=pages, page_size=page_size
    )
    tagged_cnt = sum(1 for a in announcements if a["tickers"])
    print(f"  Merolagani announcements: {len(announcements)} scraped ({tagged_cnt} ticker-tagged)")

    nrb_docs, nrb_ok = scrape_nrb_macro_documents(max_pdfs=max_nrb)
    print(f"  NRB macro/policy PDFs:    {len(nrb_docs)} parsed")

    # M11: Never overwrite last good file with an empty payload; exit non-zero on complete failure
    if len(announcements) == 0 and len(nrb_docs) == 0:
        print("  ERROR: Both Merolagani and NRB scrapes returned 0 items. Keeping previous good file untouched.")
        sys.exit(1)

    announcements, nrb_docs, stale_sources = merge_with_previous_on_partial_outage(
        announcements, ann_ok, nrb_docs, nrb_ok, prev_raw
    )
    # S4/M10: Preserve original first_seen_at for already-seen items so undated notices expire properly
    if prev_raw:
        announcements = preserve_first_seen_timestamps(announcements, prev_raw.get("announcements"))
        nrb_docs = preserve_first_seen_timestamps(nrb_docs, prev_raw.get("nrb_documents"))
    if stale_sources:
        print(f"  Warning: Carried forward previous good data for stale source(s): {stale_sources}")

    today_str = now_npt.strftime("%Y-%m-%d")
    payload = {
        "scraped_at": now_npt.isoformat(),
        "date": today_str,
        "stale_sources": stale_sources,
        "announcement_count": len(announcements),
        "nrb_doc_count": len(nrb_docs),
        "nrb_documents": nrb_docs,
        "announcements": announcements,
    }

    with open(RAW_OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    os.makedirs(HISTORY_DIR, exist_ok=True)
    hist_path = os.path.join(HISTORY_DIR, f"{now_npt.strftime('%Y-%m-%d_%H%M%S')}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    print(f"\n  Saved: {RAW_OUT}")
    print(f"  Archived point-in-time snapshot: {hist_path}")
    print("=" * 60)
    if stale_sources:
        sys.exit(2)


if __name__ == "__main__":
    main()
