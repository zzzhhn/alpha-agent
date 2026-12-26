"""Exercise actual Vercel delivery times, not a second set of cron expressions."""
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from alpha_agent.scheduling import compute_budget as budget
from scripts.estimate_cron_compute import clocks, estimate
from scripts.neon_compute_check import report


@pytest.mark.parametrize("day,opened,closed", [
    ("2026-12-28", 14, 21), ("2026-07-06", 13, 20),
    ("2026-11-27", 14, 18), ("2026-12-24", 14, 18),
])
@pytest.mark.parametrize("mode", ["standard", "reserve"])
def test_real_bot_clocks(day, opened, closed, mode):
    start = datetime.fromisoformat(day).replace(tzinfo=UTC)
    opening = start.replace(hour=opened, minute=30)
    closing = start.replace(hour=closed)
    minute = timedelta(minutes=1)
    events = list(clocks(start, start + timedelta(days=1)))
    kept = {(at, job) for at, job in events if not budget.skip_reason(job, at, mode)}
    for slot in (opening + 30 * minute, closing - 30 * minute):
        assert all((slot + m * minute, "paper_bot/wake") in kept for m in (1, 4))
        assert all((slot + m * minute, "paper_bot/drive") in kept for m in range(1, 26))
        assert (slot - 3 * minute, "tick/events_watch") in kept
    for at, job in events:
        if job in {"paper_bot/drive", "paper_bot/valuation"}:
            assert ((at, job) in kept) == (opening <= at < closing + 15 * minute)
        if job == "tick/daily_close":
            assert ((at, job) in kept) == (at >= closing + 60 * minute)
        if job in {"tick/slow_daily", "dispatch/earnings-finnhub", "dispatch/insider-form4"}:
            assert (at, job) in kept
    assert (closing + 7 * minute, "paper_bot/valuation") in kept


def test_emergency_expires_and_calendar_failure_does_not_block(monkeypatch):
    monkeypatch.delenv("ALPHA_COMPUTE_POLICY", raising=False)
    assert budget.policy(budget.RESERVE_START - timedelta(seconds=1)) == "standard"
    assert budget.policy(budget.RESERVE_START) == "reserve"
    assert budget.policy(budget.RESET - timedelta(seconds=1)) == "reserve"
    assert budget.policy(budget.RESET) == "standard"
    assert budget.policy(budget.RESET + timedelta(days=29)) == "standard"
    request = SimpleNamespace(method="GET", headers={"user-agent": "vercel-cron/1.0"})
    assert budget.admission(request, "paper_bot/wake", now=budget.RESERVE_START)
    monkeypatch.setenv("ALPHA_COMPUTE_POLICY", "legacy")
    assert budget.admission(request, "paper_bot/wake", now=budget.RESERVE_START) is None
    monkeypatch.setenv("ALPHA_COMPUTE_POLICY", "standard")
    assert budget.admission(request, "event-shadow", now=budget.RESERVE_START)
    assert budget.admission(request, "dispatch/brain-mining-loop", now=budget.RESERVE_START) is None

    def fail(_):
        raise RuntimeError("missing calendar")

    monkeypatch.setattr(budget, "market_session", fail)
    assert budget.admission(request, "paper_bot/drive", now=budget.RESERVE_START) is None


def test_post_session_jobs_and_holidays():
    for day in ("2026-12-25", "2026-12-26", "2026-12-27", "2027-01-01"):
        at = datetime.fromisoformat(day + "T15:01:00Z")
        assert budget.skip_reason("paper_bot/drive", at, "standard")
        assert budget.skip_reason("tick/daily_close", at, "standard")
        assert budget.skip_reason("tick/events_watch", at, "reserve")
    for day in ("2026-12-19", "2026-12-25", "2026-12-29", "2027-01-01"):
        at = datetime.fromisoformat(day + "T01:15:00Z")
        assert budget.skip_reason("paper_fill", at, "reserve") is None
    assert budget.skip_reason("tick/ic_backtest_monthly", budget.RESET, "standard") is None
    assert budget.skip_reason("paper_fill", budget.RESERVE_START, "reserve") is None


def test_overlap_uses_elapsed_time_not_request_count():
    start = budget.RESERVE_START
    end = start + timedelta(minutes=10)
    events = [(start, "paper_bot/wake"), (start, "paper_bot/drive"),
              (start + timedelta(minutes=2), "paper_bot/drive"),
              (start + timedelta(minutes=9), "paper_bot/drive")]
    assert estimate(events, end, "legacy")["minutes"] == 8
    assert estimate(events, end, "auto")["minutes"] == 0


def test_compute_alert_separates_under_limit_from_on_track():
    project = {"owner": {"subscription_type": "free_v3"},
               "compute_time_seconds": 90 * 3600,
               "consumption_period_start": "2026-12-01T00:00:00Z",
               "consumption_period_end": "2027-01-01T00:00:00Z"}
    snapshot = report(project, budget.RESERVE_START)
    assert snapshot["remaining_cu_hours"] == 10
    assert snapshot["hours_if_0.25_cu_only"] == 40
    assert snapshot["status"] == "at_risk"
    assert report(dict(project, compute_time_seconds=3600), budget.RESERVE_START)["status"] == "within_pace"
    with pytest.raises(ValueError):
        report(project, budget.RESET)
    with pytest.raises(ValueError):
        report(dict(project, compute_time_seconds=float("nan")), budget.RESERVE_START)
