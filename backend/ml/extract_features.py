"""
Stage 1B — Inkling-2 Structured Feature Extractor for NEPSE & NRB Filings
=========================================================================
Reads raw filings (`nepse_filings_raw.json`) and live fundamentals
(`nepse_fundamentals.json`) and produces strictly structured, point-in-time
features (`nepse_filing_features.json` + `filing_features_history/YYYY-MM-DD.json`):

  1. `nrbMacro`: Nepal Rastra Bank monetary/liquidity regime parsed from
     official NRB Monetary Policy & Review PDFs:
       - stance: "accommodative" | "neutral" | "tightening"
       - policy_rate_pct / bank_rate_pct / deposit_collection_rate_pct
       - margin_lending_stance: "easing" | "neutral" | "tightening"
       - macro_exposure_scale: float in [0.75, 1.00] (long-only cash account)
       - cited_signals: list[str]
  2. `bySymbol`: Per-ticker corporate catalysts & supply/dilution flags:
       - catalyst_types: list[str] (dividend, bonus_share, right_share_dilution,
         lockin_expiry, financial_report, agm, red_flag)
       - bonus_pct, cash_div_pct, right_share_ratio
       - lockin_expiry_warning: bool
       - dilution_pressure: float in [0.0, 1.0]
       - catalyst_score: float in [-1.0, +1.0]
       - summary, date, source_url

Uses Inkling-2 (`INKLING_BASE_URL` / `INKLING_MODEL`) whenever reachable,
and falls back cleanly to a domain-calibrated deterministic NEPSE/NRB parser
when offline so the platform always stays operational.

Usage:
    cd backend/data && python3 ../ml/extract_features.py
"""

import json
import os
import re
import sys
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import InklingClient

RAW_IN = "nepse_filings_raw.json"
FEATURES_OUT = "nepse_filing_features.json"
HISTORY_DIR = "filing_features_history"

NRB_SYSTEM_PROMPT = """You are a Nepali quantitative macro analyst extracting structured monetary-policy features from official Nepal Rastra Bank (NRB) documents (English or Devanagari Nepali).
Return ONLY a valid JSON object matching this exact schema:
{
  "stance": "accommodative" | "neutral" | "tightening",
  "margin_lending_stance": "easing" | "neutral" | "tightening",
  "policy_rate_pct": number | null,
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
  "right_share_ratio": number | null,   // e.g. 1.0 for 1:1 (100% right share), 0.5 for 1:0.5
  "lockin_expiry_warning": boolean,
  "dilution_pressure": number,          // 0.0 to 1.0
  "catalyst_score": number,             // -1.0 (bearish supply/red flag) to +1.0 (strong positive catalyst)
  "summary": "short 1-sentence English summary"
}
Never invent figures not present in the notice."""


_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


def _norm_digits(text: str) -> str:
    return (text or "").translate(_DEVANAGARI_DIGITS)


def deterministic_parse_nrb(nrb_docs: list) -> dict:
    """Deterministic Nepali + English parser for official NRB Monetary Policy PDFs."""
    if not nrb_docs:
        return {
            "stance": "neutral",
            "margin_lending_stance": "neutral",
            "policy_rate_pct": None,
            "bank_rate_pct": None,
            "macro_exposure_scale": 1.0,
            "summary": "No NRB monetary policy PDFs parsed yet — neutral default stance.",
            "cited_signals": [],
            "source_title": None,
            "source_url": None,
            "extractor": "deterministic",
        }

    primary = nrb_docs[0]
    text = _norm_digits(primary.get("text") or "")
    low = text.lower()

    # Extract policy rate / bank rate / interbank rate (handles English & Devanagari Nepali)
    policy_rate = None
    bank_rate = None
    interbank_rate = None
    m_pol = re.search(r"(?:policy\s+rate|नीतिगत\s+दर[^\d]{0,18})(?:लाई\s*)?(\d+(?:\.\d+)?)\s*(?:%|प्रतिशत)", text, re.I)
    if m_pol:
        policy_rate = float(m_pol.group(1))
    m_inter = re.search(r"(?:interbank\s+rate|अन्तरबैंक\s+दर)[^\d]{0,25}(\d+(?:\.\d+)?)\s*(?:%|प्रतिशत)", text, re.I)
    if m_inter:
        interbank_rate = float(m_inter.group(1))
    m_bank = re.search(r"(?:(?<!inter)bank\s+rate|(?<!अन्तर)बैंक\s+दर)[^\d]{0,25}(\d+(?:\.\d+)?)\s*(?:%|प्रतिशत)", text, re.I)
    if m_bank:
        bank_rate = float(m_bank.group(1))

    # Detect easing vs tightening signals in English & Devanagari Nepali
    ease_patterns = [
        r"(?:reduced|lowered|cut|eased|flexible|accommodative|घटाइएको|घटाई|लचक|सहज|सुविधाजनक)",
        r"(?:lower\s+interest|ब्याजदर\s+घट|पर्याप्त\s+तरलता|अधिक\s+तरलता)",
    ]
    tight_patterns = [
        r"(?:tighten|hiked|increased\s+(?:policy|bank|crr)|कडाइ|वृद्धि\s+गरिएको|बढाइएको|संकुचन)",
    ]
    margin_ease = bool(re.search(r"(?:share\s+collateral|margin\s+lending|शेयर\s+धितो|मार्जिन\s+कर्जा).{0,80}(?:increas|remov|relax|ease|हटाइएको|वृद्धि|सहज|लचक)", text, re.I | re.S))
    margin_tight = bool(re.search(r"(?:share\s+collateral|margin\s+lending|शेयर\s+धितो|मार्जिन\s+कर्जा).{0,80}(?:cap|limit|restrict|tighten|कडाइ|सीमा\s+घट)", text, re.I | re.S))

    ease_hits = sum(len(re.findall(p, low)) for p in ease_patterns)
    tight_hits = sum(len(re.findall(p, low)) for p in tight_patterns)

    cited = []
    if policy_rate is not None:
        cited.append(f"NRB Policy Rate: {policy_rate}%")
    if interbank_rate is not None:
        cited.append(f"Weighted Avg Interbank Rate: {interbank_rate}%")
    if bank_rate is not None:
        cited.append(f"NRB Bank Rate: {bank_rate}%")
    if re.search(r"विदेशी\s+विनिमय\s+सञ्चिति\s+सुविधाजनक|foreign\s+exchange\s+reserve", text, re.I):
        cited.append("External sector / FX reserves reported comfortable")
    if ease_hits > 0:
        cited.append(f"Policy language leans accommodative/flexible ({ease_hits} easing cues vs {tight_hits} tightening cues)")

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

    margin_stance = "easing" if margin_ease else ("tightening" if margin_tight else "neutral")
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
        "extractor": "deterministic",
    }


def deterministic_parse_announcement(ann: dict) -> dict:
    """Deterministic parser for Merolagani NEPSE corporate announcements."""
    text = _norm_digits(ann.get("text") or ann.get("title") or "")
    low = text.lower()

    bonus_pct = None
    cash_div_pct = None
    right_ratio = None

    m_bonus = re.search(r"(\d+(?:\.\d+)?)\s*%\s*bonus", low)
    if m_bonus:
        bonus_pct = float(m_bonus.group(1))
    m_cash = re.search(r"(\d+(?:\.\d+)?)\s*%\s*cash\s*dividend", low)
    if m_cash:
        cash_div_pct = float(m_cash.group(1))
    m_right = re.search(r"(\d+(?:\.\d+)?)\s*%\s*right\s*share|(\d+)\s*:\s*(\d+(?:\.\d+)?)\s*right", low)
    if m_right:
        if m_right.group(1):
            right_ratio = float(m_right.group(1)) / 100.0
        elif m_right.group(2) and m_right.group(3):
            right_ratio = float(m_right.group(3)) / max(1e-6, float(m_right.group(2)))

    lockin_warn = bool(re.search(r"lock[\s-]*in\s*(?:period|expir|end|unlock)|promoter\s+share\s+convert", low))
    is_red_flag = bool(re.search(r"suspend|delist|penalty|default|probe|net\s+loss|negative\s+net\s+worth|sebon\s+action", low))
    is_report = bool(re.search(r"financial\s+statement|quarterly\s+report|annual\s+financial|q[1-4]\s+report", low))
    is_agm = bool(re.search(r"\bagm\b|\bsgm\b|annual\s+general\s+meeting", low))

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
    elif right_ratio is not None or "right share" in low:
        ctype = "right_share_dilution"
        dilution_pressure = min(1.0, (right_ratio or 0.5) * 0.65)
        score = -0.25 - 0.35 * dilution_pressure
    elif bonus_pct is not None or cash_div_pct is not None or "dividend" in low:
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
        "right_share_ratio": round(right_ratio, 3) if right_ratio is not None else None,
        "lockin_expiry_warning": lockin_warn,
        "dilution_pressure": round(dilution_pressure, 3),
        "catalyst_score": round(max(-1.0, min(1.0, score)), 3),
        "summary": (ann.get("title") or "")[:200],
        "date": ann.get("date"),
        "source_url": ann.get("url"),
        "extractor": "deterministic",
    }


def extract_all(raw_payload: dict, client: InklingClient) -> dict:
    use_llm = client.is_reachable()
    mode_label = f"inkling-2 ({client.model})" if use_llm else "deterministic"
    print(f"  Extraction engine: {mode_label}")

    # 1. NRB Macro extraction
    nrb_docs = raw_payload.get("nrb_documents") or []
    nrb_macro = None
    if use_llm and nrb_docs:
        primary = nrb_docs[0]
        user_prompt = (
            f"Document Title: {primary.get('title')}\n"
            f"Date: {primary.get('date')}\n"
            f"Excerpt:\n{(primary.get('text') or '')[:12000]}"
        )
        llm_res = client.extract_json(NRB_SYSTEM_PROMPT, user_prompt, max_tokens=800)
        if llm_res and llm_res.get("stance") in ("accommodative", "neutral", "tightening"):
            scale = float(llm_res.get("macro_exposure_scale", 1.0))
            nrb_macro = {
                "stance": llm_res["stance"],
                "margin_lending_stance": llm_res.get("margin_lending_stance", "neutral"),
                "policy_rate_pct": llm_res.get("policy_rate_pct"),
                "bank_rate_pct": llm_res.get("bank_rate_pct"),
                "macro_exposure_scale": round(max(0.75, min(1.0, scale)), 3),
                "summary": str(llm_res.get("summary") or "")[:300],
                "cited_signals": [str(x)[:160] for x in (llm_res.get("cited_signals") or [])[:5]],
                "source_title": primary.get("title"),
                "source_url": primary.get("url"),
                "pages": primary.get("pages", 0),
                "extractor": f"inkling-2:{client.model}",
            }
    if nrb_macro is None:
        nrb_macro = deterministic_parse_nrb(nrb_docs)

    # 2. Per-ticker corporate catalyst extraction
    by_symbol = {}
    recent_catalysts = []
    announcements = raw_payload.get("announcements") or []

    for ann in announcements:
        tickers = ann.get("tickers") or []
        parsed = None
        if use_llm and tickers:
            user_prompt = (
                f"Tickers: {', '.join(tickers)}\n"
                f"Date: {ann.get('date')}\n"
                f"Notice: {ann.get('text') or ann.get('title')}"
            )
            llm_c = client.extract_json(CORP_SYSTEM_PROMPT, user_prompt, max_tokens=400)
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
                    "date": ann.get("date"),
                    "source_url": ann.get("url"),
                    "extractor": f"inkling-2:{client.model}",
                }
        if parsed is None:
            parsed = deterministic_parse_announcement(ann)

        if tickers:
            recent_catalysts.append({"tickers": tickers, **parsed})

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
                    "date": parsed["date"],
                    "source_url": parsed["source_url"],
                    "extractor": parsed["extractor"],
                }
            else:
                if parsed["catalyst_type"] not in existing["catalyst_types"]:
                    existing["catalyst_types"].append(parsed["catalyst_type"])
                existing["lockin_expiry_warning"] = existing["lockin_expiry_warning"] or parsed["lockin_expiry_warning"]
                existing["dilution_pressure"] = max(existing["dilution_pressure"], parsed["dilution_pressure"])
                # Blend multiple recent notices while keeping bounded in [-1, 1]
                existing["catalyst_score"] = round(
                    max(-1.0, min(1.0, existing["catalyst_score"] + 0.5 * parsed["catalyst_score"])), 3
                )
                if parsed["bonus_pct"] is not None:
                    existing["bonus_pct"] = parsed["bonus_pct"]
                if parsed["cash_div_pct"] is not None:
                    existing["cash_div_pct"] = parsed["cash_div_pct"]

    today_str = datetime.now().strftime("%Y-%m-%d")
    return {
        "extracted_at": datetime.now().isoformat(),
        "date": today_str,
        "extractor_mode": mode_label,
        "inkling_configured": client.is_configured(),
        "inkling_model": client.model,
        "nrbMacro": nrb_macro,
        "ticker_count": len(by_symbol),
        "bySymbol": by_symbol,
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
    hist_path = os.path.join(HISTORY_DIR, f"{features['date']}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    print(f"  NRB Macro Stance: {features['nrbMacro']['stance'].upper()} (scale={features['nrbMacro']['macro_exposure_scale']})")
    print(f"  Tickers with live catalysts: {features['ticker_count']}")
    print(f"  Saved: {FEATURES_OUT} (+ {hist_path})")


if __name__ == "__main__":
    main()
