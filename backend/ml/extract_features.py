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
import time
from datetime import datetime, timezone, timedelta

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import InklingClient

PARSER_VERSION = 5  # Bump whenever extraction/label semantics change (R3/S1/T1/Preeti)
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

# Legacy non-Unicode Nepali font (Preeti / Kantipur / Sagarmatha) signature tokens & mid-word glyph patterns
_PREETI_TOKENS = (
    "sf]", "df}", "gLlt", "cfly{s", "jif{", "k|lt", "a}+s",
    "/fi6", "sfof{no", "ul/Psf", "ePsf", "d'b|f", "Aofhb/", "t/ntf",
)
_PREETI_WEIRD_WORD_RE = re.compile(
    r"[A-Za-z][{}\[\]|\\+~`][A-Za-z]|[A-Za-z][\]}](?:\s|$)|[A-Za-z]{2,}/[A-Za-z]{2,}"
)


def is_garbled_preeti_text(text: str) -> bool:
    """Detect legacy non-Unicode Nepali font encodings (Preeti/Kantipur/Sagarmatha)
    whose raw PDF text extraction produces ASCII gibberish like
    'cfly{s jif{ @)*@÷*# sf] df}lb|s gLlt'.

    Returns False for clean English, clean Unicode Devanagari, or mixed text.
    """
    s = (text or "").strip()
    if len(s) < 40:
        return False
    sample = s[:8000]
    dev_chars = sum(1 for c in sample if "\u0900" <= c <= "\u097f")
    if dev_chars >= 30 and (dev_chars / max(1, len(sample))) >= 0.05:
        return False

    token_hits = sum(sample.count(tok) for tok in _PREETI_TOKENS)
    words = sample.split()
    n_words = max(1, len(words))
    weird_ratio = len(_PREETI_WEIRD_WORD_RE.findall(sample)) / n_words

    if token_hits >= 3 and weird_ratio >= 0.05:
        return True
    if weird_ratio >= 0.18 and n_words >= 15:
        return True
    return False


# T4: Support one-word 'अन्तरबैंक ब्याजदर' as well as spaced/hyphenated variants
_INTERBANK_LABEL_PAT = r"(?:\binter[\s-]*bank(?:\s+interest)?\s+rate\b|अन्तर[\s-]*बैंक(?:\s*ब्याज)?[\s-]*दर)"

_RATE_LABEL_RE = re.compile(
    r"(?:\bpolicy\s+rate\b|" + _INTERBANK_LABEL_PAT + r"|\bbank\s+rate\b|\bstanding\s+liquidity\b|"
    r"\bdeposit\s+collection\b|\bcrr\b|\bslr\b|नीतिगत\s+दर|बैंक\s+दर)",
    re.IGNORECASE,
)

# S1/T3: Boundary indicator labels used both to avoid joining separate table rows across newlines
# and to truncate a label's search window before another rate/macro indicator begins.
# NOTE: interbank patterns MUST precede bank rate patterns in alternation!
# T3: 'interest rate corridor' / 'ब्याजदर करिडोर' intentionally excluded (framework phrase, not a separate rate).
_INDICATOR_LABEL_PATTERN = (
    r"(?:" + _INTERBANK_LABEL_PAT + r"|"
    r"\bpolicy\s+rate\b|"
    r"\bbank\s+rate\b|"
    r"\bstanding\s+liquidity(?:\s+facility)?(?:\s+rate)?\b|"
    r"\bslf\s+rate\b|"
    r"\bdeposit\s+collection(?:\s+rate)?\b|"
    r"\b(?:cash\s+reserve\s+ratio|crr)\b|"
    r"\b(?:statutory\s+liquidity\s+ratio|slr)\b|"
    r"\breverse\s+repo(?:\s+rate)?\b|"
    r"\brepo\s+rate\b|"
    r"\bbase\s+rate\b|"
    r"\bweighted\s+average\s+(?:deposit|lending|interest)\s+rate\b|"
    r"\b(?:cpi\s+|consumer\s+price\s+)?inflation(?:\s+rate)?\b|"
    r"\b(?:gdp|economic|credit|broad\s+money)\s+growth(?:\s+rate)?\b|"
    r"नीतिगत\s+दर|"
    r"बैंक\s+दर|"
    r"निक्षेप\s+संकलन\s+दर|"
    r"स्थायी\s+तरलता(?:\s+सुविधा)?(?:\s+दर)?|"
    r"अनिवार्य\s+नगद\s+मौज्दात|"
    r"वैधानिक\s+तरलता\s+अनुपात|"
    r"मुद्रास्फीति(?:\s+दर)?|"
    r"आर्थिक\s+वृद्धि(?:\s+दर)?)"
)
_INDICATOR_LABEL_RE = re.compile(_INDICATOR_LABEL_PATTERN, re.IGNORECASE)
_LINE_START_INDICATOR_RE = re.compile(
    r"^\s*(?:[-•*]|\d+[.)])?\s*" + _INDICATOR_LABEL_PATTERN,
    re.IGNORECASE,
)

# T1/T2: Sentence boundary splitter that treats '.' followed by whitespace/EOL as a
# sentence break (including after years like 'in 2026. Remittances...'), while
# preserving decimal numbers ('4.25') and common currency/title abbreviations ('Rs. 7,200').
_SENTENCE_SPLIT_RE = re.compile(
    r"[\n।;]+|(?<!\bRs)(?<!\bNo)(?<!\bDr)(?<!\bMr)\.(?=\s|$)|(?<!\d)\.(?!\d)"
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
    """Normalize Devanagari digits, dashes, and wrapped single line breaks (R2/S1).

    Joins a single line break ONLY when the next line does NOT begin with a new
    rate or macro indicator label (so PDF wraps like 'नीतिगत दर\\n4.25%' join,
    while table rows like 'Policy Rate\\nBank Rate 5.75%' stay separate).
    """
    s = _norm_digits(text)
    s = re.sub(r"[\u2010-\u2015\u2212]", "-", s)
    s = s.replace("\r\n", "\n").replace("\r", "\n")

    lines = s.split("\n")
    merged = []
    for line in lines:
        stripped = re.sub(r"[ \t]+", " ", line).strip()
        if not stripped:
            merged.append("")
            continue
        if merged and merged[-1] != "" and not _LINE_START_INDICATOR_RE.match(stripped):
            merged[-1] = f"{merged[-1]} {stripped}"
        else:
            merged.append(stripped)
    return "\n".join(merged)


def _trim_at_whitespace(text: str, limit: int) -> str:
    """Trim `text` to at most `limit` chars without cutting mid-word or mid-number (T5)."""
    if len(text) <= limit:
        return text
    if limit <= 0:
        return ""
    if not text[limit - 1].isspace() and not text[limit].isspace():
        ws = text.rfind(" ", 0, limit)
        if ws > 0:
            return text[:ws].rstrip()
    return text[:limit].rstrip()


def select_nrb_excerpt(text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Rank sentences containing an explicit rate label + number FIRST (Tier 3),
    then margin/policy context sentences (Tier 2), then opening context (Tier 1),
    preserving original document order within `max_chars` (R1/S6/T5).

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
        for sent in _SENTENCE_SPLIT_RE.split(para):
            sent = sent.strip()
            if not sent:
                continue
            # S6/T5: Cap oversized chunks at 450 chars WITH 150-char overlap (stride=300),
            # cutting ONLY on whitespace boundaries so numbers like '4.25' are never truncated to '4'.
            if len(sent) > 450:
                stride = 300
                i = 0
                n = len(sent)
                while i < n:
                    start = i
                    if start > 0 and not sent[start - 1].isspace() and not sent[start].isspace():
                        next_ws = sent.find(" ", start)
                        if next_ws != -1 and next_ws < start + 60:
                            start = next_ws + 1
                    end = min(n, i + 450)
                    if end < n and not sent[end - 1].isspace() and not sent[end].isspace():
                        prev_ws = sent.rfind(" ", start, end)
                        if prev_ws > start:
                            end = prev_ws
                    chunk = sent[start:end].strip()
                    if chunk:
                        units.append(chunk)
                    if i + 450 >= n:
                        break
                    i += stride
            else:
                units.append(sent)

    if not units:
        return _trim_at_whitespace(norm, max_chars)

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
            # Always fit rate-bearing sentences without cutting mid-number (T5)
            rem = max_chars - used - sep
            trimmed = _trim_at_whitespace(u, rem)
            if trimmed:
                picked.append((idx, trimmed))
                used += len(trimmed) + sep

    picked.sort(key=lambda pair: pair[0])
    out = "\n\n".join(u for _, u in picked)
    return _trim_at_whitespace(out, max_chars)


def build_nrb_user_prompt(title: str, text: str, max_chars: int = NRB_EXCERPT_MAX_CHARS) -> str:
    """Single shared NRB user-prompt formatter for BOTH SFT training and live inference (M22)."""
    excerpt = select_nrb_excerpt(text, max_chars=max_chars)
    return f"Document Title: {title or 'NRB Report'}\nExcerpt:\n{excerpt}"


def build_corp_user_prompt(tickers: list, notice_text: str, max_chars: int = 1600) -> str:
    """Single shared corporate-announcement prompt formatter for BOTH SFT and live inference (M22)."""
    t_str = ", ".join(tickers) if tickers else "UNKNOWN"
    return f"Tickers: {t_str}\nNotice: {(notice_text or '').strip()[:max_chars]}"


def _mask_delta_phrases(segment: str) -> str:
    """Replace English & Nepali percentage-point / basis-point delta phrases with
    equal-length spaces BEFORE transition/rate matching so deltas like
    'by 0.5 percentage points' or '०.५ प्रतिशत बिन्दुले' never get read as rates (R2/S1)."""
    masked = re.sub(
        r"\bby\s+\d+(?:\.\d+)?\s*(?:percentage\s+points?|basis\s+points?|bps|pp)\b",
        lambda m: " " * len(m.group(0)),
        segment,
        flags=re.IGNORECASE,
    )
    masked = re.sub(
        r"\d+(?:\.\d+)?\s*(?:प्रतिशत\s*बिन्दु|आधार\s*बिन्दु)(?:ले|मा)?",
        lambda m: " " * len(m.group(0)),
        masked,
    )
    return masked


def _extract_rate_value_with_span(segment: str) -> "tuple[float | None, int]":
    """Extract a percentage rate and its end offset inside `segment` (R2/S1).

    Handles:
      - 'from 5.0% to 4.5%' / '5.0 प्रतिशतबाट घटाई 4.5%' / '5.0 प्रतिशतबाट घटाएर 4.5%' -> 4.5
      - '5.0 प्रतिशतबाट 0.5 प्रतिशत बिन्दुले घटाई 4.5 प्रतिशत' -> ignores 0.5 delta, returns 4.5
      - 'raised by 0.5 percentage points to 5.5 percent' -> ignores 0.5 delta, returns 5.5
      - '4.25%' / '4.25 percent' / '4.25 प्रतिशत' / 'at 2.9' -> returns exact value & span end
    """
    # 1. Mask out English & Nepali percentage-point / bps deltas FIRST (preserving offsets!)
    masked = _mask_delta_phrases(segment)

    # 2. Explicit transition: "5.0% to 4.5%", "5.0 प्रतिशतबाट घटाई/घटाएर/बढाई/बढाएर 4.5 प्रतिशत"
    trans_re = re.compile(
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?\s*"
        r"(?:\bto\b|बाट\s*(?:घटाई|घटाइ|घटाएर|बढाई|बढाइ|बढाएर|कम\s*गरी|वृद्धि\s*गरी)?)\s*"
        r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)?",
        re.IGNORECASE,
    )
    m_tr = trans_re.search(masked)
    if m_tr:
        return float(m_tr.group(2)), m_tr.end()

    # 3. Single rate value with % / percent / प्रतिशत
    m_single = re.search(r"(\d+(?:\.\d+)?)\s*(?:%|percent|प्रतिशत)", masked, re.IGNORECASE)
    if m_single:
        return float(m_single.group(1)), m_single.end()

    # 4. Fallback when label says "at 2.9" / "is 4.25" / "to 5.5" without trailing %
    m_at = re.search(r"(?:\bat\b|\bis\b|\bto\b|=|:)\s*(\d+(?:\.\d+)?)\b", masked, re.IGNORECASE)
    if m_at:
        val = float(m_at.group(1))
        if 0.0 <= val <= 30.0:
            return val, m_at.end()
    return None, 0


def _bracket_spans(text: str) -> list:
    """Return (start, end) spans of parenthetical/bracketed phrases like '(repo rate)' (T3)."""
    return [(m.start(), m.end()) for m in re.finditer(r"\([^)]*\)|\[[^\]]*\]", text)]


def _in_spans(pos: int, spans: list) -> bool:
    return any(s <= pos < e for s, e in spans)


def _extract_labeled_rate(text: str, label_pattern: str, window: int = 90) -> "tuple[float | None, tuple[int, int] | None]":
    """Find `label_pattern` and parse its rate within `window` chars, stopping at
    sentence boundaries, contrast clauses, 'unchanged' without an explicit value,
    unrelated-subject clauses, and non-parenthetical subsequent indicator labels (R2/S1/T2/T3)."""
    for m in re.finditer(label_pattern, text, re.IGNORECASE):
        tail = text[m.end() : m.end() + window]
        # T1/T2: Stop at sentence/line break (including '.' after a year like 'in 2026. Remittances...')
        tail = _SENTENCE_SPLIT_RE.split(tail)[0]

        # T2: Stop at clause-contrast conjunctions introducing a different topic
        m_clause = re.search(
            r"\b(?:while|whereas|although|though|however|meanwhile|but)\b|जबकि|यद्यपि",
            tail,
            re.IGNORECASE,
        )
        if m_clause:
            tail = tail[: m_clause.start()]

        # T2: Stop at 'unchanged'/'यथावत' UNLESS directly followed by an explicit rate ('unchanged at 4.25%')
        m_unch = re.search(r"\b(?:unchanged|intact)\b|यथावत", tail, re.IGNORECASE)
        if m_unch:
            after_unch = tail[m_unch.end() :]
            m_direct = re.match(
                r"^\s*(?:at\b|[:=])?\s*\d+(?:\.\d+)?\s*(?:%|percent|प्रतिशत)?",
                after_unch,
                re.IGNORECASE,
            )
            if m_direct:
                tail = tail[: m_unch.end() + m_direct.end()]
            else:
                tail = tail[: m_unch.start()]

        # T2: Stop at an 'and <new-subject> <movement-verb>' clause ('...and remittances rose 12.5%')
        m_new_subj = re.search(
            r"\band\s+(?!the\s+(?:same|rate|policy|bank)\b)[A-Za-z]+(?:\s+[A-Za-z]+){0,3}\s+"
            r"(?:rose|grew|increased|fell|declined|dropped|expanded|reached|stood)\b",
            tail,
            re.IGNORECASE,
        )
        if m_new_subj:
            tail = tail[: m_new_subj.start()]

        # S1/T3: Stop at the next rate or macro indicator label, SKIPPING parenthetical aliases like '(repo rate)'
        b_spans = _bracket_spans(tail)
        for m_next in _INDICATOR_LABEL_RE.finditer(tail):
            if not _in_spans(m_next.start(), b_spans):
                tail = tail[: m_next.start()]
                break

        val, rel_end = _extract_rate_value_with_span(tail)
        if val is not None:
            return val, (m.start(), m.end() + rel_end)
    return None, None


def _parse_paired_rate_list(sent: str) -> "tuple[bool, dict]":
    """Parse ordered indicator lists — BOTH 'respectively'/'क्रमशः' sentences AND
    compound-subject paired lists like 'Policy rate and bank rate are 4.25% and 5.75%' (S1/T4).

    Returns `(is_paired_list_sentence, parsed_rates_dict)`. When `is_paired_list_sentence`
    is True, the caller excludes `sent` from single-label scanning so mismatched/ambiguous
    lists safely yield None instead of cross-assigning a rate to the wrong label.
    """
    has_resp = bool(re.search(r"\brespectively\b|क्रमशः", sent, re.IGNORECASE))

    # Collect non-parenthetical indicator labels in document order
    b_spans = _bracket_spans(sent)
    labels = []
    for m in _INDICATOR_LABEL_RE.finditer(sent):
        if _in_spans(m.start(), b_spans):
            continue
        lbl = m.group(0).lower()
        if re.search(r"inter[\s-]*bank|अन्तर[\s-]*बैंक", lbl):
            labels.append(("interbank_rate_pct", m.start(), m.end()))
        elif re.search(r"policy\s+rate|नीतिगत\s+दर", lbl):
            labels.append(("policy_rate_pct", m.start(), m.end()))
        elif re.search(r"bank\s+rate|बैंक\s+दर", lbl):
            labels.append(("bank_rate_pct", m.start(), m.end()))
        else:
            labels.append((None, m.start(), m.end()))

    if len(labels) < 2:
        return has_resp, {}

    # Check if labels form a contiguous compound subject (only list connectors between them, no numbers/verbs)
    connector_re = re.compile(r"^\s*(?:,|and|&|र|तथा|the|a|an|\s)+$", re.IGNORECASE)
    is_compound_subject = all(
        connector_re.match(sent[labels[i][2] : labels[i + 1][1]])
        for i in range(len(labels) - 1)
    )

    if not has_resp and not is_compound_subject:
        return False, {}

    after_labels = sent[labels[-1][2] :]

    # T2/T4: Cut at contrast clauses or bare 'unchanged' before extracting paired values
    m_clause = re.search(
        r"\b(?:while|whereas|although|though|however|meanwhile|but)\b|जबकि|यद्यपि",
        after_labels,
        re.IGNORECASE,
    )
    if m_clause:
        after_labels = after_labels[: m_clause.start()]
    m_unch = re.search(r"\b(?:unchanged|intact)\b|यथावत", after_labels, re.IGNORECASE)
    if m_unch:
        if not re.match(r"^\s*(?:at\b|[:=])?\s*\d", after_labels[m_unch.end() :], re.IGNORECASE):
            after_labels = after_labels[: m_unch.start()]

    # T4: In English 'respectively' lists, all target numbers precede 'respectively';
    #     trim trailing comparison clauses ('against 3.1 last year', 'compared to 3.5%').
    m_resp_en = re.search(r"\brespectively\b", after_labels, re.IGNORECASE)
    if m_resp_en:
        after_labels = after_labels[: m_resp_en.start()]
    m_cmp = re.search(
        r"\b(?:against|compared\s+(?:to|with)|versus|vs\.?|previously|earlier|last\s+year)\b|अघिल्लो\s+वर्ष|गत\s+वर्ष",
        after_labels,
        re.IGNORECASE,
    )
    if m_cmp:
        after_labels = after_labels[: m_cmp.start()]

    after_labels = _mask_delta_phrases(after_labels)
    nums = [
        float(x)
        for x in re.findall(r"(?<!\d)(\d+(?:\.\d+)?)(?!\d)", after_labels)
        if 0.0 <= float(x) <= 30.0
    ]

    out = {}
    if len(nums) == len(labels):
        for (key, _, _), val in zip(labels, nums):
            if key is not None:
                out[key] = val
    return True, out


_NRB_UPLOAD_YM_RE = re.compile(r"/uploads/(20\d{2})/(0[1-9]|1[0-2])/")
_ISO_DATE_PREFIX_RE = re.compile(r"^(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])")
_NRB_MONETARY_POLICY_RE = re.compile(
    r"(?:monetary[\s_-]*policy|\bmp[\s_-]*(?:mid|20\d{2})|मौद्रिक\s*नीति)",
    re.IGNORECASE,
)


def _nrb_doc_recency_key(doc: dict, orig_idx: int) -> tuple:
    """Rank clean NRB PDFs newest-first without inventing publication timestamps.

    Uses explicit published_at/date when available, else the NRB WordPress
    `/uploads/YYYY/MM/` path segment, preferring Monetary Policy documents over
    generic Macroeconomic Reports within the same month.
    """
    date_tuple = (0, 0, 0)
    for field in ("published_at", "date"):
        val = str(doc.get(field) or "").strip()
        m = _ISO_DATE_PREFIX_RE.match(val)
        if m:
            date_tuple = (int(m.group(1)), int(m.group(2)), int(m.group(3)))
            break
    if date_tuple == (0, 0, 0):
        url = str(doc.get("url") or "")
        m_url = _NRB_UPLOAD_YM_RE.search(url)
        if m_url:
            date_tuple = (int(m_url.group(1)), int(m_url.group(2)), 0)

    title_and_url = f"{doc.get('title') or ''} {doc.get('url') or ''}"
    is_mp = 1 if _NRB_MONETARY_POLICY_RE.search(title_and_url) else 0
    return (date_tuple, is_mp, -orig_idx)


def select_primary_nrb_doc(nrb_docs: list):
    """Return the newest non-Preeti NRB policy document (or None if none clean)."""
    clean_indexed = [
        (idx, d)
        for idx, d in enumerate(nrb_docs or [])
        if not is_garbled_preeti_text(d.get("text") or "")
    ]
    if not clean_indexed:
        return None
    _, primary = max(clean_indexed, key=lambda pair: _nrb_doc_recency_key(pair[1], pair[0]))
    return primary


def deterministic_parse_nrb(nrb_docs: list) -> dict:
    """Deterministic Nepali + English parser for official NRB Monetary Policy PDFs."""
    primary = select_primary_nrb_doc(nrb_docs)
    if primary is None:
        had_preeti = bool(nrb_docs)
        return {
            "stance": "neutral",
            "margin_lending_stance": "neutral",
            "policy_rate_pct": None,
            "interbank_rate_pct": None,
            "bank_rate_pct": None,
            "macro_exposure_scale": 1.0,
            "summary": (
                "All scraped NRB PDFs used legacy Preeti font encoding — skipped garbled text."
                if had_preeti
                else "No NRB monetary policy PDFs parsed yet — neutral default stance."
            ),
            "cited_signals": [],
            "source_title": None,
            "source_url": None,
            "extractor": "deterministic",
        }

    text = _normalize_rate_text(primary.get("text") or "")

    # 0. Handle 'respectively' / 'क्रमशः' AND compound-subject paired lists explicitly,
    #    preserving sentence boundaries with "\n".join(...) so numbers NEVER leak across full stops (T1/T4).
    resp_rates = {}
    non_resp_sentences = []
    for sent in _SENTENCE_SPLIT_RE.split(text):
        sent_clean = sent.strip()
        if not sent_clean:
            continue
        is_paired, parsed_paired = _parse_paired_rate_list(sent_clean)
        if is_paired:
            for k, v in parsed_paired.items():
                if k not in resp_rates:
                    resp_rates[k] = v
        else:
            non_resp_sentences.append(sent_clean)
    scan_text = "\n".join(non_resp_sentences)

    # 1. Policy rate (handles wrapped lines, 'percent', 'from X to Y', 'by X percentage points to Y')
    policy_rate, _ = _extract_labeled_rate(scan_text, r"(?:\bpolicy\s+rate\b|नीतिगत\s+दर)")
    if policy_rate is None:
        policy_rate = resp_rates.get("policy_rate_pct")

    # 2. Interbank rate FIRST, stripping ONLY the exact matched interbank label+value spans
    #    so 'Interbank rate 2.9% and bank rate 5.75%' preserves 'bank rate 5.75%' (R2/S1/T4).
    interbank_rate, _ = _extract_labeled_rate(scan_text, _INTERBANK_LABEL_PAT)
    if interbank_rate is None:
        interbank_rate = resp_rates.get("interbank_rate_pct")

    # Remove every interbank label + its own numeric value span (never blind 60-char deletion!)
    text_without_interbank = scan_text
    while True:
        _, span = _extract_labeled_rate(text_without_interbank, _INTERBANK_LABEL_PAT)
        if span is None:
            # Strip bare interbank label mentions without numbers so 'bank rate' inside 'interbank rate' can't match
            text_without_interbank = re.sub(_INTERBANK_LABEL_PAT, " ", text_without_interbank, flags=re.IGNORECASE)
            break
        s_idx, e_idx = span
        text_without_interbank = (
            text_without_interbank[:s_idx] + (" " * (e_idx - s_idx)) + text_without_interbank[e_idx:]
        )

    # 3. Bank rate (strictly separate from interbank rate)
    bank_rate, _ = _extract_labeled_rate(text_without_interbank, r"(?:\bbank\s+rate\b|बैंक\s+दर)")
    if bank_rate is None:
        bank_rate = resp_rates.get("bank_rate_pct")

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


# Same window as STALE_DAYS in backend/src/quant/filingsOverlay.js
LIVE_NOTICE_DAYS = 30


def _is_live_notice(rec: dict, now: datetime) -> bool:
    """True when a notice is at most LIVE_NOTICE_DAYS old (by publication date, else
    by when it was first seen). Undatable notices are not live."""
    stamp = str(rec.get("published_at") or rec.get("date") or rec.get("first_seen_at") or "")[:10]
    try:
        seen = datetime.strptime(stamp, "%Y-%m-%d").date()
    except ValueError:
        return False
    return (now.date() - seen).days <= LIVE_NOTICE_DAYS


def _ann_cache_key(ann: dict) -> str:
    """Stable lookup key for an announcement (prefers deterministic scraper id, falls back to url)."""
    ann_id = str(ann.get("id") or "").strip()
    if ann_id:
        return f"id:{ann_id}"
    url = str(ann.get("url") or ann.get("source_url") or "").strip()
    if url:
        return f"url:{url}"
    return ""


def _build_feature_cache(cached_features: dict, expected_extractor: str) -> "tuple[dict | None, dict]":
    """Index reusable LLM extractions from a prior `nepse_filing_features.json` snapshot.

    Only reuses entries matching the current `PARSER_VERSION` and exact `expected_extractor`
    (e.g. `inkling-2:unsloth/Inkling-2-Mini+sft-1a2b3c4d5e6f`) so parser
    upgrades, model/adapter switches, and deterministic fallbacks never poison the cache.
    """
    if not isinstance(cached_features, dict) or not expected_extractor:
        return None, {}
    if cached_features.get("parser_version") != PARSER_VERSION:
        return None, {}

    cached_nrb = cached_features.get("nrbMacro")
    if not (
        isinstance(cached_nrb, dict)
        and cached_nrb.get("extractor") == expected_extractor
        and cached_nrb.get("stance") in ("accommodative", "neutral", "tightening")
    ):
        cached_nrb = None

    ann_cache = {}
    for rec in cached_features.get("announcementsExtracted") or []:
        if not isinstance(rec, dict):
            continue
        if rec.get("extractor") != expected_extractor:
            continue
        if not rec.get("catalyst_type"):
            continue
        key = _ann_cache_key(rec)
        if key:
            ann_cache[key] = rec

    return cached_nrb, ann_cache


def _nrb_cache_matches(cached_nrb: dict, primary_nrb: dict) -> bool:
    """Return True when cached NRB macro extraction corresponds to the exact same primary PDF."""
    if not cached_nrb or not primary_nrb:
        return False
    p_url = str(primary_nrb.get("url") or "").strip()
    c_url = str(cached_nrb.get("source_url") or "").strip()
    if p_url:
        if p_url != c_url:
            return False
    else:
        p_title = str(primary_nrb.get("title") or "").strip()
        c_title = str(cached_nrb.get("source_title") or "").strip()
        if not p_title or p_title != c_title:
            return False
    p_pages = primary_nrb.get("pages")
    c_pages = cached_nrb.get("pages")
    if p_pages and c_pages and int(p_pages) != int(c_pages):
        return False
    return True


def _ann_cache_matches(cached_rec: dict, ann: dict) -> bool:
    """Verify title hasn't changed for a cached announcement key."""
    if not cached_rec:
        return False
    c_title = str(cached_rec.get("title") or "").strip()
    a_title = str(ann.get("title") or "").strip()
    if c_title and a_title and c_title != a_title:
        return False
    return True


def _order_announcements(raw_announcements: list) -> list:
    """Sort announcements oldest->newest while preserving newest-first priority on ties (R4/M15)."""
    indexed_anns = list(enumerate(raw_announcements or []))
    indexed_anns.sort(
        key=lambda pair: (
            1 if (pair[1].get("published_at") or pair[1].get("date")) else 0,
            str(pair[1].get("published_at") or pair[1].get("date") or ""),
            -pair[0],
        )
    )
    return indexed_anns


def _select_llm_positions(indexed_anns: list, max_llm_announcements: int = 0) -> set:
    tagged_positions = [pos for pos, (_, ann) in enumerate(indexed_anns) if (ann.get("tickers") or [])]
    if max_llm_announcements and max_llm_announcements > 0 and len(tagged_positions) > max_llm_announcements:
        return set(tagged_positions[-max_llm_announcements:])
    return set(tagged_positions)


def count_uncached_llm_targets(
    raw_payload: dict,
    expected_model: str,
    cached_features: dict = None,
    max_llm_announcements: int = 0,
) -> "tuple[int, int]":
    """Count how many (nrb_docs, announcements) still require fresh Inkling-2 inference.

    Lets `colab_run_daily_inference.py` skip loading 17+ GB model weights entirely on
    quiet days when 100% of scraped notices & the primary NRB PDF are already cached.
    """
    expected_extractor = f"inkling-2:{expected_model}"
    cached_nrb, ann_cache = _build_feature_cache(cached_features, expected_extractor)

    nrb_docs = [
        d for d in (raw_payload.get("nrb_documents") or [])
        if not is_garbled_preeti_text(d.get("text") or "")
    ]
    primary_nrb = select_primary_nrb_doc(nrb_docs)
    pending_nrb = 0 if (primary_nrb is None or _nrb_cache_matches(cached_nrb, primary_nrb)) else 1

    indexed_anns = _order_announcements(raw_payload.get("announcements") or [])
    llm_pos_set = _select_llm_positions(indexed_anns, max_llm_announcements=max_llm_announcements)

    pending_anns = 0
    for pos in llm_pos_set:
        _, ann = indexed_anns[pos]
        cached_rec = ann_cache.get(_ann_cache_key(ann))
        if not _ann_cache_matches(cached_rec, ann):
            pending_anns += 1

    return pending_nrb, pending_anns


def extract_all(
    raw_payload: dict,
    client: InklingClient,
    max_llm_announcements: int = 0,
    cached_features: dict = None,
    now: datetime = None,
) -> dict:
    now_npt = now or datetime.now(NPT_TZ)
    use_llm = client.is_reachable()
    mode_label = f"inkling-2 ({client.model})" if use_llm else "deterministic"
    expected_extractor = f"inkling-2:{client.model}" if use_llm else ""
    cached_nrb, ann_cache = _build_feature_cache(cached_features, expected_extractor)
    print(f"  Extraction engine: {mode_label}", flush=True)

    # 1. NRB Macro extraction (shared prompt builder with SFT — M22, null-safe — C7, skip Preeti gibberish, newest-first)
    raw_nrb_docs = raw_payload.get("nrb_documents") or []
    nrb_docs = []
    for d in raw_nrb_docs:
        if is_garbled_preeti_text(d.get("text") or ""):
            print(f"  [skip] Skipping legacy Preeti-encoded NRB PDF: {d.get('title')}", flush=True)
            continue
        nrb_docs.append(d)
    primary_nrb = select_primary_nrb_doc(nrb_docs)
    nrb_macro = None
    nrb_reused = False
    llm_calls_made = 0
    if use_llm and primary_nrb is not None:
        if _nrb_cache_matches(cached_nrb, primary_nrb):
            nrb_reused = True
            nrb_macro = {
                **cached_nrb,
                "source_title": primary_nrb.get("title") or cached_nrb.get("source_title"),
                "source_url": primary_nrb.get("url") or cached_nrb.get("source_url"),
                "pages": primary_nrb.get("pages", cached_nrb.get("pages", 0)),
                "published_at": primary_nrb.get("published_at") or primary_nrb.get("date") or cached_nrb.get("published_at"),
                "first_seen_at": cached_nrb.get("first_seen_at") or primary_nrb.get("first_seen_at"),
            }
            print(
                f"  [cache] Reused NRB macro extraction for '{nrb_macro['source_title']}' "
                f"(stance={nrb_macro['stance']}, policy={nrb_macro['policy_rate_pct']}%, "
                f"interbank={nrb_macro['interbank_rate_pct']}%, scale={nrb_macro['macro_exposure_scale']})",
                flush=True,
            )
        else:
            t0 = time.time()
            print(f"  [Brain 2 NRB] Extracting: {primary_nrb.get('title')}", flush=True)
            user_prompt = build_nrb_user_prompt(primary_nrb.get("title") or "", primary_nrb.get("text") or "")
            llm_res = client.extract_json(NRB_SYSTEM_PROMPT, user_prompt, max_tokens=1200)
            llm_calls_made += 1
            dt = time.time() - t0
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
                    "source_title": primary_nrb.get("title"),
                    "source_url": primary_nrb.get("url"),
                    "pages": primary_nrb.get("pages", 0),
                    "published_at": primary_nrb.get("published_at") if "published_at" in primary_nrb else primary_nrb.get("date"),
                    "first_seen_at": primary_nrb.get("first_seen_at"),
                    "extractor": expected_extractor,
                }
                print(
                    f"  [Brain 2 NRB] Done in {dt:.1f}s -> stance={nrb_macro['stance']}, "
                    f"policy={nrb_macro['policy_rate_pct']}%, interbank={nrb_macro['interbank_rate_pct']}%, "
                    f"scale={nrb_macro['macro_exposure_scale']}",
                    flush=True,
                )
            else:
                print(f"  [Brain 2 NRB] Invalid/empty LLM reply in {dt:.1f}s — falling back to deterministic parser", flush=True)
    if nrb_macro is None:
        nrb_macro = deterministic_parse_nrb(nrb_docs)

    # 2. Per-announcement extraction (1-to-1) & oldest->newest merge for bySymbol (R4, M15).
    #    Listings arrive newest-first (index 0 = newest), so reversing ties via -orig_idx
    #    guarantees newer notices always win even when dates are missing!
    indexed_anns = _order_announcements(raw_payload.get("announcements") or [])
    llm_pos_set = _select_llm_positions(indexed_anns, max_llm_announcements=max_llm_announcements)

    cached_pos_set = set()
    if use_llm and ann_cache:
        for pos in llm_pos_set:
            _, ann = indexed_anns[pos]
            if _ann_cache_matches(ann_cache.get(_ann_cache_key(ann)), ann):
                cached_pos_set.add(pos)

    llm_to_run = len(llm_pos_set) - len(cached_pos_set)
    if use_llm and cached_pos_set:
        print(
            f"  [cache] Reusing {len(cached_pos_set)} cached announcement(s); "
            f"running Inkling-2 on {llm_to_run} new announcement(s)",
            flush=True,
        )
    llm_done = 0

    by_symbol = {}
    live_symbols = set()  # symbols whose merged record is built from live notices
    announcements_extracted = []
    recent_catalysts = []

    for pos, (_, ann) in enumerate(indexed_anns):
        tickers = ann.get("tickers") or []
        parsed = None
        if use_llm and pos in cached_pos_set:
            cached_rec = ann_cache[_ann_cache_key(ann)]
            pub = ann.get("published_at") if "published_at" in ann else ann.get("date")
            if pub is None:
                pub = cached_rec.get("published_at") if "published_at" in cached_rec else cached_rec.get("date")
            parsed = {
                "catalyst_type": cached_rec["catalyst_type"],
                "bonus_pct": cached_rec.get("bonus_pct"),
                "cash_div_pct": cached_rec.get("cash_div_pct"),
                "right_share_ratio": cached_rec.get("right_share_ratio"),
                "lockin_expiry_warning": bool(cached_rec.get("lockin_expiry_warning", False)),
                "dilution_pressure": _safe_float(cached_rec.get("dilution_pressure"), 0.0),
                "catalyst_score": _safe_float(cached_rec.get("catalyst_score"), 0.0),
                "summary": str(cached_rec.get("summary") or ann.get("title") or "")[:200],
                "published_at": pub,
                # Preserve earliest point-in-time first_seen_at so M10 staleness expiry stays truthful
                "first_seen_at": cached_rec.get("first_seen_at") or ann.get("first_seen_at"),
                "date": pub,
                "source_url": ann.get("url") or cached_rec.get("source_url"),
                "extractor": expected_extractor,
            }
        elif use_llm and pos in llm_pos_set:
            llm_done += 1
            t0 = time.time()
            user_prompt = build_corp_user_prompt(tickers, ann.get("text") or ann.get("title") or "")
            llm_c = client.extract_json(CORP_SYSTEM_PROMPT, user_prompt, max_tokens=600)
            llm_calls_made += 1
            dt = time.time() - t0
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
                    "extractor": expected_extractor,
                }
                print(
                    f"  [Brain 2 {llm_done}/{llm_to_run}] {','.join(tickers[:3])} -> "
                    f"{parsed['catalyst_type']} (score={parsed['catalyst_score']:+.2f}, {dt:.1f}s)",
                    flush=True,
                )
            else:
                print(
                    f"  [Brain 2 {llm_done}/{llm_to_run}] {','.join(tickers[:3])} -> fallback ({dt:.1f}s)",
                    flush=True,
                )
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

        is_live = _is_live_notice(parsed, now_npt)
        for sym in tickers:
            existing = by_symbol.get(sym)
            if existing and not is_live and sym in live_symbols:
                continue  # an expired notice must not add its score or warnings to a live record
            # A first notice, or a newer one after expired ones, starts a clean record
            if not existing or sym not in live_symbols:
                if is_live:
                    live_symbols.add(sym)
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
                # The newest notice counts in full and everything before it at half weight
                existing["catalyst_score"] = round(
                    max(-1.0, min(1.0, 0.5 * existing["catalyst_score"] + parsed["catalyst_score"])), 3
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

    today_str = now_npt.strftime("%Y-%m-%d")
    llm_count = sum(1 for r in announcements_extracted if str(r.get("extractor", "")).startswith("inkling-2"))
    det_count = len(announcements_extracted) - llm_count

    return {
        "parser_version": PARSER_VERSION,
        "extracted_at": now_npt.isoformat(),
        "date": today_str,
        "extractor_mode": mode_label,
        "extractor_counts": {"inkling_2": llm_count, "deterministic": det_count},
        "cache_stats": {
            "nrb_reused": nrb_reused,
            "announcements_reused": len(cached_pos_set),
            "llm_calls": llm_calls_made,
        },
        "inkling_configured": client.is_configured(),
        "inkling_model": client.model,
        "nrbMacro": nrb_macro,
        "ticker_count": len(by_symbol),
        "bySymbol": by_symbol,
        "announcementsExtracted": announcements_extracted,
        "recentCatalysts": recent_catalysts[:25],
    }


def main():
    no_cache = "--no-cache" in sys.argv[1:]
    if not os.path.exists(RAW_IN):
        print(f"Error: {RAW_IN} not found. Run scrape_filings.py first.")
        sys.exit(1)

    with open(RAW_IN, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    cached_features = None
    if not no_cache and os.path.exists(FEATURES_OUT):
        try:
            with open(FEATURES_OUT, "r", encoding="utf-8") as f:
                cached_features = json.load(f)
        except Exception:
            cached_features = None

    client = InklingClient()
    features = extract_all(raw_payload, client, cached_features=cached_features)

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
