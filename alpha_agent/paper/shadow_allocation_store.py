"""Bounded owner-only shadow read. No provider credentials, free text or raw prompts."""
from __future__ import annotations

import json
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta

from alpha_agent.market_session import (
    latest_completed_xnys_session, next_xnys_session, xnys_close, xnys_sessions,
)
from alpha_agent.paper.bot_edge import _HISTORY_SQL
from alpha_agent.paper.bot_shadow import _sample
from alpha_agent.paper.bot_store import bot_account
from alpha_agent.paper.market_clock import market_session
from alpha_agent.paper.shadow_allocation import HORIZONS, allocate
from alpha_agent.paper.shadow_study import SeatStudy, compare_groups, observe
from alpha_agent.paper.turnover_attribution import _num

# The first scheduled packet for a slot wins, even if it failed. Never select a
# more convenient second attempt or a new cohort after looking at performance.
_RUNS = """
WITH scheduled AS (
    SELECT DISTINCT ON (trading_session,trigger) id, trading_session,trigger,created_at,
        finished_at, status, model, config_version, config_snapshot, diagnostics, context, result
    FROM sim_bot_run b
    WHERE account_id=$1 AND trading_session=ANY($2::date[])
      AND trigger IN ('open_after','close_before') AND created_at<=$5
      AND ($3::timestamptz IS NULL OR created_at>=$3)
      AND (context#>>'{account,reset_count}'=$4 OR (
           context#>>'{account,reset_count}' IS NULL AND
           ($4='0' OR $3::timestamptz IS NOT NULL OR EXISTS (
            SELECT 1 FROM sim_bot_opening_book ob WHERE ob.account_id=b.account_id
            AND ob.cohort_id=$4::text::integer AND b.created_at>=ob.created_at))))
    ORDER BY trading_session,trigger,created_at,id
)
SELECT id,trading_session AS day,trigger,created_at,finished_at,status,model,config_version,
    diagnostics->>'prompt_version' AS prompt, diagnostics->'shadow_start' AS anchor,
    config_snapshot->>'max_positions' AS slots,config_snapshot->>'max_position_weight' AS weight,
    config_snapshot->>'min_trade_weight_delta' AS band,config_snapshot->>'max_turnover_weight' AS turnover,
    config_snapshot->>'fee_bps' AS fee,config_snapshot->>'slippage_bps' AS slip,
    context->>'created_at' AS frozen_at,context->'market' AS market,
    (context->>'context_id'=id::text AND context#>>'{account,reset_count}'=$4
        AND context->>'config_version'=config_version::text) AS valid_context,
    context#>>'{account,cash}' AS cash,context#>>'{account,available_cash}' AS available,
    CASE WHEN jsonb_typeof(context->'open_orders')='array'
        THEN jsonb_array_length(context->'open_orders') END AS pending,
    CASE WHEN jsonb_typeof(context#>'{account,positions}')='array' THEN
        (SELECT coalesce(jsonb_agg(jsonb_build_object('ticker',p->>'ticker','qty',p->'qty')),'[]'::jsonb)
         FROM jsonb_array_elements(context#>'{account,positions}') p) END AS positions,
    context->'quotes' AS quotes,context->'instruments' AS instruments,
    context->>'research_as_of' AS research_at,context->'research_usable_for_new_buy'='true'::jsonb AS usable,
    context#>'{tactical,detailed_alternatives}' AS alternatives,
    context#>'{tactical,historical_net_5_session_edge}' AS edges,
    (SELECT jsonb_agg(jsonb_build_object('ticker',r->>'ticker','rank',r->'rank','tier',r->>'tier',
        'verified', r->'usable_for_new_buy'='true'::jsonb
          AND (context->'evidence_ids' IS NULL OR (context->'evidence_ids') ? (r->>'evidence_id'))
          AND context->'evidence_map'->(r->>'evidence_id') @> jsonb_build_object(
              'ticker',r->>'ticker','kind','research','usable_for_new_buy',true)))
     FROM jsonb_array_elements(context->'recommendations') r) AS recommendations,
    result#>>'{decision,decision}' AS decision,
    result#>>'{decision,context_id}'=id::text AS matched,
    result#>>'{decision,no_trade_reason}' AS reason,
    (SELECT jsonb_agg(jsonb_build_object('id',a->>'action_id','instrument',a->>'instrument_id',
        'weight',a->'target_weight') ORDER BY ord)
     FROM jsonb_array_elements(result#>'{decision,actions}') WITH ORDINALITY acts(a,ord)
     WHERE a->>'type'='set_target_weight') AS targets,
    (SELECT jsonb_agg(a->>'status') FROM jsonb_array_elements(result->'actions') a) AS outcomes,
    (SELECT jsonb_object_agg(h.key,jsonb_build_object('cycle',h.value->>'cycle_status',
        'start',h.value->>'cycle_start_session','positive',jsonb_array_length(h.value->'positive_evidence_ids')>0,
        'new',jsonb_array_length(h.value->'new_evidence_ids')>0,'complete',h.value->'research_complete',
        'quotes',h.value->'quotes_usable','status',receipt->>'status','resolution',receipt->>'cycle_status',
        'why',receipt->>'cycle_reason','exit_id',receipt->>'exit_action_id','choice',choice->>'decision'))
     FROM jsonb_each(context->'holding_research') h
     LEFT JOIN LATERAL (SELECT result->'holding_reviews'->h.key AS receipt) v ON true
     LEFT JOIN LATERAL jsonb_array_elements(result#>'{decision,holding_decisions}') choice
         ON choice->>'ticker'=h.key) AS reviews,
    (SELECT ob.session_date FROM sim_bot_opening_book ob WHERE ob.account_id=$1
        AND ob.cohort_id=$4::text::integer AND ob.created_at<=scheduled.created_at) AS copied_at
FROM scheduled ORDER BY trading_session,created_at,id
"""

_SAMPLES = """
SELECT e.as_of_date d,e.cash,e.portfolio_value nav,e.valuation_quality q,e.valued_at vt,
       e.benchmark_close spy,e.benchmark_close_at bt,j.review_closes
FROM sim_equity_daily e LEFT JOIN sim_bot_valuation_job j ON j.account_id=e.account_id
    AND j.cohort_id=e.cohort_id AND j.session_date=e.as_of_date
WHERE e.account_id=$1 AND e.cohort_id=$2 AND e.as_of_date=ANY($3::date[])
"""

_ORDERS = """
SELECT bot_run_id,action_id,status,side,qty,ticker,fill_date,filled_at,accepted_at,
       fill_price,transaction_cost,reference_price,fee_bps,slippage_bps,execution_evidence
FROM sim_order WHERE account_id=$1 AND cohort_id=$2 AND bot_run_id=ANY($3::uuid[])
ORDER BY id
"""


def _packet(row, tactical):
    r = dict(row, tactical=tactical)
    for k in ('anchor', 'market', 'quotes', 'instruments', 'positions', 'recommendations',
              'edges', 'alternatives', 'targets', 'outcomes', 'reviews'):
        if isinstance(r[k], str):
            r[k] = json.loads(r[k])
        if k not in ('positions', 'alternatives') and r[k] is None:
            r[k] = [] if k in ('instruments', 'recommendations', 'targets', 'outcomes') else {}
    return r


async def _inputs(conn, account, now):
    latest = latest_completed_xnys_session(now)
    session = market_session(now)
    end = date.fromisoformat(session['session_date']) if session['is_open'] else latest
    days = xnys_sessions(end - timedelta(days=50), end)[-20:]
    owner, cohort = account['id'], int(account['reset_count'] or 0)
    rows = await conn.fetch(_RUNS, owner, days, account.get('reset_at'), str(cohort), now)
    samples = await conn.fetch(_SAMPLES, owner, cohort, days) if rows else []
    marks = {s['d']: _sample(dict(s), xnys_close(s['d']), now) for s in samples}
    packets = [_packet(row, account['strategy'] == 'tactical5') for row in rows]
    plans = []
    for r in packets:
        i = days.index(r['day'])
        plans.append((r, allocate(r, marks.get(days[i-1]) if i else None)))
    return days, latest, plans, {d: m for d, m in marks.items() if m}


async def _prices(conn, symbols, days, now):
    panels = defaultdict(dict)
    if symbols:
        closes = list(map(xnys_close, days))
        data = await conn.fetch(_HISTORY_SQL, sorted(symbols), days, closes,
                                [*closes[1:], xnys_close(next_xnys_session(days[-1]))], now)
        for p in data:
            price = _num(p['close'], positive=True)
            if price:
                panels[p['ticker']][p['session']] = (price, p['price_source'],
                                                       p['adjustment_mode'], p['daily_change_pct'])
    return panels


async def load_allocation(conn, account, now):
    days, latest, plans, marks = await _inputs(conn, account, now)
    by_run = defaultdict(list)
    if plans:
        orders = await conn.fetch(_ORDERS, account['id'], int(account['reset_count'] or 0),
                                  [r['id'] for r, _ in plans])
        for order in orders:
            by_run[order['bot_run_id']].append(dict(order))
    # Collect only the selected challenges and any recorded new purchase.
    symbols = {t.ticker for _, p in plans for t in (p.first, p.supported) if t}
    symbols.update(o['ticker'] for rows in by_run.values() for o in rows if o['side'] == 'buy')
    panels = await _prices(conn, symbols, [d for d in days if d <= latest], now)
    calendar = days.copy()
    for _ in range(max(HORIZONS)):
        calendar.append(next_xnys_session(calendar[-1]))
    observations = [observe(r, p, by_run[r['id']], calendar, marks, panels, latest, now)
                    for r, p in reversed(plans)]
    return SeatStudy(start=days[0], through=days[-1], last_close=latest,
                     observations=observations, groups=list(compare_groups(observations)))


async def read_allocation(pool, user_id, account_id):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        account = await bot_account(conn, user_id, account_id)
        return await load_allocation(conn, account, datetime.now(UTC))
