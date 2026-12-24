"""
Colab A100 / H100 QLoRA SFT Trainer for Inkling-2-Mini (26.4B MoE)
==================================================================
Fine-tunes `thinkingmachines/Inkling-2-Mini` on NEPSE corporate filing
and NRB Monetary Policy extraction worksheets (`nepse_sft_gold.jsonl`
or `nepse_sft.jsonl`).

Hardware & Compute Budget Guidance:
  - Recommended: Colab `--gpu A100` (40GB or 80GB) or `--gpu H100`
  - 4-bit NF4 QLoRA + bf16 + gradient checkpointing keeps VRAM ~20–26 GB
  - Always run `--dry-run` (5 examples, 1 step) FIRST to verify data,
    VRAM, and Google Drive checkpoint saving (< 0.5 compute units)
  - Saves LoRA checkpoints to Google Drive every 25 steps so ephemeral
    Colab disconnects never lose training progress

Colab CLI Usage:
    # 1. Dry-run smoke test (5 examples, 1 step)
    colab run --gpu A100 "python3 backend/ml/train_sft_colab.py --dry-run"

    # 2. Full SFT run saving checkpoints to Google Drive
    colab run --gpu A100 "python3 backend/ml/train_sft_colab.py \
      --dataset backend/data/ml_datasets/nepse_sft_gold.jsonl \
      --output-dir /content/drive/MyDrive/nepse-inkling2/sft-adapter \
      --epochs 3"
"""

import argparse
import json
import os
import sys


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


def main():
    parser = argparse.ArgumentParser(description="QLoRA SFT trainer for Inkling-2-Mini on Colab A100/H100")
    parser.add_argument("--model", default="thinkingmachines/Inkling-2-Mini")
    parser.add_argument("--dataset", default="backend/data/ml_datasets/nepse_sft.jsonl")
    parser.add_argument("--output-dir", default="/content/drive/MyDrive/nepse-inkling2/sft-adapter")
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--lr", type=float, default=1.5e-4)
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--grad-accum", type=int, default=8)
    parser.add_argument("--max-seq-len", type=int, default=2048)
    parser.add_argument("--lora-r", type=int, default=16)
    parser.add_argument("--save-steps", type=int, default=25)
    parser.add_argument("--dry-run", action="store_true", help="5-example, 1-step smoke test before spending CUs")
    args = parser.parse_args()

    # Check Drive mount safety warning
    if args.output_dir.startswith("/content/drive/") and not os.path.exists("/content/drive/MyDrive"):
        print("Warning: /content/drive/MyDrive not mounted! Falling back to ./checkpoints/sft-adapter")
        print("Tip: Run `colab drivemount` first so checkpoints survive Colab VM teardown.")
        args.output_dir = "./checkpoints/sft-adapter"

    max_samples = 5 if args.dry_run else None
    rows = load_jsonl_dataset(args.dataset, max_samples=max_samples)
    print(f"Loaded {len(rows)} SFT ChatML examples from {args.dataset}")

    import torch
    from datasets import Dataset
    from peft import LoraConfig, prepare_model_for_kbit_training
    from transformers import AutoModelForCausalLM, AutoTokenizer, BitsAndBytesConfig
    from trl import SFTConfig, SFTTrainer

    if not torch.cuda.is_available():
        print("Error: CUDA GPU not detected. Run with `colab run --gpu A100 ...`")
        sys.exit(1)

    vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
    print(f"GPU: {torch.cuda.get_device_name(0)} ({vram_gb:.1f} GB VRAM)")
    if vram_gb < 22:
        print("Warning: < 22 GB VRAM detected. Inkling-2-Mini (26.4B MoE) requires an L4 (24GB), A100 (40/80GB), or H100.")

    bnb_config = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=torch.bfloat16,
    )

    print(f"Loading {args.model} in 4-bit NF4 QLoRA...")
    tokenizer = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token

    model = AutoModelForCausalLM.from_pretrained(
        args.model,
        quantization_config=bnb_config,
        device_map="auto",
        torch_dtype=torch.bfloat16,
        trust_remote_code=True,
    )
    model.config.use_cache = False
    model = prepare_model_for_kbit_training(model, use_gradient_checkpointing=True)

    lora_config = LoraConfig(
        r=args.lora_r,
        lora_alpha=args.lora_r * 2,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM",
        target_modules=["q_proj", "k_proj", "v_proj", "o_proj"],
    )

    ds = Dataset.from_list(rows)

    os.makedirs(args.output_dir, exist_ok=True)
    sft_config = SFTConfig(
        output_dir=args.output_dir,
        num_train_epochs=1 if args.dry_run else args.epochs,
        max_steps=1 if args.dry_run else -1,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=1 if args.dry_run else args.grad_accum,
        learning_rate=args.lr,
        lr_scheduler_type="cosine",
        warmup_ratio=0.08,
        bf16=True,
        gradient_checkpointing=True,
        gradient_checkpointing_kwargs={"use_reentrant": False},
        logging_steps=1 if args.dry_run else 10,
        save_strategy="steps",
        save_steps=args.save_steps,
        save_total_limit=3,
        max_length=args.max_seq_len,
        optim="paged_adamw_8bit",
        report_to="none",
    )

    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=ds,
        peft_config=lora_config,
        args=sft_config,
    )

    print("Starting SFT training..." + (" [DRY RUN: 1 step]" if args.dry_run else ""))
    trainer.train()

    final_dir = os.path.join(args.output_dir, "final")
    trainer.save_model(final_dir)
    tokenizer.save_pretrained(final_dir)
    peak_gb = torch.cuda.max_memory_allocated() / (1024 ** 3)
    print(f"Done! Peak VRAM: {peak_gb:.2f} GB | LoRA adapter saved -> {final_dir}")


if __name__ == "__main__":
    main()
