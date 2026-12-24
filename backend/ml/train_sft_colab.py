"""
Colab A100 / L4 / H100 QLoRA SFT Trainer for Inkling-2-Mini (26.4B MoE)
=======================================================================
Fine-tunes `thinkingmachines/Inkling-2-Mini` (via Unsloth's 4-bit Looped-MoE
loader `FastModel`) on NEPSE corporate filing and NRB Monetary Policy
extraction worksheets (`nepse_sft_gold.jsonl` or `nepse_sft.jsonl`).

Why Unsloth FastModel (instead of plain transformers AutoModelForCausalLM):
  1. `Inkling-2-Mini` is a multimodal looped MoE (`Inkling2LoopConfig`), so
     `AutoModelForCausalLM` raises ValueError.
  2. Plain `transformers + bitsandbytes` leaves Inkling's 3D MoE experts in
     BF16 (~47.8 GiB — OOM on Colab A100 40 GB!) and quantizes the looped
     message gates (corrupting initial loss to ~3.4–3.9).
  3. Unsloth `FastModel` loads the pre-quantized 4-bit experts (~14.5 GiB),
     keeps `message_gate.down_proj` in 16-bit, enables FlexAttention + looped
     gradient checkpointing, and trains in ~26–28 GiB on an A100 40 GB (~1.8x
     faster).

Colab Usage:
    # 1. Dry-run smoke test (5 examples, 1 step)
    python3 backend/ml/train_sft_colab.py --dry-run

    # 2. Full SFT run saving checkpoints to Google Drive
    python3 backend/ml/train_sft_colab.py \
      --dataset backend/data/ml_datasets/nepse_sft_gold.jsonl \
      --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
      --epochs 3
"""

import argparse
import json
import os
import sys

# Keep attention weights in 16-bit (only MoE experts in 4-bit) on A100/H100:
# ~46% lower quantization KLD and ~13% faster steps for only +0.9 GB VRAM.
os.environ.setdefault("UNSLOTH_NF4_HYBRID_EXPERTS_ONLY", "1")

# Unsloth MUST be imported before transformers / trl / peft so kernel patches apply cleanly.
try:
    from unsloth import FastModel
    from unsloth.chat_templates import train_on_responses_only
except ImportError as exc:
    print("Error: `unsloth` is required to fine-tune Inkling-2-Mini (26.4B MoE) on A100 40GB / L4.")
    print("Install it in Colab with:  !pip install -q unsloth")
    print(f"Original ImportError: {exc}")
    sys.exit(1)


def load_jsonl_dataset(path: str, max_samples: int = None):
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
            if "messages" in obj and isinstance(obj["messages"], list):
                rows.append({"messages": obj["messages"]})
            if max_samples and len(rows) >= max_samples:
                break
    if not rows:
        raise ValueError(f"No valid ChatML 'messages' rows found in {path}")
    return rows


def format_chatml(tokenizer, messages, reasoning_effort: str = "low") -> str:
    """Format ChatML messages with Inkling-2-Mini's template, gracefully falling back if reasoning_effort is unsupported."""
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
    parser.add_argument("--lora-r", type=int, default=16)
    parser.add_argument("--save-steps", type=int, default=25)
    parser.add_argument("--reasoning-effort", default="low", help="Inkling thinking effort: none|minimal|low|medium|high")
    parser.add_argument("--attention-only", action="store_true", help="Disable MLP/MoE LoRA to save extra VRAM")
    parser.add_argument("--dry-run", action="store_true", help="5-example, 1-step smoke test before spending CUs")
    args = parser.parse_args()

    if args.output_dir.startswith("/content/drive/") and not os.path.exists("/content/drive/MyDrive"):
        print("Warning: /content/drive/MyDrive not mounted! Falling back to ./checkpoints/sft-adapter")
        args.output_dir = "./checkpoints/sft-adapter"

    max_samples = 5 if args.dry_run else None
    rows = load_jsonl_dataset(args.dataset, max_samples=max_samples)
    print(f"Loaded {len(rows)} SFT ChatML examples from {args.dataset}")

    import torch
    from datasets import Dataset
    from trl import SFTConfig, SFTTrainer

    if not torch.cuda.is_available():
        print("Error: CUDA GPU not detected. Switch Colab runtime to A100 or L4.")
        sys.exit(1)

    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"GPU: {torch.cuda.get_device_name(0)} ({vram_gb:.1f} GB VRAM)")
    if vram_gb < 22:
        print("Warning: < 22 GB VRAM detected. Inkling-2-Mini (26.4B MoE) needs >= 24 GB VRAM (L4 / A100 / H100).")

    print(f"Loading {args.model} via Unsloth FastModel (4-bit MoE experts + 16-bit loop gates)...")
    model, tokenizer = FastModel.from_pretrained(
        model_name=args.model,
        max_seq_length=args.max_seq_len,
        load_in_4bit=True,
        full_finetuning=False,
    )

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

    texts = [format_chatml(tokenizer, row["messages"], args.reasoning_effort) for row in rows]
    ds = Dataset.from_dict({"text": texts})

    os.makedirs(args.output_dir, exist_ok=True)
    # Note: Unsloth auto-selects bf16/fp16 for the GPU; do not manually pass fp16/bf16 here.
    sft_config = SFTConfig(
        output_dir=args.output_dir,
        dataset_text_field="text",
        num_train_epochs=1 if args.dry_run else args.epochs,
        max_steps=1 if args.dry_run else -1,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=1 if args.dry_run else args.grad_accum,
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

    import inspect

    sft_params = inspect.signature(SFTTrainer.__init__).parameters
    tok_kwarg = {"tokenizer": tokenizer} if "tokenizer" in sft_params else {"processing_class": tokenizer}

    trainer = SFTTrainer(
        model=model,
        train_dataset=ds,
        args=sft_config,
        **tok_kwarg,
    )

    # Mask loss to assistant/model turns only when Inkling's special tokens are present.
    if texts and "<|message_user|>" in texts[0] and "<|message_model|>" in texts[0]:
        trainer = train_on_responses_only(
            trainer,
            instruction_part="<|message_user|>",
            response_part="<|message_model|>",
        )

    print("Starting Unsloth SFT training..." + (" [DRY RUN: 1 step]" if args.dry_run else ""))
    trainer.train()

    final_dir = os.path.join(args.output_dir, "final")
    os.makedirs(final_dir, exist_ok=True)
    model.save_pretrained(final_dir)
    tokenizer.save_pretrained(final_dir)
    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    print(f"Done! Peak VRAM: {peak_gb:.2f} GB | LoRA adapter saved -> {final_dir}")


if __name__ == "__main__":
    main()
