"""Bounded review-only raw closes. Never read by trading or mark admission."""
from __future__ import annotations

import asyncio
import json
from datetime import UTC, date, datetime, timedelta

from alpha_agent.market_session import xnys_close, xnys_sessions
from alpha_agent.paper import bot_valuation as valuation
from alpha_agent.paper.intraday import SOURCE

# A batch has at most ten books. Keep the total market-data budget unchanged.
MAX_EXTRA = 4
LOOKBACK = 10  # trading sessions, including holidays in the calendar span


async def record_review_closes(pool, accounts: list[int], day: date, cache: dict, *,
                               now: datetime | None, allow_fetch: bool) -> dict:
    """Re-use marks and look up a few recently exited names after all live books.

    The field check is compatible with pre-migration deployments. Re-check
    cohorts and job ownership at write time, after all provider I/O.
    """
    first = xnys_sessions(day - timedelta(days=30), day)[-LOOKBACK:][0]
    books = await pool.fetch(
        """SELECT j.account_id, j.cohort_id, p.ticker, p.qty
           FROM sim_bot_valuation_job j
           JOIN sim_account a ON a.id=j.account_id AND a.reset_count=j.cohort_id
           JOIN sim_position p ON p.account_id=a.id AND p.cohort_id=a.reset_count
           WHERE j.session_date=$1 AND j.account_id=ANY($2::bigint[]) AND j.status='completed'
             AND a.kind='bot' AND a.status<>'disabled'
             AND to_jsonb(j)->'review_closes'='null'::jsonb
             AND p.price_quality IS DISTINCT FROM 'corporate_action_blocked'
             AND (p.qty>0 OR EXISTS (
               SELECT 1 FROM sim_order o
               WHERE o.account_id=p.account_id AND o.cohort_id=p.cohort_id AND o.ticker=p.ticker
                 AND o.status='filled' AND o.side='sell' AND o.fill_date BETWEEN $3 AND $1))
           ORDER BY p.qty>0 DESC, p.updated_at DESC, p.ticker, j.account_id LIMIT 500""",
        day, accounts, first,
    )
    session = valuation.valuation_session(now or datetime.now(UTC))
    stamp, key = xnys_close(day), day.isoformat()
    if not books or session['is_open'] or session['session_date'] != key:
        return {'saved': 0, 'extra_symbols': 0}
    exits = dict.fromkeys(row['ticker'] for row in books if row['qty'] == 0 and (key, row['ticker']) not in cache)
    room = min(MAX_EXTRA, max(0, valuation.MAX_SYMBOLS - len(cache))) if allow_fetch else 0
    extra = list(exits)[:room]
    semaphore = asyncio.Semaphore(valuation.FETCH_CONCURRENCY)

    async def quote(ticker):
        # Missing, action-affected and stale are not eligible. No retries.
        cache[key, ticker] = {}
        try:
            async with asyncio.timeout(8), semaphore:
                bars = await valuation.fetch_bars(ticker, now=stamp)
            cache[key, ticker] = valuation._latest_mark(bars, now or datetime.now(UTC), session)
        except Exception as exc:
            cache[key, ticker] = {'price_quality': 'missing', 'reason': type(exc).__name__}

    await asyncio.gather(*(quote(ticker) for ticker in extra))
    observed = now or datetime.now(UTC)
    current = valuation.valuation_session(observed)
    if current['session_date'] != key or current['is_open']:
        return {'saved': 0, 'extra_symbols': len(extra)}
    prices: dict[tuple[int, int], dict[str, float]] = {}
    for row in books:
        ticker = row['ticker']
        mark = cache.get((key, ticker), {})
        if (mark.get('price_quality') == 'session_close' and mark.get('mark_at') == stamp
                and mark.get('source') == SOURCE):
            prices.setdefault((row['account_id'], row['cohort_id']), {})[ticker] = mark['mark_price']
    updates = [
        {'account': account, 'cohort': cohort, 'receipt': {
            'source': SOURCE, 'basis': 'raw_unadjusted', 'as_of': stamp.isoformat(),
            'observed_at': observed.isoformat(), 'prices': ticks,
        }} for (account, cohort), ticks in prices.items()
    ]
    saved = 0
    if updates:
        saved = await pool.fetchval(
            """WITH saved AS (
                 UPDATE sim_bot_valuation_job j SET review_closes=u.receipt
                 FROM sim_account a, jsonb_to_recordset($2::jsonb) u(account bigint, cohort int, receipt jsonb)
                 WHERE j.session_date=$1 AND j.account_id=u.account AND j.cohort_id=u.cohort
                   AND a.id=j.account_id AND a.reset_count=j.cohort_id AND a.status<>'disabled' AND a.kind='bot'
                   AND j.status='completed' AND j.review_closes IS NULL RETURNING 1
               ) SELECT count(*) FROM saved""", day, json.dumps(updates, allow_nan=False),
        )
    return {'saved': saved, 'extra_symbols': len(extra)}
