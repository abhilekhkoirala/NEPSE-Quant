#!/usr/bin/env python3
"""Print what a run of daily-nepse-data.yml should do: full, before-open or skip.

GitHub can start scheduled runs hours late (7.5 hours on 2026-12-31), so the
before-open run is scheduled many times overnight. The first start that lands
between 07:00 and the 11:00 open in Nepal does the work and the rest skip. A
finished before-open run leaves a filings_history file named with its Nepal time.

Usage: run_mode.py <cron that fired> <mode input> < list of filings_history paths
"""

import os
import re
import sys
from datetime import datetime, timedelta, timezone

FULL_CRON = "25 10 * * 1-5"
NPT = timezone(timedelta(hours=5, minutes=45))
WINDOW = ("070000", "110000")


def run_mode(schedule: str, mode_input: str, history_files: list, now: datetime) -> str:
    if not schedule:  # started by hand
        return "before-open" if mode_input == "before-open" else "full"
    if schedule == FULL_CRON:
        return "full"
    npt = now.astimezone(NPT)
    start, end = WINDOW
    if npt.weekday() > 4 or not start <= npt.strftime("%H%M%S") < end:
        return "skip"
    today = npt.strftime("%Y-%m-%d")
    for path in history_files:
        m = re.fullmatch(r"(\d{4}-\d{2}-\d{2})_(\d{6})\.json", os.path.basename(path.strip()))
        if m and m.group(1) == today and m.group(2) >= start:
            return "skip"
    return "before-open"


if __name__ == "__main__":
    print(run_mode(sys.argv[1], sys.argv[2], sys.stdin.read().splitlines(), datetime.now(timezone.utc)))
