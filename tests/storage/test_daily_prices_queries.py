# tests/storage/test_daily_prices_queries.py
from datetime import UTC, date, datetime

import pytest

from alpha_agent.storage.postgres import close_pool, get_pool
from alpha_agent.storage.queries import record_observed_moves, upsert_daily_close


@pytest.fixture
async def pool(applied_db):
    p = await get_pool(applied_db)
    yield p
    await close_pool()


@pytest.mark.asyncio
async def test_revisions_cannot_rewrite_a_frozen_move_or_create_a_signal(pool):
    from alpha_agent.paper.bot_edge import historical_edges

    session = date(2026, 11, 27)
    await upsert_daily_close(pool, "ABC", str(session), 106)
    assert await record_observed_moves(pool, session, {"ABC": 1.06, "NONE": 1.03}) == 1
    observed = await pool.fetchval("SELECT first_yf_observed_at FROM daily_prices WHERE ticker='ABC'")
    await upsert_daily_close(pool, "ABC", str(session), 52)
    assert await record_observed_moves(pool, session, {"ABC": 0.52}) == 0
    row = await pool.fetchrow("SELECT * FROM daily_prices WHERE ticker='ABC'")
    assert row["close"] == 52 and row["first_yf_observed_at"] == observed and row["first_yf_factor"] == 1.06
    result = await historical_edges(pool, ['ABC'], datetime(2026, 12, 10, 23, tzinfo=UTC), 30)
    assert result['ABC']['n'] == 0


@pytest.mark.asyncio
async def test_upsert_daily_close_inserts_and_replaces(pool):
    await upsert_daily_close(pool, "MSFT", "2026-01-05", 410.0)
    await upsert_daily_close(pool, "MSFT", "2026-01-05", 415.0)  # same PK
    row = await pool.fetchrow(
        "SELECT close FROM daily_prices WHERE ticker = 'MSFT' AND date = '2026-01-05'"
    )
    assert row["close"] == pytest.approx(415.0)


@pytest.mark.asyncio
async def test_upsert_daily_close_skips_nonpositive(pool):
    # A zero/negative close is bad data (yfinance gap); the helper must skip it.
    await upsert_daily_close(pool, "NVDA", "2026-01-06", 0.0)
    row = await pool.fetchrow(
        "SELECT close FROM daily_prices WHERE ticker = 'NVDA' AND date = '2026-01-06'"
    )
    assert row is None


@pytest.mark.asyncio
async def test_upsert_daily_close_skips_negative_and_none(pool):
    # Negative and None are the other two bad-data branches of the guard.
    await upsert_daily_close(pool, "AMD", "2026-01-07", -1.0)
    await upsert_daily_close(pool, "AMD", "2026-01-08", None)
    rows = await pool.fetch("SELECT 1 FROM daily_prices WHERE ticker = 'AMD'")
    assert rows == []
