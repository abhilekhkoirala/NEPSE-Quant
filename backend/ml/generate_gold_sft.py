"""
Gemini Teacher — Gold SFT Worksheet Generator for Inkling-2-Mini
================================================================
Uses the official Google GenAI Interactions API (`google-genai >= 3.8.0`,
default model `gemini-helium`) with native PDF understanding and strict
JSON Schema output to draft high-accuracy "gold" SFT training worksheets
from raw official NRB Monetary Policy PDFs and Merolagani announcements.

Safety guardrails:
  - `--dry-run` writes strictly to `ml_datasets/nepse_sft_gold.dry_run.jsonl`
    and NEVER overwrites the real `ml_datasets/nepse_sft_gold.jsonl` (C4).
  - Uses the exact same bounded NRB/corporate prompt builders as SFT training
    and production inference (`NRB_EXCERPT_MAX_CHARS=2400`) so answers are
    never truncated and every extracted number is verified 100% present in
    the saved prompt excerpt (C6, M20, M22).
  - Rejects empty-text documents rather than bypassing grounding checks (M20).

Usage:
    export GEMINI_API_KEY="your_key"
    cd backend/data
    python3 ../ml/generate_gold_sft.py --dry-run      # 1 PDF + 3 notices -> nepse_sft_gold.dry_run.jsonl
    python3 ../ml/generate_gold_sft.py --max-notices 200
"""

import argparse
import base64
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_features import (
    CORP_SYSTEM_PROMPT,
    NRB_EXCERPT_MAX_CHARS,
    NRB_SYSTEM_PROMPT,
    build_corp_user_prompt,
    build_nrb_user_prompt,
    is_garbled_preeti_text,
)
from sft_grpo_pipeline import reward_citation_grounding

DEFAULT_OUT = "ml_datasets/nepse_sft_gold.jsonl"
DEFAULT_DRY_RUN_OUT = "ml_datasets/nepse_sft_gold.dry_run.jsonl"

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
        "interbank_rate_pct",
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


def resolve_output_path(out_arg: str, dry_run: bool) -> str:
    """Never allow --dry-run to overwrite the real gold SFT file (C4)."""
    if not dry_run:
        return out_arg
    if out_arg == DEFAULT_OUT:
        return DEFAULT_DRY_RUN_OUT
    if ".dry_run" in out_arg:
        return out_arg
    base, ext = os.path.splitext(out_arg)
    return f"{base}.dry_run{ext or '.jsonl'}"


def generate_nrb_worksheet(client, model: str, doc: dict) -> "dict | None":
    doc_text = (doc.get("text") or "").strip()
    if not doc_text:
        print(f"  [skip] Empty extracted text for NRB doc: {doc.get('title')}")
        return None
    if is_garbled_preeti_text(doc_text):
        print(f"  [skip] Legacy Preeti-encoded NRB PDF text cannot be grounded in saved excerpt: {doc.get('title')}")
        return None

    # Saved SFT prompt uses the exact bounded excerpt Inkling-2-Mini sees at inference (M22)
    saved_user_prompt = build_nrb_user_prompt(doc.get("title") or "", doc_text, max_chars=NRB_EXCERPT_MAX_CHARS)

    pdf_path = doc.get("pdf_path")
    parts = []
    if pdf_path and os.path.exists(pdf_path) and os.path.getsize(pdf_path) < 20 * 1024 * 1024:
        with open(pdf_path, "rb") as f:
            b64 = base64.b64encode(f.read()).decode("ascii")
        parts.append({"type": "document", "data": b64, "mime_type": "application/pdf"})
        parts.append({
            "type": "text",
            "text": (
                f"{saved_user_prompt}\n\n"
                "Extract exact policy_rate_pct, interbank_rate_pct, bank_rate_pct, margin_lending_stance, "
                "and overall stance strictly grounded in the excerpt above. Never invent numbers not present in the excerpt."
            ),
        })
    else:
        parts.append({"type": "text", "text": saved_user_prompt})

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

    # Strict 100% grounding against the EXACT excerpt saved into the SFT user message (M20)
    grounding = reward_citation_grounding(raw_out, saved_user_prompt)
    if grounding < 1.0:
        print(f"  [skip] NRB grounding check failed ({grounding} < 1.0) against saved excerpt for {doc.get('title')}")
        return None

    # R3: Reject null rates when the saved excerpt explicitly contains a rate
    from extract_features import deterministic_parse_nrb
    ref = deterministic_parse_nrb([{"title": doc.get("title") or "", "text": saved_user_prompt}])
    for rk in ("policy_rate_pct", "interbank_rate_pct", "bank_rate_pct"):
        if ref.get(rk) is not None and parsed.get(rk) is None:
            print(f"  [skip] NRB missing {rk}={ref[rk]} present in saved excerpt for {doc.get('title')}")
            return None

    return {
        "task": "nrb_macro_extraction_gold",
        "teacher_model": model,
        "grounding_score": grounding,
        "messages": [
            {"role": "system", "content": NRB_SYSTEM_PROMPT},
            {"role": "user", "content": saved_user_prompt},
            {"role": "assistant", "content": json.dumps(parsed, ensure_ascii=False)},
        ],
    }


def generate_corp_worksheet(client, model: str, ann: dict) -> "dict | None":
    tickers = ann.get("tickers") or []
    notice_text = (ann.get("text") or ann.get("title") or "").strip()
    if not notice_text:
        return None

    user_msg = build_corp_user_prompt(tickers, notice_text)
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
    grounding = reward_citation_grounding(raw_out, user_msg)
    if grounding < 1.0:
        print(f"  [skip] Ungrounded number caught (grounding={grounding}) on {tickers}")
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


def save_gold_rows_safely(out_path: str, rows: list, min_rows: int) -> bool:
    """Write gold SFT rows ONLY when >= min_rows succeeded; back up any existing file first (R5)."""
    if len(rows) < min_rows:
        print(f"ERROR: Only {len(rows)} gold rows succeeded (minimum required: {min_rows}). Keeping existing {out_path} untouched.")
        return False
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    if os.path.exists(out_path) and os.path.getsize(out_path) > 0:
        import shutil
        bak_path = f"{out_path}.bak"
        shutil.copy2(out_path, bak_path)
        print(f"Backed up previous gold file -> {bak_path}")
    with open(out_path, "w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"Saved {len(rows)} verified gold SFT worksheets -> {out_path}")
    return True


def main():
    parser = argparse.ArgumentParser(description="Draft verified gold SFT worksheets via Gemini Interactions API")
    parser.add_argument("--raw-in", default="nepse_filings_raw.json")
    parser.add_argument("--out", default=DEFAULT_OUT)
    parser.add_argument("--model", default="gemini-helium", help="Current Gemini model (e.g. gemini-helium or gemini-4-neon)")
    parser.add_argument("--max-notices", type=int, default=100)
    parser.add_argument("--min-rows", type=int, default=0, help="Minimum rows required to write output (default: 1 dry-run, 10 full)")
    parser.add_argument("--dry-run", action="store_true", help="Process only 1 NRB PDF + 3 notices into isolated .dry_run.jsonl")
    args = parser.parse_args()

    out_path = resolve_output_path(args.out, args.dry_run)
    min_rows = args.min_rows if args.min_rows > 0 else (1 if args.dry_run else 10)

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
    print(f"Generating gold SFT worksheets with {args.model} ({len(nrb_docs)} NRB PDFs, {len(anns)} notices) -> {out_path}")
    for doc in nrb_docs:
        try:
            row = generate_nrb_worksheet(client, args.model, doc)
            if row:
                rows.append(row)
                print(f"  [OK] NRB: {(doc.get('title') or '')[:60]}")
        except Exception as e:
            print(f"  [ERR] NRB {doc.get('title')}: {e}")

    for ann in anns:
        try:
            row = generate_corp_worksheet(client, args.model, ann)
            if row:
                rows.append(row)
        except Exception as e:
            print(f"  [ERR] Notice {ann.get('tickers')}: {e}")

    if not save_gold_rows_safely(out_path, rows, min_rows=min_rows):
        sys.exit(1)


if __name__ == "__main__":
    main()
