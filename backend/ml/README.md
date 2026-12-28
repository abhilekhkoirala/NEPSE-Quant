# Inkling-2 Hybrid Intelligence & Colab SFT/GRPO Pipeline

This folder implements **Brain 2 (Unstructured Document & Event Intelligence)** for NEPSE-Quant, ready to run on **Google Colab (`A100` / `H100` / `L4`)**, **Gemini API** (teacher worksheet generation), **local Ollama/LM Studio**, or **offline deterministic mode**.

---

## Files Overview

| File | Purpose | Recommended Hardware |
| :--- | :--- | :--- |
| `../scrapers/scrape_filings.py` | Scrapes official NRB Monetary Policy PDFs & Merolagani announcements + point-in-time archive | Local CPU |
| `inkling_client.py` | OpenAI-compatible client (local Inkling 2 Mini or cloud Inkling 2 Small via NVIDIA NIM / Tinker) | Local / Cloud API |
| `extract_features.py` | Extracts structured `nrbMacro` + `bySymbol` corporate catalysts (falls back to deterministic Nepali/English parser when offline) | Local CPU or API |
| `sft_grpo_pipeline.py` | Builds ChatML SFT JSONL + anonymized verifiable GRPO dilution-math prompts + deterministic reward verifiers | Local CPU |
| `generate_gold_sft.py` | Uses **Gemini (`gemini-helium`)** with native PDF reading + strict JSON schema + citation grounding checks to draft gold SFT worksheets | Local CPU + `GEMINI_API_KEY` |
| `train_sft_colab.py` | 4-bit NF4 QLoRA SFT trainer for `thinkingmachines/Inkling-2-Mini` (`26.4B` MoE) with `--dry-run` & Google Drive checkpointing | Colab `--gpu A100` / `--gpu H100` |
| `train_grpo_colab.py` | Calculator-graded GRPO trainer (`trl.GRPOTrainer`) using exact dilution math, schema & grounding rewards | Colab `--gpu A100` (80 GB) / `--gpu H100` |
| `colab_run_daily_inference.py` | Unattended daily batch Inkling-2-Mini extraction with LoRA adapter + Drive sync (exits cleanly for auto-teardown, `< 1 CU/day`) | Colab `--gpu L4` via `colab run` |

---

## Step-by-Step Colab CLI + Gemini Workflow

### 1. Generate Gold SFT Worksheets Using Gemini API (Local CPU — Pennies)
```bash
pip install -U google-genai pypdf requests beautifulsoup4
export GEMINI_API_KEY="your_gemini_key"

cd backend/data
python3 ../scrapers/scrape_filings.py
python3 ../ml/sft_grpo_pipeline.py --self-test --build-datasets

# Smoke test 1 NRB PDF + 3 notices first (~$0.01):
python3 ../ml/generate_gold_sft.py --dry-run

# Generate full gold SFT set:
python3 ../ml/generate_gold_sft.py --max-notices 200
```

### 2. SFT Fine-Tuning of `Inkling-2-Mini` on Colab (`--gpu A100`)
Install Colab dependencies inside your Colab session (`pip install -q -U unsloth "google-genai>=3.8.0" pypdf requests beautifulsoup4 && pip install -q --no-deps --upgrade "transformers>=5.24.0"`), mount Google Drive (`colab drivemount`), and **always run `--dry-run` first**:
```bash
# 5-example, 1-step dry run (< 0.5 CU) to verify VRAM & Drive checkpointing
colab run --gpu A100 "python3 backend/ml/train_sft_colab.py \
  --dataset backend/data/ml_datasets/nepse_sft_gold.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
  --dry-run"

# Full 3-epoch QLoRA SFT (~5–15 CU)
colab run --gpu A100 "python3 backend/ml/train_sft_colab.py \
  --dataset backend/data/ml_datasets/nepse_sft_gold.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
  --epochs 3"
```

### 3. Calculator-Graded GRPO on Colab (`--gpu A100` 80 GB or `--gpu H100`)
```bash
# 5-prompt, 1-step dry run first
colab run --gpu A100 "python3 backend/ml/train_grpo_colab.py \
  --adapter-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter/final \
  --dataset backend/data/ml_datasets/nepse_grpo_prompts.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter \
  --dry-run"

# Focused 200-step GRPO run (~15–40 CU)
colab run --gpu A100 "python3 backend/ml/train_grpo_colab.py \
  --adapter-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter/final \
  --dataset backend/data/ml_datasets/nepse_grpo_prompts.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter \
  --max-steps 200 --num-generations 4 --max-completion-len 512"
```

### 4. Daily Unattended Inference on Colab (`--gpu L4`, `< 1 CU/day`)
```bash
colab run --gpu L4 "python3 backend/ml/colab_run_daily_inference.py \
  --adapter-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter/final \
  --drive-out /content/drive/MyDrive/nepse-inkling2/latest_filing_features.json"
```
