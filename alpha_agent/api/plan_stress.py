"""Small, on-demand market matrix for a private, local-only weight preview."""
from __future__ import annotations

import math
from datetime import UTC, datetime, timedelta
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import latest_completed_xnys_session, xnys_sessions

WINDOW = 60
# A review trigger, not a winsorization rule. An authentic jump can also
# exceed it; don't silently remove that day and rank the survivors instead.
VERIFY_MOVE_PCT = 30.0
Symbol = Annotated[str, StringConstraints(pattern=r"^[A-Z][A-Z0-9.\-]{0,11}$")]


class StressSymbols(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # At most 100 names per plan, including replacements in an unsaved draft.
    tickers: list[Symbol] = Field(min_length=1, max_length=200)


async def stress_history(pool, symbols: list[str], now: datetime | None = None) -> dict:
    """Return full adjacent-session moves or an explicit gap per symbol.

    Use stored daily closes, whose adjustment vintage is not recorded.
    No plan edits are stored here, and the
    dates never depend on which stock or plan had the better performance.
    """
    end = latest_completed_xnys_session(now or datetime.now(UTC))
    days = xnys_sessions(end - timedelta(days=120), end)[-(WINDOW + 1):]
    requested = sorted({*symbols, 'SPY'})
    names = [symbol for symbol in requested if valid_research_symbol(symbol, end)]
    rows = await pool.fetch(
        'SELECT ticker,date,close FROM daily_prices WHERE ticker=ANY($1::text[]) AND date=ANY($2::date[])',
        names, days,
    )
    prices = {(row['ticker'], row['date']): row['close'] for row in rows}
    return paired_moves(requested, days, prices)


def paired_moves(requested, days, prices):
    """Pure calculation shared with the offline, fixed-price plan replay."""
    end = days[-1]
    moves, gaps, jumps = {}, {}, []
    for name in requested:
        if not valid_research_symbol(name, end):
            gaps[name] = {'reason': 'identity'}
            continue
        closes = [prices.get((name, day)) for day in days]
        missing = [d for d, p in zip(days, closes, strict=True) if p is None or not math.isfinite(p) or p <= 0]
        if missing:
            gaps[name] = {'reason': 'not_covered' if len(missing) == len(days)
                          else 'latest' if missing[-1] == end else 'incomplete',
                          'count': len(missing), 'date': missing[-1]}
            continue
        series = [100 * (b / a - 1) for a, b in zip(closes[:-1], closes[1:], strict=True)]
        if not all(math.isfinite(value) for value in series):
            gaps[name] = {'reason': 'invalid'}
            continue
        moves[name] = series
        jumps.extend({'ticker': name, 'date': days[i + 1], 'move_pct': value,
                      'previous_date': days[i], 'previous_close': closes[i], 'close': closes[i + 1]}
                     for i, value in enumerate(series) if abs(value) >= VERIFY_MOVE_PCT)
    return {'dates': days[1:], 'moves_pct': moves, 'gaps': gaps, 'jumps': jumps}
