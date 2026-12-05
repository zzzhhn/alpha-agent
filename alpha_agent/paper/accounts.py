"""Persistent account identity and ownership for the simulated paper ledger."""
from __future__ import annotations

import math
from typing import Any

from fastapi import HTTPException


async def resolve_account(
    pool: Any, user_id: int, account_id: int | None = None,
) -> dict[str, Any]:
    """Resolve an owned account. Omitted identity always means the human book.

    Explicit IDs never create anything and deliberately use the same 404 for a
    missing account and another user's account. ``pool`` may be a connection
    inside the caller's short ledger transaction.
    """
    if account_id is not None:
        row = await pool.fetchrow(
            "SELECT * FROM sim_account WHERE id=$1 AND user_id=$2",
            account_id, user_id,
        )
        if row is None:
            raise HTTPException(status_code=404, detail="account not found")
        return dict(row)

    row = await pool.fetchrow(
        "SELECT * FROM sim_account WHERE user_id = $1 AND kind = 'human' AND is_default", user_id,
    )
    if row is None:
        # A concurrent first visit must return the existing book, not replace
        # its cash, reset cohort, name, or any other durable account state.
        row = await pool.fetchrow(
            "INSERT INTO sim_account (user_id, kind, name) "
            "VALUES ($1, 'human', 'Human account') "
            "ON CONFLICT (user_id, kind) WHERE is_default DO UPDATE SET user_id=EXCLUDED.user_id "
            "RETURNING *",
            user_id,
        )
    if row is None:
        raise HTTPException(status_code=500, detail="failed to create sim account")
    return dict(row)


async def create_bot_account(
    pool: Any, user_id: int, name: str, initial_cash: float,
) -> dict[str, Any]:
    """Create the user's one bot book, or return it without changing history."""
    name = name.strip()
    if not name or len(name) > 80:
        raise HTTPException(status_code=400, detail="name must contain 1 to 80 characters")
    if not math.isfinite(initial_cash) or initial_cash <= 0:
        raise HTTPException(status_code=400, detail="initial_cash must be finite and positive")
    row = await pool.fetchrow(
        "INSERT INTO sim_account (user_id, kind, name, initial_cash, cash) "
        "VALUES ($1, 'bot', $2, $3, $3) "
        "ON CONFLICT (user_id, kind) WHERE is_default DO UPDATE SET user_id=EXCLUDED.user_id "
        "RETURNING *",
        user_id, name, initial_cash,
    )
    if row is None:
        raise HTTPException(status_code=500, detail="failed to create bot account")
    return dict(row)


async def create_account(pool, user_id, body):
    name = body.name.strip()
    if not name or (body.kind != 'bot' and body.strategy != 'standard'):
        raise HTTPException(422, '账户名称或策略无效')
    async with pool.acquire() as conn, conn.transaction():
        await conn.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', user_id)
        prior = await conn.fetchrow('SELECT * FROM sim_account WHERE user_id=$1 AND request_id=$2',
                                    user_id, body.request_id)
        if prior:
            if (prior['kind'], prior['initial_cash'], prior['strategy']) != (body.kind, body.initial_cash, body.strategy):
                raise HTTPException(409, '创建请求已使用')
            return dict(prior)
        slots = await conn.fetch('SELECT slot FROM sim_account WHERE user_id=$1 AND kind=$2 AND slot IS NOT NULL',
                                 user_id, body.kind)
        free = sorted(set(range(1, 6)) - {r['slot'] for r in slots})
        if not free:
            raise HTTPException(409, '该类型最多五个账户')
        return dict(await conn.fetchrow(
            'INSERT INTO sim_account(user_id,kind,name,initial_cash,cash,slot,is_default,strategy,request_id) '
            'VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8) RETURNING *',
            user_id, body.kind, name, body.initial_cash, free[0], not slots, body.strategy, body.request_id))


async def guard_no_copy(conn, account_id):
    if await conn.fetchval("""SELECT EXISTS (SELECT 1 FROM sim_copy_subscription
            WHERE (account_id=$1 OR source_account_id=$1) AND status IN ('active','paused'))""",
            account_id) is True:
        raise HTTPException(409, '请先停止关联的跟单，暂停仍会保留仓位')


async def change_account(pool, user_id, account_id, body):
    async with pool.acquire() as conn, conn.transaction():
        await conn.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', user_id)
        row = await conn.fetchrow('SELECT * FROM sim_account WHERE user_id=$1 AND id=$2 FOR UPDATE',
                                  user_id, account_id)
        if not row:
            raise HTTPException(404, 'account not found')
        if row['archived_at']:
            raise HTTPException(409, '已归档账户只读')
        if not body.archive:
            if not (body.name or '').strip():
                raise HTTPException(422, '请填写账户名称')
            return dict(await conn.fetchrow('UPDATE sim_account SET name=$2 WHERE id=$1 RETURNING *',
                                            account_id, body.name.strip()))
        await guard_no_copy(conn, account_id)
        if await conn.fetchval("SELECT EXISTS(SELECT 1 FROM sim_order WHERE account_id=$1 AND status='pending') "
                               "OR EXISTS(SELECT 1 FROM sim_bot_run WHERE account_id=$1 AND status IN ('queued','running'))",
                               account_id):
            raise HTTPException(409, '请先处理挂单或等待机器人完成')
        if row['kind'] == 'human' and row['is_default'] and not await conn.fetchval(
                "SELECT 1 FROM sim_account WHERE user_id=$1 AND kind='human' AND slot IS NOT NULL AND id<>$2",
                user_id, account_id):
            raise HTTPException(409, '请保留至少一个人类账户')
        await conn.execute("""UPDATE sim_bot_config SET config=config || '{"schedule_enabled":false}'::jsonb,
                            config_version=config_version+1,updated_at=now() WHERE account_id=$1""", account_id)
        archived = await conn.fetchrow("UPDATE sim_account SET archived_at=now(),slot=NULL,is_default=false,"
                                       "status='disabled' WHERE id=$1 RETURNING *", account_id)
        if row['is_default']:
            await conn.execute('UPDATE sim_account SET is_default=true WHERE id=(SELECT id FROM sim_account '
                               'WHERE user_id=$1 AND kind=$2 AND slot IS NOT NULL ORDER BY slot LIMIT 1)',
                               user_id, row['kind'])
        return dict(archived)
