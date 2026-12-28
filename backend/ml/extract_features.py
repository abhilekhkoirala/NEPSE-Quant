"""
Stage 1B — Inkling-2 Structured Feature Extractor for NEPSE & NRB Filings
=========================================================================
Reads raw filings (`nepse_filings_raw.json`) and live fundamentals
(`nepse_fundamentals.json`) and produces strictly structured, point-in-time
features (`nepse_filing_features.json` + `filing_features_history/YYYY-MM-DD.json`):

  1. `nrbMacro`: Nepal Rastra Bank monetary/liquidity regime parsed from
     official NRB Monetary Policy & Review PDFs:
       - stance: "accommodative" | "neutral" | "tightening"
       - policy_rate_pct / interbank_rate_pct / bank_rate_pct
       - margin_lending_stance: "easing" | "neutral" | "tightening"
       - macro_exposure_scale: float in [0.75, 1.00] (long-only cash account)
       - cited_signals: list[str]
  2. `announcementsExtracted`: Per-announcement extracted records (used as
     uncorrupted 1-to-1 labels by SFT dataset builders — never merged across
     different notices of the same ticker!).
  3. `bySymbol`: Per-ticker date-ordered merged corporate catalysts for live
     portfolio overlay.

Uses Inkling-2 (`INKLING_BASE_URL` / `INKLING_MODEL`) whenever reachable,
and falls back cleanly to a domain-calibrated deterministic NEPSE/NRB parser
when offline so the platform always stays operational.
"""

import json
import os
import re
import sys
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import InklingClient

RAW_IN = "nepse_filings_raw.json"
FEATURES_OUT = "nepse_filing_features.json"
HISTORY_DIR = "filing_features_history"
NPT_TZ = timezone(timedelta(hours=5, minutes=45))

# Shared prompt budget across BOTH SFT training and production inference (M22)
# 2400 chars fits comfortably inside 2048 tokens even for dense Devanagari UTF-8.
NRB_EXCERPT_MAX_CHARS = 2400

NRB_SYSTEM_PROMPT = """You are a Nepali quantitative macro analyst extracting structured monetary-policy features from official Nepal Rastra Bank (NRB) documents (English or Devanagari Nepali).
Return ONLY a valid JSON object matching this exact schema:
{
  "stance": "accommodative" | "neutral" | "tightening",
  "margin_lending_stance": "easing" | "neutral" | "tightening",
  "policy_rate_pct": number | null,
  "interbank_rate_pct": number | null,
  "bank_rate_pct": number | null,
  "macro_exposure_scale": number,  // 0.75 (tightening) to 1.00 (accommodative)
  "summary": "concise 1-2 sentence English summary grounded in the text",
  "cited_signals": ["verbatim short quote or metric from document"]
}
Never invent numbers that do not appear in the document."""

CORP_SYSTEM_PROMPT = """You are a NEPSE corporate-action analyst extracting structured equity catalyst features from Nepali listed-company notices (Merolagani/NEPSE/SEBON).
Return ONLY a valid JSON object matching this exact schema:
{
  "catalyst_type": "dividend" | "bonus_share" | "right_share_dilution" | "lockin_expiry" | "financial_report" | "agm" | "red_flag" | "other",
  "bonus_pct": number | null,
  "cash_div_pct": number | null,
  "right_share_ratio": number | null,   // e.g. 1.0 for 1:1 (100% right share), 0.4 for 10:4
  "lockin_expiry_warning": boolean,
  "dilution_pressure": number,          // 0.0 to 1.0
  "catalyst_score": number,             // -1.0 (bearish supply/red flag) to +1.0 (strong positive catalyst)
  "summary": "short 1-sentence English summary"
}
Never invent figures not present in the notice."""


_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")

_NRB_SIGNAL_RE = re.compile(
    r"(?:policy\s+rate|bank\s+rate|inter[\s-]*bank|standing\s+liquidity|deposit\s+collection|"
    r"crr|slr|margin\s+lending|share\s+collateral|monetary\s+policy|inflation|foreign\s+exchange|"
    r"नीतिगत\s+दर|बैंक\s+दर|अन्तर[\s-]*बैंक|शेयर\s+धितो|मार्जिन\s+कर्जा|तरलता|मौद्रिक\s+नीति)",
    re.IGNORECASE,
)


def _norm_digits(text: str) -> str:
    return (text or "").translate(_DEVANAGARI_DIGITS)


def select_nrb_excerpt(text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Select the highest-signal NRB monetary policy paragraphs within `max_chars`
    so training and inference prompts never exceed model context and never slice off
    rate declarations or assistant JSON targets."""
    raw = (text or "").strip()
    if len(raw) <= max_chars:
        return raw

    # Split into paragraphs or line blocks
    blocks = [b.strip() for b in re.split(r"\n{2,}", raw) if b.strip()]
    if len(blocks) <= 1:
        blocks = [b.strip() for b in raw.splitlines() if b.strip()]

    selected = []
    used = 0
    # 1. Prioritize blocks containing explicit rate / policy / margin-lending keywords
    picked_idx = set()
    for idx, blk in enumerate(blocks):
        if _NRB_SIGNAL_RE.search(blk):
            chunk = blk[: max(200, max_chars - used)]
            if used + len(chunk) + 2 <= max_chars:
                selected.append((idx, chunk))
                used += len(chunk) + 2
                picked_idx.add(idx)
            if used >= max_chars - 120:
                break

    # 2. Fill remaining budget with opening paragraphs in original order
    for idx, blk in enumerate(blocks):
        if idx in picked_idx:
            continue
        rem = max_chars - used - 2
        if rem < 80:
            break
        chunk = blk[:rem]
        selected.append((idx, chunk))
        used += len(chunk) + 2

    selected.sort(key=lambda pair: pair[0])
    out = "\n\n".join(c for _, c in selected)
    return out[:max_chars]


def build_nrb_user_prompt(title: str, text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Single shared NRB user-prompt formatter for BOTH SFT training and live inference (M22)."""
    excerpt = select_nrb_excerpt(text, max_chars=max_chars)
    return f"Document Title: {title or 'NRB Report'}\nExcerpt:\n{excerpt}"


def build_corp_user_prompt(tickers: list, notice_text: str, max_chars: int = 1600) -> str:
    """Single shared corporate-announcement prompt formatter for BOTH SFT and live inference (M22)."""
    t_str = ", ".join(tickers) if tickers else "UNKNOWN"
    return f"Tickers: {t_str}\nNotice: {(notice_text or '').strip()[:max_chars]}"


def _normalize_rate_text(text: str) -> str:
    """Normalize Devanagari digits, punctuation hyphens, and whitespace for rate extraction."""
    s = _norm_digits(text)
    s = re.sub(r"[\u2010-\u2015\u2212]", "-", s)  # normalize unicode dashes to ASCII hyphen
    s = re.sub(r"[ \t]+", " ", s)
    return s


def _extract_rate_value(segment: str) -> "float | None":
    """Extract a percentage rate from a short span after a rate label, handling
    'from X% to Y%' / 'X प्रतिशतबाट घटाई Y%' updates by returning the NEW rate Y."""
    # Explicit transition ("from 5.0% to 4.5%", "5.0 प्रतिशतबाट घटाई 4.5%", "5.0% बाट बढाई 6.0%")
    trans_re = re.compile(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?\s*"
        r"(?:to|बाट\s*(?:घटाई|घटाइ|बढाई|बढाइ|कम\s*गरी|वृद्धि\s*गरी)?)\s*"
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?",
        re.IGNORECASE,
    )
    m_tr = trans_re.search(segment)
    if m_tr:
        return float(m_tr.group(2))

    # Single rate value
    m_single = re.search(r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)", segment, re.IGNORECASE)
    if m_single:
        return float(m_single.group(1))
    # Fallback when label explicitly says "at 2.9" without trailing %
    m_at = re.search(r"(?:at|is|to|=|:)\s*(\d+(?:\.\d+)?)\b", segment, re.IGNORECASE)
    if m_at:
        val = float(m_at.group(1))
        if 0.0 <= val <= 30.0:
            return val
    return None


def _extract_labeled_rate(text: str, label_pattern: str, window: int = 80) -> "tuple[float | None, tuple[int, int] | None]":
    """Find label_pattern and parse the associated rate within `window` chars (stopping at sentence end)."""
    for m in re.finditer(label_pattern, text, re.IGNORECASE):
        tail = text[m.end() : m.end() + window]
        # Stop at sentence break / newline so we don't bleed into unrelated figures
        tail = re.split(r"[\n।;]|(?<!\d)\.(?!\d)", tail)[0]
        val = _extract_rate_value(tail)
        if val is not None:
            return val, (m.start(), m.end() + len(tail))
    return None, None


def deterministic_parse_nrb(nrb_docs: list) -> dict:
    """Deterministic Nepali + English parser for official NRB Monetary Policy PDFs."""
    if not nrb_docs:
        return {
            "stance": "neutral",
            "margin_lending_stance": "neutral",
            "policy_rate_pct": None,
            "interbank_rate_pct": None,
            "bank_rate_pct": None,
            "macro_exposure_scale": 1.0,
            "summary": "No NRB monetary policy PDFs parsed yet — neutral default stance.",
            "cited_signals": [],
            "source_title": None,
            "source_url": None,
            "extractor": "deterministic",
        }

    primary = nrb_docs[0]
    text = _normalize_rate_text(primary.get("text") or "")

    # 1. Policy rate (handles "policy rate 4.25%", "The policy rate is 4.25 percent.",
    #    "नीतिगत दर ... ५.० प्रतिशतबाट घटाई ४.५ प्रतिशत")
    policy_rate, _ = _extract_labeled_rate(text, r"(?:\bpolicy\s+rate\b|नीतिगत\s+दर)")

    # 2. Interbank rate FIRST (handles interbank, inter-bank, inter bank, अन्तरबैंक, अन्तर-बैंक, अन्तर बैंक)
    #    and strip matched interbank spans before searching for bank rate (C11).
    interbank_label = r"(?:\binter[\s-]*bank\s+rate\b|अन्तर[\s-]*बैंक\s+दर)"
    interbank_rate, _ = _extract_labeled_rate(text, interbank_label)
    text_without_interbank = re.sub(
        interbank_label + r"[^\n।;]{0,60}",
        " ",
        text,
        flags=re.IGNORECASE,
    )

    # 3. Bank rate (strictly separate from interbank rate)
    bank_rate, _ = _extract_labeled_rate(text_without_interbank, r"(?:\bbank\s+rate\b|बैंक\s+दर)")

    # 4. Sentence-scoped, word-bounded easing/tightening cues (M13: "executive" != "cut", "capital" != "cap")
    sentences = [s.strip() for s in re.split(r"[\n।;]+|(?<!\d)\.(?!\d)", text) if s.strip()]
    rate_or_policy_ctx = re.compile(
        r"(?:\b(?:policy|bank|interest|repo|crr|slr|liquidity|monetary|credit|lending|rate|rates)\b|"
        r"नीतिगत|ब्याजदर|तरलता|मौद्रिक|कर्जा|दर)",
        re.IGNORECASE,
    )
    ease_re = re.compile(
        r"(?:\b(?:reduced|lowered|cut|eased|easing|flexible|accommodative|relaxed|slashed)\b|"
        r"घटाइएको|घटाई|लचक|सहज|सुविधाजनक|पर्याप्त\s+तरलता|अधिक\s+तरलता)",
        re.IGNORECASE,
    )
    tight_re = re.compile(
        r"(?:\b(?:tighten(?:ed|ing)?|hiked|raised|increased|contractionary|restrictive)\b|"
        r"कडाइ|वृद्धि\s+गरिएको|बढाइएको|संकुचन)",
        re.IGNORECASE,
    )
    margin_ctx = re.compile(r"(?:\bshare\s+collateral\b|\bmargin\s+lending\b|शेयर\s+धितो|मार्जिन\s+कर्जा)", re.IGNORECASE)
    margin_ease_re = re.compile(r"(?:\b(?:increas\w*|remov\w*|relax\w*|eas\w*|rais\w*)\b|हटाइएको|वृद्धि|सहज|लचक)", re.IGNORECASE)
    margin_tight_re = re.compile(r"(?:\b(?:cap|capped|limit|limited|restrict\w*|tighten\w*|reduc\w*)\b|कडाइ|सीमा\s+घट)", re.IGNORECASE)

    ease_hits = 0
    tight_hits = 0
    margin_ease = False
    margin_tight = False
    for sent in sentences:
        if rate_or_policy_ctx.search(sent):
            ease_hits += len(ease_re.findall(sent))
            tight_hits += len(tight_re.findall(sent))
        if margin_ctx.search(sent):
            if margin_ease_re.search(sent):
                margin_ease = True
            if margin_tight_re.search(sent):
                margin_tight = True

    cited = []
    if policy_rate is not None:
        cited.append(f"NRB Policy Rate: {policy_rate}%")
    if interbank_rate is not None:
        cited.append(f"Weighted Avg Interbank Rate: {interbank_rate}%")
    if bank_rate is not None:
        cited.append(f"NRB Bank Rate: {bank_rate}%")
    if re.search(r"विदेशी\s+विनिमय\s+सञ्चिति\s+सुविधाजनक|\bforeign\s+exchange\s+reserves?\b", text, re.I):
        cited.append("External sector / FX reserves reported comfortable")
    if ease_hits > 0 or tight_hits > 0:
        cited.append(f"Policy cues: {ease_hits} easing vs {tight_hits} tightening")

    if policy_rate is not None and policy_rate <= 5.5 and ease_hits >= tight_hits:
        stance = "accommodative"
        scale = 1.0
    elif ease_hits >= tight_hits + 2:
        stance = "accommodative"
        scale = 1.0
    elif tight_hits >= ease_hits + 2 or (policy_rate is not None and policy_rate >= 7.5):
        stance = "tightening"
        scale = 0.85
    else:
        stance = "neutral"
        scale = 0.95

    margin_stance = "easing" if (margin_ease and not margin_tight) else ("tightening" if margin_tight else "neutral")
    if margin_stance == "tightening":
        scale = max(0.75, scale - 0.10)

    rate_parts = []
    if policy_rate is not None:
        rate_parts.append(f"Policy Rate {policy_rate}%")
    if interbank_rate is not None:
        rate_parts.append(f"Interbank Rate {interbank_rate}%")
    if bank_rate is not None:
        rate_parts.append(f"Bank Rate {bank_rate}%")
    rate_str = f" ({', '.join(rate_parts)})" if rate_parts else ""

    summary = (
        f"NRB stance parsed as {stance.upper()} from '{primary.get('title', 'NRB Report')}'"
        f"{rate_str}; margin-lending stance: {margin_stance}."
    )
    return {
        "stance": stance,
        "margin_lending_stance": margin_stance,
        "policy_rate_pct": policy_rate,
        "interbank_rate_pct": interbank_rate,
        "bank_rate_pct": bank_rate,
        "macro_exposure_scale": round(scale, 3),
        "summary": summary,
        "cited_signals": cited[:5],
        "source_title": primary.get("title"),
        "source_url": primary.get("url"),
        "pages": primary.get("pages", 0),
        "published_at": primary.get("published_at") or primary.get("date"),
        "extractor": "deterministic",
    }


def deterministic_parse_announcement(ann: dict) -> dict:
    """Deterministic parser for Merolagani NEPSE corporate announcements (M14, N6)."""
    text = _normalize_rate_text(ann.get("text") or ann.get("title") or "")
    low = text.lower()

    bonus_pct = None
    cash_div_pct = None
    right_ratio = None

    # Bonus share: "15% bonus", "15 percent bonus", "bonus share of 15%", "bonus share of 15 percent"
    m_bonus = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent)\s*bonus\b|\bbonus\s*(?:share)?\s*(?:of|at|@)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent)\b",
        low,
    )
    if m_bonus:
        bonus_pct = float(m_bonus.group(1) or m_bonus.group(2))

    # Cash dividend: "10% cash dividend", "cash dividend of 10 percent"
    m_cash = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent)\s*cash\s*dividend|\bcash\s*dividend\s*(?:of|at|@)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent)\b",
        low,
    )
    if m_cash:
        cash_div_pct = float(m_cash.group(1) or m_cash.group(2))

    # Right share: "100% right share", "right share of 50 percent", "1:1 right share",
    # "right share in the ratio of 10:4" (10 old -> 4 new => ratio 0.4)
    m_right_pct = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent)\s*right(?:\s*share)?|\bright\s*share\s*(?:of|at|@)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent)\b",
        low,
    )
    m_right_ratio_pre = re.search(r"(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*right(?:\s*share)?", low)
    m_right_ratio_post = re.search(
        r"\bright\s*share\b[^.;\n]{0,45}?\bratio\s*(?:of)?\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)",
        low,
    )
    if m_right_pct:
        right_ratio = float(m_right_pct.group(1) or m_right_pct.group(2)) / 100.0
    elif m_right_ratio_pre:
        base_n, new_n = float(m_right_ratio_pre.group(1)), float(m_right_ratio_pre.group(2))
        if base_n > 0:
            right_ratio = new_n / base_n
    elif m_right_ratio_post:
        base_n, new_n = float(m_right_ratio_post.group(1)), float(m_right_ratio_post.group(2))
        if base_n > 0:
            right_ratio = new_n / base_n

    lockin_warn = bool(re.search(r"\block[\s-]*in\s*(?:period|expir\w*|end\w*|unlock\w*)|\bpromoter\s+share\s+convert", low))

    # Red flag with explicit negation guard (M14: "no default", "zero penalty", "not suspended")
    negated_rf = re.compile(
        r"\b(?:no|zero|without|not|never|free\s+of|nil)\s+(?:any\s+)?(?:suspend\w*|delist\w*|penalt\w*|default\w*|probe\w*|net\s+loss|negative\s+net\s+worth|sebon\s+action)\b"
    )
    rf_cleaned = negated_rf.sub(" ", low)
    is_red_flag = bool(
        re.search(r"\b(?:suspend\w*|delist\w*|penalt\w*|default\w*|probe\w*|net\s+loss|negative\s+net\s+worth|sebon\s+action)\b", rf_cleaned)
    )
    is_report = bool(re.search(r"\bfinancial\s+statement|\bquarterly\s+report|\bannual\s+financial|\bq[1-4]\s+report", low))
    is_agm = bool(re.search(r"\bagm\b|\bsgm\b|\bannual\s+general\s+meeting", low))

    dilution_pressure = 0.0
    score = 0.0
    ctype = "other"

    if is_red_flag:
        ctype = "red_flag"
        score = -0.85
    elif lockin_warn:
        ctype = "lockin_expiry"
        dilution_pressure = 0.70
        score = -0.60
    elif right_ratio is not None or re.search(r"\bright\s*shares?\b", low):
        ctype = "right_share_dilution"
        # Leave right_share_ratio as None if unknown (M14); base dilution pressure conservatively
        dilution_pressure = min(1.0, right_ratio * 0.65) if right_ratio is not None else 0.35
        # Keep catalyst_score neutral-to-mildly negative; filingsOverlay applies dilution penalty once (N6)
        score = -0.20
    elif bonus_pct is not None or cash_div_pct is not None or re.search(r"\bdividend\b", low):
        ctype = "bonus_share" if bonus_pct else "dividend"
        total_div = (bonus_pct or 0.0) + (cash_div_pct or 0.0)
        score = min(0.85, 0.20 + total_div / 40.0)
    elif is_report:
        ctype = "financial_report"
        score = 0.15
    elif is_agm:
        ctype = "agm"
        score = 0.10

    return {
        "catalyst_type": ctype,
        "bonus_pct": bonus_pct,
        "cash_div_pct": cash_div_pct,
        "right_share_ratio": round(right_ratio, 4) if right_ratio is not None else None,
        "lockin_expiry_warning": lockin_warn,
        "dilution_pressure": round(dilution_pressure, 3),
        "catalyst_score": round(max(-1.0, min(1.0, score)), 3),
        "summary": (ann.get("title") or "")[:200],
        "published_at": ann.get("published_at") if "published_at" in ann else ann.get("date"),
        "date": ann.get("published_at") or ann.get("date"),
        "source_url": ann.get("url"),
        "extractor": "deterministic",
    }


def extract_all(raw_payload: dict, client: InklingClient) -> dict:
    use_llm = client.is_reachable()
    mode_label = f"inkling-2 ({client.model})" if use_llm else "deterministic"
    print(f"  Extraction engine: {mode_label}")

    # 1. NRB Macro extraction (shared prompt builder with SFT — M22)
    nrb_docs = raw_payload.get("nrb_documents") or []
    nrb_macro = None
    if use_llm and nrb_docs:
        primary = nrb_docs[0]
        user_prompt = build_nrb_user_prompt(primary.get("title") or "", primary.get("text") or "")
        llm_res = client.extract_json(NRB_SYSTEM_PROMPT, user_prompt, max_tokens=1200)
        if llm_res and llm_res.get("stance") in ("accommodative", "neutral", "tightening"):
            scale = float(llm_res.get("macro_exposure_scale", 1.0))
            nrb_macro = {
                "stance": llm_res["stance"],
                "margin_lending_stance": llm_res.get("margin_lending_stance", "neutral"),
                "policy_rate_pct": llm_res.get("policy_rate_pct"),
                "interbank_rate_pct": llm_res.get("interbank_rate_pct"),
                "bank_rate_pct": llm_res.get("bank_rate_pct"),
                "macro_exposure_scale": round(max(0.75, min(1.0, scale)), 3),
                "summary": str(llm_res.get("summary") or "")[:300],
                "cited_signals": [str(x)[:160] for x in (llm_res.get("cited_signals") or [])[:5]],
                "source_title": primary.get("title"),
                "source_url": primary.get("url"),
                "pages": primary.get("pages", 0),
                "published_at": primary.get("published_at") or primary.get("date"),
                "extractor": f"inkling-2:{client.model}",
            }
    if nrb_macro is None:
        nrb_macro = deterministic_parse_nrb(nrb_docs)

    # 2. Per-announcement extraction (preserved 1-to-1 in announcementsExtracted)
    #    Sort announcements oldest -> newest before merging into bySymbol so newer notices win (M15).
    raw_announcements = list(raw_payload.get("announcements") or [])
    raw_announcements.sort(key=lambda a: str(a.get("published_at") or a.get("date") or ""))

    by_symbol = {}
    announcements_extracted = []
    recent_catalysts = []

    for ann in raw_announcements:
        tickers = ann.get("tickers") or []
        parsed = None
        if use_llm and tickers:
            user_prompt = build_corp_user_prompt(tickers, ann.get("text") or ann.get("title") or "")
            llm_c = client.extract_json(CORP_SYSTEM_PROMPT, user_prompt, max_tokens=600)
            if llm_c and "catalyst_type" in llm_c:
                parsed = {
                    "catalyst_type": str(llm_c.get("catalyst_type", "other")),
                    "bonus_pct": llm_c.get("bonus_pct"),
                    "cash_div_pct": llm_c.get("cash_div_pct"),
                    "right_share_ratio": llm_c.get("right_share_ratio"),
                    "lockin_expiry_warning": bool(llm_c.get("lockin_expiry_warning", False)),
                    "dilution_pressure": round(max(0.0, min(1.0, float(llm_c.get("dilution_pressure", 0.0)))), 3),
                    "catalyst_score": round(max(-1.0, min(1.0, float(llm_c.get("catalyst_score", 0.0)))), 3),
                    "summary": str(llm_c.get("summary") or ann.get("title") or "")[:200],
                    "published_at": ann.get("published_at") if "published_at" in ann else ann.get("date"),
                    "date": ann.get("published_at") or ann.get("date"),
                    "source_url": ann.get("url"),
                    "extractor": f"inkling-2:{client.model}",
                }
        if parsed is None:
            parsed = deterministic_parse_announcement(ann)

        ann_record = {
            "id": ann.get("id"),
            "title": ann.get("title"),
            "tickers": tickers,
            **parsed,
        }
        announcements_extracted.append(ann_record)

        if tickers:
            recent_catalysts.append(ann_record)

        for sym in tickers:
            existing = by_symbol.get(sym)
            if not existing:
                by_symbol[sym] = {
                    "symbol": sym,
                    "catalyst_types": [parsed["catalyst_type"]],
                    "bonus_pct": parsed["bonus_pct"],
                    "cash_div_pct": parsed["cash_div_pct"],
                    "right_share_ratio": parsed["right_share_ratio"],
                    "lockin_expiry_warning": parsed["lockin_expiry_warning"],
                    "dilution_pressure": parsed["dilution_pressure"],
                    "catalyst_score": parsed["catalyst_score"],
                    "summary": parsed["summary"],
                    "published_at": parsed["published_at"],
                    "date": parsed["date"],
                    "source_url": parsed["source_url"],
                    "extractor": parsed["extractor"],
                    "field_sources": {
                        k: parsed["source_url"]
                        for k in ("bonus_pct", "cash_div_pct", "right_share_ratio")
                        if parsed[k] is not None
                    },
                }
            else:
                if parsed["catalyst_type"] not in existing["catalyst_types"]:
                    existing["catalyst_types"].append(parsed["catalyst_type"])
                existing["lockin_expiry_warning"] = existing["lockin_expiry_warning"] or parsed["lockin_expiry_warning"]
                existing["dilution_pressure"] = max(existing["dilution_pressure"], parsed["dilution_pressure"])
                existing["catalyst_score"] = round(
                    max(-1.0, min(1.0, existing["catalyst_score"] + 0.5 * parsed["catalyst_score"])), 3
                )
                # Newer notice overwrites per-field while recording provenance (M15)
                for field in ("bonus_pct", "cash_div_pct", "right_share_ratio"):
                    if parsed[field] is not None:
                        existing[field] = parsed[field]
                        existing["field_sources"][field] = parsed["source_url"]
                if parsed["date"] and (not existing["date"] or str(parsed["date"]) >= str(existing["date"])):
                    existing["date"] = parsed["date"]
                    existing["published_at"] = parsed["published_at"]
                    existing["summary"] = parsed["summary"]
                    existing["source_url"] = parsed["source_url"]
                if parsed["extractor"] != existing["extractor"]:
                    existing["extractor"] = "mixed"

    # Keep recentCatalysts newest-first for UI display
    recent_catalysts.reverse()

    now_npt = datetime.now(NPT_TZ)
    today_str = now_npt.strftime("%Y-%m-%d")
    llm_count = sum(1 for r in announcements_extracted if str(r.get("extractor", "")).startswith("inkling-2"))
    det_count = len(announcements_extracted) - llm_count

    return {
        "extracted_at": now_npt.isoformat(),
        "date": today_str,
        "extractor_mode": mode_label,
        "extractor_counts": {"inkling_2": llm_count, "deterministic": det_count},
        "inkling_configured": client.is_configured(),
        "inkling_model": client.model,
        "nrbMacro": nrb_macro,
        "ticker_count": len(by_symbol),
        "bySymbol": by_symbol,
        "announcementsExtracted": announcements_extracted,
        "recentCatalysts": recent_catalysts[:25],
    }


def main():
    if not os.path.exists(RAW_IN):
        print(f"Error: {RAW_IN} not found. Run scrape_filings.py first.")
        sys.exit(1)

    with open(RAW_IN, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    client = InklingClient()
    features = extract_all(raw_payload, client)

    with open(FEATURES_OUT, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    os.makedirs(HISTORY_DIR, exist_ok=True)
    # Unique timestamped archive + latest daily pointer so same-day reruns never erase history (M10)
    ts_tag = datetime.now(NPT_TZ).strftime("%Y-%m-%d_%H%M%S")
    hist_path = os.path.join(HISTORY_DIR, f"{ts_tag}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    print(f"  NRB Macro Stance: {features['nrbMacro']['stance'].upper()} (scale={features['nrbMacro']['macro_exposure_scale']})")
    print(f"  Tickers with live catalysts: {features['ticker_count']}")
    print(f"  Saved: {FEATURES_OUT} (+ {hist_path})")


if __name__ == "__main__":
    main()
