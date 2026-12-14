from datetime import UTC, date, datetime
from pathlib import Path

import asyncpg

from alpha_agent.paper.bot_evidence import comparisons, ticker_reviews
from alpha_agent.paper.bot_tactical import tactical_cycles


def test_switch_accounts_for_cost_and_rejects_small_sample():
    edges = {'OLD': dict(status='estimated', net_bps=80, low_bps=12),
             'NEW': dict(status='estimated', net_bps=100, low_bps=19),
             'TINY': dict(status='insufficient', net_bps=900, low_bps=None)}
    pair, = comparisons(['OLD'], ['TINY', 'NEW'], edges, 30)
    assert pair['candidate'] == 'NEW' and pair['advantage_bps'] == -10
    assert comparisons(['OLD'], ['TINY'], edges, 30)[0]['advantage_bps'] is None


def test_detail_distinguishes_truncation_from_no_selection():
    ctx = {'tactical': {'detailed_alternatives': ['A', 'B']},
           'recommendations': [{'ticker': t, 'tier': 'OW', 'usable_for_new_buy': True} for t in 'AB'],
           'quotes': {'A': {'quality': 'fresh'}}}
    assert {r['reason'] for r in ticker_reviews(ctx, {'outcome_reason': 'output_truncated'})} == {'output_truncated'}
    assert {r['reason'] for r in ticker_reviews(ctx, {'outcome_reason': 'model_empty_response'})} == {'model_empty_response'}
    rows = ticker_reviews(ctx, {'decision': {'decision': 'no_trade', 'candidate_reasons': {'A': '证据不足'}}})
    assert rows[0]['model_reason'] == '证据不足' and rows[0]['reason'] == 'not_selected'
    assert rows[1]['reason'] == 'quote_unavailable' and 'model_reason' not in rows[1]


async def test_opening_is_once_preserves_history_and_counts_original_clock(applied_db):
    db = await asyncpg.connect(applied_db)
    try:
        sql = (Path(__file__).parents[2] / 'scripts/seed_tactical_book.sql').read_text()
        email = 'seed@example.test'
        uid = await db.fetchval('INSERT INTO users(email) VALUES($1) RETURNING id', email)
        src = await db.fetchval("INSERT INTO sim_account(user_id,kind,cash) VALUES($1,'bot',30) RETURNING id", uid)
        dst = await db.fetchval("""INSERT INTO sim_account(user_id,kind,slot,is_default,strategy)
            VALUES($1,'bot',2,false,'tactical5') RETURNING id""", uid)
        await db.execute("""INSERT INTO sim_bot_config(account_id,config) VALUES($1,'{"max_positions":8}')""", dst)
        await db.execute("""INSERT INTO sim_order(account_id,ticker,side,order_type,qty,signal_date,fill_date,
            status,filled_at,transaction_cost) VALUES($1,'ABC','buy','market',2,'2026-11-20','2026-11-20',
            'filled','2026-11-20 17:00Z',5)""", src)
        instrument = await db.fetchval("INSERT INTO sim_instrument(ticker) VALUES('ABC') RETURNING id")
        await db.execute("""INSERT INTO sim_position(account_id,ticker,qty,avg_cost,mark_price,mark_at,
            price_quality,instrument_id) VALUES($1,'ABC',2,90,100,'2026-12-07 21:00Z','session_close',$2)""",
                         src, instrument)
        await db.execute("""INSERT INTO sim_equity_daily(account_id,as_of_date,portfolio_value,cash,
            unrealized_pnl,realized_pnl,valuation_quality) VALUES($1,'2026-12-07',230,30,20,0,'session_close'),
            ($2,'2026-12-07',1000000,1000000,0,0,'cash_only')""", src, dst)
        day = date(2026, 12, 7)
        assert not await db.fetch(sql, email, src, dst, day, 2)
        assert not await db.fetch(sql, 'other@example.test', src, dst, day, 1)
        assert (await db.fetchrow(sql, email, src, dst, day, 1))['initial_cash'] == 230
        assert not await db.fetch(sql, email, src, dst, day, 1)
        assert await db.fetchval('SELECT count(*) FROM sim_equity_daily WHERE account_id=$1', dst) == 2
        assert await db.fetchval('SELECT count(*) FROM sim_order WHERE account_id=$1', dst) == 0
        now = max(datetime.now(UTC), datetime(2026, 12, 8, 16, tzinfo=UTC))
        cycle = (await tactical_cycles(db, dst, 1, [{'ticker': 'ABC', 'qty': 2}], day, now))['ABC']
        assert cycle['entry_session'] == '2026-11-20' and cycle['cycle_status'] == 'review_due'
        assert cycle['incurred_fees_usd'] == cycle['incurred_slippage_usd'] == 0
    finally:
        await db.close()
