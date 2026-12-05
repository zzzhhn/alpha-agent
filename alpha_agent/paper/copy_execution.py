"""Transactional bot fill outbox and bounded, independent copy settlement."""
from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta

from alpha_agent.paper.bot_valuation import (
    CORPORATE_ACTION_BLOCKED, CORPORATE_ACTION_REASON, corporate_action_blocked,
)
from alpha_agent.paper.copy_math import (
    COPY_CONFIRMATION_GRACE, COPY_WINDOW, MAX_COPY_POSITIONS,
    allocated_buy, capped_buy, execution_window, portfolio_value, proportional_sell,
)
from alpha_agent.paper.intraday import fetch_bars, select_fill
from alpha_agent.paper.market_clock import as_utc

MAX_COPY_EVENTS = 20
COPY_QUOTE_BUDGET_SECONDS = 75
COPY_EXECUTION_MODEL = 'copy_independent_next_bar_v1'


async def enqueue_bot_fill(conn, account, order, result, old_qty: int, confirmed_at: datetime):
    """Must be called in the source settlement transaction, with old balances.

    Lock the sleeve before deciding eligibility so a concurrent pause/resume
    never replays a fill. Source and target are same-owner, current cohorts.
    """
    followers = await conn.fetch(
        'SELECT s.id,s.status,s.created_at,s.updated_at FROM sim_copy_subscription s '
        'JOIN sim_account h ON h.id=s.account_id AND h.reset_count=s.account_cohort_id '
        "AND h.kind='human' AND h.status='active' AND h.archived_at IS NULL "
        'WHERE s.source_account_id=$1 AND s.source_cohort_id=$2 AND h.user_id=$3 '
        "AND s.status IN ('active','paused') ORDER BY s.id FOR UPDATE OF s",
        account['id'], order['cohort_id'], account['user_id'],
    )
    if not followers:
        return
    mark = (order['ticker'], result['reference_price'])
    held = await conn.fetch(
        'SELECT ticker,qty,mark_at,mark_price,price_quality FROM sim_position '
        'WHERE account_id=$1 AND cohort_id=$2 AND qty>0', account['id'], order['cohort_id'],
    )
    nav = portfolio_value(float(account['cash']), held, confirmed_at, mark)
    accepted, expires, has_window = execution_window(confirmed_at, allow_next_session=False)
    for follower in followers:
        if confirmed_at < follower['created_at'] or as_utc(result['filled_at']) < follower['created_at']:
            continue  # no backfill for old source executions
        reason = None
        if follower['status'] != 'active':
            reason = 'copy_paused'
        elif as_utc(result['filled_at']) < follower['updated_at']:
            reason = 'copy_settings_changed'
        elif not has_window:
            reason = 'copy_no_execution_window'
        elif order['side'] == 'buy' and (nav is None or nav <= 0):
            reason = 'source_pre_fill_nav_unavailable'
        await conn.execute(
            'INSERT INTO sim_copy_event (subscription_id,source_order_id,kind,ticker,instrument_id,side,status,reason,'
            'source_qty,source_position_qty,source_pre_nav,source_price,source_filled_at,fee_bps,slippage_bps,'
            'created_at,accepted_at,expires_at) '
            "VALUES ($1,$2,'bot_fill',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) "
            'ON CONFLICT (subscription_id,source_order_id) DO NOTHING',
            follower['id'], order['id'], order['ticker'], order['instrument_id'], order['side'],
            'expired' if reason == 'copy_no_execution_window' else 'skipped' if reason else 'pending',
            reason, order['qty'], old_qty, nav, result['fill_price'], as_utc(result['filled_at']),
            order['fee_bps'], order['slippage_bps'], confirmed_at, accepted, expires,
        )


async def _record(conn, event, status, reason, *, evidence=None, requested=None):
    await conn.execute(
        'UPDATE sim_copy_event SET status=$2,reason=$3,execution_evidence=$4::jsonb,requested_qty=COALESCE($5,requested_qty) '
        'WHERE id=$1', event['id'], status, reason, json.dumps(evidence) if evidence else None, requested,
    )
    return status


async def _settle_event(pool, candidate, bars, now, *, live=False):
    async with pool.acquire() as conn, conn.transaction():
        source = await conn.fetchrow('SELECT * FROM sim_account WHERE id=$1 FOR UPDATE', candidate['source_account_id'])
        account = await conn.fetchrow('SELECT * FROM sim_account WHERE id=$1 FOR UPDATE', candidate['account_id'])
        sleeve = await conn.fetchrow('SELECT * FROM sim_copy_subscription WHERE id=$1 FOR UPDATE', candidate['subscription_id'])
        event = await conn.fetchrow("SELECT * FROM sim_copy_event WHERE id=$1 AND status='pending' FOR UPDATE", candidate['id'])
        if event is None or sleeve is None:
            return 'unchanged'
        if sleeve['status'] != 'active':
            return await _record(conn, event, 'cancelled', 'copy_not_active')
        if (not account or not source or account['user_id'] != source['user_id']
                or account['kind'] != 'human' or source['kind'] != 'bot'
                or any(row['status'] != 'active' or row['archived_at'] for row in (account, source))):
            return await _record(conn, event, 'cancelled', 'copy_accounts_not_active')
        if (account['reset_count'] != sleeve['account_cohort_id']
                or source['reset_count'] != sleeve['source_cohort_id']):
            return await _record(conn, event, 'cancelled', 'account_cohort_changed')
        ticker = event['ticker']
        # Batches selected by different workers can overlap. Process the
        # oldest event in the sleeve first so buy/sell order is deterministic.
        if await conn.fetchval(
            "SELECT EXISTS(SELECT 1 FROM sim_copy_event WHERE subscription_id=$1 AND status='pending' AND id<$2)",
            sleeve['id'], event['id'],
        ):
            return 'unchanged'
        if live:
            now = datetime.now(UTC)
        if now < event['accepted_at']:
            return 'unchanged'
        if now >= event['expires_at'] + COPY_CONFIRMATION_GRACE:
            return await _record(conn, event, 'expired', 'copy_execution_window_expired')
        instrument = await conn.fetchrow('SELECT ticker,identity_status FROM sim_instrument WHERE id=$1 FOR SHARE', event['instrument_id'])
        if not instrument or instrument['ticker'] != ticker or instrument['identity_status'] != 'supported_universe':
            return await _record(conn, event, 'skipped', 'copy_instrument_unresolved')
        holdings = await conn.fetch('SELECT * FROM sim_copy_position WHERE subscription_id=$1', sleeve['id'])
        holding = next((row for row in holdings if row['ticker'] == ticker), None)
        if (holding and holding['instrument_id'] != event['instrument_id']) or corporate_action_blocked(holding):
            return await _record(conn, event, 'skipped', 'copy_position_unresolved')
        # Do not mutate inventory on a split/dividend or a raw bar that cannot
        # independently verify corporate-action metadata.
        qualified = [bar | {'corporate_actions_known': bar.get('corporate_actions_known') is True} for bar in bars]
        result = select_fill(event['side'], event['accepted_at'], event['expires_at'], qualified, now,
                             slippage_bps=event['slippage_bps']) | {'execution_model': COPY_EXECUTION_MODEL}
        if result['status'] != 'filled':
            if result['reason'] == CORPORATE_ACTION_REASON:
                bar = result.get('bar', {})
                if holding and holding['qty'] and (bar.get('corporate_actions') or bar.get('dividends') or bar.get('stock_splits')):
                    await conn.execute(
                        'UPDATE sim_copy_position SET price_quality=$3 WHERE subscription_id=$1 AND ticker=$2',
                        sleeve['id'], ticker, CORPORATE_ACTION_BLOCKED,
                    )
                return await _record(conn, event, 'skipped', CORPORATE_ACTION_REASON, evidence=result)
            return await _record(conn, event, result['status'], result['reason'], evidence=result)
        if now - as_utc(result['bar']['end']) > COPY_WINDOW:
            return await _record(conn, event, 'expired', 'copy_market_bar_too_old', evidence=result)
        old_qty = holding['qty'] if holding else 0
        old_cost = holding['avg_cost'] if holding else 0.0
        realized = holding['realized_pnl'] if holding else 0.0
        cash = sleeve['cash']
        price = result['fill_price']
        reference = result['reference_price']
        requested = event['requested_qty']
        if event['side'] == 'buy':
            if not old_qty and sum(row['qty'] > 0 for row in holdings) >= MAX_COPY_POSITIONS:
                return await _record(conn, event, 'skipped', 'copy_position_limit', evidence=result)
            nav = portfolio_value(cash, holdings, now, (ticker, reference))
            if nav is None or nav <= 0:
                return await _record(conn, event, 'skipped', 'copy_sleeve_nav_unavailable', evidence=result)
            if requested is None:
                requested = allocated_buy(event['source_qty'], event['source_price'], event['source_pre_nav'],
                                          nav, sleeve['ratio'], price)
            qty = capped_buy(requested, held=old_qty, reference=reference, price=price, fee_bps=event['fee_bps'],
                             cash=cash, nav=nav, max_weight=sleeve['max_weight'])
            reason = 'copy_cash_or_weight_limit' if requested else 'copy_below_whole_share'
        else:
            if requested is None:
                requested = proportional_sell(old_qty, event['source_qty'], event['source_position_qty'])
            qty = min(old_qty, requested)
            reason = 'copy_no_position' if not old_qty else 'copy_below_whole_share'
        if qty <= 0:
            return await _record(conn, event, 'skipped', reason, evidence=result, requested=requested)
        notional = price * qty
        fee = notional * event['fee_bps'] / 10000
        slip = abs(price - reference) * qty
        if event['side'] == 'buy':
            cost = notional + fee
            if cost > cash:
                return await _record(conn, event, 'skipped', 'copy_cash_or_weight_limit', evidence=result, requested=requested)
            new_qty = old_qty + qty
            avg = (old_qty * old_cost + cost) / new_qty
            cash -= cost
        else:
            new_qty, avg = old_qty - qty, old_cost
            cash += notional - fee
            realized += (price - old_cost) * qty - fee
        mark_at = as_utc(result['bar']['end'])
        quality = 'fresh' if now - mark_at <= timedelta(minutes=5) else 'stale'
        await conn.execute(
            'INSERT INTO sim_copy_position (subscription_id,ticker,instrument_id,qty,avg_cost,realized_pnl,mark_price,mark_at,price_quality) '
            'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (subscription_id,ticker) DO UPDATE '
            'SET qty=EXCLUDED.qty,avg_cost=EXCLUDED.avg_cost,realized_pnl=EXCLUDED.realized_pnl,'
            'mark_price=EXCLUDED.mark_price,mark_at=EXCLUDED.mark_at,price_quality=EXCLUDED.price_quality',
            sleeve['id'], ticker, event['instrument_id'], new_qty, avg, realized, result['bar']['close'], mark_at, quality,
        )
        await conn.execute('UPDATE sim_copy_subscription SET cash=$2,fees=fees+$3,slippage_cost=slippage_cost+$4 WHERE id=$1',
                           sleeve['id'], cash, fee, slip)
        await conn.execute(
            "UPDATE sim_copy_event SET status='filled',reason=$2,requested_qty=$3,fill_qty=$4,fill_price=$5, "
            'fee=$6,slippage_cost=$7,filled_at=$8,execution_evidence=$9::jsonb WHERE id=$1',
            event['id'], 'copy_size_capped' if qty < requested else 'independent_later_market_bar', requested,
            qty, price, fee, slip, as_utc(result['filled_at']), json.dumps(result),
        )
        return 'filled'


async def settle_copy_events(pool, source_account_id: int | None = None, now=None) -> dict:
    """Fetch distinct tickers outside transactions and recheck every ledger lock."""
    instant = as_utc(now) if now is not None else datetime.now(UTC)
    rows = await pool.fetch(
        'SELECT e.id,e.subscription_id,e.ticker,e.accepted_at,e.expires_at,s.account_id,s.source_account_id '
        'FROM sim_copy_event e JOIN sim_copy_subscription s ON s.id=e.subscription_id '
        "WHERE e.status='pending' AND e.accepted_at<$1 AND ($2::bigint IS NULL OR s.source_account_id=$2) "
        'ORDER BY e.id LIMIT $3',
        instant, source_account_id, MAX_COPY_EVENTS,
    )
    semaphore = asyncio.Semaphore(2)
    quotes = {}
    errors = []

    async def load(ticker):
        async with semaphore:
            try:
                quotes[ticker] = await fetch_bars(ticker, instant)
            except Exception as exc:
                errors.append({'ticker': ticker, 'error': type(exc).__name__})

    tickers = {r['ticker'] for r in rows if r['accepted_at'].replace(second=0, microsecond=0) +
               timedelta(minutes=2) <= instant < r['expires_at'] + COPY_CONFIRMATION_GRACE}
    try:
        async with asyncio.timeout(COPY_QUOTE_BUDGET_SECONDS):
            await asyncio.gather(*(load(ticker) for ticker in sorted(tickers)))
    except TimeoutError:
        errors.append({'error': 'copy_quote_budget_exhausted'})
    counts = dict.fromkeys(('filled','pending','skipped','expired','cancelled'), 0)
    for row in rows:
        try:
            status = await _settle_event(pool, row, quotes.get(row['ticker'], []), instant, live=now is None)
            if status in counts:
                counts[status] += 1
        except Exception as exc:
            errors.append({'event_id': row['id'], 'error': type(exc).__name__})
    return counts | {'errors': errors}
