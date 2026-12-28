"""
Stage 1C — SFT Dataset Builder & Verifiable GRPO Reward Functions for Inkling-2
================================================================================
Builds training datasets and programmatic verifiers for fine-tuning
Inkling 2 Mini (LoRA via Unsloth/TRL) or Inkling 2 Small (via Tinker)
specifically on HIGH-SNR, VERIFIABLE NEPSE financial-analysis tasks
(NOT raw noisy daily price prediction!).

Key guarantees:
  - Per-announcement 1-to-1 SFT labels (never copied from merged `bySymbol`!).
  - Shared bounded NRB prompt excerpts (`NRB_EXCERPT_MAX_CHARS=2400`) so
    assistant JSON targets are never sliced off by `max_seq_len=2048`.
  - Every numeric claim in SFT labels is verified against its own prompt text.
  - Strict typed GRPO reward verifiers (rejects booleans/strings, excludes
    unchanged targets like bonus-only P/E, gates secondary rewards on schema).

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
from extract_features import (
    CORP_SYSTEM_PROMPT,
    NRB_EXCERPT_MAX_CHARS,
    NRB_SYSTEM_PROMPT,
    PARSER_VERSION,
    build_corp_user_prompt,
    build_nrb_user_prompt,
    deterministic_parse_announcement,
    deterministic_parse_nrb,
    is_garbled_preeti_text,
)

_DEVANAGARI_DIGITS = str.maketrans("०१२३४५६७८९", "0123456789")


def _is_finite_number(v) -> bool:
    return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)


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

def reward_json_schema(completion: str, required_keys: list, numeric_keys: list = None) -> float:
    """Returns 1.0 iff completion parses as a JSON dict containing all `required_keys`
    and every key in `numeric_keys` (if provided) holds a finite non-boolean number;
    otherwise returns 0.0 (strict binary check — M17, N3)."""
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    if any(k not in obj for k in required_keys):
        return 0.0
    for nk in (numeric_keys or []):
        if not _is_finite_number(obj.get(nk)):
            return 0.0
    return 1.0


def compute_dilution_ground_truth(
    price: float,
    eps: float,
    bvps: float,
    bonus_pct: float = 0.0,
    right_pct: float = 0.0,
    par_value: float = 100.0,
    sequential: bool = False,
) -> dict:
    """Deterministic NEPSE post-bonus & post-right-share adjustment math.

    - `sequential=False` (default): both bonus and right shares are declared on
      the original pre-action holding: `mult = 1 + b + r`.
    - `sequential=True`: bonus shares are allotted first, then right shares are
      applied on the post-bonus capital: `mult = (1 + b) * (1 + r)` (N2).
    """
    b = bonus_pct / 100.0
    r = right_pct / 100.0
    if sequential:
        # Step 1: bonus on original; Step 2: right on post-bonus shares
        new_right_per_orig = (1.0 + b) * r
        mult = (1.0 + b) * (1.0 + r)
    else:
        new_right_per_orig = r
        mult = 1.0 + b + r

    adj_price = (price + par_value * new_right_per_orig) / mult
    adj_eps = eps / mult
    adj_bvps = (bvps + par_value * new_right_per_orig) / mult
    adj_pe = adj_price / adj_eps if adj_eps > 0 else None
    return {
        "adjusted_price": round(adj_price, 2),
        "adjusted_eps": round(adj_eps, 2),
        "adjusted_bvps": round(adj_bvps, 2),
        "adjusted_pe": round(adj_pe, 2) if adj_pe is not None else None,
    }


def reward_dilution_math(
    completion: str,
    ground_truth: dict,
    rel_tol: float = 0.015,
    exclude_keys: set = None,
) -> float:
    """Programmatic GRPO verifier for bonus/right-share dilution calculations.

    - Rejects booleans and non-finite values (M17).
    - Supports `exclude_keys` so unchanged targets (e.g. `adjusted_pe` on
      bonus-only actions where P/E is invariant) cannot grant free reward (M18).
    """
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    skip = set(exclude_keys or ())
    checked = 0
    correct = 0
    for key, target in ground_truth.items():
        if target is None or key in skip:
            continue
        checked += 1
        pred = obj.get(key)
        if _is_finite_number(pred):
            denom = max(1e-6, abs(target))
            if abs(float(pred) - float(target)) / denom <= rel_tol:
                correct += 1
    return round(correct / checked, 4) if checked > 0 else 0.0


def reward_dilution_exact_bonus(
    completion: str,
    ground_truth: dict,
    required_keys: list,
    exclude_keys: set = None,
) -> float:
    """Task-specific precision & numeric-integrity reward for GRPO dilution math (M17).
    Gated on strict valid schema + positive finite numbers; awards 1.0 iff all
    changed targets are within 0.25% exact tolerance."""
    if reward_json_schema(completion, required_keys, numeric_keys=required_keys) < 1.0:
        return 0.0
    obj = parse_json_object(completion)
    if any(float(obj[k]) <= 0 for k in required_keys):
        return 0.0
    acc = reward_dilution_math(completion, ground_truth, rel_tol=0.0025, exclude_keys=exclude_keys)
    return 1.0 if acc >= 1.0 else 0.0


def _ratio_appears_in_source(ratio_val: float, norm_src: str, src_floats: set) -> bool:
    """Check if a right_share_ratio (e.g., 1.0 or 0.4) is grounded as a ratio (1:1, 10:4),
    percentage (100%, 40%), or literal float in the source text."""
    # Direct float match or percentage match (ratio * 100)
    for cand in (ratio_val, ratio_val * 100.0):
        if any(abs(cand - sf) <= 1e-3 for sf in src_floats):
            return True
    # Explicit a:b ratio match (e.g. 10:4 -> 4/10 = 0.4)
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)", norm_src):
        a, b = float(m.group(1)), float(m.group(2))
        if a > 0 and abs((b / a) - ratio_val) <= 1e-3:
            return True
    return False


def reward_citation_grounding(completion: str, source_text: str) -> float:
    """Penalizes hallucinated numeric claims in NRB/corporate extraction outputs.
    Checks `policy_rate_pct`, `interbank_rate_pct`, `bank_rate_pct`, `bonus_pct`,
    `cash_div_pct`, and `right_share_ratio` against `source_text` (M17, M20)."""
    obj = parse_json_object(completion)
    if not obj:
        return 0.0
    norm_src = (source_text or "").translate(_DEVANAGARI_DIGITS)
    src_floats = {float(x) for x in re.findall(r"\d+(?:\.\d+)?", norm_src)}

    plain_fields = ["policy_rate_pct", "interbank_rate_pct", "bank_rate_pct", "bonus_pct", "cash_div_pct"]
    total = 0
    grounded = 0

    for k in plain_fields:
        v = obj.get(k)
        if _is_finite_number(v):
            total += 1
            if src_floats and any(abs(float(v) - sf) <= 1e-3 for sf in src_floats):
                grounded += 1

    rr = obj.get("right_share_ratio")
    if _is_finite_number(rr):
        total += 1
        if norm_src and _ratio_appears_in_source(float(rr), norm_src, src_floats):
            grounded += 1

    if total == 0:
        return 1.0 if norm_src.strip() else 0.0
    if not norm_src.strip():
        return 0.0
    return round(grounded / total, 4)


def reward_fundamental_brier(prob_pred: float, actual_outcome: int) -> float:
    """Proper scoring rule for GRPO calibration on out-of-time binary fundamental
    events (e.g., dividend hike = 1 vs cut/flat = 0). Maps Brier score [0, 1] -> [1, 0]."""
    p = max(0.0, min(1.0, float(prob_pred)))
    y = 1.0 if actual_outcome else 0.0
    brier = (p - y) ** 2
    return round(1.0 - brier, 4)


# ── Dataset Builders (SFT ChatML + Verifiable GRPO Prompts) ──────────────────

def _build_nrb_target_from_excerpt(doc: dict, excerpt_prompt: str, feat_macro: dict = None) -> "dict | None":
    """Build an NRB target JSON strictly grounded in `excerpt_prompt` (C2/C3/R3/M20).
    Rejects any candidate label that omits a rate explicitly present in `excerpt_prompt`."""
    excerpt_only_doc = {**doc, "text": excerpt_prompt}
    reparsed = deterministic_parse_nrb([excerpt_only_doc])

    candidate = None
    if feat_macro and isinstance(feat_macro, dict):
        cand = {
            "stance": feat_macro.get("stance", "neutral"),
            "margin_lending_stance": feat_macro.get("margin_lending_stance", "neutral"),
            "policy_rate_pct": feat_macro.get("policy_rate_pct"),
            "interbank_rate_pct": feat_macro.get("interbank_rate_pct"),
            "bank_rate_pct": feat_macro.get("bank_rate_pct"),
            "macro_exposure_scale": feat_macro.get("macro_exposure_scale", 1.0),
            "summary": feat_macro.get("summary", ""),
            "cited_signals": feat_macro.get("cited_signals", []),
        }
        # R3: Reject candidate if it leaves any rate null when the excerpt states it
        missing_rate = any(
            reparsed.get(rk) is not None and cand.get(rk) is None
            for rk in ("policy_rate_pct", "interbank_rate_pct", "bank_rate_pct")
        )
        if not missing_rate and reward_citation_grounding(json.dumps(cand, ensure_ascii=False), excerpt_prompt) == 1.0:
            candidate = cand

    if candidate is None:
        candidate = {
            "stance": reparsed["stance"],
            "margin_lending_stance": reparsed["margin_lending_stance"],
            "policy_rate_pct": reparsed["policy_rate_pct"],
            "interbank_rate_pct": reparsed["interbank_rate_pct"],
            "bank_rate_pct": reparsed["bank_rate_pct"],
            "macro_exposure_scale": reparsed["macro_exposure_scale"],
            "summary": reparsed["summary"],
            "cited_signals": reparsed["cited_signals"],
        }

    if reward_citation_grounding(json.dumps(candidate, ensure_ascii=False), excerpt_prompt) < 1.0:
        return None
    return candidate


def _extract_per_announcement_target(ann: dict, extracted_by_id: dict, extracted_by_key: dict) -> dict:
    """Return strictly per-announcement label JSON (NEVER from merged `bySymbol` — C2/C3)."""
    rec = None
    if ann.get("id") and ann["id"] in extracted_by_id:
        rec = extracted_by_id[ann["id"]]
    else:
        key = (ann.get("url") or "", (ann.get("title") or "")[:120])
        rec = extracted_by_key.get(key)

    if rec is None:
        rec = deterministic_parse_announcement(ann)

    return {
        "catalyst_type": rec.get("catalyst_type", "other"),
        "bonus_pct": rec.get("bonus_pct"),
        "cash_div_pct": rec.get("cash_div_pct"),
        "right_share_ratio": rec.get("right_share_ratio"),
        "lockin_expiry_warning": bool(rec.get("lockin_expiry_warning", False)),
        "dilution_pressure": rec.get("dilution_pressure", 0.0),
        "catalyst_score": rec.get("catalyst_score", 0.0),
        "summary": rec.get("summary", (ann.get("title") or "")[:200]),
    }


def build_datasets(data_dir: str = "."):
    out_dir = os.path.join(data_dir, "ml_datasets")
    os.makedirs(out_dir, exist_ok=True)

    sft_rows = []
    grpo_rows = []
    seen_sft_keys = set()

    # 1. Build SFT examples from archived point-in-time filings & features
    raw_files = sorted(glob.glob(os.path.join(data_dir, "filings_history", "*.json")))
    raw_latest = os.path.join(data_dir, "nepse_filings_raw.json")
    if not raw_files and os.path.exists(raw_latest):
        raw_files = [raw_latest]

    feat_files = {
        os.path.basename(p): p
        for p in glob.glob(os.path.join(data_dir, "filing_features_history", "*.json"))
    }
    feat_latest = os.path.join(data_dir, "nepse_filing_features.json")

    for rp in raw_files:
        fname = os.path.basename(rp)
        fp = feat_files.get(fname)
        if not fp and os.path.exists(feat_latest):
            fp = feat_latest
        with open(rp, "r", encoding="utf-8") as f:
            raw = json.load(f)
        feat = {}
        if fp and os.path.exists(fp):
            with open(fp, "r", encoding="utf-8") as f:
                loaded_feat = json.load(f)
            # C3/R3: Ignore cached feature files generated before PARSER_VERSION so stale/buggy
            # Drive labels (e.g. null policy rates or 'no default' red flags) are never reused.
            if (loaded_feat.get("parser_version") or 0) >= PARSER_VERSION:
                feat = loaded_feat
            else:
                print(f"  [re-parse] Ignoring outdated feature cache {os.path.basename(fp)} (parser_version={loaded_feat.get('parser_version')!r} < {PARSER_VERSION})")

        # NRB macro extraction SFT pairs (bounded excerpt <= 2400 chars, verified 100% grounded, skip Preeti gibberish)
        nrb_docs = raw.get("nrb_documents") or []
        nrb_macro = feat.get("nrbMacro")
        clean_nrb_idx = 0
        for doc in nrb_docs:
            doc_text = (doc.get("text") or "").strip()
            if not doc_text:
                continue
            if is_garbled_preeti_text(doc_text):
                print(f"  [skip] Skipping legacy Preeti-encoded NRB doc from SFT: {doc.get('title')}")
                continue
            user_prompt = build_nrb_user_prompt(doc.get("title") or "", doc_text, max_chars=NRB_EXCERPT_MAX_CHARS)
            dedup_key = ("nrb", doc.get("id") or doc.get("url") or doc.get("title"))
            if dedup_key in seen_sft_keys:
                continue
            target_json = _build_nrb_target_from_excerpt(doc, user_prompt, nrb_macro if clean_nrb_idx == 0 else None)
            clean_nrb_idx += 1
            if not target_json:
                continue
            seen_sft_keys.add(dedup_key)
            sft_rows.append({
                "task": "nrb_macro_extraction",
                "date": raw.get("date"),
                "messages": [
                    {"role": "system", "content": NRB_SYSTEM_PROMPT},
                    {"role": "user", "content": user_prompt},
                    {"role": "assistant", "content": json.dumps(target_json, ensure_ascii=False)},
                ],
            })

        # Per-announcement corporate SFT pairs (NEVER read from merged `bySymbol`!)
        extracted_list = feat.get("announcementsExtracted") or feat.get("recentCatalysts") or []
        extracted_by_id = {r["id"]: r for r in extracted_list if r.get("id")}
        extracted_by_key = {
            (r.get("source_url") or "", (r.get("title") or r.get("summary") or "")[:120]): r
            for r in extracted_list
        }

        for ann in (raw.get("announcements") or []):
            tickers = ann.get("tickers") or []
            notice_text = (ann.get("text") or ann.get("title") or "").strip()
            if not tickers or not notice_text:
                continue
            dedup_key = ("corp", ann.get("id") or ann.get("url") or notice_text[:120])
            if dedup_key in seen_sft_keys:
                continue

            user_prompt = build_corp_user_prompt(tickers, notice_text)
            target_json = _extract_per_announcement_target(ann, extracted_by_id, extracted_by_key)
            target_str = json.dumps(target_json, ensure_ascii=False)
            # Enforce 100% numeric grounding against this announcement's own prompt
            if reward_citation_grounding(target_str, user_prompt) < 1.0:
                continue

            seen_sft_keys.add(dedup_key)
            sft_rows.append({
                "task": "corporate_catalyst_extraction",
                "date": raw.get("date"),
                "messages": [
                    {"role": "system", "content": CORP_SYSTEM_PROMPT},
                    {"role": "user", "content": user_prompt},
                    {"role": "assistant", "content": target_str},
                ],
            })

    # 2. Build anonymized verifiable GRPO dilution-math prompts from fundamentals snapshot
    fund_path = os.path.join(data_dir, "nepse_fundamentals.json")
    if os.path.exists(fund_path):
        with open(fund_path, "r", encoding="utf-8") as f:
            fj = json.load(f)
        by_sym = fj.get("bySymbol") or {}
        # Include both simultaneous (original-holding basis) and sequential cases (N2)
        scenarios = [
            (15.0, 0.0, False),
            (10.0, 50.0, False),
            (0.0, 100.0, False),
            (20.0, 25.0, False),
            (15.0, 50.0, True),
        ]
        for idx, (sym, fdata) in enumerate(sorted(by_sym.items())):
            price = fdata.get("price")
            eps = fdata.get("eps")
            bvps = fdata.get("bookValue")
            if not (_is_finite_number(price) and _is_finite_number(eps) and _is_finite_number(bvps)):
                continue
            if price <= 0 or eps <= 0 or bvps <= 0:
                continue
            bonus_pct, right_pct, seq = scenarios[idx % len(scenarios)]
            gt = compute_dilution_ground_truth(price, eps, bvps, bonus_pct, right_pct, sequential=seq)
            basis_desc = (
                "Both actions are sequential: bonus shares are allotted first, and the right share applies to the post-bonus share count."
                if seq
                else "Both bonus and right shares are declared simultaneously on the original pre-action holding."
            )
            # Track unchanged targets so GRPO doesn't award free points for copying input P/E on bonus-only cases (M18)
            exclude_keys = ["adjusted_pe"] if right_pct == 0.0 else []
            grpo_rows.append({
                "task": "verifiable_dilution_math",
                "anonymized_id": f"STOCK_{idx + 1:03d}",
                "sequential": seq,
                "exclude_keys": exclude_keys,
                "prompt": (
                    f"A NEPSE-listed company (par value NPR 100) trades at NPR {price:.2f} with "
                    f"pre-action EPS NPR {eps:.2f} and Book Value per Share NPR {bvps:.2f}. "
                    f"It announces a {bonus_pct:.0f}% bonus share and {right_pct:.0f}% right share. "
                    f"{basis_desc} "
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

    # 2. Dilution math verifier — simultaneous AND sequential (N2), rejects booleans (M17), excludes bonus-only P/E (M18)
    gt = compute_dilution_ground_truth(price=600.0, eps=30.0, bvps=200.0, bonus_pct=20.0, right_pct=50.0)
    assert gt["adjusted_price"] == 382.35 and gt["adjusted_eps"] == 17.65
    gt_seq = compute_dilution_ground_truth(price=600.0, eps=30.0, bvps=200.0, bonus_pct=20.0, right_pct=50.0, sequential=True)
    # mult = 1.2 * 1.5 = 1.80, right cash = 100 * 0.6 = 60 -> adj_price = 660 / 1.8 = 366.67
    assert gt_seq["adjusted_price"] == 366.67 and gt_seq["adjusted_eps"] == 16.67
    assert reward_dilution_math(json.dumps(gt), gt) == 1.0
    assert reward_dilution_math('{"adjusted_price": true, "adjusted_eps": 17.65, "adjusted_bvps": 147.06, "adjusted_pe": 21.67}', gt) < 1.0
    gt_bonus_only = compute_dilution_ground_truth(price=600.0, eps=30.0, bvps=200.0, bonus_pct=20.0, right_pct=0.0)
    # Copying input P/E=20.0 with wrong price/eps/bvps must score 0.0 when adjusted_pe is excluded
    copy_pe = json.dumps({"adjusted_price": 600.0, "adjusted_eps": 30.0, "adjusted_bvps": 200.0, "adjusted_pe": 20.0})
    assert reward_dilution_math(copy_pe, gt_bonus_only, exclude_keys={"adjusted_pe"}) == 0.0

    # 3. Strict typed schema verifier (M17, N3)
    req = ["adjusted_price", "adjusted_eps", "adjusted_bvps", "adjusted_pe"]
    assert reward_json_schema(json.dumps(gt), req, numeric_keys=req) == 1.0
    assert reward_json_schema('{"adjusted_price": "382.35", "adjusted_eps": 17.65, "adjusted_bvps": 147.06, "adjusted_pe": 21.67}', req, numeric_keys=req) == 0.0
    assert reward_json_schema('{"adjusted_price": 382.35}', req, numeric_keys=req) == 0.0  # no partial credit

    # 4. Citation grounding catches hallucinations, checks interbank_rate_pct & right_share_ratio, rejects empty text (M20)
    src = "NRB kept the policy rate at 5.0%, inter-bank rate at 2.9%, and bank rate at 6.5%."
    assert reward_citation_grounding('{"policy_rate_pct": 5.0, "interbank_rate_pct": 2.9, "bank_rate_pct": 6.5}', src) == 1.0
    assert reward_citation_grounding('{"policy_rate_pct": 9.25, "bank_rate_pct": 6.5}', src) == 0.5
    assert reward_citation_grounding('{"policy_rate_pct": 5.0}', "") == 0.0
    assert reward_citation_grounding('{"right_share_ratio": 0.4}', "Company proposes right share in the ratio of 10:4.") == 1.0
    assert reward_citation_grounding('{"right_share_ratio": 1.0}', "Company announces 10% bonus share.") == 0.0

    # 5. C11 NRB rate parsing regression tests
    assert deterministic_parse_nrb([{"title": "T", "text": "policy rate 4.25%"}])["policy_rate_pct"] == 4.25
    assert deterministic_parse_nrb([{"title": "T", "text": "The policy rate is 4.25 percent."}])["policy_rate_pct"] == 4.25
    assert deterministic_parse_nrb([{"title": "T", "text": "नीतिगत दर ५.० प्रतिशतबाट घटाई ४.५ प्रतिशत कायम गरिएको छ।"}])["policy_rate_pct"] == 4.5
    for inter_txt in [
        "अन्तर बैंक दर २.९ प्रतिशत रहेको छ।",
        "अन्तर-बैंक दर २.९ प्रतिशत रहेको छ।",
        "Weighted average inter-bank rate at 2.9%.",
    ]:
        res = deterministic_parse_nrb([{"title": "T", "text": inter_txt}])
        assert res["interbank_rate_pct"] == 2.9, f"interbank failed on {inter_txt}: {res}"
        assert res["bank_rate_pct"] is None, f"interbank leaked into bank_rate on {inter_txt}: {res}"

    # 6. M13 word boundaries ("executive" != "cut", "capital" != "cap")
    m13 = deterministic_parse_nrb([{"title": "T", "text": "The executive director discussed share collateral and capital adequacy."}])
    assert m13["margin_lending_stance"] == "neutral", f"M13 false positive: {m13}"
    assert m13["macro_exposure_scale"] == 0.95

    # 7. M14 negation & word-order corporate notice tests
    assert deterministic_parse_announcement({"title": "Company reports no default on loans."})["catalyst_type"] != "red_flag"
    assert deterministic_parse_announcement({"title": "Company announces bonus share of 15 percent."})["bonus_pct"] == 15.0
    assert deterministic_parse_announcement({"title": "Company announces right share in the ratio of 10:4."})["right_share_ratio"] == 0.4
    assert deterministic_parse_announcement({"title": "Board approves right share proposal."})["right_share_ratio"] is None

    # 8. C2/C3 per-announcement labeling never copies merged bySymbol across different notices
    ann_bonus = {"id": "a1", "title": "ABC proposes 10% bonus share", "text": "ABC proposes 10% bonus share", "tickers": ["ABC"]}
    ann_right = {"id": "a2", "title": "ABC announces 100% right share", "text": "ABC announces 100% right share", "tickers": ["ABC"]}
    lbl_right = _extract_per_announcement_target(ann_right, {}, {})
    assert lbl_right["catalyst_type"] == "right_share_dilution"
    assert lbl_right["right_share_ratio"] == 1.0
    assert lbl_right["bonus_pct"] is None, f"Right-share notice inherited bonus label: {lbl_right}"

    # 9. M19 Inkling reasoning with stray braces does not break JSON parsing
    tricky = '<|content_thinking|>Let {x=1} be pre-action.<|end_message|><|message_model|><|content_text|>{"adjusted_price": 382.35}<|end_message|>'
    assert parse_json_object(tricky) == {"adjusted_price": 382.35}

    # 10. NRB prompt excerpt length stays strictly bounded (prevents 2048-token truncation)
    long_nrb = ("ब्याजदर विवरण " * 800) + "\n\nThe policy rate is 4.25 percent and bank rate is 6.0%."
    prompt = build_nrb_user_prompt("NRB Review", long_nrb)
    assert len(prompt) <= NRB_EXCERPT_MAX_CHARS + 120
    assert "4.25" in prompt

    # 11. Brier fundamental calibration verifier
    assert reward_fundamental_brier(0.9, 1) > reward_fundamental_brier(0.2, 1)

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
