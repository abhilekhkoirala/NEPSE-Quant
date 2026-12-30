#!/usr/bin/env python3
"""Pick the best Brain 2 features file for the daily snapshot.

Candidates are the local file, any --candidate file (the copy now on the
data-snapshot branch, which Modal may have just updated) and BRAIN2_FEATURES_URL.
Inkling-2 extractions beat the rule-based parser. If the newest Inkling-2 file is
more than LLM_MAX_LAG_DAYS old, Modal/Colab has stopped running, and --fallback
then runs the rule-based parser so catalysts do not freeze.
"""

import argparse
import json
import os
import subprocess
import sys
import urllib.request
from datetime import datetime, timedelta, timezone

# Keep in step with LLM_FEATURES_MAX_LAG_MS in backend/src/services/dataService.js
LLM_MAX_LAG_DAYS = 7
FEATURES = "nepse_filing_features.json"
EXTRACTOR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "backend", "ml", "extract_features.py")


def is_usable(feat) -> bool:
    return isinstance(feat, dict) and bool(feat.get("nrbMacro")) and extracted_at(feat) is not None


def is_inkling(feat: dict) -> bool:
    counts = feat.get("extractor_counts") or {}
    return str(feat.get("extractor_mode") or "").lower().startswith("inkling-2") or int(counts.get("inkling_2") or 0) > 0


def extracted_at(feat: dict):
    try:
        ts = datetime.fromisoformat(str(feat.get("extracted_at") or ""))
    except ValueError:
        return None
    return ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)


def is_current_inkling(feat: dict, now: datetime) -> bool:
    return is_inkling(feat) and now - extracted_at(feat) <= timedelta(days=LLM_MAX_LAG_DAYS)


def pick_best(candidates: list, now: datetime):
    """Newest current Inkling-2 file, else the newest file of any kind."""
    usable = [c for c in candidates if is_usable(c)]
    return max(usable, key=lambda c: (is_current_inkling(c, now), extracted_at(c)), default=None)


def read_json(path: str):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def fetch_json(url: str):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "NEPSE-Quant-Actions/1.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as exc:
        print(f"Warning: could not fetch BRAIN2_FEATURES_URL: {type(exc).__name__}")
        return None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", default="backend/data")
    parser.add_argument("--candidate", action="append", default=[], help="another features file to consider")
    parser.add_argument("--fallback", action="store_true", help="run the rule-based parser when no current Inkling-2 file exists")
    args = parser.parse_args()

    path = os.path.join(args.data_dir, FEATURES)
    local = read_json(path)
    candidates = [local] + [read_json(p) for p in args.candidate]
    url = (os.environ.get("BRAIN2_FEATURES_URL") or "").strip()
    if url:
        candidates.append(fetch_json(url))

    now = datetime.now(timezone.utc)
    best = pick_best(candidates, now)
    if best is not None and best != local:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(best, f, ensure_ascii=False, indent=2)
    if best is not None:
        print(f"Using features extracted_at={best.get('extracted_at')} mode={best.get('extractor_mode')}")

    if args.fallback and not (best is not None and is_current_inkling(best, now)):
        print(f"No Inkling-2 features from the last {LLM_MAX_LAG_DAYS} days, running the rule-based parser.")
        subprocess.run([sys.executable, os.path.abspath(EXTRACTOR)], cwd=args.data_dir, check=True)


if __name__ == "__main__":
    main()
