"""Cash/position identities, not a performance target."""
from datetime import date

import pytest

from alpha_agent.backtest.basket_execution import CloseLeg, _target_value, matched_execution


def leg(day, returns, spy=0.02):
    return CloseLeg(date(2026, 1, day), date(2026, 1, day + 1), returns, spy)


def test_kept_positions_pay_only_for_drift():
    amount = _target_value({"A": 75, "B": 25}, {"A", "B"}, 100, .001)
    assert amount == pytest.approx(99.95)
    assert 75 - amount / 2 == pytest.approx(25.025)
    assert amount / 2 - 25 == pytest.approx(24.975)
    assert _target_value({"A": 50, "B": 50}, {"A", "B"}, 100, .001) == pytest.approx(100)


def test_all_names_replaced_equals_daily_round_trips():
    rows = [leg(5, {"A": .1}), leg(6, {"B": -.05}), leg(7, {"C": .01})]
    score = matched_execution(rows, .001)
    assert score.rebalanced_net_cum == pytest.approx(1.1 * .95 * 1.01 * (.999 / 1.001)**3 - 1)
    assert score.spy_hold_net_cum == pytest.approx(1.02**3 * (.999 / 1.001) - 1)
    assert score.rebalanced_max_drawdown < -.05
    assert matched_execution(rows, 0).rebalanced_net_cum == pytest.approx(1.1 * .95 * 1.01 - 1)
    assert matched_execution([rows[0], rows[-1]], .001) is None


def test_zero_wealth_cannot_resurrect():
    score = matched_execution([leg(5, {"A": -1}), leg(6, {"B": 1})], .001)
    assert score.rebalanced_net_cum == score.rebalanced_max_drawdown == -1


def test_rally_does_not_hide_drawdowns_from_trading_at_the_close():
    score = matched_execution([leg(i, {str(i): .02}) for i in (5, 6, 7)], .001)
    assert score.rebalanced_max_drawdown == pytest.approx(.999 / 1.001 - 1)
    # The entry cost is .001 / 1.001; the slightly larger exit drawdown
    # is measured against the unliquidated high water mark.
    assert score.spy_hold_max_drawdown == pytest.approx(-.001)
