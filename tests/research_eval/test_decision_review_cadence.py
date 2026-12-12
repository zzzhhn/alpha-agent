"""No real service or data credentials: tiny paths that discriminate the hypotheses."""
from datetime import date
from math import prod

import pytest

from scripts.research.decision_review_cadence import compare, phase_legs


def series():
    dates = [date(2026, 1, day) for day in (5, 6, 7, 8, 9, 12)]
    prices = {(day, name): 100.0 for day in dates for name in ("A", "B", "SPY")}
    prices[dates[2], "A"] = 50
    return [(day, dates[i+1], ["B"] if i else ["A"], prices) for i, day in enumerate(dates[:-1])]


def test_slow_book_keeps_dropped_share_and_marks_mid_window_drawdown():
    rows = series()
    r = compare(phase_legs(rows), 10)
    assert r["five"]["max_drawdown"] == pytest.approx(.5 / 1.001 - 1)
    assert r["five"]["net"] == pytest.approx(r["spy"]["net"])
    assert r["daily"]["net"] == pytest.approx((.999 / 1.001)**2 - 1)
    assert r["five"]["two_sided_notional_per_initial"] == pytest.approx(2 / 1.001)
    assert r["relative_wealth"] == pytest.approx(1.001 / .999 - 1)
    assert prod(1 + r[s]["net"] for s in ("five", "daily")) == pytest.approx((.999 / 1.001)**3)


def test_missing_close_of_a_dropped_name_invalidates_comparison():
    rows = series()
    del rows[0][3][rows[2][0], "A"]
    with pytest.raises(ValueError, match="Unresolved close"):
        phase_legs(rows)
