"""Retrospective scoreboard via a read-only in-memory stub, no database."""

from datetime import UTC, date, datetime

import pytest

from alpha_agent.backtest.scoreboard import compute_picks_scoreboard


_SESSIONS = [date(2026, 1, day) for day in (15, 16, 20, 21, 22)]
_AS_OF = datetime(2026, 1, 30, 22, tzinfo=UTC)


def _history(*, flat=False, sessions=_SESSIONS):
    # Give all nine names the same score. Three rise, three are flat, three
    # fall, so a total-order split fixes precisely which names go in each tail.
    scores = [dict(date=day, ticker=ticker, score=0.5)
              for day in sessions[:-1] for ticker in reversed("ABCDEFGHI")]
    closes = {(ticker, day): 100 * (1 if flat else 1.01 if ticker < "D" else 0.99 if ticker > "F" else 1)**i
              for i, day in enumerate(sessions) for ticker in "ABCDEFGHI"}
    return scores, closes


class _Pool:
    def __init__(self, scores, closes, benchmark):
        self.scores = scores
        self.prices = closes | {("SPY", day): close for day, close in benchmark.items()}
        self.requested_price_dates = None

    async def fetch(self, sql, *args):
        if "WITH recent_dates" in sql:
            assert "daily_prices" not in sql
            mature, limit = args
            selected = sorted({r["date"] for r in self.scores} & set(mature))[-limit:]
            return [r for r in self.scores if r["date"] in selected]
        assert "ticker = ANY" in sql and "date = ANY" in sql
        assert "LEAD" not in sql
        tickers, self.requested_price_dates = args
        return [dict(date=day, ticker=ticker, close=close)
                for (ticker, day), close in self.prices.items()
                if ticker in tickers and day in self.requested_price_dates]


async def test_ties_make_exact_disjoint_baskets_with_order_independent_results():
    scores, prices = _history()
    spy = dict(zip(_SESSIONS, [100, 101, 100, 103, 102], strict=True))
    result = await compute_picks_scoreboard(_Pool(scores, prices, spy), top_n=3, as_of=_AS_OF)
    shuffled = await compute_picks_scoreboard(_Pool(list(reversed(scores)), prices, spy), top_n=3, as_of=_AS_OF)
    assert result == shuffled
    assert result.days == 4
    assert result.long_cum == pytest.approx(1.01**4 - 1)
    assert result.short_cum == pytest.approx(0.99**4 - 1)
    assert result.long_hit_rate == result.short_hit_rate == 1.0
    assert result.mean_daily_turnover == 0.25
    assert result.spy_cum == pytest.approx(0.02)
    assert result.alpha_t is None
    assert result.coverage.tied_boundary_dates == tuple(_SESSIONS[:-1])


async def test_flat_tied_ranking_cannot_earn_transaction_costs():
    pool = _Pool(*_history(flat=True), dict.fromkeys(_SESSIONS, 100))
    result = await compute_picks_scoreboard(pool, top_n=3, cost_bps=10, as_of=_AS_OF)
    assert result.long_cum == result.short_cum == result.spy_cum == 0
    assert result.mean_daily_turnover == 0.25
    assert result.long_net_cum == pytest.approx(-0.001)  # initial entry only


async def test_stock_labels_do_not_cross_a_missing_session_or_include_market_holidays():
    scores, prices = _history()
    friday, holiday, wednesday = (date(2026, 1, day) for day in (16, 19, 21))
    scores.extend([
        dict(date=friday, ticker="GAP", score=99),
        *[dict(date=holiday, ticker=ticker, score=99) for ticker in "ABCDEFGHI"],
    ])
    prices.update({("GAP", friday): 100, ("GAP", wednesday): 1000})
    pool = _Pool(scores, prices, dict.fromkeys(_SESSIONS, 100) | {holiday: 1})
    result = await compute_picks_scoreboard(pool, top_n=3, as_of=_AS_OF)
    assert result.days == 3
    assert friday in result.coverage.selected_dates and friday not in result.coverage.evaluated_dates
    assert result.coverage.missing_tail_days == 1  # Tuesday is the exact next session.
    assert result.long_cum == pytest.approx(1.01**3 - 1)
    assert result.spy_cum == 0
    assert pool.requested_price_dates == _SESSIONS


@pytest.mark.parametrize("bad_close", [None, float("nan"), 0.0])
async def test_missing_spy_prevents_false_partial_comparison(bad_close):
    spy = dict(zip(_SESSIONS, [100, 101, 100, 103, 102], strict=True))
    if bad_close is None:
        del spy[_SESSIONS[0]]
    else:
        spy[_SESSIONS[0]] = bad_close
    result = await compute_picks_scoreboard(_Pool(*_history(), spy), top_n=3, as_of=_AS_OF)
    # Three exact SPY intervals survive, but the strategy has four returns.
    assert result.days == 4
    assert result.long_net_cum == pytest.approx(1.009 * 1.01**3 - 1)
    assert result.spy_cum is result.breakeven_cost_bps is None
    assert result.alpha_ann is result.alpha_t is result.beta is None
    assert result.coverage.matched_spy_days == 3


async def test_latest_mature_missing_tail_excludes_day_not_replaced_from_older_history():
    sessions = [*_SESSIONS, date(2026, 1, 23)]
    scores, prices = _history(sessions=sessions)
    del prices["A", sessions[-1]]
    result = await compute_picks_scoreboard(_Pool(scores, prices, dict.fromkeys(sessions, 100)),
                                          top_n=3, days=4, as_of=_AS_OF)
    assert result.days == 3
    assert result.coverage.selected_dates == tuple(sessions[1:-1])
    assert result.coverage.evaluated_dates == tuple(sessions[1:-2])
    assert result.coverage.missing_tail_days == 1
    assert result.coverage.scored_stock_days == 36
    assert result.coverage.known_stock_days == 35


async def test_missing_middle_keeps_tails_but_not_an_incomplete_universe_baseline():
    scores, prices = _history()
    del prices["D", _SESSIONS[-1]]
    result = await compute_picks_scoreboard(_Pool(scores, prices, dict.fromkeys(_SESSIONS, 100)),
                                          top_n=3, as_of=_AS_OF)
    assert result.days == 4
    assert result.coverage.matched_universe_days == 3
    assert result.coverage.scored_stock_days == 36 and result.coverage.known_stock_days == 35
    assert result.market_cum is result.base_rate is None
    assert result.spy_cum == 0


async def test_unclosed_and_reused_symbol_cannot_enter_baskets():
    scores, prices = _history()
    scores.append(dict(date=_SESSIONS[1], ticker="PARA", score=99))
    prices.update({("PARA", _SESSIONS[1]): 1, ("PARA", _SESSIONS[2]): 1000})
    before_close = datetime(2026, 1, 22, 20, tzinfo=UTC)
    result = await compute_picks_scoreboard(_Pool(scores, prices, dict.fromkeys(_SESSIONS, 100)),
                                          top_n=3, as_of=before_close)
    assert result.coverage.selected_dates == tuple(_SESSIONS[:3])
    assert result.coverage.scored_stock_days == result.coverage.known_stock_days == 27
    assert result.long_cum == pytest.approx(1.01**3 - 1)
