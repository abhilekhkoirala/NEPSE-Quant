"""
Colab L4 / A100 Daily Unattended Batch Inference for Inkling-2-Mini
===================================================================
Designed for Colab L4 (24 GB VRAM, `< 1 CU/day`):
  1. Scrapes today's live NRB Monetary Policy PDFs & Merolagani announcements
     (via `scrape_filings.py`).
  2. Loads `unsloth/Inkling-2-Mini` via Unsloth `FastModel` in 4-bit (~14.5 GiB
     VRAM, fitting comfortably on an L4 24 GB!) + optional SFT/GRPO LoRA adapter
     saved on Google Drive.
  3. Runs local in-process extraction producing `nepse_filing_features.json`
     and copies the fresh JSON + dated snapshot to Google Drive so your
     local NEPSEQuant dashboard can sync it immediately.

Colab Usage:
    python3 backend/ml/colab_run_daily_inference.py \
      --adapter-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter/final \
      --drive-out /content/drive/MyDrive/nepse-inkling2/latest_filing_features.json
"""

import argparse
import json
import os
import shutil
import subprocess
import sys

# Import Unsloth BEFORE transformers/peft when available so 4-bit MoE inference fits on L4 24GB.
try:
    from unsloth import FastModel
    HAS_UNSLOTH = True
except ImportError:
    HAS_UNSLOTH = False

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_features import extract_all
from inkling_client import parse_json_object


class LocalHFInklingClient:
    """Drop-in InklingClient adapter backed by Unsloth FastModel (4-bit on L4/A100) or AutoModelForMultimodalLM."""

    def __init__(self, model_id: str, adapter_dir: str = "", reasoning_effort: str = "low"):
        import torch

        self.model = model_id
        self.reasoning_effort = reasoning_effort

        if HAS_UNSLOTH:
            print(f"Loading {model_id} via Unsloth FastModel (4-bit MoE) on {torch.cuda.get_device_name(0)}...")
            base, self.processor = FastModel.from_pretrained(
                model_name=model_id,
                max_seq_length=4096,
                load_in_4bit=True,
                full_finetuning=False,
            )
        else:
            from transformers import AutoModelForMultimodalLM, AutoProcessor

            print(f"Unsloth not installed; loading {model_id} via AutoModelForMultimodalLM (BF16, requires >=60GB VRAM)...")
            self.processor = AutoProcessor.from_pretrained(model_id)
            base = AutoModelForMultimodalLM.from_pretrained(
                model_id,
                dtype=torch.bfloat16,
                device_map="auto",
            )

        self.tokenizer = getattr(self.processor, "tokenizer", self.processor)

        if adapter_dir and os.path.exists(adapter_dir):
            from peft import PeftModel
            print(f"Attaching trained LoRA adapter from {adapter_dir}...")
            self.hf_model = PeftModel.from_pretrained(base, adapter_dir)
        else:
            self.hf_model = base

        if HAS_UNSLOTH:
            FastModel.for_inference(self.hf_model)
        else:
            self.hf_model.eval()

    def is_configured(self) -> bool:
        return True

    def is_reachable(self) -> bool:
        return True

    def extract_json(self, system_prompt: str, user_prompt: str, max_tokens: int = 800, **kwargs):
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
        text = self.tokenizer.decode(gen_ids, skip_special_tokens=True)
        return parse_json_object(text)


def main():
    parser = argparse.ArgumentParser(description="Daily Colab L4/A100 batch Inkling-2-Mini extraction")
    parser.add_argument("--data-dir", default="backend/data")
    parser.add_argument("--model", default="unsloth/Inkling-2-Mini")
    parser.add_argument("--adapter-dir", default="", help="Optional Drive path to trained SFT/GRPO LoRA adapter")
    parser.add_argument("--drive-out", default="/content/drive/MyDrive/nepse-inkling2/latest_filing_features.json")
    parser.add_argument("--reasoning-effort", default="low")
    parser.add_argument("--skip-scrape", action="store_true")
    args = parser.parse_args()

    os.makedirs(args.data_dir, exist_ok=True)
    if not args.skip_scrape:
        scraper = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "scrapers", "scrape_filings.py"))
        subprocess.run([sys.executable, scraper], cwd=args.data_dir, check=True)

    raw_path = os.path.join(args.data_dir, "nepse_filings_raw.json")
    with open(raw_path, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    client = LocalHFInklingClient(
        args.model,
        adapter_dir=args.adapter_dir,
        reasoning_effort=args.reasoning_effort,
    )
    features = extract_all(raw_payload, client)

    out_path = os.path.join(args.data_dir, "nepse_filing_features.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    hist_dir = os.path.join(args.data_dir, "filing_features_history")
    os.makedirs(hist_dir, exist_ok=True)
    hist_path = os.path.join(hist_dir, f"{features['date']}.json")
    with open(hist_path, "w", encoding="utf-8") as f:
        json.dump(features, f, ensure_ascii=False, indent=2)

    if args.drive_out and os.path.exists("/content/drive/MyDrive"):
        os.makedirs(os.path.dirname(args.drive_out), exist_ok=True)
        shutil.copy2(out_path, args.drive_out)
        print(f"Synced daily features to Google Drive -> {args.drive_out}")

    print(f"Daily Inkling-2-Mini extraction complete ({features['ticker_count']} tickers). Exiting cleanly.")


if __name__ == "__main__":
    main()
