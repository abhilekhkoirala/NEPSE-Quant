"""
Colab L4 / A100 Daily Unattended Batch Inference for Inkling-2-Mini
===================================================================
Designed for Colab L4 (24 GB VRAM, `< 1 CU/day`):
  1. Scrapes today's live NRB Monetary Policy PDFs & Merolagani announcements
     (via `scrape_filings.py`).
  2. Loads `unsloth/Inkling-2-Mini` (or a trained SFT LoRA adapter dir directly
     via Unsloth `FastModel.from_pretrained`, ~14.5 GiB VRAM on L4 24 GB).
  3. Decodes with `skip_special_tokens=False` so `parse_json_object()` cleanly
     isolates Inkling-2's `<|content_text|>` span after `<|content_thinking|>`
     (M19), and syncs fresh features to Google Drive.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time

# Keep Inkling-2 attention in 16-bit + 4-bit routed MoE experts (matches SFT training, ~46% lower KLD, fits 24 GB L4)
os.environ.setdefault("UNSLOTH_NF4_HYBRID_EXPERTS_ONLY", "1")

try:
    from unsloth import FastModel
    HAS_UNSLOTH = True
except ImportError:
    HAS_UNSLOTH = False

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_features import count_uncached_llm_targets, extract_all
from inkling_client import parse_json_object


class _CachedOnlyClient:
    """Zero-VRAM client used when 100% of scraped filings hit the incremental cache."""

    def __init__(self, model: str):
        self.model = model

    def is_configured(self) -> bool:
        return True

    def is_reachable(self) -> bool:
        return True

    def extract_json(self, system_prompt: str, user_prompt: str, max_tokens: int = 1200, **kwargs):
        raise RuntimeError("Unexpected Inkling-2 inference call during 100% cache-hit run.")


def _validate_adapter_dir(adapter_dir: str) -> None:
    """Verify explicit --adapter-dir contains adapter_config.json (M23)."""
    if adapter_dir:
        cfg_file = os.path.join(adapter_dir, "adapter_config.json")
        if not os.path.exists(cfg_file):
            raise FileNotFoundError(
                f"Explicit --adapter-dir '{adapter_dir}' does not contain adapter_config.json (M23)."
            )


def load_incremental_cache(candidate_paths: list, adapter_dir: str = "") -> "tuple[dict | None, str | None]":
    """Load the newest usable prior feature file for incremental caching.

    Automatically invalidates the cache if trained adapter weights in `adapter_dir`
    were modified *after* the cached feature snapshot (e.g. right after retraining SFT).
    """
    adapter_mtime = None
    if adapter_dir:
        for fname in ("adapter_model.safetensors", "adapter_model.bin", "adapter_config.json"):
            p = os.path.join(adapter_dir, fname)
            if os.path.exists(p):
                adapter_mtime = os.path.getmtime(p)
                break

    for path in candidate_paths:
        if not path or not os.path.exists(path):
            continue
        try:
            cache_mtime = os.path.getmtime(path)
            if adapter_mtime is not None and adapter_mtime > cache_mtime:
                print(
                    f"  [cache] Ignoring {path}: adapter weights in '{adapter_dir}' are newer than cache "
                    "(re-extracting fresh).",
                    flush=True,
                )
                return None, None
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return data, path
        except Exception as exc:
            print(f"  [cache] Warning: could not read cache '{path}': {exc}", flush=True)
    return None, None


class LocalHFInklingClient:
    """Drop-in InklingClient adapter backed by Unsloth FastModel (4-bit on L4/A100)."""

    def __init__(self, model_id: str, adapter_dir: str = "", reasoning_effort: str = "low"):
        import torch

        _validate_adapter_dir(adapter_dir)

        self.model = adapter_dir if adapter_dir else model_id
        self.reasoning_effort = reasoning_effort

        if HAS_UNSLOTH:
            target = adapter_dir if adapter_dir else model_id
            print(f"Loading {target} via Unsloth FastModel (4-bit MoE) on {torch.cuda.get_device_name(0)}...")
            self.hf_model, self.processor = FastModel.from_pretrained(
                model_name=target,
                max_seq_length=4096,
                load_in_4bit=True,
                full_finetuning=False,
            )
            FastModel.for_inference(self.hf_model)
        else:
            from transformers import AutoModelForMultimodalLM, AutoProcessor

            print(f"Unsloth not installed; loading {model_id} via AutoModelForMultimodalLM (BF16, requires >=60GB VRAM)...")
            self.processor = AutoProcessor.from_pretrained(model_id)
            base = AutoModelForMultimodalLM.from_pretrained(
                model_id,
                dtype=torch.bfloat16,
                device_map="auto",
            )
            if adapter_dir:
                from peft import PeftModel
                self.hf_model = PeftModel.from_pretrained(base, adapter_dir)
            else:
                self.hf_model = base
            self.hf_model.eval()

        self.tokenizer = getattr(self.processor, "tokenizer", self.processor)

    def is_configured(self) -> bool:
        return True

    def is_reachable(self) -> bool:
        return True

    def extract_json(self, system_prompt: str, user_prompt: str, max_tokens: int = 1200, **kwargs):
        import torch

        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ]
        try:
            prompt = self.processor.apply_chat_template(
                messages,
                tokenize=False,
                add_generation_prompt=True,
                reasoning_effort=self.reasoning_effort,
            )
        except TypeError:
            prompt = self.processor.apply_chat_template(
                messages,
                tokenize=False,
                add_generation_prompt=True,
            )

        inputs = self.tokenizer(prompt, return_tensors="pt").to(self.hf_model.device)
        with torch.no_grad():
            out_ids = self.hf_model.generate(
                **inputs,
                max_new_tokens=max_tokens,
                do_sample=False,
                pad_token_id=self.tokenizer.eos_token_id,
            )
        gen_ids = out_ids[0][inputs["input_ids"].shape[1] :]
        # Keep special tokens so parse_json_object() cleanly splits on <|content_text|> (M19)
        text = self.tokenizer.decode(gen_ids, skip_special_tokens=False)
        return parse_json_object(text)


def run_filings_scraper(scraper_path: str, data_dir: str) -> int:
    """Run scrape_filings.py and accept exit code 2 (partial outage carry-forward — S3/M11)."""
    res = subprocess.run([sys.executable, scraper_path], cwd=data_dir, check=False)
    if res.returncode == 0:
        return 0
    if res.returncode == 2:
        print(
            "Warning: scrape_filings.py exited with code 2 (partial outage — continuing with carried-forward data)."
        )
        return 2
    raise subprocess.CalledProcessError(res.returncode, res.args)


def main():
    parser = argparse.ArgumentParser(description="Daily Colab L4/A100 batch Inkling-2-Mini extraction")
    parser.add_argument("--data-dir", default="backend/data")
    parser.add_argument("--model", default="unsloth/Inkling-2-Mini")
    parser.add_argument("--adapter-dir", default="", help="Optional Drive path to trained SFT LoRA adapter")
    parser.add_argument("--drive-out", default="/content/drive/MyDrive/nepse-inkling2/latest_filing_features.json")
    parser.add_argument("--reasoning-effort", default="low")
    parser.add_argument("--skip-scrape", action="store_true")
    parser.add_argument(
        "--cache-from",
        default="",
        help="Optional prior features JSON to reuse unchanged NRB/announcement extractions (defaults to --drive-out, then <data-dir>/nepse_filing_features.json)",
    )
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Disable incremental caching and force fresh Inkling-2 extraction on every filing",
    )
    parser.add_argument(
        "--max-announcements",
        type=int,
        default=0,
        help="Optional cap on newest ticker-tagged notices sent to Inkling-2 (0 = all scraped notices)",
    )
    args = parser.parse_args()

    _validate_adapter_dir(args.adapter_dir)

    t_start = time.time()
    os.makedirs(args.data_dir, exist_ok=True)
    if not args.skip_scrape:
        scraper = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "scrapers", "scrape_filings.py"))
        run_filings_scraper(scraper, args.data_dir)

    raw_path = os.path.join(args.data_dir, "nepse_filings_raw.json")
    with open(raw_path, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    expected_model = args.adapter_dir if args.adapter_dir else args.model
    out_path = os.path.join(args.data_dir, "nepse_filing_features.json")

    cached_features = None
    cache_src = None
    if not args.no_cache:
        candidates = [args.cache_from] if args.cache_from else [args.drive_out, out_path]
        cached_features, cache_src = load_incremental_cache(candidates, adapter_dir=args.adapter_dir)

    pending_nrb, pending_anns = count_uncached_llm_targets(
        raw_payload,
        expected_model=expected_model,
        cached_features=cached_features,
        max_llm_announcements=args.max_announcements,
    )
    if cache_src:
        print(
            f"  [cache] Loaded prior features from {cache_src} "
            f"(pending fresh Inkling-2 calls: nrb={pending_nrb}, announcements={pending_anns})",
            flush=True,
        )

    if pending_nrb == 0 and pending_anns == 0:
        print("  [cache] 100% cache hit — skipping Inkling-2-Mini GPU model load!", flush=True)
        client = _CachedOnlyClient(expected_model)
    else:
        client = LocalHFInklingClient(
            args.model,
            adapter_dir=args.adapter_dir,
            reasoning_effort=args.reasoning_effort,
        )

    features = extract_all(
        raw_payload,
        client,
        max_llm_announcements=args.max_announcements,
        cached_features=cached_features,
    )

    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    from datetime import datetime, timezone, timedelta

    hist_dir = os.path.join(args.data_dir, "filing_features_history")
    os.makedirs(hist_dir, exist_ok=True)
    ts_tag = datetime.now(timezone(timedelta(hours=5, minutes=45))).strftime("%Y-%m-%d_%H%M%S")
    hist_path = os.path.join(hist_dir, f"{ts_tag}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    if args.drive_out and os.path.exists("/content/drive/MyDrive"):
        os.makedirs(os.path.dirname(args.drive_out), exist_ok=True)
        shutil.copy2(out_path, args.drive_out)
        print(f"Synced daily features to Google Drive -> {args.drive_out}")

    elapsed = time.time() - t_start
    vram_msg = ""
    try:
        import torch
        if torch.cuda.is_available():
            peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
            total_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
            vram_msg = f" | Peak VRAM: {peak_gb:.2f}/{total_gb:.1f} GB"
    except Exception:
        pass

    print(
        f"Daily Inkling-2-Mini extraction complete in {elapsed:.1f}s{vram_msg} "
        f"({features['ticker_count']} tickers; counts={features.get('extractor_counts')}; "
        f"cache={features.get('cache_stats')}). Exiting cleanly."
    )


if __name__ == "__main__":
    main()
