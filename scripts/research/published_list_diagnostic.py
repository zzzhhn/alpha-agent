"""An opt-in, read-only check of published daily lists. Emits aggregates only."""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from collections import Counter
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from pathlib import Path
from statistics import fmean, median

import asyncpg

from alpha_agent.backtest.scoreboard import (
    compute_executable_scoreboard_from_rows,
    load_published_inputs,
)
from alpha_agent.market_session import latest_completed_xnys_session, xnys_sessions
from scripts.research.paper_turnover_attribution import _dsn

WINDOW = 63
TOP_N = 10


async def read_public(conn, at: datetime):
    end = latest_completed_xnys_session(at)
    dates = xnys_sessions(end - timedelta(days=120), end)[-WINDOW:]
    async with conn.transaction(isolation="repeatable_read", readonly=True):
        rows = await load_published_inputs(
            conn, days=WINDOW, top_n=TOP_N, as_of=at, long_only=True, market_dates=dates,
        )
    return dates, rows


def describe(data, dates, at: datetime, cost: float):
    unscored = []
    sb = compute_executable_scoreboard_from_rows(
        *data, days=len(dates), top_n=TOP_N, as_of=at, cost_bps=cost, long_only=True,
        unscored_coverage=unscored,
    )
    coverage = sb.daily_coverage if sb else unscored
    labels = sorted([(row.entry_date, row.five_session) for row in coverage
                     if row.five_session and row.five_session.status == "observed"])
    diffs = [100 * (m.long_net - m.spy_net) for _, m in labels]
    summary = {
        "eligible": len(labels),
        "holds_with_large_endpoint_moves": sum(bool(m.review_moves) for _, m in labels),
        "coverage": dict(Counter(r.five_session.status for r in coverage if r.five_session)),
        "daily_coverage": dict(Counter(r.exclusion_reason or "observed" for r in coverage)),
        "cutoff_ties": sum(row.boundary_tie for row in coverage),
        "continuous": asdict(sb.continuous) if sb and sb.continuous else None,
    }
    if len(labels) >= 3:
        # Every fifth entry session: no overlapping positions within each phase.
        # The five phases share prices, so never treat them as independent tests.
        phases = [[gap for (d, _), gap in zip(labels, diffs, strict=True)
                   if dates.index(d) % 5 == phase] for phase in range(5)]
        summary["five_session"] = {
            "entry": labels[0][0], "last_exit": labels[-1][1].exit_date,
            "top_mean_pct": 100 * fmean(m.long_net for _, m in labels),
            "spy_mean_pct": 100 * fmean(m.spy_net for _, m in labels),
            "mean_pp": fmean(diffs), "median_pp": median(diffs), "worst_pp": min(diffs),
            "best_pp": max(diffs), "positive": sum(v > 0 for v in diffs),
            "positive_top": sum(m.long_net > 0 for _, m in labels),
            "positive_spy": sum(m.spy_net > 0 for _, m in labels),
            "positive_and_ahead": sum(m.long_net > 0 and m.long_net > m.spy_net for _, m in labels),
            # Full range over all leave-one-out means, not a confidence interval.
            "leave_one_out_mean_pp": {
                "min": (sum(diffs) - max(diffs)) / (len(diffs) - 1),
                "max": (sum(diffs) - min(diffs)) / (len(diffs) - 1),
            } if len(diffs) >= 4 else None,
            "phases": [{"n": len(p), "mean_pp": fmean(p) if len(p) >= 3 else None} for p in phases],
        }
    return summary


async def report(env_file):
    dsn = _dsn(env_file)
    if not dsn:
        raise ValueError("Missing DATABASE_URL")
    at = datetime.now(UTC)
    conn = await asyncpg.connect(dsn, timeout=8, command_timeout=8, statement_cache_size=0)
    try:
        dates, rows = await read_public(conn, at)
    finally:
        await conn.close()
    calendar = set(dates)
    published = {r["scheduled_for_date"] for r in rows[0]}
    if not published <= calendar or any(p["date"] not in calendar for p in rows[2]):
        raise ValueError("Public query exceeded the reporting calendar")
    return {
        "label": "retained_daily_close_unverified_adjustment_vintage_not_account_returns",
        "observed_at": at, "market_sessions": len(dates), "first": dates[0], "last": dates[-1],
        "published": len(published), "missing_market_dates": len(calendar - published),
        "last_published_market_date": max(published, default=None), "top_n": TOP_N,
        "per_side_bps": {bps: describe(rows, dates, at, bps) for bps in (10, 0, 25)},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, help="read only DATABASE_URL from this file")
    args = parser.parse_args()
    try:
        print(json.dumps(asyncio.run(report(args.env_file)), default=str, allow_nan=False))
    except Exception as exc:
        print(f"Public comparison unavailable ({type(exc).__name__}).", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
