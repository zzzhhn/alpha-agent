"""Fixed observation clocks and negative evidence for user-authored notes."""
from datetime import UTC, date, datetime
from unittest.mock import AsyncMock

import pytest

from alpha_agent.api.research_notebook import checkpoints, due, observe, tracking_fields


def test_due_explicit_and_automatic_without_reviving_closed_notes():
    assert due({"status": "review", "next_review": "2030-01-01"}, "2026-11-09")
    assert due({"status": "watch", "next_review": "2026-11-09"}, "2026-11-09")
    assert not due({"status": "closed", "next_review": "2026-11-09"}, "2026-11-09")


def test_reschedule_close_and_reopen_do_not_rebase_the_same_tracking_cycle():
    entry = {"status": "watch", "updated_at": "2026-07-01"}
    updated = tracking_fields(entry, "watch", "2026-08-01")
    assert updated == {"tracking_since": "2026-07-01", "legacy_anchor": True}
    closed = tracking_fields({**entry, **updated}, "closed", "2026-09-01")
    archived = {**closed, "status": "closed", "updated_at": "2026-09-01"}
    assert tracking_fields(archived, "closed", "2026-10-01") == closed
    assert tracking_fields(archived, "watch", "2026-10-01") == {
        "tracking_since": "2026-10-01", "legacy_anchor": False,
    }


def _note(**changes):
    return {"ticker": "ABC", "revision": 2, "status": "watch",
            "updated_at": "2026-11-20T01:05:00+00:00", **changes}


def test_checkpoint_waits_until_after_the_exact_close_and_is_never_a_trade():
    since = _note()["updated_at"]
    assert checkpoints("ABC", since, datetime(2026, 11, 30, 20, 59, tzinfo=UTC))[0] == {
        "sessions": 5, "close": "2026-11-30", "review": "2026-12-01",
    }
    assert checkpoints("ABC", since, datetime(2026, 11, 30, 21, tzinfo=UTC))[0]["sessions"] == 20
    assert checkpoints("ABC", since, datetime(2027, 4, 20, tzinfo=UTC)) == []
    assert checkpoints("ABC", "invalid", datetime(2026, 11, 20, tzinfo=UTC)) == []
    assert not checkpoints("PARA", since, datetime(2026, 11, 20, tzinfo=UTC))


def test_new_note_is_anchored_to_save_across_a_ny_midnight_not_utc_midnight():
    before = datetime(2026, 12, 15, 4, 59, tzinfo=UTC)
    after = datetime(2026, 12, 15, 5, 1, tzinfo=UTC)
    assert checkpoints("ABC", before.isoformat(), before)[0]["review"] == "2026-12-23"
    assert checkpoints("ABC", after.isoformat(), after)[0]["review"] == "2026-12-24"


async def test_after_ny_date_holiday_and_half_day_are_exact_and_never_fetched_early():
    # Thu Nov 19 local -> Fri Nov 20 entry; Thanksgiving closed, Fri 27 early close.
    pool = AsyncMock()
    before = await observe(pool, _note(), datetime(2026, 11, 30, 20, 59, tzinfo=UTC))
    assert before["start_date"] == date(2026, 11, 20)
    assert before["windows"][0]["end_date"] == date(2026, 11, 30)
    assert all(w["status"] == "pending" for w in before["windows"])
    pool.fetch.assert_not_awaited()
    pool.fetch.return_value = [
        dict(ticker=t, date=date(2026, 11, d), close=price)
        for t, prices in (("ABC", (100, 110)), ("SPY", (250, 250)))
        for d, price in zip((20, 30), prices)
    ]
    after = await observe(pool, _note(), datetime(2026, 11, 30, 21, tzinfo=UTC))
    assert pool.fetch.await_args.args[2] == [date(2026, 11, 20), date(2026, 11, 30)]
    window = after["windows"][0]
    assert window["status"] == "matched"
    assert window["excess_pp"] == pytest.approx(10 * .999 / 1.001)
    assert window["spy_pct"] == pytest.approx((.999 / 1.001 - 1) * 100)
    pool.fetch.return_value = pool.fetch.return_value[:-1]
    gap = (await observe(pool, _note(), datetime(2026, 12, 1, tzinfo=UTC)))["windows"][0]
    assert gap["status"] == "missing_spy" and gap["stock_pct"] is gap["excess_pp"] is None


async def test_closed_notes_and_reused_symbols_do_not_read_ineligible_prices():
    pool = AsyncMock()
    for note, reason in (
        (_note(status="closed", tracking_until="2026-11-27T20:00:00+00:00"), "stopped"),
        (_note(ticker="PARA"), "identity_gap"),
    ):
        data = await observe(pool, note, datetime(2027, 3, 10, tzinfo=UTC))
        assert [w["sessions"] for w in data["windows"]] == [5, 20, 60]
        assert all(w["status"] == reason and w["stock_pct"] is None for w in data["windows"])
    pool.fetch.assert_not_awaited()
