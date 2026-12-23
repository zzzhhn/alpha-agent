"""Synthetic packets and a disposable database. No production accounts or model calls."""
from datetime import UTC, date, datetime, timedelta
import json
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException

from alpha_agent.market_session import xnys_close, xnys_sessions
from alpha_agent.paper.intraday import SOURCE
from alpha_agent.paper.market_clock import market_session
from alpha_agent.paper.shadow_allocation import allocate
from alpha_agent.paper.shadow_allocation_store import load_allocation, read_allocation
from alpha_agent.paper.shadow_study import compare_groups, observe

DAYS = xnys_sessions(date(2026, 12, 23), date(2027, 1, 8))
STAMP = datetime(2026, 12, 23, 15, 2, tzinfo=UTC)
NOW = datetime(2027, 1, 9, tzinfo=UTC)
PREV = date(2026, 12, 22)
POINT = dict(d=PREV, spy=200, bt=xnys_close(PREV), vt=xnys_close(PREV) + timedelta(hours=1))


def packet(**override):
    quote = dict(quality='fresh', price_basis='raw_unadjusted', price=100,
                 source=SOURCE, as_of=STAMP - timedelta(minutes=1))
    return dict(day=DAYS[0], created_at=STAMP, frozen_at=STAMP, trigger='open_after',
                model='test', config_version=1, prompt='v1', matched=True, valid_context=True,
                market=market_session(STAMP), anchor=dict(day=str(PREV), spy=200, bt=POINT['bt'], seen=STAMP),
                positions=[], pending=0, cash=10000, available=10000, slots=4, weight=.4, turnover=1,
                fee=10, slip=5, band=0, quotes={t: quote.copy() for t in ('A', 'B', 'C')},
                recommendations=[dict(ticker=t, tier='BUY', rank=i, verified=True)
                                 for i, t in ((2, 'B'), (1, 'A'))],
                tactical=True, alternatives=['B', 'A'], usable=True, research_at=POINT['vt'],
                instruments=[dict(ticker=t, instrument_id=str(i), identity_status='supported_universe')
                             for i, t in enumerate(('A', 'B', 'C'), 1)],
                edges={'A': dict(n=9, status='estimated', low_bps=20),
                       'B': dict(n=10, status='estimated', low_bps=1)},
                status='no_trade', decision='no_trade', reason='keep_cash',
                targets=[], outcomes=[], finished_at=STAMP+timedelta(minutes=5), reviews={}) | override


def price_path(ticker='A'):
    return {ticker: {d: (px, 'source', 'adjusted', None) for d, px in zip(DAYS, [100, 103, 90, 105, 105, 110])}}


def fill(ticker='A', side='buy'):
    t = STAMP + timedelta(minutes=2)
    price = 100.05 if side == 'buy' else 99.95
    return dict(action_id='x', status='filled', side=side, ticker=ticker, qty=10, fill_price=price,
                transaction_cost=price / 100, fee_bps=10, reference_price=100, accepted_at=STAMP,
                filled_at=t, fill_date=t.date(), execution_evidence={
                    'confirmed_at': t + timedelta(minutes=2), 'reference_price': 100, 'fill_price': price,
                    'bar': {'source': SOURCE, 'price_basis': 'raw_unadjusted', 'open': 100, 'start': t,
                            'end': t+timedelta(minutes=1), 'fetched_at': t+timedelta(minutes=2),
                            'corporate_actions_known': True}})


def result(run, orders=(), prices=None, latest=DAYS[-1], marks=None):
    return observe(run, allocate(run, POINT), orders, DAYS, marks or {},
                   price_path() if prices is None else prices, latest, NOW)


def test_first_known_evidence_not_future_price_sizes_one_equal_budget():
    plan = allocate(packet(), POINT)
    assert plan.status == 'ready' and plan.first.ticker == 'A' and plan.supported.ticker == 'B'
    assert plan.budget == 2500 and plan.first.shares == 24 and plan.spy.shares == 12
    assert plan.spy_source == 'frozen' and plan.free_slots == 4
    row = result(packet())
    assert row.day == DAYS[0] and row.due['5'] == date(2026, 12, 31) and row.forward
    r = row.tickets[0].results['5']
    assert r.status == 'scored'
    gross = 24 * (110 - 100)
    costs = 24 * (100 * (1.001 * 1.0005 - 1) + 110 * (1 - .999 * .9995))
    assert r.costs_usd == pytest.approx(costs)
    assert r.net_pct == pytest.approx((gross - costs) / 25)
    assert r.turnover_pct == pytest.approx(24 * 210 / 25)
    assert r.drawdown_pct < -12
    assert row.tickets[-1].results['5'].status == 'no_price'


@pytest.mark.parametrize('change,status', [
    ({'cash': 10}, 'missing_input'), ({'available': -1}, 'missing_input'),
    ({'weight': 'nan'}, 'missing_input'), ({'slots': 0}, 'missing_input'),
    ({'pending': 1}, 'open_orders'), ({'usable': False}, 'no_research'),
    ({'turnover': 0}, 'no_budget'), ({'available': 100, 'band': .1}, 'no_budget'),
    ({'market': {}}, 'outside_session'), ({'valid_context': False}, 'missing_input'),
    ({'research_at': STAMP + timedelta(seconds=1)}, 'no_research'),
    ({'slots': 1, 'positions': [{'ticker': 'C', 'qty': 20}]}, 'full'),
    ({'positions': [{'ticker': 'D', 'qty': 20}]}, 'missing_mark'),
    ({'alternatives': []}, 'no_candidate'), ({'quotes': {}}, 'no_candidate'),
])
def test_no_trade_when_frozen_inputs_or_risk_limits_disallow(change, status):
    p = allocate(packet(**change), POINT)
    assert p.status == status and p.first is None
    if status in ('no_research', 'no_candidate'):
        assert p.spy and p.spy.shares > 0


def test_fresh_raw_quotes_only_evidence_filter_and_explicit_anchor():
    r = packet(available=510)
    r['quotes']['A']['as_of'] = STAMP + timedelta(seconds=1)
    assert allocate(r, POINT).first.ticker == 'B'
    r['recommendations'][0]['verified'] = False
    assert not allocate(r, POINT).first
    r = packet(positions=[dict(ticker='A', qty=3)], available=510)
    assert allocate(r, POINT).first.shares == 5
    assert allocate(r, POINT).first.ticker == 'B'
    r['quotes']['A']['price_basis'] = 'adjusted'
    assert allocate(r, POINT).status == 'missing_mark'
    assert allocate(packet(anchor={}), POINT).spy is None
    assert allocate(packet(), POINT | {'spy': 201}).spy is None
    assert allocate(packet(), None).spy.reference == 200
    assert allocate(packet(anchor={'seen': STAMP, 'spy': 200, 'day': str(PREV), 'bt': STAMP}), None).spy is None
    assert not allocate(packet(instruments=[]), POINT).first


def test_pending_gap_missing_points_and_source_discontinuity_do_not_score():
    run = packet()
    assert result(run, latest=DAYS[3]).tickets[0].results['5'].status == 'pending'
    for value, status in [(None, 'no_price'), ((130, 'source', 'adjusted', None), 'cancelled'),
                          ((100, 'other', 'adjusted', None), 'incompatible')]:
        paths = price_path()
        if value:
            paths['A'][DAYS[0]] = value
        else:
            del paths['A'][DAYS[2]]
        t = result(run, prices=paths).tickets[0]
        assert t.shares == 24 and t.results['5'].status == status and t.results['5'].net_pct is None


def test_entry_cancels_immediately_without_seeing_any_future_close():
    opening = {'A': {DAYS[0]: (130, 'source', 'adjusted', None)}}
    row = result(packet(), latest=DAYS[0], prices=opening)
    assert result(packet(), latest=PREV, prices=opening).tickets[0].results['5'].status == 'pending'
    assert all(r.status == 'cancelled' and r.pnl_usd is None for r in row.tickets[0].results.values())
    comparison = next(compare_groups([row])).horizons['5']
    assert comparison.cancelled == 1 and comparison.pending == comparison.cash_n == 0


def test_intraday_receipts_wait_for_close_and_cannot_predate_the_decision_packet():
    r = packet(status='completed', decision='rebalance', targets=[dict(instrument='2', weight=.1, id='x')])
    row = observe(r, allocate(r, POINT), [fill('B')], DAYS, {}, {}, PREV, STAMP + timedelta(minutes=10))
    assert row.decision == 'awaiting_close' and row.chosen is None
    assert result(r | {'finished_at': STAMP - timedelta(seconds=1)}, [fill('B')]).decision == 'unavailable'
    assert result(r, [fill('B')]).decision == 'opened'


def test_model_failure_and_orders_are_not_passive_cash_or_cherry_picked():
    failure = result(packet(status='failed'))
    assert failure.decision == 'failed' and failure.tickets[0].results['5'].status == 'scored'
    assert result(packet(reason='evidence_insufficient')).decision == 'insufficient'
    assert result(packet(matched=False)).decision == 'unavailable'
    assert result(packet(positions=[dict(ticker='C', qty=1)])).decision == 'incomplete'
    assert result(packet()).decision == 'cash'
    r = packet(status='completed', decision='rebalance', targets=[dict(instrument='2', weight=.1, id='x')])
    assert result(r).decision == 'unfilled'
    assert result(r, [fill('A')]).decision == 'unfilled'
    other = result(r, [fill('B')])
    assert other.first == 'A' and other.decision == 'opened' and other.chosen == 'B'
    assert result(r, [fill('B') | {'status': 'pending'}]).decision == 'unfilled'
    assert result(r, [fill('B') | {'transaction_cost': 9}]).decision == 'unfilled'
    assert result(r | {'finished_at': xnys_close(DAYS[0])}, [fill('B')]).decision == 'unavailable'


def test_only_evidenced_discretionary_exits_and_real_mark_paths_count():
    h = dict(cycle='review_due', start=str(PREV), complete=True, quotes=True, positive=True,
             new=True, resolution='exit_proposed', exit_id='x', choice='exit', why='model_exit')
    r = packet(positions=[dict(ticker='C', qty=10)], reviews={'C': h}, status='completed',
               decision='rebalance', copied_at=PREV, targets=[dict(instrument='3', weight=0, id='x')])
    marks = {d: dict(review_closes=dict(source=SOURCE, basis='raw_unadjusted', as_of=xnys_close(d),
                  observed_at=xnys_close(d) + timedelta(minutes=15), prices={'C': 120})) for d in DAYS[:6]}
    orders = [fill('C', 'sell')]
    o = result(r, orders, marks=marks)
    check = o.expiries[0]
    assert o.decision == 'sell_only' and check.rule == 'renew' and check.resolution == 'model_exit'
    assert check.inherited and check.exit_vs_keep_usd['5'] == pytest.approx(999.5 - .9995 - 1200)
    del marks[DAYS[2]]
    assert result(r, orders, marks=marks).expiries[0].exit_vs_keep_usd['5'] is None
    h.update(positive=False, why='no_positive_support')
    assert result(r, orders).expiries[0].resolution == 'no_support'
    assert result(r).expiries[0].resolution == 'unfilled'


def test_model_comparison_is_paired_uses_timing_proxy_and_has_no_inferred_failure_zeros():
    bought = packet(status='completed', decision='rebalance', targets=[dict(instrument='2', weight=.1, id='x')])
    other = price_path('B')
    other['B'][DAYS[5]] = (95, 'source', 'adjusted', None)
    rows = [result(packet()), result(bought, [fill('B')], price_path() | other),
            result(packet(status='failed')), result(packet(reason='evidence_insufficient'))]
    groups = list(compare_groups(rows))
    data = groups[0].horizons['5']
    assert (data.opportunities, data.cash_n, data.paired_n) == (4, 4, 2)
    assert data.disjoint_cash_n == data.disjoint_paired_n == 1
    assert (data.disagreements, data.better, data.worse) == (2, 0, 2)
    methods = {metric.arm: metric for metric in data.paired}
    assert methods['model'].net_pct < 0 and methods['cash'].net_pct == 0
    assert methods['first'].net_pct == methods['empty_only'].net_pct == 2 * methods['timing'].net_pct
    assert methods['supported'].n == 1 and methods['supported'].net_pct is None
    assert methods['spy'].n == 0 and methods['spy'].net_pct is None


def test_no_pooling_or_spurious_performance_for_unmatured_or_unknown_versions():
    row = result(packet())
    changes = [{'prompt': 'v2'}, {'trigger': 'close_before'}, {'forward': False},
               {'model': 'other'}, {'config_version': 2}, {'prompt': None}]
    groups = list(compare_groups([row, *(row.model_copy(update=v) for v in changes)]))
    assert len(groups) == 7 and groups[-1].horizons['5'].paired_n == 0
    pending = next(compare_groups([result(packet(), latest=DAYS[4])])).horizons['5']
    assert pending.pending == 1 and pending.cash_n == pending.paired_n == 0
    assert all(m.net_pct is None for m in pending.paired)


async def test_only_owner_current_cohort_scheduled_private_read(applied_db):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=2) as pool:
        user = await pool.fetchval("INSERT INTO users(email) VALUES('seats@example.test') RETURNING id")
        account = dict(await pool.fetchrow("INSERT INTO sim_account(user_id,kind) VALUES($1,'bot') RETURNING *", user))
        with pytest.raises(HTTPException) as e:
            await read_allocation(pool, user + 1, account['id'])
        assert e.value.status_code == 404
        for trigger, reset in [('manual', 0), ('open_after', 0), ('close_before', 99)]:
            key = uuid4()
            r = packet()
            context = dict(context_id=str(key), config_version=1, created_at=STAMP,
                           account=dict(cash=500, available_cash=500, positions=[], reset_count=reset),
                           open_orders=[], instruments=r['instruments'], market=r['market'], quotes=r['quotes'],
                           research_as_of=POINT['vt'], research_usable_for_new_buy=True, evidence_ids=['rating:1'],
                           evidence_map={'rating:1': dict(kind='research', ticker='A', usable_for_new_buy=True)},
                           position_memory=['private-text'], recommendations=[dict(ticker='A', tier='OW', rank=1,
                           usable_for_new_buy=True, evidence_id='rating:1', drivers=['private-text'])])
            cfg = dict(instructions='private-text', max_positions=2, max_position_weight=.5,
                       min_trade_weight_delta=0, max_turnover_weight=1, fee_bps=10, slippage_bps=5)
            await pool.execute('''INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,status,
                created_at,finished_at,expires_at,config_version,config_snapshot,context)
                VALUES($1,$2,$3,$4,'failed',$5,$5,$6,1,$7::jsonb,$8::jsonb)''',
                key, account['id'], trigger, DAYS[0], STAMP, STAMP+timedelta(minutes=5),
                json.dumps(cfg), json.dumps(context, default=str))
        async with pool.acquire() as conn, conn.transaction(readonly=True):
            study = await load_allocation(conn, account, NOW)
        assert 'private-text' not in study.model_dump_json()
        o, = study.observations
        assert o.trigger == 'open_after' and o.first == 'A' and o.decision == 'failed'
        assert o.tickets[0].results['5'].status == 'no_price'
        assert not await pool.fetchval('SELECT EXISTS(SELECT 1 FROM sim_order WHERE account_id=$1)', account['id'])
