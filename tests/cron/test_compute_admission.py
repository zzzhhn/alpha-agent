import asyncio
import runpy
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import asyncpg
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from alpha_agent.api import dependencies
from alpha_agent.api.routes import cron_routes, paper_bot
from alpha_agent.core import factor_ast
from alpha_agent.scheduling import compute_budget, runner

SECRET = {"Authorization": "Bearer local-test"}
CRON = {**SECRET, "User-Agent": "vercel-cron/1.0"}


class Clock(datetime):
    value = datetime(2026, 12, 26, 17, 33, tzinfo=UTC)

    @classmethod
    def now(cls, tz=None):
        return cls.value


@pytest.fixture
def frozen(monkeypatch):
    monkeypatch.delenv("ALPHA_COMPUTE_POLICY", raising=False)
    monkeypatch.setenv("CRON_SECRET", "local-test")
    for module in (compute_budget, cron_routes):
        monkeypatch.setattr(module, "datetime", Clock)
    return Clock


async def test_cold_start_and_skips_never_reach_database(frozen, monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://localhost/not-for-use")
    monkeypatch.setenv("SERVERLESS", "true")
    monkeypatch.setenv("ALPHACORE_REQUIRE_BYOK", "true")
    monkeypatch.setenv("EVENT_SHADOW_ENABLED", "true")
    monkeypatch.setenv("PREMARKET_REVIEW_ENABLED", "true")
    disabled = AsyncMock(side_effect=AssertionError("Unexpected database access"))
    for module, name in [(asyncpg, "connect"), (asyncpg, "create_pool"),
                         (dependencies, "get_db_pool"), (paper_bot, "get_db_pool")]:
        monkeypatch.setattr(module, name, disabled)
    refresh = AsyncMock()
    monkeypatch.setattr(factor_ast, "refresh_allowed_ops", refresh)
    app = runpy.run_path(str(Path(__file__).resolve().parents[2] / "api/index.py"))["app"]
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        assert (await client.get("/api/health")).status_code == 200
        check = await client.get("/api/cron/auth_check", headers=CRON)
        assert check.json() == {"ok": True}
        assert check.headers["x-alpha-compute-policy"] == "reserve"
        for path in ["paper_bot/wake", "paper_bot/drive", "paper_bot/valuation",
                     "tick/events_watch", "tick/daily_close", "dispatch/brain-mining-loop",
                     "run_propose_jobs", "event-shadow", "premarket-review"]:
            url = "/api/cron/" + path
            assert (await client.get(url, headers={"User-Agent": CRON["User-Agent"]})).status_code == 401
            response = (await client.get(url, headers=CRON)).json()
            assert response["database_requested"] is False and response["policy"] == "reserve"
        disabled.assert_not_called()
        refresh.assert_not_called()
        responses = await asyncio.gather(*(client.get("/api/healthz/ast") for _ in range(3)))
        assert all(response.json()["refresh_error"] is None for response in responses)
        refresh.assert_awaited_once()


async def test_only_automatic_confirmed_same_day_completion_is_cached(frozen, monkeypatch):
    monkeypatch.setattr(frozen, "value", datetime(2026, 12, 28, 22, 5, tzinfo=UTC))
    pool = AsyncMock()
    monkeypatch.setattr(dependencies, "get_db_pool", pool)
    run = AsyncMock(side_effect=[
        {"ok": True, "reason": reason, "research_day": "2026-12-28"}
        for reason in ("time_budget", "complete", "complete", "complete", "time_budget")
    ])
    monkeypatch.setattr(runner, "run_tick", run)
    app = FastAPI()
    app.include_router(cron_routes.router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        url = "/api/cron/tick/daily_close"
        assert (await client.get(url, headers=CRON)).json()["reason"] == "time_budget"
        assert (await client.get(url, headers=CRON)).json()["reason"] == "complete"
        assert (await client.get(url, headers=CRON)).json()["skipped"] == "already_complete"
        assert pool.await_count == 2
        await client.get(url, headers=SECRET)
        frozen.value = frozen.value.replace(day=29)
        await client.get(url, headers=CRON)
        await client.get(url, headers=CRON)
        assert pool.await_count == run.await_count == 5


@pytest.mark.parametrize("bot,copy", [(True, 0), (False, 2), (False, 0)])
async def test_queue_snapshot_and_manual_worker_unchanged(frozen, monkeypatch, bot, copy):
    pool = SimpleNamespace(fetchrow=AsyncMock(return_value={"bot_active": bot, "copy_pending": copy}))
    monkeypatch.setattr(paper_bot, "get_db_pool", AsyncMock(return_value=pool))
    monkeypatch.setattr(paper_bot, "step", AsyncMock(return_value={"processed": True}))
    monkeypatch.setattr("alpha_agent.paper.copy_execution.settle_copy_events", AsyncMock(return_value={"errors": []}))
    app = FastAPI()
    app.include_router(paper_bot.router)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        result = (await client.post("/api/cron/paper_bot", headers=CRON)).json()
        assert result["bot_active"] == bot and result["copy_pending"] == copy
        assert result["active"] == bool(bot or copy)
        pool.fetchrow.assert_awaited_once()
