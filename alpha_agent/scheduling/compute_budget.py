"""Skip known background no-ops before acquiring a database connection.

The clock never reads credentials, a live account, or the database. It only
applies to the platform clock *after* normal cron authentication. Manual
dispatches and the bot's order/decision state machines remain independent.
"""
from __future__ import annotations

import logging
import os
from datetime import UTC, datetime, timedelta

from alpha_agent.paper.market_clock import as_utc, market_session
from alpha_agent.scheduling.ticks import PRICE_SETTLE_MINUTES

# One incident, not a recurring end-of-month rule. UTC is Neon's billing clock.
RESERVE_START = datetime(2026, 12, 26, tzinfo=UTC)
RESET = datetime(2027, 1, 1, tzinfo=UTC)
_MINUTE = timedelta(minutes=1)
_LOG = logging.getLogger(__name__)


def policy(now: datetime) -> str:
    setting = os.getenv("ALPHA_COMPUTE_POLICY", "auto")
    if setting in ("legacy", "standard"):
        return setting
    return "reserve" if RESERVE_START <= now < RESET else "standard"


def skip_reason(job: str, now: datetime, mode: str) -> str | None:
    """Return None to run the original path. The input is an aware instant."""
    now = as_utc(now)
    if mode == "legacy":
        return None
    reserve = mode == "reserve"
    if job in ("dispatch/brain-mining-loop", "dispatch/brain-backfill-selfcorr"):
        return "reserve_background" if reserve else None
    if job in ("tick/ic_backtest_monthly", "paper_fill"):
        return None

    session = market_session(now)
    opening, closing = as_utc(session["open_at"]), as_utc(session["close_at"])
    today = opening.date() == now.date()
    due = (opening + 30 * _MINUTE, closing - 30 * _MINUTE)
    slot = any(t <= now < t + 30 * _MINUTE for t in due)

    if job == "paper_bot/wake":
        # An enabled secondary runner may also carry outstanding manual work.
        fallback = os.getenv("PAPER_BOT_GH_FALLBACK") == "1" and session["is_open"]
        return None if slot or fallback else "outside_bot_slot"
    if job in ("paper_bot/drive", "paper_bot/valuation"):
        # Every actual carrier inside trading hours stays available: pending
        # manual/copy orders may exist even away from the scheduled bot slots.
        return None if opening <= now < closing + 15 * _MINUTE else "outside_session"
    if job == "tick/daily_close":
        if not today or now < closing + PRICE_SETTLE_MINUTES * _MINUTE:
            return "before_settled_close"
        return None
    if job == "tick/events_watch":
        if reserve:
            # Keep fresh evidence around both decisions and during close research.
            if any(t - 5 * _MINUTE <= now < t + 25 * _MINUTE for t in due):
                return None
            if today and closing + 60 * _MINUTE <= now < closing + 65 * _MINUTE:
                return None
            return "reserve_background"
        if opening - 90 * _MINUTE <= now < closing + 60 * _MINUTE:
            return None
        # Retain slow discovery on holidays and overnight. Five-minute and
        # hourly schedules both have their first invocation at minute 02.
        return None if now.hour % (2 if today else 6) == 0 and now.minute < 5 else "quiet_hours"
    if job == "run_propose_jobs":
        # Only the GET backstop, never user-requested POST deliveries.
        if reserve:
            return None if slot else "reserve_background"
        return None if today or now.hour % 6 == 0 else "quiet_hours"
    if job in ("event-shadow", "premarket-review"):
        if reserve:
            return "reserve_background"
        if job == "event-shadow" and not (opening - 30 * _MINUTE <= now < closing + 15 * _MINUTE):
            return "outside_session"
    if job == "tick/news_macro" and now.hour == 2:
        return "reserve_background" if reserve else None
    if job in ("tick/slow_daily", "tick/fast_tech", "tick/news_per_ticker",
               "tick/news_macro", "tick/minute_bars", "dispatch/earnings-finnhub",
               "dispatch/insider-form4"):
        return None if today else "non_session"
    return None


def platform_clock(request) -> bool:
    return bool(request is not None and request.method == "GET" and (
        request.headers.get("user-agent", "").lower().startswith("vercel-cron/")
        or request.headers.get("x-vercel-cron-schedule")
    ))


def admission(request, job: str, *, now=None):
    if not platform_clock(request):
        return None
    instant = now or datetime.now(UTC)
    mode = policy(instant)
    try:
        reason = skip_reason(job, instant, mode)
    except Exception:
        # A calendar/config failure must not silence an existing obligation.
        _LOG.exception("Database budget clock unavailable; retaining original cron path")
        return None
    if not reason:
        return None
    return {"ok": True, "skipped": reason, "policy": mode, "database_requested": False}
