"""Five fixed start offsets, same-session controls, local panel only.

Exploratory check, not the registered forward protocol and not a bot policy.
Run: python -m scripts.research.decision_review_cadence
"""
from __future__ import annotations

import json
import math
from collections import defaultdict
from statistics import fmean

from alpha_agent.backtest.basket_execution import CloseLeg, _target_value, matched_execution
from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.research_eval.metrics import annualized_vol, max_drawdown
from alpha_agent.research_eval.protocol import PROTOCOL
from scripts.research.decision_review_comparison import fixed_inputs

HOLD = 5
TOP = 10


def closing_path(legs, stride, fee):
    """Trade dollar differences only; a held name stays in the book off-list."""
    book, net, marks, turnover = {}, [1.0], [1.0], 0.0
    for i, (leg, moves) in enumerate(legs):
        nav = net[-1]
        if i % stride == 0:
            names = set(leg.returns)
            budget = _target_value(book, names, nav, fee)
            target = {name: budget / len(names) for name in sorted(names)}
            traded = math.fsum(abs(target.get(k, 0) - book.get(k, 0)) for k in book.keys() | names)
            if not math.isclose(budget + fee * traded, nav, rel_tol=1e-11):
                raise ArithmeticError("Cash and transaction costs do not reconcile")
            marks.append(budget)
            turnover += traded
            book = target
        book = {ticker: value * (1 + moves[ticker]) for ticker, value in book.items()}
        nav = math.fsum(book.values())
        marks.append(nav)
        if i + 1 == len(legs):
            turnover += nav
            nav *= 1 - fee
            marks.append(nav)
        net.append(nav)
    return summary(net, marks) | {"two_sided_notional_per_initial": turnover}


def summary(net, marks):
    returns = [b / a - 1 for a, b in zip(net[:-1], net[1:], strict=True)]
    vol = annualized_vol(returns)
    return {
        "net": net[-1] - 1, "max_drawdown": max_drawdown(marks), "annual_vol": vol,
        "sharpe_rf0": fmean(returns) * 252 / vol if vol else None, "returns": returns,
    }


def spy_path(legs, fee):
    spy = 1 / (1 + fee)
    net = [1.0]
    for leg, _ in legs:
        spy *= 1 + leg.spy
        net.append(spy)
    marks = [1.0, 1 / (1 + fee), *net[1:], spy * (1 - fee)]
    net[-1] = marks[-1]
    return summary(net, marks) | {"two_sided_notional_per_initial": marks[1] + spy}

def schedule(inputs):
    """The synthetic signal is released one hour after the preceding XNYS close."""
    runs, snapshots, prices = inputs
    first = defaultdict(list)
    for row in snapshots:
        if row["rank"] <= TOP:
            first[row["run_id"]].append(row["ticker"])
    price = {(p["date"], p["ticker"]): p["close"] for p in prices}
    for i in range(len(runs) - 2):
        names = first[runs[i]["id"]]
        if len(set(names)) != TOP:
            raise ValueError("Incomplete top ranks")
        yield runs[i+1]["scheduled_for_date"], runs[i+2]["scheduled_for_date"], names, price


def phase_legs(rows):
    carried = set()
    legs = []
    for i, (entry, end, names, prices) in enumerate(rows):
        if i % HOLD == 0:
            carried = set(names)
        moves = {}
        for ticker in sorted(carried | set(names) | {"SPY"}):
            start_price, end_price = prices.get((entry, ticker)), prices.get((end, ticker))
            if (not valid_research_symbol(ticker, end)
                    or any(v is None or not math.isfinite(v) or v <= 0 for v in (start_price, end_price))):
                raise ValueError(f"Unresolved close or identity for {ticker} on {entry}/{end}")
            moves[ticker] = end_price / start_price - 1
        legs.append((CloseLeg(entry, end, {k: moves[k] for k in names}, moves["SPY"]), moves))
    return legs


def compare(legs, bps):
    fee = bps / 10000
    daily, five, spy = closing_path(legs, 1, fee), closing_path(legs, HOLD, fee), spy_path(legs, fee)
    control = matched_execution([leg for leg, _ in legs], fee)
    if not control or not all(math.isclose(x, y, abs_tol=1e-10) for x, y in [
        (daily["net"], control.rebalanced_net_cum), (daily["max_drawdown"], control.rebalanced_max_drawdown),
        (spy["net"], control.spy_hold_net_cum), (spy["max_drawdown"], control.spy_hold_max_drawdown),
    ]):
        raise ArithmeticError("Mismatched daily or SPY control")
    monthly = defaultdict(float)
    for (leg, _), d, w in zip(legs, daily.pop("returns"), five.pop("returns"), strict=True):
        monthly[leg.exit.strftime("%Y-%m")] += math.log1p(w) - math.log1p(d)
    spy.pop("returns")
    return {
        "daily": daily, "five": five, "spy": spy,
        "five_minus_daily_pp": 100 * (five["net"] - daily["net"]),
        "five_minus_spy_pp": 100 * (five["net"] - spy["net"]),
        "relative_wealth": math.expm1(math.fsum(monthly.values())),
        "monthly_log_wealth_gap": dict(monthly),
    }

def phases(inputs):
    rows = list(schedule(inputs))
    length = (len(rows) - HOLD + 1) // HOLD * HOLD
    if length < HOLD:
        raise ValueError("Insufficient data for all offsets")
    out = []
    for offset in range(HOLD):
        subset = rows[offset:offset+length]
        record = {"phase": offset, "entry": subset[0][0], "exit": subset[-1][1], "sessions": length}
        try:
            legs = phase_legs(subset)
        except ValueError as exc:
            record["unscored"] = str(exc)
        else:
            record["bps"] = {b: compare(legs, b) for b in (10, 0, 25)}
        out.append(record)
    return out


if __name__ == "__main__":
    print(json.dumps({
        "basis": "exploratory_12_minus_1_synthetic_lists_real_adjusted_closes",
        "primary_bps": 10, "top_n": TOP, "hold": HOLD,
        "blocks": {str(b.start): phases(fixed_inputs(b))
                   for b in (*PROTOCOL.validation, PROTOCOL.historical_test)},
    }, default=str, allow_nan=False))
