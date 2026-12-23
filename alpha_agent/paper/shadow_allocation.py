"""One incremental seat, fixed from the recorded packet before reading outcomes.

This is a research rule. No broker, worker, portfolio mutation or provider.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, timedelta
from math import floor, isfinite

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import latest_completed_xnys_session, xnys_close
from alpha_agent.paper.bot_edge import MIN_ESTIMATE_N
from alpha_agent.paper.market_clock import market_session
from alpha_agent.paper.turnover_attribution import _instant, _nonnegative, _num

VERSION = 'shadow_seat_v1'
FIRST_SESSION = date(2026, 12, 23)
HORIZONS = (1, 3, 5)


@dataclass(frozen=True)
class Ticket:
    ticker: str
    reference: float
    shares: int
    rank: int | None = None
    samples: int | None = None
    lower_bps: float | None = None


@dataclass
class Plan:
    status: str = 'missing_input'
    available: float | None = None
    free_slots: int | None = None
    held: dict[str, int] = field(default_factory=dict)
    budget: float = 0
    minimum: float = 0
    debit: float = 1
    credit: float = 1
    candidates: list[Ticket] = field(default_factory=list)
    spy: Ticket | None = None
    spy_source: str = 'unavailable'

    @property
    def first(self) -> Ticket | None:
        return self.candidates[0] if self.candidates else None

    @property
    def supported(self) -> Ticket | None:
        # A conservative shadow challenger, never a new restriction on live buys.
        return next((p for p in self.candidates if p.lower_bps is not None and p.lower_bps > 0), None)

    def size(self, price: float) -> int:
        # Equal all-in budget across names. Reserve the same 1% on every leg.
        n = floor(self.budget / (1.01 * self.debit * price))
        return n if n * price >= self.minimum else 0


def _reference(run, previous, plan, stamp):
    if 'SPY' in plan.held:
        return
    anchor = run.get('anchor')
    prior = latest_completed_xnys_session(stamp)
    if anchor:
        seen = _instant(anchor.get('seen'))
        price = _num(anchor.get('spy'), positive=True)
        # The first day of a rolling window can still prove its own prior
        # close from the packet. Do not fetch an extra day of owner history.
        if (not seen or not run['created_at'] <= seen < _instant(run['market']['close_at'])
                or anchor.get('day') != str(prior) or _instant(anchor.get('bt')) != xnys_close(prior)
                or (previous and (previous['d'] != prior or previous.get('spy') != price))):
            return
        source = 'frozen'
    elif previous and previous['d'] == prior and run['day'] < FIRST_SESSION and _instant(previous['vt']) <= stamp:
        price = previous.get('spy')
        source = 'reconstructed'
    else:
        return
    if price and (qty := plan.size(price)):
        plan.spy = Ticket('SPY', price, qty)
        plan.spy_source = source


def _fresh(quote, opening, stamp):
    if not isinstance(quote, dict):
        return None
    at = _instant(quote.get('as_of'))
    if (quote.get('quality') == 'fresh' and quote.get('price_basis') == 'raw_unadjusted'
            and quote.get('source') and at and opening < at <= stamp and stamp - at <= timedelta(minutes=5)):
        return _num(quote.get('price'), positive=True)
    return None


def _choices(run, plan, prices):
    instruments = {i['ticker']: i for i in run['instruments']}
    alternatives = run['alternatives']
    if run['tactical'] and not isinstance(alternatives, list):
        return
    seen = set()
    for row in sorted(run['recommendations'], key=lambda r: (r.get('rank') or 10**9, r['ticker'])):
        ticker, rank = row['ticker'], row.get('rank')
        inst = instruments.get(ticker, {})
        price = prices.get(ticker)
        if (not price or ticker in seen or ticker in plan.held or not valid_research_symbol(ticker, run['day'])
                or type(rank) is not int or rank <= 0 or row.get('tier') not in ('BUY', 'OW')
                or row.get('verified') is not True or inst.get('identity_status') != 'supported_universe'
                or not str(inst.get('instrument_id')).isdecimal() or int(inst['instrument_id']) <= 0
                or (run['tactical'] and (ticker not in alternatives or rank > 50))):
            continue
        seen.add(ticker)
        shares = plan.size(price)
        if not shares:
            continue
        edge = run['edges'].get(ticker) or {}
        n = edge.get('n')
        n = n if type(n) is int and n >= 0 else None
        lower = (_num(edge.get('low_bps')) if n and n >= MIN_ESTIMATE_N
                 and edge.get('status') == 'estimated' else None)
        plan.candidates.append(Ticket(ticker, price, shares, rank, n, lower))


def allocate(run: dict, previous: dict | None) -> Plan:
    """Freeze feasible whole-share alternatives using *only* pre-close evidence."""
    plan = Plan()
    stamp = _instant(run.get('frozen_at'))
    if not stamp or stamp < run['created_at'] or not run.get('valid_context'):
        return plan
    session = market_session(stamp)
    market = run.get('market') or {}
    if (not session['is_open'] or market.get('is_open') is not True
            or session['session_date'] != str(run['day']) or market.get('session_date') != str(run['day'])
            or _instant(market.get('close_at')) != _instant(session['close_at'])
            or _instant(market.get('open_at')) != _instant(session['open_at'])):
        plan.status = 'outside_session'
        return plan
    values = [_nonnegative(run.get(k)) for k in (
        'cash', 'available', 'slots', 'weight', 'turnover', 'band', 'fee', 'slip')]
    if None in values or not isinstance(run.get('positions'), list) or run.get('pending') is None:
        return plan
    cash, available, slots, weight, turnover, band, fee, slip = values
    if (available > cash or not slots.is_integer() or not 1 <= slots <= 20
            or not 0 < weight <= 1 or turnover > 2 or band > .25 or max(fee, slip) > 100):
        return plan
    for p in run['positions']:
        t, qty = p.get('ticker'), p.get('qty')
        if not t or t in plan.held or type(qty) is not int or qty <= 0:
            return plan
        plan.held[t] = qty
    plan.available = available
    if run['pending'] != 0:
        plan.status = 'open_orders'
        return plan
    plan.free_slots = max(0, int(slots) - len(plan.held))
    if not plan.free_slots:
        plan.status = 'full'
        return plan
    opening = _instant(session['open_at'])
    prices = {t: _fresh(q, opening, stamp) for t, q in run['quotes'].items()}
    if any(not prices.get(t) or not valid_research_symbol(t, run['day']) for t in plan.held):
        plan.status = 'missing_mark'
        return plan
    nav = cash + sum(q * prices[t] for t, q in plan.held.items())
    plan.minimum = nav * band
    f, s = fee / 10000, slip / 10000
    plan.debit, plan.credit = (1 + f) * (1 + s), (1 - f) * (1 - s)
    plan.budget = min(nav / slots, nav * weight, nav * turnover, available)
    if not isfinite(nav) or plan.budget <= 0 or plan.budget < plan.minimum:
        plan.status = 'no_budget'
        return plan
    _reference(run, previous, plan, stamp)
    research_at = _instant(run.get('research_at'))
    if run.get('usable') is not True or not research_at or research_at > stamp:
        plan.status = 'no_research'
        return plan
    _choices(run, plan, prices)
    plan.status = 'ready' if plan.candidates else 'no_candidate'
    return plan
