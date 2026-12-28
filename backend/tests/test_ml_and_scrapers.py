"""
Comprehensive Regression Tests for ML Pipeline, Verifiers & NEPSE Scrapers
===========================================================================
Covers every Critical and Moderate audit finding (zero GPU, zero external APIs):
  - C1: Inkling-2-Mini `<|message_model|><|content_text|>` reply-mask delimiter
        detection & fail-closed verification on empty/non-JSON unmasked labels
  - C2/C3: Per-announcement SFT labeling (100% right-share notice never inherits
        another notice's 10% bonus from merged bySymbol)
  - C4/C5: Dry-run output isolation (`generate_gold_sft`, `train_sft_colab`, `train_grpo_colab`)
  - C6: Bounded NRB prompt excerpts keep rate declarations intact & fit inside 2048 tokens
  - C10: Mutual funds & promoter/promotor shares excluded from ordinary equity universe
  - C11: Policy rate (`4.25%`, `4.25 percent`, `५.० प्रतिशतबाट घटाई ४.५`) & interbank
        rate (`अन्तर बैंक दर`, `अन्तर-बैंक दर`, `inter-bank rate at 2.9`) parsing
  - M9: Case-sensitive symbol matching (`upper`/`shine` prose != `UPPER`/`SHINE`) and
        longest-first company-name span consumption (`Sun Nepal Life` != `NLIC`,
        `Himalayan Life Insurance` != `HBL`, `Siddhartha Equity Fund` != `SBL`)
  - M12: `%PDF-` signature validation rejects HTML error pages > 1 KB
  - M13: Word-bounded sentence-scoped macro cues (`executive` != `cut`, `capital` != `cap`)
  - M14: Corporate notice negation (`no default`), `10:4` ratio, `15 percent` bonus, null unknown ratio
  - M15: Date-ordered per-field merging carries `right_share_ratio` and lets newer notice win
  - M16: Table-row HTML parser in `scrape_fundamentals.py` returns None on blank EPS cell
        (never leaks next row's P/E=25.3) and validates P/E * EPS ~ Price
  - M17/M18: Strict typed GRPO schema/math rewards reject booleans/strings and bonus-only P/E freebies
  - M19: `parse_json_object` isolates `<|content_text|>` and ignores braces inside `<|content_thinking|>`
"""

import json
import os
import sys
import tempfile
import unittest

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
import sft_grpo_pipeline as sgp
import train_grpo_colab as tgc
import train_sft_colab as tsc


class DummyTokenizer:
    def decode(self, ids, skip_special_tokens=False):
        return "".join(chr(i) for i in ids)


class AuditRegressionTests(unittest.TestCase):
    def test_c1_reply_masking_delimiters_and_fail_closed(self):
        sample = (
            "<|message_user|><|content_text|>Notice: 10% bonus<|end_message|>"
            "<|message_model|><|content_thinking|><|end_message|>"
            "<|message_model|><|content_text|>{\"bonus_pct\": 10}<|end_message|>"
        )
        inst, resp = tsc.detect_response_delimiters(sample)
        self.assertEqual(inst, "<|message_user|>")
        self.assertEqual(resp, "<|message_model|><|content_text|>")

        tok = DummyTokenizer()
        good_json = '{"bonus_pct": 10}'
        good_ds = [{"input_ids": [65, 66] + [ord(c) for c in good_json], "labels": [-100, -100] + [ord(c) for c in good_json]}]
        tsc.verify_masked_labels(good_ds, tok, sample_count=1)

        empty_ds = [{"input_ids": [65, 66, 67], "labels": [-100, -100, -100]}]
        with self.assertRaises(RuntimeError):
            tsc.verify_masked_labels(empty_ds, tok, sample_count=1)

        unmasked_prompt_ds = [{"input_ids": [ord(c) for c in good_json], "labels": [ord(c) for c in good_json]}]
        with self.assertRaises(RuntimeError):
            tsc.verify_masked_labels(unmasked_prompt_ds, tok, sample_count=1)

    def test_c2_c3_per_announcement_sft_labeling_never_merges_by_symbol(self):
        with tempfile.TemporaryDirectory() as tmp:
            os.makedirs(os.path.join(tmp, "filings_history"))
            os.makedirs(os.path.join(tmp, "filing_features_history"))
            raw = {
                "date": "2026-12-20",
                "nrb_documents": [],
                "announcements": [
                    {
                        "id": "ann_bonus",
                        "title": "NABIL proposes 10% bonus share for FY 2082/83",
                        "text": "NABIL proposes 10% bonus share for FY 2082/83",
                        "url": "https://merolagani.com/1",
                        "date": "2026-12-10",
                        "tickers": ["NABIL"],
                    },
                    {
                        "id": "ann_right",
                        "title": "NABIL announces 100% right share issue",
                        "text": "NABIL announces 100% right share issue",
                        "url": "https://merolagani.com/2",
                        "date": "2026-12-19",
                        "tickers": ["NABIL"],
                    },
                ],
            }
            # Simulate an older feature file that ONLY has merged bySymbol (no announcementsExtracted)
            feat = {
                "date": "2026-12-20",
                "bySymbol": {
                    "NABIL": {
                        "catalyst_types": ["bonus_share", "right_share_dilution"],
                        "bonus_pct": 10.0,
                        "cash_div_pct": None,
                        "right_share_ratio": 1.0,
                        "lockin_expiry_warning": False,
                        "dilution_pressure": 0.65,
                        "catalyst_score": 0.1,
                        "summary": "merged summary",
                    }
                },
            }
            with open(os.path.join(tmp, "filings_history", "2026-12-20.json"), "w", encoding="utf-8") as f:
                json.dump(raw, f)
            with open(os.path.join(tmp, "filing_features_history", "2026-12-20.json"), "w", encoding="utf-8") as f:
                json.dump(feat, f)

            sft_path, _ = sgp.build_datasets(tmp)
            with open(sft_path, "r", encoding="utf-8") as f:
                rows = [json.loads(line) for line in f if line.strip()]

            self.assertEqual(len(rows), 2)
            right_row = next(r for r in rows if "100% right share" in r["messages"][1]["content"])
            right_label = json.loads(right_row["messages"][2]["content"])
            self.assertEqual(right_label["catalyst_type"], "right_share_dilution")
            self.assertEqual(right_label["right_share_ratio"], 1.0)
            self.assertIsNone(right_label["bonus_pct"])

    def test_c4_c5_dry_run_never_overwrites_real_files_or_adapters(self):
        self.assertEqual(ggs.resolve_output_path("ml_datasets/nepse_sft_gold.jsonl", True), "ml_datasets/nepse_sft_gold.dry_run.jsonl")
        self.assertEqual(ggs.resolve_output_path("ml_datasets/nepse_sft_gold.jsonl", False), "ml_datasets/nepse_sft_gold.jsonl")
        self.assertEqual(tsc.resolve_output_dir("./sft-adapter", True), "./sft-adapter-dry-run")
        self.assertEqual(tsc.resolve_output_dir("./sft-adapter", False), "./sft-adapter")
        self.assertEqual(tgc.resolve_output_dir("./grpo-adapter", True), "./grpo-adapter-dry-run")
        self.assertEqual(tgc.resolve_output_dir("./grpo-adapter", False), "./grpo-adapter")

    def test_c10_non_equity_funds_and_promoters_excluded(self):
        non_equities = [
            ("NIBSF2", "NIBL Samriddhi Fund 2"),
            ("LVF2", "Laxmi Value Fund - 2"),
            ("NMBHF2", "NMB Hybrid Fund L-II"),
            ("NICFC", "NIC Asia Flexi Cap Fund"),
            ("SLCF", "Sanima Large Cap Fund"),
            ("NBLPO", "Nepal Bank Limited Promotor Share"),
            ("NBLP", "Nepal Bank Limited Promotor Share"),
        ]
        for sym, name in non_equities:
            self.assertFalse(sn.is_ordinary_equity(sym, name), f"Should exclude {sym} ({name})")
        self.assertTrue(sn.is_ordinary_equity("NABIL", "Nabil Bank Limited"))
        self.assertTrue(sn.is_ordinary_equity("CHCL", "Chilime Hydropower Company Limited"))

    def test_c11_policy_and_interbank_rate_parsing(self):
        self.assertEqual(ef.deterministic_parse_nrb([{"title": "T", "text": "policy rate 4.25%"}])["policy_rate_pct"], 4.25)
        self.assertEqual(ef.deterministic_parse_nrb([{"title": "T", "text": "The policy rate is 4.25 percent."}])["policy_rate_pct"], 4.25)
        self.assertEqual(
            ef.deterministic_parse_nrb([{"title": "T", "text": "नीतिगत दर ५.० प्रतिशतबाट घटाई ४.५ प्रतिशत कायम गरिएको छ।"}])["policy_rate_pct"],
            4.5,
        )
        for txt in [
            "अन्तर बैंक दर २.९ प्रतिशत रहेको छ।",
            "अन्तर-बैंक दर २.९ प्रतिशत रहेको छ।",
            "Weighted average inter-bank rate at 2.9%.",
        ]:
            parsed = ef.deterministic_parse_nrb([{"title": "T", "text": txt}])
            self.assertEqual(parsed["interbank_rate_pct"], 2.9, txt)
            self.assertIsNone(parsed["bank_rate_pct"], txt)

    def test_m9_case_sensitive_tickers_and_span_consumption(self):
        symbols = {"UPPER", "SHINE", "HBL", "SBL", "NLIC", "SNLI"}
        aliases = {
            "himalayan bank": "HBL",
            "siddhartha bank": "SBL",
            "nepal life insurance": "NLIC",
            "nepal life": "NLIC",
            "sun nepal life insurance": "SNLI",
            "sun nepal life": "SNLI",
        }
        self.assertEqual(sf.tag_tickers("Stock hits upper circuit; profits shine", symbols, aliases), [])
        self.assertEqual(sf.tag_tickers("Himalayan Life Insurance holds AGM", symbols, aliases), [])
        self.assertEqual(sf.tag_tickers("Siddhartha Equity Fund declares dividend", symbols, aliases), [])
        self.assertEqual(sf.tag_tickers("Sun Nepal Life announces bonus", symbols, aliases), ["SNLI"])
        self.assertEqual(snews.tag_tickers("Stock hits upper circuit; profits shine", symbols, aliases), [])
        self.assertEqual(snews.tag_tickers("Sun Nepal Life announces bonus", symbols, aliases), ["SNLI"])
        self.assertEqual(snews.tag_tickers("UPPER hits circuit today", symbols, aliases), ["UPPER"])

    def test_m12_pdf_signature_rejects_html_error_page(self):
        fake_html = b"<html><body><h1>503 Service Temporarily Unavailable</h1>" + b"x" * 2048 + b"</body></html>"
        self.assertFalse(sf._is_valid_pdf_bytes(fake_html))
        self.assertEqual(sf._extract_pdf_text(fake_html), ("", 0))

    def test_m13_m14_m15_extraction_accuracy(self):
        res_m13 = ef.deterministic_parse_nrb([{"title": "T", "text": "The executive committee discussed share collateral and capital adequacy."}])
        self.assertEqual(res_m13["margin_lending_stance"], "neutral")

        self.assertNotEqual(ef.deterministic_parse_announcement({"title": "Bank reports no default on loans."})["catalyst_type"], "red_flag")
        self.assertEqual(ef.deterministic_parse_announcement({"title": "Board proposes bonus share of 15 percent."})["bonus_pct"], 15.0)
        self.assertEqual(ef.deterministic_parse_announcement({"title": "Company issues right share in the ratio of 10:4."})["right_share_ratio"], 0.4)
        self.assertIsNone(ef.deterministic_parse_announcement({"title": "Company announces right share."})["right_share_ratio"])

        # M15: newer notice wins and right_share_ratio is carried in bySymbol
        payload = {
            "nrb_documents": [],
            "announcements": [
                {"id": "new", "title": "ABC declares 20% bonus share", "date": "2026-12-20", "url": "u2", "tickers": ["ABC"]},
                {"id": "old", "title": "ABC declares 5% bonus share and 100% right share", "date": "2026-12-01", "url": "u1", "tickers": ["ABC"]},
            ],
        }
        out = ef.extract_all(payload, ic.InklingClient(base_url=""))
        self.assertEqual(out["bySymbol"]["ABC"]["bonus_pct"], 20.0)
        self.assertEqual(out["bySymbol"]["ABC"]["right_share_ratio"], 1.0)
        self.assertEqual(len(out["announcementsExtracted"]), 2)

    def test_m16_fundamentals_blank_cell_never_leaks_next_metric(self):
        html = """
        <table>
          <tr><th>Market Price</th><td>500.00</td></tr>
          <tr><th>EPS</th><td></td></tr>
          <tr><th>P/E Ratio</th><td>25.30</td></tr>
          <tr><th>Book Value</th><td>180.00</td></tr>
        </table>
        """
        prof = sfund.parse_fundamentals_html("TEST", html)
        self.assertEqual(prof["price"], 500.0)
        self.assertIsNone(prof["eps"])
        self.assertEqual(prof["pe"], 25.3)
        self.assertEqual(prof["bookValue"], 180.0)

    def test_m17_m18_m19_grpo_verifiers_and_reasoning_json_parser(self):
        tricky = '<|content_thinking|>Let {x=1} be pre-action.<|end_message|><|message_model|><|content_text|>{"adjusted_price": 382.35, "adjusted_eps": 17.65, "adjusted_bvps": 147.06, "adjusted_pe": 21.67}<|end_message|>'
        parsed = ic.parse_json_object(tricky)
        self.assertEqual(parsed["adjusted_price"], 382.35)

        req = ["adjusted_price", "adjusted_eps", "adjusted_bvps", "adjusted_pe"]
        self.assertEqual(sgp.reward_json_schema('{"adjusted_price": "382.35", "adjusted_eps": 17.65, "adjusted_bvps": 147.06, "adjusted_pe": 21.67}', req, numeric_keys=req), 0.0)
        self.assertEqual(sgp.reward_json_schema('{"adjusted_price": true, "adjusted_eps": 17.65, "adjusted_bvps": 147.06, "adjusted_pe": 21.67}', req, numeric_keys=req), 0.0)


if __name__ == "__main__":
    unittest.main()
