"""
Colab A100 / H100 QLoRA SFT Trainer for Inkling-2-Mini (26.4B MoE)
==================================================================
Fine-tunes `unsloth/Inkling-2-Mini` via Unsloth `FastModel` (4-bit MoE experts
+ 16-bit loop message gates + optional 16-bit attention) on NEPSE corporate
filing and NRB Monetary Policy extraction worksheets.

Safety & Verification Guardrails:
  - C1 (Reply masking): Uses `<|message_model|><|content_text|>` when present so
    loss is computed strictly on the JSON answer (never an empty thinking stub),
    prints decoded unmasked target tokens for sample rows, and FAILS CLOSED
    before step 1 if unmasked tokens are empty or lack JSON braces.
  - C5 (Dry-run isolation): `--dry-run` always writes to an isolated `-dry-run`
    directory and NEVER overwrites real trained adapters.
  - C6 (Zero answer truncation): Pre-tokenizes every row and rejects any example
    whose length exceeds `--max-seq-len` rather than silently slicing off answers.
  - M25 (Resume & held-out eval): Supports `--resume-from-checkpoint` and holds
    out an eval split when enough examples exist.
  - M26 (Reproducibility): Prints exact runtime library versions at startup and
    checks that peak VRAM stays below 90% on dry run.

Colab Usage:
    # 1. Full-settings 1-step dry run (writes to sft-adapter-dry-run)
    python3 backend/ml/train_sft_colab.py --dry-run

    # 2. Full SFT run saving checkpoints to Google Drive
    python3 backend/ml/train_sft_colab.py \
      --dataset backend/data/ml_datasets/nepse_sft.jsonl \
      --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
      --epochs 3
"""

import argparse
import inspect
import json
import os
import sys

# Keep attention weights in 16-bit (only MoE experts in 4-bit) on A100/H100:
# ~46% lower quantization KLD and ~13% faster steps for only +0.9 GB VRAM.
os.environ.setdefault("UNSLOTH_NF4_HYBRID_EXPERTS_ONLY", "1")


def resolve_output_dir(output_dir: str, dry_run: bool) -> str:
    """Never allow --dry-run to overwrite a real trained adapter directory (C5)."""
    if output_dir.startswith("/content/drive/") and not os.path.exists("/content/drive/MyDrive"):
        print("Warning: /content/drive/MyDrive not mounted! Falling back to ./checkpoints/sft-adapter")
        output_dir = "./checkpoints/sft-adapter"
    if dry_run:
        clean = output_dir.rstrip("/")
        if not clean.endswith("-dry-run"):
            return f"{clean}-dry-run"
    return output_dir


def load_jsonl_dataset(path: str):
    if not os.path.exists(path):
        raise FileNotFoundError(
            f"SFT dataset not found at {path}. Run generate_gold_sft.py or sft_grpo_pipeline.py --build-datasets first."
        )
    rows = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            msgs = obj.get("messages")
            if isinstance(msgs, list) and len(msgs) >= 2:
                rows.append({"messages": msgs, "task": obj.get("task", "unknown")})
    if not rows:
        raise ValueError(f"No valid ChatML 'messages' rows found in {path}")
    return rows


def format_chatml(tokenizer, messages, reasoning_effort: str = "low") -> str:
    """Format ChatML messages with Inkling-2-Mini's template."""
    try:
        return tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=False,
            reasoning_effort=reasoning_effort,
        )
    except TypeError:
        return tokenizer.apply_chat_template(
            messages,
            tokenize=False,
            add_generation_prompt=False,
        )


def detect_response_delimiters(sample_text: str) -> "tuple[str | None, str | None]":
    """Pick the exact Inkling-2-Mini user/model content delimiters (C1).

    Inkling-2-Mini emits `<|message_model|><|content_thinking|>...<|end_message|>`
    followed by `<|message_model|><|content_text|>ANSWER<|end_message|>`.
    Matching `<|message_model|><|content_text|>` targets ONLY the visible JSON
    answer instead of an empty thinking block.
    """
    if "<|message_user|>" in sample_text:
        if "<|message_model|><|content_text|>" in sample_text:
            return "<|message_user|>", "<|message_model|><|content_text|>"
        if "<|message_model|>" in sample_text:
            return "<|message_user|>", "<|message_model|>"
    return None, None


def verify_masked_labels(train_dataset, inner_tok, sample_count: int = 3):
    """Fail closed before step 1 if reply masking leaves empty/non-JSON targets (C1)."""
    checked = min(sample_count, len(train_dataset))
    print(f"\n[C1 Reply-Mask Verification] Inspecting {checked} tokenized training row(s):")
    for idx in range(checked):
        row = train_dataset[idx]
        ids = row.get("input_ids")
        labs = row.get("labels")
        if ids is None or labs is None:
            raise RuntimeError(f"Row {idx} missing input_ids/labels after train_on_responses_only!")
        if len(labs) > 0 and labs[0] != -100:
            raise RuntimeError(f"Row {idx}: prompt prefix was NOT masked (labels[0]={labs[0]} != -100)!")
        unmasked_ids = [int(t) for t, l in zip(ids, labs) if int(l) != -100]
        if len(unmasked_ids) < 5:
            raise RuntimeError(
                f"Row {idx}: only {len(unmasked_ids)} unmasked target tokens — refusing to train on empty replies!"
            )
        decoded = inner_tok.decode(unmasked_ids, skip_special_tokens=False)
        preview = decoded[:240].replace("\n", " ")
        print(f"  Row {idx}: {len(unmasked_ids)}/{len(ids)} trained tokens -> {preview}")
        if "{" not in decoded or "}" not in decoded:
            raise RuntimeError(
                f"Row {idx}: unmasked label tokens do not contain a complete JSON object! Decoded: {preview!r}"
            )
    print("[C1 Reply-Mask Verification] PASSED — every inspected row trains on its complete JSON reply.\n")


def print_runtime_versions():
    import importlib.metadata as md
    pkgs = ["unsloth", "transformers", "trl", "peft", "bitsandbytes", "torch"]
    parts = []
    for p in pkgs:
        try:
            parts.append(f"{p}=={md.version(p)}")
        except Exception:
            parts.append(f"{p}=missing")
    print("Runtime versions: " + " | ".join(parts))


def main():
    parser = argparse.ArgumentParser(description="Unsloth QLoRA SFT trainer for Inkling-2-Mini on Colab")
    parser.add_argument(
        "--model",
        default="unsloth/Inkling-2-Mini",
        help="HF model ID (unsloth/Inkling-2-Mini auto-loads the 15.6GB pre-quantized 4-bit checkpoint)",
    )
    parser.add_argument("--dataset", default="backend/data/ml_datasets/nepse_sft.jsonl")
    parser.add_argument("--output-dir", default="/content/drive/MyDrive/nepse-inkling2/sft-adapter")
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1.5e-4)
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--grad-accum", type=int, default=4)
    parser.add_argument("--max-seq-len", type=int, default=2048)
    parser.add_argument("--lora-r", type=int, default=8, help="Unsloth verified r=8 peaks at ~29.4 GiB on A100 at 2048 tok")
    parser.add_argument("--save-steps", type=int, default=25)
    parser.add_argument("--eval-split", type=float, default=0.1, help="Held-out eval fraction when >= 20 rows (M25)")
    parser.add_argument("--resume-from-checkpoint", default="", help="Checkpoint path or 'latest' to resume (M25)")
    parser.add_argument("--reasoning-effort", default="low", help="Inkling thinking effort: none|minimal|low|medium|high")
    parser.add_argument("--attention-only", action="store_true", help="Disable MLP/MoE LoRA to save extra VRAM")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="1-step full-settings smoke test on longest examples -> isolated -dry-run dir (never overwrites real adapter)",
    )
    args = parser.parse_args()

    # Unsloth MUST be imported before transformers / trl / peft so kernel patches apply cleanly.
    try:
        from unsloth import FastModel
        from unsloth.chat_templates import train_on_responses_only
    except ImportError as exc:
        print("Error: `unsloth` is required to fine-tune Inkling-2-Mini (26.4B MoE) on A100 40GB / L4.")
        print('Install in Colab with:  !pip install -q "unsloth" "transformers>=5.24.0"')
        print(f"Original ImportError: {exc}")
        sys.exit(1)

    import torch
    from datasets import Dataset
    from trl import SFTConfig, SFTTrainer

    print_runtime_versions()

    out_dir = resolve_output_dir(args.output_dir, args.dry_run)
    if args.dry_run:
        print(f"[DRY RUN] Isolated output dir: {out_dir} (real adapter untouched)")

    rows = load_jsonl_dataset(args.dataset)
    print(f"Loaded {len(rows)} SFT ChatML examples from {args.dataset}")

    if not torch.cuda.is_available():
        print("Error: CUDA GPU not detected. Switch Colab runtime to A100 or H100.")
        sys.exit(1)

    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"GPU: {torch.cuda.get_device_name(0)} ({vram_gb:.1f} GB VRAM)")
    if vram_gb < 35:
        print("Warning: < 35 GB VRAM detected. For 24 GB GPUs (L4), use --max-seq-len 1024 --attention-only.")

    print(f"Loading {args.model} via Unsloth FastModel (4-bit MoE experts + 16-bit loop gates)...")
    model, tokenizer = FastModel.from_pretrained(
        model_name=args.model,
        max_seq_length=args.max_seq_len,
        load_in_4bit=True,
        full_finetuning=False,
    )
    inner_tok = getattr(tokenizer, "tokenizer", tokenizer)

    model = FastModel.get_peft_model(
        model,
        finetune_vision_layers=False,  # Text-only NEPSE filings / NRB worksheets
        finetune_language_layers=True,
        finetune_attention_modules=True,
        finetune_mlp_modules=not args.attention_only,
        r=args.lora_r,
        lora_alpha=args.lora_r,
        lora_dropout=0,
        bias="none",
        use_gradient_checkpointing="unsloth",
        random_state=3407,
    )

    # Format and verify token lengths BEFORE training so no assistant JSON reply is ever truncated (C6)
    formatted_pairs = []
    dropped_overlong = 0
    max_tok_seen = 0
    for row in rows:
        txt = format_chatml(tokenizer, row["messages"], args.reasoning_effort)
        n_tok = len(inner_tok.encode(txt, add_special_tokens=False))
        if n_tok > max_tok_seen:
            max_tok_seen = n_tok
        if n_tok > args.max_seq_len:
            dropped_overlong += 1
            continue
        formatted_pairs.append((n_tok, txt))

    print(
        f"Token length check (limit={args.max_seq_len}): kept={len(formatted_pairs)}, "
        f"dropped_overlong={dropped_overlong}, max_tokens_seen={max_tok_seen}"
    )
    if dropped_overlong > 0 and args.dry_run:
        raise RuntimeError(
            f"Dry run aborted: {dropped_overlong} row(s) exceed --max-seq-len {args.max_seq_len} "
            f"(max={max_tok_seen}). Shorten prompts or increase --max-seq-len so answers are never truncated."
        )
    if not formatted_pairs:
        raise RuntimeError("Zero rows fit within --max-seq-len! Shorten prompts or raise --max-seq-len.")

    # On dry run, sort longest-first and run 1 step with full-run grad_accum to measure true peak VRAM!
    if args.dry_run:
        formatted_pairs.sort(key=lambda pair: pair[0], reverse=True)
        selected_texts = [t for _, t in formatted_pairs[: max(4, args.grad_accum)]]
        train_ds = Dataset.from_dict({"text": selected_texts})
        eval_ds = None
    else:
        all_texts = [t for _, t in formatted_pairs]
        if args.eval_split > 0 and len(all_texts) >= 20:
            n_eval = max(2, int(round(len(all_texts) * args.eval_split)))
            eval_ds = Dataset.from_dict({"text": all_texts[-n_eval:]})
            train_ds = Dataset.from_dict({"text": all_texts[:-n_eval]})
            print(f"Split dataset: train={len(train_ds)}, held-out eval={len(eval_ds)}")
        else:
            train_ds = Dataset.from_dict({"text": all_texts})
            eval_ds = None

    os.makedirs(out_dir, exist_ok=True)
    # Note: Unsloth auto-selects bf16/fp16 for the GPU; do not manually pass fp16/bf16 here.
    sft_kwargs = dict(
        output_dir=out_dir,
        dataset_text_field="text",
        num_train_epochs=1 if args.dry_run else args.epochs,
        max_steps=1 if args.dry_run else -1,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        lr_scheduler_type="cosine",
        warmup_steps=0 if args.dry_run else 5,
        weight_decay=0.001,
        logging_steps=1 if args.dry_run else 5,
        save_strategy="steps",
        save_steps=args.save_steps,
        save_total_limit=3,
        max_length=args.max_seq_len,
        optim="adamw_8bit",
        seed=3407,
        report_to="none",
    )
    if eval_ds is not None:
        sft_kwargs["eval_strategy"] = "epoch"
    sft_config = SFTConfig(**sft_kwargs)

    sft_params = inspect.signature(SFTTrainer.__init__).parameters
    tok_kwarg = {"tokenizer": tokenizer} if "tokenizer" in sft_params else {"processing_class": tokenizer}

    trainer = SFTTrainer(
        model=model,
        train_dataset=train_ds,
        eval_dataset=eval_ds,
        args=sft_config,
        **tok_kwarg,
    )

    inst_part, resp_part = detect_response_delimiters(train_ds[0]["text"])
    if inst_part and resp_part:
        print(f"Applying train_on_responses_only(instruction_part={inst_part!r}, response_part={resp_part!r})")
        trainer = train_on_responses_only(
            trainer,
            instruction_part=inst_part,
            response_part=resp_part,
        )
        verify_masked_labels(trainer.train_dataset, inner_tok, sample_count=3)

    resume_arg = None
    if args.resume_from_checkpoint:
        resume_arg = True if args.resume_from_checkpoint.lower() == "latest" else args.resume_from_checkpoint

    print("Starting Unsloth SFT training..." + (" [DRY RUN: 1 full-settings step]" if args.dry_run else ""))
    trainer.train(resume_from_checkpoint=resume_arg)

    if eval_ds is not None:
        metrics = trainer.evaluate()
        print(f"Held-out eval metrics: {metrics}")

    final_dir = os.path.join(out_dir, "final")
    os.makedirs(final_dir, exist_ok=True)
    model.save_pretrained(final_dir)
    tokenizer.save_pretrained(final_dir)

    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    pct_vram = (peak_gb / max(1e-6, vram_gb)) * 100.0
    print(f"Done! Peak VRAM: {peak_gb:.2f} GB / {vram_gb:.1f} GB ({pct_vram:.1f}%) | LoRA adapter saved -> {final_dir}")
    if args.dry_run and pct_vram > 90.0:
        print(f"ERROR: Dry-run peak VRAM ({pct_vram:.1f}%) exceeded 90% safety cap! Reduce --max-seq-len or use --attention-only.")
        sys.exit(2)


if __name__ == "__main__":
    main()
