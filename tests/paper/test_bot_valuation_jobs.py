"""Synthetic daily valuation jobs on isolated PostgreSQL."""
import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import asyncpg
import pytest

from alpha_agent.paper import bot_valuation as valuation
from alpha_agent.paper.intraday import SOURCE
from alpha_agent.paper.turnover_attribution import load_turnover_attribution
from tests.paper.test_bot_valuation import bars

CLOSE = datetime(2026, 11, 2, 21, tzinfo=UTC)
ROUND = CLOSE + timedelta(hours=4)


async def seed_account(pool, index, *, status='active', tickers=()):
    uid = await pool.fetchval("INSERT INTO users(email) VALUES($1) RETURNING id", f"valuation-{index}@test.example")
    account_id = await pool.fetchval(
        "INSERT INTO sim_account(user_id,kind,cash,initial_cash,status,created_at) "
        "VALUES($1,'bot',1000,1000,$2,$3) RETURNING id", uid, status, CLOSE - timedelta(days=1),
    )
    await pool.executemany(
        "INSERT INTO sim_position(account_id,ticker,qty,avg_cost) VALUES($1,$2,1,90)",
        [(account_id, ticker) for ticker in tickers],
    )
    return account_id


async def test_closed_name_survives_mark_roll_and_stays_inside_the_book(applied_db, monkeypatch):
    calls = []

    async def fetch(ticker, now):
        calls.append(ticker)
        return bars(now, close=120 if ticker == 'OLD' else 100, source=SOURCE)

    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        aid = await seed_account(pool, 1, tickers=('OLD', 'NEW'))
        other = await seed_account(pool, 2, tickers=('NEW',))
        uid = await pool.fetchval(
            "UPDATE sim_account SET cash=924.705, created_at=$2 WHERE id=$1 RETURNING user_id",
            aid, CLOSE - timedelta(days=7),
        )
        await pool.execute("UPDATE sim_position SET qty=0 WHERE account_id=$1 AND ticker='OLD'", aid)
        await pool.executemany(
            "INSERT INTO sim_order(account_id, ticker, side, qty, order_type, status, "
            "signal_date, fill_date, filled_at, fill_price, transaction_cost, fee_bps) "
            "VALUES ($1,$2,$3,1,'market','filled',$4,$4,$5,$6,$7,10)",
            [(aid, ticker, side, at.date(), at, px, px / 1000) for ticker, side, at, px in [
                ('OLD', 'buy', CLOSE - timedelta(days=3, hours=3), 90),
                ('OLD', 'sell', CLOSE - timedelta(hours=4), 110),
                ('NEW', 'buy', CLOSE - timedelta(hours=3), 95),
            ]],
        )
        result = await valuation.refresh_daily_valuations(pool, ROUND)
        assert result['review_closes'] == {'saved': 2, 'extra_symbols': 1}
        assert calls == ['SPY', 'NEW', 'OLD']
        assert not await pool.fetchval(
            "SELECT review_closes->'prices' ? 'OLD' FROM sim_bot_valuation_job WHERE account_id=$1", other,
        )
        early = await load_turnover_attribution(
            pool, uid, aid, CLOSE.date(), CLOSE.date(), observed_at=ROUND - timedelta(seconds=1),
        )
        assert early['coverage']['missing_terminal_tickers'] == ['NEW', 'OLD']
        await pool.execute("UPDATE sim_position SET mark_at=$1, mark_price=999 WHERE ticker='NEW'",
                           CLOSE + timedelta(days=1))

        async def replay(at):
            return await load_turnover_attribution(pool, uid, aid, CLOSE.date(), CLOSE.date(), observed_at=at)

        report = await replay(ROUND)
        assert report['coverage']['archived_terminal_marks'] == 2
        assert report['scenarios']['actual']['nav'] == pytest.approx(1024.705)
        assert report['scenarios']['hold']['nav'] == pytest.approx(1029.91)
        assert report['scenarios']['reduce_only']['nav'] == pytest.approx(1019.80)
        assert report['totals']['net_vs_hold_usd'] == pytest.approx(-5.205)
        assert report['totals']['actual_vs_reduce_only_usd'] == pytest.approx(4.905)
        before = await replay(ROUND - timedelta(seconds=1))
        assert before['coverage']['missing_exited_tickers'] == ['OLD']
        assert before['totals']['net_vs_hold_usd'] is None
        await pool.execute("UPDATE sim_bot_valuation_job SET cohort_id=1 WHERE account_id=$1", aid)
        assert (await replay(ROUND))['coverage']['archived_terminal_marks'] == 0
        assert calls == ['SPY', 'NEW', 'OLD']


async def test_daily_job_and_read_still_work_before_optional_review_column(applied_db, monkeypatch):
    async def fetch(ticker, now):
        return bars(now, source=SOURCE)

    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        # Emulate a rolling deploy on the isolated per-test database only.
        await pool.execute("ALTER TABLE sim_bot_valuation_job RENAME COLUMN review_closes TO not_installed")
        try:
            aid = await seed_account(pool, 1, tickers=('AAA',))
            uid = await pool.fetchval("SELECT user_id FROM sim_account WHERE id=$1", aid)
            outcome = await valuation.refresh_daily_valuations(pool, ROUND)
            assert outcome['review_closes'] == {'saved': 0, 'extra_symbols': 0}
            assert outcome['accounts'][0]['valuation_quality'] == 'session_close'
            report = await load_turnover_attribution(pool, uid, aid, CLOSE.date(), CLOSE.date(), observed_at=ROUND)
            assert report['coverage']['archived_terminal_marks'] == 0
        finally:
            await pool.execute("ALTER TABLE sim_bot_valuation_job RENAME COLUMN not_installed TO review_closes")


async def test_daily_bot_valuations_resume_after_first_ten_and_recover_abandoned_claim(applied_db, monkeypatch):
    calls = []

    async def fetch(ticker, now):
        calls.append(ticker)
        return bars(now)

    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        eligible = [await seed_account(pool, i, status='paused' if i == 11 else 'active') for i in range(12)]
        archived = await seed_account(pool, 12, status='disabled')
        first = await valuation.refresh_daily_valuations(pool, ROUND)
        assert [row['account_id'] for row in first['accounts']] == eligible[:10]
        assert first['has_more_accounts'] and calls == ['SPY']
        second = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=15))
        assert [row['account_id'] for row in second['accounts']] == eligible[10:]
        assert not second['has_more_accounts'] and calls == ['SPY', 'SPY']
        assert (await valuation.refresh_daily_valuations(pool, ROUND))['accounts'] == []
        assert calls == ['SPY', 'SPY']

        snapshots = await pool.fetch(
            "SELECT account_id,valuation_quality FROM sim_equity_daily ORDER BY account_id",
        )
        assert [tuple(row) for row in snapshots] == [(aid, 'cash_only') for aid in eligible]
        archived_job = await pool.fetchrow(
            "SELECT status,reason FROM sim_bot_valuation_job WHERE account_id=$1", archived,
        )
        assert tuple(archived_job) == ('skipped', 'account_disabled')

        # Simulate a process dying after taking a claim, before persisting a mark.
        await pool.execute(
            "UPDATE sim_bot_valuation_job SET status='running',claim_token=$1,lease_until=$2 "
            "WHERE account_id=$3", uuid4(), ROUND + timedelta(minutes=1), eligible[-1],
        )
        assert (await valuation.refresh_daily_valuations(pool, ROUND))['accounts'] == []
        recovered = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=15))
        assert [row['account_id'] for row in recovered['accounts']] == [eligible[-1]]
        assert await pool.fetchval(
            "SELECT attempts FROM sim_bot_valuation_job WHERE account_id=$1", eligible[-1],
        ) == 2


async def test_daily_bot_symbol_budget_defers_whole_book_and_quote_gap_is_partial(applied_db, monkeypatch):
    calls = []

    async def fetch(ticker, now):
        calls.append(ticker)
        return [] if ticker == 'EE' else bars(now)

    monkeypatch.setattr(valuation, 'MAX_SYMBOLS', 3)
    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        first = await seed_account(pool, 1, tickers=('AA', 'BB'))
        second = await seed_account(pool, 2, tickers=('CC', 'DD'))
        third = await seed_account(pool, 3, tickers=('EE',))
        outcome = await valuation.refresh_daily_valuations(pool, ROUND)
        assert [row['valuation_quality'] for row in outcome['accounts']] == ['session_close', None, None]
        assert [row['status'] for row in outcome['accounts']] == ['completed', 'deferred', 'deferred']
        assert [row['reason'] for row in outcome['accounts'][1:]] == ['symbol_budget_exceeded'] * 2
        assert set(calls) == {'SPY', 'AA', 'BB'}
        assert (await pool.fetch("SELECT account_id FROM sim_equity_daily"))[0]['account_id'] == first

        outcome = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=15))
        assert [row['account_id'] for row in outcome['accounts']] == [second, third]
        assert outcome['accounts'][0]['valuation_quality'] == 'session_close'
        assert outcome['accounts'][1]['status'] == 'deferred'
        assert set(calls[:6]) == {'SPY', 'AA', 'BB', 'CC', 'DD'}

        outcome = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=30))
        assert not outcome['has_more_accounts']
        assert outcome['accounts'][0]['status'] == 'completed'
        assert outcome['accounts'][0]['valuation_quality'] == 'partial'
        assert await pool.fetchval(
            "SELECT valuation_quality FROM sim_equity_daily WHERE account_id=$1", third,
        ) == 'partial'


async def test_extra_review_quotes_are_bounded_even_when_more_books_wait(applied_db, monkeypatch):
    calls = []

    async def fetch(ticker, now):
        calls.append(ticker)
        if ticker.startswith('EXIT'):
            return bars(now, source=SOURCE, dividends=1)
        return bars(now, source=SOURCE)

    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    monkeypatch.setattr(valuation, 'MAX_SYMBOLS', 3)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        first = await seed_account(pool, 1, tickers=('HELD', 'EXIT1', 'EXIT2'))
        second = await seed_account(pool, 2, tickers=('NEXT',))
        await pool.execute("UPDATE sim_position SET qty=0 WHERE ticker LIKE 'EXIT%'")
        await pool.executemany(
            "INSERT INTO sim_order(account_id,ticker,side,order_type,qty,status,signal_date,fill_date) "
            "VALUES ($1,$2,'sell','market',1,'filled',$3,$3)",
            [(first, name, CLOSE.date()) for name in ('EXIT1', 'EXIT2')],
        )
        result = await valuation.refresh_daily_valuations(pool, ROUND, limit=1)
        assert result['has_more_accounts'] and result['symbols_read'] == 3
        assert result['review_closes'] == {'saved': 1, 'extra_symbols': 1}
        assert calls[:2] == ['SPY', 'HELD'] and len(calls) == 3 and calls[-1].startswith('EXIT')
        assert await pool.fetchval(
            """SELECT review_closes->'prices'='{"HELD":100}'::jsonb FROM sim_bot_valuation_job
               WHERE account_id=$1""", first,
        )
        followup = await valuation.refresh_daily_valuations(pool, ROUND, limit=1)
        assert not followup['has_more_accounts'] and followup['accounts'][0]['account_id'] == second
        assert calls[3:] == ['SPY', 'NEXT']


async def test_concurrent_daily_trigger_cannot_publish_a_superseded_claim(applied_db, monkeypatch):
    first_fetch_started, release_first = asyncio.Event(), asyncio.Event()
    fetches = 0

    async def fetch(ticker, now):
        nonlocal fetches
        fetches += 1
        if fetches == 1:
            first_fetch_started.set()
            await release_first.wait()
            return bars(now, close=95)
        return bars(now, close=105)

    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        account_id = await seed_account(pool, 1)
        first = asyncio.create_task(valuation.refresh_daily_valuations(pool, ROUND))
        try:
            await asyncio.wait_for(first_fetch_started.wait(), timeout=2)
            duplicate = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=1))
            assert duplicate['accounts'] == [] and duplicate['has_more_accounts']
            assert fetches == 1
            recovered = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=6))
            assert recovered['accounts'][0]['status'] == 'completed'
        finally:
            release_first.set()
            stale = await first

        assert stale['accounts'][0]['status'] == 'superseded'
        assert fetches == 2
        assert await pool.fetchval(
            "SELECT benchmark_close FROM sim_equity_daily WHERE account_id=$1", account_id,
        ) == 105
        job = await pool.fetchrow(
            "SELECT status,attempts FROM sim_bot_valuation_job WHERE account_id=$1", account_id,
        )
        assert tuple(job) == ('completed', 2)


async def test_never_attempted_books_are_not_starved_by_ten_permanent_deferrals(applied_db, monkeypatch):
    calls = []

    async def fetch(ticker, now):
        calls.append(ticker)
        return bars(now)

    monkeypatch.setattr(valuation, 'MAX_SYMBOLS', 1)
    monkeypatch.setattr(valuation, 'fetch_bars', fetch)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as pool:
        deferred = [await seed_account(pool, i, tickers=('AA',)) for i in range(10)]
        cash_only = [await seed_account(pool, i) for i in range(10, 12)]
        first = await valuation.refresh_daily_valuations(pool, ROUND)
        assert [(row['account_id'], row['status']) for row in first['accounts']] == [
            (aid, 'deferred') for aid in deferred
        ]
        assert calls == []

        second = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=15))
        assert [(row['account_id'], row['status']) for row in second['accounts'][:2]] == [
            (aid, 'completed') for aid in cash_only
        ]
        assert [row['account_id'] for row in second['accounts'][2:]] == deferred[:8]
        assert calls == ['SPY']
        assert [row['account_id'] for row in await pool.fetch(
            "SELECT account_id FROM sim_equity_daily ORDER BY account_id",
        )] == cash_only

        third = await valuation.refresh_daily_valuations(pool, ROUND + timedelta(minutes=30), limit=2)
        assert [(row['account_id'], row['status']) for row in third['accounts']] == [
            (aid, 'deferred') for aid in deferred[-2:]
        ]
