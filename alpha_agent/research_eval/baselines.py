"""Share/cash replay of the two frozen offline controls; never a trading API.

Prices are adjusted research units, not a raw corporate-action cash ledger.
Only the diagnostic wrapper imports the existing local bundle loader.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from hashlib import sha256
from math import ceil, floor, isfinite, isnan, sqrt
from pathlib import Path
from statistics import fmean
from typing import Mapping, Sequence

from .metrics import annualized_vol, calendar_dates, max_drawdown, numbers
from .protocol import PROTOCOL, DateRange, FrozenProtocol


Matrix = Sequence[Sequence] | Mapping[date, Mapping[str, object]]
ARMS = ("ew_monthly", "momentum_12_1")


@dataclass(frozen=True)
class Trade:
    date: date
    ticker: str
    side: str
    qty: int  # executed shares; zero for unfilled orders
    price: float | None  # reference close, before slippage
    cost: float
    status: str
    reason: str | None
    requested_qty: int  # after turnover scaling and truncation


@dataclass(frozen=True)
class Rebalance:
    date: date
    signal_date: date
    nav_before: float
    requested_notional: float  # before scaling, including unavailable trades at last marks
    scale: float
    gross_notional: float  # actually executed, before costs
    turnover: float  # gross_notional / nav_before
    initial_build: bool


@dataclass(frozen=True)
class BaselineResult:
    arm: str
    nav: dict[date, float]
    cash: dict[date, float]
    holdings: dict[date, dict[str, int]]
    trades: list[Trade]
    rebalances: list[Rebalance]
    turnover: dict[date, float]
    total_costs: float
    stale_counts: dict[date, int]  # held names without today's close (stock-days)
    missing_counts: dict[date, int]  # all missing input closes, held or not
    protocol_version: str
    protocol_fingerprint: str
    initial_capital: float
    fee_bps: float
    slippage_bps: float


def _rows(matrix: Matrix, days: tuple[date, ...], tickers: tuple[str, ...]) -> tuple:
    if isinstance(matrix, Mapping):
        if set(matrix) != set(days) or any(set(row) != set(tickers) for row in matrix.values()):
            raise ValueError("matrix mappings must contain exactly the sessions and tickers")
        rows = tuple(tuple(matrix[day][ticker] for ticker in tickers) for day in days)
    else:
        # ndarray.tolist converts numpy scalars without making numpy a core dependency.
        rows = tuple(tuple(row) for row in (
            matrix.tolist() if hasattr(matrix, "tolist") else matrix
        ))
    if len(rows) != len(days) or any(len(row) != len(tickers) for row in rows):
        raise ValueError("matrix shape must be (sessions, tickers)")
    return rows


def _validate_protocol(protocol: FrozenProtocol) -> None:
    if (protocol.baseline_rebalance != "month_end_d1_close"
            or protocol.baseline_shares != "integer_sell_first_cash_constrained"
            or protocol.baseline_tie_break != "ticker_ascending"):
        raise ValueError("unsupported baseline execution convention")
    capital, position, initial_cap, later_cap = numbers((
        protocol.baseline_initial_capital, protocol.baseline_max_position,
        protocol.baseline_initial_turnover_cap, protocol.baseline_rebalance_turnover_cap,
    ))
    if capital <= 0 or not 0 < position <= 1 or not 0 <= later_cap <= initial_cap <= 1:
        raise ValueError("invalid baseline capital/position/turnover caps")
    lookback, skip, top = (protocol.momentum_lookback_sessions,
                           protocol.momentum_skip_sessions, protocol.momentum_top_n)
    if any(type(x) is not int for x in (lookback, skip, top)) or not 0 <= skip < lookback or top < 1:
        raise ValueError("invalid momentum lookback/skip/top_n")


def _targets(arm, index, prices, eligible, tickers, protocol):
    candidates = [j for j in range(len(tickers)) if eligible[index][j]]
    if arm == "ew_monthly":
        candidates = [j for j in candidates if not isnan(prices[index][j])]
        weight = min(1 / len(candidates), protocol.baseline_max_position) if candidates else 0
    else:
        if index < protocol.momentum_lookback_sessions:
            return {}
        older = prices[index - protocol.momentum_lookback_sessions]
        recent = prices[index - protocol.momentum_skip_sessions]
        candidates = [j for j in candidates if not isnan(older[j]) and not isnan(recent[j])]
        candidates.sort(key=lambda j: (-(recent[j] / older[j] - 1), tickers[j]))
        candidates = candidates[:protocol.momentum_top_n]
        weight = min(1 / protocol.momentum_top_n, protocol.baseline_max_position)
    return dict.fromkeys(candidates, weight)


def _rebalance(day, signal_day, targets, prices, marks, shares, cash, tickers,
               protocol, buy_rate, sell_rate, initial_build):
    nav = cash + sum(qty * mark for qty, mark in zip(shares, marks) if qty)
    if not isfinite(nav) or nav <= 0:
        raise ValueError("non-finite or insolvent baseline NAV")
    # Unavailable prices cannot be tradable. Their last marks still consume
    # the proportional budget, so missing orders never finance substitution.
    deltas = [targets.get(j, 0) * nav - shares[j] * marks[j] for j in range(len(tickers))]
    gross = sum(abs(delta) for delta in deltas)
    cap = (protocol.baseline_initial_turnover_cap if initial_build
           else protocol.baseline_rebalance_turnover_cap)
    scale = min(1, cap * nav / gross) if gross else 1.0
    orders, trades = {}, []
    for j, delta in enumerate(deltas):
        mark = marks[j]
        qty = floor(abs(delta) * scale / mark) if mark > 0 else 0
        if not qty:
            continue
        side = "buy" if delta > 0 else "sell"
        if isnan(prices[j]):
            trades.append(Trade(day, tickers[j], side, 0, None, 0.0,
                                "unfilled", "missing_price", qty))
        else:
            orders[j] = (side, qty)

    executed = 0.0
    for j in sorted(orders, key=lambda j: tickers[j]):
        side, qty = orders[j]
        if side != "sell":
            continue
        notional = qty * prices[j]
        cost = notional * sell_rate
        cash += notional - cost
        shares[j] -= qty
        executed += notional
        trades.append(Trade(day, tickers[j], side, qty, prices[j], cost, "filled", None, qty))

    buys = {j: qty for j, (side, qty) in orders.items() if side == "buy"}
    required = sum(qty * prices[j] * (1 + buy_rate) for j, qty in buys.items())
    # Literal ascending reduction priority: trim A before B, protecting later
    # tickers' planned quantities. Never add shares or a lower-ranked name.
    for j in sorted(buys, key=lambda j: tickers[j]):
        if required <= cash:
            break
        unit_cost = prices[j] * (1 + buy_rate)
        removed = min(buys[j], ceil((required - cash) / unit_cost))
        buys[j] -= removed
        required = sum(qty * prices[k] * (1 + buy_rate) for k, qty in buys.items())

    for j in sorted(buys, key=lambda j: tickers[j]):
        qty, requested = buys[j], orders[j][1]
        notional = qty * prices[j]
        cost = notional * buy_rate
        cash -= notional + cost
        shares[j] += qty
        executed += notional
        trades.append(Trade(day, tickers[j], "buy", qty, prices[j], cost,
                            "filled" if qty == requested else "partial" if qty else "unfilled",
                            None if qty == requested else "insufficient_cash", requested))
    if cash < -1e-8 or any(qty < 0 for qty in shares):
        raise ValueError("cash/share execution invariant violated")
    cash = max(0.0, cash)  # floating point residue only
    receipt = Rebalance(day, signal_day, nav, gross, scale, executed, executed / nav, initial_build)
    return cash, trades, receipt


def replay_baseline(
    arm: str, sessions: Sequence[date], tickers: Sequence[str],
    adjusted_close: Matrix, eligibility: Matrix, *, protocol: FrozenProtocol = PROTOCOL,
    fee_bps: float | None = None, slippage_bps: float | None = None,
    window: DateRange | None = None,
) -> BaselineResult:
    """Replay one arm from cash, with optional earlier sessions as signal warmup.

    Matrices are row-major arrays, or date -> ticker -> value mappings. NaN is
    the sole missing-price sentinel; other nonpositive/non-finite prices fail.
    The caller supplies a complete session calendar. Only in-window month-end
    signals trade, on the next in-window session's close; no block-start entry,
    retries, future-data filtering, or terminal liquidation is manufactured.

    Targets are fractions of pre-cost execution NAV. Missing executions use
    last marks for delta/budget calculation only. Initial 100% budget remains
    available until the first successful buy; later monthly budgets are 20%.
    Cash shortfalls reduce planned buys starting at the ascending-first ticker.
    """
    if arm not in ARMS:
        raise ValueError(f"unknown baseline arm: {arm}")
    _validate_protocol(protocol)
    days, names = calendar_dates(sessions), tuple(tickers)
    if not days or not names or any(not isinstance(t, str) or not t for t in names):
        raise ValueError("nonempty sessions and ticker strings required")
    if len(set(names)) != len(names):
        raise ValueError("tickers must be unique")
    prices = tuple(tuple(float(value) for value in row)
                   for row in _rows(adjusted_close, days, names))
    if any(not isnan(p) and (not isfinite(p) or p <= 0) for row in prices for p in row):
        raise ValueError("prices must be positive finite or NaN")
    eligible = _rows(eligibility, days, names)
    if any(type(value) is not bool for row in eligible for value in row):
        raise ValueError("eligibility must be boolean")
    fee, slip = numbers((protocol.l2_fee_bps if fee_bps is None else fee_bps,
                         protocol.l2_extra_slippage_bps if slippage_bps is None else slippage_bps))
    if not 0 <= fee < 10000 or not 0 <= slip < 10000:
        raise ValueError("invalid fee/slippage bps")
    f, s = fee / 10000, slip / 10000
    buy_rate, sell_rate = f + s + f * s, f + s - f * s
    indices = [i for i, day in enumerate(days)
               if window is None or window.start <= day <= window.end]
    if not indices:
        raise ValueError("window absent from sessions")
    # The final observed month-end has no D+1 inside the window: no execution.
    month_ends = {i for i, nxt in zip(indices, indices[1:])
                  if (days[i].year, days[i].month) != (days[nxt].year, days[nxt].month)}
    nav_path, cash_path, holdings, stale_counts, missing_counts = {}, {}, {}, {}, {}
    shares, marks = [0] * len(names), [0.0] * len(names)
    cash, built, pending = float(protocol.baseline_initial_capital), False, None
    trades, rebalances = [], []
    for i in range(indices[-1] + 1):
        day, row = days[i], prices[i]
        for j, price in enumerate(row):
            if not isnan(price):
                marks[j] = price
        if i < indices[0]:
            continue
        if pending is not None:
            signal, targets = pending
            cash, fills, receipt = _rebalance(
                day, days[signal], targets, row, marks, shares, cash, names,
                protocol, buy_rate, sell_rate, not built,
            )
            trades.extend(fills)
            rebalances.append(receipt)
            built = built or any(trade.qty > 0 and trade.side == "buy" for trade in fills)
            pending = None
        nav_path[day] = cash + sum(qty * mark for qty, mark in zip(shares, marks) if qty)
        if not isfinite(nav_path[day]):
            raise ValueError("non-finite baseline NAV")
        cash_path[day] = cash
        holdings[day] = {ticker: qty for ticker, qty in zip(names, shares) if qty}
        stale_counts[day] = sum(qty > 0 and isnan(price) for qty, price in zip(shares, row))
        missing_counts[day] = sum(isnan(price) for price in row)
        if i in month_ends:
            pending = (i, _targets(arm, i, prices, eligible, names, protocol))
    return BaselineResult(
        arm, nav_path, cash_path, holdings, trades, rebalances,
        {item.date: item.turnover for item in rebalances}, sum(t.cost for t in trades),
        stale_counts, missing_counts, protocol.version, protocol.fingerprint,
        float(protocol.baseline_initial_capital), fee, slip,
    )


def _observed_nav_risk(initial: float, nav: Sequence[float]) -> dict:
    # No synthetic first daily return. Pre-cost day 0 is the drawdown origin.
    returns = [after / before - 1 for before, after in zip(nav, nav[1:])]
    daily_vol = annualized_vol(returns, periods=1)
    return {
        "daily_return_count": len(returns),
        "max_drawdown": max_drawdown((initial, *nav)),
        "daily_vol": daily_vol,
        "annualized_vol": daily_vol * sqrt(252) if daily_vol is not None else None,
        "annualized_sharpe_zero_rf": fmean(returns) / daily_vol * sqrt(252) if daily_vol else None,
    }


def _matched_spy(result: BaselineResult, closes: Mapping[date, float] | None) -> dict:
    """One buy at the arm's first filled buy close, with no missing-price fills."""
    days = tuple(result.nav)
    entry = next((t.date for t in result.trades if t.side == "buy" and t.qty > 0), None)
    initial = result.initial_capital
    receipt = {
        "entry_date": entry.isoformat() if entry else None,
        "initial_capital": initial,
        "fee_bps": result.fee_bps,
        "slippage_bps": result.slippage_bps,
        "final_nav": None,
        "total_return": None,
        "observed_risk": None,
    }
    if entry is None:
        return {**receipt, "status": "unavailable", "reason": "arm_has_no_filled_buy"}
    if closes is None:
        return {**receipt, "status": "unavailable", "reason": "unavailable_aligned_spy_closes"}

    def close(day):
        price = closes.get(day)
        return price if price is not None and isfinite(price) and price > 0 else None

    unusable = [day for day in days if day >= entry and close(day) is None]
    entry_close, end_close = close(entry), close(days[-1])
    receipt.update({
        "entry_close": entry_close,
        "end_close": end_close,
        "unusable_close_sessions_since_entry": len(unusable),
        "first_unusable_close_date": unusable[0].isoformat() if unusable else None,
        "last_unusable_close_date": unusable[-1].isoformat() if unusable else None,
    })
    if entry_close is None:
        return {**receipt, "status": "unavailable", "reason": "missing_or_invalid_spy_entry_close"}

    fee, slip = result.fee_bps / 10000, result.slippage_bps / 10000
    buy_rate = fee + slip + fee * slip
    shares = floor(initial / (entry_close * (1 + buy_rate)))
    if not shares:
        return {**receipt, "status": "unavailable", "reason": "no_affordable_whole_spy_share"}
    notional = shares * entry_close
    cost = notional * buy_rate
    cash = max(0.0, initial - notional - cost)
    final = cash + shares * end_close if end_close is not None else None
    receipt.update({
        "shares": shares,
        "total_cost": cost,
        "ending_cash": cash,
        "final_nav": final,
        "total_return": final / initial - 1 if final is not None else None,
    })
    if unusable:
        return {**receipt, "status": "incomplete_price_path", "reason": "missing_or_invalid_spy_close"}

    nav = [initial if day < entry else cash + shares * closes[day] for day in days]
    return {**receipt, "status": "observed", "observed_risk": _observed_nav_risk(initial, nav)}


def _stale_exposure(result: BaselineResult, days, tickers, closes) -> dict:
    """Size the marks at risk without filling a quote, restating NAV or inventing a haircut."""
    last = {}
    counts = {}
    peak = ending = 0.0
    peak_date = None
    terminal = {}
    for day, row in zip(days, closes, strict=True):
        if day not in result.nav:
            continue
        carried = {}
        for symbol, value in zip(tickers, row, strict=True):
            if not isnan(value):
                last[symbol] = (day, float(value))
            elif symbol in result.holdings[day]:
                # Held shares can only enter via a priced fill inside the block.
                last_day, price = last[symbol]
                carried[symbol] = {"last_session": last_day.isoformat(),
                                   "carried_value": result.holdings[day][symbol] * price}
                counts[symbol] = counts.get(symbol, 0) + 1
        terminal = carried
        ending = sum(item["carried_value"] for item in carried.values())
        weight = ending / result.nav[day] if result.nav[day] > 0 else 0.0
        if weight > peak:
            peak, peak_date = weight, day.isoformat()
    return {"peak_fraction_of_nav": peak, "peak_date": peak_date,
            "end_carried_value": ending, "end_marks": terminal,
            "stale_sessions_by_ticker": dict(sorted(counts.items()))}


def run_historical_diagnostic(panel_path: str | Path | None = None) -> dict:
    """Load the local v3 bundle and replay the frozen historical block only.

    The existing cached loader has no path argument. An explicit local path
    temporarily overrides its price-path constant and bypasses its cache;
    neither the constant nor the cache is changed after this call. Missing
    PIT membership/required fields are reported, never fabricated. Baseline
    risk describes the replay's recorded NAV, including explicitly stale marks;
    the SPY comparator requires observed closes and never fills gaps.
    """
    from unittest.mock import patch

    from alpha_agent.core.exceptions import DataIntegrityError
    from alpha_agent.data import membership
    from alpha_agent.factor_engine import factor_backtest

    base = {
        "label": "historical_diagnostic_not_forward_evidence",
        "protocol_version": PROTOCOL.version,
        "protocol_fingerprint": PROTOCOL.fingerprint,
        "start": PROTOCOL.historical_test.start.isoformat(),
        "end": PROTOCOL.historical_test.end.isoformat(),
        "price_basis": "adjusted_research_units",
        "entry": "first_in_window_month_end_d1_close",
        "buy_shortfall_priority": "reduce_ticker_ascending",
        "risk_basis": {
            "drawdown_origin": "initial_pre_cost_capital",
            "returns": "simple_close_to_close_net_nav_including_cash_wait",
            "volatility": "sample_standard_deviation",
            "annualization_sessions": 252,
            "sharpe_risk_free_rate": 0.0,
            "stale_marks": "baseline_metrics_describe_last_mark_carry_not_fresh_price_risk",
        },
        "matched_spy_basis": "cash_until_arm_first_filled_buy_then_whole_share_buy_and_hold_no_liquidation",
    }
    path = Path(panel_path) if panel_path is not None else factor_backtest.PARQUET_V3_PATH
    if not path.is_file():
        return {**base, "status": "unavailable", "reason": f"price bundle missing: {path}"}
    # Do not silently select v2/v1, or reuse a panel cached under another path.
    try:
        with patch.object(factor_backtest, "PARQUET_PATH", path):
            panel = factor_backtest._load_panel.__wrapped__()
    except (DataIntegrityError, ValueError) as exc:
        return {**base, "status": "unavailable", "reason": "local price panel rejected",
                "detail": str(exc)[:200]}
    missing = [field for field in ("dates", "tickers", "close", "is_member")
               if getattr(panel, field, None) is None]
    if missing:
        return {**base, "status": "unavailable", "missing_fields": missing}
    days = tuple(date.fromisoformat(str(day)[:10]) for day in panel.dates)
    import exchange_calendars as xcals

    window = PROTOCOL.historical_test
    calendar = xcals.get_calendar("XNYS", start=window.start.isoformat(), end=window.end.isoformat())
    expected = tuple(session.date() for session in calendar.sessions_in_range(window.start, window.end))
    actual = tuple(day for day in days if window.start <= day <= window.end)
    calendar_complete = bool(expected) and actual == expected
    observed_dates = set(actual)
    absent = [day for day in expected if day not in observed_dates]
    calendar_receipt = {
        "status": "complete" if calendar_complete else "incomplete",
        "expected_sessions": len(expected),
        "observed_sessions": len(actual),
        "missing_sessions": len(absent),
        "first_missing_session": absent[0].isoformat() if absent else None,
        "last_missing_session": absent[-1].isoformat() if absent else None,
        "first_expected_session_observed": bool(expected) and expected[0] in observed_dates,
        "last_expected_session_observed": bool(expected) and expected[-1] in observed_dates,
    }
    if not calendar_complete:
        return {**base, "status": "unavailable", "calendar": calendar_receipt,
                "reason": "incomplete historical session calendar"}
    # The existing loader keeps SPY outside the stock universe but its named
    # benchmark is the sorted, unfilled parquet close on exactly panel.dates.
    spy = (getattr(panel, "benchmark_alts", None) or {}).get("SPY")
    spy_closes = (dict(zip(days, spy, strict=True))
                  if spy is not None and len(spy) == len(days) else None)
    summaries = {}
    for arm in ARMS:
        result = replay_baseline(arm, days, panel.tickers, panel.close, panel.is_member, window=window)
        final = result.nav[actual[-1]]
        total_return = final / result.initial_capital - 1
        stale = [day for day, count in result.stale_counts.items() if count]
        unfilled = sum(t.reason == "missing_price" for t in result.trades)
        if stale:
            evidence = "stale_held_marks"
        elif unfilled:
            evidence = "missing_execution_prices"
        else:
            evidence = "no_stale_held_marks_or_missing_execution_prices"
        matched_spy = _matched_spy(result, spy_closes)
        comparison = None
        if not stale and not unfilled and matched_spy["status"] == "observed":
            spy_return = matched_spy["total_return"]
            comparison = {
                "return_difference": total_return - spy_return,
                "relative_wealth_return": final / matched_spy["final_nav"] - 1,
            }
        summaries[arm] = {
            "initial_capital": result.initial_capital,
            "final_nav": final,
            "total_return": total_return,
            "total_cost": result.total_costs,
            "rebalance_count": len(result.rebalances),
            "observed_risk": _observed_nav_risk(result.initial_capital, tuple(result.nav.values())),
            "price_evidence_status": evidence,
            "stale_stock_days": sum(result.stale_counts.values()),
            "stale_days": len(stale),
            "stale_exposure": _stale_exposure(result, days, panel.tickers, panel.close),
            "first_stale_date": stale[0].isoformat() if stale else None,
            "last_stale_date": stale[-1].isoformat() if stale else None,
            "max_stale_names": max(result.stale_counts.values()),
            "ending_stale_names": result.stale_counts[actual[-1]],
            "missing_price_cells": sum(result.missing_counts.values()),
            "opening_missing_price_cells": result.missing_counts[actual[0]],
            "ending_missing_price_cells": result.missing_counts[actual[-1]],
            "missing_price_unfilled_orders": unfilled,
            "gross_turnover_sum": sum(result.turnover.values()),
            "ending_cash": result.cash[actual[-1]],
            "ending_positions": len(result.holdings[actual[-1]]),
            "matched_spy": matched_spy,
            "matched_spy_comparison": comparison,
        }
    return {
        **base, "status": "replayed", "calendar": calendar_receipt, "sessions": len(actual),
        "warmup_sessions": sum(day < window.start for day in days),
        "price_sha256": sha256(path.read_bytes()).hexdigest(),
        "membership_sha256": sha256(membership._DEFAULT_CSV.read_bytes()).hexdigest(),
        "membership_note": "Uses loader is_member as supplied; loader does not apply membership_updates.json.",
        "arms": summaries,
    }


if __name__ == "__main__":
    import argparse
    import json

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("panel_path", nargs="?", type=Path)
    print(json.dumps(run_historical_diagnostic(parser.parse_args().panel_path), indent=2))
