"""Bounded read model for the owner-only, no-order paper comparison."""
from __future__ import annotations

from datetime import UTC, datetime, timedelta

from alpha_agent.market_session import latest_completed_xnys_session, xnys_close, xnys_sessions
from alpha_agent.paper.bot_shadow import FORWARD_ANCHOR, RULE_VERSION, compare_shadow
from alpha_agent.paper.bot_store import bot_account, unpack

_SAMPLES = """
SELECT e.as_of_date d, e.portfolio_value nav, e.cash, e.benchmark_close spy,
       e.valuation_quality q, e.benchmark_close_at bt, e.valued_at vt, j.review_closes
FROM sim_equity_daily e LEFT JOIN sim_bot_valuation_job j ON j.account_id=e.account_id
    AND j.cohort_id=e.cohort_id AND j.session_date=e.as_of_date
WHERE e.account_id=$1 AND e.cohort_id=$2 AND e.as_of_date BETWEEN $3 AND $4
    AND e.valuation_quality IS DISTINCT FROM 'pre_account_invalid'
ORDER BY e.as_of_date LIMIT 12
"""

_ORDERS = """
SELECT bot_run_id, status, ticker, side, qty, fill_date, filled_at, fill_price, transaction_cost,
       reference_price, fee_bps, slippage_bps, execution_evidence, accepted_at
FROM sim_order WHERE account_id=$1 AND cohort_id=$2
    AND ((accepted_at>$3 AND accepted_at<=$4) OR (filled_at>$3 AND filled_at<=$4)
         OR (status='filled' AND fill_date BETWEEN $5 AND $6))
ORDER BY filled_at, id LIMIT 401
"""

# Project the minimal decision facts. No instructions, provider responses or notes.
_RUNS = """
SELECT b.id, b.trading_session d, b.trigger, b.created_at, b.status,
       CASE WHEN b.error='LLMEmptyResponseError' THEN b.error END AS error,
       jsonb_build_object('outcome_reason',coalesce(b.result->>'outcome_reason',
                       b.result#>>'{decision,no_trade_reason}'),
          'holding_reviews',(SELECT jsonb_object_agg(k, jsonb_build_object('status', v->>'status'))
                FROM jsonb_each(CASE WHEN jsonb_typeof(b.result->'holding_reviews')='object'
                     THEN b.result->'holding_reviews' ELSE '{}'::jsonb END) r(k,v))) AS result,
       b.context->>'created_at' frozen_at, b.context#>>'{account,available_cash}' available,
       b.diagnostics->'shadow_start' AS anchor,
       CASE WHEN jsonb_typeof(b.context#>'{account,positions}')='array'
       THEN (SELECT coalesce(jsonb_object_agg(p->>'ticker', p->'qty'),'{}'::jsonb)
             FROM jsonb_array_elements(b.context#>'{account,positions}') p
             WHERE p->>'ticker' IS NOT NULL) END lots,
       b.context#>>'{account,cash}' cash,
       CASE WHEN jsonb_typeof(b.context#>'{account,positions}')='array'
            THEN jsonb_array_length(b.context#>'{account,positions}') END occupied,
       CASE WHEN jsonb_typeof(b.context->'open_orders')='array'
            THEN jsonb_array_length(b.context->'open_orders') END pending,
       (b.context#>'{account,positions}') @> '[{"ticker":"SPY"}]'::jsonb has_spy,
       b.config_snapshot->>'max_position_weight' weight, b.config_snapshot->>'max_positions' slots,
       b.config_snapshot->>'min_trade_weight_delta' min_weight, b.config_snapshot->>'max_turnover_weight' turnover,
       b.config_snapshot->>'fee_bps' fee, b.config_snapshot->>'slippage_bps' slip
FROM sim_bot_run b WHERE b.account_id=$1 AND b.trading_session BETWEEN $2 AND $3
    AND ($4::timestamptz IS NULL OR b.created_at>=$4)
    AND (b.context#>>'{account,reset_count}'=$5 OR (
        b.context#>>'{account,reset_count}' IS NULL AND
        ($5='0' OR $4::timestamptz IS NOT NULL OR EXISTS (
         SELECT 1 FROM sim_bot_opening_book ob WHERE ob.account_id=b.account_id
           AND ob.cohort_id=$5::text::integer AND b.created_at>=ob.created_at))))
ORDER BY b.trading_session, b.created_at, b.id LIMIT 121
"""


def shadow_days(window, now):
    last = latest_completed_xnys_session(now)
    if window == 'forward':
        if last <= FORWARD_ANCHOR:
            return []
        return xnys_sessions(FORWARD_ANCHOR, min(last, FORWARD_ANCHOR + timedelta(days=30)))[:11]
    sessions = xnys_sessions(last - timedelta(days=30), last)
    return sessions[-11:-5] if window == 'previous' else sessions[-6:]


async def load_shadow(conn, account, window, now):
    days = shadow_days(window, now)
    cohort, account_id = int(account['reset_count'] or 0), account['id']
    base = {'account_id': account_id, 'cohort_id': cohort, 'version': RULE_VERSION, 'window': window}
    if not days:
        return {**base, 'reason': 'not_started'}
    if account.get('reset_at') and account['reset_at'] > xnys_close(days[0]):
        return {**base, 'reason': 'cohort_changed'}
    rows = await conn.fetch(_SAMPLES, account_id, cohort, days[0], days[-1])
    orders = await conn.fetch(_ORDERS, account_id, cohort, xnys_close(days[0]), xnys_close(days[-1]), days[1], days[-1])
    runs = await conn.fetch(_RUNS, account_id, days[1], days[-1], account.get('reset_at'), str(cohort))
    if len(rows) > len(days) or len(orders) > 400 or len(runs) > 120:
        return {**base, 'reason': 'scope_exceeded'}
    packets = [{**dict(r), 'result': unpack(r['result']), 'anchor': unpack(r['anchor']),
                'lots': unpack(r['lots']) if r['lots'] is not None else None} for r in runs]
    return {**base, **compare_shadow(days, [dict(r) for r in rows], [dict(o) for o in orders], packets, now)}


async def read_shadow(pool, user_id, account_id, window):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        account = await bot_account(conn, user_id, account_id)
        return await load_shadow(conn, account, window, datetime.now(UTC))
