"""
Option B — Serverless Modal L4 Daily Cron for Brain 2 (Inkling-2-Mini LoRA)
===========================================================================
Runs your fine-tuned `sft-adapter/final` automatically every NEPSE trading day
(Mon–Fri at 10:05 UTC = 3:50 PM NPT, 20 minutes before the GitHub Actions price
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

import base64
import os
import shutil
import subprocess
import tempfile
import time

import modal

REPO_SLUG = "abhilekhkoirala/NEPSE-Quant"
REPO_URL = f"https://github.com/{REPO_SLUG}.git"
VOL_PATH = "/vol"
ADAPTER_DIR = f"{VOL_PATH}/sft-adapter/final"

app = modal.App("nepse-quant-brain2")
vol = modal.Volume.from_name("nepse-inkling2-vol", create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    # build-essential: Triton/Unsloth compile small CUDA helpers at run time and need gcc
    .apt_install("git", "build-essential")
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


def _git_env(github_token: str = "") -> dict:
    """Environment for git. The token travels as a request header set through the
    environment, so it never appears in a URL, a command line, a log or .git/config."""
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    if github_token:
        basic = base64.b64encode(f"x-access-token:{github_token}".encode()).decode()
        env.update({
            "GIT_CONFIG_COUNT": "1",
            "GIT_CONFIG_KEY_0": "http.https://github.com/.extraheader",
            "GIT_CONFIG_VALUE_0": f"AUTHORIZATION: basic {basic}",
        })
    return env


def _run(cmd, cwd=None, check=True, env=None):
    print(f"+ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, cwd=cwd, check=check, env=env)


def _checkout_snapshot(dest: str, env: dict, repo_url: str = REPO_URL) -> bool:
    """Clone data-snapshot into dest. Returns False only when the branch does not
    exist; a network or GitHub error raises, so it is never mistaken for a new repo."""
    probe = _run(["git", "ls-remote", "--exit-code", "--heads", repo_url, "data-snapshot"], check=False, env=env)
    if probe.returncode == 2:
        return False
    probe.check_returncode()
    _run(["git", "clone", "--depth=1", "--branch", "data-snapshot", repo_url, dest], env=env)
    return True


def _publish_once(data_dir: str, env: dict, repo_url: str) -> None:
    with tempfile.TemporaryDirectory() as snap_tmp:
        # Start from the latest snapshot so price CSVs, fundamentals and paper_ledger stay untouched
        if not _checkout_snapshot(snap_tmp, env, repo_url):
            _run(["git", "init", "-b", "data-snapshot"], cwd=snap_tmp)
            _run(["git", "remote", "add", "origin", repo_url], cwd=snap_tmp)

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
        _run(["git", "push", "origin", "data-snapshot"], cwd=snap_tmp, env=env)
        print("[modal] Pushed updated Brain 2 features to origin/data-snapshot!", flush=True)


def _publish_features_to_snapshot(data_dir: str, github_token: str, repo_url: str = REPO_URL, attempts: int = 3) -> None:
    """Update the Brain 2 files on origin/data-snapshot. GitHub Actions replaces that
    branch too, so a rejected push starts again from the newest snapshot."""
    env = _git_env(github_token)
    for attempt in range(1, attempts + 1):
        try:
            return _publish_once(data_dir, env, repo_url)
        except subprocess.CalledProcessError as exc:
            if attempt == attempts:
                raise
            print(f"[modal] Publish attempt {attempt} failed (git exit {exc.returncode}), retrying.", flush=True)
            time.sleep(5 * attempt)


@app.function(
    image=image,
    gpu="L4",
    timeout=1800,
    volumes={VOL_PATH: vol},
    secrets=[modal.Secret.from_name("nepse-quant-github")],
    schedule=modal.Cron("5 10 * * 1-5"),  # Mon–Fri 10:05 UTC = 15:50 NPT
)
def run_daily_brain2(no_cache: bool = False, max_announcements: int = 0):
    adapter_cfg = os.path.join(ADAPTER_DIR, "adapter_config.json")
    if not os.path.exists(adapter_cfg):
        raise FileNotFoundError(
            f"Adapter not found at {ADAPTER_DIR}. Upload it once with: "
            "modal volume put nepse-inkling2-vol /local/path/to/sft-adapter/final /sft-adapter/final"
        )

    token = (os.environ.get("GITHUB_TOKEN") or "").strip()
    git_env = _git_env(token)

    with tempfile.TemporaryDirectory() as work_dir:
        repo_dir = os.path.join(work_dir, "NEPSE-Quant")
        _run(["git", "clone", "--depth=1", REPO_URL, repo_dir], env=git_env)
        data_dir = os.path.join(repo_dir, "backend", "data")
        os.makedirs(data_dir, exist_ok=True)

        # Seed nepse_sectors.csv + prior nepse_filing_features.json (for incremental cache!) from data-snapshot
        snap_dir = os.path.join(work_dir, "snap")
        if _checkout_snapshot(snap_dir, git_env):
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

        try:
            _run(cmd, cwd=repo_dir)
        finally:
            # Keep the downloaded model weights even when the run fails, so a retry boots fast
            vol.commit()

        if token:
            _publish_features_to_snapshot(data_dir, token)
        else:
            print("[modal] Warning: GITHUB_TOKEN not set in secret 'nepse-quant-github'; skipping git push.", flush=True)


@app.local_entrypoint()
def main(no_cache: bool = False, max_announcements: int = 0):
    run_daily_brain2.remote(no_cache=no_cache, max_announcements=max_announcements)
