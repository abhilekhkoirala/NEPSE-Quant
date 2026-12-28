"""
Colab A100 / H100 QLoRA SFT Trainer for Inkling-2-Mini (26.4B MoE)
==================================================================
Fine-tunes `unsloth/Inkling-2-Mini` via Unsloth `FastModel` (4-bit MoE experts
+ 16-bit loop message gates + optional 16-bit attention) on NEPSE corporate
filing and NRB Monetary Policy extraction worksheets.

Safety & Verification Guardrails:
  - C1 (Reply masking): Runs `train_on_responses_only` with
    `<|message_user|>` / `<|message_model|><|content_text|>`, then explicitly
    unmasks the `<|message_model|><|content_text|>` header tokens right before
    each trained answer so the model learns to emit the reply header itself at
    inference. Fails closed if markers are missing or if ANY row fails
    verification (first trained token must be `<|message_model|>` and the
    decoded reply must parse as a valid JSON object).
  - C5 (Dry-run isolation): `--dry-run` always writes to an isolated `-dry-run`
    directory and NEVER overwrites real trained adapters.
  - C2 (Zero answer truncation): Pre-tokenizes every row and drops overlong rows
    (aborting `--dry-run` if any row exceeds `--max-seq-len`).
  - R7 (Full dry-run coverage): Evaluates 1 held-out row (`per_device_eval_batch_size=1`)
    and generates 1 live JSON reply during `--dry-run`, aborting if peak VRAM > 90%.
"""

import argparse
import inspect
import json
import os
import sys

# Keep attention weights in 16-bit (only MoE experts in 4-bit) on A100/H100:
# ~46% lower quantization KLD and ~13% faster steps for only +0.9 GB VRAM.
os.environ.setdefault("UNSLOTH_NF4_HYBRID_EXPERTS_ONLY", "1")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from inkling_client import parse_json_object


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
    """Pick the exact Inkling-2-Mini user/model content delimiters (C1)."""
    if "<|message_user|>" in sample_text:
        if "<|message_model|><|content_text|>" in sample_text:
            return "<|message_user|>", "<|message_model|><|content_text|>"
        if "<|message_model|>" in sample_text:
            return "<|message_user|>", "<|message_model|>"
    return None, None


def unmask_response_header_in_row(input_ids: list, labels: list, header_ids: list) -> list:
    """Unmask `header_ids` (`<|message_model|><|content_text|>`) immediately preceding
    each unmasked assistant answer span so Inkling-2-Mini learns to emit the reply
    header after the user turn ends (C1)."""
    out = [int(x) for x in labels]
    ids = [int(x) for x in input_ids]
    h_ids = [int(x) for x in header_ids]
    h_len = len(h_ids)
    if h_len == 0 or len(ids) != len(out):
        return out

    for k in range(len(out)):
        if out[k] != -100 and (k == 0 or out[k - 1] == -100):
            if k >= h_len and ids[k - h_len : k] == h_ids:
                for j in range(k - h_len, k):
                    out[j] = ids[j]
    return out


def unmask_response_header_dataset(dataset, header_ids: list):
    """Apply `unmask_response_header_in_row` across a HuggingFace Dataset or list of dicts."""
    if dataset is None:
        return None
    if hasattr(dataset, "map"):
        return dataset.map(
            lambda row: {"labels": unmask_response_header_in_row(row["input_ids"], row["labels"], header_ids)}
        )
    out = []
    for row in dataset:
        new_row = dict(row)
        new_row["labels"] = unmask_response_header_in_row(row["input_ids"], row["labels"], header_ids)
        out.append(new_row)
    return out


def verify_masked_labels(
    dataset,
    inner_tok,
    expected_header_ids: list,
    expected_first_token: str = "<|message_model|>",
    preview_count: int = 3,
):
    """Fail closed before step 1 across EVERY row in `dataset` (C1):
      1. Prompt prefix is masked (`labels[0] == -100`).
      2. First trained tokens equal `expected_header_ids` (starts with `<|message_model|>`).
      3. Decoded trained response parses as a valid non-empty JSON object.
    """
    n_rows = len(dataset)
    if n_rows == 0:
        raise RuntimeError("C1 verification failed: empty training dataset.")
    h_ids = [int(x) for x in expected_header_ids]
    print(f"\n[C1 Reply-Mask Verification] Checking ALL {n_rows} tokenized row(s):")

    for idx in range(n_rows):
        row = dataset[idx]
        ids = row.get("input_ids")
        labs = row.get("labels")
        if ids is None or labs is None or len(ids) == 0:
            raise RuntimeError(f"Row {idx} missing input_ids/labels after masking!")
        if int(labs[0]) != -100:
            raise RuntimeError(f"Row {idx}: prompt prefix was NOT masked (labels[0]={labs[0]} != -100)!")

        unmasked_ids = [int(t) for t, l in zip(ids, labs) if int(l) != -100]
        if len(unmasked_ids) < len(h_ids) + 3:
            raise RuntimeError(
                f"Row {idx}: only {len(unmasked_ids)} unmasked target tokens — refusing to train on empty replies!"
            )

        if h_ids and unmasked_ids[: len(h_ids)] != h_ids:
            got_head = inner_tok.decode(unmasked_ids[: max(2, len(h_ids))], skip_special_tokens=False)
            raise RuntimeError(
                f"Row {idx}: first trained tokens {unmasked_ids[:len(h_ids)]} ({got_head!r}) "
                f"do not match required reply header {h_ids}!"
            )

        decoded = inner_tok.decode(unmasked_ids, skip_special_tokens=False)
        if expected_first_token and not decoded.startswith(expected_first_token):
            raise RuntimeError(
                f"Row {idx}: trained target must start with {expected_first_token!r}, got {decoded[:60]!r}"
            )

        parsed = parse_json_object(decoded)
        if not isinstance(parsed, dict) or not parsed:
            raise RuntimeError(
                f"Row {idx}: unmasked target does not parse as a valid JSON dict! Decoded: {decoded[:240]!r}"
            )

        if idx < preview_count:
            preview = decoded[:240].replace("\n", " ")
            print(f"  Row {idx}: {len(unmasked_ids)}/{len(ids)} trained tokens -> {preview}")

    print(f"[C1 Reply-Mask Verification] PASSED on all {n_rows}/{n_rows} rows (header + valid JSON).\n")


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
        help="1-step full-settings smoke test (train + eval + 1 live JSON reply) -> isolated -dry-run dir",
    )
    args = parser.parse_args()

    # Unsloth MUST be imported before transformers / trl / peft so kernel patches apply cleanly.
    try:
        from unsloth import FastModel
        from unsloth.chat_templates import train_on_responses_only
    except ImportError as exc:
        print("Error: `unsloth` is required to fine-tune Inkling-2-Mini (26.4B MoE) on A100 40GB / L4.")
        print('Install in Colab with:  !pip install -q "unsloth" && pip install -q --no-deps --upgrade "transformers>=5.24.0"')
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

    # C2: Verify token lengths BEFORE training so no assistant JSON reply is ever truncated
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
        formatted_pairs.append((n_tok, txt, row["messages"]))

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

    sample_gen_messages = formatted_pairs[0][2][:-1]  # system + user for post-dry-run generation test

    # On dry run, sort longest-first, run 1 full-settings step + 1 eval row (R7)
    if args.dry_run:
        formatted_pairs.sort(key=lambda pair: pair[0], reverse=True)
        n_train = max(4, args.grad_accum)
        train_texts = [t for _, t, _ in formatted_pairs[:n_train]]
        eval_texts = [formatted_pairs[min(n_train, len(formatted_pairs) - 1)][1]]
        train_ds = Dataset.from_dict({"text": train_texts})
        eval_ds = Dataset.from_dict({"text": eval_texts})
    else:
        all_texts = [t for _, t, _ in formatted_pairs]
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
        per_device_eval_batch_size=1,  # R7: keep eval memory bounded and match dry run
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
    if eval_ds is not None and not args.dry_run:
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

    # C1: Fail closed if expected Inkling-2-Mini delimiters are absent — never skip masking silently
    inst_part, resp_part = detect_response_delimiters(train_ds[0]["text"])
    if not inst_part or not resp_part:
        raise RuntimeError(
            "C1 abort: expected Inkling-2-Mini chat delimiters (<|message_user|> / <|message_model|>) "
            f"were not found in formatted training text: {train_ds[0]['text'][:200]!r}"
        )

    print(f"Applying train_on_responses_only(instruction_part={inst_part!r}, response_part={resp_part!r})")
    trainer = train_on_responses_only(
        trainer,
        instruction_part=inst_part,
        response_part=resp_part,
    )

    # C1: Unmask the reply header tokens (<|message_model|><|content_text|>) right before each answer
    header_ids = inner_tok.encode(resp_part, add_special_tokens=False)
    trainer.train_dataset = unmask_response_header_dataset(trainer.train_dataset, header_ids)
    if getattr(trainer, "eval_dataset", None) is not None:
        trainer.eval_dataset = unmask_response_header_dataset(trainer.eval_dataset, header_ids)

    verify_masked_labels(
        trainer.train_dataset,
        inner_tok,
        expected_header_ids=header_ids,
        expected_first_token="<|message_model|>",
    )

    resume_arg = None
    if args.resume_from_checkpoint:
        resume_arg = True if args.resume_from_checkpoint.lower() == "latest" else args.resume_from_checkpoint

    print("Starting Unsloth SFT training..." + (" [DRY RUN: 1 full-settings step]" if args.dry_run else ""))
    trainer.train(resume_from_checkpoint=resume_arg)

    # R7: Always run 1 evaluation pass (including during dry run) so eval VRAM is measured!
    if eval_ds is not None:
        metrics = trainer.evaluate()
        print(f"Held-out eval metrics: {metrics}")

    final_dir = os.path.join(out_dir, "final")
    os.makedirs(final_dir, exist_ok=True)
    model.save_pretrained(final_dir)
    tokenizer.save_pretrained(final_dir)

    # S7: Always print peak training+eval VRAM BEFORE live generation so a reply check failure never hides memory metrics!
    peak_train_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    pct_train_vram = (peak_train_gb / max(1e-6, vram_gb)) * 100.0
    print(
        f"Training+Eval Peak VRAM: {peak_train_gb:.2f} GB / {vram_gb:.1f} GB ({pct_train_vram:.1f}%) "
        f"| LoRA adapter saved -> {final_dir}"
    )
    if args.dry_run and pct_train_vram > 90.0:
        print(
            f"ERROR: Dry-run peak VRAM ({pct_train_vram:.1f}%) exceeded 90% safety cap! "
            "Reduce --max-seq-len or use --attention-only."
        )
        sys.exit(2)

    # C1/S7: During dry run, generate 1 live reply (1024 tokens so thinking + JSON fit) and require valid JSON output!
    if args.dry_run:
        print("\n[C1 Dry-Run Generation Check] Generating 1 live reply (max_new_tokens=1024)...")
        FastModel.for_inference(model)
        try:
            gen_prompt = tokenizer.apply_chat_template(
                sample_gen_messages,
                tokenize=False,
                add_generation_prompt=True,
                reasoning_effort=args.reasoning_effort,
            )
        except TypeError:
            gen_prompt = tokenizer.apply_chat_template(
                sample_gen_messages,
                tokenize=False,
                add_generation_prompt=True,
            )
        inputs = inner_tok(gen_prompt, return_tensors="pt").to(model.device)
        with torch.no_grad():
            out_ids = model.generate(
                **inputs,
                max_new_tokens=1024,
                do_sample=False,
                pad_token_id=inner_tok.eos_token_id,
            )
        gen_text = inner_tok.decode(out_ids[0][inputs["input_ids"].shape[1] :], skip_special_tokens=False)
        print(f"Dry-run generated reply:\n{gen_text[:800]}")
        parsed_gen = parse_json_object(gen_text)
        if not isinstance(parsed_gen, dict) or not parsed_gen:
            raise RuntimeError(f"C1 dry-run generation failed: reply did not parse as valid JSON! Output: {gen_text[:400]!r}")
        print(f"[C1 Dry-Run Generation Check] PASSED — parsed valid JSON keys: {list(parsed_gen.keys())}")

    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    pct_vram = (peak_gb / max(1e-6, vram_gb)) * 100.0
    print(f"Done! Final Peak VRAM: {peak_gb:.2f} GB / {vram_gb:.1f} GB ({pct_vram:.1f}%) | LoRA adapter saved -> {final_dir}")
    if args.dry_run and pct_vram > 90.0:
        print(f"ERROR: Dry-run peak VRAM ({pct_vram:.1f}%) exceeded 90% safety cap! Reduce --max-seq-len or use --attention-only.")
        sys.exit(2)


if __name__ == "__main__":
    main()
