"""Read-only, fixed-horizon price checks. A note is neither a fill nor a forecast."""
from __future__ import annotations

import math
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import latest_completed_xnys_session, next_xnys_session, xnys_sessions

HORIZONS = (5, 20, 60)
COST_BPS = 10
NEW_YORK = ZoneInfo("America/New_York")


def due(entry: dict, today: str) -> bool:
    return entry["status"] == "review" or (entry["status"] == "watch" and entry["next_review"] <= today)


def tracking_fields(previous: dict | None, status: str, now: str) -> dict:
    # Editing a reason or rescheduling is not a chance to rebase an adverse move.
    # For legacy rows we only know when the latest revision was saved.
    if not previous or (previous["status"] == "closed" and status != "closed"):
        start, legacy = now, False
    else:
        start = previous.get("tracking_since") or previous["updated_at"]
        legacy = previous.get("legacy_anchor", "tracking_since" not in previous)
    result = {"tracking_since": start, "legacy_anchor": legacy}
    if status == "closed":
        result["tracking_until"] = ((previous.get("tracking_until") or previous["updated_at"])
                                    if previous and previous["status"] == "closed" else now)
    return result


def observation_dates(since: str):
    # Never use the close of the same New York date, even for a morning save.
    start = next_xnys_session(datetime.fromisoformat(since).astimezone(NEW_YORK).date())
    sessions = xnys_sessions(start, start + timedelta(days=105))
    return start, {n: sessions[n] for n in HORIZONS}


def checkpoints(ticker: str, since: str, now: datetime) -> list[dict]:
    """Return eligible UTC reminder dates, not instructions to place a trade."""
    try:
        _, targets = observation_dates(since)
        closed = latest_completed_xnys_session(now)
    except (TypeError, ValueError, IndexError, OverflowError):
        # A legacy timestamp outside the exchange calendar must not prevent
        # reading or saving the rest of the user's records.
        return []
    return [{"sessions": n, "close": end.isoformat(), "review": (end + timedelta(days=1)).isoformat()}
            for n, end in targets.items() if end > closed and valid_research_symbol(ticker, end)]


def _net(start, end) -> float | None:
    if not all(value is not None and math.isfinite(value) and value > 0 for value in (start, end)):
        return None
    fee = COST_BPS / 10_000
    value = 100 * (end / start * (1 - fee) / (1 + fee) - 1)
    return value if math.isfinite(value) else None


async def observe(pool, entry: dict, now: datetime | None = None) -> dict:
    now = now or datetime.now(UTC)
    ticker = entry["ticker"]
    since = entry.get("tracking_since") or entry["updated_at"]
    end = entry.get("tracking_until") or (entry["updated_at"] if entry["status"] == "closed" else None)
    cutoff = latest_completed_xnys_session(min(now, datetime.fromisoformat(end)) if end else now)
    start, targets = observation_dates(since)
    completed = [d for d in targets.values() if d <= cutoff and valid_research_symbol(ticker, d)]
    prices: dict[tuple[str, date], float] = {}
    if completed:
        rows = await pool.fetch(
            "SELECT ticker, date, close FROM daily_prices "
            "WHERE ticker = ANY($1::text[]) AND date = ANY($2::date[])",
            [ticker, "SPY"], [start, *completed],
        )
        prices = {(r["ticker"], r["date"]): r["close"] for r in rows}

    windows = []
    for horizon, target in targets.items():
        item = {"sessions": horizon, "end_date": target, "stock_pct": None, "spy_pct": None, "excess_pp": None}
        if target > cutoff:
            item["status"] = "stopped" if end else "pending"
        elif not valid_research_symbol(ticker, target):
            item["status"] = "identity_gap"
        else:
            stock, spy = (_net(prices.get((symbol, start)), prices.get((symbol, target)))
                          for symbol in (ticker, "SPY"))
            if stock is None or spy is None:
                item["status"] = "missing_both" if stock is spy is None else (
                    "missing_stock" if stock is None else "missing_spy")
            else:
                item.update(status="matched", stock_pct=stock, spy_pct=spy, excess_pp=stock - spy)
        windows.append(item)
    return {"ticker": ticker, "revision": entry["revision"], "since": since, "cutoff": cutoff,
            "legacy_anchor": entry.get("legacy_anchor", "tracking_since" not in entry),
            "start_date": start, "cost_bps_per_side": COST_BPS, "windows": windows,
            "price_basis": "stored_close_adjustment_vintage_unverified"}
