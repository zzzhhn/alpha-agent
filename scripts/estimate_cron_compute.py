"""Reproduce the DB idle-tail scenario from the checked-in Vercel clocks.

Run from repo root: python -m scripts.estimate_cron_compute START_UTC END_UTC
Assume every admitted clock makes one instant connection on a 0.25 CU endpoint.
This is NOT measured usage: it omits runtimes, caching, interactive traffic,
GitHub, previews, and late delivery; assumes even optional clocks are enabled.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

from alpha_agent.paper.market_clock import as_utc
from alpha_agent.scheduling.compute_budget import policy, skip_reason


def _values(field, low, high):
    result = set()
    for item in field.split(","):
        span, _, step = item.partition("/")
        if span == "*":
            a, b = low, high
        else:
            a, _, end = span.partition("-")
            a, b = int(a), int(end or a)
        if not low <= a <= b <= high:
            raise ValueError(field)
        result.update(range(a, b + 1, int(step or 1)))
    return sorted(result)


def clocks(start, end):
    """Expand only the five-field UTC subset used in this project."""
    data = json.loads((Path(__file__).resolve().parents[1] / "vercel.json").read_text())
    for entry in data["crons"]:
        m, h, dom, month, dow = entry["schedule"].split()
        if dom != "*" and dow != "*":
            raise ValueError("Ambiguous day fields")
        day = start.replace(hour=0, minute=0, second=0, microsecond=0)
        while day < end:
            if (day.isoweekday() % 7 in _values(dow, 0, 6)
                    and day.month in _values(month, 1, 12) and day.day in _values(dom, 1, 31)):
                for hour in _values(h, 0, 23):
                    for minute in _values(m, 0, 59):
                        at = day.replace(hour=hour, minute=minute)
                        if start <= at < end:
                            yield at, entry["path"].removeprefix("/api/cron/")
            day += timedelta(days=1)


def estimate(events, end, mode, tail=300):
    until = None
    seconds = 0
    counts = Counter()
    for at, name in sorted(events):
        if skip_reason(name, at, mode if mode != "auto" else policy(at)):
            continue
        counts[name] += 1
        finish = min(at + timedelta(seconds=tail), end)
        seconds += (finish - max(at, until or at)).total_seconds()
        until = finish
    return {"requests": counts.total(), "minutes": seconds / 60, "cu_hours": round(seconds / 14400, 4),
            "jobs": dict(sorted(counts.items()))}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("start", type=datetime.fromisoformat)
    parser.add_argument("end", type=datetime.fromisoformat)
    args = parser.parse_args()
    start, end = as_utc(args.start), as_utc(args.end)
    if not start < end <= start + timedelta(days=62):
        parser.error("expected a positive interval up to 62 days")
    events = list(clocks(start, end))
    for name in ("legacy", "standard", "auto"):
        print(name, json.dumps(estimate(events, end, name)))
