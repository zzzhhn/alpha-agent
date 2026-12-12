"""Offline tests for exact Basket Edge sessions, membership, and coverage."""

import asyncio
from datetime import UTC, date, datetime, timedelta
from unittest.mock import AsyncMock

import pytest

from alpha_agent.api.routes import basket_edge
from alpha_agent.api.routes.basket_edge import _horizon_from_rows, _mature_pairs


def _rows(
    n_dates: int = 10, n_names: int = 20, start: date = date(2026, 1, 1),
) -> list[dict[str, object]]:
    rows: list[dict[str, object]] = []
    for day in range(n_dates):
        d = start + timedelta(days=day)
        for name in range(n_names):
            # Top/bottom quintiles have stable, distinct sleeve returns while
            # the middle is flat. This makes the long, short, and spread
            # semantics independently observable without a database fixture.
            if name < n_names // 5:
                ret = -0.01
            elif name >= n_names - n_names // 5:
                ret = 0.02
            else:
                ret = 0.0
            rows.append({
                "date": d, "ticker": f"T{name:02}", "composite": float(name),
                "entry_close": 100.0, "exit_close": 100.0 * (1 + ret),
            })
    return rows


async def test_public_edge_coalesces_cold_readers(monkeypatch):
    monkeypatch.setattr(basket_edge, "_cache", {"val": None, "ts": None})
    compute = AsyncMock(return_value=object())
    monkeypatch.setattr(basket_edge, "_compute_edge", compute)
    values = await asyncio.gather(*(basket_edge.picks_edge() for _ in range(5)))
    assert all(value is compute.return_value for value in values)
    assert await basket_edge.picks_edge() is values[0]
    compute.assert_awaited_once()


def test_horizon_keeps_long_and_short_sleeves_separate() -> None:
    result = _horizon_from_rows(5, _rows())

    assert result.insufficient is False
    assert result.n_days == 10
    assert result.long_mean_return == pytest.approx(0.02)
    assert result.short_mean_return == pytest.approx(-0.01)
    assert result.long_short_spread == pytest.approx(0.03)


def test_reused_name_does_not_bridge_different_issuers():
    rows = _rows(n_dates=1, start=date(2025, 8, 6))
    rows[0].update(ticker="PARA", exit_date=date(2025, 8, 13))
    result = _horizon_from_rows(5, rows)
    assert result.n_days == 0
    assert result.coverage.missing_tail_days == 1


def test_overlapping_constant_ic_is_descriptive_not_significance():
    rows = _rows()
    for row in rows:
        row["exit_close"] = 100 + row["composite"]
    edge = _horizon_from_rows(60, rows)
    assert edge.mean_ic == pytest.approx(1)
    assert edge.ic_ir is None
    assert edge.ic_t_stat is edge.ic_t_gt2 is edge.ic_t_gt3 is None


def test_flat_days_do_not_disappear_from_returns_when_ic_undefined():
    rows = _rows(n_dates=20)
    for row in rows:
        if row["date"].day > 10:
            row["exit_close"] = 100.
    edge = _horizon_from_rows(5, rows)
    assert edge.n_days == 20
    assert edge.coverage.ic_days == 10
    assert edge.long_short_spread == pytest.approx(.015)


def test_horizon_nulls_metrics_below_date_floor() -> None:
    result = _horizon_from_rows(20, _rows(n_dates=9, start=date(2026, 8, 1)))

    assert result.insufficient is True
    assert result.n_days == 9
    assert result.long_mean_return is None
    assert result.short_mean_return is None
    assert result.long_short_spread is None
    assert result.oos_n_days == 9
    assert result.oos_insufficient is True
    assert result.oos_mean_ic is None


@pytest.mark.parametrize(("ticker", "field", "value"), [
    ("T24", "exit_close", None), ("T00", "entry_close", None),
    ("T24", "exit_close", float("nan")), ("T00", "entry_close", 0.0),
])
def test_missing_frozen_tail_excludes_date_even_with_enough_labeled_names(ticker, field, value):
    rows = _rows(n_dates=11, n_names=25)
    for row in rows:
        if row["date"] == rows[-1]["date"] and row["ticker"] == ticker:
            row[field] = value
    result = _horizon_from_rows(5, rows)

    assert result.n_days == 10
    assert result.long_short_spread == pytest.approx(0.03)
    assert result.coverage is not None
    assert result.coverage.selected_days == 11
    assert result.coverage.missing_tail_days == 1


def test_missing_middle_preserves_frozen_sleeves_and_discloses_conditional_ic() -> None:
    rows = _rows(n_names=25)
    for row in rows:
        # Of 25 names, five belong to each tail. Dropping this middle name
        # before ranking would shrink the tails to four names.
        if row["ticker"] == "T12":
            row["exit_close"] = None
        if row["ticker"] == "T20":
            row["exit_close"] = 150.0
    result = _horizon_from_rows(5, rows)

    assert result.n_days == 10
    assert result.long_mean_return == pytest.approx((0.5 + 4 * 0.02) / 5)
    assert result.short_mean_return == pytest.approx(-0.01)
    assert result.mean_ic is not None
    assert result.coverage is not None
    assert result.coverage.ranked_stock_days == 250
    assert result.coverage.ic_observed_stock_days == 240


def test_same_total_order_breaks_ties_at_both_quintile_boundaries() -> None:
    rows = _rows(n_names=25)
    for i, row in enumerate(rows):
        name = i % 25
        if name == 19:
            row["composite"] = 20.0
        elif name == 5:
            row["composite"] = 4.0
        row["exit_close"] = 100.0 + name

    result = _horizon_from_rows(5, rows)
    assert result == _horizon_from_rows(5, list(reversed(rows)))
    assert result.long_mean_return == pytest.approx((24 + 23 + 22 + 21 + 19) / 500)
    assert result.short_mean_return == pytest.approx((5 + 3 + 2 + 1 + 0) / 500)
    assert result.coverage is not None
    assert result.coverage.tied_boundary_days == 10


def test_post_cutoff_split_uses_the_same_fixed_sample() -> None:
    rows = _rows(n_dates=12, start=date(2026, 7, 10))
    for row in rows:
        if row["date"] >= date(2026, 7, 12) and row["exit_close"] == 102.0:
            row["exit_close"] = 103.0
    result = _horizon_from_rows(5, rows)

    assert result.n_days == 12
    assert result.oos_n_days == 10
    assert result.oos_insufficient is False
    assert result.oos_long_short_spread == pytest.approx(0.04)
    assert result.long_short_spread == pytest.approx((2 * 0.03 + 10 * 0.04) / 12)


def test_exact_xnys_session_offsets_skip_weekends_and_holidays() -> None:
    signal = date(2026, 1, 16)
    pairs = _mature_pairs(
        [signal, date(2026, 1, 19)],  # Jan 19 is MLK Day, not a signal session.
        datetime(2026, 4, 15, 20, tzinfo=UTC),
    )

    assert pairs == [
        (5, signal, date(2026, 1, 26)),
        (20, signal, date(2026, 2, 17)),
        (60, signal, date(2026, 4, 15)),
    ]


def test_shortened_xnys_close_is_the_maturity_boundary() -> None:
    signal = date(2026, 11, 19)
    black_friday = date(2026, 11, 27)
    assert _mature_pairs([signal], datetime(2026, 11, 27, 17, 59, tzinfo=UTC)) == []
    assert _mature_pairs([signal], datetime(2026, 11, 27, 18, tzinfo=UTC)) == [
        (5, signal, black_friday),
    ]


async def test_compute_limits_mature_signal_dates_before_reading_prices(monkeypatch) -> None:
    monkeypatch.setattr(basket_edge, "_WINDOW_DATES", 2)
    older, previous, newest = (date(2026, 1, day) for day in (14, 15, 16))
    pool = AsyncMock()
    pool.fetchrow.return_value = {
        "universe_n": 25, "signal_dates": [newest, date(2026, 1, 20), older, previous],
    }
    # The newest date has no usable scores/prices. The metadata row must stay
    # in coverage; the route cannot pull in the older signal date to replace it.
    pool.fetch.return_value = [
        *({**row, "horizon": 5} for row in _rows(1, 25, previous)),
        {"horizon": 5, "date": newest, "ticker": None, "composite": None},
    ]
    monkeypatch.setattr(basket_edge, "get_db_pool", AsyncMock(return_value=pool))
    result = await basket_edge._compute_edge(as_of=datetime(2026, 1, 26, 21, tzinfo=UTC))

    pool.fetch.assert_awaited_once_with(
        basket_edge._EDGE_SQL, (5, 5), (previous, newest), (date(2026, 1, 23), date(2026, 1, 26)),
    )
    assert result.universe_n == 25
    assert [h.horizon for h in result.horizons] == [5, 20, 60]
    assert [h.n_days for h in result.horizons] == [1, 0, 0]
    first = result.horizons[0]
    assert first.coverage is not None
    assert first.coverage.selected_days == 2
