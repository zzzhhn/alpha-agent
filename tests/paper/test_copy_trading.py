"""Local Postgres + stubbed raw bars; no remote accounts or quotes."""
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException

from alpha_agent.api.routes import paper as api
from alpha_agent.api.routes.cron_routes import _run_paper_fill_locked, _write_paper_equity_snapshots
from alpha_agent.paper import bot_execution, copy_execution, copy_store, copy_valuation
from alpha_agent.paper.accounts import guard_no_copy
from alpha_agent.paper.copy_math import capped_buy, execution_window, proportional_sell
from alpha_agent.paper.intraday import EXECUTION_MODEL

NOW = datetime(2026, 11, 2, 15, tzinfo=UTC)
AFTER_CLOSE = datetime(2026, 11, 2, 21, 30, tzinfo=UTC)


@pytest.fixture
def clock(monkeypatch):
    clock = {'at': NOW}

    class FrozenClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock['at'] if tz else clock['at'].replace(tzinfo=None)

    monkeypatch.setattr(copy_store, 'datetime', FrozenClock)
    monkeypatch.setattr(api, 'latest_completed_xnys_session', lambda at=None: NOW.date())
    monkeypatch.setenv('NEXTAUTH_SECRET', 'test-only-copy-secret')
    return clock


def bar(minute: int, price: float, **overrides):
    opening = NOW + timedelta(minutes=minute)
    closing = opening + timedelta(minutes=1)
    return {'start': opening.isoformat(), 'end': closing.isoformat(), 'fetched_at': closing.isoformat(),
            'open': price, 'close': price, 'low': price, 'high': price, 'source': 'test:raw',
            'price_basis': 'raw_unadjusted', 'dividends': 0, 'stock_splits': 0,
            'corporate_actions_known': True, **overrides}


async def seed(pool):
    uid = await pool.fetchval("INSERT INTO users(email) VALUES('copy@test.example') RETURNING id")
    human = await pool.fetchval(
        "INSERT INTO sim_account(user_id,kind,initial_cash,cash,created_at) "
        "VALUES($1,'human',10000,9745,$2) RETURNING id", uid, NOW - timedelta(days=2),
    )
    bot = await pool.fetchval(
        "INSERT INTO sim_account(user_id,kind,initial_cash,cash,created_at) "
        "VALUES($1,'bot',10000,10000,$2) RETURNING id", uid, NOW - timedelta(days=2),
    )
    instrument = await pool.fetchval('INSERT INTO sim_instrument(ticker) VALUES($1) RETURNING id', 'AAPL')
    await pool.execute("INSERT INTO sim_position(account_id,ticker,qty,avg_cost) VALUES($1,'AAPL',3,85)", human)
    await pool.execute("INSERT INTO daily_prices(ticker,date,close) VALUES('AAPL',$1,120)", NOW.date())
    return uid, human, bot, instrument


async def source_order(pool, bot, instrument, side, qty, accepted: int):
    timestamp = NOW + timedelta(minutes=accepted, seconds=5)
    run = uuid4()
    await pool.execute(
        'INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,expires_at,config_version,config_snapshot,status) '
        "VALUES($1,$2,'manual',$3,$4,1,'{}'::jsonb,'stopped')", run, bot, NOW.date(), timestamp + timedelta(minutes=20),
    )
    return await pool.fetchval(
        'INSERT INTO sim_order(account_id,ticker,side,order_type,qty,signal_date,bot_run_id,action_id,'
        'instrument_id,execution_model,accepted_at,expires_at,slippage_bps) '
        "VALUES($1,'AAPL',$2,'market',$3,$4,$5,'action',$6,$7,$8,$9,5) RETURNING id",
        bot, side, qty, NOW.date(), run, instrument, EXECUTION_MODEL, timestamp, timestamp + timedelta(minutes=20),
    )


def options(bot):
    return dict(source_account_id=bot, budget=5000, ratio=1.0, max_weight=.4)


async def test_copy_fill_lifecycle_keeps_manual_and_copy_separate(applied_db, monkeypatch, clock):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=4) as pool:
        uid, human, bot, instrument = await seed(pool)
        started = await copy_store.start(pool, uid, human, copy_store.Start(**options(bot)))
        assert started['subscription']['cash'] == 5000 and started['available_cash'] == 4745
        assert await pool.fetchval('SELECT cash FROM sim_account WHERE id=$1', human) == 4745
        initial = await api._read_account(pool, uid, human, now=AFTER_CLOSE)
        assert (initial.cash, initial.available_cash, initial.reserved_cash, initial.portfolio_value) == (9745, 4745, 5000, 10105)
        order_id = await source_order(pool, bot, instrument, 'buy', 20, 0)
        source_bars = [bar(1, 100)]

        async def bot_quotes(*_):
            return source_bars

        async def copy_quotes(*_):
            return [bar(1, 100), bar(4, 110), bar(9, 120)]

        monkeypatch.setattr(bot_execution, 'fetch_bars', bot_quotes)
        monkeypatch.setattr(copy_execution, 'fetch_bars', copy_quotes)
        first = await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=3))
        assert first['filled'] == 1 and not first['errors']
        queued = (await copy_store.read_events(pool, uid, human, 10, None))['events'][0]
        assert (queued['status'], queued['source_order_id'], queued['source_pre_nav']) == ('pending', order_id, 10000.0)
        assert (await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=3)))['filled'] == 0
        assert (await copy_execution.settle_copy_events(pool, now=NOW + timedelta(minutes=3, seconds=30)))['filled'] == 0
        results = await copy_execution.settle_copy_events(pool, now=NOW + timedelta(minutes=6))
        assert results['filled'] == 1 and not results['errors']
        receipt = (await copy_store.read_events(pool, uid, human, 10, None))['events'][0]
        assert (receipt['fill_qty'], receipt['fill_price']) == (9, pytest.approx(110.055))
        assert receipt['filled_at'] > receipt['accepted_at'] > receipt['source_filled_at']
        assert (await copy_execution.settle_copy_events(pool, now=NOW + timedelta(minutes=6)))['filled'] == 0
        assert await pool.fetchval('SELECT qty FROM sim_position WHERE account_id=$1', human) == 3
        assert await pool.fetchval('SELECT count(*) FROM sim_order WHERE account_id=$1', human) == 0

        # A manual sale cannot use the nine copied shares, even at fill time.
        manual = await pool.fetchval(
            'INSERT INTO sim_order(account_id,ticker,side,order_type,qty,signal_date,limit_price) '
            "VALUES ($1,'AAPL','sell','limit',4,$2,90) RETURNING id", human, NOW.date() - timedelta(days=3),
        )
        await _run_paper_fill_locked(pool, NOW.date())
        assert await pool.fetchval('SELECT status FROM sim_order WHERE id=$1', manual) == 'expired'
        assert await pool.fetchval('SELECT qty FROM sim_position WHERE account_id=$1', human) == 3

        await source_order(pool, bot, instrument, 'sell', 10, 6)
        source_bars[:] = [bar(7, 119)]
        assert (await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=8)))['filled'] == 1
        assert (await copy_execution.settle_copy_events(pool, now=NOW + timedelta(minutes=11)))['filled'] == 1
        clock['at'] = NOW + timedelta(minutes=11)
        sleeve = (await copy_store.read_state(pool, uid, human))['subscription']
        assert sleeve['positions'][0]['qty'] == 5  # proportional floor(9 * 10 / 20)=4 sold
        assert sleeve['fees'] == pytest.approx(9*110.055*.001 + 4*119.94*.001)
        assert sleeve['slippage_cost'] == pytest.approx(9*.055 + 4*.06)
        assert sleeve['realized_pnl'] == pytest.approx(4*(119.94 - 110.055*1.001) - 4*119.94*.001)
        account_before = await api._read_account(pool, uid, human, now=AFTER_CLOSE)
        assert (account_before.positions[0].manual_qty, account_before.positions[0].copy_qty) == (3, 5)
        assert account_before.positions[0].avg_cost == pytest.approx((3*85+5*110.055*1.001)/8)
        assert account_before.realized_pnl == pytest.approx(sleeve['realized_pnl'])
        attribution = (await api._read_attribution(pool, uid, human)).tickers[0]
        assert (attribution.source_type, attribution.copy_trades, attribution.self_directed_trades) == ('copy', 2, 0)
        assert attribution.realized_pnl == pytest.approx(sleeve['realized_pnl'])
        async with pool.acquire() as conn:
            await _write_paper_equity_snapshots(conn, NOW.date())
            daily = await conn.fetchrow('SELECT * FROM sim_equity_daily WHERE account_id=$1', human)
        assert daily['portfolio_value'] == pytest.approx(account_before.portfolio_value)
        assert daily['realized_pnl'] == pytest.approx(account_before.realized_pnl)

        await source_order(pool, bot, instrument, 'sell', 5, 12)
        source_bars[:] = [bar(13, 118)]
        assert (await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=14)))['filled'] == 1
        clock['at'] = NOW + timedelta(minutes=14)
        paused = await copy_store.update(pool, uid, human, copy_store.Update(status='paused'))
        assert paused['subscription']['status'] == 'paused'
        for aid in (human, bot):
            with pytest.raises(HTTPException) as guard:
                await guard_no_copy(pool, aid)
            assert guard.value.status_code == 409
        assert (await api._read_account(pool, uid, human, now=AFTER_CLOSE)).model_dump() == account_before.model_dump()
        await source_order(pool, bot, instrument, 'sell', 5, 15)
        source_bars[:] = [bar(16, 119)]
        assert (await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=17)))['filled'] == 1
        events = await copy_store.read_events(pool, uid, human, 2, None)
        assert [(e['status'], e['reason']) for e in events['events']] == [('skipped','copy_paused'),('cancelled','copy_paused')]
        assert len((await copy_store.read_events(pool, uid, human, 2, events['next_before_id']))['events']) == 2
        clock['at'] = NOW + timedelta(minutes=18)
        await copy_store.update(pool, uid, human, copy_store.Update(status='active'))
        assert (await copy_execution.settle_copy_events(pool, now=clock['at']))['filled'] == 0
        stopped = await copy_store.stop(pool, uid, human)
        assert stopped['subscription'] is None and stopped['released_positions'] == 1
        assert stopped['released_cash'] == pytest.approx(sleeve['cash'])
        released = await api._read_account(pool, uid, human, now=AFTER_CLOSE)
        assert released.cash == pytest.approx(account_before.cash)
        assert released.portfolio_value == pytest.approx(account_before.portfolio_value)
        assert released.realized_pnl == pytest.approx(account_before.realized_pnl)
        assert (released.positions[0].manual_qty, released.positions[0].copy_qty) == (8, 0)
        assert (await api._read_attribution(pool, uid, human)).tickers[0] == attribution
        for aid in (human, bot):
            await guard_no_copy(pool, aid)
        assert (await copy_store.stop(pool, uid, human))['released_cash'] == 0


async def test_copy_preview_confirmation_and_raw_mark_refresh(applied_db, monkeypatch, clock):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=4) as pool:
        uid, human, bot, instrument = await seed(pool)
        await pool.execute(
            "INSERT INTO sim_position(account_id,ticker,qty,instrument_id,avg_cost,mark_price,mark_at,price_quality) "
            "VALUES($1,'AAPL',40,$2,100,100,$3,'fresh')", bot, instrument, NOW - timedelta(minutes=1),
        )
        await pool.execute('UPDATE sim_account SET cash=6000 WHERE id=$1', bot)
        settings = options(bot)
        preview = await copy_store.preview(pool, uid, human, copy_store.Preview(**settings))
        assert preview['items'][0]['target_qty'] == 20 and preview['preview_token']
        assert await pool.fetchval('SELECT count(*) FROM sim_copy_subscription') == 0
        with pytest.raises(HTTPException, match='copy_preview_expired_or_changed'):
            await copy_store.start(pool, uid, human, copy_store.Start(**(settings | {'budget': 4999}), preview_token=preview['preview_token']))
        started = await copy_store.start(pool, uid, human, copy_store.Start(**settings, preview_token=preview['preview_token']))
        assert started['queued_count'] == 1
        assert (await copy_store.preview(pool, uid, human, copy_store.Preview()))['warnings'] == ['copy_pending_events']

        async def quotes(*_):
            return [bar(1, 100), bar(19, 101)]

        monkeypatch.setattr(copy_execution, 'fetch_bars', quotes)
        monkeypatch.setattr(copy_valuation, 'fetch_bars', quotes)
        assert (await copy_execution.settle_copy_events(pool, now=NOW + timedelta(minutes=3)))['filled'] == 1
        await pool.execute("UPDATE sim_position SET qty=0 WHERE account_id=$1 AND ticker='AAPL'", bot)
        await pool.execute('UPDATE sim_account SET cash=10000 WHERE id=$1', bot)
        clock['at'] = NOW + timedelta(minutes=25)
        refreshed = await copy_valuation.refresh_copy_marks(pool, now=clock['at'])
        assert refreshed == {'symbols_read': 1, 'positions_updated': 1, 'errors': 0}
        active = (await copy_store.read_state(pool, uid, human))['subscription']
        qty = active['positions'][0]['qty']
        assert active['positions'][0]['mark_price'] == 101
        plan = await copy_store.preview(pool, uid, human, copy_store.Preview())
        assert plan['items'][0]['delta_qty'] == -qty
        confirmed = await copy_store.realign(pool, uid, human, plan['preview_token'])
        assert confirmed['queued_count'] == 1
        with pytest.raises(HTTPException):
            await copy_store.realign(pool, uid, human, plan['preview_token'])
        first = (await copy_store.read_events(pool, uid, human, 1, None))['events'][0]
        assert (first['kind'], first['status'], first['side']) == ('realign','pending','sell')
        assert (await copy_execution.settle_copy_events(pool, now=NOW + timedelta(hours=3)))['expired'] == 1
        assert (await copy_store.read_state(pool, uid, human))['subscription']['positions'][0]['qty'] == qty


async def test_copy_outbox_failure_rolls_back_actual_source_fill(applied_db, monkeypatch, clock):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=4) as pool:
        uid, human, bot, instrument = await seed(pool)
        await copy_store.start(pool, uid, human, copy_store.Start(**options(bot)))
        order_id = await source_order(pool, bot, instrument, 'buy', 20, 0)
        original = bot_execution.enqueue_bot_fill

        async def fail_after_insert(*args):
            await original(*args)
            raise RuntimeError('simulated interruption')

        async def quote(*_):
            return [bar(1, 100)]

        monkeypatch.setattr(bot_execution, 'enqueue_bot_fill', fail_after_insert)
        monkeypatch.setattr(bot_execution, 'fetch_bars', quote)
        outcome = await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=3))
        assert outcome['filled'] == 0 and outcome['errors']
        assert await pool.fetchval('SELECT status FROM sim_order WHERE id=$1', order_id) == 'pending'
        assert await pool.fetchval('SELECT cash FROM sim_account WHERE id=$1', bot) == 10000
        assert await pool.fetchval('SELECT count(*) FROM sim_copy_event') == 0
        monkeypatch.setattr(bot_execution, 'enqueue_bot_fill', original)
        assert (await bot_execution.settle_orders(pool, bot, NOW + timedelta(minutes=3)))['filled'] == 1
        assert await pool.fetchval('SELECT count(*) FROM sim_copy_event') == 1


def test_copy_risk_and_next_session_rules():
    assert capped_buy(100, held=2, reference=100, price=101, fee_bps=10, cash=800, nav=1000, max_weight=.3) == 0
    assert capped_buy(100, held=0, reference=100, price=100, fee_bps=10, cash=100, nav=1000, max_weight=.5) == 0
    assert proportional_sell(9, 20, 20) == 9
    assert proportional_sell(9, 10, 20) == 4
    assert execution_window(AFTER_CLOSE, allow_next_session=False)[-1] is False
    next_accept, next_expiry, planned = execution_window(AFTER_CLOSE, allow_next_session=True)
    assert planned and next_accept > AFTER_CLOSE and next_expiry > next_accept
