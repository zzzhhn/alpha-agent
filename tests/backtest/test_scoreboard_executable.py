"""Executable scoreboard receipts and returns, entirely offline."""
from dataclasses import asdict
from datetime import UTC, date, datetime
from unittest.mock import AsyncMock

import pytest
from fastapi import Response

from alpha_agent.backtest.scoreboard import (
    compute_executable_scoreboard,
    compute_executable_scoreboard_from_rows,
)
from alpha_agent.market_session import xnys_sessions
from scripts.research import published_list_diagnostic as diagnostic


def _history(n=3):
    sessions = [date(2026, 1, d) for d in (5, 6, 7, 8, 9, 12, 13, 14)]
    runs = [
        dict(id=i + 1, scheduled_for_date=d, run_type="daily_close", status="complete",
             finished_at=datetime(d.year, d.month, d.day, 22, tzinfo=UTC))
        for i, d in enumerate(sessions[:n])
    ]
    snapshots = [
        dict(run_id=run["id"], ticker=ticker, rank=rank, composite_z=5 - rank,
             eligible=True, in_universe=True)
        for run in runs for rank, ticker in enumerate(("A", "B", "C", "D"), 1)
    ]
    prices = [
        dict(ticker=ticker, date=d, close=100 * growth**i)
        for i, d in enumerate(sessions)
        for ticker, growth in (("A", 1.1), ("B", 1.1), ("C", 0.9), ("D", 0.9), ("SPY", 1.02))
    ]
    return runs, snapshots, prices


def _score(rows, **kwargs):
    return compute_executable_scoreboard_from_rows(*rows, top_n=2, **kwargs)


def test_public_diagnostic_counts_positive_and_relative_only_on_paired_dates(monkeypatch):
    monkeypatch.setattr(diagnostic, "TOP_N", 2)
    dates = xnys_sessions(date(2026, 1, 5), date(2026, 1, 21))
    runs, snapshots, prices = _history(5)
    prices += [dict(ticker=ticker, date=day, close=100 * g**i)
               for i, day in enumerate(dates[8:], 8)
               for ticker, g in (("A", 1.1), ("B", 1.1), ("SPY", 1.02))]
    rows = (runs, snapshots, _without(prices, {"SPY"}, dates[7]))
    result = diagnostic.describe(rows, dates, datetime(2026, 1, 22, tzinfo=UTC), 10)
    assert result["eligible"] == 4
    stats = result["five_session"]
    assert stats["positive"] == stats["positive_top"] == stats["positive_and_ahead"] == 4
    assert stats["mean_pp"] == pytest.approx(stats["leave_one_out_mean_pp"]["min"])
    assert sorted(item["n"] for item in stats["phases"]) == [0, 1, 1, 1, 1]


def _without(prices, tickers, day):
    return [p for p in prices if not (p["ticker"] in tickers and p["date"] == day)]


def test_unscored_coverage_explains_rank_gap_and_rejects_duplicate_rank():
    runs, snapshots, prices = _history(3)
    snapshots[1]["rank"] = 3
    snapshots[5]["rank"] = 1
    coverage = []
    assert _score((runs, snapshots, prices), unscored_coverage=coverage) is None
    assert [r.exclusion_reason for r in coverage] == ["incomplete_basket", "incomplete_basket", None]


def test_five_session_label_keeps_leaders_without_requiring_an_unrelated_laggard():
    runs, snapshots, prices = _history()
    prices = _without(prices, ["D"], date(2026, 1, 6))
    evidence = []
    assert _score((runs, snapshots, prices), as_of=datetime(2026, 1, 13, 22, tzinfo=UTC),
                  unscored_coverage=evidence) is None
    first = evidence[0].five_session
    assert first.status == "observed" and first.exit_date == date(2026, 1, 13)
    assert first.long_net == pytest.approx(1.1**5 * .999 / 1.001 - 1)
    assert first.spy_net == pytest.approx(1.02**5 * .999 / 1.001 - 1)
    assert evidence[1].five_session.status == "immature"


def test_five_session_missing_price_never_rolls_to_next_day():
    runs, snapshots, prices = _history()
    score = _score((runs, snapshots, _without(prices, ["B"], date(2026, 1, 13))))
    assert score.daily_coverage[0].five_session.status == "missing_stock"
    assert score.daily_coverage[1].five_session.status == "observed"


def test_large_five_session_close_moves_are_flagged_not_removed_or_adjusted():
    runs, snapshots, prices = _history()
    for item in prices:
        item["close"] = 100
        if item["date"] == date(2026, 1, 13):
            item["close"] = {"A": 50, "B": 129, "SPY": 130}.get(item["ticker"], 100)
    score = _score((runs, snapshots, prices), cost_bps=0)
    mark = score.daily_coverage[0].five_session
    assert mark.review_moves == pytest.approx({"A": -.50, "SPY": .30})
    assert mark.status == "observed" and mark.long_net == pytest.approx(-.105)
    assert score.daily_coverage[1].five_session.review_moves == {}


def test_no_fee_both_arms_equal_gross():
    score = _score(_history(), cost_bps=0)
    assert score.spy_net_cum == score.spy_cum
    assert score.long_net_cum == score.long_gross_cum


def test_returns_costs_and_relative_wealth():
    sb = _score(_history(), cost_bps=10)
    assert sb is not None
    assert sb.basis == "executable_v1"
    assert sb.days_evaluated == 3 and sb.excluded_days == 0
    assert sb.candidate_count == 12 and sb.unknown_count == 0
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)
    # Identical names on every day still incur BOTH buy and sell fees daily.
    assert sb.long_net_cum == pytest.approx((1.1 * .999 / 1.001)**3 - 1)
    assert sb.spy_net_cum == pytest.approx((1.02 * .999 / 1.001)**3 - 1)
    assert sb.long_net_cum < sb.long_gross_cum
    assert sb.short_gross_cum == pytest.approx(0.9**3 - 1)
    assert sb.spy_cum == pytest.approx(1.02**3 - 1)
    assert sb.long_minus_spy == pytest.approx(1.1**3 / 1.02**3 - 1)
    assert sb.cost_bps_used == 10
    assert sb.first_entry_date == date(2026, 1, 6)
    assert sb.last_exit_date == date(2026, 1, 9)
    assert sb.snapshot_run_ids == [1, 2, 3]
    assert all(d.evaluated and d.long_coverage == d.short_coverage == 1 for d in sb.daily_coverage)


def test_late_publication_uses_new_york_date_and_weekend_sessions():
    rows = _history()
    # Friday UTC is still Thursday in NY: enter Friday, exit Monday.
    rows[0][0]["finished_at"] = datetime(2026, 1, 9, 1, tzinfo=UTC)
    sb = _score(rows)
    day = sb.daily_coverage[0]
    assert day.entry_date == date(2026, 1, 9)
    assert day.exit_date == date(2026, 1, 12)
    assert sb.last_exit_date == date(2026, 1, 12)


def test_duplicate_execution_interval_counts_only_newest_market_date():
    rows = _history(4)
    # Both Jan 5 and Jan 6 signals would use Jan 7–8. Even though the
    # correction for Jan 5 published later, Jan 6 is the newer market signal.
    rows[0][0]["finished_at"] = datetime(2026, 1, 6, 23, tzinfo=UTC)
    for snapshot in rows[1]:
        if snapshot["run_id"] == 2:
            snapshot["rank"] = 5 - snapshot["rank"]
            snapshot["composite_z"] = 5 - snapshot["rank"]
    sb = _score(rows)
    assert sb.snapshot_run_ids == [1, 2, 3, 4]
    assert sb.days_evaluated == 3 and sb.excluded_days == 1
    assert sb.candidate_count == 16 and sb.unknown_count == 0
    older, newer = sb.daily_coverage[:2]
    assert older.entry_date == newer.entry_date == date(2026, 1, 7)
    assert older.exit_date == newer.exit_date == date(2026, 1, 8)
    assert older.long_coverage == newer.long_coverage == 1
    assert not older.evaluated and newer.evaluated
    assert older.exclusion_reason == "duplicate_interval"
    assert sb.long_gross_cum == pytest.approx(0.9 * 1.1**2 - 1)
    assert sb.long_net_cum == pytest.approx(0.9 * 1.1**2 * (.999 / 1.001)**3 - 1)
    assert sb.spy_cum == pytest.approx(1.02**3 - 1)
    assert sb.long_minus_spy == pytest.approx(0.9 * 1.1**2 / 1.02**3 - 1)


def test_duplicate_does_not_fall_back_to_older_signal_with_better_coverage():
    rows = _history(5)
    rows[0][0]["finished_at"] = datetime(2026, 1, 6, 23, tzinfo=UTC)
    for snapshot in rows[1]:
        if snapshot["run_id"] == 2:
            snapshot["ticker"] = "MISSING_" + snapshot["ticker"]
    sb = _score(rows)
    assert sb.snapshot_run_ids == [1, 2, 3, 4, 5]
    assert sb.days_evaluated == 3 and sb.excluded_days == 2
    assert sb.candidate_count == 20 and sb.unknown_count == 4
    assert sb.daily_coverage[0].long_coverage == 1
    assert sb.daily_coverage[1].long_coverage == 0
    assert not any(row.evaluated for row in sb.daily_coverage[:2])
    assert sb.first_entry_date == date(2026, 1, 8)
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)
    assert sb.spy_cum == pytest.approx(1.02**3 - 1)


def test_duplicate_cannot_supply_the_third_interval_required_for_history():
    rows = _history(3)
    rows[0][0]["finished_at"] = datetime(2026, 1, 6, 23, tzinfo=UTC)
    assert _score(rows) is None


def test_holiday_is_not_an_execution_session():
    rows = _history()
    # MLK Monday has no XNYS session. Add only the actual Tue/Wed endpoints.
    rows[0][0]["finished_at"] = datetime(2026, 1, 17, 1, tzinfo=UTC)
    for d in (20, 21):
        rows[2].extend(dict(ticker=t, date=date(2026, 1, d), close=100)
                       for t in ("A", "B", "C", "D", "SPY"))
    sb = _score(rows)
    assert sb.daily_coverage[0].entry_date == date(2026, 1, 20)
    assert sb.daily_coverage[0].exit_date == date(2026, 1, 21)


@pytest.mark.parametrize("ticker", ["A", "D"])
def test_missing_next_session_is_unknown_and_half_coverage_excludes_interval(ticker):
    runs, snapshots, prices = _history(4)
    # Later closes exist, but must never substitute for the missing Monday exit.
    prices = _without(prices, {ticker}, date(2026, 1, 12))
    sb = _score((runs, snapshots, prices))
    assert sb.days_evaluated == 3 and sb.excluded_days == 1
    assert sb.candidate_count == 16 and sb.unknown_count == 1
    day = sb.daily_coverage[-1]
    assert not day.evaluated and day.exclusion_reason == "missing_basket_prices"
    assert day.long_candidate_count == day.short_candidate_count == 2
    assert (day.long_coverage, day.short_coverage) == (
        (0.5, 1) if ticker == "A" else (1, 0.5)
    )
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)
    assert sb.short_gross_cum == pytest.approx(0.9**3 - 1)


def test_missing_entry_is_unknown_too():
    runs, snapshots, prices = _history(4)
    prices = _without(prices, {"A"}, date(2026, 1, 6))
    sb = _score((runs, snapshots, prices))
    assert sb.unknown_count == 1 and sb.candidate_count == 16
    assert sb.daily_coverage[0].long_known_count == 1


def test_losing_endpoint_is_kept_in_basket():
    rows = _history()
    for p in rows[2]:
        if p["ticker"] == "A" and p["date"] == date(2026, 1, 9):
            p["close"] = 0  # A total loss is known, not a missing observation.
    sb = _score(rows)
    assert sb.unknown_count == 0
    assert sb.daily_coverage[-1].long_known_count == 2
    assert sb.long_gross_cum == pytest.approx(1.1**2 * (1 + (-1 + 0.1) / 2) - 1)


@pytest.mark.parametrize("tickers", [{"A", "B"}, {"C", "D"}])
def test_under_half_of_either_basket_excludes_day_without_shrinking_denominator(tickers):
    runs, snapshots, prices = _history(4)
    prices = _without(prices, tickers, date(2026, 1, 6))
    sb = _score((runs, snapshots, prices))
    assert sb.days_evaluated == 3 and sb.excluded_days == 1
    assert sb.candidate_count == 16 and sb.unknown_count == 2
    assert not sb.daily_coverage[0].evaluated
    assert sb.first_entry_date == date(2026, 1, 7)
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)


def test_spy_missing_interval_is_excluded_from_both_arms():
    runs, snapshots, prices = _history(4)
    prices = _without(prices, {"SPY"}, date(2026, 1, 6))
    # Excluded strategy interval has a huge return; prove it is not compounded.
    for p in prices:
        if p["ticker"] in {"A", "B"} and p["date"] == date(2026, 1, 6):
            p["close"] = 1
    sb = _score((runs, snapshots, prices))
    assert sb.days_evaluated == 3 and sb.excluded_days == 1
    assert sb.candidate_count == 16 and sb.unknown_count == 0
    assert sb.daily_coverage[0].long_coverage == 1
    assert not sb.daily_coverage[0].evaluated
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)
    assert sb.spy_cum == pytest.approx(1.02**3 - 1)


@pytest.mark.parametrize("n", [0, 1, 2])
def test_fewer_than_three_days_returns_none(n):
    assert _score(_history(n)) is None


def test_as_of_cutoff_rejects_incomplete_exit_even_with_a_price_row():
    runs, snapshots, prices = _history(4)
    # A future correction for an earlier date cannot replace the known one.
    runs.append({**runs[0], "id": 99, "finished_at": datetime(2026, 1, 12, 21, 1, tzinfo=UTC)})
    before_close = datetime(2026, 1, 12, 20, 59, tzinfo=UTC)
    first = _score((runs, snapshots, prices), as_of=before_close)
    assert first.snapshot_run_ids == [1, 2, 3, 4]
    assert first.days_evaluated == 3 and first.excluded_days == 1
    assert first.last_exit_date == date(2026, 1, 9)
    assert first.daily_coverage[-1].exclusion_reason == "immature_interval"
    at_close = before_close.replace(hour=21, minute=0)
    second = _score((runs, snapshots, prices), as_of=at_close)
    assert second.days_evaluated == 4 and second.excluded_days == 0


def test_duplicate_snapshot_rows_do_not_double_weight_and_reused_symbol_is_unknown():
    runs, snapshots, prices = _history(4)
    snapshot = next(r for r in snapshots if r["run_id"] == 1 and r["ticker"] == "A")
    snapshots.append(snapshot.copy())
    history = _score((runs, snapshots, prices))
    assert history.candidate_count == 16 and history.days_evaluated == 4
    for row in snapshots:
        if row["run_id"] == 1 and row["ticker"] == "A":
            row["ticker"] = "PARA"
    prices.extend({**r, "ticker": "PARA"} for r in list(prices) if r["ticker"] == "A")
    history = _score((runs, snapshots, prices))
    assert history.days_evaluated == 3 and history.unknown_count == 1
    assert history.daily_coverage[0].exclusion_reason == "missing_basket_prices"


def test_exclusions_can_reduce_history_below_minimum():
    runs, snapshots, prices = _history()
    assert _score((runs, snapshots, _without(prices, {"SPY"}, date(2026, 1, 6)))) is None


def test_canonical_run_uses_latest_finish_then_highest_id():
    runs, snapshots, prices = _history()
    original = runs[0]
    # A higher id with an earlier finish must lose to the later publication.
    runs.extend([
        {**original, "id": 100},
        {**original, "id": 10, "finished_at": datetime(2026, 1, 6, 1, tzinfo=UTC)},
        {**original, "id": 11, "finished_at": datetime(2026, 1, 6, 1, tzinfo=UTC)},
        {**original, "id": 12, "finished_at": None},
        {**original, "id": 13, "status": "failed"},
        {**original, "id": 14, "run_type": "intraday"},
    ])
    snapshots.extend({**row, "run_id": 11} for row in list(snapshots) if row["run_id"] == 1)
    sb = _score((list(reversed(runs)), snapshots, prices))
    assert sb.snapshot_run_ids == [11, 2, 3]
    assert sb.candidate_count == 12
    assert sb.long_gross_cum == pytest.approx(1.1**3 - 1)


def test_canonical_run_without_eligible_members_does_not_fall_back():
    runs, snapshots, prices = _history(4)
    runs.append({**runs[0], "id": 99})
    sb = _score((runs, snapshots, prices))
    assert sb.snapshot_run_ids == [99, 2, 3, 4]
    assert sb.excluded_days == 1 and sb.candidate_count == 12
    assert sb.daily_coverage[0].long_coverage == 0


def test_window_applies_before_price_filtering():
    runs, snapshots, prices = _history(5)
    prices = _without(prices, {"SPY"}, date(2026, 1, 13))
    assert _score((runs, snapshots, prices), days=3) is None
    sb = _score((runs, snapshots, prices), days=4)
    assert sb.days_evaluated == 3 and sb.excluded_days == 1
    assert sb.snapshot_run_ids == [2, 3, 4, 5]


def test_eligibility_nulls_and_bottom_ticker_tie_break():
    runs, snapshots, prices = _history()
    for row in snapshots:
        if row["ticker"] in {"C", "D"}:
            row["composite_z"] = -1
    for p in prices:
        if p["ticker"] == "D":
            p["close"] = 100  # D would change the bottom return if selected.
    for run in runs:
        for changes in ({"eligible": False}, {"in_universe": False},
                        {"rank": None}, {"composite_z": None}):
            snapshots.append(dict(run_id=run["id"], ticker=f"INVALID{len(snapshots)}",
                                  rank=1, composite_z=-100, eligible=True,
                                  in_universe=True) | changes)
    sb = compute_executable_scoreboard_from_rows(
        runs, list(reversed(snapshots)), prices, top_n=1,
    )
    assert sb.candidate_count == 6 and sb.unknown_count == 0
    assert sb.short_gross_cum == pytest.approx(0.9**3 - 1)
    assert all(row.boundary_tie for row in sb.daily_coverage)


async def test_published_view_does_not_invoke_reconstruction(monkeypatch):
    from alpha_agent.api.routes import picks
    from alpha_agent.backtest import scoreboard
    monkeypatch.setattr(picks, "get_db_pool", AsyncMock())
    slow = AsyncMock(side_effect=TimeoutError)
    monkeypatch.setattr(scoreboard, "compute_picks_scoreboard", slow)

    async def short_history(*args, unscored_coverage, **kwargs):
        assert kwargs["long_only"]
        return _score(_history(2), unscored_coverage=unscored_coverage, long_only=True)
    monkeypatch.setattr(scoreboard, "compute_executable_scoreboard", short_history)
    payload = await picks.picks_scoreboard(Response(), top_n=3, days=5, view="published_long")
    assert payload.basis == "executable_only" and len(payload.unscored_coverage) == 2
    assert len(payload.market_dates) == 5
    assert payload.retrospective_status == "not_requested"
    slow.assert_not_called()


def test_published_view_never_compounds_across_an_absent_list():
    runs, snapshots, prices = _history(5)
    del runs[1]
    score = _score((runs, snapshots, prices), long_only=True)
    assert score.days_evaluated == 4 and score.continuous is None
    assert score.daily_coverage[0].five_session.status == "observed"
    assert score.long_gross_cum is score.long_net_cum is score.long_minus_spy is None
    assert score.spy_cum is score.spy_net_cum is None


def test_complete_long_loss_cannot_be_erased_by_a_missing_laggard():
    runs, snapshots, prices = _history(4)
    for p in prices:
        if p["ticker"] in ("A", "B") and p["date"] >= date(2026, 1, 8):
            p["close"] *= .5 / 1.1
    prices = _without(prices, ["D"], date(2026, 1, 8))
    sb = _score((runs, snapshots, prices), long_only=True)
    assert sb.days_evaluated == 4
    assert sb.short_gross_cum is None
    assert sb.long_gross_cum == pytest.approx(1.1**3 * .5 - 1)
    assert sb.continuous.rebalanced_net_cum == pytest.approx(1.1**3 * .5 * .999 / 1.001 - 1)


async def test_loader_fetches_only_snapshot_tickers_and_exact_session_endpoints():
    rows = _history()
    rows[1].append(dict(run_id=1, ticker="MIDDLE", rank=5, composite_z=2.5,
                        eligible=True, in_universe=True))

    class Pool:
        def __init__(self):
            self.calls = []

        async def fetch(self, sql, *args):
            self.calls.append((sql, args))
            return rows[len(self.calls) - 1]

    pool = Pool()
    as_of = datetime(2026, 1, 10, tzinfo=UTC)
    sb = await compute_executable_scoreboard(pool, top_n=2, days=7, cost_bps=15, as_of=as_of)
    assert sb == _score(rows, days=7, cost_bps=15, as_of=as_of)
    assert "DISTINCT ON (scheduled_for_date)" in pool.calls[0][0]
    assert "finished_at DESC, id DESC" in pool.calls[0][0]
    assert pool.calls[0][1] == (7, as_of)
    assert pool.calls[1][1] == ([1, 2, 3],)
    assert list(zip(*pool.calls[2][1], strict=True)) == [
        (s, date(2026, 1, d)) for s in ("A", "B", "C", "D", "SPY") for d in (6, 7, 8, 9)
    ]


@pytest.mark.parametrize("old_exists,fail", [(True, False), (True, True), (False, False)])
async def test_route_attaches_independently_and_preserves_legacy_null(monkeypatch, old_exists, fail):
    from alpha_agent.api.routes import picks
    from alpha_agent.backtest import scoreboard

    old = scoreboard.Scoreboard(
        days=3, top_n=2, long_cum=0.1, short_cum=-0.1, market_cum=0,
        spread_cum=0.2, long_hit_rate=1, short_hit_rate=1, base_rate=0.5,
        spy_cum=0.02, mean_daily_turnover=0, long_net_cum=0.09, cost_bps_used=10,
        breakeven_cost_bps=None, beta=None, alpha_ann=None, alpha_t=None,
    ) if old_exists else None
    executable = _score(_history())
    loader = AsyncMock(side_effect=RuntimeError("unavailable")) if fail else AsyncMock(
        return_value=executable,
    )
    monkeypatch.setattr(picks, "get_db_pool", AsyncMock(return_value=object()))
    monkeypatch.setattr(scoreboard, "compute_picks_scoreboard", AsyncMock(return_value=old))
    monkeypatch.setattr(scoreboard, "compute_executable_scoreboard", loader)
    response = Response()
    result = await picks.picks_scoreboard(response, top_n=3, days=5)
    loader.assert_awaited_once()
    if fail:
        assert response.headers["cache-control"] == "no-store"
        assert result.executable_status == "unavailable"
    else:
        assert "s-maxage=3600" in response.headers["cache-control"]
    if old is None:
        assert result is None
    else:
        assert result.basis == "retrospective_v0"
        assert {key: getattr(result, key) for key in asdict(old)} == asdict(old)
        if fail:
            assert result.executable is None
        else:
            assert result.executable.model_dump() == asdict(executable)
            assert result.model_dump(mode="json")["executable"]["first_entry_date"] == "2026-01-06"
