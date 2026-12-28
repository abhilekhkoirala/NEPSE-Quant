"""
Stage 1B — Inkling-2 Structured Feature Extractor for NEPSE & NRB Filings
=========================================================================
Reads raw filings (`nepse_filings_raw.json`) and live fundamentals
(`nepse_fundamentals.json`) and produces strictly structured, point-in-time
features (`nepse_filing_features.json` + `filing_features_history/YYYY-MM-DD_HHMMSS.json`):

  1. `nrbMacro`: Nepal Rastra Bank monetary/liquidity regime parsed from
     official NRB Monetary Policy & Review PDFs:
       - stance: "accommodative" | "neutral" | "tightening"
       - policy_rate_pct / interbank_rate_pct / bank_rate_pct
       - margin_lending_stance: "easing" | "neutral" | "tightening"
       - macro_exposure_scale: float in [0.75, 1.00] (long-only cash account)
       - cited_signals: list[str]
  2. `announcementsExtracted`: Per-announcement extracted records (1-to-1
     uncorrupted labels for SFT dataset building).
  3. `bySymbol`: Per-ticker date-ordered merged corporate catalysts for live
     portfolio overlay (preserves newest-first listing order for undated notices).
"""

import json
import math
import os
import re
import sys
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import InklingClient

PARSER_VERSION = 2  # Bump whenever extraction/label semantics change (R3)
RAW_IN = "nepse_filings_raw.json"
FEATURES_OUT = "nepse_filing_features.json"
HISTORY_DIR = "filing_features_history"
NPT_TZ = timezone(timedelta(hours=5, minutes=45))

# Shared prompt budget across BOTH SFT training and production inference (M22)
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

_RATE_LABEL_RE = re.compile(
    r"(?:\bpolicy\s+rate\b|\bbank\s+rate\b|\binter[\s-]*bank\s+rate\b|\bstanding\s+liquidity\b|"
    r"\bdeposit\s+collection\b|\bcrr\b|\bslr\b|नीतिगत\s+दर|बैंक\s+दर|अन्तर[\s-]*बैंक\s+दर)",
    re.IGNORECASE,
)

_MACRO_CONTEXT_RE = re.compile(
    r"(?:\bmargin\s+lending\b|\bshare\s+collateral\b|\bmonetary\s+policy\b|"
    r"शेयर\s+धितो|मार्जिन\s+कर्जा|मौद्रिक\s+नीति|\bforeign\s+exchange\s+reserves?\b|विदेशी\s+विनिमय)",
    re.IGNORECASE,
)


def _safe_float(val, default: float) -> float:
    """Parse float safely without crashing on None, bool, or non-numeric strings (C7)."""
    if val is None or isinstance(val, bool):
        return default
    try:
        out = float(val)
        return out if math.isfinite(out) else default
    except (TypeError, ValueError):
        return default


def _norm_digits(text: str) -> str:
    return (text or "").translate(_DEVANAGARI_DIGITS)


def _normalize_rate_text(text: str) -> str:
    """Normalize Devanagari digits, dashes, and wrapped single line breaks (R2)."""
    s = _norm_digits(text)
    s = re.sub(r"[\u2010-\u2015\u2212]", "-", s)
    s = s.replace("\r\n", "\n").replace("\r", "\n")
    # Join wrapped single newlines inside a paragraph (PDF wrap: "नीतिगत दर\n4.25%")
    # while preserving double-newline paragraph breaks.
    s = re.sub(r"(?<!\n)\n(?!\n)", " ", s)
    s = re.sub(r"[ \t]+", " ", s)
    return s


def select_nrb_excerpt(text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Rank sentences containing an explicit rate label + number FIRST (Tier 3),
    then margin/policy context sentences (Tier 2), then opening context (Tier 1),
    preserving original document order within `max_chars` (R1).

    Prevents long page-1 boilerplate mentioning 'inflation'/'liquidity' from
    crowding out policy/bank/interbank rate sentences on page 2+.
    """
    raw = (text or "").strip()
    if len(raw) <= max_chars:
        return raw

    norm = _normalize_rate_text(raw)
    # Split into sentence-sized units so a single 2500-char page cannot eat the whole budget
    units = []
    for para in re.split(r"\n{2,}", norm):
        para = para.strip()
        if not para:
            continue
        for sent in re.split(r"(?<=[।;])\s+|(?<!\d)\.\s+", para):
            sent = sent.strip()
            if not sent:
                continue
            # Cap oversized sentence chunks at 450 chars so multiple rate sentences always fit
            if len(sent) > 450:
                for i in range(0, len(sent), 450):
                    units.append(sent[i : i + 450].strip())
            else:
                units.append(sent)

    if not units:
        return norm[:max_chars]

    scored = []
    for idx, u in enumerate(units):
        has_rate_lbl = bool(_RATE_LABEL_RE.search(u))
        has_num = bool(re.search(r"\d", u))
        if has_rate_lbl and has_num:
            tier = 3
        elif has_rate_lbl or _MACRO_CONTEXT_RE.search(u):
            tier = 2
        else:
            tier = 1
        scored.append((tier, idx, u))

    # Select highest-priority sentences first (within each tier, earliest first)
    scored.sort(key=lambda item: (-item[0], item[1]))
    picked = []
    used = 0
    for tier, idx, u in scored:
        sep = 2 if picked else 0
        if used + len(u) + sep <= max_chars:
            picked.append((idx, u))
            used += len(u) + sep
        elif tier == 3 and used + 120 <= max_chars:
            # Always fit rate-bearing sentences even if slightly trimmed
            rem = max_chars - used - sep
            picked.append((idx, u[:rem]))
            used += rem + sep

    picked.sort(key=lambda pair: pair[0])
    out = "\n\n".join(u for _, u in picked)
    return out[:max_chars]


def build_nrb_user_prompt(title: str, text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Single shared NRB user-prompt formatter for BOTH SFT training and live inference (M22)."""
    excerpt = select_nrb_excerpt(text, max_chars=max_chars)
    return f"Document Title: {title or 'NRB Report'}\nExcerpt:\n{excerpt}"


def build_corp_user_prompt(tickers: list, notice_text: str, max_chars: int = 1600) -> str:
    """Single shared corporate-announcement prompt formatter for BOTH SFT and live inference (M22)."""
    t_str = ", ".join(tickers) if tickers else "UNKNOWN"
    return f"Tickers: {t_str}\nNotice: {(notice_text or '').strip()[:max_chars]}"


def _extract_rate_value_with_span(segment: str) -> "tuple[float | None, int]":
    """Extract a percentage rate and its end offset inside `segment` (R2).

    Handles:
      - 'from 5.0% to 4.5%' / '5.0 प्रतिशतबाट घटाई 4.5%' -> returns 4.5
      - 'raised by 0.5 percentage points to 5.5 percent' -> ignores 0.5 delta, returns 5.5
      - '4.25%' / '4.25 percent' / '4.25 प्रतिशत' / 'at 2.9' -> returns exact value & span end
    """
    # 1. Explicit delta + target: "by 0.5 percentage points to 5.5 percent" / "50 bps to 5.5%"
    delta_to_re = re.compile(
        r"\bby\s+\d+(?:\.\d+)?\s*(?:percentage\s+points?|basis\s+points?|bps|pp)\s*"
        r"(?:to|at)\s*(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?",
        re.IGNORECASE,
    )
    m_dt = delta_to_re.search(segment)
    if m_dt:
        return float(m_dt.group(1)), m_dt.end()

    # 2. Explicit transition: "5.0% to 4.5%", "5.0 प्रतिशतबाट घटाई 4.5 प्रतिशत"
    trans_re = re.compile(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?\s*"
        r"(?:\bto\b|बाट\s*(?:घटाई|घटाइ|बढाई|बढाइ|कम\s*गरी|वृद्धि\s*गरी)?)\s*"
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?",
        re.IGNORECASE,
    )
    m_tr = trans_re.search(segment)
    if m_tr:
        return float(m_tr.group(2)), m_tr.end()

    # 3. Mask out standalone "by X percentage points / bps" deltas so they aren't misread as rates (R2)
    masked = re.sub(
        r"\bby\s+\d+(?:\.\d+)?\s*(?:percentage\s+points?|basis\s+points?|bps|pp)\b",
        lambda m: " " * len(m.group(0)),
        segment,
        flags=re.IGNORECASE,
    )
    masked = re.sub(
        r"\d+(?:\.\d+)?\s*(?:प्रतिशत\s*बिन्दु|आधार\s*बिन्दु)(?:ले)?",
        lambda m: " " * len(m.group(0)),
        masked,
    )

    # 4. Single rate value with % / percent / प्रतिशत
    m_single = re.search(r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)", masked, re.IGNORECASE)
    if m_single:
        return float(m_single.group(1)), m_single.end()

    # 5. Fallback when label says "at 2.9" / "is 4.25" without trailing %
    m_at = re.search(r"(?:\bat\b|\bis\b|\bto\b|=|:)\s*(\d+(?:\.\d+)?)\b", masked, re.IGNORECASE)
    if m_at:
        val = float(m_at.group(1))
        if 0.0 <= val <= 30.0:
            return val, m_at.end()
    return None, 0


def _extract_labeled_rate(text: str, label_pattern: str, window: int = 90) -> "tuple[float | None, tuple[int, int] | None]":
    """Find `label_pattern` and parse its rate within `window` chars, stopping at
    clause/sentence boundaries AND returning the exact matched (start, end) span (R2)."""
    for m in re.finditer(label_pattern, text, re.IGNORECASE):
        tail = text[m.end() : m.end() + window]
        # Stop at sentence break (newline, danda, semicolon, period) or another rate label
        tail = re.split(r"[\n।;]|(?<!\d)\.(?!\d)", tail)[0]
        val, rel_end = _extract_rate_value_with_span(tail)
        if val is not None:
            return val, (m.start(), m.end() + rel_end)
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

    # 1. Policy rate (handles wrapped lines, 'percent', 'from X to Y', 'by X percentage points to Y')
    policy_rate, _ = _extract_labeled_rate(text, r"(?:\bpolicy\s+rate\b|नीतिगत\s+दर)")

    # 2. Interbank rate FIRST, stripping ONLY the exact matched interbank label+value spans
    #    so 'Interbank rate 2.9% and bank rate 5.75%' preserves 'bank rate 5.75%' (R2).
    interbank_label = r"(?:\binter[\s-]*bank\s+rate\b|अन्तर[\s-]*बैंक\s+दर)"
    interbank_rate, _ = _extract_labeled_rate(text, interbank_label)

    # Remove every interbank label + its own numeric value span (never blind 60-char deletion!)
    text_without_interbank = text
    while True:
        _, span = _extract_labeled_rate(text_without_interbank, interbank_label)
        if span is None:
            # Also strip bare interbank label mentions without numbers so 'bank rate' inside 'interbank rate' can't match
            cleaned = re.sub(interbank_label, " ", text_without_interbank, flags=re.IGNORECASE)
            text_without_interbank = cleaned
            break
        s_idx, e_idx = span
        text_without_interbank = (
            text_without_interbank[:s_idx] + (" " * (e_idx - s_idx)) + text_without_interbank[e_idx:]
        )

    # 3. Bank rate (strictly separate from interbank rate)
    bank_rate, _ = _extract_labeled_rate(text_without_interbank, r"(?:\bbank\s+rate\b|बैंक\s+दर)")

    # 4. Sentence-scoped, word-bounded easing/tightening cues (M13)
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
        "published_at": primary.get("published_at") if "published_at" in primary else primary.get("date"),
        "first_seen_at": primary.get("first_seen_at"),
        "extractor": "deterministic",
    }


def deterministic_parse_announcement(ann: dict) -> dict:
    """Deterministic parser for Merolagani NEPSE corporate announcements (M14, N6)."""
    text = _normalize_rate_text(ann.get("text") or ann.get("title") or "")
    low = text.lower()

    bonus_pct = None
    cash_div_pct = None
    right_ratio = None

    m_bonus = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent)\s*bonus\b|\bbonus\s*(?:share)?\s*(?:of|at|@)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent)\b",
        low,
    )
    if m_bonus:
        bonus_pct = float(m_bonus.group(1) or m_bonus.group(2))

    m_cash = re.search(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent)\s*cash\s*dividend|\bcash\s*dividend\s*(?:of|at|@)?\s*(\d+(?:\.\d+)?)\s*(?:%|percent)\b",
        low,
    )
    if m_cash:
        cash_div_pct = float(m_cash.group(1) or m_cash.group(2))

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
        dilution_pressure = min(1.0, right_ratio * 0.65) if right_ratio is not None else 0.35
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

    pub = ann.get("published_at") if "published_at" in ann else ann.get("date")
    return {
        "catalyst_type": ctype,
        "bonus_pct": bonus_pct,
        "cash_div_pct": cash_div_pct,
        "right_share_ratio": round(right_ratio, 4) if right_ratio is not None else None,
        "lockin_expiry_warning": lockin_warn,
        "dilution_pressure": round(dilution_pressure, 3),
        "catalyst_score": round(max(-1.0, min(1.0, score)), 3),
        "summary": (ann.get("title") or "")[:200],
        "published_at": pub,
        "first_seen_at": ann.get("first_seen_at"),
        "date": pub,
        "source_url": ann.get("url"),
        "extractor": "deterministic",
    }


def extract_all(raw_payload: dict, client: InklingClient) -> dict:
    use_llm = client.is_reachable()
    mode_label = f"inkling-2 ({client.model})" if use_llm else "deterministic"
    print(f"  Extraction engine: {mode_label}")

    # 1. NRB Macro extraction (shared prompt builder with SFT — M22, null-safe — C7)
    nrb_docs = raw_payload.get("nrb_documents") or []
    nrb_macro = None
    if use_llm and nrb_docs:
        primary = nrb_docs[0]
        user_prompt = build_nrb_user_prompt(primary.get("title") or "", primary.get("text") or "")
        llm_res = client.extract_json(NRB_SYSTEM_PROMPT, user_prompt, max_tokens=1200)
        if llm_res and llm_res.get("stance") in ("accommodative", "neutral", "tightening"):
            scale = _safe_float(llm_res.get("macro_exposure_scale"), 1.0)
            nrb_macro = {
                "stance": llm_res["stance"],
                "margin_lending_stance": llm_res.get("margin_lending_stance") or "neutral",
                "policy_rate_pct": llm_res.get("policy_rate_pct") if isinstance(llm_res.get("policy_rate_pct"), (int, float)) and not isinstance(llm_res.get("policy_rate_pct"), bool) else None,
                "interbank_rate_pct": llm_res.get("interbank_rate_pct") if isinstance(llm_res.get("interbank_rate_pct"), (int, float)) and not isinstance(llm_res.get("interbank_rate_pct"), bool) else None,
                "bank_rate_pct": llm_res.get("bank_rate_pct") if isinstance(llm_res.get("bank_rate_pct"), (int, float)) and not isinstance(llm_res.get("bank_rate_pct"), bool) else None,
                "macro_exposure_scale": round(max(0.75, min(1.0, scale)), 3),
                "summary": str(llm_res.get("summary") or "")[:300],
                "cited_signals": [str(x)[:160] for x in (llm_res.get("cited_signals") or [])[:5]],
                "source_title": primary.get("title"),
                "source_url": primary.get("url"),
                "pages": primary.get("pages", 0),
                "published_at": primary.get("published_at") if "published_at" in primary else primary.get("date"),
                "first_seen_at": primary.get("first_seen_at"),
                "extractor": f"inkling-2:{client.model}",
            }
    if nrb_macro is None:
        nrb_macro = deterministic_parse_nrb(nrb_docs)

    # 2. Per-announcement extraction (1-to-1) & oldest->newest merge for bySymbol (R4, M15).
    #    Listings arrive newest-first (index 0 = newest), so reversing ties via -orig_idx
    #    guarantees newer notices always win even when dates are missing!
    indexed_anns = list(enumerate(raw_payload.get("announcements") or []))
    indexed_anns.sort(
        key=lambda pair: (
            1 if (pair[1].get("published_at") or pair[1].get("date")) else 0,
            str(pair[1].get("published_at") or pair[1].get("date") or ""),
            -pair[0],
        )
    )

    by_symbol = {}
    announcements_extracted = []
    recent_catalysts = []

    for _, ann in indexed_anns:
        tickers = ann.get("tickers") or []
        parsed = None
        if use_llm and tickers:
            user_prompt = build_corp_user_prompt(tickers, ann.get("text") or ann.get("title") or "")
            llm_c = client.extract_json(CORP_SYSTEM_PROMPT, user_prompt, max_tokens=600)
            if llm_c and "catalyst_type" in llm_c:
                # C7: Use _safe_float so null/malformed LLM numeric fields never abort extraction!
                dil = _safe_float(llm_c.get("dilution_pressure"), 0.0)
                cscore = _safe_float(llm_c.get("catalyst_score"), 0.0)
                pub = ann.get("published_at") if "published_at" in ann else ann.get("date")
                parsed = {
                    "catalyst_type": str(llm_c.get("catalyst_type") or "other"),
                    "bonus_pct": llm_c.get("bonus_pct") if isinstance(llm_c.get("bonus_pct"), (int, float)) and not isinstance(llm_c.get("bonus_pct"), bool) else None,
                    "cash_div_pct": llm_c.get("cash_div_pct") if isinstance(llm_c.get("cash_div_pct"), (int, float)) and not isinstance(llm_c.get("cash_div_pct"), bool) else None,
                    "right_share_ratio": llm_c.get("right_share_ratio") if isinstance(llm_c.get("right_share_ratio"), (int, float)) and not isinstance(llm_c.get("right_share_ratio"), bool) else None,
                    "lockin_expiry_warning": bool(llm_c.get("lockin_expiry_warning", False)),
                    "dilution_pressure": round(max(0.0, min(1.0, dil)), 3),
                    "catalyst_score": round(max(-1.0, min(1.0, cscore)), 3),
                    "summary": str(llm_c.get("summary") or ann.get("title") or "")[:200],
                    "published_at": pub,
                    "first_seen_at": ann.get("first_seen_at"),
                    "date": pub,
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
                    "first_seen_at": parsed["first_seen_at"],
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
                for field in ("bonus_pct", "cash_div_pct", "right_share_ratio"):
                    if parsed[field] is not None:
                        existing[field] = parsed[field]
                        existing["field_sources"][field] = parsed["source_url"]
                # Later item in oldest->newest order is newer (dated OR reversed undated listing)
                existing["date"] = parsed["date"] or existing["date"]
                existing["published_at"] = parsed["published_at"] or existing["published_at"]
                existing["first_seen_at"] = parsed["first_seen_at"] or existing["first_seen_at"]
                existing["summary"] = parsed["summary"]
                existing["source_url"] = parsed["source_url"]
                if parsed["extractor"] != existing["extractor"]:
                    existing["extractor"] = "mixed"

    recent_catalysts.reverse()

    now_npt = datetime.now(NPT_TZ)
    today_str = now_npt.strftime("%Y-%m-%d")
    llm_count = sum(1 for r in announcements_extracted if str(r.get("extractor", "")).startswith("inkling-2"))
    det_count = len(announcements_extracted) - llm_count

    return {
        "parser_version": PARSER_VERSION,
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
    ts_tag = datetime.now(NPT_TZ).strftime("%Y-%m-%d_%H%M%S")
    hist_path = os.path.join(HISTORY_DIR, f"{ts_tag}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    print(f"  NRB Macro Stance: {features['nrbMacro']['stance'].upper()} (scale={features['nrbMacro']['macro_exposure_scale']})")
    print(f"  Tickers with live catalysts: {features['ticker_count']}")
    print(f"  Saved: {FEATURES_OUT} (+ {hist_path})")


if __name__ == "__main__":
    main()
