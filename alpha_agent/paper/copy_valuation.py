"""Bounded raw-mark refresh for copy sleeves, including diverged holdings."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime

from alpha_agent.paper.bot_valuation import CORPORATE_ACTION_BLOCKED, _latest_mark
from alpha_agent.paper.intraday import fetch_bars
from alpha_agent.paper.market_clock import as_utc, market_session

MAX_COPY_MARK_SYMBOLS = 8


async def refresh_copy_marks(pool, now=None):
    cutoff = as_utc(now) if now is not None else datetime.now(UTC)
    session = market_session(cutoff)
    symbols = await pool.fetch(
        'SELECT p.ticker FROM sim_copy_position p JOIN sim_copy_subscription s ON s.id=p.subscription_id '
        "WHERE p.qty>0 AND s.status IN ('active','paused') AND p.price_quality IS DISTINCT FROM $1 "
        'GROUP BY p.ticker ORDER BY min(COALESCE(p.mark_checked_at,p.mark_at)) ASC NULLS FIRST,p.ticker LIMIT $2',
        CORPORATE_ACTION_BLOCKED, MAX_COPY_MARK_SYMBOLS,
    )
    semaphore = asyncio.Semaphore(2)

    async def mark(ticker):
        async with semaphore:
            try:
                bars = await fetch_bars(ticker, cutoff)
                confirmed = cutoff if now is not None else datetime.now(UTC)
                value = _latest_mark(bars, confirmed, session)
                return ticker, value
            except Exception:
                return ticker, None

    updates = await asyncio.gather(*(mark(row['ticker']) for row in symbols))
    changed = 0
    for ticker, value in updates:
        # Same sleeve lock as fills/control operations; no market I/O within.
        # WHERE/mark comparison prevents late market reads from overwriting
        # a newer execution mark, or unlocking a corporate action freeze.
        async with pool.acquire() as conn, conn.transaction():
            sleeves = await conn.fetch(
                'SELECT s.id FROM sim_copy_subscription s JOIN sim_copy_position p ON p.subscription_id=s.id '
                "WHERE p.ticker=$1 AND p.qty>0 AND s.status IN ('active','paused') ORDER BY s.id FOR UPDATE OF s", ticker,
            )
            ids = [row['id'] for row in sleeves]
            if not ids:
                continue
            # An unavailable ticker cannot monopolize the bounded refresh.
            await conn.execute(
                'UPDATE sim_copy_position SET mark_checked_at=GREATEST(mark_checked_at,$3) '
                'WHERE ticker=$1 AND subscription_id=ANY($2::bigint[]) AND qty>0', ticker, ids, cutoff,
            )
            if value is None or value['mark_at'] is None:
                continue
            result = await conn.execute(
                'UPDATE sim_copy_position SET mark_price=$2,mark_at=$3,price_quality=$4 '
                'WHERE ticker=$1 AND subscription_id=ANY($5::bigint[]) AND qty>0 '
                'AND price_quality IS DISTINCT FROM $6 AND (mark_at IS NULL OR mark_at<$3)',
                ticker, value['mark_price'], value['mark_at'], value['price_quality'],
                ids, CORPORATE_ACTION_BLOCKED,
            )
            changed += int(result.split()[-1])
    return {'symbols_read': len(symbols), 'positions_updated': changed,
            'errors': sum(value is None for _, value in updates)}
