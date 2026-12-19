from datetime import UTC, date, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import asyncpg
import pytest

from alpha_agent.paper.bot_models import BotConfig, DecisionParseError, TacticalBotDecision, parse_decision
from alpha_agent.paper.bot_prompt import build_decision_messages
from alpha_agent.paper.bot_store import dump
from alpha_agent.paper.bot_tactical import (
    assess_data,
    cycle_clock,
    detailed_alternatives,
    fault_reviews,
    persist_tactical_result,
    review_tactical,
    tactical_cycles,
    tactical_observations,
)
from alpha_agent.paper.intraday import EXECUTION_MODEL


def stamp(day):
    return datetime(2026, 11, day, 16, tzinfo=UTC)


def entry(**values):
    return {'entry_order_id': 10, 'book_qty': 12, 'fill_date': stamp(23).date(), 'filled_at': stamp(23),
            'reviewed_at': None, 'next_cycle_session': None, 'incurred_fees_usd': 3.50,
            'incurred_slippage_usd': 1.20} | values


def rated(tier='BUY'):
    return {'id': 'rating:1', 'source': 'snapshot', 'tier': tier}


def news(id='company_news:1', *, published=27, observed=27, direction='bullish'):
    return {'id': id, 'source': 'company_news', 'published_at': stamp(published).isoformat(),
            'observed_at': stamp(observed).isoformat(), 'direction': direction}


def context(evidence, *, quotes=True, session=30, row=None):
    cycle = cycle_clock(row or entry(), 12, stamp(session).date())
    item = cycle | assess_data(cycle, evidence, quotes_usable=quotes)
    return {'tactical': {'strategy': 'tactical5'}, 'context_id': 'replay',
            'market': {'session_date': str(stamp(session).date())},
            'holding_research': {'AAPL': {'in_snapshot': rated() in evidence, 'evidence': evidence} | item},
            'instruments': [{'ticker': 'AAPL', 'instrument_id': 11}],
            'evidence_map': {'position:AAPL': {'kind': 'position', 'ticker': 'AAPL'},
                             'rating:1': {'kind': 'research', 'ticker': 'AAPL'}}}


def response(choice='hold', citations=('rating:1',), **values):
    return TacticalBotDecision.model_validate({
        'context_id': 'replay', 'decision': 'no_trade', 'summary': '逐股复核', 'no_trade_reason': 'keep_positions',
        'holding_decisions': [{'ticker': 'AAPL', 'decision': choice, 'evidence_ids': citations}],
    } | values)


def test_screen_and_prompt_are_bounded_and_separate_from_standard():
    screen = [{'ticker': f'T{i}', 'rank': i, 'tier': 'HOLD' if i < 5 else 'BUY'} for i in range(1, 51)]
    assert detailed_alternatives(screen, ['T5'], ['T50', 'T51', 'T5']) == [
        'T50', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11', 'T12']
    payload = response().model_dump_json()
    assert len(parse_decision(payload, 'replay', tactical=True).holding_decisions) == 1
    with pytest.raises(DecisionParseError):
        parse_decision(payload, 'replay')
    bad = response(holding_decisions=[]).model_dump() | {'holding_decisions': [
        {'ticker': 'AAPL', 'decision': 'hold'}, {'ticker': 'AAPL', 'decision': 'renew'}]}
    with pytest.raises(ValueError, match='one holding decision per ticker'):
        TacticalBotDecision.model_validate(bad)
    assert 'five XNYS sessions' in build_decision_messages(BotConfig(), context([rated()]), llm_calls=0)[0].content


def test_actual_fill_is_day_one_thanksgiving_not_counted_and_early_close_counts():
    assert cycle_clock(entry(), 12, stamp(23).date())['holding_sessions'] == 1
    assert cycle_clock(entry(), 12, stamp(27).date())['remaining_sessions'] == 1
    due = cycle_clock(entry(), 12, stamp(30).date())
    assert (due['holding_sessions'], due['remaining_sessions'], due['cycle_status']) == (5, 0, 'review_due')
    renewed = entry(reviewed_at=stamp(30), next_cycle_session=date(2026, 12, 1))
    assert cycle_clock(renewed, 12, stamp(30).date())['remaining_sessions'] == 5
    age = cycle_clock(renewed, 12, date(2026, 12, 7))
    assert (age['holding_sessions'], age['cycle_sessions'], age['cycle_status']) == (10, 5, 'review_due')
    assert cycle_clock(entry(), 13, stamp(30).date())['cycle_reason'] == 'position_fill_unverified'


def test_day_four_no_turnover_and_day_five_valid_review_without_new_evidence_proposes_exit():
    decision, reviews, _ = review_tactical(context([rated()], session=27), response())
    assert not decision.actions and reviews['AAPL']['status'] == 'reviewed_hold'
    decision, reviews, renewal = review_tactical(context([rated()]), response())
    assert not renewal
    [exit_action] = decision.actions
    assert exit_action.target_weight == 0 and exit_action.evidence_ids == ['position:AAPL', 'rating:1']
    assert reviews['AAPL']['cycle_reason'] == 'no_new_evidence'
    assert reviews['AAPL']['cycle_status'] == 'exit_proposed'
    assert reviews['AAPL']['exit_action_id'] == exit_action.action_id


def test_hold_may_also_cite_its_own_position_but_needs_real_research_and_cannot_renew():
    for citations, confirmed in [
        (['position:AAPL', 'rating:1'], True), (['position:AAPL'], False),
        (['position:MSFT', 'rating:1'], False), (['position:AAPL', 'foreign:5'], False),
    ]:
        packet = context([rated()], session=27)
        decision, reviews, renewals = review_tactical(packet, response('hold', citations))
        assert (reviews['AAPL']['status'] == 'reviewed_hold') == confirmed
        assert not renewals and not decision.actions
    packet['evidence_map']['position:AAPL']['ticker'] = 'MSFT'
    response_with_position = response('hold', ['position:AAPL', 'rating:1'])
    assert review_tactical(packet, response_with_position)[1]['AAPL']['status'] != 'reviewed_hold'
    decision, reviews, renewals = review_tactical(context([rated()]), response_with_position)
    assert not decision.actions and not renewals and reviews['AAPL']['cycle_status'] == 'deferred'


def test_renewal_requires_explicit_confirmation_new_evidence_and_same_symbol():
    stale = news(published=22)
    decision, reviews, renewal = review_tactical(context([rated(), stale]), response('renew', ['rating:1', stale['id']]))
    assert not renewal and reviews['AAPL']['cycle_reason'] == 'no_new_evidence' and decision.actions
    fresh = news()
    decision, reviews, renewal = review_tactical(context([rated(), fresh]), response('hold'))
    assert not renewal and reviews['AAPL']['cycle_reason'] == 'renewal_not_confirmed' and decision.actions
    decision, reviews, renewal = review_tactical(context([rated(), fresh]), response('renew', ['rating:1', 'foreign:2']))
    assert not renewal and not decision.actions and reviews['AAPL']['cycle_reason'] == 'model_review_unconfirmed'
    decision, reviews, renewal = review_tactical(context([rated(), fresh]), response('renew', ['rating:1', fresh['id']]))
    assert not decision.actions and reviews['AAPL']['status'] == 'reviewed_hold'
    assert reviews['AAPL']['remaining_sessions'] == 5 and reviews['AAPL']['cycle_status'] == 'renewed'
    assert renewal == [{'ticker': 'AAPL', 'entry_order_id': 10, 'next_cycle_session': '2026-12-01'}]


def test_deferred_fault_suppresses_expiry_target_and_supplement_needs_independent_support():
    factor = {'id': 'held-factor:AAPL:2026-11-27', 'source': 'holding_factor', 'z': 0.5}
    event = news('official_event:1', direction=None) | {'source': 'official_event'}
    for research, quotes, expected in (([factor], True, 'current_research_unavailable'),
                                       ([rated()], False, 'execution_quote_unavailable')):
        ref = research[0]['id']
        model_target = {'action_id': 'sell', 'instrument_id': '11', 'target_weight': 0,
                        'evidence_ids': ['position:AAPL']}
        decision, reviews, _ = review_tactical(context(research, quotes=quotes), response(
            'exit', [ref], decision='rebalance', actions=[model_target]))
        assert not decision.actions and reviews['AAPL']['cycle_status'] == 'deferred'
        assert reviews['AAPL']['cycle_reason'] == expected
    evidence = [factor, event, news()]
    decision, reviews, renewals = review_tactical(context(evidence), response('renew', [factor['id'], event['id']]))
    assert not renewals and decision.actions and reviews['AAPL']['cycle_reason'] == 'renewal_not_confirmed'
    decision, reviews, renewals = review_tactical(context(evidence), response('renew', [e['id'] for e in evidence]))
    assert renewals and not decision.actions and reviews['AAPL']['cycle_status'] == 'renewed'
    review = fault_reviews(context([rated()]), 'model_timeout')['AAPL']
    assert review['cycle_status'] == 'deferred' and review['cycle_reason'] == 'model_timeout'


async def test_fills_cohort_and_renewal_receipt_are_durable_and_lease_fenced(applied_db):
    db = await asyncpg.connect(applied_db)
    try:
        user = await db.fetchval("INSERT INTO users(email) VALUES('tactical@example.test') RETURNING id")
        account = await db.fetchval("INSERT INTO sim_account(user_id,kind,strategy,reset_count) "
                                    "VALUES($1,'bot','tactical5',1) RETURNING id", user)
        await db.execute('INSERT INTO sim_bot_config(account_id) VALUES($1)', account)

        async def fill(cohort, day, side, qty):
            return await db.fetchval('''
                INSERT INTO sim_order(account_id,cohort_id,ticker,side,order_type,qty,signal_date,fill_date,
                                      status,filled_at,fill_price,reference_price,transaction_cost,execution_model)
                VALUES($1,$2,'AAPL',$3,'market',$4,$5,$5,'filled',$6,$7,100,1,$8) RETURNING id
                ''', account, cohort, side, qty, stamp(day).date(), stamp(day), 101 if side == 'buy' else 99,
                EXECUTION_MODEL)

        await fill(0, 16, 'buy', 20)
        await fill(1, 17, 'buy', 7)
        await fill(1, 20, 'sell', 7)
        opened = await fill(1, 23, 'buy', 10)
        await fill(1, 27, 'buy', 2)
        positions = [{'ticker': 'AAPL', 'qty': 12}]
        clock = (await tactical_cycles(db, account, 1, positions, stamp(30).date(), stamp(30)))['AAPL']
        assert clock['entry_order_id'] == opened and clock['holding_sessions'] == 5
        assert clock['incurred_fees_usd'] == 2 and clock['incurred_slippage_usd'] == 12
        run = {'id': uuid4(), 'lease_token': uuid4()}
        await db.execute('''
            INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,status,stage,lease_token,lease_until,
                                    expires_at,config_version,config_snapshot)
            VALUES($1,$2,'manual',$3,'running','deciding',$4,now()+interval '5 min',now()+interval '6 min',1,'{}')
            ''', run['id'], account, stamp(30).date(), run['lease_token'])
        frozen = {'account': {'reset_count': 1}, 'created_at': stamp(30).isoformat()}
        renewals = [{'ticker': 'AAPL', 'entry_order_id': opened, 'next_cycle_session': '2026-12-01'}]
        assert await persist_tactical_result(db, run | {'lease_token': uuid4()}, {}, '', frozen, renewals, 'valuing') is None
        assert await persist_tactical_result(db, run, {}, '', frozen, renewals, 'valuing') == run['id']
        assert await persist_tactical_result(db, run, {}, '', frozen, renewals, 'valuing') is None
        refreshed = (await tactical_cycles(db, account, 1, positions, stamp(30).date(), stamp(30)))['AAPL']
        assert refreshed['holding_sessions'] == 5 and refreshed['cycle_status'] == 'renewed'
        assert refreshed['remaining_sessions'] == 5
        assert await db.fetchval('SELECT count(*) FROM sim_bot_tactical_renewal') == 1
    finally:
        await db.close()


async def test_point_in_time_news_excludes_future_and_official_withdrawals(applied_db):
    db = await asyncpg.connect(applied_db)
    try:
        for key, published, fetched, processed in [
            ('past', stamp(27), stamp(27), stamp(27)),
            ('unprocessed_at_cutoff', stamp(28), stamp(28), stamp(30) + timedelta(days=1)),
            ('future_arrival', stamp(29), stamp(30) + timedelta(days=1), None),
        ]:
            await db.execute('''
                INSERT INTO news_items(ticker,dedup_hash,source,headline,url,published_at,fetched_at,
                                       llm_processed_at,impact_bucket,direction_bucket)
                VALUES('AAPL',$1,'source',$1,'url',$2,$3,$4,'high','bullish')
                ''', key, published, fetched, processed)
        for key, content_hash, status, seen in [
            ('withdrawn', 'a', 'observed', stamp(27)), ('withdrawn', 'b', 'withdrawn', stamp(29)),
            ('observed', 'c', 'observed', stamp(28)),
        ]:
            await db.execute('''
                INSERT INTO official_event_watch(ticker,source,source_key,content_hash,title,url,published_at,
                                                 published_at_quality,first_seen_at,kind,status)
                VALUES('AAPL','sec_edgar',$1,$2,$1,'url',$3,'sec_accepted',$4,'earnings',$5)
                ''', key, content_hash, stamp(27), seen, status)
        result = (await tactical_observations(db, ['AAPL'], stamp(30)))['AAPL']
        assert {row['detail']: row['direction'] for row in result} == {
            'past': 'bullish', 'unprocessed_at_cutoff': None, 'observed': None,
        }
    finally:
        await db.close()


async def test_frozen_full_book_separates_scan_from_details_stays_bounded_and_excludes_reset_history(applied_db, monkeypatch):
    from alpha_agent.api.routes import paper
    from alpha_agent.paper import bot_context

    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return stamp(30).astimezone(tz)

    monkeypatch.setattr(bot_context, 'datetime', FrozenDatetime)
    db = await asyncpg.connect(applied_db)
    held = [f'HELD{n:02}' for n in range(20)]
    candidates = [f'AAA{n:02}' for n in range(50)]
    assert len(held) == 20 and len(candidates) == 50
    watch_session, prior_session = stamp(30).date(), stamp(27).date()
    try:
        uid = await db.fetchval("INSERT INTO users(email) VALUES ('frozen@example.test') RETURNING id")
        aid = await db.fetchval('''INSERT INTO sim_account(user_id,kind,strategy,reset_at,reset_count)
            VALUES($1,'bot','tactical5',$2,1) RETURNING id''', uid, stamp(23))
        rid = await db.fetchval('''INSERT INTO research_run(scheduled_for_date,status,started_at,finished_at,data_asof)
            VALUES($1,'complete',$2,$2,$2) RETURNING id''', prior_session, stamp(27) + timedelta(hours=3))
        payload = dump({'top_drivers': ['支撑' * 40] * 5, 'top_drags': ['风险' * 40] * 5})
        await db.executemany('''INSERT INTO rating_snapshot(run_id,ticker,rank,tier,user_visible_payload_json)
            VALUES($1,$2,$3,'BUY',$4)''', [(rid, t, i, payload) for i, t in enumerate(candidates + held, 1)])
        await db.executemany('''INSERT INTO sim_order(account_id,cohort_id,ticker,side,order_type,qty,signal_date,
            fill_date,status,filled_at,fill_price,reference_price,transaction_cost,execution_model)
            VALUES($1,1,$2,'buy','market',10,$3,$3,'filled',$4,100,100,1,$5)''',
            [(aid, t, stamp(23).date(), stamp(23), EXECUTION_MODEL) for t in held])
        await db.executemany('''INSERT INTO news_items(ticker,dedup_hash,source,headline,url,published_at,fetched_at,
            llm_processed_at,impact_bucket,direction_bucket) VALUES($1,$2,$3,$4,'url',$5,$5,$5,'high','bullish')''',
            [(t, f'{t}-{i}', '发布方' * 20, '重大信息' * 40, stamp(i)) for t in held + candidates for i in (25, 27)])
        await db.executemany('''INSERT INTO official_event_watch(ticker,source,source_key,content_hash,title,url,
            published_at,published_at_quality,first_seen_at,kind,status) VALUES($1,'sec_edgar',$2,$2,$3,'url',$4,
            'sec_accepted',$4,'earnings','observed')''',
            [(t, f'{t}-{i}', '公告内容' * 40, stamp(i)) for t in held + candidates for i in (25, 27)])
        old = uuid4()
        await db.execute('''INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,status,created_at,expires_at,
            config_version,config_snapshot) VALUES($1,$2,'manual',$3,'completed',$4,$4,1,'{}')''',
            old, aid, stamp(20).date(), stamp(20))
        await db.execute('''INSERT INTO sim_bot_position_note(account_id,ticker,note,run_id,updated_at)
            VALUES($1,$2,'old thesis',$3,$4)''', aid, held[0], old, stamp(20))
        await db.execute('''INSERT INTO sim_order(account_id,cohort_id,ticker,side,order_type,qty,signal_date)
            VALUES($1,0,'OTHER','buy','market',10,$2)''', aid, stamp(20).date())
        await db.executemany('''INSERT INTO sim_order(account_id,cohort_id,ticker,side,order_type,qty,signal_date,
            accepted_at,expires_at) VALUES($1,1,$2,'buy','market',10,$3,$4,$4)''',
            [(aid, t, stamp(30).date(), stamp(30)) for t in candidates[:40]])

        class Book:
            def model_dump(self):
                return {'reset_count': 1, 'positions': [
                    {'ticker': t, 'qty': 10, 'avg_cost': 99.5, 'current_price': 100,
                     'unrealized_pnl': 5, 'unrealized_pct': 0.5, 'price_quality': 'fresh',
                     'mark_at': stamp(30).isoformat()} for t in held]}

        async def marks(tickers, _):
            return {t: {'quality': 'fresh', 'price': 100, 'as_of': stamp(30).isoformat(),
                        'source': EXECUTION_MODEL, 'price_basis': 'raw_unadjusted'} for t in tickers}

        monkeypatch.setattr(paper, '_read_account', AsyncMock(return_value=Book()))
        monkeypatch.setattr(bot_context, '_planning_quotes', marks)
        config = BotConfig(max_positions=20, horizon_sessions=5)
        packet = await bot_context.build_context(db, {'account_id': aid, 'id': uuid4(), 'config_version': 1,
                                                      'config_snapshot': config.model_dump()}, [candidates[49], 'UNKNOWN'])
    finally:
        await db.close()
    assert packet['market']['session_date'] == str(watch_session)
    assert packet['tactical']['top50_complete'] and packet['tactical']['screen_count'] == 50
    assert len(packet['tactical']['detailed_alternatives']) == 8
    assert candidates[49] in packet['tactical']['detailed_alternatives']
    assert len(packet['recommendations']) == 28 and len(packet['quotes']) == 28
    assert 'UNKNOWN' in packet['research_unavailable']
    assert not packet['position_memory'] and not packet['recent_decisions']
    assert len(packet['open_orders']) == 40 and all(o['ticker'] != 'OTHER' for o in packet['open_orders'])
    assert len(packet['holding_research']) == 20
    assert all(h['cycle_status'] == 'review_due' and len(h['evidence']) == 3 for h in packet['holding_research'].values())
    assert not any(v['ticker'] == candidates[20] and v['kind'] == 'research'
                   for v in packet['evidence_map'].values())
    assert len(dump(packet).encode()) <= 64_000


async def test_runner_persists_proposal_before_execution_and_invalid_model_has_no_proposal(monkeypatch):
    from alpha_agent.llm.base import LLMResponse
    from alpha_agent.paper import bot_runner, bot_store

    reviewed = context([rated()])
    reviewed.update(account={'reset_count': 0}, created_at=stamp(30).isoformat())
    reviewed['tactical'].update(cycle_length=5, screen_count=50, top50_complete=True, detailed_alternatives=[],
                                configured_round_trip_fee_bps=20, configured_round_trip_slippage_bps=10,
                                historical_net_5_session_edge=None, historical_edge_status='unknown')
    run = {'id': 'replay', 'account_id': 1, 'stage': 'deciding', 'config_version': 1, 'lease_token': 'lease',
           'expires_at': datetime.now(UTC) + timedelta(minutes=10), 'context': reviewed,
           'config_snapshot': BotConfig(horizon_sessions=5).model_dump(), 'llm_calls': 0}
    monkeypatch.setattr(bot_store, 'claim', AsyncMock(return_value=run))
    monkeypatch.setattr(bot_store, 'diagnose', AsyncMock())
    monkeypatch.setattr(bot_store, 'release', AsyncMock())
    monkeypatch.setattr(bot_store, 'finish', AsyncMock())
    monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
    accepted = AsyncMock(return_value=run['id'])
    submit = AsyncMock()
    monkeypatch.setattr(bot_runner, 'persist_tactical_result', accepted)
    monkeypatch.setattr(bot_runner, 'submit_targets', submit)
    monkeypatch.setattr(bot_runner, 'model_decision', AsyncMock(return_value=LLMResponse(
        response().model_dump_json(), 'local-test', 1, 1)))
    pool = type('Pool', (), {'fetchval': AsyncMock(return_value=1), 'fetchrow': AsyncMock(return_value={
        'id': run['id'], 'status': 'running', 'stage': 'executing'})})()
    await bot_runner.step(pool)
    receipt, renewals, stage = accepted.call_args.args[2], accepted.call_args.args[-2], accepted.call_args.args[-1]
    assert stage == 'executing' and not renewals
    assert receipt['holding_reviews']['AAPL']['cycle_status'] == 'exit_proposed' and not receipt['actions']
    assert receipt['decision']['actions'][0]['target_weight'] == 0
    submit.assert_not_called()
    accepted.reset_mock()
    monkeypatch.setattr(bot_runner, 'model_decision', AsyncMock(return_value=LLMResponse('{', 'local-test', 1, 1)))
    await bot_runner.step(pool)
    fault = bot_store.finish.call_args.kwargs['result']['holding_reviews']['AAPL']
    assert fault['cycle_status'] == 'deferred' and fault['cycle_reason'] == 'invalid_output'
    accepted.assert_not_called()
    submit.assert_not_called()
