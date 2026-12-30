"""
Option B — Serverless Modal L4 Daily Cron for Brain 2 (Inkling-2-Mini LoRA)
===========================================================================
Runs your fine-tuned `sft-adapter/final` automatically every NEPSE trading day
(Sun–Thu at 10:20 UTC = 4:05 PM NPT, 5 minutes before the GitHub Actions price
& paper-ledger workflow) on a serverless NVIDIA L4 GPU (~2–3 min/day with
incremental caching ≈ $0.90/month out of Modal's $30/month free credits).

One-time setup (3 commands):
  1. pip install modal && modal setup
  2. modal secret create nepse-quant-github GITHUB_TOKEN=<fine_grained_pat_for_NEPSE-Quant>
  3. Upload your trained `sft-adapter/final` directory from Drive to the Modal Volume:
       modal volume put nepse-inkling2-vol /local/path/to/sft-adapter/final /sft-adapter/final
  4. Deploy the daily schedule:
       modal deploy backend/ml/modal_daily_brain2.py

Manual on-demand run:
  modal run backend/ml/modal_daily_brain2.py
"""

import os
import shutil
import subprocess
import tempfile

import modal

REPO_SLUG = "abhilekhkoirala/NEPSE-Quant"
REPO_URL = f"https://github.com/{REPO_SLUG}.git"
VOL_PATH = "/vol"
ADAPTER_DIR = f"{VOL_PATH}/sft-adapter/final"

app = modal.App("nepse-quant-brain2")
vol = modal.Volume.from_name("nepse-inkling2-vol", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git")
    .pip_install(
        "unsloth>=2026.12.16",
        "trl>=0.15.0",
        "peft>=0.15.0",
        "bitsandbytes",
        "pypdf",
        "requests",
        "beautifulsoup4",
    )
    .run_commands(
        'pip install --no-deps --upgrade "transformers>=5.24.0,<6.0.0"',
        'pip install --upgrade "huggingface-hub<3.0,>=2.4.0" "kernels<0.20,>=0.19.1"',
    )
    .env(
        {
            "HF_HOME": f"{VOL_PATH}/hf_cache",
            "UNSLOTH_NF4_HYBRID_EXPERTS_ONLY": "1",
        }
    )
)


def _run(cmd, cwd=None, check=True, env=None):
    print(f"+ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, cwd=cwd, check=check, env=env)


def _publish_features_to_snapshot(data_dir: str, github_token: str) -> None:
    """Safely update nepse_filing_features.json on origin/data-snapshot without clobbering price CSVs."""
    authed_url = f"https://x-access-token:{github_token}@github.com/{REPO_SLUG}.git"
    with tempfile.TemporaryDirectory() as snap_tmp:
        # Fetch latest data-snapshot so price CSVs, fundamentals, and paper_ledger stay untouched
        clone = subprocess.run(
            ["git", "clone", "--depth=1", "--branch", "data-snapshot", authed_url, snap_tmp],
            check=False,
        )
        if clone.returncode != 0:
            _run(["git", "init", "-b", "data-snapshot"], cwd=snap_tmp)
            _run(["git", "remote", "add", "origin", authed_url], cwd=snap_tmp)

        target_data = os.path.join(snap_tmp, "data")
        os.makedirs(target_data, exist_ok=True)
        for fname in ("nepse_filing_features.json", "nepse_filings_raw.json"):
            src = os.path.join(data_dir, fname)
            if os.path.exists(src):
                shutil.copy2(src, os.path.join(target_data, fname))

        src_hist = os.path.join(data_dir, "filings_history")
        if os.path.isdir(src_hist):
            dst_hist = os.path.join(target_data, "filings_history")
            os.makedirs(dst_hist, exist_ok=True)
            for fn in sorted(os.listdir(src_hist))[-60:]:
                if fn.endswith(".json"):
                    shutil.copy2(os.path.join(src_hist, fn), os.path.join(dst_hist, fn))

        _run(["git", "config", "user.name", "nepse-quant-modal[bot]"], cwd=snap_tmp)
        _run(["git", "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"], cwd=snap_tmp)
        _run(["git", "add", "data"], cwd=snap_tmp)
        diff = subprocess.run(["git", "diff", "--cached", "--quiet"], cwd=snap_tmp, check=False)
        if diff.returncode == 0:
            print("[modal] No changes to nepse_filing_features.json — skipping push.", flush=True)
            return
        _run(["git", "commit", "-m", "chore(brain2): daily Modal L4 Inkling-2 extraction"], cwd=snap_tmp)
        _run(["git", "push", "origin", "data-snapshot"], cwd=snap_tmp)
        print("[modal] Pushed updated Brain 2 features to origin/data-snapshot!", flush=True)


@app.function(
    image=image,
    gpu="L4",
    timeout=1800,
    volumes={VOL_PATH: vol},
    secrets=[modal.Secret.from_name("nepse-quant-github")],
    schedule=modal.Cron("20 10 * * 0-4"),  # Sun–Thu 10:20 UTC = 16:05 NPT
)
def run_daily_brain2(no_cache: bool = False, max_announcements: int = 0):
    adapter_cfg = os.path.join(ADAPTER_DIR, "adapter_config.json")
    if not os.path.exists(adapter_cfg):
        raise FileNotFoundError(
            f"Adapter not found at {ADAPTER_DIR}. Upload it once with: "
            "modal volume put nepse-inkling2-vol /local/path/to/sft-adapter/final /sft-adapter/final"
        )

    with tempfile.TemporaryDirectory() as work_dir:
        repo_dir = os.path.join(work_dir, "NEPSE-Quant")
        _run(["git", "clone", "--depth=1", REPO_URL, repo_dir])
        data_dir = os.path.join(repo_dir, "backend", "data")
        os.makedirs(data_dir, exist_ok=True)

        # Seed nepse_sectors.csv + prior nepse_filing_features.json (for incremental cache!) from data-snapshot
        snap_dir = os.path.join(work_dir, "snap")
        res = subprocess.run(
            ["git", "clone", "--depth=1", "--branch", "data-snapshot", REPO_URL, snap_dir],
            check=False,
        )
        if res.returncode == 0:
            snap_data = os.path.join(snap_dir, "data")
            for fname in ("nepse_sectors.csv", "nepse_filing_features.json", "nepse_filings_raw.json"):
                src = os.path.join(snap_data, fname)
                if os.path.exists(src):
                    shutil.copy2(src, os.path.join(data_dir, fname))

        cmd = [
            "python3",
            os.path.join(repo_dir, "backend", "ml", "colab_run_daily_inference.py"),
            "--data-dir", data_dir,
            "--adapter-dir", ADAPTER_DIR,
            "--drive-out", "",
        ]
        prior_cache = os.path.join(data_dir, "nepse_filing_features.json")
        if os.path.exists(prior_cache) and not no_cache:
            cmd += ["--cache-from", prior_cache]
        if no_cache:
            cmd.append("--no-cache")
        if max_announcements > 0:
            cmd += ["--max-announcements", str(max_announcements)]

        _run(cmd, cwd=repo_dir)

        # Persist HF weight cache on the Modal Volume so subsequent runs boot fast
        vol.commit()

        token = (os.environ.get("GITHUB_TOKEN") or "").strip()
        if token:
            _publish_features_to_snapshot(data_dir, token)
        else:
            print("[modal] Warning: GITHUB_TOKEN not set in secret 'nepse-quant-github'; skipping git push.", flush=True)


@app.local_entrypoint()
def main(no_cache: bool = False, max_announcements: int = 0):
    run_daily_brain2.remote(no_cache=no_cache, max_announcements=max_announcements)
