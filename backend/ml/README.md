# Inkling-2 Hybrid Intelligence & SFT/GRPO Training Pipeline

This folder implements the **Stage 1 (Unstructured Document & Event Intelligence)** layer of NEPSE-Quant's two-stage hybrid architecture:

1. **Scrape & archive** raw point-in-time NEPSE corporate notices & official NRB Monetary Policy PDFs (`../scrapers/scrape_filings.py`).
2. **Extract structured point-in-time features** (`extract_features.py`) using **Inkling 2** via an OpenAI-compatible client (`inkling_client.py`) — falling back cleanly to a deterministic Nepali/English parser when no LLM endpoint is configured.
3. **Feed live-only features** into the disciplined quant engine (`../src/quant/filingsOverlay.js`) — **strictly isolated from historical `walkForward()` to guarantee zero lookahead bias**.
4. **Build SFT & Verifiable GRPO datasets** (`sft_grpo_pipeline.py`) from the accumulated point-in-time archive (`filings_history/`, `filing_features_history/`, `fundamentals_history/`).

---

## Running Inkling-2 Extraction

### Option A — Local Inkling 2 Mini (Requires ≥ 24–32 GB RAM / VRAM)
```bash
ollama pull inkling-2-mini
export INKLING_BASE_URL=http://localhost:11434/v1
export INKLING_MODEL=inkling-2-mini
cd backend/data
python3 ../scrapers/scrape_filings.py
python3 ../ml/extract_features.py
```

### Option B — Cloud Inkling 2 Small (Any Laptop, 0 GPU Needed)
Point to Thinking Machines Tinker, NVIDIA NIM, or any OpenAI-compatible host:
```bash
export INKLING_BASE_URL=https://integrate.api.nvidia.com/v1
export INKLING_MODEL=thinkingmachines/inkling-2-small
export INKLING_API_KEY="your_api_key"
cd backend/data
python3 ../scrapers/scrape_filings.py
python3 ../ml/extract_features.py
```

### Option C — Offline Deterministic Mode (Default)
Leave `INKLING_BASE_URL` unset. `extract_features.py` runs the built-in English + Devanagari Nepali parser over NRB PDFs and Merolagani announcements, producing the exact same JSON schema.

---

## Building SFT & Verifiable GRPO Datasets

```bash
cd backend/data
python3 ../ml/sft_grpo_pipeline.py --self-test --build-datasets
```

This generates:
- `backend/data/ml_datasets/nepse_sft.jsonl`: ChatML examples for LoRA/QLoRA SFT of **Inkling 2 Mini** (Unsloth / Tinker) on Nepali financial notices & NRB PDFs.
- `backend/data/ml_datasets/nepse_grpo_prompts.jsonl`: Anonymized, verifiable prompts for GRPO using programmatic reward functions in `sft_grpo_pipeline.py`:
  - `reward_json_schema` — strict JSON validity & required keys
  - `reward_dilution_math` — exact post-bonus / post-right-share adjusted price, EPS, BVPS, and P/E
  - `reward_citation_grounding` — verbatim grounding check (penalizes hallucinated rates/percentages)
  - `reward_fundamental_brier` — proper Brier score for out-of-time fundamental event calibration
