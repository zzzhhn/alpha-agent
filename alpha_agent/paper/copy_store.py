"""Owner-scoped simulated copy sleeve controls and preview confirmation."""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from alpha_agent.paper.bot_valuation import CORPORATE_ACTION_BLOCKED
from alpha_agent.paper.copy_math import MAX_COPY_POSITIONS, MAX_COPY_SHARES, execution_window, portfolio_value

Budget = Annotated[float, Field(gt=0, le=100_000_000, allow_inf_nan=False, strict=True)]
Weight = Annotated[float, Field(gt=0, le=1, allow_inf_nan=False, strict=True)]
AccountId = Annotated[int, Field(gt=0, le=2**63-1, strict=True)]
Token = Annotated[str, Field(min_length=3, max_length=128)]
OPEN = "status IN ('active','paused')"


class Options(BaseModel):
    model_config = ConfigDict(extra='forbid')
    budget: Budget | None = None
    ratio: Weight | None = None
    max_weight: Weight | None = None

    @field_validator('budget')
    @classmethod
    def cents(cls, value):
        if value is not None and (value < .01 or value != round(value, 2)):
            raise ValueError('budget must be a positive amount in whole cents')
        return value


class Start(Options):
    source_account_id: AccountId
    budget: Budget
    ratio: Weight
    max_weight: Weight
    preview_token: Token | None = None


class Preview(Options):
    source_account_id: AccountId | None = None


class Update(Options):
    status: Literal['active','paused'] | None = None


class Confirm(BaseModel):
    model_config = ConfigDict(extra='forbid')
    preview_token: Token


def conflict(reason: str) -> HTTPException:
    return HTTPException(409, detail=reason)


async def human_account(conn, user_id: int, account_id: int, *, lock: bool = False, include_archived: bool = False):
    row = await conn.fetchrow(
        "SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 AND kind='human'"
        + ('' if include_archived else ' AND archived_at IS NULL')
        + (' FOR UPDATE' if lock else ''), account_id, user_id,
    )
    if row is None:
        raise HTTPException(404, detail='account_not_found')
    return row


async def source_account(conn, user_id: int, account_id: int, *, lock: bool = False):
    row = await conn.fetchrow(
        "SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 AND kind='bot' AND archived_at IS NULL"
        + (' FOR UPDATE' if lock else ''), account_id, user_id,
    )
    if row is None:
        raise HTTPException(404, detail='source_bot_not_found')
    if row['status'] != 'active':
        raise conflict('source_bot_not_active')
    return row


async def subscription(conn, account, *, lock: bool = False):
    return await conn.fetchrow(
        f'SELECT * FROM sim_copy_subscription WHERE account_id=$1 AND account_cohort_id=$2 AND {OPEN}'
        + (' FOR UPDATE' if lock else ''), account['id'], account['reset_count'],
    )


async def positions(conn, sid):
    return await conn.fetch('SELECT * FROM sim_copy_position WHERE subscription_id=$1 ORDER BY ticker', sid)


async def available_cash(conn, account) -> float:
    # Daily market and limit submission do not durably reserve cash. Cash in
    # the presence of a pending buy is consequently not safe to reallocate.
    if account['archived_at'] or account['status'] != 'active':
        return 0.0
    pending = await conn.fetchval(
        "SELECT EXISTS(SELECT 1 FROM sim_order WHERE account_id=$1 AND cohort_id=$2 "
        "AND status='pending' AND side='buy')", account['id'], account['reset_count'],
    )
    return 0.0 if pending else max(0.0, float(account['cash']))


async def state(conn, account, current=None) -> dict:
    current = await subscription(conn, account) if current is None else current
    view = None
    reserved = await available_cash(conn, account)
    if current:
        lots = await positions(conn, current['id'])
        nav = portfolio_value(current['cash'], lots, datetime.now(UTC))
        fields = ('id','source_account_id','status','budget','ratio','max_weight','cash',
                  'fees','slippage_cost','created_at','updated_at')
        view = {k: current[k] for k in fields} | {
            'nav': nav, 'realized_pnl': sum(p['realized_pnl'] for p in lots),
            'nav_as_of': min((p['mark_at'] for p in lots if p['qty']), default=None) if nav is not None else None,
            'positions': [dict(lot) for lot in lots if lot['qty'] > 0],
        }
    return {'subscription': view, 'available_cash': reserved}


async def read_state(pool, user_id, account_id):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        return await state(conn, await human_account(conn, user_id, account_id, include_archived=True))


def _settings(options, current=None) -> dict:
    values = {k: getattr(options, k) for k in ('budget','ratio','max_weight')}
    if current:
        values = {k: current[k] if v is None else v for k, v in values.items()}
    if None in values.values():
        raise HTTPException(422, detail='copy_settings_required')
    return values


def _sign(payload: dict, expires: int) -> str:
    secret = os.environ.get('NEXTAUTH_SECRET')
    if not secret:
        raise HTTPException(503, detail='copy_preview_unavailable')
    blob = json.dumps(payload, sort_keys=True, separators=(',', ':'), default=str, allow_nan=False)
    digest = hmac.new(secret.encode(), f'paper-copy-v1:{expires}:{blob}'.encode(), hashlib.sha256).hexdigest()
    return f'{expires}.{digest}'


def _verify(token: str, payload: dict, now: datetime):
    try:
        expires = int(token.split('.', 1)[0])
        if not (now.timestamp() <= expires <= (now + timedelta(minutes=5)).timestamp()):
            raise ValueError
        if not hmac.compare_digest(token, _sign(payload, expires)):
            raise ValueError
    except (ValueError, TypeError):
        raise conflict('copy_preview_expired_or_changed') from None


async def _plan(conn, account, source, cfg, current, now) -> tuple[dict, list[dict], list[str]]:
    source_lots = await conn.fetch(
        'SELECT * FROM sim_position WHERE account_id=$1 AND cohort_id=$2 AND qty>0 ORDER BY ticker',
        source['id'], source['reset_count'],
    )
    copy_lots = await positions(conn, current['id']) if current else []
    held = {p['ticker']: p for p in copy_lots if p['qty']}
    source_nav = portfolio_value(source['cash'], source_lots, now)
    sleeve_cash = current['cash'] + cfg['budget'] - current['budget'] if current else cfg['budget']
    sleeve_nav = portfolio_value(sleeve_cash, copy_lots, now)
    warnings = []
    targets: dict[str, dict] = {}
    if source_nav is None or source_nav <= 0 or sleeve_nav is None or sleeve_nav <= 0:
        warnings.append('copy_preview_marks_unavailable')
    elif any(not p['instrument_id'] for p in source_lots) or len(source_lots) > MAX_COPY_POSITIONS:
        warnings.append('copy_preview_instrument_unavailable')
    else:
        for lot in source_lots:
            weight = min(cfg['max_weight'], lot['qty'] * lot['mark_price'] / source_nav * cfg['ratio'])
            target = min(MAX_COPY_SHARES, math.floor(sleeve_nav * weight / lot['mark_price']))
            targets[lot['ticker']] = {'target_qty': target, 'reference_price': lot['mark_price'],
                                      'instrument_id': lot['instrument_id']}
    if current and await conn.fetchval(
        "SELECT EXISTS(SELECT 1 FROM sim_copy_event WHERE subscription_id=$1 AND status='pending')", current['id'],
    ):
        warnings.append('copy_pending_events')
    if current and current['status'] != 'active':
        warnings.append('copy_not_active')
    if current and cfg != {k: current[k] for k in cfg}:
        warnings.append('save_copy_settings_before_realign')
    if (cfg['budget'] > await available_cash(conn, account)) and not current:
        warnings.append('copy_budget_exceeds_available_cash')
    if account['status'] != 'active':
        warnings.append('human_account_not_active')
    items = []
    if not warnings or not any(w in warnings for w in ('copy_preview_marks_unavailable','copy_preview_instrument_unavailable')):
        for ticker in sorted(set(targets) | set(held)):
            old = held.get(ticker)
            target = targets.get(ticker) or {'target_qty': 0, 'reference_price': old['mark_price'],
                                            'instrument_id': old['instrument_id']}
            current_qty = old['qty'] if old else 0
            items.append(dict(target) | {'ticker': ticker, 'current_qty': current_qty,
                                        'delta_qty': target['target_qty'] - current_qty})
    payload = {
        'account': [account['id'], account['user_id'], account['reset_count']],
        'source': [source['id'], source['reset_count'], source_nav, source['cash']],
        'settings': cfg,
        'subscription': [current['id'], current['updated_at'], sleeve_nav] if current else None,
        'items': items,
    }
    return payload, items, warnings


async def _lock_pair(conn, user_id, account_id, source_id):
    # Source lock serializes creation/realignment with actual bot fills and
    # source reset/archive. It always precedes the human and sleeve locks.
    source = await source_account(conn, user_id, source_id, lock=True)
    account = await human_account(conn, user_id, account_id, lock=True)
    if account['status'] != 'active':
        raise conflict('human_account_not_active')
    return account, source


async def preview(pool, user_id, account_id, body: Preview):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        account = await human_account(conn, user_id, account_id)
        current = await subscription(conn, account)
        source_id = body.source_account_id or (current['source_account_id'] if current else None)
        if source_id is None:
            raise HTTPException(422, detail='source_bot_required')
        if current and source_id != current['source_account_id']:
            raise conflict('stop_current_copy_first')
        source = await source_account(conn, user_id, source_id)
        now = datetime.now(UTC)
        cfg = _settings(body, current)
        payload, items, warnings = await _plan(conn, account, source, cfg, current, now)
        expires = int((now + timedelta(minutes=5)).timestamp())
        return {'preview_token': None if warnings else _sign(payload, expires), 'items': items,
                'warnings': warnings, 'expires_at': datetime.fromtimestamp(expires, UTC)}


async def _queue_plan(conn, source, sid, items, now, *, kind: str) -> int:
    accepted, expires, _ = execution_window(now, allow_next_session=True)
    bot_settings = await conn.fetchval('SELECT config FROM sim_bot_config WHERE account_id=$1', source['id'])
    bot_settings = json.loads(bot_settings) if isinstance(bot_settings, str) else (bot_settings or {})
    from alpha_agent.paper.bot_models import BotConfig

    costs = BotConfig.model_validate(bot_settings)
    rows = [(sid, kind, item['ticker'], item['instrument_id'], 'buy' if item['delta_qty'] > 0 else 'sell',
             abs(item['delta_qty']), costs.fee_bps, costs.slippage_bps, now, accepted, expires)
            for item in sorted(items, key=lambda t: (t['delta_qty'] > 0, t['ticker'])) if item['delta_qty']]
    if rows:
        await conn.executemany(
            'INSERT INTO sim_copy_event (subscription_id,kind,ticker,instrument_id,side,requested_qty,fee_bps,'
            'slippage_bps,created_at,accepted_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', rows,
        )
    return len(rows)


async def start(pool, user_id, account_id, body: Start):
    async with pool.acquire() as conn, conn.transaction():
        account, source = await _lock_pair(conn, user_id, account_id, body.source_account_id)
        if await subscription(conn, account, lock=True):
            raise conflict('copy_already_started')
        if body.budget > await available_cash(conn, account):
            raise conflict('copy_budget_exceeds_available_cash')
        cfg = _settings(body)
        now = datetime.now(UTC)
        items = []
        if body.preview_token:
            payload, items, warnings = await _plan(conn, account, source, cfg, None, now)
            if warnings:
                raise conflict(warnings[0])
            _verify(body.preview_token, payload, now)
        current = await conn.fetchrow(
            'INSERT INTO sim_copy_subscription (account_id,source_account_id,account_cohort_id,source_cohort_id,'
            'budget,ratio,max_weight,cash,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$5,$8,$8) RETURNING *',
            account_id, source['id'], account['reset_count'], source['reset_count'],
            body.budget, body.ratio, body.max_weight, now,
        )
        await conn.execute('UPDATE sim_account SET cash=cash-$2 WHERE id=$1', account_id, body.budget)
        queued = await _queue_plan(conn, source, current['id'], items, now, kind='initial_sync') if items else 0
        return (await state(conn, dict(account) | {'cash': account['cash'] - body.budget}, current)) | {'queued_count': queued}


async def _cancel_pending(conn, sid, reason):
    await conn.execute("UPDATE sim_copy_event SET status='cancelled',reason=$2 WHERE subscription_id=$1 AND status='pending'",
                       sid, reason)


async def update(pool, user_id, account_id, body: Update):
    async with pool.acquire() as conn, conn.transaction():
        account = await human_account(conn, user_id, account_id, lock=True)
        current = await subscription(conn, account, lock=True)
        if not current:
            raise conflict('copy_not_started')
        if account['status'] != 'active':
            raise conflict('human_account_not_active')
        cfg = _settings(body, current)
        status = body.status or current['status']
        delta = float(round(cfg['budget'] - current['budget'], 2))
        if (delta > 0 and delta > await available_cash(conn, account)) or -delta > current['cash']:
            raise conflict('copy_budget_exceeds_available_cash' if delta > 0 else 'copy_budget_locked_in_positions')
        if status == current['status'] and all(cfg[k] == current[k] for k in cfg):
            return await state(conn, account, current)
        if delta:
            await conn.execute('UPDATE sim_account SET cash=cash-$2 WHERE id=$1', account_id, delta)
        await _cancel_pending(conn, current['id'], 'copy_paused' if status == 'paused' else 'copy_settings_changed')
        current = await conn.fetchrow(
            'UPDATE sim_copy_subscription SET budget=$2,ratio=$3,max_weight=$4,status=$5,cash=cash+$6,updated_at=$7 '
            'WHERE id=$1 RETURNING *', current['id'], cfg['budget'], cfg['ratio'], cfg['max_weight'], status, delta, datetime.now(UTC),
        )
        return await state(conn, dict(account) | {'cash': account['cash'] - delta}, current)


async def realign(pool, user_id, account_id, token: str):
    async with pool.acquire() as conn, conn.transaction():
        current = await subscription(conn, await human_account(conn, user_id, account_id))
        if not current:
            raise conflict('copy_not_started')
        account, source = await _lock_pair(conn, user_id, account_id, current['source_account_id'])
        locked = await subscription(conn, account, lock=True)
        if not locked or locked['id'] != current['id'] or locked['source_cohort_id'] != source['reset_count']:
            raise conflict('copy_preview_expired_or_changed')
        now = datetime.now(UTC)
        cfg = {k: locked[k] for k in ('budget','ratio','max_weight')}
        payload, items, warnings = await _plan(conn, account, source, cfg, locked, now)
        if warnings:
            raise conflict(warnings[0])
        _verify(token, payload, now)
        queued = await _queue_plan(conn, source, locked['id'], items, now, kind='realign')
        locked = await conn.fetchrow('UPDATE sim_copy_subscription SET updated_at=$2 WHERE id=$1 RETURNING *', locked['id'], now)
        return (await state(conn, account, locked)) | {'queued_count': queued}


async def stop(pool, user_id, account_id):
    async with pool.acquire() as conn, conn.transaction():
        account = await human_account(conn, user_id, account_id, lock=True)
        current = await subscription(conn, account, lock=True)
        if not current:
            return (await state(conn, account)) | {'released_cash': 0.0, 'released_positions': 0}
        await _cancel_pending(conn, current['id'], 'copy_stopped')
        # Release inventory with its existing cost basis and realized history.
        # No trade, quote, or artificial P&L is created when stopping a sleeve.
        lots = await positions(conn, current['id'])
        for lot in lots:
            if not lot['qty'] and not lot['realized_pnl']:
                continue
            manual = await conn.fetchrow(
                'SELECT instrument_id,qty FROM sim_position WHERE account_id=$1 AND cohort_id=$2 AND ticker=$3 FOR UPDATE',
                account_id, account['reset_count'], lot['ticker'],
            )
            if manual and manual['qty'] and lot['qty'] and manual['instrument_id'] not in (None, lot['instrument_id']):
                raise conflict('copy_position_identity_mismatch')
            if manual and manual['qty'] + lot['qty'] > MAX_COPY_SHARES:
                raise conflict('copy_position_quantity_overflow')
        await conn.execute(
            'INSERT INTO sim_position (account_id,cohort_id,ticker,instrument_id,qty,avg_cost,realized_pnl,price_quality) '
            'SELECT $1,$2,ticker,instrument_id,qty,avg_cost,realized_pnl,price_quality FROM sim_copy_position '
            'WHERE subscription_id=$3 AND (qty>0 OR realized_pnl<>0) '
            'ON CONFLICT (account_id,cohort_id,ticker) DO UPDATE SET '
            'avg_cost=CASE WHEN sim_position.qty+EXCLUDED.qty=0 THEN 0 ELSE '
            '(sim_position.qty::float8*sim_position.avg_cost+EXCLUDED.qty::float8*EXCLUDED.avg_cost)'
            '/(sim_position.qty+EXCLUDED.qty) END, qty=sim_position.qty+EXCLUDED.qty, '
            'realized_pnl=sim_position.realized_pnl+EXCLUDED.realized_pnl, '
            'instrument_id=CASE WHEN sim_position.qty=0 AND EXCLUDED.qty>0 THEN EXCLUDED.instrument_id '
            'ELSE COALESCE(sim_position.instrument_id,EXCLUDED.instrument_id) END, '
            'price_quality=CASE WHEN EXCLUDED.qty>0 AND EXCLUDED.price_quality=$4 THEN $4 ELSE sim_position.price_quality END, '
            'updated_at=now()', account_id, account['reset_count'], current['id'], CORPORATE_ACTION_BLOCKED,
        )
        await conn.execute('UPDATE sim_account SET cash=cash+$2 WHERE id=$1', account_id, current['cash'])
        await conn.execute("UPDATE sim_copy_subscription SET status='stopped',cash=0,stopped_at=now(),updated_at=now() WHERE id=$1", current['id'])
        return (await state(conn, dict(account) | {'cash': account['cash'] + current['cash']})) | {
            'released_cash': current['cash'], 'released_positions': sum(lot['qty'] > 0 for lot in lots),
        }


async def read_events(pool, user_id, account_id, limit, before_id):
    async with pool.acquire() as conn, conn.transaction(isolation='repeatable_read', readonly=True):
        account = await human_account(conn, user_id, account_id, include_archived=True)
        rows = await conn.fetch(
            'SELECT e.id,e.subscription_id,e.source_order_id,e.kind,e.ticker,e.side,e.status,e.reason,'
            'e.source_qty,e.source_position_qty,e.source_pre_nav,e.source_price,e.source_filled_at,e.requested_qty,'
            'e.fill_qty,e.fill_price,e.fee,e.slippage_cost,e.filled_at,e.created_at,e.accepted_at,e.expires_at '
            'FROM sim_copy_event e JOIN sim_copy_subscription s ON e.subscription_id=s.id '
            'WHERE s.account_id=$1 AND s.account_cohort_id=$2 AND ($3::bigint IS NULL OR e.id<$3) '
            'ORDER BY e.id DESC LIMIT $4', account_id, account['reset_count'], before_id, limit + 1,
        )
    return {'events': [dict(row) for row in rows[:limit]], 'next_before_id': rows[limit-1]['id'] if len(rows) > limit else None}
