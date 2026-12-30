# Inkling-2-Mini Hybrid Intelligence & Colab SFT Workflow

This folder implements **Brain 2 (Unstructured Document & Event Intelligence)** for NEPSE-Quant — built around **Unsloth QLoRA (`unsloth/Inkling-2-Mini`, `26.4B` MoE)** on **Google Colab (`A100` / `H100` / `L4`)**, optional **Gemini API** teacher worksheet generation, and an offline deterministic Nepali/English parser (`PARSER_VERSION = 5`).

> **Quickest way to run**: Open [`NEPSE_Inkling2_Mini_SFT_GRPO.ipynb`](NEPSE_Inkling2_Mini_SFT_GRPO.ipynb) in Google Colab on an **A100** runtime.

---

## Files Overview

| File | Purpose | Recommended Hardware |
| :--- | :--- | :--- |
| `NEPSE_Inkling2_Mini_SFT_GRPO.ipynb` | End-to-end Google Colab notebook (Drive sync, dataset build, dry-run smoke test, SFT training, daily L4 inference) | Colab `A100` (train) / `L4` (inference) |
| `../scrapers/scrape_filings.py` | Scrapes official NRB Monetary Policy PDFs & paginated Merolagani JSON API announcements (`--backfill` for 12×50 notices + 10 NRB PDFs) with `%PDF-` validation, partial-outage carry-forward (exit code `2`), and `first_seen_at` preservation | Local CPU or Colab |
| `inkling_client.py` | OpenAI-compatible client (local Inkling-2-Mini or hosted Inkling-2-Small via NVIDIA NIM / Tinker) with `<|content_text|>` reply extraction | Local / Cloud API |
| `extract_features.py` | Structured `nrbMacro` (newest-first NRB selection, legacy Preeti-font skip) + per-announcement `announcementsExtracted` + merged `bySymbol` corporate catalysts (`PARSER_VERSION = 5`, version/model-keyed incremental cache reuse, live progress logging, offline deterministic fallback) | Local CPU or API |
| `sft_grpo_pipeline.py` | Builds per-announcement ChatML SFT JSONL + verifiable dilution-math GRPO prompts + typed reward verifiers (auto-ignores cached features older than `PARSER_VERSION` and skips Preeti PDFs) | Local CPU |
| `generate_gold_sft.py` | Optional Gemini (`gemini-helium`) teacher with native PDF reading, 100% excerpt grounding checks, isolated `--dry-run` (`.dry_run.jsonl`), and `.bak` backup guard | Local CPU + `GEMINI_API_KEY` |
| `train_sft_colab.py` | Unsloth `FastModel` 4-bit NF4 QLoRA SFT trainer (`UNSLOTH_NF4_HYBRID_EXPERTS_ONLY=1`, reply-header unmasking, full-dataset mask verification, `--resume-from-checkpoint`, isolated `-dry-run/` output, peak VRAM 90% guard, live JSON generation check) | Colab `--gpu A100` / `--gpu H100` |
| `train_grpo_colab.py` | Experimental calculator-graded GRPO trainer (`trl.GRPOTrainer`) with isolated `-dry-run/` output (off by default; only run if SFT beats deterministic parsing on held-out filings) | Colab `--gpu A100` (80 GB) / `--gpu H100` |
| `colab_run_daily_inference.py` | Incremental daily Inkling-2-Mini extraction using `sft-adapter/final` (`UNSLOTH_NF4_HYBRID_EXPERTS_ONLY=1`, auto-caches unchanged filings from `--drive-out`, keyed by a hash of the adapter so retrained weights are never served old extractions, skips GPU model load on 100% cache hit, optional `--max-announcements` / `--no-cache`) + Drive sync | Colab `--gpu L4` (`~17.6 GB` VRAM; ~2–3 min incremental) |

---

## Recommended Workflow (SFT-First)

### 1. Build Datasets & Hand-Check NRB Labels (CPU)
```bash
cd backend/data
# Daily scrape (100 recent notices + up to 4 NRB PDFs) or --backfill (600 notices + 10 NRB PDFs -> ~280 clean SFT rows):
python3 ../scrapers/scrape_filings.py --backfill
python3 ../ml/sft_grpo_pipeline.py --self-test --build-datasets
```
Before spending paid GPU compute, **hand-check every NRB row** in `backend/data/ml_datasets/nepse_sft.jsonl` against its source excerpt (complex parenthetical or uncommon Nepali phrasings can still produce wrong/missing rates; legacy non-Unicode Preeti PDFs are automatically skipped).

*(Optional)* Draft Gemini teacher worksheets (add `GEMINI_API_KEY` in environment or Colab Secrets):
```bash
# Isolated dry run -> writes ONLY nepse_sft_gold.dry_run.jsonl
python3 ../ml/generate_gold_sft.py --dry-run

# Full run -> requires >=10 grounded rows and creates .bak before overwriting
python3 ../ml/generate_gold_sft.py --max-notices 200 --min-rows 10
```

### 2. Install Colab Dependencies (`A100` / `L4`)
```bash
pip install -q -U "unsloth>=2026.12.16" "google-genai>=3.8.0" "trl>=0.15.0" "peft>=0.15.0" pypdf requests beautifulsoup4
pip install -q --no-deps --upgrade "transformers>=5.24.0,<6.0.0"
pip install -q --upgrade "huggingface-hub<3.0,>=2.4.0" "kernels<0.20,>=0.19.1"
```

### 3. Run 1-Step Full-Settings Dry Run FIRST (`--dry-run`)
Always verify reply-header masking (`<|message_model|><|content_text|>`), zero overlong truncation, peak training+eval VRAM (`< 90%`), and live valid-JSON generation before full training. `--dry-run` writes safely to `<output-dir>-dry-run/` so real adapters are never overwritten:
```bash
python3 backend/ml/train_sft_colab.py \
  --dataset backend/data/ml_datasets/nepse_sft.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
  --dry-run
```

### 4. Full 3-Epoch SFT Training (`A100`)
Once the NRB hand-check and 1-step dry run both pass (verified on Colab A100-40GB over 279 rows: **22 min**, peak VRAM **35.4 / 39.5 GB**, held-out `eval_loss` **0.0131**):
```bash
python3 backend/ml/train_sft_colab.py \
  --dataset backend/data/ml_datasets/nepse_sft.jsonl \
  --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
  --epochs 3
```
Use `--resume-from-checkpoint latest` if a Colab session disconnects mid-run.

### 5. Daily Incremental Inference (`L4` 24 GB — requires >= 18 GB VRAM; T4 15 GB will OOM)
Uses the SFT adapter by default (`sft-adapter/final`; verified cold run on Colab L4 at **17.56 / 22.0 GB** peak VRAM with 100% valid JSON on 40/40 filings). Subsequent runs automatically reuse unchanged NRB PDFs and announcements from `--drive-out` (skipping GPU weight loading entirely on 100% cache hits, and re-extracting whenever the contents of `sft-adapter/final` change, wherever the folder lives):
```bash
python3 backend/ml/colab_run_daily_inference.py \
  --data-dir backend/data \
  --adapter-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter/final \
  --drive-out /content/drive/MyDrive/nepse-inkling2/latest_filing_features.json
```
Pass `--no-cache` to force a full re-extraction or `--max-announcements N` to cap the newest N ticker-tagged notices sent to Inkling-2.

### 6. Hands-Free Automated Daily Brain 2 (Modal Serverless L4 — Option B)
To run your exact trained `sft-adapter/final` automatically every **Mon–Fri at 3:50 PM NPT** (20 minutes before the GitHub Actions price & paper-ledger workflow) and push `nepse_filing_features.json` straight to `origin/data-snapshot` (~2–3 min/day with incremental caching ≈ **\$0.90/month** out of Modal's \$30/month free credits):
```bash
pip install modal && modal setup
modal secret create nepse-quant-github GITHUB_TOKEN=<your_fine_grained_repo_token>
modal volume put nepse-inkling2-vol /path/to/sft-adapter/final /sft-adapter/final
modal deploy backend/ml/modal_daily_brain2.py
```
Run `modal run backend/ml/modal_daily_brain2.py` anytime to trigger an immediate extraction on demand.

> **Note on GRPO (`train_grpo_colab.py`)**: Experimental and disabled by default in the notebook. Skip GRPO until SFT extraction is verified on held-out NEPSE filings, since deterministic Python already computes exact bonus/right-share math.
