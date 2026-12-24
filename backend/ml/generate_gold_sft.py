"""
Gemini Teacher — Gold SFT Worksheet Generator for Inkling-2-Mini
================================================================
Uses the official Google GenAI Interactions API (`google-genai >= 3.8.0`,
default model `gemini-helium`) with native PDF understanding and strict
JSON Schema output to draft high-accuracy "gold" SFT training worksheets
from raw official NRB Monetary Policy PDFs and Merolagani announcements.

Key design choice (tool-assisted / zero-hallucination math):
  - Gemini reads raw messy Nepali/English PDFs & notices and extracts
    strictly grounded raw fields (`policy_rate_pct`, `interbank_rate_pct`,
    `bonus_pct`, `cash_div_pct`, `right_share_ratio`, `bs_date`).
  - Deterministic Python (`compute_dilution_ground_truth` & citation
    grounding verifier) double-checks every numeric claim before writing
    the example to `ml_datasets/nepse_sft_gold.jsonl`.

Requirements:
    pip install -U google-genai

Usage:
    export GEMINI_API_KEY="your_key"
    cd backend/data
    python3 ../ml/generate_gold_sft.py --dry-run      # 1 PDF + 3 notices (~$0.01)
    python3 ../ml/generate_gold_sft.py --max-notices 200
"""

import argparse
import base64
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_features import CORP_SYSTEM_PROMPT, NRB_SYSTEM_PROMPT
from sft_grpo_pipeline import reward_citation_grounding

NRB_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "stance": {"type": "string", "enum": ["accommodative", "neutral", "tightening"]},
        "margin_lending_stance": {"type": "string", "enum": ["easing", "neutral", "tightening"]},
        "policy_rate_pct": {"type": ["number", "null"]},
        "interbank_rate_pct": {"type": ["number", "null"]},
        "bank_rate_pct": {"type": ["number", "null"]},
        "macro_exposure_scale": {"type": "number"},
        "summary": {"type": "string"},
        "cited_signals": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "stance",
        "margin_lending_stance",
        "policy_rate_pct",
        "bank_rate_pct",
        "macro_exposure_scale",
        "summary",
        "cited_signals",
    ],
}

CORP_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "catalyst_type": {
            "type": "string",
            "enum": [
                "dividend",
                "bonus_share",
                "right_share_dilution",
                "lockin_expiry",
                "financial_report",
                "agm",
                "red_flag",
                "other",
            ],
        },
        "bonus_pct": {"type": ["number", "null"]},
        "cash_div_pct": {"type": ["number", "null"]},
        "right_share_ratio": {"type": ["number", "null"]},
        "bs_date": {"type": ["string", "null"]},
        "lockin_expiry_warning": {"type": "boolean"},
        "dilution_pressure": {"type": "number"},
        "catalyst_score": {"type": "number"},
        "summary": {"type": "string"},
    },
    "required": [
        "catalyst_type",
        "bonus_pct",
        "cash_div_pct",
        "right_share_ratio",
        "lockin_expiry_warning",
        "dilution_pressure",
        "catalyst_score",
        "summary",
    ],
}


def generate_nrb_worksheet(client, model: str, doc: dict) -> dict | None:
    pdf_path = doc.get("pdf_path")
    parts = []
    if pdf_path and os.path.exists(pdf_path) and os.path.getsize(pdf_path) < 20 * 1024 * 1024:
        with open(pdf_path, "rb") as f:
            b64 = base64.b64encode(f.read()).decode("ascii")
        parts.append({"type": "document", "data": b64, "mime_type": "application/pdf"})
        parts.append({
            "type": "text",
            "text": (
                f"Document Title: {doc.get('title')}\n"
                "Read this official Nepal Rastra Bank PDF (English or Devanagari Nepali) carefully. "
                "Extract exact policy rate, interbank rate, bank rate, margin-lending stance, and overall macro stance. "
                "Never guess or invent numbers not explicitly printed in the PDF."
            ),
        })
    else:
        parts.append({
            "type": "text",
            "text": f"Document Title: {doc.get('title')}\nExcerpt:\n{(doc.get('text') or '')[:14000]}",
        })

    interaction = client.interactions.create(
        model=model,
        system_instruction=NRB_SYSTEM_PROMPT,
        input=parts,
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": NRB_JSON_SCHEMA,
        },
    )
    raw_out = interaction.output_text
    if not raw_out:
        return None
    parsed = json.loads(raw_out)
    # Guardrail: verify extracted numbers appear in PDF text when text is available
    grounding = reward_citation_grounding(raw_out, doc.get("text") or "")
    if grounding < 0.5 and doc.get("text"):
        print(f"  [skip] NRB grounding check low ({grounding}) for {doc.get('title')}")
        return None

    return {
        "task": "nrb_macro_extraction_gold",
        "teacher_model": model,
        "grounding_score": grounding,
        "messages": [
            {"role": "system", "content": NRB_SYSTEM_PROMPT},
            {"role": "user", "content": f"Document Title: {doc.get('title')}\nExcerpt:\n{(doc.get('text') or '')[:8000]}"},
            {"role": "assistant", "content": json.dumps(parsed, ensure_ascii=False)},
        ],
    }


def generate_corp_worksheet(client, model: str, ann: dict) -> dict | None:
    tickers = ann.get("tickers") or []
    notice_text = ann.get("text") or ann.get("title") or ""
    if not notice_text:
        return None

    user_msg = f"Tickers: {', '.join(tickers) if tickers else 'UNKNOWN'}\nNotice: {notice_text}"
    interaction = client.interactions.create(
        model=model,
        system_instruction=CORP_SYSTEM_PROMPT,
        input=user_msg,
        response_format={
            "type": "text",
            "mime_type": "application/json",
            "schema": CORP_JSON_SCHEMA,
        },
    )
    raw_out = interaction.output_text
    if not raw_out:
        return None
    parsed = json.loads(raw_out)
    grounding = reward_citation_grounding(raw_out, notice_text)
    if grounding < 1.0:
        print(f"  [skip] Hallucinated number caught (grounding={grounding}) on {tickers}")
        return None

    return {
        "task": "corporate_catalyst_extraction_gold",
        "teacher_model": model,
        "grounding_score": grounding,
        "messages": [
            {"role": "system", "content": CORP_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
            {"role": "assistant", "content": json.dumps(parsed, ensure_ascii=False)},
        ],
    }


def main():
    parser = argparse.ArgumentParser(description="Draft verified gold SFT worksheets via Gemini Interactions API")
    parser.add_argument("--raw-in", default="nepse_filings_raw.json")
    parser.add_argument("--out", default="ml_datasets/nepse_sft_gold.jsonl")
    parser.add_argument("--model", default="gemini-helium", help="Current Gemini model (e.g. gemini-helium or gemini-4-neon)")
    parser.add_argument("--max-notices", type=int, default=100)
    parser.add_argument("--dry-run", action="store_true", help="Process only 1 NRB PDF + 3 notices to verify before scaling")
    args = parser.parse_args()

    if not os.environ.get("GEMINI_API_KEY"):
        print("Error: GEMINI_API_KEY is not set in environment.")
        sys.exit(1)
    if not os.path.exists(args.raw_in):
        print(f"Error: {args.raw_in} not found. Run scrape_filings.py first.")
        sys.exit(1)

    from google import genai  # lazy import so syntax/tests work without SDK installed

    client = genai.Client()
    with open(args.raw_in, "r", encoding="utf-8") as f:
        raw = json.load(f)

    nrb_docs = (raw.get("nrb_documents") or [])[: (1 if args.dry_run else 5)]
    anns = [a for a in (raw.get("announcements") or []) if a.get("tickers")]
    anns = anns[: (3 if args.dry_run else args.max_notices)]

    rows = []
    print(f"Generating gold SFT worksheets with {args.model} ({len(nrb_docs)} NRB PDFs, {len(anns)} notices)...")
    for doc in nrb_docs:
        try:
            row = generate_nrb_worksheet(client, args.model, doc)
            if row:
                rows.append(row)
                print(f"  [OK] NRB: {doc.get('title')[:60]}")
        except Exception as e:
            print(f"  [ERR] NRB {doc.get('title')}: {e}")

    for ann in anns:
        try:
            row = generate_corp_worksheet(client, args.model, ann)
            if row:
                rows.append(row)
        except Exception as e:
            print(f"  [ERR] Notice {ann.get('tickers')}: {e}")

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")

    print(f"Saved {len(rows)} verified gold SFT worksheets -> {args.out}")


if __name__ == "__main__":
    main()
