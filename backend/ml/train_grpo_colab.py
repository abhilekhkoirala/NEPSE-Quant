"""
Colab A100 / H100 GRPO Trainer for Inkling-2-Mini (26.4B MoE, Unsloth)
======================================================================
OPTIONAL / EXPERIMENTAL stage (M21): runs Group Relative Policy Optimization
(GRPO) with strict, typed, calculator-graded programmatic verifiers from
`sft_grpo_pipeline.py`:
  1. `schema_reward_func` (0.20) — strict binary JSON + finite non-boolean numbers
  2. `dilution_math_reward_func` (0.60) — exact NEPSE bonus/right-share math
     excluding unchanged targets (e.g., bonus-only P/E)
  3. `precision_reward_func` (0.20) — schema-gated exactness bonus (<=0.25%)

Safety Guardrails:
  - C5: `--dry-run` writes to isolated `-dry-run` dir (never overwrites real adapter).
  - M23: Missing `--adapter-dir` exits non-zero; valid adapters load via
    `FastModel.from_pretrained(adapter_dir)` so Unsloth patches stay active.
  - M24: `--dry-run` tests 1 step at FULL-RUN `num_generations` and
    `max_completion_len` on the longest prompt and exits non-zero if VRAM > 90%.
  - M25: Supports `--resume-from-checkpoint`.
  - N1: Validates prompt lengths explicitly instead of passing deprecated `max_prompt_length`.
"""

import argparse
import json
import os
import sys

os.environ.setdefault("UNSLOTH_NF4_HYBRID_EXPERTS_ONLY", "1")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sft_grpo_pipeline import (
    reward_dilution_exact_bonus,
    reward_dilution_math,
    reward_json_schema,
)

GRPO_SYSTEM_PROMPT = (
    "You are a precise NEPSE quantitative financial calculator. "
    "Compute exact Nepal Stock Exchange bonus and right-share adjustments "
    "(par value NPR 100) and respond ONLY with a valid JSON object containing "
    "numeric values for: adjusted_price, adjusted_eps, adjusted_bvps, and adjusted_pe."
)

REQUIRED_MATH_KEYS = ["adjusted_price", "adjusted_eps", "adjusted_bvps", "adjusted_pe"]


def resolve_output_dir(output_dir: str, dry_run: bool) -> str:
    if output_dir.startswith("/content/drive/") and not os.path.exists("/content/drive/MyDrive"):
        print("Warning: /content/drive/MyDrive not mounted! Falling back to ./checkpoints/grpo-adapter")
        output_dir = "./checkpoints/grpo-adapter"
    if dry_run:
        clean = output_dir.rstrip("/")
        if not clean.endswith("-dry-run"):
            return f"{clean}-dry-run"
    return output_dir


def format_prompt_text(tokenizer, messages, reasoning_effort: str = "low") -> str:
    try:
        return tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
            reasoning_effort=reasoning_effort,
        )
    except TypeError:
        return tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=True,
        )


def load_grpo_prompts(
    path: str,
    tokenizer,
    inner_tok,
    max_prompt_tokens: int = 768,
    reasoning_effort: str = "low",
):
    if not os.path.exists(path):
        raise FileNotFoundError(
            f"GRPO prompt file not found at {path}. Run sft_grpo_pipeline.py --build-datasets first."
        )
    rows = []
    skipped_long = 0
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
            messages = [
                {"role": "system", "content": GRPO_SYSTEM_PROMPT},
                {"role": "user", "content": prompt_text},
            ]
            formatted = format_prompt_text(tokenizer, messages, reasoning_effort=reasoning_effort)
            n_tok = len(inner_tok.encode(formatted, add_special_tokens=False))
            if n_tok > max_prompt_tokens:
                skipped_long += 1
                continue
            rows.append({
                "prompt": formatted,
                "prompt_tokens": n_tok,
                "ground_truth_json": json.dumps(gt),
                "exclude_keys_json": json.dumps(obj.get("exclude_keys") or []),
            })
    if skipped_long:
        print(f"Skipped {skipped_long} GRPO prompt(s) exceeding {max_prompt_tokens} tokens.")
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
    """Strict binary schema + numeric-type check (M17)."""
    return [
        0.20 * reward_json_schema(_extract_completion_text(c), REQUIRED_MATH_KEYS, numeric_keys=REQUIRED_MATH_KEYS)
        for c in completions
    ]


def dilution_math_reward_func(completions, ground_truth_json, exclude_keys_json, **kwargs):
    """Grades changed dilution targets only, gated on valid numeric types (M17, M18)."""
    rewards = []
    for comp, gt_str, ex_str in zip(completions, ground_truth_json, exclude_keys_json):
        txt = _extract_completion_text(comp)
        if reward_json_schema(txt, REQUIRED_MATH_KEYS, numeric_keys=REQUIRED_MATH_KEYS) < 1.0:
            rewards.append(0.0)
            continue
        gt = json.loads(gt_str)
        excl = set(json.loads(ex_str))
        r = reward_dilution_math(txt, gt, rel_tol=0.015, exclude_keys=excl)
        rewards.append(0.60 * r)
    return rewards


def precision_reward_func(completions, ground_truth_json, exclude_keys_json, **kwargs):
    """Task-specific tight exactness bonus (<=0.25%) gated on valid schema (M17)."""
    rewards = []
    for comp, gt_str, ex_str in zip(completions, ground_truth_json, exclude_keys_json):
        txt = _extract_completion_text(comp)
        gt = json.loads(gt_str)
        excl = set(json.loads(ex_str))
        r = reward_dilution_exact_bonus(txt, gt, REQUIRED_MATH_KEYS, exclude_keys=excl)
        rewards.append(0.20 * r)
    return rewards


def main():
    parser = argparse.ArgumentParser(description="Unsloth calculator-graded GRPO trainer for Inkling-2-Mini on Colab")
    parser.add_argument("--model", default="unsloth/Inkling-2-Mini")
    parser.add_argument("--adapter-dir", default="", help="Optional SFT LoRA adapter dir (must exist if provided)")
    parser.add_argument("--dataset", default="backend/data/ml_datasets/nepse_grpo_prompts.jsonl")
    parser.add_argument("--output-dir", default="/content/drive/MyDrive/nepse-inkling2/grpo-adapter")
    parser.add_argument("--max-steps", type=int, default=150)
    parser.add_argument("--num-generations", type=int, default=4, help="Rollouts per prompt (keep 2-4 on A100 40GB)")
    parser.add_argument("--max-prompt-tokens", type=int, default=768)
    parser.add_argument("--max-completion-len", type=int, default=384)
    parser.add_argument("--lr", type=float, default=5e-6)
    parser.add_argument("--lora-r", type=int, default=8)
    parser.add_argument("--save-steps", type=int, default=25)
    parser.add_argument("--resume-from-checkpoint", default="", help="Checkpoint path or 'latest' to resume (M25)")
    parser.add_argument("--reasoning-effort", default="low")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="1-step full-settings smoke test on longest prompt -> isolated -dry-run dir (M24, C5)",
    )
    args = parser.parse_args()

    # M23: Fail fast if caller explicitly passed a non-existent adapter directory
    if args.adapter_dir:
        cfg_file = os.path.join(args.adapter_dir, "adapter_config.json")
        if not os.path.exists(cfg_file):
            print(f"Error: --adapter-dir '{args.adapter_dir}' does not contain adapter_config.json. Refusing to silently start fresh LoRA.")
            sys.exit(1)

    try:
        from unsloth import FastModel
    except ImportError as exc:
        print("Error: `unsloth` is required to run GRPO on Inkling-2-Mini (26.4B MoE).")
        print('Install in Colab with:  !pip install -q "unsloth" "transformers>=5.24.0"')
        print(f"Original ImportError: {exc}")
        sys.exit(1)

    import torch
    from datasets import Dataset
    from trl import GRPOConfig, GRPOTrainer

    out_dir = resolve_output_dir(args.output_dir, args.dry_run)
    if args.dry_run:
        print(f"[DRY RUN] Isolated output dir: {out_dir} (real adapter untouched)")

    if not torch.cuda.is_available():
        print("Error: CUDA GPU not detected. Switch Colab runtime to A100 or H100.")
        sys.exit(1)

    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"GPU: {torch.cuda.get_device_name(0)} ({vram_gb:.1f} GB VRAM)")
    if vram_gb < 35:
        print("Error: GRPO on Inkling-2-Mini requires >= 40 GB VRAM (A100/H100). Do not run on L4 24 GB.")
        sys.exit(1)

    max_seq_len = args.max_prompt_tokens + args.max_completion_len

    # M23: Load existing adapter directly through Unsloth FastModel so memory patches stay active!
    if args.adapter_dir:
        print(f"Loading SFT LoRA adapter via Unsloth FastModel from {args.adapter_dir}...")
        model, tokenizer = FastModel.from_pretrained(
            model_name=args.adapter_dir,
            max_seq_length=max_seq_len,
            load_in_4bit=True,
            full_finetuning=False,
        )
    else:
        print(f"Loading base {args.model} via Unsloth FastModel (4-bit MoE experts + 16-bit loop gates)...")
        base_model, tokenizer = FastModel.from_pretrained(
            model_name=args.model,
            max_seq_length=max_seq_len,
            load_in_4bit=True,
            full_finetuning=False,
        )
        model = FastModel.get_peft_model(
            base_model,
            finetune_vision_layers=False,
            finetune_language_layers=True,
            finetune_attention_modules=True,
            finetune_mlp_modules=False,
            r=args.lora_r,
            lora_alpha=args.lora_r,
            lora_dropout=0,
            bias="none",
            use_gradient_checkpointing="unsloth",
            random_state=3407,
        )

    inner_tok = getattr(tokenizer, "tokenizer", tokenizer)
    if inner_tok.pad_token is None:
        inner_tok.pad_token = inner_tok.eos_token
    inner_tok.padding_side = "left"

    rows = load_grpo_prompts(
        args.dataset,
        tokenizer,
        inner_tok,
        max_prompt_tokens=args.max_prompt_tokens,
        reasoning_effort=args.reasoning_effort,
    )
    print(f"Loaded {len(rows)} verifiable GRPO prompts from {args.dataset}")

    # M24: Dry run tests the LONGEST prompts with FULL-RUN num_generations & max_completion_len
    if args.dry_run:
        rows.sort(key=lambda r: r["prompt_tokens"], reverse=True)
        rows = rows[:4]

    ds = Dataset.from_list([
        {
            "prompt": r["prompt"],
            "ground_truth_json": r["ground_truth_json"],
            "exclude_keys_json": r["exclude_keys_json"],
        }
        for r in rows
    ])
    os.makedirs(out_dir, exist_ok=True)

    # N1: Removed deprecated `max_prompt_length`; prompt token lengths are enforced above.
    grpo_config = GRPOConfig(
        output_dir=out_dir,
        max_steps=1 if args.dry_run else args.max_steps,
        num_generations=args.num_generations,
        max_completion_length=args.max_completion_len,
        per_device_train_batch_size=1,
        gradient_accumulation_steps=4,
        learning_rate=args.lr,
        logging_steps=1 if args.dry_run else 5,
        save_strategy="steps",
        save_steps=args.save_steps,
        save_total_limit=3,
        optim="adamw_8bit",
        use_vllm=False,  # Inkling-2-Mini uses Unsloth native inference for GRPO rollouts
        report_to="none",
    )

    trainer = GRPOTrainer(
        model=model,
        processing_class=inner_tok,
        reward_funcs=[schema_reward_func, dilution_math_reward_func, precision_reward_func],
        train_dataset=ds,
        args=grpo_config,
    )

    resume_arg = None
    if args.resume_from_checkpoint:
        resume_arg = True if args.resume_from_checkpoint.lower() == "latest" else args.resume_from_checkpoint

    print("Starting Unsloth GRPO training..." + (" [DRY RUN: 1 full-settings step]" if args.dry_run else ""))
    trainer.train(resume_from_checkpoint=resume_arg)

    final_dir = os.path.join(out_dir, "final")
    os.makedirs(final_dir, exist_ok=True)
    model.save_pretrained(final_dir)
    tokenizer.save_pretrained(final_dir)

    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    pct_vram = (peak_gb / max(1e-6, vram_gb)) * 100.0
    print(f"Done! Peak VRAM: {peak_gb:.2f} GB / {vram_gb:.1f} GB ({pct_vram:.1f}%) | GRPO adapter saved -> {final_dir}")
    if args.dry_run and pct_vram > 90.0:
        print(f"ERROR: Dry-run peak VRAM ({pct_vram:.1f}%) exceeded 90% safety cap! Reduce --num-generations or --max-completion-len.")
        sys.exit(2)


if __name__ == "__main__":
    main()
