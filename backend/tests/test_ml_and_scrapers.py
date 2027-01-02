"""
Comprehensive Regression Tests for ML Pipeline, Verifiers & NEPSE Scrapers
===========================================================================
Covers every Critical, High-regression (R1-R5), and Moderate audit finding
(zero GPU, zero external APIs):
  - C1: Unmasking `<|message_model|><|content_text|>` reply header before trained
        answer, rejecting un-unmasked headers, rejecting invalid JSON, and
        checking ALL rows (catching a fully masked 4th row).
  - C2/C3/R3: Per-announcement SFT labeling, ignoring outdated feature caches
        (`parser_version < 2`), and failing grounding when excerpt states a rate
        but label is null.
  - C4/C5/R5: Dry-run output isolation + refusing to overwrite gold SFT on failed
        full runs + `.bak` backup before replacing.
  - C6: `scrape_filings.py` exits non-zero when `nepse_sectors.csv` is missing.
  - C7: Null numeric LLM fields (`macro_exposure_scale`, `dilution_pressure`,
        `catalyst_score`) never raise `TypeError` in `extract_all()`.
  - C10: Mutual funds & promoter/promotor shares excluded from equity universe.
  - C11/R2: Wrapped lines (`नीतिगत दर\n४.२५ प्रतिशत`), two rates in one sentence
        (`Interbank rate 2.9% and bank rate 5.75%`), and percentage-point deltas
        (`Raised by 0.5 percentage points to 5.5 percent`).
  - R1: Multi-page NRB excerpt ranks rate+number sentences on Page 2 ahead of
        Page 1 inflation/liquidity prose.
  - R4/M15: Parsing `"Dec 27, 2026"` dates and preserving newest-first priority
        when merging undated notices.
  - M9, M11, M12, M13, M14, M16, M17, M18, M19.
"""

import importlib
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

import pandas as pd

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.join(ROOT, "ml"))
sys.path.insert(0, os.path.join(ROOT, "scrapers"))

import extract_features as ef
import generate_gold_sft as ggs
import inkling_client as ic
import scrape_filings as sf
import scrape_fundamentals as sfund
import scrape_nepse as sn
import scrape_news as snews
import scrape_tbills as stb
import sft_grpo_pipeline as sgp
import train_grpo_colab as tgc
import train_sft_colab as tsc


# Toy Inkling-2 tokenizer with real special token IDs matching the official template
SPECIAL_TOKS = {
    "<|message_user|>": 1000,
    "<|content_text|>": 1001,
    "<|end_message|>": 1002,
    "<|message_model|>": 1003,
    "<|content_thinking|>": 1004,
    "<|content_model_end_sampling|>": 1005,
}
ID_TO_SPECIAL = {v: k for k, v in SPECIAL_TOKS.items()}


class ToyInklingTokenizer:
    def encode_piece(self, s: str) -> list:
        out = []
        i = 0
        while i < len(s):
            matched = False
            for tok, tid in SPECIAL_TOKS.items():
                if s.startswith(tok, i):
                    out.append(tid)
                    i += len(tok)
                    matched = True
                    break
            if not matched:
                out.append(ord(s[i]))
                i += 1
        return out

    def decode(self, ids, skip_special_tokens=False) -> str:
        parts = []
        for tid in ids:
            if tid in ID_TO_SPECIAL:
                if not skip_special_tokens:
                    parts.append(ID_TO_SPECIAL[tid])
            else:
                parts.append(chr(tid))
        return "".join(parts)


class NullReturningLLMClient:
    """Mock Inkling client returning null numeric fields to verify C7 resilience."""
    model = "mock-inkling-2"

    def is_configured(self):
        return True

    def is_reachable(self):
        return True

    def extract_json(self, system_prompt, user_prompt, **kwargs):
        if "monetary-policy" in system_prompt:
            return {
                "stance": "neutral",
                "margin_lending_stance": None,
                "policy_rate_pct": 4.25,
                "interbank_rate_pct": None,
                "bank_rate_pct": None,
                "macro_exposure_scale": None,  # C7 null!
                "summary": "Test summary",
                "cited_signals": [],
            }
        return {
            "catalyst_type": "dividend",
            "bonus_pct": 10.0,
            "cash_div_pct": None,
            "right_share_ratio": None,
            "lockin_expiry_warning": False,
            "dilution_pressure": None,  # C7 null!
            "catalyst_score": None,     # C7 null!
            "summary": "Null numeric fields test",
        }


class AuditRegressionTests(unittest.TestCase):
    def test_c1_unmasks_reply_header_and_verifies_every_row(self):
        tok = ToyInklingTokenizer()
        header_str = "<|message_model|><|content_text|>"
        header_ids = tok.encode_piece(header_str)

        full_text = (
            "<|message_user|><|content_text|>Notice: 10% bonus<|end_message|>"
            "<|message_model|><|content_thinking|><|end_message|>"
            "<|message_model|><|content_text|>{\"bonus_pct\": 10}<|end_message|><|content_model_end_sampling|>"
        )
        inst, resp = tsc.detect_response_delimiters(full_text)
        self.assertEqual((inst, resp), ("<|message_user|>", header_str))

        ids = tok.encode_piece(full_text)
        # Simulate Unsloth's train_on_responses_only masking everything up through <|message_model|><|content_text|>
        ans_start = ids.index(ord("{"))
        unsloth_labels = [-100] * ans_start + ids[ans_start:]

        # 1. BEFORE header unmasking, C1 verification MUST FAIL (catches the bug from 13b76a4!)
        with self.assertRaises(RuntimeError):
            tsc.verify_masked_labels(
                [{"input_ids": ids, "labels": unsloth_labels}],
                tok,
                expected_header_ids=header_ids,
            )

        # 2. AFTER unmask_response_header_dataset, first trained token is <|message_model|> + <|content_text|> + valid JSON
        fixed_ds = tsc.unmask_response_header_dataset([{"input_ids": ids, "labels": unsloth_labels}], header_ids)
        tsc.verify_masked_labels(fixed_ds, tok, expected_header_ids=header_ids)
        unmasked = [t for t, l in zip(fixed_ds[0]["input_ids"], fixed_ds[0]["labels"]) if l != -100]
        self.assertEqual(unmasked[:2], [SPECIAL_TOKS["<|message_model|>"], SPECIAL_TOKS["<|content_text|>"]])

        # 3. A fully masked 4th row MUST FAIL even when rows 0-2 pass!
        four_rows = fixed_ds * 3 + [{"input_ids": ids, "labels": [-100] * len(ids)}]
        with self.assertRaises(RuntimeError):
            tsc.verify_masked_labels(four_rows, tok, expected_header_ids=header_ids)

        # 4. Invalid JSON `{not valid}` MUST FAIL real JSON parsing check!
        bad_json_text = (
            "<|message_user|><|content_text|>Notice<|end_message|>"
            "<|message_model|><|content_text|>{not valid json}<|end_message|>"
        )
        b_ids = tok.encode_piece(bad_json_text)
        b_start = b_ids.index(SPECIAL_TOKS["<|message_model|>"])
        b_labs = [-100] * b_start + b_ids[b_start:]
        with self.assertRaises(RuntimeError):
            tsc.verify_masked_labels([{"input_ids": b_ids, "labels": b_labs}], tok, expected_header_ids=header_ids)

    def test_r1_nrb_excerpt_ranks_page2_policy_rate_ahead_of_page1_prose(self):
        page1 = ("Domestic inflation moderated and banking sector liquidity remained adequate across provinces. " * 32)
        self.assertGreater(len(page1), 2500)
        page2 = "The Nepal Rastra Bank kept the policy rate at 4.25 percent and bank rate at 5.75 percent."
        excerpt = ef.select_nrb_excerpt(page1 + "\n\n" + page2, max_chars=2400)
        self.assertLessEqual(len(excerpt), 2400)
        self.assertIn("4.25", excerpt)
        parsed = ef.deterministic_parse_nrb([{"title": "NRB Review", "text": excerpt}])
        self.assertEqual(parsed["policy_rate_pct"], 4.25)
        self.assertEqual(parsed["bank_rate_pct"], 5.75)

    def test_r2_c11_wrapped_lines_two_rates_and_percentage_points(self):
        # Wrapped line break between label and value
        wrapped = "मौद्रिक नीतिको नीतिगत दर\n४.२५ प्रतिशत कायम गरिएको छ।"
        self.assertEqual(ef.deterministic_parse_nrb([{"title": "T", "text": wrapped}])["policy_rate_pct"], 4.25)

        # Two rates in the same sentence
        same_sent = "Weighted average interbank rate 2.9% and bank rate 5.75%."
        p2 = ef.deterministic_parse_nrb([{"title": "T", "text": same_sent}])
        self.assertEqual(p2["interbank_rate_pct"], 2.9)
        self.assertEqual(p2["bank_rate_pct"], 5.75)

        # Raised by 0.5 percentage points to 5.5 percent
        delta_sent = "The policy rate was raised by 0.5 percentage points to 5.5 percent."
        p3 = ef.deterministic_parse_nrb([{"title": "T", "text": delta_sent}])
        self.assertEqual(p3["policy_rate_pct"], 5.5)

        # Original C11 examples
        self.assertEqual(ef.deterministic_parse_nrb([{"title": "T", "text": "policy rate 4.25%"}])["policy_rate_pct"], 4.25)
        self.assertEqual(ef.deterministic_parse_nrb([{"title": "T", "text": "The policy rate is 4.25 percent."}])["policy_rate_pct"], 4.25)
        self.assertEqual(
            ef.deterministic_parse_nrb([{"title": "T", "text": "नीतिगत दर ५.० प्रतिशतबाट घटाई ४.५ प्रतिशत कायम गरिएको छ।"}])["policy_rate_pct"],
            4.5,
        )

    def test_c3_r3_stale_unversioned_feature_cache_is_ignored_and_reparsed(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "filings_history"))
            os.makedirs(os.path.join(tmp, "filing_features_history"))
            raw = {
                "date": "2026-12-20",
                "nrb_documents": [
                    {"id": "nrb1", "title": "NRB Review", "text": "The policy rate is 4.25 percent.", "url": "https://nrb.org.np/1.pdf"}
                ],
                "announcements": [
                    {
                        "id": "ann_nodef",
                        "title": "NABIL reports no default on loans and 100% right share",
                        "text": "NABIL reports no default on loans and 100% right share",
                        "url": "https://merolagani.com/2",
                        "date": "2026-12-19",
                        "tickers": ["NABIL"],
                    }
                ],
            }
            # Stale v1 feature cache (no parser_version) with null policy_rate_pct and wrong red_flag
            stale_feat = {
                "date": "2026-12-20",
                "nrbMacro": {"stance": "neutral", "margin_lending_stance": "neutral", "policy_rate_pct": None, "bank_rate_pct": None, "macro_exposure_scale": 0.95, "summary": "old", "cited_signals": []},
                "recentCatalysts": [
                    {"id": "ann_nodef", "title": "NABIL reports no default on loans and 100% right share", "catalyst_type": "red_flag", "bonus_pct": 10.0, "cash_div_pct": None, "right_share_ratio": None, "lockin_expiry_warning": False, "dilution_pressure": 0.0, "catalyst_score": -0.85, "summary": "old wrong"}
                ],
            }
            with open(os.path.join(tmp, "filings_history", "2026-12-20.json"), "w", encoding="utf-8") as f:
                json.dump(raw, f)
            with open(os.path.join(tmp, "nepse_filing_features.json"), "w", encoding="utf-8") as f:
                json.dump(stale_feat, f)

            sft_path, _ = sgp.build_datasets(tmp)
            with open(sft_path, "r", encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]

            nrb_row = next(r for r in rows if r["task"] == "nrb_macro_extraction")
            self.assertEqual(json.loads(nrb_row["messages"][2]["content"])["policy_rate_pct"], 4.25)

            corp_row = next(r for r in rows if r["task"] == "corporate_catalyst_extraction")
            corp_lbl = json.loads(corp_row["messages"][2]["content"])
            self.assertEqual(corp_lbl["catalyst_type"], "right_share_dilution")
            self.assertIsNone(corp_lbl["bonus_pct"])

    def test_c6_scrape_filings_exits_nonzero_when_sectors_csv_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.run(
                [sys.executable, os.path.join(ROOT, "scrapers", "scrape_filings.py")],
                cwd=tmp,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0, "scrape_filings.py must fail loudly when nepse_sectors.csv is missing")
            self.assertIn("nepse_sectors.csv", proc.stdout + proc.stderr)

    def test_c7_null_llm_numeric_fields_never_abort_extraction(self):
        payload = {
            "nrb_documents": [{"id": "n1", "title": "NRB", "text": "The policy rate is 4.25 percent."}],
            "announcements": [{"id": "a1", "title": "NABIL declares 10% bonus", "date": "2026-12-20", "url": "u1", "tickers": ["NABIL"]}],
        }
        out = ef.extract_all(payload, NullReturningLLMClient())
        self.assertEqual(out["parser_version"], ef.PARSER_VERSION)
        self.assertEqual(out["nrbMacro"]["macro_exposure_scale"], 1.0)
        self.assertEqual(out["bySymbol"]["NABIL"]["dilution_pressure"], 0.0)
        self.assertEqual(out["bySymbol"]["NABIL"]["catalyst_score"], 0.0)

    def test_r4_m15_text_dates_and_undated_newest_first_merge(self):
        self.assertEqual(sf._extract_iso_date("Published on Dec 27, 2026"), "2026-12-27")
        self.assertEqual(sf._extract_iso_date("27 Dec 2026"), "2026-12-27")
        self.assertEqual(sf._extract_iso_date("December 5, 2026"), "2026-12-05")

        # Merolagani lists newest first; undated [20% bonus, 5% bonus] must keep 20% bonus!
        payload = {
            "nrb_documents": [],
            "announcements": [
                {"id": "newest", "title": "ABC declares 20% bonus share", "date": None, "url": "u_new", "tickers": ["ABC"]},
                {"id": "older", "title": "ABC declares 5% bonus share", "date": None, "url": "u_old", "tickers": ["ABC"]},
            ],
        }
        out = ef.extract_all(payload, ic.InklingClient(base_url=""))
        self.assertEqual(out["bySymbol"]["ABC"]["bonus_pct"], 20.0)

    def test_r5_c4_c5_gold_min_rows_backup_and_dry_run_isolation(self):
        with tempfile.TemporaryDirectory() as tmp:
            gold_path = os.path.join(tmp, "nepse_sft_gold.jsonl")
            with open(gold_path, "w", encoding="utf-8") as f:
                f.write('{"existing": true}\n')

            # Failed run (0 rows) must NOT overwrite existing gold file
            ok = ggs.save_gold_rows_safely(gold_path, [], min_rows=10)
            self.assertFalse(ok)
            with open(gold_path, encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), '{"existing": true}')

            # Successful run creates .bak backup before overwriting
            ok2 = ggs.save_gold_rows_safely(gold_path, [{"row": i} for i in range(10)], min_rows=10)
            self.assertTrue(ok2)
            self.assertTrue(os.path.exists(gold_path + ".bak"))
            with open(gold_path + ".bak", encoding="utf-8") as f:
                self.assertEqual(f.read().strip(), '{"existing": true}')

        self.assertEqual(ggs.resolve_output_path("ml_datasets/nepse_sft_gold.jsonl", True), "ml_datasets/nepse_sft_gold.dry_run.jsonl")
        self.assertEqual(tsc.resolve_output_dir("./sft-adapter", True), "./sft-adapter-dry-run")
        self.assertEqual(tgc.resolve_output_dir("./grpo-adapter", True), "./grpo-adapter-dry-run")

    def test_m11_partial_outage_carries_forward_nrb_docs(self):
        prev = {"announcements": [{"id": "old_a"}], "nrb_documents": [{"id": "good_nrb"}]}
        anns, nrb, stale = sf.merge_with_previous_on_partial_outage([{"id": "new_a"}], True, [], False, prev)
        self.assertEqual(anns, [{"id": "new_a"}])
        self.assertEqual(nrb, [{"id": "good_nrb"}])
        self.assertEqual(stale, ["nrb"])

    def test_c10_m9_m12_m16_m17_m19_core_regressions(self):
        for sym, name in [
            ("NIBSF2", "NIBL Samriddhi Fund 2"),
            ("LVF2", "Laxmi Value Fund - 2"),
            ("NMBHF2", "NMB Hybrid Fund L-II"),
            ("NICFC", "NIC Asia Flexi Cap Fund"),
            ("SLCF", "Sanima Large Cap Fund"),
            ("NBLP", "Nepal Bank Limited Promotor Share"),
        ]:
            self.assertFalse(sn.is_ordinary_equity(sym, name))

        symbols = {"UPPER", "SHINE", "HBL", "SBL", "NLIC", "SNLI"}
        aliases = {"himalayan bank": "HBL", "siddhartha bank": "SBL", "nepal life": "NLIC", "sun nepal life": "SNLI"}
        self.assertEqual(sf.tag_tickers("Stock hits upper circuit; profits shine", symbols, aliases), [])
        self.assertEqual(sf.tag_tickers("Sun Nepal Life announces bonus", symbols, aliases), ["SNLI"])
        self.assertEqual(snews.tag_tickers("Sun Nepal Life announces bonus", symbols, aliases), ["SNLI"])
        self.assertFalse(sf._is_valid_pdf_bytes(b"<html>" + b"x" * 2048 + b"</html>"))

        prof = sfund.parse_fundamentals_html("T", "<table><tr><th>EPS</th><td></td></tr><tr><th>P/E Ratio</th><td>25.3</td></tr></table>")
        self.assertIsNone(prof["eps"])
        self.assertEqual(prof["pe"], 25.3)

        tricky = '<|content_thinking|>Let {x=1}.<|end_message|><|message_model|><|content_text|>{"adjusted_price": 382.35}<|end_message|>'
        self.assertEqual(ic.parse_json_object(tricky), {"adjusted_price": 382.35})

    def test_s1_no_cross_label_rate_leakage_and_respectively(self):
        self.assertGreaterEqual(ef.PARSER_VERSION, 3)

        cases = [
            ("The policy rate remains unchanged and the bank rate is 5.75 percent.", None, None, 5.75),
            ("Policy Rate\nBank Rate 5.75%", None, None, 5.75),
            ("Policy rate: unchanged\nInflation 4.5%", None, None, None),
            ("The interbank rate stayed below the bank rate of 5.75%.", None, None, 5.75),
            ("नीतिगत दर यथावत राखी बैंक दर ५.७५ प्रतिशत कायम गरिएको छ।", None, None, 5.75),
            ("नीतिगत दर ५.० प्रतिशतबाट ०.५ प्रतिशत बिन्दुले घटाई ४.५ प्रतिशत", 4.5, None, None),
            ("नीतिगत दरलाई ५.० प्रतिशतबाट घटाएर ४.५ प्रतिशत", 4.5, None, None),
            (
                "bank rate, policy rate and deposit collection rate are 5.75, 4.25 and 2.75 percent respectively",
                4.25,
                None,
                5.75,
            ),
            (
                "बैंक दर, नीतिगत दर र निक्षेप संकलन दर क्रमशः ५.७५, ४.२५ र २.७५ प्रतिशत कायम गरिएको छ।",
                4.25,
                None,
                5.75,
            ),
            # Mismatched count in a 'respectively' sentence must return None rather than cross-assigning
            (
                "bank rate, policy rate and deposit collection rate are 5.75 and 4.25 percent respectively",
                None,
                None,
                None,
            ),
        ]
        for text, exp_policy, exp_ib, exp_bank in cases:
            with self.subTest(text=text):
                parsed = ef.deterministic_parse_nrb([{"title": "NRB", "text": text}])
                self.assertEqual(parsed["policy_rate_pct"], exp_policy)
                self.assertEqual(parsed["interbank_rate_pct"], exp_ib)
                self.assertEqual(parsed["bank_rate_pct"], exp_bank)

    def test_s3_colab_inference_accepts_partial_outage_exit_code_2(self):
        import colab_run_daily_inference as crdi

        with tempfile.TemporaryDirectory() as tmp:
            sc_ok = os.path.join(tmp, "exit2.py")
            with open(sc_ok, "w", encoding="utf-8") as f:
                f.write("import sys; sys.exit(2)\n")
            self.assertEqual(crdi.run_filings_scraper(sc_ok, tmp), 2)

            sc_fail = os.path.join(tmp, "exit1.py")
            with open(sc_fail, "w", encoding="utf-8") as f:
                f.write("import sys; sys.exit(1)\n")
            with self.assertRaises(subprocess.CalledProcessError):
                crdi.run_filings_scraper(sc_fail, tmp)

    def test_s4_preserve_first_seen_timestamps_across_repeated_scrapes(self):
        prev_anns = [
            {"id": "a1", "first_seen_at": "2026-10-01T10:00:00+05:45", "published_at": None},
            {"id": "a2", "first_seen_at": "2026-12-20T10:00:00+05:45", "published_at": "2026-12-20"},
        ]
        new_anns = [
            {"id": "a1", "first_seen_at": "2026-12-28T10:00:00+05:45", "published_at": None},
            {"id": "a3", "first_seen_at": "2026-12-28T10:00:00+05:45", "published_at": None},
        ]
        merged = sf.preserve_first_seen_timestamps(new_anns, prev_anns)
        self.assertEqual(merged[0]["first_seen_at"], "2026-10-01T10:00:00+05:45")
        self.assertEqual(merged[1]["first_seen_at"], "2026-12-28T10:00:00+05:45")

    def test_s5_ignore_future_title_event_dates_and_parse_sept(self):
        self.assertEqual(sf._extract_iso_date("Gazette published Sept 22, 2026", max_date="2026-12-28"), "2026-09-22")
        self.assertEqual(sf._extract_iso_date("Updated Sept. 22, 2026", max_date="2026-12-28"), "2026-09-22")
        # Future AGM event date in title must be ignored as publication date
        self.assertIsNone(sf._extract_iso_date("AGM to be held on Jan 15, 2027", max_date="2026-12-28"))
        # If both a valid past date and a future event date exist, pick the non-future one
        self.assertEqual(
            sf._extract_iso_date("Notice dated Dec 27, 2026: AGM to be held on Jan 15, 2027", max_date="2026-12-28"),
            "2026-12-27",
        )

    def test_s6_t5_long_text_without_full_stops_preserves_exact_rate_at_all_1600_positions(self):
        filler = "macroeconomic review liquidity operations across commercial banks "
        rate_phrase = " the policy rate is 4.25 percent "
        # T5: Sweep ALL 1,600 single-character positions across chunk boundaries to guarantee
        # whitespace-only slicing NEVER truncates '4.25' to '4' or loses the rate.
        wrong = []
        for pos in range(0, 1600):
            prefix = (filler * 40)[:pos]
            suffix = (filler * 60)[: (3000 - pos)]
            doc_text = prefix + rate_phrase + suffix
            excerpt = ef.select_nrb_excerpt(doc_text, max_chars=2400)
            parsed = ef.deterministic_parse_nrb([{"title": "NRB", "text": excerpt}])
            if parsed["policy_rate_pct"] != 4.25:
                wrong.append((pos, parsed["policy_rate_pct"]))
        self.assertEqual(wrong, [], f"Whitespace-bounded chunking must preserve 4.25 at all 1,600 positions (wrong={wrong[:5]})")

    def test_t1_t2_t3_t4_sentence_boundaries_unchanged_brackets_paired_lists_and_v4_cache(self):
        self.assertGreaterEqual(ef.PARSER_VERSION, 4)

        cases = [
            # T1: Full stops preserved across sentences
            ("The policy rate was left unchanged. Remittance inflows rose 12.5 percent.", None, None, None),
            ("NRB kept the policy rate unchanged. Deposits grew by 7.2 percent.", None, None, None),
            ("The Bank reviewed the bank rate. Lending rose 8 percent.", None, None, None),
            (
                "The policy rate was kept unchanged. Total deposits reached Rs. 7,200 billion, up 7.2 percent. The policy rate is 4.25 percent.",
                4.25,
                None,
                None,
            ),
            # T2: Same-sentence unrelated topic & year-ending full stop, while preserving explicit 'unchanged at 4.25%'
            ("The policy rate was unchanged while remittances rose 12.5 percent.", None, None, None),
            ("The policy rate was unchanged in 2026. Remittances rose 12.5 percent.", None, None, None),
            ("The policy rate was kept unchanged at 4.25 percent.", 4.25, None, None),
            ("नीतिगत दर ४.२५ प्रतिशत यथावत राखिएको छ।", 4.25, None, None),
            # T3: Parenthetical alias and 'interest rate corridor' must NOT cut off the stated rate
            ("The policy rate (repo rate) is 4.25 percent.", 4.25, None, None),
            ("The policy rate under the interest rate corridor is 4.25 percent.", 4.25, None, None),
            # T4: Paired lists without 'respectively', trailing comparisons after 'respectively', and one-word अन्तरबैंक ब्याजदर
            ("Policy rate and bank rate are 4.25 percent and 5.75 percent.", 4.25, None, 5.75),
            ("Policy rate and bank rate remained unchanged while remittances rose 12.5 percent and exports grew 8.0 percent.", None, None, None),
            (
                "bank rate, policy rate and deposit collection rate are 5.75, 4.25 and 2.75 percent respectively, against 3.1 last year.",
                4.25,
                None,
                5.75,
            ),
            ("अन्तरबैंक ब्याजदर २.९ प्रतिशत रहेको छ।", None, 2.9, None),
        ]
        for text, exp_policy, exp_ib, exp_bank in cases:
            with self.subTest(text=text):
                parsed = ef.deterministic_parse_nrb([{"title": "NRB", "text": text}])
                self.assertEqual(parsed["policy_rate_pct"], exp_policy)
                self.assertEqual(parsed["interbank_rate_pct"], exp_ib)
                self.assertEqual(parsed["bank_rate_pct"], exp_bank)

        # Verify v3 feature cache is rejected and re-parsed now that PARSER_VERSION == 4
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "filings_history"))
            raw = {
                "date": "2026-12-28",
                "nrb_documents": [
                    {
                        "id": "nrb_t1",
                        "title": "NRB Review",
                        "text": "The policy rate was left unchanged. Remittance inflows rose 12.5 percent.",
                        "url": "https://nrb.org.np/t1.pdf",
                    }
                ],
                "announcements": [],
            }
            v3_bad_cache = {
                "parser_version": 3,
                "date": "2026-12-28",
                "nrbMacro": {
                    "stance": "neutral",
                    "margin_lending_stance": "neutral",
                    "policy_rate_pct": 12.5,
                    "interbank_rate_pct": None,
                    "bank_rate_pct": None,
                    "macro_exposure_scale": 1.0,
                    "summary": "bad v3",
                    "cited_signals": [],
                },
                "announcementsExtracted": [],
            }
            with open(os.path.join(tmp, "filings_history", "2026-12-28.json"), "w", encoding="utf-8") as f:
                json.dump(raw, f)
            with open(os.path.join(tmp, "nepse_filing_features.json"), "w", encoding="utf-8") as f:
                json.dump(v3_bad_cache, f)

            sft_path, _ = sgp.build_datasets(tmp)
            with open(sft_path, "r", encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]
            nrb_lbl = json.loads(rows[0]["messages"][2]["content"])
            self.assertIsNone(nrb_lbl["policy_rate_pct"], "v3 cache with leaked policy_rate=12.5 must be ignored and re-parsed as None")

    def test_preeti_legacy_font_detection_and_filtering(self):
        self.assertGreaterEqual(ef.PARSER_VERSION, 5)
        preeti_sample = (
            "cfly{s jif{ @)*@÷*# sf] df}lb|s gLltsf] jflif{s dLIff k|ltj]bg "
            "g]kfn /fi6« a}+s s]Gb|Lo sfof{no afn'jf6f/, sf7df8f}+ t/ntf Joj:yfkg tyf Aofhb/ "
            "df}lb|s gLltsf] sfof{Gjog l:ylt d'b|f:kmLlt ul/Psf] 5 ePsf] 5"
        )
        unicode_nepali = (
            "आर्थिक वर्ष २०८३/८४ को मौद्रिक नीतिको पहिलो त्रैमासिक समीक्षा। "
            "हालको नीतिगत दरलाई ४.२५ प्रतिशतमा यथावत् राखिएको छ।"
        )
        english_nrb = (
            "Monetary Policy Review FY 2083/84: Nepal Rastra Bank kept the policy rate at 4.25 percent "
            "and bank rate at 5.75 percent while foreign exchange reserves remained adequate (P/E 18.5)."
        )
        self.assertTrue(ef.is_garbled_preeti_text(preeti_sample))
        self.assertFalse(ef.is_garbled_preeti_text(unicode_nepali))
        self.assertFalse(ef.is_garbled_preeti_text(english_nrb))

        # deterministic_parse_nrb must skip Preeti Doc 0 and parse clean Doc 1
        parsed = ef.deterministic_parse_nrb([
            {"id": "p1", "title": "Preeti PDF", "text": preeti_sample},
            {"id": "u1", "title": "Unicode PDF", "text": unicode_nepali},
        ])
        self.assertEqual(parsed["policy_rate_pct"], 4.25)
        self.assertEqual(parsed["source_title"], "Unicode PDF")

        # build_datasets must exclude Preeti NRB doc from nepse_sft.jsonl
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "filings_history"))
            raw = {
                "date": "2026-12-28",
                "nrb_documents": [
                    {"id": "p1", "title": "Preeti PDF", "text": preeti_sample, "url": "https://nrb.org.np/p.pdf"},
                    {"id": "u1", "title": "Unicode PDF", "text": unicode_nepali, "url": "https://nrb.org.np/u.pdf"},
                ],
                "announcements": [],
            }
            with open(os.path.join(tmp, "filings_history", "2026-12-28.json"), "w", encoding="utf-8") as f:
                json.dump(raw, f)
            sft_path, _ = sgp.build_datasets(tmp)
            with open(sft_path, "r", encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]
            self.assertEqual(len(rows), 1)
            self.assertIn("Unicode PDF", rows[0]["messages"][1]["content"])
            self.assertEqual(json.loads(rows[0]["messages"][2]["content"])["policy_rate_pct"], 4.25)

    def test_nrb_recency_selection_and_max_llm_cap(self):
        docs = [
            {
                "id": "old_mp",
                "title": "Monetary Policy 2025/26 (in English)",
                "url": "https://www.nrb.org.np/contents/uploads/2025/08/Monetary_Policy_2082-083_English.pdf",
                "text": "The policy rate is 5.0 percent.",
            },
            {
                "id": "new_macro",
                "title": "Current Macroeconomic and Financial Situation",
                "url": "https://www.nrb.org.np/contents/uploads/2026/12/Macro_Report.pdf",
                "text": "The policy rate is 6.0 percent.",
            },
            {
                "id": "new_mp",
                "title": "Monetary Policy 2083/84 1st Quarter Review",
                "url": "https://www.nrb.org.np/contents/uploads/2026/12/Monetary_Policy_83_84_Q1_Review-2.pdf",
                "text": "The policy rate is 4.25 percent and the interbank rate is 2.75 percent.",
            },
        ]
        parsed = ef.deterministic_parse_nrb(docs)
        self.assertEqual(parsed["source_title"], "Monetary Policy 2083/84 1st Quarter Review")
        self.assertEqual(parsed["policy_rate_pct"], 4.25)
        self.assertEqual(parsed["interbank_rate_pct"], 2.75)

        class _CountingClient:
            model = "fake-sft"
            def __init__(self):
                self.calls = 0
            def is_configured(self):
                return True
            def is_reachable(self):
                return True
            def extract_json(self, system_prompt, user_prompt, max_tokens=600):
                self.calls += 1
                if "Nepal Rastra Bank" in system_prompt:
                    return {
                        "stance": "accommodative",
                        "margin_lending_stance": "neutral",
                        "policy_rate_pct": 4.25,
                        "interbank_rate_pct": 2.75,
                        "bank_rate_pct": None,
                        "macro_exposure_scale": 1.0,
                        "summary": "Accommodative Q1 review",
                        "cited_signals": ["4.25%"],
                    }
                return {
                    "catalyst_type": "bonus_share",
                    "bonus_pct": 20.0,
                    "cash_div_pct": None,
                    "right_share_ratio": None,
                    "lockin_expiry_warning": False,
                    "dilution_pressure": 0.0,
                    "catalyst_score": 0.7,
                    "summary": "Newest notice",
                }

        client = _CountingClient()
        raw = {
            "nrb_documents": docs,
            "announcements": [
                {"id": "new1", "title": "NABIL announces 20% bonus share", "tickers": ["NABIL"], "published_at": "2026-12-29"},
                {"id": "old1", "title": "NBL announces 5% bonus share", "tickers": ["NBL"], "published_at": "2026-12-10"},
            ],
        }
        res = ef.extract_all(raw, client, max_llm_announcements=1)
        # 1 NRB call + 1 newest announcement call (NABIL) = 2 total LLM calls
        self.assertEqual(client.calls, 2)
        self.assertEqual(res["nrbMacro"]["source_title"], "Monetary Policy 2083/84 1st Quarter Review")
        self.assertEqual(res["bySymbol"]["NABIL"]["extractor"], "inkling-2:fake-sft")
        self.assertEqual(res["bySymbol"]["NBL"]["extractor"], "deterministic")

    def test_incremental_extraction_cache_and_invalidation(self):
        import colab_run_daily_inference as crdi

        class _MockClient:
            def __init__(self, model="fake-sft"):
                self.model = model
                self.calls = 0

            def is_configured(self):
                return True

            def is_reachable(self):
                return True

            def extract_json(self, system_prompt, user_prompt, max_tokens=600):
                self.calls += 1
                if "Nepal Rastra Bank" in system_prompt:
                    return {
                        "stance": "neutral",
                        "margin_lending_stance": "neutral",
                        "policy_rate_pct": 4.25,
                        "interbank_rate_pct": 2.75,
                        "bank_rate_pct": None,
                        "macro_exposure_scale": 0.95,
                        "summary": "Cached NRB summary",
                        "cited_signals": ["Interbank 2.75%"],
                    }
                return {
                    "catalyst_type": "bonus_share",
                    "bonus_pct": 15.0,
                    "cash_div_pct": None,
                    "right_share_ratio": None,
                    "lockin_expiry_warning": False,
                    "dilution_pressure": 0.0,
                    "catalyst_score": 0.57,
                    "summary": "Fresh LLM extraction",
                }

        nrb_doc = {
            "id": "nrb_dec",
            "title": "Current Macroeconomic Situation",
            "url": "https://www.nrb.org.np/contents/uploads/2026/12/Macro.pdf",
            "pages": 11,
            "text": "Weighted average interbank rate stood at 2.75 percent.",
            "first_seen_at": "2026-12-30T12:00:00+05:45",
        }
        ann_old = {
            "id": "ann_nabil",
            "title": "NABIL announces 15.8% cash dividend",
            "url": "https://merolagani.com/AnnouncementDetail.aspx?id=1",
            "tickers": ["NABIL"],
            "first_seen_at": "2026-12-30T12:00:00+05:45",
        }
        ann_new = {
            "id": "ann_ushec",
            "title": "USHEC proposes 15% bonus share",
            "url": "https://merolagani.com/AnnouncementDetail.aspx?id=2",
            "tickers": ["USHEC"],
            "first_seen_at": "2026-12-31T12:00:00+05:45",
        }

        # Day 1: cold run extracts NRB + NABIL (2 LLM calls)
        c1 = _MockClient("fake-sft")
        day1 = ef.extract_all({"nrb_documents": [nrb_doc], "announcements": [ann_old]}, c1)
        self.assertEqual(c1.calls, 2)
        self.assertEqual(day1["cache_stats"], {"nrb_reused": False, "announcements_reused": 0, "llm_calls": 2})

        # Day 2 (partial cache hit): same NRB + NABIL (with newer scrape first_seen_at) + 1 new notice (USHEC)
        ann_old_rescrape = {**ann_old, "first_seen_at": "2026-12-31T12:00:00+05:45"}
        raw_day2 = {"nrb_documents": [nrb_doc], "announcements": [ann_new, ann_old_rescrape]}
        self.assertEqual(ef.count_uncached_llm_targets(raw_day2, "fake-sft", day1), (0, 1))

        c2 = _MockClient("fake-sft")
        day2 = ef.extract_all(raw_day2, c2, cached_features=day1)
        self.assertEqual(c2.calls, 1)  # Only USHEC ran!
        self.assertEqual(day2["cache_stats"], {"nrb_reused": True, "announcements_reused": 1, "llm_calls": 1})
        # Preserves Day 1 earliest first_seen_at on cached notice for M10 staleness accuracy
        self.assertEqual(day2["bySymbol"]["NABIL"]["first_seen_at"], "2026-12-30T12:00:00+05:45")
        self.assertEqual(day2["bySymbol"]["USHEC"]["bonus_pct"], 15.0)

        # Day 2 repeat (100% cache hit): zero GPU model load via _CachedOnlyClient
        self.assertEqual(ef.count_uncached_llm_targets(raw_day2, "fake-sft", day2), (0, 0))
        cached_only = crdi._CachedOnlyClient("fake-sft")
        day2_repeat = ef.extract_all(raw_day2, cached_only, cached_features=day2)
        self.assertEqual(day2_repeat["cache_stats"], {"nrb_reused": True, "announcements_reused": 2, "llm_calls": 0})

        # Invalidation checks: model switch, parser_version mismatch, and title edit
        self.assertEqual(ef.count_uncached_llm_targets(raw_day2, "fake-sft-v2", day2), (1, 2))
        stale_ver = {**day2, "parser_version": ef.PARSER_VERSION - 1}
        self.assertEqual(ef.count_uncached_llm_targets(raw_day2, "fake-sft", stale_ver), (1, 2))
        edited_raw = {
            "nrb_documents": [nrb_doc],
            "announcements": [{**ann_old, "title": "NABIL revises cash dividend to 20%"}],
        }
        self.assertEqual(ef.count_uncached_llm_targets(edited_raw, "fake-sft", day2), (0, 1))

        # A cache is only reused with the exact adapter that produced it
        with tempfile.TemporaryDirectory() as tmp:
            def adapter(name, weights):
                d = os.path.join(tmp, name)
                os.makedirs(d)
                for fname, text in (("adapter_config.json", "{}"), ("adapter_model.safetensors", weights)):
                    with open(os.path.join(d, fname), "w", encoding="utf-8") as f:
                        f.write(text)
                return d

            colab, other_dir = adapter("drive", "weights-1"), adapter("other", "weights-1")
            retrained = adapter("retrained", "weights-2")
            label = crdi.model_label("base", colab)
            self.assertEqual(label, crdi.model_label("base", other_dir), "same adapter, different folder")
            self.assertNotEqual(label, crdi.model_label("base", retrained))
            self.assertEqual(crdi.model_label("base"), "base")

            def cache_file(name, payload):
                path = os.path.join(tmp, name)
                with open(path, "w", encoding="utf-8") as f:
                    f.write(payload if isinstance(payload, str) else json.dumps(payload))
                return path

            c3 = _MockClient(label)
            good = cache_file("good.json", ef.extract_all(raw_day2, c3))
            other = cache_file("other.json", day2)
            broken = cache_file("broken.json", "{")
            # Unusable candidates are skipped instead of ending the search. File times do not
            # matter: a cache fresh out of git clone is always newer than the adapter.
            loaded, src = crdi.load_incremental_cache([broken, other, good], label)
            self.assertIsNotNone(loaded)
            self.assertEqual(src, good)
            retrained_label = crdi.model_label("base", retrained)
            self.assertEqual(crdi.load_incremental_cache([good], retrained_label), (None, None))

    # ── December 2026 audit ────────────────────────────────────────────────
    def test_chart_timestamps_map_to_the_trading_day(self):
        # 1798058700 is the 23 Dec 2026 close, stamped 20:45 UTC by Merolagani
        self.assertEqual([str(d.date()) for d in sn.session_dates([1798058700])], ["2026-12-23"])
        good = pd.bdate_range(end="2026-12-30", periods=60)
        self.assertFalse(sn.has_late_dates(good))
        self.assertTrue(sn.has_late_dates(good + pd.Timedelta(days=1)))

    def test_incomplete_price_scrape_is_refused(self):
        days = pd.bdate_range(end="2026-12-30", periods=60)
        def prices(n):
            return pd.DataFrame(1.0, index=days, columns=[f"T{i}" for i in range(n)])
        index = pd.Series(1.0, index=days)
        prev = [f"T{i}" for i in range(260)]
        self.assertEqual(sn.find_scrape_problems(prices(250), index, prev), [])
        self.assertEqual(sn.find_scrape_problems(prices(250), index, []), [])
        self.assertEqual(len(sn.find_scrape_problems(prices(15), index, prev)), 2)
        self.assertEqual(len(sn.find_scrape_problems(prices(200), index, prev)), 1)
        self.assertEqual(len(sn.find_scrape_problems(prices(250), index[:-1], prev)), 1)
        self.assertEqual(len(sn.find_scrape_problems(prices(250), pd.Series(dtype=float), prev)), 1)

    def _run_price_scraper(self, tmp, n_stocks):
        """Run scrape_nepse.main() in tmp against a fake chart API."""
        days = pd.bdate_range(end=pd.Timestamp.now().normalize(), periods=500)
        def ohlcv(symbol, attempts=2):
            close = pd.Series([100.0 + (i * 7 + len(symbol)) % 13 for i in range(len(days))], index=days, name=symbol)
            return close, close * 1000
        cos = [{"symbol": f"T{i:03d}", "name": f"C{i}", "sector": "Hydropower"} for i in range(n_stocks)]
        cwd = os.getcwd()
        os.chdir(tmp)
        try:
            with mock.patch.multiple(
                sn, fetch_all_tickers=lambda: cos, scrape_ticker_ohlcv=ohlcv, scrape_news=lambda t: [],
                PORTFOLIO_TICKERS=set(),
            ), mock.patch.object(sn.time, "sleep"):
                sn.main()
        finally:
            os.chdir(cwd)

    def test_price_scraper_writes_all_files_or_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            news = os.path.join(tmp, "nepse_news.json")
            with open(news, "w") as f:
                f.write("previous news")
            self._run_price_scraper(tmp, 160)
            names = ["nepse_index.csv", "nepse_prices.csv", "nepse_sectors.csv", "nepse_turnover.csv"]
            self.assertEqual(sorted(f for f in os.listdir(tmp) if f.endswith(".csv")), names)
            with open(news) as f:
                self.assertEqual(f.read(), "previous news", "an empty news scrape keeps the old file")
            def contents():
                return [open(os.path.join(tmp, n)).read() for n in names]
            before = contents()
            with self.assertRaises(SystemExit) as stop:
                self._run_price_scraper(tmp, 100)
            self.assertEqual(stop.exception.code, 1)
            self.assertEqual(contents(), before)
            self.assertEqual([f for f in os.listdir(tmp) if f.endswith(".tmp")], [])

    def test_api_dates_and_recent_years(self):
        self.assertEqual(sf._extract_iso_date("2026-12-30T00:00:00", max_date="2026-12-30"), "2026-12-30")
        self.assertIsNone(sf._extract_iso_date("2026-13-45"))
        self.assertIsNone(sf._extract_iso_date("id 12026-12-301"))
        for day, years in [
            (datetime(2026, 12, 30), ("2026", "2025", "2083", "2082")),
            (datetime(2027, 1, 1), ("2027", "2026", "2083", "2082")),
            (datetime(2027, 4, 14), ("2027", "2026", "2084", "2083")),
        ]:
            self.assertEqual(sf.recent_year_tags(day), years)

    def test_nrb_pdf_cache_keeps_same_named_files_apart(self):
        home = (
            '<a href="https://nrb.test/a/report.pdf">Monetary policy review 2026 A</a>'
            '<a href="https://nrb.test/b/report.pdf">Monetary policy review 2026 B</a>'
            '<a href="https://nrb.test/ofg/macro">Macroeconomic report 2026 English</a>'
        )
        fetched = []
        def get(url, **kwargs):
            fetched.append(url)
            resp = mock.Mock(url=url, text=home if url.endswith("/") else "")
            resp.content = b"%PDF-" + url.encode() + b" " * 1024
            if "/ofg/" in url:
                resp.url = "https://nrb.test/uploads/macro-final.pdf"
            return resp
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(sf, "PDF_CACHE_DIR", os.path.join(tmp, "pdfs")), \
                mock.patch.object(sf.requests, "get", get), \
                mock.patch.object(sf, "_extract_pdf_text", lambda b: (b.decode().strip(), 1)):
            first, ok = sf.scrape_nrb_macro_documents()
            self.assertTrue(ok)
            self.assertEqual(len({d["text"] for d in first}), 3)
            fetched.clear()
            second, _ = sf.scrape_nrb_macro_documents()
            self.assertFalse([u for u in fetched if not u.endswith("/")], "second run downloads no PDF")
            key = lambda docs: [(d["id"], d["url"], d["text"]) for d in docs]
            self.assertEqual(key(second), key(first), "a cached redirect keeps its final address")

    def test_filings_scraper_reports_an_empty_source_as_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            cwd = os.getcwd()
            os.chdir(tmp)
            try:
                with open("nepse_sectors.csv", "w") as f:
                    f.write("symbol,name,sector\nNABIL,Nabil Bank Limited,Commercial Bank\n")
                ann = {"id": "a", "title": "t", "tickers": ["NABIL"], "first_seen_at": "2026-12-30"}
                # The NRB page loads, but no PDF could be downloaded
                with mock.patch.object(sf, "scrape_merolagani_announcements", return_value=([ann], True)), \
                        mock.patch.object(sf, "scrape_nrb_macro_documents", return_value=([], True)), \
                        mock.patch.object(sys, "argv", ["scrape_filings.py"]), \
                        self.assertRaises(SystemExit) as stop:
                    sf.main()
                self.assertEqual(stop.exception.code, 2)
            finally:
                os.chdir(cwd)

    def test_newest_notice_weighs_most_and_expired_warnings_drop_out(self):
        class _Scripted:
            model = "fake"
            def is_configured(self): return True
            def is_reachable(self): return True
            def extract_json(self, system_prompt, user_prompt, max_tokens=600):
                kind = "lockin" if "LOCKIN" in user_prompt else "good" if "GOOD" in user_prompt else "agm"
                return {
                    "catalyst_type": kind, "catalyst_score": {"lockin": -0.8, "good": 0.6, "agm": 0.1}[kind],
                    "lockin_expiry_warning": kind == "lockin", "dilution_pressure": 0.9 if kind == "lockin" else 0.0,
                }
        now = datetime(2026, 12, 30, 16, 0, tzinfo=ef.NPT_TZ)
        def merged(*notices):
            anns = [{"id": t + d, "title": t, "tickers": ["AAA"], "published_at": d} for t, d in notices]
            return ef.extract_all({"announcements": anns}, _Scripted(), now=now)["bySymbol"]["AAA"]

        self.assertEqual(merged(("GOOD", "2026-12-29"), ("LOCKIN", "2026-12-10"))["catalyst_score"], 0.2)
        self.assertEqual(merged(("LOCKIN", "2026-12-29"), ("GOOD", "2026-12-10"))["catalyst_score"], -0.5)
        live = merged(("AGM", "2026-12-29"), ("LOCKIN", "2026-12-10"))
        self.assertTrue(live["lockin_expiry_warning"])
        expired = merged(("AGM", "2026-12-29"), ("LOCKIN", "2026-11-01"))
        self.assertFalse(expired["lockin_expiry_warning"])
        self.assertEqual(expired["dilution_pressure"], 0.0)
        self.assertEqual(expired["catalyst_score"], 0.1)
        self.assertEqual(expired["catalyst_types"], ["agm"])

    def test_cached_nrb_extraction_keeps_its_date(self):
        doc = {"id": "n", "title": "Macro", "url": "https://nrb.test/m.pdf", "pages": 3, "published_at": None, "text": "Interbank rate 2.75 percent"}
        client = mock.Mock(model="fake")
        client.extract_json.return_value = {"stance": "neutral"}
        first = ef.extract_all({"nrb_documents": [{**doc, "published_at": "2026-12-01"}]}, client)
        again = ef.extract_all({"nrb_documents": [doc]}, client, cached_features=first)
        self.assertTrue(again["cache_stats"]["nrb_reused"])
        self.assertEqual(again["nrbMacro"]["published_at"], "2026-12-01")

    def test_long_documents_are_cut_before_the_answer_marker(self):
        import colab_run_daily_inference as crdi

        class _Tok:
            pad_token_id = None
            eos_token_id = [7, 8]
            def __call__(self, text, **kwargs): return {"input_ids": text.split(" ")}
            def decode(self, ids, **kwargs): return " ".join(ids)

        client = crdi.LocalHFInklingClient.__new__(crdi.LocalHFInklingClient)
        client.tokenizer = _Tok()
        client._render = lambda system, user: f"{system} {user} <answer>"
        prompt = client._fit_prompt("rules", " ".join(f"w{i}" for i in range(500)), 100)
        self.assertLessEqual(len(prompt.split(" ")), 100)
        self.assertTrue(prompt.startswith("rules w0 w1"))
        self.assertTrue(prompt.endswith("<answer>"))
        self.assertEqual(client._fit_prompt("rules", "short text", 100), "rules short text <answer>")
        self.assertEqual(client._pad_token_id(), 7)


class TbillRateTests(unittest.TestCase):
    """Rows are copied from the Public Debt Management Office's results PDF."""
    PDF_TEXT = "\n".join([
        "4 NPTB09101786 182 1/22/2083 4/19/2083 NPTB09101780                 -                500.00                 -                   -   ",
        "6 NPTB09101787 91 1/29/2083 4/26/2083 NPTB09101781                 -                500.00                 -                   -   ",
        "32 NPTB18210501 182 8/29/2083 3/1/2084 NPTB18210491       1,133.00       1,133.00 13 36       2,607.85             2.30       1,133.00 0.4799 0.5089 0.5401",
        "33 NPTB09101795 91 9/7/2083 12/9/2083 NPTB09101794       2,553.20       2,553.20 19 28       4,881.35             1.91       2,553.20 0.2774 0.6695 0.7498",
    ])
    NOW = datetime(2027, 1, 4, 17, 0, tzinfo=stb.NPT)

    def row(self, date, rate, **kw):
        return {"date_bs": date, "low": rate, "rate": rate, "high": rate, **kw}

    def test_reads_only_completed_91_day_auctions(self):
        self.assertEqual(stb.parse_auctions(self.PDF_TEXT), [{"date_bs": "2083-09-07", "low": 0.2774, "rate": 0.6695, "high": 0.7498}])

    def test_follows_only_government_pdf_links(self):
        html = """<a href="https://giwmscdnone.gov.np/a%20b.pdf">x</a><a href="https://evil.example/b.pdf">x</a>
                  <a href="http://giwmscdnone.gov.np/c.pdf">x</a><a href="/category/">x</a><a href="/media/d.pdf">x</a>"""
        self.assertEqual(stb.find_pdfs(html), ["https://giwmscdnone.gov.np/a%20b.pdf", "https://pdmo.gov.np/media/d.pdf"])

    def test_adds_new_auctions_and_never_changes_saved_ones(self):
        prev = {"rates": [{"date_bs": "2083-06-06", "rate": 1.0093}]}
        out = stb.merge(prev, [self.row("2083-09-07", 0.6695), self.row("2083-06-06", 9.0)], self.NOW)
        self.assertEqual(out["rates"], prev["rates"] + [{"date_bs": "2083-09-07", "rate": 0.6695}])
        again = stb.merge(out, [self.row("2083-09-07", 0.6695)], self.NOW + timedelta(days=1))
        self.assertEqual(again["rates"], out["rates"])
        self.assertGreater(again["checked_at"], out["checked_at"])

    def test_wrong_looking_results_or_a_dead_site_leave_the_file_alone(self):
        prev = {"checked_at": "x", "rates": [{"date_bs": "2083-09-07", "rate": 0.6695}]}
        bad = [[], [self.row("2083-06-06", 1.0)], [self.row("2083-12-09", 66.95)], [self.row("2083-12-09", 6.695)],
               [self.row("2083-12-09", 1.2, high=0.9)]]
        for auctions in bad:
            with self.assertRaises(ValueError):
                stb.merge(prev, auctions, self.NOW)
        cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as tmp:
            os.chdir(tmp)
            try:
                with open(stb.OUT, "w") as f:
                    json.dump(prev, f)
                for failure in ({"side_effect": OSError("down")}, {"return_value": bad[2]}):
                    with mock.patch.object(stb, "fetch_auctions", **failure):
                        self.assertEqual(stb.main(), 1)
                    with open(stb.OUT) as f:
                        self.assertEqual(json.load(f), prev)
            finally:
                os.chdir(cwd)


class SnapshotPublishTests(unittest.TestCase):
    """Verify publish_snapshot.sh and sync_filing_features.py against a local bare git repo."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = self._tmp.name
        self.remote = os.path.join(self.tmp, "remote.git")
        subprocess.run(["git", "init", "-q", "--bare", self.remote], check=True)
        self.data = os.path.join(self.tmp, "actions")
        os.makedirs(self.data)

    def features(self, folder, mode, age_days):
        at = (datetime.now(timezone.utc) - timedelta(days=age_days)).isoformat()
        with open(os.path.join(folder, "nepse_filing_features.json"), "w") as f:
            json.dump({"extractor_mode": mode, "extracted_at": at, "nrbMacro": {"stance": "neutral"}}, f)
        return at

    def published(self, name):
        return subprocess.run(["git", "--git-dir", self.remote, "show", f"data-snapshot:data/{name}"],
                              check=True, capture_output=True, text=True).stdout

    def publish_actions(self):
        script = os.path.join(ROOT, "..", ".github", "scripts", "publish_snapshot.sh")
        return subprocess.run(["bash", script, self.remote, self.data], capture_output=True, text=True,
                              env={**os.environ, "RETRY_SECONDS": "0", "BRAIN2_FEATURES_URL": ""})

    def push_external_features(self, mode, age_days):
        """Simulate an external Brain 2 (e.g. Colab) push to data-snapshot."""
        work = os.path.join(self.tmp, "external_clone")
        subprocess.run(["git", "clone", "-q", "--depth=1", "--branch", "data-snapshot", self.remote, work], check=True)
        at = self.features(os.path.join(work, "data"), mode, age_days)
        subprocess.run(["git", "-C", work, "config", "user.name", "brain2-test"], check=True)
        subprocess.run(["git", "-C", work, "config", "user.email", "test@example.com"], check=True)
        subprocess.run(["git", "-C", work, "add", "data/nepse_filing_features.json"], check=True)
        subprocess.run(["git", "-C", work, "commit", "-q", "-m", "external brain2"], check=True)
        subprocess.run(["git", "-C", work, "push", "-q", "origin", "data-snapshot"], check=True)
        return at

    def test_actions_keeps_newer_external_features_and_caps_history(self):
        with open(os.path.join(self.data, "nepse_prices.csv"), "w") as f:
            f.write("day 1")
        os.makedirs(os.path.join(self.data, "filings_history"))
        for i in range(130):
            with open(os.path.join(self.data, "filings_history", f"2026-10-01_{i:06d}.json"), "w") as f:
                f.write("{}")
        self.features(self.data, "inkling-2 (x)", 1)
        first = self.publish_actions()
        self.assertEqual(first.returncode, 0, first.stderr)

        # External Brain 2 run pushes today's extraction before the next Actions run
        newest = self.push_external_features("inkling-2 (x)", 0)
        self.assertEqual(self.published("nepse_prices.csv"), "day 1")

        with open(os.path.join(self.data, "nepse_prices.csv"), "w") as f:
            f.write("day 2")
        second = self.publish_actions()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.published("nepse_prices.csv"), "day 2")
        self.assertEqual(json.loads(self.published("nepse_filing_features.json"))["extracted_at"], newest)
        names = subprocess.run(["git", "--git-dir", self.remote, "ls-tree", "--name-only", "data-snapshot:data/filings_history"],
                               check=True, capture_output=True, text=True).stdout.split()
        self.assertEqual((len(names), names[0]), (120, "2026-10-01_000010.json"))

    def load_script(self, name):
        spec = importlib.util.spec_from_file_location(name[:-3], os.path.join(ROOT, "..", ".github", "scripts", name))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_each_weekday_gets_one_run_of_each_kind_however_late_github_starts(self):
        script = self.load_script("run_mode.py")
        def at(text):
            return datetime.fromisoformat(text + "+05:45")
        def mode(when, last_price, *history):
            files = ["data/filings_history/2026-12-24.json", *(f"data/filings_history/{h}.json" for h in history)]
            return script.run_mode("schedule", "", last_price, files, at(when))
        # Before the open. A late after-close run that finished after midnight is not a morning run.
        late_close = "2027-01-05_000951"
        self.assertEqual(mode("2027-01-05T07:10", "2027-01-04", late_close), "before-open")
        self.assertEqual(mode("2027-01-05T08:10", "2027-01-04", late_close, "2027-01-05_071100"), "skip")
        self.assertEqual(mode("2027-01-02T08:10", "2027-01-01"), "skip")  # Saturday
        # While the market is open or the close is not final
        for clock in ("11:00", "13:10", "15:10", "16:04"):
            self.assertEqual(mode(f"2027-01-05T{clock}", "2027-01-04"), "skip", clock)
        # After the close, until that session's price is saved
        self.assertEqual(mode("2027-01-05T16:10", "2027-01-04", "2027-01-05_071100"), "full")
        self.assertEqual(mode("2027-01-05T17:10", "2027-01-05", "2027-01-05_161100"), "skip")
        self.assertEqual(mode("2027-01-06T00:10", "2027-01-04"), "full")  # still Tuesday's session
        self.assertEqual(mode("2027-01-02T00:10", "2026-12-31"), "full")  # Friday's session
        self.assertEqual(mode("2027-01-04T00:10", "2027-01-01"), "skip")  # Sunday has none
        # A failed scrape is retried; a holiday, where no close appears, stops after three
        tries = ["2027-01-05_161100", "2027-01-05_171100", "2027-01-05_181100"]
        self.assertEqual(mode("2027-01-05T18:10", "2027-01-04", *tries[:2]), "full")
        self.assertEqual(mode("2027-01-05T19:10", "2027-01-04", *tries), "skip")
        # Started by hand
        def by_hand(wanted, when):
            return script.run_mode("workflow_dispatch", wanted, "2027-01-04", [], at(when))
        self.assertEqual(by_hand("full", "2027-01-05T13:00"), "skip")
        self.assertEqual(by_hand("before-open", "2027-01-05T13:00"), "before-open")
        self.assertEqual(by_hand("full", "2027-01-05T17:00"), "full")
        self.assertEqual(by_hand("full", "2027-01-02T13:00"), "full")  # Saturday

    def test_before_open_run_skips_everything_that_needs_a_close(self):
        with open(os.path.join(ROOT, "..", ".github", "workflows", "daily-nepse-data.yml"), encoding="utf-8") as f:
            text = f.read()
        steps = re.split(r"\n      - name: ", text)[1:]
        for script in ("scrape_nepse.py", "scrape_fundamentals.py", "update_paper_ledger.js", "send_daily_digest.js"):
            step = next(st for st in steps if script in st)
            self.assertRegex(step, r"\n        if: \$\{\{ env\.RUN_MODE == 'full'", script)
        prices = next(st for st in steps if "scrape_nepse.py" in st)
        self.assertLess(prices.index("--check-prices-final"), prices.index("scrape_nepse.py"))
        heads_up = next(st for st in steps if "send_heads_up.js" in st)
        self.assertIn("if: ${{ env.RUN_MODE == 'before-open' }}", heads_up)
        for script in ("scrape_news.py", "scrape_ipo.py", "scrape_filings.py", "publish_snapshot.sh"):
            step = next(st for st in steps if script in st)
            self.assertNotIn("RUN_MODE", step, script)

    def test_feature_file_choice(self):
        sync = self.load_script("sync_filing_features.py")
        now = datetime(2026, 12, 30, tzinfo=timezone.utc)
        def feat(mode, day):
            return {"extractor_mode": mode, "extracted_at": day, "nrbMacro": {"stance": "neutral"}}
        fresh, older = feat("inkling-2 (x)", "2026-12-28"), feat("inkling-2 (x)", "2026-12-27")
        frozen, rules = feat("inkling-2 (x)", "2026-12-01"), feat("deterministic", "2026-12-29")
        self.assertIs(sync.pick_best([rules, older, fresh], now), fresh)
        self.assertIs(sync.pick_best([frozen, rules], now), rules)
        self.assertIs(sync.pick_best([None, {}, feat("inkling-2 (x)", None), frozen], now), frozen)
        self.assertIsNone(sync.pick_best([None, "junk"], now))
        with open(os.path.join(ROOT, "src", "services", "dataService.js"), encoding="utf-8") as f:
            self.assertIn(f"LLM_FEATURES_MAX_LAG_MS = {sync.LLM_MAX_LAG_DAYS} * 86400_000", f.read())


class NewsSentimentTests(unittest.TestCase):
    def test_headline_verbs_count_in_any_form(self):
        for bad in ("NEPSE nosedives 19.98 points", "NEPSE falls 14.21 points", "Index fell again", "NEPSE sheds another 14 points",
                    "Shares turnover declines 32 percent", "Trading suspended in one stock"):
            self.assertEqual(snews.sentiment_hint(bad), "negative", bad)
        for good in ("NEPSE rises by 7.52 points", "Index climbed", "NEPSE gains 7 points"):
            self.assertEqual(sn.sentiment_hint(good), "positive", good)
        self.assertEqual(snews.sentiment_hint("NEPSE to remain closed for three days"), "neutral")


if __name__ == "__main__":
    unittest.main()
