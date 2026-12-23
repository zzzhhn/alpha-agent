"""Public tactical Top 50: matched five-session outcomes, not a trading strategy."""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from math import isfinite, prod
from statistics import fmean, median
from typing import Literal
from zoneinfo import ZoneInfo

from pydantic import BaseModel

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.fusion.policy import get_policy
from alpha_agent.market_session import (
    latest_completed_xnys_session, next_xnys_session, xnys_close, xnys_sessions,
)
from alpha_agent.scheduling.ticks import PRICE_SETTLE_MINUTES

SIGNAL_START = date(2026, 12, 23)
LOOKBACK = 63
HOLD = 5
FEE_BPS = 10
SLIP_BPS = 5
NY = ZoneInfo('America/New_York')

# Pick the latest version knowable by 10am the following exchange session
# BEFORE checking policy, membership, score completeness or outcomes.
_RANKS = """
WITH calendar AS (
    SELECT * FROM unnest($1::date[], $2::timestamptz[], $3::timestamptz[]) AS d(day, closed, cutoff)
), published AS (
    SELECT DISTINCT ON (day) day,r.id,r.weight_policy_id AS policy
    FROM calendar JOIN research_run r ON r.scheduled_for_date=day
    WHERE r.run_type='daily_close' AND r.status='complete' AND r.finished_at>=closed
      AND r.data_asof>=closed AND r.input_data_cutoff IS NOT NULL
      AND greatest(r.created_at,r.finished_at,r.data_asof,r.input_data_cutoff)<=cutoff
    ORDER BY day, r.finished_at DESC, r.id DESC
)
SELECT p.day,p.policy,s.ticker,s.rank,s.tier,s.composite_z
FROM published p LEFT JOIN rating_snapshot s ON s.run_id=p.id AND s.in_universe AND s.eligible
    AND s.rank BETWEEN 1 AND 100
ORDER BY day,rank,ticker
"""

_PRICES = """
SELECT ticker, date, close, first_yf_factor, first_yf_observed_at
FROM unnest($1::text[], $2::date[]) AS requested(ticker,date)
JOIN daily_prices USING (ticker,date)
"""


@dataclass(frozen=True)
class Board:
    day: date
    top: tuple[str, ...]
    positive: tuple[str, ...]
    next50: tuple[str, ...]
    tied: bool


class RankWindow(BaseModel):
    day: date
    entry: date
    exit: date
    leader: str | None
    disjoint: bool
    tied: bool
    status: Literal['scored', 'pending', 'no_price']
    top50: float | None
    next50: float | None
    first: float | None
    eight: float | None
    ten: float | None
    rest: float | None
    spy: float | None


class RankMetric(BaseModel):
    name: Literal['top50', 'next50', 'first', 'eight', 'ten', 'rest', 'spy', 'cash']
    n: int
    mean_pct: float | None
    median_pct: float | None
    worst_pct: float | None
    vs_spy_pp: float | None
    median_vs_spy_pp: float | None
    mean_win_pp: float | None
    mean_loss_pp: float | None
    beat_spy: int
    beat_cash: int


class RankScenario(BaseModel):
    name: Literal['base', 'disjoint', 'delay', 'double_cost', 'omit_leader']
    metrics: list[RankMetric]
    ranked_n: int
    top_vs_next_pp: float | None
    top_beat_next: int
    ten_vs_rest_pp: float | None


class RankPeriod(BaseModel):
    forward: bool
    windows: list[RankWindow]
    leader_count: int
    most_frequent: str | None
    frequency: int
    delay_pairs: int
    delay_gain_bps: float | None
    delay_wins: int
    scenarios: list[RankScenario]


class Top50Study(BaseModel):
    version: str
    policy: str
    start: date
    last_close: date
    forward_from: date
    fee_bps: int
    slippage_bps: int
    cuts: int
    no_publication: int
    other_policy: int
    incomplete: int
    periods: list[RankPeriod]


def _valid(group, start, end, day):
    return (len(group) == end - start + 1
            and {r['rank'] for r in group} == set(range(start, end + 1))
            and len({r['ticker'] for r in group}) == len(group)
            and all(r['ticker'] and valid_research_symbol(r['ticker'], day)
                    and r['composite_z'] is not None and isfinite(r['composite_z']) for r in group))


def freeze_boards(rows, policy):
    by_day = defaultdict(list)
    for row in rows:
        by_day[row['day']].append(row)
    boards = []
    incompatible = incomplete = 0
    for day, items in sorted(by_day.items()):
        if any(r['policy'] != policy for r in items):
            incompatible += 1
            continue
        ranked = sorted((r for r in items if r['rank'] is not None), key=lambda r: r['rank'])
        top = [r for r in ranked if 1 <= r['rank'] <= 50]
        rest = [r for r in ranked if 51 <= r['rank'] <= 100]
        if not _valid(top, 1, 50, day):
            incomplete += 1
            continue
        names = tuple(r['ticker'] for r in top)
        control = tuple(r['ticker'] for r in rest) if _valid(rest, 51, 100, day) else ()
        if set(names).intersection(control):
            control = ()
        boards.append(Board(day, names, tuple(r['ticker'] for r in top if r['tier'] in ('BUY', 'OW')),
                            control, any(r['rank'] == 51 and r['composite_z'] == top[-1]['composite_z']
                                         for r in rest)))
    return boards, incompatible, incomplete


def _windows(boards, calendar, latest, prices, *, moves=None, delay=0, cost=1):
    next_free = None
    fee, slip = cost * FEE_BPS / 10000, cost * SLIP_BPS / 10000
    net = (1 - fee) * (1 - slip) / ((1 + fee) * (1 + slip))
    for b in boards:
        i = calendar.index(b.day) + 1 + delay
        entry, end = calendar[i], calendar[i + HOLD]
        # Determine the spacing without knowing whether a price will be missing.
        separate = next_free is None or entry >= next_free
        if separate:
            next_free = end
        returns = {}
        if end <= latest:
            for ticker in (*b.top, *b.next50, 'SPY'):
                if not valid_research_symbol(ticker, end):
                    continue
                if b.day >= SIGNAL_START:
                    # One adjusted return per vintage. Never earn the move into
                    # the entry close or substitute a revised historical price.
                    ratio = prod((moves or {}).get((ticker, d), 0) for d in calendar[i+1:i+HOLD+1])
                else:
                    p0, p1 = prices.get((ticker, entry)), prices.get((ticker, end))
                    if not p0 or not p1 or p0 <= 0 or p1 <= 0:
                        continue
                    ratio = p1 / p0
                if isfinite(ratio) and ratio > 0:
                    returns[ticker] = (ratio * net - 1) * 100

        def basket(tickers, n):
            # Never refill missing names with lower ranks or redistribute their weights.
            if len(tickers) == n and all(t in returns for t in tickers):
                return fmean(returns[t] for t in tickers)
            return None

        top50, spy = basket(b.top, 50), returns.get('SPY')
        status = 'pending' if end > latest else 'no_price' if None in (top50, spy) else 'scored'
        yield RankWindow(day=b.day, entry=entry, exit=end, leader=b.positive[0] if b.positive else None,
                         disjoint=separate, tied=b.tied, status=status, top50=top50, spy=spy,
                         next50=basket(b.next50, 50), first=basket(b.positive[:1], 1),
                         eight=basket(b.positive[:8], 8), ten=basket(b.top[:10], 10), rest=basket(b.top[10:], 40))


def _scenario(name, windows):
    # Numerators and denominators agree. All basket lines require matched SPY
    # and a complete Top 50. The next 50 have their own joint denominator.
    complete = [r for r in windows if r.status == 'scored']
    metrics = []
    for group in ('top50', 'next50', 'ten', 'rest', 'first', 'eight', 'spy', 'cash'):
        pairs = [(0.0 if group == 'cash' else getattr(r, group), r.spy) for r in complete
                 if group == 'cash' or getattr(r, group) is not None]
        values = [v for v, _ in pairs]
        gaps = [v - spy for v, spy in pairs]
        wins, losses = [v for v in gaps if v > 0], [v for v in gaps if v < 0]
        metrics.append(RankMetric(name=group, n=len(pairs), mean_pct=fmean(values) if pairs else None,
                                 median_pct=median(values) if pairs else None,
                                 worst_pct=min(values) if pairs else None,
                                 vs_spy_pp=fmean(gaps) if gaps else None,
                                 median_vs_spy_pp=median(gaps) if gaps else None,
                                 mean_win_pp=fmean(wins) if wins else None,
                                 mean_loss_pp=fmean(losses) if losses else None,
                                 beat_spy=len(wins), beat_cash=sum(v > 0 for v in values)))
    ranked = [r.top50 - r.next50 for r in complete if r.next50 is not None]
    return RankScenario(name=name, metrics=metrics, ranked_n=len(ranked),
                        top_vs_next_pp=fmean(ranked) if ranked else None,
                        top_beat_next=sum(gap > 0 for gap in ranked),
                        ten_vs_rest_pp=fmean(r.ten - r.rest for r in complete) if complete else None)


def _period(boards, calendar, latest, prices, forward, moves=None):
    windows = list(_windows(boards, calendar, latest, prices, moves=moves))
    delayed = list(_windows(boards, calendar, latest, prices, moves=moves, delay=1))
    # Both full-sample rows are useful for coverage. Only the same signal
    # dates can answer whether a delay changed relative performance.
    delay_gains = [100 * ((b.top50 - b.spy) - (a.top50 - a.spy))
                   for a, b in zip(windows, delayed, strict=True)
                   if a.status == b.status == 'scored']
    frequency = Counter(r.leader for r in windows if r.leader and r.exit <= latest)
    leader = min(frequency, key=lambda t: (-frequency[t], t), default=None)
    scenarios = [
        _scenario('base', windows),
        _scenario('disjoint', [r for r in windows if r.disjoint]),
        _scenario('delay', delayed),
        _scenario('double_cost', _windows(boards, calendar, latest, prices, moves=moves, cost=2)),
    ]
    if leader:
        scenarios.append(_scenario('omit_leader', [r for r in windows if r.leader != leader]))
    return RankPeriod(forward=forward, windows=windows[::-1], leader_count=len(frequency),
                      delay_pairs=len(delay_gains), delay_wins=sum(v > 0 for v in delay_gains),
                      delay_gain_bps=fmean(delay_gains) if delay_gains else None,
                      most_frequent=leader, frequency=frequency[leader], scenarios=scenarios)


async def load_top50(conn, now: datetime):
    latest = latest_completed_xnys_session(now)
    days = xnys_sessions(latest - timedelta(days=120), latest)[-LOOKBACK:]
    # The last close has no completed next-session entry yet.
    rows = await conn.fetch(_RANKS, days[:-1], list(map(xnys_close, days[:-1])),
                            [datetime.combine(d, time(10), tzinfo=NY) for d in days[1:]])
    policy = get_policy('tactical').policy_id
    boards, incompatible, incomplete = freeze_boards(rows, policy)
    calendar = days.copy()
    for _ in range(HOLD + 1):
        calendar.append(next_xnys_session(calendar[-1]))
    wanted = set()
    for b in boards:
        for delay in (0, 1):
            i = calendar.index(b.day) + 1 + delay
            if calendar[i + HOLD] <= latest:
                dates = calendar[i+1:i+HOLD+1] if b.day >= SIGNAL_START else (calendar[i], calendar[i+HOLD])
                wanted.update((t, d) for t in (*b.top, *b.next50, 'SPY') for d in dates)
    prices, moves = {}, {}
    if wanted:
        marks = await conn.fetch(_PRICES, *zip(*sorted(wanted), strict=True))
        settle = timedelta(minutes=PRICE_SETTLE_MINUTES)
        receipts = {d: (xnys_close(d) + settle, xnys_close(next_d))
                    for d, next_d in zip(days, calendar[1:]) if d > SIGNAL_START}
        for m in marks:
            d, at, move = m['date'], m['first_yf_observed_at'], m['first_yf_factor']
            key = m['ticker'], d
            prices[key] = m['close']
            if (d in receipts and at and receipts[d][0] <= at < receipts[d][1] and at <= now
                    and move and isfinite(move) and move > 0):
                moves[key] = move
    periods = []
    for forward in (True, False):
        batch = [b for b in boards if (b.day >= SIGNAL_START) == forward]
        if batch:
            periods.append(_period(batch, calendar, latest, prices, forward, moves))
    return Top50Study(version='top50_matched_v1', policy=policy, start=days[0], last_close=latest,
                      forward_from=SIGNAL_START, fee_bps=FEE_BPS, slippage_bps=SLIP_BPS,
                      cuts=len(days)-1, no_publication=len(days)-1-len(boards)-incompatible-incomplete,
                      other_policy=incompatible, incomplete=incomplete, periods=periods)


async def read_top50(pool):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        return await load_top50(conn, datetime.now(UTC))
