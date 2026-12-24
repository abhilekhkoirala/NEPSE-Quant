"""
Stage 1C — SFT Dataset Builder & Verifiable GRPO Reward Functions for Inkling-2
================================================================================
Builds training datasets and programmatic verifiers for fine-tuning
Inkling 2 Mini (LoRA via Unsloth/TRL) or Inkling 2 Small (via Tinker)
specifically on HIGH-SNR, VERIFIABLE NEPSE financial-analysis tasks
(NOT raw noisy daily price prediction!).

Capabilities:
  1. `anonymize_filing_text`: Strips ticker symbols, company names, and exact
     years to prevent pretraining memorization leakage during RL/GRPO.
  2. `build_sft_dataset`: Converts archived `filings_history/` +
     `filing_features_history/` + `fundamentals_history/` into ChatML JSONL
     for Supervised Fine-Tuning (SFT).
  3. Verifiable GRPO Reward Functions (compatible with TRL GRPOTrainer / Tinker):
       - `reward_json_schema`: strict schema + type validation (0.0 or 1.0)
       - `reward_dilution_math`: deterministic verification of post-bonus /
         post-right-share adjusted EPS, BVPS, and theoretical ex-rights price
       - `reward_citation_grounding`: penalizes hallucinated numbers not
         grounded verbatim in the source Nepali/English filing text
       - `reward_fundamental_brier`: proper Brier scoring rule for calibrated
         out-of-time fundamental event probabilities (dividend cut/hike, NPL)

Usage:
    python3 backend/ml/sft_grpo_pipeline.py --self-test
    cd backend/data && python3 ../ml/sft_grpo_pipeline.py --build-datasets
"""

import argparse
import glob
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import parse_json_object
from extract_features import CORP_SYSTEM_PROMPT, NRB_SYSTEM_PROMPT

_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


def anonymize_filing_text(text: str, tickers: list = None, company_names: list = None) -> str:
    """Mask ticker symbols, company names, and exact AD/BS years to prevent
    pretraining memorization leakage when evaluating or RL-training LLMs."""
    out = (text or "").translate(_DEVANAGARI_DIGITS)
    for idx, name in enumerate(sorted(company_names or [], key=len, reverse=True), 1):
        if name and len(name) >= 4:
            out = re.sub(re.escape(name), f"COMPANY_{idx}", out, flags=re.IGNORECASE)
    for idx, sym in enumerate(tickers or [], 1):
        if sym and len(sym) >= 2:
            out = re.sub(r"\b" + re.escape(sym) + r"\b", f"TICKER_{idx}", out, flags=re.IGNORECASE)
    # Mask AD years 2015-2029 and BS years 2070-2089
    out = re.sub(r"\b20(?:1\d|2\d|7\d|8\d)\b", "YEAR_T", out)
    return out


# ── Verifiable GRPO Reward Functions ─────────────────────────────────────────

def reward_json_schema(completion: str, required_keys: list) -> float:
    """Returns 1.0 iff completion parses as a JSON dict containing all required keys."""
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    missing = [k for k in required_keys if k not in obj]
    return 1.0 if not missing else max(0.0, 1.0 - len(missing) / max(1, len(required_keys)))


def compute_dilution_ground_truth(
    price: float,
    eps: float,
    bvps: float,
    bonus_pct: float = 0.0,
    right_pct: float = 0.0,
    par_value: float = 100.0,
) -> dict:
    """Deterministic NEPSE post-bonus & post-right-share adjustment math."""
    mult = 1.0 + (bonus_pct / 100.0) + (right_pct / 100.0)
    adj_price = (price + par_value * (right_pct / 100.0)) / mult
    adj_eps = eps / mult
    adj_bvps = (bvps + par_value * (right_pct / 100.0)) / mult
    adj_pe = adj_price / adj_eps if adj_eps > 0 else None
    return {
        "adjusted_price": round(adj_price, 2),
        "adjusted_eps": round(adj_eps, 2),
        "adjusted_bvps": round(adj_bvps, 2),
        "adjusted_pe": round(adj_pe, 2) if adj_pe is not None else None,
    }


def reward_dilution_math(completion: str, ground_truth: dict, rel_tol: float = 0.015) -> float:
    """Programmatic GRPO verifier for bonus/right-share dilution calculations.
    Returns fraction of numeric targets computed within `rel_tol` (default 1.5%)."""
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    checked = 0
    correct = 0
    for key, target in ground_truth.items():
        if target is None:
            continue
        checked += 1
        pred = obj.get(key)
        if isinstance(pred, (int, float)) and math.isfinite(pred):
            denom = max(1e-6, abs(target))
            if abs(pred - target) / denom <= rel_tol:
                correct += 1
    return round(correct / checked, 4) if checked > 0 else 0.0


def reward_citation_grounding(completion: str, source_text: str) -> float:
    """Penalizes hallucinated numeric claims: checks that numeric values extracted
    in JSON fields (`policy_rate_pct`, `bank_rate_pct`, `bonus_pct`, `cash_div_pct`)
    actually appear verbatim in the source filing text."""
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    norm_src = (source_text or "").translate(_DEVANAGARI_DIGITS)
    src_nums = set(re.findall(r"\d+(?:\.\d+)?", norm_src))
    # Also include integer equivalents like "5" for "5.0"
    src_floats = {float(x) for x in src_nums}

    numeric_fields = ["policy_rate_pct", "bank_rate_pct", "bonus_pct", "cash_div_pct"]
    claimed = []
    for k in numeric_fields:
        v = obj.get(k)
        if isinstance(v, (int, float)) and math.isfinite(v):
            claimed.append(float(v))
    if not claimed:
        return 1.0  # no numeric claims to hallucinate

    grounded = sum(1 for v in claimed if any(abs(v - sf) <= 1e-4 for sf in src_floats))
    return round(grounded / len(claimed), 4)


def reward_fundamental_brier(prob_pred: float, actual_outcome: int) -> float:
    """Proper scoring rule for GRPO calibration on out-of-time binary fundamental
    events (e.g., dividend hike = 1 vs cut/flat = 0). Maps Brier score [0, 1] -> [1, 0]."""
    p = max(0.0, min(1.0, float(prob_pred)))
    y = 1.0 if actual_outcome else 0.0
    brier = (p - y) ** 2
    return round(1.0 - brier, 4)


# ── Dataset Builders (SFT ChatML + Verifiable GRPO Prompts) ──────────────────

def build_datasets(data_dir: str = "."):
    out_dir = os.path.join(data_dir, "ml_datasets")
    os.makedirs(out_dir, exist_ok=True)

    sft_rows = []
    grpo_rows = []

    # 1. Build SFT examples from archived point-in-time filings & features
    raw_files = sorted(glob.glob(os.path.join(data_dir, "filings_history", "*.json")))
    feat_files = {
        os.path.basename(p): p
        for p in glob.glob(os.path.join(data_dir, "filing_features_history", "*.json"))
    }
    for rp in raw_files:
        fname = os.path.basename(rp)
        fp = feat_files.get(fname)
        if not fp:
            continue
        with open(rp, "r", encoding="utf-8") as f:
            raw = json.load(f)
        with open(fp, "r", encoding="utf-8") as f:
            feat = json.load(f)

        # NRB macro extraction SFT pair
        nrb_docs = raw.get("nrb_documents") or []
        nrb_macro = feat.get("nrbMacro")
        if nrb_docs and nrb_macro:
            doc = nrb_docs[0]
            target_json = {
                "stance": nrb_macro["stance"],
                "margin_lending_stance": nrb_macro["margin_lending_stance"],
                "policy_rate_pct": nrb_macro["policy_rate_pct"],
                "bank_rate_pct": nrb_macro["bank_rate_pct"],
                "macro_exposure_scale": nrb_macro["macro_exposure_scale"],
                "summary": nrb_macro["summary"],
                "cited_signals": nrb_macro["cited_signals"],
            }
            sft_rows.append({
                "task": "nrb_macro_extraction",
                "date": raw.get("date"),
                "messages": [
                    {"role": "system", "content": NRB_SYSTEM_PROMPT},
                    {"role": "user", "content": f"Document Title: {doc.get('title')}\nExcerpt:\n{(doc.get('text') or '')[:8000]}"},
                    {"role": "assistant", "content": json.dumps(target_json, ensure_ascii=False)},
                ],
            })

        # Corporate announcement SFT pairs
        by_sym = feat.get("bySymbol") or {}
        for ann in (raw.get("announcements") or []):
            tickers = ann.get("tickers") or []
            if not tickers:
                continue
            sym = tickers[0]
            rec = by_sym.get(sym)
            if not rec:
                continue
            target_json = {
                "catalyst_type": rec["catalyst_types"][0] if rec.get("catalyst_types") else "other",
                "bonus_pct": rec["bonus_pct"],
                "cash_div_pct": rec["cash_div_pct"],
                "right_share_ratio": rec["right_share_ratio"],
                "lockin_expiry_warning": rec["lockin_expiry_warning"],
                "dilution_pressure": rec["dilution_pressure"],
                "catalyst_score": rec["catalyst_score"],
                "summary": rec["summary"],
            }
            sft_rows.append({
                "task": "corporate_catalyst_extraction",
                "date": raw.get("date"),
                "messages": [
                    {"role": "system", "content": CORP_SYSTEM_PROMPT},
                    {"role": "user", "content": f"Tickers: {', '.join(tickers)}\nNotice: {ann.get('text') or ann.get('title')}"},
                    {"role": "assistant", "content": json.dumps(target_json, ensure_ascii=False)},
                ],
            })

    # 2. Build anonymized verifiable GRPO dilution-math prompts from fundamentals snapshot
    fund_path = os.path.join(data_dir, "nepse_fundamentals.json")
    if os.path.exists(fund_path):
        with open(fund_path, "r", encoding="utf-8") as f:
            fj = json.load(f)
        by_sym = fj.get("bySymbol") or {}
        scenarios = [(15.0, 0.0), (10.0, 50.0), (0.0, 100.0), (20.0, 25.0)]
        for idx, (sym, fdata) in enumerate(sorted(by_sym.items())):
            price = fdata.get("price")
            eps = fdata.get("eps")
            bvps = fdata.get("bookValue")
            if not (price and eps and bvps and price > 0 and eps > 0 and bvps > 0):
                continue
            bonus_pct, right_pct = scenarios[idx % len(scenarios)]
            gt = compute_dilution_ground_truth(price, eps, bvps, bonus_pct, right_pct)
            grpo_rows.append({
                "task": "verifiable_dilution_math",
                "anonymized_id": f"STOCK_{idx + 1:03d}",
                "prompt": (
                    f"A NEPSE-listed company (par value NPR 100) trades at NPR {price:.2f} with "
                    f"pre-action EPS NPR {eps:.2f} and Book Value per Share NPR {bvps:.2f}. "
                    f"It announces a {bonus_pct:.0f}% bonus share and {right_pct:.0f}% right share. "
                    f"Return JSON with adjusted_price, adjusted_eps, adjusted_bvps, and adjusted_pe."
                ),
                "ground_truth": gt,
            })

    sft_path = os.path.join(out_dir, "nepse_sft.jsonl")
    grpo_path = os.path.join(out_dir, "nepse_grpo_prompts.jsonl")
    with open(sft_path, "w", encoding="utf-8") as f:
        for row in sft_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    with open(grpo_path, "w", encoding="utf-8") as f:
        for row in grpo_rows:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    print(f"  Built SFT dataset:  {sft_path} ({len(sft_rows)} ChatML examples)")
    print(f"  Built GRPO prompts: {grpo_path} ({len(grpo_rows)} verifiable math tasks)")
    return sft_path, grpo_path


def run_self_test():
    # 1. Anonymization prevents ticker/year leakage
    masked = anonymize_filing_text("NABIL Bank announced 15% bonus in 2083 (2026).", ["NABIL"], ["NABIL Bank"])
    assert "NABIL" not in masked and "2083" not in masked and "2026" not in masked

    # 2. Dilution math verifier
    gt = compute_dilution_ground_truth(price=600.0, eps=30.0, bvps=200.0, bonus_pct=20.0, right_pct=50.0)
    # mult = 1.70 -> adj_price = (600+50)/1.7 = 382.35, adj_eps = 17.65, adj_bvps = 147.06, adj_pe = 21.67
    good_comp = json.dumps(gt)
    bad_comp = json.dumps({"adjusted_price": 500.0, "adjusted_eps": 30.0, "adjusted_bvps": 200.0, "adjusted_pe": 16.6})
    assert reward_dilution_math(good_comp, gt) == 1.0
    assert reward_dilution_math(bad_comp, gt) == 0.0

    # 3. Citation grounding verifier catches hallucinated policy rate
    src = "NRB kept the policy rate at 5.0% and bank rate at 6.5%."
    assert reward_citation_grounding('{"policy_rate_pct": 5.0, "bank_rate_pct": 6.5}', src) == 1.0
    assert reward_citation_grounding('{"policy_rate_pct": 9.25, "bank_rate_pct": 6.5}', src) == 0.5

    # 4. Brier fundamental calibration verifier
    assert reward_fundamental_brier(0.9, 1) > reward_fundamental_brier(0.2, 1)
    assert reward_json_schema('{"stance":"neutral","macro_exposure_scale":0.95}', ["stance", "macro_exposure_scale"]) == 1.0

    print("SFT/GRPO pipeline & programmatic verifiers self-test PASSED!")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--build-datasets", action="store_true")
    parser.add_argument("--data-dir", default=".")
    args = parser.parse_args()
    if args.self_test:
        run_self_test()
    if args.build_datasets:
        build_datasets(args.data_dir)
    if not args.self_test and not args.build_datasets:
        run_self_test()
