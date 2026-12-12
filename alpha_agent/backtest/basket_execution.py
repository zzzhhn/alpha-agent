"""Paired fractional-close experiments, never orders or an account NAV."""
from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date


@dataclass(frozen=True)
class CloseLeg:
    entry: date
    exit: date
    returns: dict[str, float]
    spy: float


@dataclass(frozen=True)
class MatchedExecution:
    rebalanced_net_cum: float
    spy_hold_net_cum: float
    rebalanced_max_drawdown: float
    spy_hold_max_drawdown: float


def _target_value(book: dict[str, float], names: set[str], nav: float, fee: float) -> float:
    """Find the investible NAV after fees on traded dollars, including deletions.

    The cost equation is increasing for 0 <= fee < 1. Existing shares drift
    between closes, so identical names do not imply zero rebalancing.
    """
    if not fee or not nav:
        return nav
    if not book:
        return nav / (1 + fee)
    removals = sum(value for ticker, value in book.items() if ticker not in names)
    held = [book.get(ticker, 0.0) for ticker in sorted(names)]
    lo, hi = 0.0, nav
    for _ in range(48):
        amount = (hi + lo) / 2
        target = amount / len(held)
        traded = removals + sum(abs(target - current) for current in held)
        if amount + fee * traded <= nav:
            lo = amount
        else:
            hi = amount
    return lo


def matched_execution(legs: list[CloseLeg], fee: float) -> MatchedExecution | None:
    """Start in cash and liquidate both arms. Never restart after a data gap."""
    ordered = sorted(legs, key=lambda leg: leg.entry)
    if not ordered or any(a.exit != b.entry for a, b in zip(ordered, ordered[1:])):
        return None
    nav = peak = spy_peak = 1.0
    spy = 1.0 / (1 + fee)
    book: dict[str, float] = {}
    dd, spy_dd = 0.0, spy - 1.0
    for i, leg in enumerate(ordered):
        # Mark both sides of each close transaction. A rally on the next
        # session must not conceal an entry/rebalance fee paid today.
        invested = _target_value(book, set(leg.returns), nav, fee)
        dd = min(dd, invested / peak - 1.0)
        allocation = invested / len(leg.returns)
        book = {ticker: allocation * (1.0 + ret) for ticker, ret in leg.returns.items()}
        nav = math.fsum(book.values())
        spy *= 1.0 + leg.spy
        peak = max(peak, nav)
        spy_peak = max(spy_peak, spy)
        if i == len(ordered) - 1:
            nav *= 1.0 - fee
            spy *= 1.0 - fee
        dd = min(dd, nav / peak - 1.0)
        spy_dd = min(spy_dd, spy / spy_peak - 1.0)
    return MatchedExecution(nav - 1, spy - 1, dd, spy_dd)
