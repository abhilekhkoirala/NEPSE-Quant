#!/usr/bin/env bash
# Publish the data folder as the single commit on the data-snapshot branch.
# Usage: publish_snapshot.sh <repo-url> <data-dir>
#
# External Brain 2 runs (e.g., Colab) may push to the same branch. The push only
# succeeds if the branch is still at the commit we looked at; otherwise take the
# newer Brain 2 features and try again.
set -euo pipefail

REPO_URL="$1"
DATA_DIR="$(cd "$2" && pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BRANCH=data-snapshot
FILES="nepse_prices.csv nepse_sectors.csv nepse_index.csv nepse_turnover.csv
  nepse_fundamentals.json nepse_news.json ipo_data.json
  nepse_filing_features.json nepse_filings_raw.json paper_ledger.json tbill_rates.json"

publish_once() {
  local snap seen
  snap="$(mktemp -d)"
  git init -q -b "$BRANCH" "$snap"
  git -C "$snap" remote add origin "$REPO_URL"
  git -C "$snap" config user.name "github-actions[bot]"
  git -C "$snap" config user.email "41898282+github-actions[bot]@users.noreply.github.com"

  seen="$(git -C "$snap" ls-remote --heads origin "refs/heads/$BRANCH" | cut -f1)" || return 1
  if [ -n "$seen" ]; then
    git -C "$snap" fetch -q --depth=1 origin "$BRANCH" || return 1
    seen="$(git -C "$snap" rev-parse FETCH_HEAD)"
    if git -C "$snap" show FETCH_HEAD:data/nepse_filing_features.json > "$snap/.latest.json" 2>/dev/null; then
      python3 "$SCRIPT_DIR/sync_filing_features.py" --data-dir "$DATA_DIR" --candidate "$snap/.latest.json" || return 1
    fi
    rm -f "$snap/.latest.json"
  fi

  mkdir -p "$snap/data"
  local f
  for f in $FILES; do
    if [ -f "$DATA_DIR/$f" ]; then cp "$DATA_DIR/$f" "$snap/data/$f"; fi
  done
  # Last 120 filings snapshots (60 trading days at two runs a day), by the date in their names: a git checkout resets file times
  if [ -d "$DATA_DIR/filings_history" ]; then
    mkdir -p "$snap/data/filings_history"
    find "$DATA_DIR/filings_history" -maxdepth 1 -name '*.json' | sort | tail -n 120 | while read -r f; do
      cp "$f" "$snap/data/filings_history/"
    done
  fi

  git -C "$snap" add data
  git -C "$snap" commit -q -m "chore(data): daily NEPSE snapshot $(date -u +'%Y-%m-%d %H:%M UTC')" || return 1
  git -C "$snap" push --force-with-lease="refs/heads/$BRANCH:$seen" origin "HEAD:refs/heads/$BRANCH"
}

for attempt in 1 2 3; do
  if publish_once; then exit 0; fi
  echo "Publish attempt $attempt failed." >&2
  [ "$attempt" -lt 3 ] && sleep "${RETRY_SECONDS:-5}"
done
exit 1
