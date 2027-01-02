#!/usr/bin/env python3
"""Print what a run of daily-nepse-data.yml should do: full, before-open or skip.

GitHub can start scheduled runs hours late (7.5 hours on 2026-12-31), so the
workflow is scheduled every hour and the Nepal time at the actual start decides:

  07:00-11:00  before-open, once per weekday
  16:05-07:00  full, until that session's close is saved (at most MAX_FULL_TRIES
               times, because on a public holiday no new close ever appears)
  otherwise    skip

Prices scraped while the market is open would be saved as that day's close, so a
full run is refused from 10:30 to 16:05 on weekdays, also when started by hand.

Usage:
  run_mode.py <event name> <mode input> <last saved price date> < filings_history paths
  run_mode.py --check-prices-final    exits 1 while a scrape could catch an unfinished price
"""

import os
import re
import sys
from datetime import datetime, timedelta, timezone

NPT = timezone(timedelta(hours=5, minutes=45))
MORNING = "070000"
NO_PRICES_FROM = "103000"  # leaves a slow scrape time to end before the open
OPEN = "110000"
CLOSE_READY = "160500"  # 65 minutes after the close
MAX_FULL_TRIES = 3


def prices_are_final(now: datetime) -> bool:
    npt = now.astimezone(NPT)
    return npt.weekday() > 4 or not NO_PRICES_FROM <= npt.strftime("%H%M%S") < CLOSE_READY


def history_times(paths: list) -> list:
    """Nepal start time of each archived scrape, as 'YYYY-MM-DD_HHMMSS'."""
    names = (os.path.basename(p.strip()) for p in paths)
    return [n[:-5] for n in names if re.fullmatch(r"\d{4}-\d{2}-\d{2}_\d{6}\.json", n)]


def run_mode(event: str, mode_input: str, last_price_date: str, history_files: list, now: datetime) -> str:
    if event == "workflow_dispatch":
        if mode_input == "before-open":
            return "before-open"
        return "full" if prices_are_final(now) else "skip"

    npt = now.astimezone(NPT)
    clock = npt.strftime("%H%M%S")
    done = history_times(history_files)

    if MORNING <= clock < OPEN:
        start, end = f"{npt:%Y-%m-%d}_{MORNING}", f"{npt:%Y-%m-%d}_{CLOSE_READY}"
        return "skip" if npt.weekday() > 4 or any(start <= t < end for t in done) else "before-open"

    if OPEN <= clock < CLOSE_READY:
        return "skip"
    # After midnight this is still the previous day's session
    session = npt if clock >= CLOSE_READY else npt - timedelta(days=1)
    if session.weekday() > 4 or last_price_date >= f"{session:%Y-%m-%d}":
        return "skip"
    start, end = f"{session:%Y-%m-%d}_{CLOSE_READY}", f"{session + timedelta(days=1):%Y-%m-%d}_{MORNING}"
    return "skip" if sum(start <= t < end for t in done) >= MAX_FULL_TRIES else "full"


if __name__ == "__main__":
    now = datetime.now(timezone.utc)
    if sys.argv[1:] == ["--check-prices-final"]:
        if not prices_are_final(now):
            print("::error::The market may be open, so prices are not final. Keeping the previous prices.")
            sys.exit(1)
        sys.exit(0)
    event, mode_input, last_price_date = sys.argv[1:4]
    mode = run_mode(event, mode_input, last_price_date, sys.stdin.read().splitlines(), now)
    if event == "workflow_dispatch" and mode == "skip":
        print("::warning::A full run can't start from 10:30 to 16:05 Nepal time: prices are not final yet.", file=sys.stderr)
    print(mode)
