"""Deterministic sizing and execution windows for simulated copy trading."""
from __future__ import annotations

import math
from datetime import datetime, timedelta
from typing import Any, Iterable, Mapping

from alpha_agent.paper.bot_valuation import corporate_action_blocked
from alpha_agent.paper.market_clock import as_utc, market_session

MAX_COPY_POSITIONS = 40
MAX_COPY_SHARES = 2_147_483_647
COPY_WINDOW = timedelta(minutes=45)
COPY_CONFIRMATION_GRACE = timedelta(minutes=10)
MAX_MARK_AGE = timedelta(days=7)


def execution_window(confirmed_at: datetime, *, allow_next_session: bool) -> tuple[datetime, datetime, bool]:
    """Queue after confirmation, never reuse a source fill's own market bar."""
    accepted = confirmed_at
    session = market_session(accepted)
    closing = as_utc(session['close_at'])
    enough_time = session['is_open'] and accepted.replace(second=0, microsecond=0) + timedelta(minutes=2) <= closing
    if not enough_time and not allow_next_session:
        return accepted, accepted + timedelta(seconds=1), False
    if not enough_time:
        accepted = as_utc(session['next_open_at'] if session['is_open'] else session['open_at'])
        if accepted <= confirmed_at:
            accepted = as_utc(session['next_open_at'])
        closing = as_utc(market_session(accepted)['close_at'])
    return accepted, min(accepted + COPY_WINDOW, closing), True


def finite_positive(value: Any) -> bool:
    return isinstance(value, (float, int)) and math.isfinite(value) and value > 0


def portfolio_value(cash: float, positions: Iterable[Mapping[str, Any]], at: datetime,
                    override: tuple[str, float] | None = None) -> float | None:
    value = cash
    for row in positions:
        if not row['qty']:
            continue
        if corporate_action_blocked(row):
            return None
        ticker = row['ticker']
        if override and override[0] == ticker:
            price = override[1]
        else:
            mark_at = row.get('mark_at')
            price = row.get('mark_price')
            if mark_at is None or not (timedelta() <= at - as_utc(mark_at) <= MAX_MARK_AGE):
                return None
        if not finite_positive(price):
            return None
        value += float(price) * int(row['qty'])
    return value if math.isfinite(value) and value >= 0 else None


def allocated_buy(source_qty: int, source_price: float, source_nav: float, sleeve_nav: float,
                  ratio: float, follower_price: float) -> int:
    """Round a share of follower NAV, based on actual source trade weight."""
    return min(MAX_COPY_SHARES, math.floor(source_qty * source_price / source_nav * sleeve_nav * ratio / follower_price))


def capped_buy(requested: int, *, held: int, reference: float, price: float,
               fee_bps: float, cash: float, nav: float, max_weight: float) -> int:
    """Cap by settled sleeve cash and post-fee, post-slippage marked weight."""
    unit_cost = price * (1 + fee_bps / 10000)
    friction = max(0.0, unit_cost - reference)
    capacity = max(0.0, max_weight * nav - held * reference)
    return min(requested, math.floor(cash / unit_cost),
               math.floor(capacity / (reference + max_weight * friction)), MAX_COPY_SHARES - held)


def proportional_sell(held: int, source_qty: int, source_position_qty: int) -> int:
    if not held or not source_position_qty or source_qty <= 0:
        return 0
    # Full source exit closes the whole sleeve lot; no manual quantity enters.
    return min(held, held * source_qty // source_position_qty)
