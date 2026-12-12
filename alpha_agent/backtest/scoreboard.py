"""Portfolio-level picks scoreboard: the honest answer to "does the composite
have real signal?".

Per-stock NEXT-DAY direction (the consistency column) is the wrong yardstick for
a composite built from weeks-to-months signals: any daily cross-sectional factor
tops out near coin-flip there. The claim a factor framework actually makes is
CROSS-SECTIONAL: the names it ranks top should, as a BASKET, outperform the
universe average (and the names it ranks bottom should underperform). This module
reconstructs the top-K / bottom-K baskets from mutable fast/slow signal rows
before checking next-session returns. This retrospective diagnostic does not
establish when a signal was published or simulate its execution:

  - market   = equal-weight universe-average return (beat the market, not zero);
  - base_rate = fraction of positive stock-days. It is retained in the
    compatibility payload for existing consumers, but is not a product metric
    rendered by the picks UI.

2026-07-12 additions (display-only — does NOT change ranking/selection logic):
  - SPY benchmark: compound over the same intervals, or omit the comparison.
  - Turnover accounting: mean daily one-sided name-overlap turnover for the long
    basket; cost-adjusted net return with a configurable cost_bps (default 10bps
    one-way); break-even cost in bps (cost at which net = SPY return).
  - Descriptive OLS alpha/beta vs SPY; no alpha significance statistic.

Overlap note: consecutive daily baskets share names, so day returns are not
independent samples; the cumulative numbers are descriptive, not a t-stat.
"""
from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np

from alpha_agent.backtest.basket_execution import CloseLeg, MatchedExecution, matched_execution
from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import _xnys_calendar, latest_completed_xnys_session, next_xnys_session


# ---------------------------------------------------------------------------
# Newey-West HAC standard error helper (no statsmodels dependency)
# ---------------------------------------------------------------------------

def _newey_west_se(residuals: np.ndarray, x_demeaned: np.ndarray, lag: int) -> float:
    """Scalar HAC standard error for a sample mean, not an OLS covariance.

    Retained for historical analyses. Do not infer significance for overlapping
    or gappy horizons using an intercept and a generic lag.
    """
    n = len(residuals)
    if n < 2:
        return float("inf")
    # Sandwich: S = sum_{l=-L}^{L} w_l * Gamma_l
    # where Gamma_l = (1/n) sum_t e_t * e_{t-l}
    # and w_l = 1 - |l|/(L+1)  (Bartlett kernel)
    s = float(np.dot(residuals, residuals)) / n  # l=0 term
    for ell in range(1, lag + 1):
        w = 1.0 - ell / (lag + 1.0)
        gamma = float(np.dot(residuals[ell:], residuals[:-ell])) / n
        s += 2.0 * w * gamma
    s = max(s, 1e-30)  # numerical floor
    return math.sqrt(s / n)


def _nw_lag(n: int) -> int:
    """Standard Newey-West lag: floor(4*(n/100)^(2/9))."""
    return max(1, int(4.0 * (n / 100.0) ** (2.0 / 9.0)))


# ---------------------------------------------------------------------------
# Descriptive OLS beta/alpha
# ---------------------------------------------------------------------------

def _ols_alpha_beta(y: np.ndarray, x: np.ndarray) -> tuple[float, float, float]:
    """Regress y on x (both 1-D, same length n ≥ 3).

    Returns (beta, annualized_alpha, unavailable_t_stat). These short, possibly
    noncontiguous diagnostic samples do not support the former alpha t-stat.
    """
    n = len(y)
    if n < 3:
        return float("nan"), float("nan"), float("nan")
    X = np.column_stack([np.ones(n), x])
    try:
        coeffs, _, rank, _ = np.linalg.lstsq(X, y, rcond=None)
    except np.linalg.LinAlgError:
        return float("nan"), float("nan"), float("nan")
    if rank < 2 or not np.isfinite(coeffs).all():
        return float("nan"), float("nan"), float("nan")
    alpha_daily, beta = float(coeffs[0]), float(coeffs[1])
    return beta, alpha_daily * 252.0, float("nan")


# ---------------------------------------------------------------------------
# Dataclass (extended)
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class RetrospectiveCoverage:
    selected_dates: tuple[date, ...]
    evaluated_dates: tuple[date, ...]
    tied_boundary_dates: tuple[date, ...]
    insufficient_breadth_days: int
    missing_tail_days: int
    scored_stock_days: int
    known_stock_days: int
    matched_universe_days: int
    matched_spy_days: int


@dataclass(frozen=True)
class Scoreboard:
    days: int                 # trading days actually evaluated
    top_n: int
    long_cum: float           # gross cumulative return of the daily top-K basket
    short_cum: float          # cumulative return of the daily bottom-K basket
    market_cum: float | None  # exact equal-weight universe, if complete on the same days
    spread_cum: float         # long minus short, compounded daily
    long_hit_rate: float | None   # fraction of long-basket stock-days that rose
    short_hit_rate: float | None  # fraction of short-basket stock-days that fell
    base_rate: float | None       # compatibility field, fraction of all stock-days up
    # --- 2026-07-12 additions ---
    spy_cum: float | None         # SPY compounded over the same dates
    mean_daily_turnover: float | None  # mean one-sided daily name-overlap turnover
    long_net_cum: float | None    # cost-adjusted net cumulative return (cost_bps)
    cost_bps_used: float          # the cost_bps parameter used
    breakeven_cost_bps: float | None  # cost at which long_net_cum == spy_cum
    beta: float | None            # OLS beta of daily long returns on SPY
    alpha_ann: float | None       # OLS annualized alpha (intercept × 252)
    alpha_t: float | None         # compatibility field; no valid statistic for this diagnostic
    coverage: RetrospectiveCoverage | None = None


def _close_return(start: float | None, end: float | None) -> float | None:
    if (start is None or end is None or not math.isfinite(start)
            or not math.isfinite(end) or start <= 0 or end < 0):
        return None
    change = end / start - 1.0
    return change if math.isfinite(change) else None


def _price_map(rows: Sequence[Mapping[str, Any]]) -> dict[tuple[str, date], float | None]:
    prices: dict[tuple[str, date], float | None] = {}
    for row in rows:
        key = (row["ticker"], row["date"])
        price = float(row["close"]) if row["close"] is not None else None
        # The table has a unique key. Conflicting injected receipts must not
        # silently choose one vintage according to arbitrary input ordering.
        prices[key] = None if key in prices and prices[key] != price else price
    return prices


async def compute_picks_scoreboard(
    pool, *, top_n: int = 10, days: int = 21, cost_bps: float = 10.0,
    as_of: datetime | None = None,
) -> Scoreboard | None:
    """Retrospective: reconstruct daily top/bottom baskets from stored signals.

    Returns None when there is not enough realized history (fewer than 3
    evaluated days). The window is the most recent ``days`` market dates with
    stored signal rows and a completed next XNYS session, regardless of price
    availability. Freeze the ranked universe and tails from stored scores
    (fast preferred over slow); missing labels never substitute other names or
    earlier dates. A missing tail price excludes the whole interval. A matched
    universe or SPY return requires complete exact closes on every evaluated
    interval. The remaining sparse intervals are not a portfolio NAV path.

    cost_bps: one-way transaction cost in basis points (default 10 bps = 0.0010).
    """
    if top_n < 1 or days < 1 or not math.isfinite(cost_bps) or not 0 <= cost_bps < 10000:
        raise ValueError("invalid basket size, window or cost")
    closed = latest_completed_xnys_session(as_of)
    calendar = _xnys_calendar()
    sessions = list(calendar.sessions_in_range(calendar.first_session, closed).date)
    next_sessions = dict(zip(sessions, sessions[1:]))
    if not next_sessions:
        return None
    rows = await pool.fetch(
        """
        WITH recent_dates AS (
            SELECT date FROM (
                SELECT date FROM daily_signals_fast WHERE date = ANY($1::date[])
                UNION
                SELECT date FROM daily_signals_slow WHERE date = ANY($1::date[])
            ) signal_dates
            ORDER BY date DESC LIMIT $2
        ),
        preds AS (
            SELECT DISTINCT ON (ticker, date) ticker, date, score
            FROM (
                SELECT ticker, date, composite AS score, 1 AS pri
                FROM daily_signals_fast JOIN recent_dates USING (date)
                WHERE composite > '-Infinity'::double precision
                  AND composite < 'Infinity'::double precision
                UNION ALL
                SELECT ticker, date, composite_partial AS score, 0 AS pri
                FROM daily_signals_slow JOIN recent_dates USING (date)
                WHERE composite_partial > '-Infinity'::double precision
                  AND composite_partial < 'Infinity'::double precision
            ) u
            ORDER BY ticker, date, pri DESC
        )
        SELECT d.date, p.ticker, p.score FROM recent_dates d LEFT JOIN preds p USING (date)
        """,
        list(next_sessions), days,
    )
    if not rows:
        return None

    scores: dict[date, dict[str, float]] = {}
    conflicted_dates: set[date] = set()
    for r in rows:
        d, ticker, score = r["date"], r["ticker"], r["score"]
        if d not in next_sessions:
            continue
        members = scores.setdefault(d, {})
        if ticker is None or score is None or not math.isfinite(score):
            continue
        if not valid_research_symbol(ticker, next_sessions[d]):
            continue
        if ticker in members and members[ticker] != score:
            conflicted_dates.add(d)
        members[ticker] = score
    selected_dates = sorted(scores)[-days:]
    if len(selected_dates) < 3:
        return None
    ranked = {d: sorted(scores[d], key=lambda ticker: (-scores[d][ticker], ticker)) for d in selected_dates}
    sufficiently_broad = {d for d in selected_dates if len(ranked[d]) >= top_n * 3 and d not in conflicted_dates}
    tied_dates = [d for d in selected_dates if d in sufficiently_broad and (
        scores[d][ranked[d][top_n - 1]] == scores[d][ranked[d][top_n]]
        or scores[d][ranked[d][-top_n - 1]] == scores[d][ranked[d][-top_n]]
    )]

    # Fetch only bounded names and dates after membership is fixed. Exact
    # endpoints prevent bridging a missing session or borrowing another date.
    price_dates = sorted(set(selected_dates) | {next_sessions[d] for d in selected_dates})
    tickers = sorted({"SPY"} | {ticker for d in selected_dates for ticker in ranked[d]})
    price_rows = await pool.fetch(
        """
        SELECT ticker, date, close FROM daily_prices
        WHERE ticker = ANY($1::text[]) AND date = ANY($2::date[])
        """,
        tickers, price_dates,
    )
    prices = _price_map(price_rows)

    long_cum = short_cum = market_cum = spread_cum = spy_cum_prod = 1.0
    long_up = long_total = short_down = short_total = all_up = all_total = 0

    # Turnover + cost tracking
    cost_factor = cost_bps / 10000.0
    long_net_prod = 1.0
    prev_long_tickers: set[str] = set()
    turnover_sum = 0.0

    # Daily series for OLS
    daily_long_rets: list[float] = []
    daily_spy_rets: list[float] = []
    evaluated_dates: list[date] = []
    known_stock_days = matched_universe_days = 0

    for d in selected_dates:
        members, exit_ = ranked[d], next_sessions[d]
        returns = {ticker: ret for ticker in members if (
            ret := _close_return(prices.get((ticker, d)), prices.get((ticker, exit_)))
        ) is not None}
        known_stock_days += len(returns)
        if d not in sufficiently_broad:
            continue
        # Same frozen order for both tails; missing outcomes cannot affect it.
        long_names, short_names = members[:top_n], members[-top_n:]
        if any(ticker not in returns for ticker in (*long_names, *short_names)):
            continue
        evaluated_dates.append(d)
        long = [returns[ticker] for ticker in long_names]
        short = [returns[ticker] for ticker in short_names]
        lr = sum(long) / top_n
        sr = sum(short) / top_n
        long_cum *= 1.0 + lr
        short_cum *= 1.0 + sr
        spread_cum *= 1.0 + (lr - sr)
        long_up += sum(1 for x in long if x > 0)
        long_total += len(long)
        short_down += sum(1 for x in short if x < 0)
        short_total += len(short)
        if len(returns) == len(members):
            matched_universe_days += 1
            market_cum *= 1.0 + sum(returns.values()) / len(members)
            all_up += sum(1 for r in returns.values() if r > 0)
            all_total += len(members)

        # Turnover: one-sided name-overlap vs previous basket
        cur_long = set(long_names)
        if prev_long_tickers:
            overlap = len(cur_long & prev_long_tickers) / top_n
            to_t = 1.0 - overlap
        else:
            # First period: assume full turnover (conservative)
            to_t = 1.0
        prev_long_tickers = cur_long
        turnover_sum += to_t

        # Net return after cost drag
        net_ret = lr - to_t * cost_factor
        long_net_prod *= 1.0 + net_ret

        spy_r = _close_return(prices.get(("SPY", d)), prices.get(("SPY", exit_)))
        if spy_r is not None and spy_r > -1.0:
            spy_cum_prod *= 1.0 + spy_r
            daily_long_rets.append(lr)
            daily_spy_rets.append(spy_r)

    if len(evaluated_dates) < 3:
        return None
    matched_spy = len(daily_spy_rets) == len(evaluated_dates)
    matched_universe = matched_universe_days == len(evaluated_dates)
    mean_turnover = turnover_sum / len(evaluated_dates)
    spy_cum_val = spy_cum_prod - 1.0 if matched_spy else None
    long_net_cum_val = long_net_prod - 1.0

    # Break-even cost: solve product_t(1 + lr_t - to_t * c) = spy_cum_prod
    # Approximation: net_cum ≈ gross_cum - mean_to * n_days * c (linear in c)
    # => c_be = (gross_cum - spy_cum) / (mean_to * n_days)
    # (gross_cum and spy_cum are decimal, e.g. 0.05)
    breakeven_bps: float | None = None
    if spy_cum_val is not None and turnover_sum > 0:
        be_factor = ((long_cum - 1.0) - spy_cum_val) / turnover_sum
        breakeven_bps = be_factor * 10000.0  # convert to bps

    # OLS alpha/beta
    beta_val = alpha_ann_val = None
    if matched_spy and min(daily_spy_rets) < max(daily_spy_rets):
        y_arr = np.array(daily_long_rets, dtype=float)
        x_arr = np.array(daily_spy_rets, dtype=float)
        b_val, a_ann, _ = _ols_alpha_beta(y_arr, x_arr)
        if math.isfinite(b_val) and math.isfinite(a_ann):
            beta_val = b_val
            alpha_ann_val = a_ann

    return Scoreboard(
        days=len(evaluated_dates),
        top_n=top_n,
        long_cum=long_cum - 1.0,
        short_cum=short_cum - 1.0,
        market_cum=market_cum - 1.0 if matched_universe else None,
        spread_cum=spread_cum - 1.0,
        long_hit_rate=(long_up / long_total) if long_total else None,
        short_hit_rate=(short_down / short_total) if short_total else None,
        base_rate=(all_up / all_total) if matched_universe and all_total else None,
        spy_cum=spy_cum_val,
        mean_daily_turnover=mean_turnover,
        long_net_cum=long_net_cum_val,
        cost_bps_used=cost_bps,
        breakeven_cost_bps=breakeven_bps,
        beta=beta_val,
        alpha_ann=alpha_ann_val,
        alpha_t=None,
        coverage=RetrospectiveCoverage(
            selected_dates=tuple(selected_dates), evaluated_dates=tuple(evaluated_dates),
            tied_boundary_dates=tuple(tied_dates),
            insufficient_breadth_days=len(selected_dates) - len(sufficiently_broad),
            missing_tail_days=len(sufficiently_broad) - len(evaluated_dates),
            scored_stock_days=sum(len(members) for members in ranked.values()),
            known_stock_days=known_stock_days, matched_universe_days=matched_universe_days,
            matched_spy_days=len(daily_spy_rets),
        ),
    )


@dataclass(frozen=True)
class FiveSessionMark:
    """One frozen, equally funded long basket vs SPY. Never compound these overlapping labels."""
    exit_date: date
    status: Literal["observed", "immature", "invalid_rank", "duplicate", "missing_stock", "missing_spy"]
    long_net: float | None = None
    spy_net: float | None = None
    # Large gross endpoint moves warrant a check, not silent exclusion.
    review_moves: dict[str, float] | None = None


@dataclass(frozen=True)
class ExecutableDayCoverage:
    snapshot_run_id: int
    scheduled_for_date: date
    entry_date: date
    exit_date: date
    long_candidate_count: int
    long_known_count: int
    short_candidate_count: int
    short_known_count: int
    long_coverage: float
    short_coverage: float
    evaluated: bool
    boundary_tie: bool = False
    exclusion_reason: str | None = None
    five_session: FiveSessionMark | None = None


@dataclass(frozen=True)
class ExecutableScoreboard:
    days_evaluated: int
    excluded_days: int
    top_n: int
    long_gross_cum: float | None
    long_net_cum: float | None
    short_gross_cum: float | None
    spy_cum: float | None
    long_minus_spy: float | None
    unknown_count: int
    candidate_count: int
    cost_bps_used: float
    first_entry_date: date
    last_exit_date: date
    snapshot_run_ids: list[int]
    daily_coverage: list[ExecutableDayCoverage]
    basis: str = "executable_v1"
    spy_net_cum: float | None = None
    continuous: MatchedExecution | None = None


def _utc_instant(instant: datetime) -> datetime:
    return instant.replace(tzinfo=UTC) if instant.tzinfo is None else instant.astimezone(UTC)


def _executable_interval(run: Mapping[str, Any]) -> tuple[date, date]:
    published = _utc_instant(run["finished_at"])
    publish_date = published.astimezone(ZoneInfo("America/New_York")).date()
    entry = next_xnys_session(max(run["scheduled_for_date"], publish_date))
    return entry, next_xnys_session(entry)


def _five_day_exit(entry: date) -> date:
    return _xnys_calendar().session_offset(entry, 5).date()


def _published_baskets(runs, snapshot_rows, top_n):
    """One selection rule for both exact SQL price keys and offline scoring."""
    by_run: dict[int, dict[str, Mapping[str, Any]]] = {run["id"]: {} for run in runs}
    conflicted_runs: set[int] = set()
    for row in snapshot_rows:
        if (row["run_id"] in by_run and row["eligible"] and row["in_universe"]
                and row["rank"] is not None and row["composite_z"] is not None
                and math.isfinite(float(row["composite_z"]))):
            members = by_run[row["run_id"]]
            prior = members.get(row["ticker"])
            if prior is not None and (prior["rank"], prior["composite_z"]) != (row["rank"], row["composite_z"]):
                conflicted_runs.add(row["run_id"])
            members[row["ticker"]] = row
    baskets = {}
    for run in runs:
        members = sorted(by_run[run["id"]].values(), key=lambda row: (row["rank"], row["ticker"]))
        long = [row for row in members if 1 <= row["rank"] <= top_n]
        ascending = sorted(members, key=lambda row: (row["composite_z"], row["ticker"]))
        short = ascending[:top_n]
        long_tie = bool(long) and any(row["rank"] > top_n and row["composite_z"] == long[-1]["composite_z"]
                                      for row in members)
        short_tie = len(ascending) > top_n and short[-1]["composite_z"] == ascending[top_n]["composite_z"]
        baskets[run["id"]] = (long, short, long_tie, short_tie)
    return baskets, conflicted_runs


def compute_executable_scoreboard_from_rows(
    run_rows: Sequence[Mapping[str, Any]],
    snapshot_rows: Sequence[Mapping[str, Any]],
    price_rows: Sequence[Mapping[str, Any]],
    *, top_n: int = 10, days: int = 21, cost_bps: float = 10.0,
    as_of: datetime | None = None,
    unscored_coverage: list[ExecutableDayCoverage] | None = None,
    long_only: bool = False,
) -> ExecutableScoreboard | None:
    """Score immutable published baskets over explicit XNYS close intervals.

    Select the latest ``days`` canonical market dates BEFORE checking prices;
    incomplete/immature intervals count as exclusions, never as older backfill.
    Canonical means latest finished_at, then highest run id. Naive publication
    timestamps are interpreted as UTC (the DB supplies aware timestamptz).
    If several market dates map to one execution interval, keep the latest
    market date regardless of outcomes. Earlier publications remain visible
    in coverage and count as excluded; they never compound again.
    Long members have stored ranks 1..top_n; bottom members sort by composite_z,
    then ticker ascending. ``short_gross_cum`` is the bottom basket's underlying
    return, as in the retrospective scoreboard, not a short-sale P&L.

    The default paired test requires K uniquely ranked leaders and K distinct
    laggards. The long-only test never conditions on an unrelated laggard.
    Counts cover both baskets across ALL selected dates, including exclusions.
    Zero exit closes are known losses;
    missing/nonfinite/negative closes and nonpositive entry closes are unknown.
    Both nonempty baskets and SPY need complete prices on the same interval,
    which must have settled as of the exchange clock. Never reweight survivors.
    Run ids and daily coverage include exclusions; date bounds cover only
    evaluated intervals. Relative wealth compares gross long with SPY.
    """
    if top_n < 1 or days < 1 or not math.isfinite(cost_bps) or not 0 <= cost_bps < 10000:
        raise ValueError("invalid basket size, window or cost")
    as_of = _utc_instant(as_of or datetime.now(UTC))
    closed = latest_completed_xnys_session(as_of)
    canonical: dict[date, Mapping[str, Any]] = {}
    for run in run_rows:
        if (run["run_type"] != "daily_close" or run["status"] != "complete"
                or run["finished_at"] is None or _utc_instant(run["finished_at"]) > as_of):
            continue
        market_date = run["scheduled_for_date"]
        previous = canonical.get(market_date)
        if previous is None or (_utc_instant(run["finished_at"]), run["id"]) > (
            _utc_instant(previous["finished_at"]), previous["id"]
        ):
            canonical[market_date] = run
    runs = [canonical[d] for d in sorted(canonical)[-days:]]
    intervals = {run["id"]: _executable_interval(run) for run in runs}
    # Runs are already sorted by their market dates. A late correction to an
    # older signal must not replace a newer signal for the same execution.
    newest_in_interval = {intervals[run["id"]]: run["id"] for run in runs}
    baskets, conflicted_runs = _published_baskets(runs, snapshot_rows, top_n)
    prices = _price_map(price_rows)

    def realized(ticker: str, entry: date, exit_: date) -> float | None:
        if exit_ > closed or not valid_research_symbol(ticker, exit_):
            return None
        return _close_return(prices.get((ticker, entry)), prices.get((ticker, exit_)))

    # Fractional, fully funded, daily round trips in BOTH arms. Fees scale
    # with actual notional; a complete loss cannot create negative wealth.
    f = cost_bps / 10000.0
    after_fees = (1.0 - f) / (1.0 + f)

    def five_session_mark(run_id, interval, long, valid_leaders):
        # Independent of bottom-tail prices, membership and one-day exits.
        # The signal is the retained version as of the report, not a claim
        # that the user had viewed that version or traded any of its rows.
        entry = interval[0]
        end = _five_day_exit(entry)
        if newest_in_interval[interval] != run_id:
            return FiveSessionMark(end, "duplicate")
        if run_id in conflicted_runs or not valid_leaders:
            return FiveSessionMark(end, "invalid_rank")
        if end > closed:
            return FiveSessionMark(end, "immature")
        moves = [realized(row["ticker"], entry, end) for row in long]
        if any(move is None for move in moves):
            return FiveSessionMark(end, "missing_stock")
        spy_move = realized("SPY", entry, end)
        if spy_move is None or spy_move <= -1.0:
            return FiveSessionMark(end, "missing_spy")
        gross = {r["ticker"]: move for r, move in zip(long, moves, strict=True)}
        gross["SPY"] = spy_move
        return FiveSessionMark(end, "observed", (1 + sum(moves) / top_n) * after_fees - 1,
                               (1 + spy_move) * after_fees - 1,
                               {name: v for name, v in gross.items() if abs(v) >= .30})

    long_wealth = net_wealth = short_wealth = spy_wealth = spy_net = 1.0
    candidate_count = unknown_count = 0
    coverage = []
    evaluated_intervals = []
    legs = []
    for run in runs:
        long, short, long_tie, short_tie = baskets[run["id"]]
        if long_only:
            short, short_tie = [], False
        interval = intervals[run["id"]]
        entry, exit_ = interval
        long_known = [r for row in long if (r := realized(row["ticker"], entry, exit_))
                      is not None]
        short_known = [r for row in short if (r := realized(row["ticker"], entry, exit_))
                       is not None]
        candidate_count += len(long) + len(short)
        unknown_count += len(long) + len(short) - len(long_known) - len(short_known)
        long_coverage = len(long_known) / len(long) if long else 0.0
        short_coverage = len(short_known) / len(short) if short else 0.0
        spy = realized("SPY", entry, exit_)
        valid_leaders = [row["rank"] for row in long] == list(range(1, top_n + 1))
        full_baskets = valid_leaders and (long_only or (
            len(short) == top_n
            and {row["ticker"] for row in long}.isdisjoint(row["ticker"] for row in short)
        ))
        exclusion_reason = (
            "duplicate_interval" if newest_in_interval[interval] != run["id"] else
            "invalid_snapshot" if run["id"] in conflicted_runs else
            "immature_interval" if exit_ > closed else
            "empty_basket" if not long or (not long_only and not short) else
            "incomplete_basket" if not full_baskets else
            "missing_basket_prices" if long_coverage < 1.0 or (not long_only and short_coverage < 1.0) else
            "missing_spy_prices" if spy is None or spy <= -1.0 else None
        )
        evaluated = exclusion_reason is None
        coverage.append(ExecutableDayCoverage(
            snapshot_run_id=run["id"], scheduled_for_date=run["scheduled_for_date"],
            entry_date=entry, exit_date=exit_, long_candidate_count=len(long),
            long_known_count=len(long_known), short_candidate_count=len(short),
            short_known_count=len(short_known), long_coverage=long_coverage,
            short_coverage=short_coverage, evaluated=evaluated,
            boundary_tie=long_tie or short_tie, exclusion_reason=exclusion_reason,
            five_session=five_session_mark(run["id"], interval, long, valid_leaders),
        ))
        if not evaluated or spy is None:
            continue
        lr = sum(long_known) / len(long_known)
        long_wealth *= 1.0 + lr
        net_wealth *= (1.0 + lr) * after_fees
        spy_net *= (1.0 + spy) * after_fees
        if not long_only:
            short_wealth *= 1.0 + sum(short_known) / len(short_known)
        spy_wealth *= 1.0 + spy
        evaluated_intervals.append(interval)
        legs.append(CloseLeg(entry, exit_, dict(zip((row["ticker"] for row in long), long_known, strict=True)), spy))
    if len(evaluated_intervals) < 3:
        if unscored_coverage is not None:
            unscored_coverage.extend(coverage)
        return None
    continuous = matched_execution(legs, f) if all(
        item.exclusion_reason in {None, "immature_interval", "duplicate_interval"} for item in coverage
    ) else None
    # Legacy combined clients expect the product of observed one-day legs.
    # On the dedicated view never imply those legs span an unbroken path.
    cumulative = not long_only or continuous is not None
    return ExecutableScoreboard(
        basis="published_long_v1" if long_only else "executable_v1",
        continuous=continuous,
        days_evaluated=len(evaluated_intervals),
        excluded_days=len(runs) - len(evaluated_intervals), top_n=top_n,
        long_gross_cum=long_wealth - 1.0 if cumulative else None,
        long_net_cum=net_wealth - 1.0 if cumulative else None,
        short_gross_cum=None if long_only else short_wealth - 1.0,
        spy_cum=spy_wealth - 1.0 if cumulative else None,
        spy_net_cum=spy_net - 1.0 if cumulative else None,
        long_minus_spy=long_wealth / spy_wealth - 1.0 if cumulative else None,
        unknown_count=unknown_count, candidate_count=candidate_count,
        cost_bps_used=cost_bps, first_entry_date=min(d[0] for d in evaluated_intervals),
        last_exit_date=max(d[1] for d in evaluated_intervals),
        snapshot_run_ids=[run["id"] for run in runs], daily_coverage=coverage,
    )


async def compute_executable_scoreboard(
    pool, *, top_n: int = 10, days: int = 21, cost_bps: float = 10.0,
    as_of: datetime | None = None,
    unscored_coverage: list[ExecutableDayCoverage] | None = None,
    long_only: bool = False,
    market_dates: list[date] | None = None,
) -> ExecutableScoreboard | None:
    """Load canonical immutable snapshots and bounded prices for the pure core."""
    as_of = _utc_instant(as_of or datetime.now(UTC))
    runs, snapshots, prices = await load_published_inputs(
        pool, days=days, top_n=top_n, as_of=as_of, long_only=long_only, market_dates=market_dates,
    )
    return compute_executable_scoreboard_from_rows(
        runs, snapshots, prices, top_n=top_n, days=days, cost_bps=cost_bps, as_of=as_of,
        unscored_coverage=unscored_coverage, long_only=long_only,
    )


async def load_published_inputs(
    pool, *, days: int, top_n: int, as_of: datetime, long_only: bool,
    market_dates: list[date] | None = None,
):
    """Three read-only lookups. Bound the audit calendar before choosing runs."""
    closed = latest_completed_xnys_session(as_of)
    runs = await pool.fetch(
        """
        SELECT DISTINCT ON (scheduled_for_date)
               id, scheduled_for_date, run_type, status, finished_at
        FROM research_run
        WHERE run_type = 'daily_close' AND status = 'complete' AND finished_at IS NOT NULL
          AND finished_at <= $2
        """ + (" AND scheduled_for_date = ANY($3::date[])" if market_dates is not None else "") + """
        ORDER BY scheduled_for_date DESC, finished_at DESC, id DESC
        LIMIT $1
        """, days, as_of, *([market_dates] if market_dates is not None else []),
    )
    if not runs:
        return [], [], []
    # Read one extra rank to detect a tie at K. Keep the combined legacy
    # test unchanged: finding the opposite tail needs all finite scores.
    run_ids = [run["id"] for run in runs]
    snapshots = await pool.fetch(
        """
        SELECT run_id, ticker, eligible, in_universe, rank, composite_z
        FROM rating_snapshot
        WHERE run_id = ANY($1::bigint[]) AND eligible AND in_universe
          AND rank IS NOT NULL AND composite_z IS NOT NULL
        """ + (" AND rank BETWEEN 1 AND $2" if long_only else ""),
        run_ids, *([top_n + 1] if long_only else []),
    )
    baskets, _ = _published_baskets(runs, snapshots, top_n)
    wanted: set[tuple[str, date]] = set()
    for run in runs:
        entry, exit_ = _executable_interval(run)
        long, short, _, _ = baskets[run["id"]]
        symbols = {row["ticker"] for row in (long if long_only else long + short)} | {"SPY"}
        end = _five_day_exit(entry)
        if end <= closed:
            wanted.add(("SPY", end))
            wanted.update((row["ticker"], end) for row in long)
        for day in (entry, exit_):
            if day <= closed:
                wanted.update((ticker, day) for ticker in symbols)
    prices = await pool.fetch(
        """
        SELECT ticker, date, close FROM unnest($1::text[], $2::date[]) AS requested(ticker, date)
        JOIN daily_prices USING (ticker, date)
        """, *zip(*sorted(wanted), strict=True),
    ) if wanted else []
    return runs, snapshots, prices
