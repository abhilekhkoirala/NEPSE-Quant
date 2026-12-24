"""
Colab A100 (80 GB) / H100 GRPO Trainer for Inkling-2-Mini (26.4B MoE)
=====================================================================
Runs Group Relative Policy Optimization (GRPO) with **deterministic,
calculator-graded programmatic verifiers** (NOT noisy stock returns!)
from `sft_grpo_pipeline.py`:
  1. `reward_json_schema` (0.25) — strict JSON schema validity
  2. `reward_dilution_math` (0.50) — exact NEPSE bonus/right-share math
  3. `reward_citation_grounding` (0.25) — zero hallucinated figures

VRAM Guardrails for Inkling-2-Mini on Colab A100 80GB / H100:
  - 4-bit NF4 base weights + LoRA + gradient checkpointing
  - Tight rollout group size (`num_generations=4`) and completion length (`512`)
  - Always run `--dry-run` (5 prompts, 1 step, 2 generations) FIRST!
  - Saves checkpoints to Google Drive every 25 steps

Colab CLI Usage:
    # 1. Dry-run smoke test
    colab run --gpu A100 "python3 backend/ml/train_grpo_colab.py --dry-run"

    # 2. Full GRPO run starting from your Drive SFT LoRA adapter
    colab run --gpu A100 "python3 backend/ml/train_grpo_colab.py \
      --adapter-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter/final \
      --dataset backend/data/ml_datasets/nepse_grpo_prompts.jsonl \
      --output-dir /content/drive/MyDrive/nepse-inkling2/grpo-adapter \
      --max-steps 200"
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sft_grpo_pipeline import (
    reward_citation_grounding,
    reward_dilution_math,
    reward_json_schema,
)

GRPO_SYSTEM_PROMPT = (
    "You are a precise NEPSE quantitative financial calculator. "
    "Compute exact Nepal Stock Exchange bonus and right-share adjustments "
    "(par value NPR 100) and respond ONLY with a valid JSON object containing: "
    "adjusted_price, adjusted_eps, adjusted_bvps, and adjusted_pe."
)

REQUIRED_MATH_KEYS = ["adjusted_price", "adjusted_eps", "adjusted_bvps", "adjusted_pe"]


def load_grpo_prompts(path: str, max_samples: int = None):
    if not os.path.exists(path):
        raise FileNotFoundError(
            f"GRPO prompt file not found at {path}. Run sft_grpo_pipeline.py --build-datasets first."
        )
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            prompt_text = obj.get("prompt")
            gt = obj.get("ground_truth")
            if not prompt_text or not isinstance(gt, dict):
                continue
            rows.append({
                "prompt": [
                    {"role": "system", "content": GRPO_SYSTEM_PROMPT},
                    {"role": "user", "content": prompt_text},
                ],
                "ground_truth_json": json.dumps(gt),
                "source_text": prompt_text,
            })
            if max_samples and len(rows) >= max_samples:
                break
    if not rows:
        raise ValueError(f"No valid GRPO prompts found in {path}")
    return rows


def _extract_completion_text(completion) -> str:
    if isinstance(completion, str):
        return completion
    if isinstance(completion, list) and completion:
        last = completion[-1]
        if isinstance(last, dict):
            return str(last.get("content") or "")
    return str(completion or "")


def schema_reward_func(completions, **kwargs):
    return [0.25 * reward_json_schema(_extract_completion_text(c), REQUIRED_MATH_KEYS) for c in completions]


def dilution_math_reward_func(completions, ground_truth_json, **kwargs):
    rewards = []
    for comp, gt_str in zip(completions, ground_truth_json):
        gt = json.loads(gt_str)
        r = reward_dilution_math(_extract_completion_text(comp), gt, rel_tol=0.015)
        rewards.append(0.50 * r)
    return rewards


def grounding_reward_func(completions, source_text, **kwargs):
    rewards = []
    for comp, src in zip(completions, source_text):
        r = reward_citation_grounding(_extract_completion_text(comp), src)
        rewards.append(0.25 * r)
    return rewards


def main():
    parser = argparse.ArgumentParser(description="Calculator-graded GRPO trainer for Inkling-2-Mini on Colab")
    parser.add_argument("--model", default="thinkingmachines/Inkling-2-Mini")
    parser.add_argument("--adapter-dir", default="", help="Optional SFT LoRA adapter dir to continue from")
    parser.add_argument("--dataset", default="backend/data/ml_datasets/nepse_grpo_prompts.jsonl")
    parser.add_argument("--output-dir", default="/content/drive/MyDrive/nepse-inkling2/grpo-adapter")
    parser.add_argument("--max-steps", type=int, default=200)
    parser.add_argument("--num-generations", type=int, default=4, help="Rollouts per prompt (keep 4-8 to avoid OOM)")
    parser.add_argument("--max-completion-len", type=int, default=512)
    parser.add_argument("--lr", type=float, default=5e-6)
    parser.add_argument("--save-steps", type=int, default=25)
    parser.add_argument("--dry-run", action="store_true", help="5 prompts, 1 step, 2 generations smoke test")
    args = parser.parse_args()

    if args.output_dir.startswith("/content/drive/") and not os.path.exists("/content/drive/MyDrive"):
        print("Warning: /content/drive/MyDrive not mounted! Falling back to ./checkpoints/grpo-adapter")
        args.output_dir = "./checkpoints/grpo-adapter"

    rows = load_grpo_prompts(args.dataset, max_samples=5 if args.dry_run else None)
    print(f"Loaded {len(rows)} verifiable GRPO prompts from {args.dataset}")

    import torch
    from datasets import Dataset
    from peft import LoraConfig, PeftModel, prepare_model_for_kbit_training
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
    from trl import GRPOConfig, GRPOTrainer

    if not torch.cuda.is_available():
        print("Error: CUDA GPU not detected. Run with `colab run --gpu A100 ...`")
        sys.exit(1)

    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"GPU: {torch.cuda.get_device_name(0)} ({vram_gb:.1f} GB VRAM)")

    bnb_config = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=torch.bfloat16,
    )

    tokenizer = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "left"

    base_model = AutoModelForCausalLM.from_pretrained(
        args.model,
        quantization_config=bnb_config,
        device_map="auto",
        torch_dtype=torch.bfloat16,
        trust_remote_code=True,
    )
    base_model.config.use_cache = False
    base_model = prepare_model_for_kbit_training(base_model, use_gradient_checkpointing=True)

    peft_config = None
    if args.adapter_dir and os.path.exists(args.adapter_dir):
        print(f"Loading existing SFT LoRA adapter from {args.adapter_dir}...")
        model = PeftModel.from_pretrained(base_model, args.adapter_dir, is_trainable=True)
    else:
        model = base_model
        peft_config = LoraConfig(
            r=16,
            lora_alpha=32,
            lora_dropout=0.05,
            bias="none",
            task_type="CAUSAL_LM",
            target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
        )

    ds = Dataset.from_list(rows)
    os.makedirs(args.output_dir, exist_ok=True)

    grpo_config = GRPOConfig(
        output_dir=args.output_dir,
        max_steps=1 if args.dry_run else args.max_steps,
        num_generations=2 if args.dry_run else args.num_generations,
        max_completion_length=256 if args.dry_run else args.max_completion_len,
        per_device_train_batch_size=1,
        gradient_accumulation_steps=1 if args.dry_run else 4,
        learning_rate=args.lr,
        bf16=True,
        gradient_checkpointing=True,
        logging_steps=1 if args.dry_run else 5,
        save_strategy="steps",
        save_steps=args.save_steps,
        save_total_limit=3,
        optim="paged_adamw_8bit",
        report_to="none",
    )

    trainer = GRPOTrainer(
        model=model,
        processing_class=tokenizer,
        reward_funcs=[schema_reward_func, dilution_math_reward_func, grounding_reward_func],
        train_dataset=ds,
        peft_config=peft_config,
        args=grpo_config,
    )

    print("Starting GRPO training..." + (" [DRY RUN: 1 step]" if args.dry_run else ""))
    trainer.train()

    final_dir = os.path.join(args.output_dir, "final")
    trainer.save_model(final_dir)
    tokenizer.save_pretrained(final_dir)
    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    print(f"Done! Peak VRAM: {peak_gb:.2f} GB | GRPO LoRA adapter saved -> {final_dir}")


if __name__ == "__main__":
    main()
