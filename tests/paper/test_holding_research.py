import json
from datetime import UTC, date, datetime, timedelta

import asyncpg

from alpha_agent.paper.holding_research import holding_inputs, review_receipts
from alpha_agent.paper.bot_store import public_run


async def test_held_supplements_are_point_in_time_and_receipts_are_per_ticker(applied_db):
    asof = datetime(2026, 12, 2, 15, tzinfo=UTC)
    day = date(2026, 12, 1)
    db = await asyncpg.connect(applied_db)
    try:
        for t, vintage, arrival in [('B', day, asof), ('C', day, asof+timedelta(minutes=1)),
                                     ('D', day-timedelta(days=1), asof)]:
            blob = {'breakdown': [{'signal': 'factor', 'z': 0.42,
                                   'raw': {'factor_source': {'data_date': str(vintage)}}}]}
            await db.execute('INSERT INTO daily_signals_slow(ticker,date,fetched_at,breakdown) VALUES($1,$2,$3,$4)',
                             t, asof.date(), arrival, json.dumps(blob))
        holdings = await holding_inputs(db, ['A','B','C','D','E'], [
            {'ticker':'A','drivers':['factor'],'evidence_id':'rating:1'}], asof, day, True)
    finally:
        await db.close()
    assert holdings['B']['in_snapshot'] is False
    decision = {'decision':'no_trade','no_trade_reason':'keep_positions',
                'hold_evidence_ids':['held-factor:B:2026-12-01','made-up:C']}
    rows = review_receipts(holdings, decision, [])
    assert [row['status'] for row in rows.values()] == [
        'not_confirmed','reviewed_hold','insufficient','insufficient','insufficient']
    decision.update(decision='rebalance',actions=[{'instrument_id':'2','type':'set_target_weight'}])
    assert review_receipts(holdings, decision, [{'ticker':'B','instrument_id':'2'}])['B']['status']=='target_proposed'


def test_old_no_trade_never_becomes_a_confirmed_review():
    row = public_run({'id':'old','result':{'decision':{'decision':'no_trade'}},'context':{'private':True},
                      'legacy_review_basis':{'held':['A','B'],'ranked':['A'],'usable':True}})
    assert 'context' not in row and 'legacy_review_basis' not in row
    assert [r['status'] for r in row['result']['holding_reviews'].values()] == ['not_confirmed','insufficient']
