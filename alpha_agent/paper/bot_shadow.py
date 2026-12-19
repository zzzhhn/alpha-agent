"""Frozen paper-account controls. No price downloads, writes or trading dependencies."""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime
from math import floor, fsum, isclose

from alpha_agent.market_session import _xnys_calendar, xnys_close
from alpha_agent.paper.bot_outcomes import run_outcome
from alpha_agent.paper.turnover_attribution import (
    _direction, _evidence, _instant, _nonnegative, _num, _receipted_closes, _slippage,
)

RULE_VERSION = 'cash_spy_slot_v1'
FORWARD_ANCHOR = date(2026, 12, 18)


def _same(a, b):
    return a is not None and b is not None and isclose(a, b, rel_tol=1e-10, abs_tol=.01)


def _anchor_ok(start, run, first_close):
    if not start or not run or not (snapshot := run.get('anchor')):
        return False
    seen = _instant(snapshot.get('seen'))
    return bool(seen and run['created_at'] <= seen < first_close
                and snapshot.get('day') == str(start['d']) and _instant(snapshot.get('bt')) == start['bt']
                and _num(snapshot.get('spy')) == start['spy'] and _same(_num(snapshot.get('nav')), start['nav'])
                and _same(_num(snapshot.get('cash')), start['cash']))


def _opening_lots(run, start, earliest):
    if not run or not start or run.get('lots') is None or run.get('pending') != 0:
        return None
    if (earliest and earliest <= _instant(run['frozen_at'])) or not _same(_nonnegative(run.get('cash')), start['cash']):
        return None
    lots = run['lots']
    if len(lots) != run['occupied'] or any(type(q) is not int or q <= 0 for q in lots.values()):
        return None
    return Counter(lots)


def _sleeve(start, first, run, first_close, earliest_fill):
    """Size before seeing the execution price. A gap can cancel but not resize."""
    unknown = {'status': 'missing_input', 'shares': None, 'cost_usd': None}
    if not start or not first or not run:
        return unknown
    stamp = _instant(run.get('frozen_at'))
    if (not stamp or not run['created_at'] <= stamp < first_close or _instant(start['vt']) > stamp or
            (earliest_fill and earliest_fill <= stamp) or run.get('pending') != 0 or
            not _same(_nonnegative(run.get('cash')), start['cash'])):
        return unknown
    values = [_nonnegative(run.get(k)) for k in
              ('available', 'slots', 'occupied', 'weight', 'turnover', 'min_weight', 'fee', 'slip')]
    if None in values:
        return unknown
    available, slots, occupied, weight, turnover, minimum, fee, slip = values
    if not 1 <= slots <= 20 or available > start['cash'] or not 0 < weight <= 1 or max(slip, fee) > 100:
        return unknown
    def unchanged(reason):
        return {'status': reason, 'shares': 0, 'cost_usd': 0.0}
    if occupied >= slots or run.get('has_spy'):
        return unchanged('no_slot')
    fee, slip = fee / 10000, slip / 10000
    cap = min(weight, turnover) * start['nav']
    unit = start['spy'] * (1 + slip) * (1 + fee)
    shares = floor(min(available, cap, start['nav'] / slots) / unit)
    if shares < 1 or shares * start['spy'] < minimum * start['nav']:
        return unchanged('below_minimum')
    gross = shares * first['spy']
    debit = gross * (1 + slip) * (1 + fee)
    if debit > available or gross > cap or gross < minimum * start['nav']:
        return unchanged('gap_cancelled')
    return {'status': 'allocated', 'shares': shares, 'cost_usd': debit - gross}


def _sample(row, close, now):
    valued = _instant(row.get('vt'))
    nav, spy, cash = _num(row.get('nav'), positive=True), _num(row.get('spy'), positive=True), _nonnegative(row.get('cash'))
    if _instant(row.get('bt')) != close:
        spy = None
    if (row.get('q') in ('cash_only', 'session_close') and valued and close <= valued <= now
            and nav and cash is not None and cash <= nav + .01):
        return {**row, 'nav': nav, 'spy': spy, 'cash': cash}
    return None


def _checked_fill(order, closes, now):
    """Return cash movement and embedded slippage only for reconciled fills."""
    at, accepted = _instant(order.get('filled_at')), _instant(order.get('accepted_at'))
    close = closes.get(order['fill_date'])
    price, qty = _num(order.get('fill_price'), positive=True), order.get('qty')
    slip, reference, _ = _slippage(order)
    fee, rate = _nonnegative(order.get('transaction_cost')), _nonnegative(order.get('fee_bps'))
    confirmed = _instant(_evidence(order.get('execution_evidence')).get('confirmed_at'))
    if (not at or not accepted or not close or not confirmed or confirmed > now
            or not accepted <= at < close <= now or not price or
            slip is None or not reference or fee is None or rate is None or
            not _same(fee, qty * price * rate / 10_000)):
        return None
    return -_direction(order) * qty * price - fee, slip, confirmed


def _decision_rows(runs, orders, effects, valid):
    by_run = defaultdict(list)
    for order in orders:
        by_run[order.get('bot_run_id')].append(order)
    rows = []
    for run in runs:
        actual = by_run[run['id']]
        counts = Counter(o['status'] for o in actual)
        info = {'total': len(actual), 'filled': counts['filled'], 'pending': counts['pending']}
        outcome = run_outcome({**run, 'order_summary': info})
        # A missing decision is not a zero-return strategy. Include proven fills
        # even if the later valuation stage of the same run failed.
        effect = None
        if valid and info['filled']:
            effect = effects.get(run['id'])
        elif valid and outcome in ('hold', 'cash', 'unchanged'):
            effect = 0.0
        rows.append({'date': run['d'], 'trigger': run['trigger'], 'outcome': outcome,
                     'orders': len(actual), 'fills': info['filled'], 'effect_usd': effect})
    return rows


def compare_shadow(days, samples, orders, runs, now: datetime):
    """Daily paths from one common close. Missing evidence is not a flat return."""
    closes = {day: xnys_close(day) for day in days}
    first, last = days[0], days[-1]
    marks = {r['d']: s for r in samples if r['d'] in closes and
             (s := _sample(r, closes[r['d']], now)) is not None}
    start = marks.get(first)
    fills = [o for o in orders if o['status'] == 'filled']
    opening = _xnys_calendar().session_open(days[1]).to_pydatetime()
    frozen = [(at, r) for r in runs if r['d'] == days[1] and
              (at := _instant(r.get('frozen_at'))) and opening <= at < closes[days[1]]]
    first_run = min(frozen, key=lambda pair: pair[0])[1] if frozen else None
    earliest = min((o['filled_at'] for o in fills if o.get('filled_at')), default=None)
    lots = _opening_lots(first_run, start, earliest)
    locked = _anchor_ok(start, first_run, closes[days[1]])
    retrospective = first < FORWARD_ANCHOR
    rule = _sleeve(start if start and start['spy'] else None,
                   marks.get(days[1]) if marks.get(days[1], {}).get('spy') else None,
                   first_run if (locked or retrospective) and lots is not None else None, closes[days[1]], earliest)
    rule['basis'] = 'verified' if locked else 'retrospective' if retrospective else 'missing'
    cash = start['cash'] if start else 0
    ledger_ok = bool(start) and all(o['fill_date'] in days[1:] for o in fills)
    series, seen = [], []
    latest_confirmation = None
    version_conflict = False
    fees, slippage = 0., 0.
    effects = {}

    def pct(value, base):
        return (value / base - 1) * 100 if value is not None and base else None

    spy_path_ok = True
    for day in days:
        sample = marks.get(day)
        for order in fills:
            if order['fill_date'] != day:
                continue
            fact = _checked_fill(order, closes, now)
            if fact is None:
                ledger_ok = False
                continue
            cash += fact[0]
            slippage += fact[1]
            latest_confirmation = max(latest_confirmation or fact[2], fact[2])
            fees += order['transaction_cost']
            if lots is not None:
                lots[order['ticker']] += _direction(order) * order['qty']
                if lots[order['ticker']] < 0:
                    ledger_ok = False
            seen.append(order)
        if sample and not _same(sample['cash'], cash):
            ledger_ok = False
        actual = sample['nav'] if start and sample else None
        spy_path_ok = spy_path_ok and bool(sample and sample['spy'])
        spy = pct(sample['spy'], start['spy']) if spy_path_ok else None
        hold, fixed, effect = None, None, None
        if sample and ledger_ok:
            prices = _receipted_closes(marks, seen, closes[day], now) if seen else {}
            complete = not seen or (lots is not None and all(t in prices for t in lots))
            if complete and seen and (latest_confirmation > _instant(sample['vt']) or
                    not _same(actual, cash + fsum(q * prices[t]['price'] for t, q in lots.items()))):
                # The NAV may have been refreshed after the immutable review
                # receipt or may not include a fill that was confirmed late.
                version_conflict = True
                complete = False
            if complete:
                contributions = defaultdict(float)
                for o in seen:
                    price = prices[o['ticker']]['price']
                    contributions[o.get('bot_run_id')] += (
                        _direction(o) * o['qty'] * (price - o['fill_price']) - o['transaction_cost'])
                effect = fsum(contributions.values())
                hold = actual - effect
                if day == first or rule['shares'] == 0:
                    fixed = hold
                elif rule['shares'] is not None and spy_path_ok:
                    fixed = hold + rule['shares'] * (sample['spy'] - marks[days[1]]['spy']) - rule['cost_usd']
                if day == last:
                    effects = dict(contributions)
        base = start['nav'] if start else None
        series.append({'date': day, 'actual_pct': pct(actual, base), 'hold_pct': pct(hold, base),
                       'rule_pct': pct(fixed, base), 'spy_pct': spy, 'effect_usd': effect,
                       'cash_pct': sample['cash'] / sample['nav'] * 100 if sample else None})
    valid = series[-1]['effect_usd'] is not None
    decisions = _decision_rows(runs, orders, effects, valid)
    reason = ('missing_close' if not start or last not in marks else 'ledger_mismatch' if not ledger_ok
              else 'valuation_mismatch' if version_conflict else 'missing_marks' if not valid
              else 'missing_benchmark' if not spy_path_ok else 'missing_rule_input' if rule['shares'] is None
              else 'incomplete_path' if any(row['effect_usd'] is None for row in series)
              else None)
    return {'version': RULE_VERSION, 'start': first, 'end': last, 'reason': reason,
            'points': series, 'rule': rule, 'decisions': decisions,
            'counts': dict(Counter(r['outcome'] for r in decisions)),
            'fill_count': len(fills), 'fees_usd': fees if ledger_ok else None,
            'slippage_usd': slippage if ledger_ok else None}
