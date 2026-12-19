"""Point-in-time five-session close proxy for the long-only tactical paper bot."""
from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime, timedelta
from math import isfinite, prod, sqrt
from statistics import fmean, stdev

from asyncpg import UndefinedColumnError

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import (
    latest_completed_xnys_session,
    next_xnys_session,
    xnys_close,
    xnys_sessions,
)

HOLD_SESSIONS = 5
LOOKBACK_DAYS = 365
MIN_ESTIMATE_N = 10
MAX_TICKERS = 40
BENCHMARK = 'SPY'
POSITIVE_TIERS = {'BUY', 'OW'}

# Select the signal's canonical run before looking at ratings or the ticker.
# The first publication freezes the price; later corrections cannot rewrite it.
# Never use the mutable daily_prices.close. Only a complete path of timestamped,
# same-vintage one-session factors may substitute for a missing endpoint.
_HISTORY_SQL = '''
    WITH sessions AS (
        SELECT * FROM unnest($2::date[], $3::timestamptz[], $4::timestamptz[])
            AS d(session, closed_at, next_close)
    ), available AS MATERIALIZED (
        SELECT d.session, r.id, r.finished_at,
            greatest(r.created_at, r.finished_at, r.data_asof, r.input_data_cutoff) AS published_at
        FROM sessions d
        JOIN research_run r ON r.scheduled_for_date=d.session
        WHERE r.run_type='daily_close' AND r.status='complete'
            AND r.finished_at>=d.closed_at AND r.data_asof>=d.closed_at
            AND greatest(r.created_at, r.finished_at, r.data_asof, r.input_data_cutoff)<d.next_close
            AND greatest(r.created_at, r.finished_at, r.data_asof, r.input_data_cutoff)<=$5
    ), canonical AS (
        SELECT DISTINCT ON (session) session, id
        FROM available ORDER BY session, finished_at DESC, id DESC
    ), first_published AS (
        SELECT DISTINCT ON (session) session, id
        FROM available ORDER BY session, published_at, id
    )
    SELECT c.session, s.ticker, s.tier, NULL::text AS price_source,
        NULL::text AS adjustment_mode, NULL::double precision AS close,
        NULL::double precision AS daily_change_pct
    FROM canonical c JOIN rating_snapshot s ON s.run_id=c.id
    WHERE s.ticker=ANY($1::text[]) AND s.in_universe AND s.eligible AND s.rank>0
        AND s.tier IN ('BUY','OW')
    UNION ALL
    SELECT p.session, s.ticker, NULL::text, s.price_source, s.adjustment_mode,
        (s.user_visible_payload_json->>'latest_price')::double precision,
        CASE WHEN jsonb_typeof(s.user_visible_payload_json->'daily_change_pct')='number'
            THEN (s.user_visible_payload_json->>'daily_change_pct')::double precision END
    FROM first_published p JOIN rating_snapshot s ON s.run_id=p.id
    WHERE s.ticker=ANY($1::text[]) AND s.price_source IS NOT NULL AND s.adjustment_mode IS NOT NULL
        AND s.user_visible_payload_json->>'price_date'=to_char(p.session, 'YYYY-MM-DD')
        AND jsonb_typeof(s.user_visible_payload_json->'latest_price')='number'
'''


_OBSERVED_MOVES_SQL = '''
    UNION ALL
    SELECT d.session, p.ticker, NULL::text, 'yf_observed_move', NULL::text,
        NULL::float8, p.first_yf_factor
    FROM daily_prices p JOIN sessions d ON d.session=p.date
    WHERE p.ticker=ANY($1::text[]) AND p.first_yf_observed_at >= d.closed_at + interval '1 hour'
        AND p.first_yf_observed_at<d.next_close AND p.first_yf_observed_at<=$5
        AND p.first_yf_factor>0 AND p.first_yf_factor<'Infinity'::float8
'''


def _observed_return(moves, window):
    # The entry close itself is not an earned return.
    path = [moves.get(day) for day in window[1:]]
    if any(x is None or x <= 0 or not isfinite(x) for x in path):
        return None
    bps = (prod(path) - 1) * 10_000
    return bps if isfinite(bps) else None


def _usable_return(panel, sessions):
    marks = [panel.get(session) for session in sessions]
    entry, exit_ = marks[0], marks[-1]
    if entry is None or exit_ is None:
        return None
    # Do not splice raw and adjusted closes or different feeds. Detect a change
    # in adjusted scale wherever consecutive frozen closes and the published
    # same-vintage daily move coexist. This is not a corporate-action ledger.
    if any(mark[1:3] != entry[1:3] for mark in marks if mark is not None):
        return None
    for prior, current in zip(marks, marks[1:]):
        if prior is not None and current is not None and current[3] is not None:
            if abs((current[0] / prior[0] - 1) * 100 - current[3]) > 0.05:
                return None
    gross_bps = (exit_[0] / entry[0] - 1) * 10_000
    return gross_bps if isfinite(gross_bps) else None


def _summarize(net, benchmark_excess):
    n = len(net)
    enough = n >= MIN_ESTIMATE_N
    mean = fmean(net) if n else None
    # 2.263 rounds up the two-sided 95% Student-t multiplier at 9 df,
    # conservative for larger n. Nonoverlap does not imply independent returns.
    radius = 2.263 * stdev(net) / sqrt(n) if enough else None
    return {
        'n': n,
        'net_bps': round(mean, 2) if n else None,
        'low_bps': round(mean - radius, 2) if enough else None,
        'high_bps': round(mean + radius, 2) if enough else None,
        'status': 'estimated' if enough else 'insufficient',
        'benchmark_n': len(benchmark_excess),
        'benchmark_excess_bps': round(fmean(benchmark_excess), 2) if benchmark_excess else None,
    }


async def historical_edges(pool, tickers, as_of: datetime, round_trip_bps: float) -> dict[str, dict]:
    """Historical BUY/OW close-to-close price returns minus round-trip costs.

    A session's recommendation can enter only at the next XNYS close. Exit
    five exchange-session intervals later, at a frozen close published by
    ``as_of``. Per ticker, select the earliest nonoverlapping windows before
    looking for price outcomes; the previous exit may share a close with the
    next entry without sharing a return.
    SPY excess is net proxy less gross SPY on matched windows only. This is a
    sparse adjusted-close study, not fills, a corporate-action reconciliation,
    or permission to trade. Intervals are descriptive when there are >=10 pairs.
    """
    symbols = list(dict.fromkeys(tickers))
    if len(symbols) > MAX_TICKERS:
        raise ValueError(f'historical edge supports at most {MAX_TICKERS} tickers')
    if not isfinite(round_trip_bps) or round_trip_bps < 0:
        raise ValueError('round_trip_bps must be finite and nonnegative')
    if not symbols:
        return {}
    as_of = as_of.replace(tzinfo=UTC) if as_of.tzinfo is None else as_of.astimezone(UTC)
    last_closed = latest_completed_xnys_session(as_of)
    sessions = xnys_sessions(last_closed - timedelta(days=LOOKBACK_DAYS), last_closed)
    query_symbols = list(dict.fromkeys([*symbols, BENCHMARK]))
    closes = [xnys_close(day) for day in sessions]
    args = (query_symbols, sessions, closes, [*closes[1:], xnys_close(next_xnys_session(last_closed))], as_of)
    try:
        rows = await pool.fetch(_HISTORY_SQL + _OBSERVED_MOVES_SQL, *args, timeout=5)
    except UndefinedColumnError:  # Mixed-version rollout before V073.
        rows = await pool.fetch(_HISTORY_SQL, *args, timeout=5)
    ratings, prices, moves = defaultdict(dict), defaultdict(dict), defaultdict(dict)
    for row in rows:
        ticker, session = row['ticker'], row['session']
        if row['tier'] in POSITIVE_TIERS:
            ratings[ticker][session] = row['tier']
        if row.get('price_source') == 'yf_observed_move':
            moves[ticker][session] = row['daily_change_pct']
            continue
        close = row['close']
        if close is not None and isfinite(close) and close > 0:
            change = row['daily_change_pct']
            prices[ticker][session] = (
                close, row['price_source'], row['adjustment_mode'],
                change if change is not None and isfinite(change) else None,
            )

    def window_return(ticker, window):
        panel = prices[ticker]
        if window[0] in panel and window[-1] in panel:
            # Do not override a present but inconsistent pair with a nicer path.
            return _usable_return(panel, window), 'incompatible'
        return _observed_return(moves[ticker], window), 'missing'

    def estimate(ticker):
        net, excess = [], []
        gaps = defaultdict(int)
        last_exit = -1
        for index, signal in enumerate(sessions[:-(HOLD_SESSIONS + 1)]):
            entry_index, exit_index = index + 1, index + 1 + HOLD_SESSIONS
            if (entry_index < last_exit or signal not in ratings[ticker]
                    or not valid_research_symbol(ticker, sessions[exit_index])):
                continue
            # A missing or unusable outcome cannot retrospectively make an
            # overlapping signal available for the historical sample.
            last_exit = exit_index
            window = sessions[entry_index:exit_index + 1]
            gross, basis = window_return(ticker, window)
            if gross is None:
                gaps[basis] += 1
                continue
            if basis == 'missing':
                gaps['observed_paths'] += 1
            realized_net = gross - round_trip_bps
            benchmark, _ = window_return(BENCHMARK, window)
            net.append(realized_net)
            if benchmark is not None:
                excess.append(realized_net - benchmark)
        return _summarize(net, excess) | dict(gaps)

    return {ticker: estimate(ticker) for ticker in symbols}
