"""Match a frozen cash plan with later price labels and attributable decisions."""
from __future__ import annotations

from collections import defaultdict
from dataclasses import asdict
from datetime import date, datetime
from statistics import fmean
from typing import Literal

from pydantic import BaseModel

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import xnys_close
from alpha_agent.paper.bot_edge import _usable_return
from alpha_agent.paper.bot_shadow import _checked_fill
from alpha_agent.paper.shadow_allocation import FIRST_SESSION, HORIZONS, VERSION, Plan, Ticket
from alpha_agent.paper.turnover_attribution import _instant, _receipted_closes


class SeatResult(BaseModel):
    status: Literal['scored', 'pending', 'no_price', 'incompatible', 'cancelled']
    net_pct: float | None = None
    pnl_usd: float | None = None
    costs_usd: float | None = None
    drawdown_pct: float | None = None
    turnover_pct: float | None = None


class SeatTicket(BaseModel):
    ticker: str
    reference: float
    shares: int
    rank: int | None
    samples: int | None
    lower_bps: float | None
    results: dict[str, SeatResult]


class ExpiryCheck(BaseModel):
    ticker: str
    inherited: bool
    rule: Literal['exit', 'renew', 'defer']
    resolution: Literal['no_support', 'no_update', 'model_exit', 'unconfirmed', 'renewed', 'deferred',
                        'unfilled', 'awaiting_close']
    # Real sale proceeds less the original shares marked to each later close.
    exit_vs_keep_usd: dict[str, float | None]


class SeatObservation(BaseModel):
    day: date
    trigger: Literal['open_after', 'close_before']
    model: str | None
    prompt: str | None
    config_version: int
    forward: bool
    available_usd: float | None
    budget_usd: float | None
    free_slots: int | None
    empty: bool
    candidates: int
    status: Literal['missing_input', 'outside_session', 'open_orders', 'full', 'missing_mark',
                    'no_budget', 'no_research', 'no_candidate', 'ready']
    first: str | None
    supported: str | None
    spy_source: Literal['unavailable', 'frozen', 'reconstructed']
    decision: Literal['opened', 'cash', 'hold', 'unchanged', 'sell_only', 'other', 'failed',
                      'incomplete', 'insufficient', 'unfilled', 'outside_menu', 'unavailable',
                      'running', 'awaiting_close']
    chosen: str | None
    tickets: list[SeatTicket]
    due: dict[str, date]
    expiries: list[ExpiryCheck]


class SeatMetric(BaseModel):
    arm: Literal['cash', 'first', 'spy', 'supported', 'empty_only', 'timing', 'model']
    n: int
    net_pct: float | None
    vs_first_pp: float | None
    worst_drawdown_pct: float | None
    mean_turnover_pct: float | None
    mean_cost_usd: float | None


class SeatComparison(BaseModel):
    opportunities: int
    pending: int
    cancelled: int
    cash_n: int
    paired_n: int
    disjoint_cash_n: int
    disjoint_paired_n: int
    disagreements: int
    better: int
    worse: int
    cash: list[SeatMetric]
    paired: list[SeatMetric]


class SeatGroup(BaseModel):
    # Indices into observations in the same response, newest first.
    indices: list[int]
    horizons: dict[str, SeatComparison]


class SeatStudy(BaseModel):
    version: str = VERSION
    first_forward_session: date = FIRST_SESSION
    start: date
    through: date
    last_close: date
    observations: list[SeatObservation]
    groups: list[SeatGroup]


def _score(ticket: Ticket, plan: Plan, window, marks, panels, latest) -> SeatResult:
    """One isolated investment, including uninvested budget on both sides."""
    if window[0] > latest:
        return SeatResult(status='pending')
    if ticket.rank is None:  # SPY reference: receipted raw closes of this account.
        path = [(marks.get(day) or {}).get('spy') for day in window]
    else:
        series = panels.get(ticket.ticker, {})
        path = [series[day][0] if day in series else None for day in window]
    if not path[0]:
        return SeatResult(status='no_price')
    # The opening constraint is known at the entry close. It does not depend on
    # whether a subsequent price arrives or how the security performs.
    n = ticket.shares
    entry = n * path[0]
    paid = entry * plan.debit
    if paid > plan.budget or entry < plan.minimum:
        return SeatResult(status='cancelled')
    if window[-1] > latest:
        return SeatResult(status='pending')
    if not all(path):
        return SeatResult(status='no_price')
    if ticket.rank is not None and (not valid_research_symbol(ticket.ticker, window[-1])
                                    or _usable_return(series, window) is None):
        return SeatResult(status='incompatible')
    end = n * path[-1]
    exit_cash = end * plan.credit
    pnl = exit_cash - paid
    # Include the initial cash, each invested close, then the net liquidation.
    peak, drawdown = plan.budget, 0.0
    for mark in [*(n * price for price in path), exit_cash]:
        value = plan.budget - paid + mark
        peak = max(value, peak)
        drawdown = min(drawdown, value / peak - 1)
    return SeatResult(status='scored', net_pct=100 * pnl / plan.budget, pnl_usd=pnl,
                      costs_usd=(paid - entry) + (end - exit_cash), drawdown_pct=100 * drawdown,
                      turnover_pct=100 * (entry + end) / plan.budget)


def verified_fills(run, orders, now):
    """Only attribute the exact confirmed order in this run, not its proposed weight."""
    day = run['day']
    close = xnys_close(day)
    frozen = _instant(run.get('frozen_at'))
    confirmed = {}
    for order in orders:
        if (order['status'] != 'filled' or order['fill_date'] != day or not frozen
                or not order.get('accepted_at') or order['accepted_at'] < frozen):
            continue
        fact = _checked_fill(order, {day: close}, now)
        if fact and fact[2] <= close:
            confirmed[order['action_id']] = (order, fact[0])
    return confirmed


def _decision(run, plan, orders, fills, now):
    status = run['status']
    if status == 'failed':
        return 'failed', None
    close = xnys_close(run['day'])
    if status in ('queued', 'running') and now < close:
        return 'running', None
    finished = _instant(run.get('finished_at'))
    frozen = _instant(run.get('frozen_at'))
    if (not finished or not frozen or not run.get('matched') or not run.get('valid_context')
            or not run['created_at'] <= frozen <= finished < close or finished > now
            or status not in ('completed', 'no_trade', 'partial')):
        return 'unavailable', None
    if orders and now < close and all(o['status'] in ('filled', 'pending') for o in orders):
        return 'awaiting_close', None
    if (status == 'partial' or len(orders) != len(fills)
            or any(s in ('rejected', 'deferred') for s in run['outcomes'])):
        return 'unfilled', None
    if run['decision'] == 'no_trade' and status == 'no_trade' and not orders and not run['targets']:
        if run['reason'] == 'evidence_insufficient':
            return 'insufficient', None
        if (run['positions'] is None or set(plan.held) != set(run['reviews']) or
                any(h.get('status') != 'reviewed_hold' for h in run['reviews'].values())):
            return 'incomplete', None
        return {'keep_cash': 'cash', 'keep_positions': 'hold',
                'strategy_no_op': 'unchanged'}.get(run['reason'], 'unavailable'), None
    if run['decision'] != 'rebalance' or status != 'completed':
        return 'unavailable', None
    tickers = {str(i['instrument_id']): i['ticker'] for i in run['instruments']}
    for a in run['targets']:
        ticker = tickers.get(a.get('instrument'))
        if not ticker:
            return 'unavailable', None
        if ticker in plan.held or not a.get('weight'):
            continue
        if a['id'] not in fills:
            return 'unfilled', None
        order, _ = fills[a['id']]
        if order['side'] != 'buy' or order['ticker'] != ticker:
            return 'unfilled', None
        # The first *requested* new name, not whichever happened to outperform.
        selected = next((x for x in plan.candidates if x.ticker == ticker), None)
        return ('opened', selected) if selected else ('outside_menu', None)
    if fills and all(o['side'] == 'sell' for o, _ in fills.values()):
        return 'sell_only', None
    return 'other', None


def _expiry_checks(run, plan, fills, due, marks, latest, now):
    """Mechanical renewal test, not a claim that news actually supports a thesis."""
    for ticker, review in run['reviews'].items():
        if review['cycle'] not in ('review_due', 'deferred'):
            continue
        valid = (review['cycle'] == 'review_due' and review['complete'] and review['quotes']
                 and review['positive'] is not None and review['new'] is not None)
        rule = ('defer' if not valid else 'renew' if review['positive'] and review['new'] else 'exit')
        copied, start = run.get('copied_at'), review.get('start')
        inherited = bool(copied and start and start <= str(copied))
        values = {h: None for h in due}
        outcome = 'deferred'
        if review['resolution'] == 'renewed' and review['choice'] == 'renew' and run['matched']:
            outcome = 'renewed'
        elif review['resolution'] == 'exit_proposed':
            outcome = 'awaiting_close' if now < xnys_close(run['day']) else 'unfilled'
            fact = fills.get(review.get('exit_id'))
            if (fact and fact[0]['ticker'] == ticker and fact[0]['side'] == 'sell'
                    and fact[0]['qty'] == plan.held.get(ticker)):
                order, proceeds = fact
                if review['why'] == 'no_positive_support' and valid and not review['positive']:
                    outcome = 'no_support'
                elif review['why'] == 'no_new_evidence' and valid and not review['new']:
                    outcome = 'no_update'
                elif (rule == 'renew' and review['why'] == 'model_exit' and review['choice'] == 'exit'
                      and run['matched'] and run['status'] == 'completed'):
                    outcome = 'model_exit'
                else:
                    outcome = 'unconfirmed'
                for horizon, end in due.items():
                    if end <= latest and valid_research_symbol(ticker, end):
                        raw = _receipted_closes(marks, [order], xnys_close(end), now).get(ticker)
                        if raw:
                            values[horizon] = proceeds - order['qty'] * raw['price']
        yield ExpiryCheck(ticker=ticker, inherited=inherited, rule=rule, resolution=outcome,
                          exit_vs_keep_usd=values)


def observe(run: dict, plan: Plan, orders: list, days: list[date], marks: dict,
            panels: dict, latest: date, now: datetime) -> SeatObservation:
    start = days.index(run['day'])
    due = {str(h): days[start+h] for h in HORIZONS}
    fills = verified_fills(run, orders, now)
    decision, chosen = _decision(run, plan, orders, fills, now)
    tickets = []
    for ticket in dict.fromkeys([plan.first, plan.supported, plan.spy, chosen]):
        if ticket is None:
            continue
        results = {str(h): _score(ticket, plan, days[start:start+h+1], marks, panels, latest)
                   for h in HORIZONS}
        tickets.append(SeatTicket(**asdict(ticket), results=results))
    return SeatObservation(
        day=run['day'], trigger=run['trigger'], model=run['model'], prompt=run['prompt'],
        config_version=run['config_version'], forward=run['day'] >= FIRST_SESSION,
        available_usd=plan.available, budget_usd=plan.budget if plan.budget > 0 else None,
        free_slots=plan.free_slots, empty=run['positions'] == [], candidates=len(plan.candidates),
        status=plan.status, first=plan.first.ticker if plan.first else None,
        supported=plan.supported.ticker if plan.supported else None, spy_source=plan.spy_source,
        decision=decision, chosen=chosen.ticker if chosen else None, tickets=tickets, due=due,
        expiries=list(_expiry_checks(run, plan, fills, due, marks, latest, now)),
    )


_CASH = SeatResult(status='scored', net_pct=0, pnl_usd=0, costs_usd=0, drawdown_pct=0, turnover_pct=0)


def _metrics(rows, arms):
    for arm in arms:
        results = [r[arm] for r in rows if r[arm] is not None]
        # Never change denominators silently. Incomplete side arms show only coverage.
        full = bool(results) and len(results) == len(rows)
        yield SeatMetric(
            arm=arm, n=len(results),
            net_pct=fmean(v.net_pct for v in results) if full else None,
            vs_first_pp=fmean(r[arm].net_pct - r['first'].net_pct for r in rows) if full else None,
            worst_drawdown_pct=min(v.drawdown_pct for v in results) if full else None,
            mean_turnover_pct=fmean(v.turnover_pct for v in results) if full else None,
            mean_cost_usd=fmean(v.costs_usd for v in results) if full else None,
        )


def _compare(rows, horizon):
    cash, paired, differences = [], [], []
    opportunities = sorted((o for o in rows if o.first), key=lambda o: o.day)
    pending = cancelled = disjoint_cash = disjoint_paired = 0
    next_free = None
    for o in opportunities:
        # Preselect dates before looking at the model, fills or return labels.
        disjoint = next_free is None or o.day >= next_free
        if disjoint:
            next_free = o.due[horizon]
        tickets = {t.ticker: t.results[horizon] for t in o.tickets}
        first = tickets[o.first]
        if first.status != 'scored':
            pending += first.status == 'pending'
            cancelled += first.status == 'cancelled'
            continue
        disjoint_cash += disjoint
        points = {ticker: t for ticker, t in tickets.items() if t.status == 'scored'}
        arms = {'cash': _CASH, 'first': first, 'spy': points.get('SPY'),
                'empty_only': first if o.empty else _CASH,
                'supported': points.get(o.supported) if o.supported else _CASH}
        cash.append(arms)
        if not o.model or not o.prompt:
            continue
        if o.decision == 'opened' and o.chosen in points:
            chosen = points[o.chosen]
        elif o.decision in ('cash', 'hold', 'unchanged'):
            chosen = _CASH
        else:
            continue
        # This reuses recorded timing. No independent yes/no prompt ever ran.
        paired.append({**arms, 'timing': first if o.chosen else _CASH, 'model': chosen})
        disjoint_paired += disjoint
        if o.chosen != o.first:
            differences.append(chosen.net_pct - first.net_pct)
    controls = ['cash', 'first', 'spy', 'empty_only', 'supported']
    return SeatComparison(
        opportunities=len(opportunities), pending=pending, cancelled=cancelled,
        disjoint_cash_n=disjoint_cash, disjoint_paired_n=disjoint_paired,
        cash_n=len(cash), paired_n=len(paired), disagreements=len(differences),
        better=sum(x > 0 for x in differences), worse=sum(x < 0 for x in differences),
        cash=list(_metrics(cash, controls)), paired=list(_metrics(paired, [*controls, 'timing', 'model'])),
    )


def compare_groups(observations):
    # No pooling across prompt/config versions, intraday slots or the protocol boundary.
    indices = defaultdict(list)
    for i, o in enumerate(observations):
        indices[o.model, o.prompt, o.config_version, o.trigger, o.forward].append(i)
    for ids in indices.values():
        rows = [observations[i] for i in ids]
        yield SeatGroup(indices=ids, horizons={str(h): _compare(rows, str(h)) for h in HORIZONS})
