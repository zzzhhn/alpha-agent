# Portfolio-level picks scoreboard: daily top/bottom-K baskets from stored
# rankings vs universe average + always-up base rate (diagnostic, not fills).
import json
from datetime import UTC, date, datetime
from unittest.mock import AsyncMock

import pytest

from alpha_agent.backtest.scoreboard import compute_executable_scoreboard, compute_picks_scoreboard
from alpha_agent.market_session import xnys_sessions
from alpha_agent.storage.postgres import close_pool, get_pool


@pytest.fixture
async def pool(applied_db):
    p = await get_pool(applied_db)
    yield p
    await close_pool()


async def _seed(pool, ticker, sessions: list[date], closes: list[float], score: float):
    for d, c in zip(sessions, closes, strict=True):
        await pool.execute(
            "INSERT INTO daily_prices (ticker, date, close) VALUES ($1,$2,$3) "
            "ON CONFLICT (ticker, date) DO UPDATE SET close = EXCLUDED.close",
            ticker, d, c,
        )
        await pool.execute(
            "INSERT INTO daily_signals_slow (ticker, date, composite_partial, breakdown, fetched_at) "
            "VALUES ($1,$2,$3,$4::jsonb, now()) ON CONFLICT (ticker, date) DO NOTHING",
            ticker, d, score, json.dumps({"breakdown": []}),
        )


@pytest.mark.asyncio
async def test_scoreboard_separates_top_from_bottom(pool):
    """12 names, 6 price days (5 realized). Ranking is deterministic: the top-3
    by stored score rise 1%/day, the bottom-3 fall 1%/day, the middle 6 are
    flat. The scoreboard must show long > market > short, positive spread, long
    hit-rate 1.0, and base rate 15/60 (only the 3 risers' 5 realized days rose)."""
    # Includes the MLK holiday between the first two sessions.
    sessions = xnys_sessions(date(2026, 1, 16), date(2026, 1, 26))
    n_days = len(sessions)
    for i in range(12):
        score = float(12 - i)  # T01 ranks top, T12 bottom
        if i < 3:
            closes = [100.0 * (1.01 ** k) for k in range(n_days)]      # +1%/day
        elif i >= 9:
            closes = [100.0 * (0.99 ** k) for k in range(n_days)]      # -1%/day
        else:
            closes = [100.0] * n_days                                   # flat
        await _seed(pool, f"T{i:02d}", sessions, closes, score)

    sb = await compute_picks_scoreboard(pool, top_n=3, days=21)
    assert sb is not None
    assert sb.days == 5 and sb.top_n == 3
    assert sb.long_cum == pytest.approx(1.01 ** 5 - 1, rel=1e-6)
    assert sb.short_cum == pytest.approx(0.99 ** 5 - 1, rel=1e-6)
    assert sb.market_cum == pytest.approx((1 + (0.01 * 3 - 0.01 * 3) / 12) ** 5 - 1, abs=1e-4)
    assert sb.spread_cum > 0.09          # ~ (1.02)^5 - 1
    assert sb.long_hit_rate == 1.0       # every long stock-day rose
    assert sb.short_hit_rate == 1.0      # every short stock-day fell
    assert sb.base_rate == pytest.approx(15 / 60)


@pytest.mark.asyncio
async def test_scoreboard_none_without_history(pool):
    assert await compute_picks_scoreboard(pool, top_n=10, days=21) is None


async def test_real_sql_pairs_prices_on_trading_dates(pool, monkeypatch):
    from alpha_agent.api.routes import basket_edge
    sessions = xnys_sessions(date(2026, 1, 6), date(2026, 1, 30))
    for i in range(20):
        await _seed(pool, f"T{i:02d}", sessions, [100 + j * i for j in range(len(sessions))], i)
    await pool.execute("INSERT INTO daily_prices(ticker,date,close) "
                       "SELECT 'SPY',d,100 FROM unnest($1::date[]) t(d)", sessions)
    await pool.execute("INSERT INTO research_run(scheduled_for_date, status, started_at, finished_at) "
                       "SELECT d,'complete',d+time '21:00',d+time '22:00' FROM unnest($1::date[]) t(d)", sessions)
    await pool.execute("INSERT INTO rating_snapshot(run_id, ticker, rank, composite_z) "
                       "SELECT id, ticker, 20-composite_partial, composite_partial FROM research_run "
                       "JOIN daily_signals_slow ON scheduled_for_date=date")
    now = datetime(2026, 1, 30, 22, tzinfo=UTC)
    score = await compute_executable_scoreboard(pool, as_of=now, top_n=3)
    assert score.days_evaluated == len(sessions) - 2
    assert sum(r.five_session.status == "observed" for r in score.daily_coverage) == len(sessions) - 6
    assert score.continuous.spy_hold_net_cum == pytest.approx(.999 / 1.001 - 1)
    published = await compute_executable_scoreboard(pool, days=10, top_n=3, long_only=True,
                                                    market_dates=list(sessions)[-10:], as_of=now)
    assert published.basis == "published_long_v1"
    assert published.days_evaluated == 8 and published.short_gross_cum is None
    assert [r.scheduled_for_date for r in published.daily_coverage] == list(sessions)[-10:]
    assert sum(r.five_session.status == "observed" for r in published.daily_coverage) == 4
    monkeypatch.setattr(basket_edge, "get_db_pool", AsyncMock(return_value=pool))
    edge = await basket_edge._compute_edge(as_of=now)
    assert edge.horizons[0].n_days == len(sessions) - 5
    assert edge.horizons[0].long_short_spread > 0
