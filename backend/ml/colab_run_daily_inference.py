"""
Colab L4 Daily Unattended Batch Inference for Inkling-2-Mini
============================================================
Designed for `colab run --gpu L4` (automatic VM teardown on exit -> < 1 CU/day):
  1. Scrapes today's live NRB Monetary Policy PDFs & Merolagani announcements
     (via `scrape_filings.py`).
  2. Loads `thinkingmachines/Inkling-2-Mini` in 4-bit NF4 (+ optional LoRA
     adapter saved on Google Drive from SFT/GRPO).
  3. Runs local in-process extraction producing `nepse_filing_features.json`
     and copies the fresh JSON + dated snapshot to Google Drive so your
     local NEPSEQuant dashboard can sync it immediately.

Colab CLI Usage:
    colab run --gpu L4 "python3 backend/ml/colab_run_daily_inference.py \
      --adapter-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter/final \
      --drive-out /content/drive/MyDrive/nepse-inkling2/latest_filing_features.json"
"""

import argparse
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from extract_features import extract_all
from inkling_client import parse_json_object


class LocalHFInklingClient:
    """Drop-in InklingClient adapter backed by a local 4-bit Transformers model on Colab L4/A100."""

    def __init__(self, model_id: str, adapter_dir: str = ""):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig

        self.model = model_id
        bnb = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
        )
        print(f"Loading {model_id} in 4-bit on {torch.cuda.get_device_name(0)}...")
        self.tokenizer = AutoTokenizer.from_pretrained(model_id, trust_remote_code=True)
        base = AutoModelForCausalLM.from_pretrained(
            model_id,
            quantization_config=bnb,
            device_map="auto",
            torch_dtype=torch.bfloat16,
            trust_remote_code=True,
        )
        if adapter_dir and os.path.exists(adapter_dir):
            from peft import PeftModel
            print(f"Attaching trained LoRA adapter from {adapter_dir}...")
            self.hf_model = PeftModel.from_pretrained(base, adapter_dir)
        else:
            self.hf_model = base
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
        prompt = self.tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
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
    parser = argparse.ArgumentParser(description="Daily Colab L4 batch Inkling-2-Mini extraction (auto-teardown)")
    parser.add_argument("--data-dir", default="backend/data")
    parser.add_argument("--model", default="thinkingmachines/Inkling-2-Mini")
    parser.add_argument("--adapter-dir", default="", help="Optional Drive path to trained SFT/GRPO LoRA adapter")
    parser.add_argument("--drive-out", default="/content/drive/MyDrive/nepse-inkling2/latest_filing_features.json")
    parser.add_argument("--skip-scrape", action="store_true")
    args = parser.parse_args()

    os.makedirs(args.data_dir, exist_ok=True)
    if not args.skip_scrape:
        scraper = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "scrapers", "scrape_filings.py"))
        subprocess.run([sys.executable, scraper], cwd=args.data_dir, check=True)

    raw_path = os.path.join(args.data_dir, "nepse_filings_raw.json")
    with open(raw_path, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    client = LocalHFInklingClient(args.model, adapter_dir=args.adapter_dir)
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

    print(f"Daily Inkling-2-Mini extraction complete ({features['ticker_count']} tickers). Exiting cleanly for VM teardown.")


if __name__ == "__main__":
    main()
