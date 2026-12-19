"""Durable, owner-scoped bot configuration and runs. No provider calls here."""
from __future__ import annotations

import json
import os
import uuid
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo
from urllib.parse import urlsplit

from fastapi import HTTPException

from alpha_agent.api.byok import fetch_user_llm_credential, _PROVIDER_DEFAULTS
from alpha_agent.auth.crypto_box import CryptoError, encrypt
from alpha_agent.paper.accounts import resolve_account
from alpha_agent.paper.bot_models import BotConfig
from alpha_agent.paper.bot_outcomes import run_outcome
from alpha_agent.paper.market_clock import market_session, target_slot_times

ACTIVE = ('queued', 'running')
PUBLIC_RUN_COLUMNS = 'id,account_id,trigger,trading_session,status,stage,created_at,started_at,finished_at,expires_at,config_version,result,summary,error,provider,model,prompt_tokens,completion_tokens,llm_calls,diagnostics'
# Old no-trade runs had no explicit per-symbol receipts. Project only the ticker
# sets from their frozen input, never the account, strategy, quotes or full prompt.
PUBLIC_RUN_COLUMNS += """,CASE WHEN jsonb_typeof(context#>'{account,positions}')='array'
    THEN jsonb_array_length(context#>'{account,positions}') END AS occupied,
    CASE WHEN jsonb_typeof(context->'open_orders')='array'
    THEN jsonb_array_length(context->'open_orders') END AS pending,
    CASE WHEN result->'decision'->>'decision'='no_trade'
    AND NOT (result ? 'holding_reviews') AND NOT (context ? 'holding_research')
    THEN jsonb_build_object('held',jsonb_path_query_array(context,'$.account.positions[*].ticker'),
        'ranked',jsonb_path_query_array(context,'$.recommendations[*].ticker'),
        'usable',context->'research_usable_for_new_buy') END AS legacy_review_basis"""


def unpack(value):
    return json.loads(value) if isinstance(value, str) else (value or {})


def dump(value):
    return json.dumps(value, ensure_ascii=False, default=str, allow_nan=False)


def public_run(row):
    if row is None:
        return None
    result = dict(row)
    for key in ('context', 'config_snapshot', 'lease_token', 'lease_until'):
        result.pop(key, None)
    result['id'] = str(result['id'])
    result['result'] = unpack(result.get('result')) or None
    basis = unpack(result.pop('legacy_review_basis', None))
    if basis and result['result'] and 'holding_reviews' not in result['result']:
        ranked = set(basis.get('ranked') or [])
        result['result']['holding_reviews'] = {
            t: {'in_snapshot': t in ranked, 'evidence': [], 'citation': None, 'legacy': True,
                'status': 'not_confirmed' if t in ranked and basis.get('usable') else 'insufficient'}
            for t in (basis.get('held') or [])
        }
    diagnostics = unpack(result.pop('diagnostics', None))
    if diagnostics:
        result['result'] = {**(result['result'] or {}), 'diagnostics': diagnostics}
    return result


async def enrich_runs(pool, rows):
    """Join terminal order facts at read time; never mutate historical decisions."""
    runs = [public_run(row) for row in rows]
    if not runs:
        return runs
    orders = await pool.fetch(
        'SELECT id,bot_run_id,action_id,status,qty,filled_at,fill_price,transaction_cost,fail_reason '
        'FROM sim_order WHERE bot_run_id=ANY($1::uuid[]) ORDER BY id LIMIT 400',
        [uuid.UUID(r['id']) for r in runs])
    by_action = {(str(o['bot_run_id']), o['action_id']): dict(o) for o in orders}
    for row in runs:
        actual = [dict(o) for o in orders if str(o['bot_run_id']) == row['id']]
        filled = [o for o in actual if o['status'] == 'filled']
        row['order_summary'] = {
            'total': len(actual),
            **{state: sum(o['status'] == state for o in actual)
               for state in ('filled', 'pending', 'failed', 'expired', 'cancelled')},
            'filled_notional': (sum(o['qty'] * o['fill_price'] for o in filled)
                                if all(o['fill_price'] is not None for o in filled) else None),
            'paid_fees': (sum(o['transaction_cost'] for o in filled)
                          if all(o['transaction_cost'] is not None for o in filled) else None),
        }
        row['outcome'] = run_outcome(row)
        row.pop('occupied', None)
        row.pop('pending', None)
        result = row.get('result')
        if not result:
            continue
        for action in result.get('actions', []):
            order = by_action.get((row['id'], action.get('action_id')))
            if order:
                action.update(order_status=order['status'], filled_at=order['filled_at'],
                              filled_price=order['fill_price'], fee=order['transaction_cost'],
                              order_reason=order['fail_reason'])
    return runs


async def bot_account(pool, user_id, account_id):
    account = await resolve_account(pool, user_id, account_id)
    if account['kind'] != 'bot':
        raise HTTPException(400, '此操作仅适用于机器人账户')
    return account


async def credential(pool, user_id, provider, *, account_id=None, source='user'):
    if source == 'account':
        return await pool.fetchrow(
            'SELECT c.provider,c.base_url,c.ciphertext,c.nonce,c.last4 FROM sim_bot_credential c '
            'JOIN sim_account a ON a.id=c.account_id '
            "WHERE a.id=$1 AND a.user_id=$2 AND a.kind='bot' AND c.provider=$3",
            account_id, user_id, provider)
    if source != 'user':
        raise ValueError('invalid credential source')
    return await pool.fetchrow(
        'SELECT provider,model,base_url,ciphertext,nonce,last4 FROM user_byok '
        'WHERE user_id=$1 AND provider=$2', user_id, provider)


def next_wake(config, now=None):
    now = now or datetime.now(UTC)
    if not config.schedule_enabled:
        return None
    for offset in range(8):
        slots = target_slot_times(now + timedelta(days=offset))
        for name, enabled in [('open_after', config.open_enabled), ('close_before', config.close_enabled)]:
            stamp = datetime.fromisoformat(slots[name])
            if enabled and stamp > now:
                return stamp.isoformat()
    return None


async def get_config(pool, user_id, account_id):
    account = await bot_account(pool, user_id, account_id)
    row = await pool.fetchrow('SELECT * FROM sim_bot_config WHERE account_id=$1', account_id)
    if row:
        config = BotConfig.model_validate(unpack(row['config']))
        version = row['config_version']
    else:
        stored = await fetch_user_llm_credential(pool, user_id)
        provider = stored['provider'] if stored else 'kimi'
        model = (stored['model'] if stored else None) or _PROVIDER_DEFAULTS[provider]['model']
        config = BotConfig(provider=provider, model=model)
        version = 0
    if account and account.get('strategy') == 'tactical5':
        config.horizon_sessions = 5
        if not row:
            config.instructions = '按五个交易日复核短线模拟持仓。只在新证据支持时续持，考虑双边交易成本，允许保留现金。'
    stored = await credential(pool, user_id, config.provider, account_id=account_id,
                              source=config.credential_source)
    return {**config.model_dump(), 'account_id': account_id, 'config_version': version,
            'config_updated_at': row['updated_at'].isoformat() if row else None,
            'credential_configured': bool(stored), 'next_wake_at': next_wake(config),
            'credential_last4': stored.get('last4') if stored else None,
            'credential_base_url': stored.get('base_url') if stored else None,
            'market': market_session()}


async def save_config(pool, user_id, account_id, patch):
    current = await get_config(pool, user_id, account_id)
    patch = dict(patch)
    supplied = patch.pop('credential', None)
    config = BotConfig.model_validate({**{k: current[k] for k in BotConfig.model_fields}, **patch})
    encrypted = None
    if supplied is not None:
        if (config.credential_source != 'account' or not isinstance(supplied, dict)
                or set(supplied) - {'api_key', 'base_url'}):
            raise HTTPException(422, '独立密钥格式不正确')
        key = supplied.get('api_key')
        base_url = supplied.get('base_url') or None
        if (not isinstance(key, str) or not key.strip() or len(key) > 4096
                or (base_url is not None and (not isinstance(base_url, str) or len(base_url) > 500))):
            raise HTTPException(422, '独立密钥或服务地址格式不正确')
        if base_url:
            try:
                url = urlsplit(base_url)
                valid_url = (url.scheme == 'https' or (config.provider == 'ollama' and url.scheme == 'http'))
                valid_url = valid_url and bool(url.hostname) and not (url.username or url.password or url.query or url.fragment)
            except ValueError:
                valid_url = False
            if not valid_url:
                raise HTTPException(422, '服务地址须为不含账号、查询参数的 HTTPS 地址')
        master = os.environ.get('BYOK_MASTER_KEY')
        if not master:
            raise HTTPException(503, '服务器尚未配置密钥加密服务')
        try:
            ciphertext, nonce = encrypt(key.strip(), master.encode())
        except CryptoError:
            raise HTTPException(503, '服务器密钥加密服务配置异常') from None
        encrypted = (ciphertext, nonce, key.strip()[-4:], base_url)
    if encrypted is None and not await credential(
            pool, user_id, config.provider, account_id=account_id, source=config.credential_source):
        raise HTTPException(400, '所选模型服务尚未保存 BYOK，请先前往设置')
    if not config.model.strip():
        config.model = _PROVIDER_DEFAULTS[config.provider]['model']
    async with pool.acquire() as conn:
        async with conn.transaction():
            if config.schedule_enabled:
                await conn.fetchval('SELECT id FROM users WHERE id=$1 FOR UPDATE', user_id)
            locked = await conn.fetchrow('SELECT id,strategy FROM sim_account WHERE id=$1 AND user_id=$2 AND archived_at IS NULL FOR UPDATE', account_id, user_id)
            if not locked:
                raise HTTPException(404, '机器人账户不存在')
            if locked.get('strategy') == 'tactical5':
                config.horizon_sessions = 5
            if config.schedule_enabled and await conn.fetchval(
                    """SELECT count(*)>=2 FROM sim_bot_config c JOIN sim_account a ON a.id=c.account_id
                       WHERE a.user_id=$1 AND a.id<>$2 AND a.status='active'
                       AND c.config->>'schedule_enabled'='true'""", user_id, account_id):
                raise HTTPException(409, '最多同时启用两个定时机器人')
            if encrypted is not None:
                await conn.execute(
                    'INSERT INTO sim_bot_credential(account_id,provider,ciphertext,nonce,last4,base_url) '
                    'VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id) DO UPDATE SET '
                    'provider=EXCLUDED.provider,ciphertext=EXCLUDED.ciphertext,nonce=EXCLUDED.nonce,'
                    'last4=EXCLUDED.last4,base_url=EXCLUDED.base_url,encrypted_at=now(),last_used_at=NULL',
                    account_id, config.provider, *encrypted)
            await conn.execute(
                'INSERT INTO sim_bot_config(account_id,config) VALUES($1,$2::jsonb) '
                'ON CONFLICT(account_id) DO UPDATE SET config=EXCLUDED.config, '
                'config_version=sim_bot_config.config_version+1,updated_at=now()', account_id, dump(config.model_dump()))
    return await get_config(pool, user_id, account_id)


async def enqueue(pool, user_id, account_id, *, trigger='manual', slot_key=None, now=None):
    now = now or datetime.now(UTC)
    info = await get_config(pool, user_id, account_id)
    if not info['credential_configured']:
        raise HTTPException(400, '缺少 BYOK，请先在设置保存模型密钥')
    if not info['config_version']:
        info = await save_config(pool, user_id, account_id, {})
    config = BotConfig.model_validate({k: info[k] for k in BotConfig.model_fields})
    session = now.astimezone(ZoneInfo('America/New_York')).date()
    expires = now + timedelta(minutes=12)
    market = market_session(now)
    if market['is_open']:
        expires = min(expires, datetime.fromisoformat(market['close_at']) - timedelta(minutes=1))
    if expires <= now:
        raise HTTPException(409, '临近闭市，本次不创建过期交易计划')
    async with pool.acquire() as conn:
        async with conn.transaction():
            account = await conn.fetchrow('SELECT * FROM sim_account WHERE id=$1 AND user_id=$2 FOR UPDATE', account_id, user_id)
            if account is None or account['kind'] != 'bot' or account['status'] != 'active':
                raise HTTPException(409, '机器人账户当前不可运行')
            active = await conn.fetchrow("SELECT * FROM sim_bot_run WHERE account_id=$1 AND status IN ('queued','running')", account_id)
            if active:
                return {**public_run(active), 'queue_created': False}
            if slot_key:
                prior = await conn.fetchrow('SELECT * FROM sim_bot_run WHERE slot_key=$1', slot_key)
                if prior:
                    return {**public_run(prior), 'queue_created': False}
            count = await conn.fetchval('SELECT count(*) FROM sim_bot_run WHERE account_id=$1 AND trading_session=$2', account_id, session)
            if count >= config.max_daily_runs:
                raise HTTPException(429, '本交易日唤起额度已用完')
            row = await conn.fetchrow(
                'INSERT INTO sim_bot_run(id,account_id,trigger,slot_key,trading_session,expires_at,config_version,config_snapshot,provider,model) '
                'VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING *',
                uuid.uuid4(), account_id, trigger, slot_key, session, expires,
                info['config_version'], dump(config.model_dump()), config.provider, config.model)
    return {**public_run(row), 'queue_created': True}


async def get_run(pool, user_id, account_id, run_id):
    await bot_account(pool, user_id, account_id)
    row = await pool.fetchrow(f'SELECT {PUBLIC_RUN_COLUMNS},context FROM sim_bot_run WHERE id=$1 AND account_id=$2', uuid.UUID(str(run_id)), account_id)
    if row is None:
        raise HTTPException(404, '运行记录不存在')
    from alpha_agent.paper.bot_evidence import ticker_reviews
    packet = dict(row)
    context = unpack(packet.pop('context', None))
    result = unpack(packet['result'])
    if context and result:
        packet['result'] = {**result, 'ticker_reviews': ticker_reviews(context, result)}
    return packet


async def claim(pool, run_id=None):
    token = uuid.uuid4()
    row = await pool.fetchrow(
        "UPDATE sim_bot_run SET status='running',started_at=COALESCE(started_at,now()), "
        "lease_until=now()+interval '290 seconds',lease_token=$1 "
        "WHERE id=(SELECT id FROM sim_bot_run WHERE status IN ('queued','running') "
        "AND (lease_until IS NULL OR lease_until<now()) AND ($2::uuid IS NULL OR id=$2) "
        "ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *",
        token, uuid.UUID(str(run_id)) if run_id else None)
    return dict(row) if row else None


async def finish(pool, run, status, *, summary='', error=None, result=None):
    await record_stage(pool, run)
    await pool.execute(
        'UPDATE sim_bot_run SET status=$3,stage=$3,summary=$4,error=$5,result=COALESCE($6::jsonb,result),'
        'finished_at=now(),lease_until=NULL,lease_token=NULL '
        "WHERE id=$1 AND lease_token=$2 AND status='running'",
        run['id'], run['lease_token'], status, summary[:1600], error[:500] if error else None,
        dump(result) if result is not None else None)


async def finish_empty_output(pool, run, *, attempt, summary, error, result, model_output,
                              prompt_tokens, completion_tokens):
    """Persist the paid blank response and terminal state in one guarded write."""
    return await pool.fetchval(
        "UPDATE sim_bot_run SET status='failed',stage='failed',summary=$3,error=$4,result=$5::jsonb,"
        "finished_at=now(),lease_until=NULL,lease_token=NULL,"
        "prompt_tokens=CASE WHEN prompt_tokens::bigint+$6::bigint<=2147483647 "
        "THEN (prompt_tokens::bigint+$6::bigint)::integer ELSE prompt_tokens END,"
        "completion_tokens=CASE WHEN completion_tokens::bigint+$7::bigint<=2147483647 "
        "THEN (completion_tokens::bigint+$7::bigint)::integer ELSE completion_tokens END,"
        "diagnostics=jsonb_set(diagnostics || $8::jsonb,'{stages}',"
        "COALESCE(diagnostics->'stages','[]'::jsonb) || $9::jsonb) "
        "WHERE id=$1 AND lease_token=$2 AND status='running' AND lease_until>now() AND llm_calls=$10 RETURNING id",
        run['id'], run['lease_token'], summary[:1600], error[:500], dump(result), prompt_tokens, completion_tokens,
        dump({'model_output': model_output}), dump(_stage_events(run)), attempt,
    )


async def release(pool, run, stage):
    await record_stage(pool, run)
    await pool.execute("UPDATE sim_bot_run SET stage=$3,lease_until=NULL,lease_token=NULL WHERE id=$1 AND lease_token=$2 AND status='running'",
                       run['id'], run['lease_token'], stage)


def _stage_events(run):
    started = run.get('_step_started_at')
    if started is None:
        return []
    ended = datetime.now(UTC)
    return [{'stage': run['stage'], 'started_at': started.isoformat(), 'finished_at': ended.isoformat(),
             'duration_ms': round((ended-started).total_seconds()*1000)}]


async def record_stage(pool, run):
    events = _stage_events(run)
    if not events:
        return
    await pool.execute(
        "UPDATE sim_bot_run SET diagnostics=jsonb_set(diagnostics,'{stages}',"
        "COALESCE(diagnostics->'stages','[]'::jsonb) || $3::jsonb) "
        "WHERE id=$1 AND lease_token=$2 AND status='running'",
        run['id'], run['lease_token'], dump(events))


async def diagnose(pool, run, values):
    await pool.execute("UPDATE sim_bot_run SET diagnostics=diagnostics || $3::jsonb "
                       "WHERE id=$1 AND lease_token=$2 AND status='running'",
                       run['id'], run['lease_token'], dump(values))
