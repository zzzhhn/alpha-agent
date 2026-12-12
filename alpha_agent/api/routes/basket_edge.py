"""GET /api/picks/edge — long-short basket edge across horizons.

For each horizon, select up to 90 stored signal dates whose exact forward XNYS
close has passed, before checking which prices exist. The gross close-to-close
spread compares the frozen top and bottom composite quintiles on dates with
complete sleeves. On those same dates, rank IC is Spearman correlation among
names with both closes available, and coverage distinguishes that sample from
the full ranked universe. Fewer than 10 usable dates yields null metrics.

This is a retrospective score diagnostic, not executable or beta-neutral P&L.

The cold path reads both signal histories, then joins prices for the bounded
sample. Results are memoized process-locally with a ~600s TTL.
"""
from __future__ import annotations

import asyncio
import math
import time
from datetime import UTC, date, datetime
from typing import Any

import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from alpha_agent.api.dependencies import get_db_pool
from alpha_agent.api.diagnostics import record_failure
from alpha_agent.backtest.ic_engine import _spearman_rho
from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import _xnys_calendar, latest_completed_xnys_session

router = APIRouter(prefix="/api/picks", tags=["picks"])

# Horizons in trading days. 5d is the short-window signal alignment; 20d/60d
# probe whether the rank edge persists (decays / strengthens) over longer holds.
_HORIZONS: tuple[int, ...] = (5, 20, 60)
# Trailing window of as-of dates to aggregate per horizon. The DB rarely has
# this many for the fast table today, so it acts as an upper bound.
_WINDOW_DATES: int = 90
# Per-date universe-breadth floor: a cross-sectional IC / quintile split is
# meaningless on a handful of names.
_MIN_TICKERS_PER_DATE: int = 20
# Honesty floor: below this many usable dates the aggregate is statistically
# empty -> report insufficient rather than a noisy point estimate.
_MIN_DATES: int = 10
# Compatibility cutoff for the post-frozen-panel split (8fc3b3c). This uses the
# same retrospective sample; it is not independent validation of the fix.
_OOS_CUTOFF: date = date(2026, 7, 12)
# Quintile = top/bottom 20%.
_QUINTILE_FRAC: float = 0.2

_TTL_SECONDS: float = 600.0
# Deliberate process-local memo (not data mutation): keeps the heavy
# transpacific scan off the hot path. Each serverless instance keeps its own
# copy; a few-minute staleness is harmless (the metric tracks the daily cron).
_cache: dict[str, Any] = {"ts": None, "val": None}


# Retain the historic universe count across both tables; candidate dates come
# from stored signals even if the date turns out to have no usable scores.
_SIGNAL_HISTORY_SQL = """
SELECT ARRAY(
    SELECT date FROM daily_signals_fast
    UNION
    SELECT date FROM daily_signals_slow
) AS signal_dates,
(
    SELECT count(*) FROM (
        SELECT ticker FROM daily_signals_fast
        WHERE composite > '-Infinity'::double precision AND composite < 'Infinity'::double precision
        UNION
        SELECT ticker FROM daily_signals_slow
        WHERE composite_partial > '-Infinity'::double precision
          AND composite_partial < 'Infinity'::double precision
    ) u
) AS universe_n
"""

# Only read scores and prices for preselected sessions. Each signal source has
# one row per (ticker, date), with finite fast scores preferred over finite slow.
# The price joins use the (ticker, date) keys; missing closes retain the score.
_EDGE_SQL = """
WITH pairs AS (
    SELECT * FROM unnest($1::integer[], $2::date[], $3::date[]) AS p(horizon, date, exit_date)
), selected_days AS (
    SELECT DISTINCT date FROM pairs
), comp AS (
    SELECT DISTINCT ON (ticker, date)
        ticker, date, composite
    FROM (
        SELECT ticker, date, composite, 1 AS pri
        FROM daily_signals_fast JOIN selected_days USING (date)
        WHERE composite > '-Infinity'::double precision AND composite < 'Infinity'::double precision
        UNION ALL
        SELECT ticker, date, composite_partial AS composite, 0 AS pri
        FROM daily_signals_slow JOIN selected_days USING (date)
        WHERE composite_partial > '-Infinity'::double precision
          AND composite_partial < 'Infinity'::double precision
    ) u
    ORDER BY ticker, date, pri DESC
)
SELECT p.horizon, p.date, p.exit_date, c.ticker, c.composite,
       entry_price.close AS entry_close, exit_price.close AS exit_close
FROM pairs p
LEFT JOIN comp c ON c.date = p.date
LEFT JOIN daily_prices entry_price ON entry_price.ticker = c.ticker AND entry_price.date = p.date
LEFT JOIN daily_prices exit_price ON exit_price.ticker = c.ticker AND exit_price.date = p.exit_date
"""


class HorizonCoverage(BaseModel):
    selected_days: int
    # Over selected dates with enough ranked names to form the baskets.
    missing_tail_days: int
    tied_boundary_days: int
    # Over evaluated dates only. IC can be conditional on observed returns.
    ranked_stock_days: int
    ic_observed_stock_days: int
    ic_days: int = 0
    ic_post_cutoff_days: int = 0


class HorizonEdge(BaseModel):
    horizon: int
    mean_ic: float | None
    ic_ir: float | None
    # Mean forward return of the top composite quintile, averaged per date.
    # This is the long sleeve itself, kept separate from the long-short spread.
    long_mean_return: float | None
    # Mean forward return of the bottom composite quintile, averaged per date.
    # A negative value is favorable for the short sleeve.
    short_mean_return: float | None
    long_short_spread: float | None
    n_days: int
    insufficient: bool
    # Reserved for backwards compatibility; no inference on overlapping labels.
    ic_t_stat: float | None = None      # Newey-West t-stat of mean IC
    ic_t_gt2: bool | None = None        # |t| > 2.0 (conventional significance)
    ic_t_gt3: bool | None = None        # |t| > 3.0 (Harvey-Liu-Zhu multiple-testing)
    # Out-of-sample (post frozen-panel-fix) split — accrues forward from 2026-07-12
    oos_mean_ic: float | None = None
    oos_long_short_spread: float | None = None
    oos_n_days: int = 0
    oos_insufficient: bool = True
    coverage: HorizonCoverage | None = None


class BasketEdgeResponse(BaseModel):
    as_of: str
    universe_n: int
    horizons: list[HorizonEdge]


def _clean(v: float | None) -> float | None:
    """NaN/Inf/None -> None. JSON can't carry IEEE non-finite values, and a
    degenerate per-date IC (constant composite) yields NaN from numpy."""
    if v is None:
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if math.isnan(f) or math.isinf(f):
        return None
    return f


def _horizon_from_rows(horizon: int, rows: list[Any]) -> HorizonEdge:
    """Aggregate preselected dates without dropping any scores before ranking."""
    by_date: dict[date, dict[str, tuple[float, float | None]]] = {}
    for r in rows:
        members = by_date.setdefault(r["date"], {})
        ticker = r["ticker"]
        comp = _clean(r["composite"])
        if ticker is None or comp is None:
            continue
        entry, exit_ = _clean(r["entry_close"]), _clean(r["exit_close"])
        ret = (
            _clean(exit_ / entry - 1)
            if entry is not None and entry > 0 and exit_ is not None and exit_ >= 0
            and valid_research_symbol(ticker, r.get("exit_date") or r["date"])
            else None
        )
        members[ticker] = comp, ret

    per_ic: list[float] = []
    per_long: list[float] = []
    per_short: list[float] = []
    per_spread: list[float] = []
    per_ic_oos: list[float] = []
    per_spread_oos: list[float] = []
    coverage = HorizonCoverage(
        selected_days=len(by_date), missing_tail_days=0, tied_boundary_days=0,
        ranked_stock_days=0, ic_observed_stock_days=0,
    )
    for d, members in sorted(by_date.items()):
        if len(members) < _MIN_TICKERS_PER_DATE:
            continue
        # Use one total order for equal-size, disjoint tails. At a score tie,
        # ticker ascending breaks the tie in that order, independent of prices.
        ranked = sorted(members, key=lambda ticker: (-members[ticker][0], ticker))
        k = int(len(ranked) * _QUINTILE_FRAC)
        top, bottom = ranked[:k], ranked[-k:]
        if (members[ranked[k - 1]][0] == members[ranked[k]][0]
                or members[ranked[-k - 1]][0] == members[ranked[-k]][0]):
            coverage.tied_boundary_days += 1
        observed = {ticker: ret for ticker in ranked if (ret := members[ticker][1]) is not None}
        if any(ticker not in observed for ticker in (*top, *bottom)):
            coverage.missing_tail_days += 1
            continue
        long_return = float(np.mean([observed[ticker] for ticker in top]))
        short_return = float(np.mean([observed[ticker] for ticker in bottom]))
        spread = long_return - short_return
        if not math.isfinite(spread):
            continue
        coverage.ranked_stock_days += len(ranked)
        coverage.ic_observed_stock_days += len(observed)
        per_long.append(long_return)
        per_short.append(short_return)
        per_spread.append(spread)
        if d >= _OOS_CUTOFF:
            per_spread_oos.append(spread)
        # A flat day still pays zero. It cannot identify a rank correlation.
        if len(observed) >= _MIN_TICKERS_PER_DATE:
            ic = _clean(_spearman_rho(
                [members[ticker][0] for ticker in observed], list(observed.values()),
            ))
            if ic is not None:
                per_ic.append(ic)
                if d >= _OOS_CUTOFF:
                    per_ic_oos.append(ic)

    coverage.ic_days = len(per_ic)
    coverage.ic_post_cutoff_days = len(per_ic_oos)
    n_days, oos_n = len(per_spread), len(per_spread_oos)
    if n_days < _MIN_DATES:
        # Honest insufficient: report the real count, null the metrics.
        return HorizonEdge(
            horizon=horizon,
            mean_ic=None,
            ic_ir=None,
            long_mean_return=None,
            short_mean_return=None,
            long_short_spread=None,
            n_days=n_days,
            insufficient=True,
            oos_n_days=oos_n,
            oos_insufficient=True,
            coverage=coverage,
        )

    mean_ic = float(np.mean(per_ic)) if len(per_ic) >= _MIN_DATES else None
    # ic_ir = mean_ic / std(per-date ICs); null when < 2 dates or zero spread.
    ic_std = float(np.std(per_ic, ddof=1)) if mean_ic is not None else 0.
    ic_ir = mean_ic / ic_std if mean_ic is not None and ic_std > 1e-12 else None
    # A rolling 60-session return can share 59 sessions with its neighbour.
    # Neither compacting missing dates nor flooring a zero SE justifies a t-test.
    mean_spread = float(np.mean(per_spread))
    mean_long = float(np.mean(per_long))
    mean_short = float(np.mean(per_short))

    oos_ic = float(np.mean(per_ic_oos)) if len(per_ic_oos) >= _MIN_DATES else None
    oos_spread = float(np.mean(per_spread_oos)) if oos_n >= _MIN_DATES else None

    return HorizonEdge(
        horizon=horizon,
        mean_ic=_clean(mean_ic),
        ic_ir=_clean(ic_ir),
        long_mean_return=_clean(mean_long),
        short_mean_return=_clean(mean_short),
        long_short_spread=_clean(mean_spread),
        n_days=n_days,
        insufficient=False,
        oos_mean_ic=_clean(oos_ic),
        oos_long_short_spread=_clean(oos_spread),
        oos_n_days=oos_n,
        oos_insufficient=oos_n < _MIN_DATES,
        coverage=coverage,
    )


def _mature_pairs(signal_dates: list[date], as_of: datetime) -> list[tuple[int, date, date]]:
    """Select latest stored signal days for each horizon regardless of labels."""
    if not signal_dates:
        return []
    calendar = _xnys_calendar()
    closed = latest_completed_xnys_session(as_of)
    sessions = list(calendar.sessions_in_range(calendar.first_session, closed).date)
    indices = {day: i for i, day in enumerate(sessions)}
    signal_indices = sorted({indices[day] for day in signal_dates if day in indices})
    pairs: list[tuple[int, date, date]] = []
    for h in _HORIZONS:
        mature = [i for i in signal_indices if i + h < len(sessions)]
        pairs.extend((h, sessions[i], sessions[i + h]) for i in mature[-_WINDOW_DATES:])
    return pairs


async def _compute_edge(*, as_of: datetime | None = None) -> BasketEdgeResponse:
    now = as_of or datetime.now(UTC)
    pool = await get_db_pool()
    history = await pool.fetchrow(_SIGNAL_HISTORY_SQL)
    pairs = _mature_pairs(history["signal_dates"], now)
    by_horizon: dict[int, list[Any]] = {h: [] for h in _HORIZONS}
    if pairs:
        # Parallel arrays of exact keys, bounded to horizons × window dates.
        rows = await pool.fetch(_EDGE_SQL, *zip(*pairs, strict=True))
        for row in rows:
            by_horizon[row["horizon"]].append(row)
    return BasketEdgeResponse(
        as_of=now.isoformat(),
        universe_n=history["universe_n"],
        horizons=[_horizon_from_rows(h, rows) for h, rows in by_horizon.items()],
    )


async def _refresh_edge():
    try:
        result = await _compute_edge()
        _cache.update(val=result, ts=time.monotonic())
        return result
    finally:
        _cache.pop("pending", None)


@router.get("/edge", response_model=BasketEdgeResponse)
async def picks_edge() -> BasketEdgeResponse:
    """Long-short basket edge (rank-IC + quintile spread) per horizon.

    Pure read, no auth (same as /api/picks/lean). Memoized ~600s process-local.
    """
    now = time.monotonic()
    cached = _cache["val"]
    cached_ts = _cache["ts"]
    if cached is not None and cached_ts is not None:
        if (now - cached_ts) < _TTL_SECONDS:
            return cached  # type: ignore[return-value]

    try:
        # Deliberately one public, parameter-free result per worker. Never
        # share private account reads or cancel other waiters on disconnect.
        if not _cache.get("pending"):
            _cache["pending"] = asyncio.create_task(_refresh_edge())
        return await asyncio.shield(_cache["pending"])
    except Exception as exc:
        code = "PICKS_EDGE_UNAVAILABLE"
        raise HTTPException(
            status_code=500,
            detail={"code": code, "reference": record_failure(code, exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc
