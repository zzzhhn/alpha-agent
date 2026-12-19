"""Accounting examples, never a claim about returns."""
from datetime import UTC, date, datetime, timedelta
from unittest.mock import AsyncMock

import asyncpg
import pytest
from fastapi import HTTPException

from alpha_agent.market_session import xnys_close, xnys_sessions
from alpha_agent.paper import bot_runner, bot_store
from alpha_agent.paper.bot_shadow import compare_shadow
from alpha_agent.paper.bot_shadow_store import read_shadow, shadow_days
from alpha_agent.paper.intraday import SOURCE

DAYS = xnys_sessions(date(2026, 12, 11), date(2026, 12, 16))
NOW = datetime(2026, 12, 19, 12, tzinfo=UTC)
FROZEN = datetime(2026, 12, 14, 15, 1, tzinfo=UTC)


def run(**override):
    return dict(id=1, d=DAYS[1], created_at=FROZEN, frozen_at=FROZEN, trigger='open_after', occupied=0,
                pending=0, lots={}, cash=10000, available=10000, slots=4, weight=.3, turnover=1,
                fee=10, slip=5, min_weight=0, has_spy=False, status='failed',
                result={'outcome_reason': 'output_truncated'}) | override


def point(i, spy=100, **override):
    stamp = xnys_close(DAYS[i])
    return dict(d=DAYS[i], nav=10000, cash=10000, spy=spy, q='session_close',
                bt=stamp, vt=stamp + timedelta(minutes=20),
                review_closes={'source': SOURCE, 'basis': 'raw_unadjusted', 'prices': {'T': 105},
                               'as_of': stamp.isoformat(), 'observed_at': (stamp + timedelta(minutes=22)).isoformat()}) | override


def fill():
    at = FROZEN + timedelta(minutes=5)
    return dict(status='filled', bot_run_id=1, side='buy', ticker='T', qty=10, fill_price=100,
                transaction_cost=1, fee_bps=10, reference_price=99, accepted_at=FROZEN, filled_at=at,
                fill_date=at.date(), execution_evidence={
                    'confirmed_at': at + timedelta(minutes=2), 'reference_price': 99, 'fill_price': 100,
                    'bar': {'source': SOURCE, 'price_basis': 'raw_unadjusted', 'open': 99, 'start': at,
                            'end': at+timedelta(minutes=1), 'fetched_at': at+timedelta(minutes=2),
                            'corporate_actions_known': True}})


def test_continuous_same_start_with_actual_fees_and_no_double_subtraction():
    samples = [point(0)] + [point(i, spy=99+i, nav=10049, cash=8999) for i in range(1,4)]
    data = compare_shadow(DAYS, samples, [fill()], [run(status='completed', result={})], NOW)
    assert data['fees_usd'] == 1 and data['slippage_usd'] == 10 and data['reason'] is None
    assert data['rule']['shares'] == 24 and data['rule']['basis'] == 'retrospective'
    assert data['points'][-1]['rule_pct'] == pytest.approx((24*2-2400*(1.0005*1.001-1))/100)
    for row in data['points'][1:]:
        assert row['effect_usd'] == 49 and row['hold_pct'] == 0
    assert data['decisions'][0]['effect_usd'] == 49


def test_technical_failure_not_cash_and_pre_market_skip_does_not_hide_first_freeze():
    runs = [run(id=0, status='skipped', frozen_at=None), run()]
    data = compare_shadow(DAYS, [point(i) for i in range(4)], [], runs, NOW)
    assert data['rule']['shares'] == 24 and data['counts'] == {'skipped': 1, 'model_failure': 1}
    assert all(r['effect_usd'] is None for r in data['decisions'])
    assert data['points'][-1]['actual_pct'] == data['points'][-1]['hold_pct'] == 0


@pytest.mark.parametrize('change,reason', [
    ({'nav': 10099}, 'valuation_mismatch'), ({'cash': 8950}, 'ledger_mismatch'),
    ({'review_closes': None}, 'missing_marks'), ({'q': 'intraday'}, 'missing_close'),
])
def test_do_not_attribute_unverified_or_revised_marks(change, reason):
    sample = point(1, nav=10049, cash=8999) | change
    data = compare_shadow(DAYS[:2], [point(0), sample], [fill()], [run()], NOW)
    assert data['reason'] == reason
    assert data['points'][-1]['effect_usd'] is None and data['decisions'][0]['effect_usd'] is None


def test_late_confirmation_cannot_be_attributed_to_an_earlier_close():
    order = fill()
    order['execution_evidence']['confirmed_at'] = xnys_close(DAYS[1]) + timedelta(hours=1)
    data = compare_shadow(DAYS[:2], [point(0), point(1, nav=10049, cash=8999)], [order], [run()], NOW)
    assert data['reason'] == 'valuation_mismatch' and data['points'][-1]['hold_pct'] is None


def test_spy_gap_cannot_restore_post_action_shares_and_unavailable_rule_has_a_reason():
    samples = [point(0), point(1), point(2, spy=None), point(3, spy=50)]
    out = compare_shadow(DAYS, samples, [], [run()], NOW)
    assert out['reason'] == 'missing_benchmark'
    assert out['points'][-1]['spy_pct'] is out['points'][-1]['rule_pct'] is None
    assert out['points'][-1]['hold_pct'] == 0
    assert compare_shadow(DAYS[:2], samples[:2], [], [], NOW)['reason'] == 'missing_rule_input'


def test_reserved_cash_cap_gap_and_slots_do_not_spend_tomorrows_cash():
    def rule(packet, price=100):
        return compare_shadow(DAYS[:2], [point(0), point(1, spy=price)], [], [packet], NOW)['rule']
    assert rule(run(available=200))['shares'] == 1
    assert rule(run(available=200), 201)['status'] == 'gap_cancelled'
    assert rule(run(occupied=1, slots=1, lots={'A': 1}))['status'] == 'no_slot'
    assert rule(run(pending=1))['shares'] is None
    assert rule(run(available=95))['status'] == 'below_minimum'
    assert rule(run(available=200), 80)['shares'] == 1


def test_forward_refuses_revised_spy_or_missing_anchor_and_stops_after_ten():
    assert shadow_days('forward', NOW) == []
    now = datetime(2027, 1, 25, 23, tzinfo=UTC)
    days = shadow_days('forward', now)
    assert len(days) == 11 and days[0] == date(2026, 12, 18)
    freeze = datetime(2026, 12, 21, 15, 1, tzinfo=UTC)
    samples = [point(0) | dict(d=d, bt=xnys_close(d), vt=xnys_close(d)+timedelta(minutes=15)) for d in days]
    packet = run(created_at=freeze, frozen_at=freeze, d=days[1])
    anchor = dict(day=str(days[0]), seen=freeze, spy=100, nav=10000, cash=10000, bt=xnys_close(days[0]))
    def check(value):
        return compare_shadow(days, samples, [], [packet | {'anchor': value}], now)['rule']
    assert check(anchor)['shares'] == 24 and check(anchor)['basis'] == 'verified'
    for missing in (None, anchor | {'seen': xnys_close(days[1])}, anchor | {'spy': 98}):
        assert check(missing)['shares'] is None


async def test_shadow_reader_checks_owner_and_returns_empty_period_without_writes(applied_db):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=2) as pool:
        owner = await pool.fetchval("INSERT INTO users(email) VALUES('shadow@example.test') RETURNING id")
        account = await pool.fetchval("INSERT INTO sim_account(user_id,kind) VALUES($1,'bot') RETURNING id", owner)
        with pytest.raises(HTTPException) as exc:
            await read_shadow(pool, owner+1, account, 'recent')
        assert exc.value.status_code == 404
        out = await read_shadow(pool, owner, account, 'recent')
        assert out['reason'] == 'missing_close' and out['decisions'] == []
        assert not await pool.fetchval('SELECT EXISTS(SELECT 1 FROM sim_order WHERE account_id=$1)', account)


async def test_queue_captures_only_prior_close_outside_model_context(applied_db, monkeypatch):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=2) as pool:
        owner = await pool.fetchval("INSERT INTO users(email) VALUES('freeze@example.test') RETURNING id")
        account = await pool.fetchval("INSERT INTO sim_account(user_id,kind) VALUES($1,'bot') RETURNING id", owner)
        await pool.execute("INSERT INTO sim_bot_config(account_id) VALUES($1)", account)
        await pool.executemany(
            """INSERT INTO sim_equity_daily(account_id,as_of_date,portfolio_value,cash,realized_pnl,
                   unrealized_pnl,benchmark_close,benchmark_close_at)
               VALUES ($1,$2,10000,10000,0,0,$3,$4)""",
            [(account, day, 100+i, xnys_close(day)) for i, day in enumerate(DAYS[:2])],
        )
        key = await pool.fetchval(
            """INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,expires_at,config_version,config_snapshot)
               VALUES(gen_random_uuid(),$1,'open_after',$2,now()+interval '10 minutes',1,'{}') RETURNING id""",
            account, DAYS[1])
        packet = {'account': {'reset_count': 0}, 'quote_coverage': {}, 'research_age_sessions': 0}
        monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
        monkeypatch.setattr(bot_runner, 'build_context', AsyncMock(return_value=packet))
        assert (await bot_runner.step(pool, key))['stage'] == 'deciding'
        await pool.execute("UPDATE sim_equity_daily SET benchmark_close=123 WHERE account_id=$1", account)
        row = await pool.fetchrow("SELECT context,diagnostics,llm_calls FROM sim_bot_run WHERE id=$1", key)
        anchor = bot_store.unpack(row['diagnostics'])['shadow_start']
        assert anchor['day'] == str(DAYS[0]) and anchor['spy'] == 100 and anchor['seen']
        assert bot_store.unpack(row['context']) == packet and row['llm_calls'] == 0
