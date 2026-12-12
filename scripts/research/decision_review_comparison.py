"""Paired, local-only diagnostic of daily labels, NOT historical live recommendations.

Run `python -m scripts.research.decision_review_comparison`. Optional comparison
with the old scorer is performed by passing a callable to replay(), never by
fetching or executing code from git. No DB, stored credentials or network.
"""
from __future__ import annotations

import argparse
import json
from collections import Counter
from dataclasses import asdict
from datetime import UTC, date, datetime, timedelta
from math import isfinite
from statistics import fmean, median
from unittest.mock import patch

from alpha_agent.backtest.scoreboard import compute_executable_scoreboard_from_rows
from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import xnys_close, xnys_sessions
from alpha_agent.research_eval.protocol import PROTOCOL


def fixed_inputs(block=PROTOCOL.historical_test):
    """Use the frozen block and its 12-1 lookback; model publication, not prices."""
    from alpha_agent.factor_engine import factor_backtest as loader

    with patch.object(loader, "PARQUET_PATH", loader.PARQUET_V3_PATH):
        panel = loader._load_panel.__wrapped__()
    days = [date.fromisoformat(str(d)[:10]) for d in panel.dates]
    observed = [d for d in days if block.start <= d <= block.end]
    if observed != list(xnys_sessions(block.start, block.end)):
        raise ValueError("The fixed block must be complete")
    spy = panel.benchmark_alts["SPY"]
    runs, snapshots, prices = [], [], []
    for i, day in enumerate(days):
        if day not in observed:
            continue
        if i < PROTOCOL.momentum_lookback_sessions:
            raise ValueError("not enough lookback")
        older = panel.close[i - PROTOCOL.momentum_lookback_sessions]
        recent = panel.close[i - PROTOCOL.momentum_skip_sessions]
        ranks = []
        for j, ticker in enumerate(panel.tickers):
            px = float(panel.close[i][j])
            if isfinite(px):
                prices.append(dict(ticker=ticker, date=day, close=px))
            if (panel.is_member[i][j] and valid_research_symbol(ticker, day)
                    and isfinite(older[j]) and isfinite(recent[j]) and min(older[j], recent[j]) > 0):
                ranks.append((ticker, float(recent[j] / older[j] - 1)))
        if isfinite(spy[i]):
            prices.append(dict(ticker="SPY", date=day, close=float(spy[i])))
        runs.append(dict(id=i, scheduled_for_date=day, status="complete",
                         run_type="daily_close", finished_at=xnys_close(day) + timedelta(hours=1)))
        for rank, (ticker, score) in enumerate(sorted(ranks, key=lambda p: (-p[1], p[0])), 1):
            snapshots.append(dict(run_id=i, ticker=ticker, rank=rank, composite_z=score,
                                  eligible=True, in_universe=True))
    return runs, snapshots, prices


def stress_fixture():
    """Apply the last ranked list to past moves; this is NOT a forward backtest."""
    from alpha_agent.api.plan_stress import WINDOW, paired_moves

    runs, snapshots, prices = fixed_inputs()
    days = [r["scheduled_for_date"] for r in runs[-(WINDOW + 1):]]
    leaders = [s["ticker"] for s in snapshots if s["run_id"] == runs[-1]["id"] and s["rank"] <= 20]
    if len(set(leaders)) != 20 or len(days) != WINDOW + 1:
        raise ValueError("Incomplete local sample")
    symbols = sorted({*leaders, "SPY"})
    matrix = {(p["ticker"], p["date"]): p["close"] for p in prices
              if p["date"] >= days[0] and p["ticker"] in symbols}
    return {"leaders": leaders, "history": paired_moves(symbols, days, matrix)}


def summarize(result):
    if result is None:
        return {"status": "unscored"}
    labels = [c.five_session for c in result.daily_coverage if getattr(c, "five_session", None)]
    moves = [label.long_net - label.spy_net for label in labels if label.status == "observed"]
    return {
        "included": result.days_evaluated, "excluded": result.excluded_days,
        "dropped": dict(Counter(getattr(c, "exclusion_reason", "legacy_unspecified")
                                for c in result.daily_coverage if not c.evaluated)),
        "long_gross": result.long_gross_cum, "long_net": result.long_net_cum,
        "spy_gross": result.spy_cum, "spy_net": getattr(result, "spy_net_cum", None),
        "continuous": asdict(result.continuous) if getattr(result, "continuous", None) else None,
        "overlapping_5d": {"status": dict(Counter(c.status for c in labels)),
                           "mean_excess_pp": 100 * fmean(moves) if len(moves) >= 3 else None,
                           "median_excess_pp": 100 * median(moves) if len(moves) >= 3 else None},
        "first_entry": result.first_entry_date, "last_exit": result.last_exit_date,
    }


def replay(previous=None):
    data = fixed_inputs()
    args = dict(days=len(data[0]), top_n=10, cost_bps=10)
    cutoff = datetime.combine(PROTOCOL.historical_test.end, datetime.max.time(), tzinfo=UTC)
    current = compute_executable_scoreboard_from_rows(*data, **args, as_of=cutoff)
    out = {
        "label": "synthetic_publication_real_prices_not_live_or_unseen",
        "factor": "12-1 momentum, daily, current membership flag on signal day",
        "terms": args, "after": summarize(current),
    }
    if previous is not None:
        # The old implementation had no as_of parameter. Both scorers receive
        # the very same rows, physically truncated at the block boundary.
        legacy = previous(*data, **args)
        out["before"] = summarize(legacy)
        def accepted(score):
            return {(c.snapshot_run_id, c.entry_date, c.exit_date)
                    for c in score.daily_coverage if c.evaluated} if score else set()
        before, after = accepted(legacy), accepted(current)
        out["matched_intervals"] = len(before & after)
        out["changed_intervals"] = len(before ^ after)
        if not before or before != after:
            raise ValueError("The scorers did not cover the same non-empty set of intervals")
    return out


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stress-fixture", action="store_true",
                        help="emit the price matrix for decision_review_stress.mjs")
    args = parser.parse_args()
    print(json.dumps(stress_fixture() if args.stress_fixture else replay(), indent=2, default=str, allow_nan=False))
