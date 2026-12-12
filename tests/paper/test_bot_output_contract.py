import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncpg
import pytest

from alpha_agent.core.exceptions import LLMEmptyAttempt, LLMEmptyResponseError
from alpha_agent.llm.base import LLMResponse
from alpha_agent.paper import bot_runner, bot_store
from alpha_agent.paper.bot_models import BotConfig, DecisionParseError, parse_decision


@pytest.mark.parametrize(('content', 'kind'), [
    ('{"decision":', 'invalid_json'),
    (json.dumps({'context_id': 'one', 'decision': 'no_trade', 'summary': 'ok', 'private-payload': 'secret'}), 'schema_mismatch'),
    (json.dumps({'context_id': 'wrong', 'decision': 'no_trade', 'summary': 'ok'}), 'context_mismatch'),
])
def test_safe_parse_diagnostics(content, kind):
    with pytest.raises(DecisionParseError) as error:
        parse_decision(content, 'one')
    assert error.value.kind == kind
    assert 'secret' not in str(error.value) + str(error.value.fields)
    assert 'private-payload' not in str(error.value.fields)


@pytest.mark.parametrize(('finish_reason', 'content', 'expected'), [
    ('max_tokens', '{"decision":', 'output_truncated'),
    ('end_turn', '{"decision":', 'invalid_output'),
])
async def test_output_failure_is_terminal_without_orders_or_model_retry(monkeypatch, finish_reason, content, expected):
    run = {'id': 'one', 'account_id': 1, 'stage': 'deciding', 'config_version': 1,
           'config_snapshot': BotConfig().model_dump(), 'context': {}, 'lease_token': 'lease',
           'expires_at': datetime.now(UTC) + timedelta(minutes=10), 'llm_calls': 0}
    monkeypatch.setattr(bot_store, 'claim', AsyncMock(return_value=run))
    monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
    monkeypatch.setattr(bot_runner, 'model_budget', lambda _: {'can_call_model': True})
    model = AsyncMock(return_value=LLMResponse(content, 'saved-model', 10, 4096, finish_reason))
    finish, diagnose, submit = AsyncMock(), AsyncMock(), AsyncMock()
    monkeypatch.setattr(bot_runner, 'model_decision', model)
    monkeypatch.setattr(bot_runner, 'submit_targets', submit)
    monkeypatch.setattr(bot_store, 'finish', finish)
    monkeypatch.setattr(bot_store, 'diagnose', diagnose)
    pool = type('Pool', (), {'fetchval': AsyncMock(return_value=1),
                             'fetchrow': AsyncMock(return_value={'id': 'one', 'status': 'failed', 'stage': 'failed'})})()
    assert (await bot_runner.step(pool))['status'] == 'failed'
    model.assert_awaited_once()
    submit.assert_not_called()
    assert finish.call_args.kwargs['error'] == expected
    diagnostic = diagnose.call_args.args[2]['model_output']
    assert diagnostic['finish_reason'] == finish_reason
    assert content not in json.dumps(diagnostic)


@pytest.fixture
def output_worker(monkeypatch):
    """Mock only the DB boundary; keep the worker's reservation and failure flow."""
    run = {'id': 'one', 'account_id': 1, 'stage': 'researching', 'config_version': 1,
           'config_snapshot': BotConfig().model_dump(), 'lease_token': 'test-lease',
           'context': {'tactical': {'strategy': 'tactical5'}, 'holding_research': {
               'AAA': {'evidence': ['recorded-evidence']},
           }},
           'expires_at': datetime.now(UTC) + timedelta(minutes=10), 'llm_calls': 1}
    state = {'diagnostics': {'model_output': {'parse_status': 'valid', 'attempt': 1},
                             'stages': [{'stage': 'deciding'}]},
             'reservation_available': True, 'reclaim_during_call': False, 'token_increment': None,
             'tokens': (10, 20), 'lease_token': run['lease_token'], 'llm_calls': 1,
             'status': 'running', 'stage': 'researching'}

    async def fetchval(sql, *args):
        if sql.startswith('SELECT config_version'):
            return 1
        assert args[:2] == ('one', 'test-lease')
        assert "lease_token=$2 AND status='running'" in sql and 'lease_until>now()' in sql
        if 'RETURNING llm_calls' in sql:
            assert "llm_calls=llm_calls+1,diagnostics=diagnostics - 'model_output'" in sql
            assert 'llm_calls<3' in sql
            if not state['reservation_available']:
                return None
            state['diagnostics'].pop('model_output')
            state['llm_calls'] += 1
            return state['llm_calls']
        assert "status='failed',stage='failed',summary=$3,error=$4,result=$5::jsonb" in sql
        assert 'finished_at=now(),lease_until=NULL,lease_token=NULL' in sql
        assert "diagnostics=jsonb_set(diagnostics || $8::jsonb,'{stages}'," in sql
        assert "COALESCE(diagnostics->'stages','[]'::jsonb) || $9::jsonb)" in sql
        assert 'AND llm_calls=$10 RETURNING id' in sql
        if args[1] != state['lease_token'] or args[9] != state['llm_calls']:
            return None
        for i, field in enumerate(('prompt_tokens', 'completion_tokens'), 6):
            addition = f'{field}::bigint+${i}::bigint'
            assert f'{field}=CASE WHEN {addition}<=2147483647 THEN ({addition})::integer ELSE {field} END' in sql
        state['token_increment'] = args[5:7]
        state['tokens'] = tuple(old + new if new is not None and old + new <= 2_147_483_647 else old
                                for old, new in zip(state['tokens'], state['token_increment']))
        state['diagnostics'].update(json.loads(args[7]))
        state['diagnostics']['stages'].extend(json.loads(args[8]))
        state.update(status='failed', stage='failed', lease_token=None, error=args[3], result=json.loads(args[4]))
        return run['id']

    async def model_decision(*args):
        assert 'model_output' not in state['diagnostics']
        if state['reclaim_during_call']:
            state.update(lease_token='new-owner', llm_calls=3)
            state['diagnostics']['model_output'] = {'parse_status': 'valid', 'attempt': 3}
        response = state['response']
        if isinstance(response, Exception):
            raise response
        return response

    async def fetchrow(*args):
        return {'id': 'one', 'status': state['status'], 'stage': state['stage']}

    async def legacy_finish(_pool, _run, status, **kwargs):
        state.update(status=status, stage=status)

    pool = SimpleNamespace(fetchval=AsyncMock(side_effect=fetchval), fetchrow=AsyncMock(side_effect=fetchrow))
    worker = SimpleNamespace(state=state, pool=pool, model=AsyncMock(side_effect=model_decision),
                             parse=Mock(), review=Mock(), submit=AsyncMock(),
                             finish=AsyncMock(side_effect=legacy_finish), release=AsyncMock())
    monkeypatch.setattr(bot_store, 'claim', AsyncMock(return_value=run))
    monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
    monkeypatch.setattr(bot_runner, 'model_budget', lambda _: {'can_call_model': True})
    monkeypatch.setattr(bot_runner, 'model_decision', worker.model)
    monkeypatch.setattr(bot_runner, 'parse_model_decision', worker.parse)
    monkeypatch.setattr(bot_runner, 'review_tactical', worker.review)
    monkeypatch.setattr(bot_runner, 'submit_targets', worker.submit)
    monkeypatch.setattr(bot_store, 'diagnose', AsyncMock())
    monkeypatch.setattr(bot_store, 'finish', worker.finish)
    monkeypatch.setattr(bot_store, 'release', worker.release)
    return worker


@pytest.mark.parametrize(('response', 'reason', 'expected_output', 'token_increment'), [
    (
        LLMEmptyResponseError('private-error: max_tokens', attempts=(
            LLMEmptyAttempt('max_tokens', 11, 4096, 4096), LLMEmptyAttempt('end_turn', 7, None, 8192),
        )), 'model_empty_response',
        {'provider_attempts': 2, 'finish_reason': 'end_turn', 'prompt_tokens': 7, 'completion_tokens': None,
         'recorded_prompt_tokens': 18, 'recorded_completion_tokens': 4096, 'at_token_limit': None,
         'parse_status': 'empty', 'truncation_source': None}, (18, None),
    ),
    (
        LLMEmptyResponseError('private-error', attempts=(LLMEmptyAttempt('max_tokens', 9, 8192, 8192),)),
        'output_truncated',
        {'provider_attempts': 1, 'finish_reason': 'max_tokens', 'prompt_tokens': 9, 'completion_tokens': 8192,
         'recorded_prompt_tokens': 9, 'recorded_completion_tokens': 8192, 'at_token_limit': True,
         'parse_status': 'truncated', 'truncation_source': 'provider'}, (9, 8192),
    ),
    (
        LLMEmptyResponseError('private-error', attempts=(LLMEmptyAttempt('end_turn', 8, 0, 8192),)),
        'model_empty_response',
        {'provider_attempts': 1, 'finish_reason': 'end_turn', 'prompt_tokens': 8, 'completion_tokens': 0,
         'recorded_prompt_tokens': 8, 'recorded_completion_tokens': 0, 'at_token_limit': False,
         'parse_status': 'empty', 'truncation_source': None}, (8, 0),
    ),
    (
        LLMResponse(' \n ', 'private-model', 0, 1, 'private-finish'), 'model_empty_response',
        {'provider_attempts': None, 'finish_reason': 'unknown', 'prompt_tokens': None, 'completion_tokens': 1,
         'recorded_prompt_tokens': None, 'recorded_completion_tokens': 1, 'at_token_limit': False,
         'parse_status': 'empty', 'truncation_source': None}, (None, 1),
    ),
    (
        LLMResponse('', 'private-model', 0, 8192), 'output_truncated',
        {'provider_attempts': None, 'finish_reason': 'unknown', 'prompt_tokens': None, 'completion_tokens': 8192,
         'recorded_prompt_tokens': None, 'recorded_completion_tokens': 8192, 'at_token_limit': True,
         'parse_status': 'truncated', 'truncation_source': 'token_limit_inferred'}, (None, 8192),
    ),
    (
        LLMResponse('', 'private-model', 0, 8192, 'end_turn'), 'model_empty_response',
        {'provider_attempts': None, 'finish_reason': 'end_turn', 'prompt_tokens': None, 'completion_tokens': 8192,
         'recorded_prompt_tokens': None, 'recorded_completion_tokens': 8192, 'at_token_limit': True,
         'parse_status': 'empty', 'truncation_source': None}, (None, 8192),
    ),
])
async def test_latest_blank_output_replaces_valid_research_without_order_or_retry(
        output_worker, response, reason, expected_output, token_increment):
    worker = output_worker
    worker.state['response'] = response

    assert (await bot_runner.step(worker.pool))['status'] == 'failed'

    worker.model.assert_awaited_once()
    worker.finish.assert_not_called()
    assert worker.pool.fetchval.await_count == 3  # Config read, reservation, atomic failure.
    assert worker.state['error'] == reason and worker.state['lease_token'] is None
    result = worker.state['result']
    assert result['outcome_reason'] == reason and result['actions'] == [] and 'decision' not in result
    assert result['holding_reviews']['AAA']['cycle_status'] == 'deferred'
    diagnostic = worker.state['diagnostics']['model_output']
    assert diagnostic == {**expected_output, 'attempt': 2, 'token_limit': 8192, 'fields': [],
                          'reasoning_tokens': None}
    assert 'private-' not in json.dumps({'result': result, 'diagnostics': diagnostic})
    assert worker.state['token_increment'] == token_increment
    first, second = worker.state['diagnostics']['stages']
    assert first['stage'] == 'deciding' and second['stage'] == 'researching'
    assert {'started_at', 'finished_at', 'duration_ms'} <= second.keys()
    for call in (worker.parse, worker.review, worker.submit, worker.release):
        call.assert_not_called()


async def test_timeout_after_reservation_does_not_retain_prior_valid_output(output_worker):
    worker = output_worker
    worker.state['response'] = TimeoutError('private-detail')
    assert (await bot_runner.step(worker.pool))['status'] == 'failed'
    assert worker.finish.call_args.kwargs['error'] == 'model_timeout'
    assert 'model_output' not in worker.state['diagnostics']
    assert worker.state['token_increment'] is None


async def test_blank_receipt_and_failure_survive_overflow_in_legacy_counters(output_worker):
    worker = output_worker
    worker.state['tokens'] = (2_147_483_645, 20)
    worker.state['response'] = LLMEmptyResponseError(attempts=(LLMEmptyAttempt('end_turn', 9, 3, 8192),))

    assert (await bot_runner.step(worker.pool))['status'] == 'failed'

    assert worker.state['tokens'] == (2_147_483_645, 23)
    assert worker.state['diagnostics']['model_output']['recorded_prompt_tokens'] == 9
    worker.finish.assert_not_called()


@pytest.mark.parametrize('lease_lost_at', ['reservation', 'receipt'])
async def test_lost_lease_cannot_clear_or_write_another_workers_output(output_worker, lease_lost_at):
    worker = output_worker
    worker.state['reservation_available'] = lease_lost_at != 'reservation'
    worker.state['reclaim_during_call'] = lease_lost_at == 'receipt'
    worker.state['response'] = LLMEmptyResponseError()
    assert (await bot_runner.step(worker.pool))['stage'] == 'lease_lost'
    assert worker.state['token_increment'] is None
    worker.finish.assert_not_called()
    if lease_lost_at == 'reservation':
        worker.model.assert_not_called()
        assert worker.state['diagnostics']['model_output']['parse_status'] == 'valid'
    else:
        worker.model.assert_awaited_once()
        assert worker.state['lease_token'] == 'new-owner' and worker.state['status'] == 'running'
        assert worker.state['diagnostics']['model_output'] == {'parse_status': 'valid', 'attempt': 3}


async def test_empty_receipt_is_persisted_exactly_once_by_the_active_lease(applied_db):
    db = await asyncpg.connect(applied_db)
    try:
        owner = await db.fetchval("INSERT INTO users(email) VALUES('receipt@example.test') RETURNING id")
        account = await db.fetchval("INSERT INTO sim_account(user_id,kind) VALUES($1,'bot') RETURNING id", owner)
        run = {'id': uuid4(), 'lease_token': uuid4(), 'stage': 'deciding', '_step_started_at': datetime.now(UTC)}
        await db.execute("""
            INSERT INTO sim_bot_run (id,account_id,trigger,trading_session,status,stage,lease_token,lease_until,
              expires_at,config_version,config_snapshot,diagnostics,llm_calls,prompt_tokens,completion_tokens)
            VALUES ($1,$2,'manual','2026-12-11','running','deciding',$3,now()+interval '1 min',
              now()+interval '2 min',1,'{}','{"stages":[{"stage":"researching"}],"model_output":{"parse_status":"valid"}}',
              2,100,80)
            """, run['id'], account, run['lease_token'])
        args = dict(attempt=2, error='model_empty_response', summary='No output', result={'actions': []},
                    model_output={'parse_status': 'empty'}, prompt_tokens=15, completion_tokens=None)
        finish = bot_store.finish_empty_output
        assert await finish(db, run | {'lease_token': uuid4()}, **args) is None
        assert await finish(db, run, **(args | {'attempt': 1})) is None
        assert await finish(db, run, **args) == run['id']
        assert await finish(db, run, **args) is None
        row = await db.fetchrow("SELECT * FROM sim_bot_run WHERE id=$1", run['id'])
        diag = json.loads(row['diagnostics'])
        assert (row['status'], row['lease_token'], row['error']) == ('failed', None, 'model_empty_response')
        assert (row['prompt_tokens'], row['completion_tokens']) == (115, 80)
        assert diag['model_output'] == {'parse_status': 'empty'}
        assert [event['stage'] for event in diag['stages']] == ['researching', 'deciding']
        assert not await db.fetchval("SELECT count(*) FROM sim_order WHERE account_id=$1", account)
    finally:
        await db.close()
