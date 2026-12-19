import base64
import json
import os
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import asyncpg
import httpx
import pytest

from alpha_agent.auth.crypto_box import encrypt
from alpha_agent.llm.base import LLMResponse, llm_retries_disabled
from alpha_agent.paper import bot_runner, bot_store, bot_valuation
from alpha_agent.paper.bot_models import BotConfig, DecisionParseError, parse_model_decision
from alpha_agent.paper.bot_prompt import build_decision_messages, decision_output_token_limit


TACTICAL = {'tactical': {'strategy': 'tactical5'}}
PACKET = {'context_id': 'frozen-run', 'decision': 'no_trade', 'summary': '候选证据不足，保持现金。',
          'no_trade_reason': 'keep_cash'}


@pytest.mark.parametrize(('provider', 'model', 'base', 'tactical', 'policy'), [
    ('kimi', '', None, False, 'direct'),
    ('kimi', 'kimi-for-coding', 'https://api.kimi.com/coding/v1/', True, 'direct'),
    ('openai', 'kimi-for-coding', 'https://api.kimi.com/coding/v1', True, 'direct'),
    ('kimi', 'kimi-for-coding', 'https://api.kimi.ai/coding/v1', False, 'direct'),
    ('kimi', 'k3.1-pro', None, False, 'low'),
    ('openai', 'k3.1-pro', 'https://api.kimi.com/coding/v1', False, 'low'),
    ('openai', 'k3.1-pro', 'https://api.kimi.com/coding/v1', True, None),
    ('kimi', 'k3.1-pro', 'https://api.kimi.com.example/coding/v1', False, None),
    ('kimi', 'k3.1-pro', 'https://proxy.example/v1', False, None),
    ('kimi', 'other-model', None, False, None),
    ('kimi', 'kimi-for-coding', 'https://api.kimi.com.example/coding/v1', True, None),
    ('kimi', 'kimi-for-coding', 'https://proxy.example/v1', True, None),
])
async def test_kimi_paper_decision_reserves_output_only_for_supported_routes(
        monkeypatch, provider, model, base, tactical, policy):
    sent = []

    async def post(client, request, **kwargs):
        sent.append(json.loads(request.content))
        return httpx.Response(200, request=request, json={
            'model': sent[-1]['model'], 'stop_reason': 'end_turn',
            'content': [{'type': 'text', 'text': json.dumps(PACKET)}],
            'usage': {'input_tokens': 100, 'output_tokens': 53},
        })

    monkeypatch.setattr(httpx.AsyncClient, 'send', post)
    config = BotConfig(provider=provider, model=model)
    client = bot_runner._build_byok_client(provider, 'not-a-real-key', base, model)
    try:
        answer = await bot_runner.request_model_decision(client, config, TACTICAL if tactical else {}, llm_calls=0)
        limit = 8192 if tactical or policy == 'low' else 4096
        decision = parse_model_decision(answer, 'frozen-run', token_limit=limit, tactical=tactical)
        assert decision.no_trade_reason == 'keep_cash' and not decision.actions
        assert len(sent) == 1
        assert sent[0]['model'] == (model or 'kimi-for-coding')
        assert sent[0]['max_tokens'] == answer.output_token_limit == limit
        assert sent[0].get('thinking') == ({'type': 'disabled'} if policy == 'direct' else None)
        assert sent[0].get('output_config') == ({'effort': 'low'} if policy == 'low' else None)
        assert 'reasoning_effort' not in sent[0]
        await client.chat([], max_tokens=4096)
        assert not {'thinking', 'output_config'} & sent[1].keys()  # No policy leak to shared BYOK.
    finally:
        await client.close()


@pytest.mark.parametrize(('strategy', 'source', 'limit', 'provider', 'model'), [
    ('standard', 'user', 4096, 'kimi', 'kimi-for-coding'),
    ('tactical5', 'account', 8192, 'kimi', 'kimi-for-coding'),
    ('standard', 'user', 8192, 'openai', 'k3.1-pro'),
])
async def test_kimi_worker_blank_then_next_slot_recovers(
        applied_db, monkeypatch, strategy, source, limit, provider, model):
    """Real worker, encrypted test BYOK and Postgres. Only the external calls are stubbed."""
    master = base64.b64encode(os.urandom(32))
    monkeypatch.setenv('BYOK_MASTER_KEY', master.decode())
    ciphertext, nonce = encrypt('test-only', master)
    monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
    monkeypatch.setattr(bot_valuation, 'refresh_marks', AsyncMock(return_value={'valuation_quality': 'cash_only'}))
    calls = []

    async def send(_client, request, **kwargs):
        payload = json.loads(request.content)
        assert payload['model'] == model
        if model == 'k3.1-pro':
            assert 'thinking' not in payload and payload['output_config'] == {'effort': 'low'}
        else:
            assert payload['thinking'] == {'type': 'disabled'}
        assert request.headers['x-api-key'] == 'test-only'
        calls.append(payload['max_tokens'])
        content = ([{'type': 'thinking', 'thinking': 'never-persist'}] if blank else
                   [{'type': 'text', 'text': json.dumps(PACKET | {'context_id': str(run_id)})}])
        return httpx.Response(200, request=request, json={
            'content': content, 'stop_reason': 'max_tokens' if blank else 'end_turn',
            'usage': {'input_tokens': 100, 'output_tokens': limit if blank else 64},
        })

    monkeypatch.setattr(httpx.AsyncClient, 'send', send)
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=1) as db:
        user = await db.fetchval("INSERT INTO users(email) VALUES ('paper@local.invalid') RETURNING id")
        account = await db.fetchval("INSERT INTO sim_account(user_id,kind,strategy) VALUES($1,'bot',$2) RETURNING id",
                                    user, strategy)
        await db.execute("INSERT INTO sim_bot_config(account_id) VALUES ($1)", account)
        if source == 'account':
            await db.execute("INSERT INTO sim_bot_credential(account_id,provider,ciphertext,nonce,last4) "
                             "VALUES($1,'kimi',$2,$3,'only')", account, ciphertext, nonce)
        else:
            # The bot can pin a different model on the same shared credential.
            await db.execute("INSERT INTO user_byok(user_id,provider,ciphertext,nonce,last4,model,base_url) "
                             "VALUES($1,$2,$3,$4,'only','kimi-for-coding',$5)", user, provider, ciphertext, nonce,
                             'https://api.kimi.com/coding/v1' if provider == 'openai' else None)
        config = BotConfig(provider=provider, model=model, credential_source=source).model_dump_json()
        for trigger, blank in [('open_after', True), ('close_before', False)]:
            run_id = uuid4()
            context = {'context_id': str(run_id), 'created_at': datetime.now(UTC).isoformat(),
                       'market': {'session_date': '2026-12-14'}, 'account': {'reset_count': 0},
                       'holding_research': {}, 'instruments': []}
            if strategy == 'tactical5':
                context['tactical'] = {
                    'strategy': strategy, 'cycle_length': 5, 'screen_count': 0, 'top50_complete': False,
                    'detailed_alternatives': [], 'configured_round_trip_fee_bps': 20,
                    'configured_round_trip_slippage_bps': 10, 'historical_net_5_session_edge': {},
                    'historical_edge_status': 'insufficient',
                }
            await db.execute("""
                INSERT INTO sim_bot_run(id,account_id,trigger,trading_session,stage,expires_at,
                                        config_version,config_snapshot,context)
                VALUES($1,$2,$3,'2026-12-14','deciding',now()+interval '12 min',1,$4::jsonb,$5::jsonb)
                """, run_id, account, trigger, config, json.dumps(context))
            step = await bot_runner.step(db, run_id)
            if not blank:
                assert step['stage'] == 'valuing'
                step = await bot_runner.step(db, run_id)
            assert step['status'] == ('failed' if blank else 'no_trade')
            row = await db.fetchrow('SELECT * FROM sim_bot_run WHERE id=$1', run_id)
            run = bot_store.public_run(row)
            assert run['error'] == ('output_truncated' if blank else None)
            assert run['llm_calls'] == 1 and run['completion_tokens'] == (limit if blank else 64)
            output = run['result']['diagnostics']['model_output']
            assert output['parse_status'] == ('truncated' if blank else 'valid')
            assert output['finish_reason'] == ('max_tokens' if blank else 'end_turn')
            assert 'never-persist' not in str(row)
            assert not (await bot_runner.step(db, run_id))['processed']
            assert not llm_retries_disabled.get()
        assert calls == [limit, limit]
        assert await db.fetchval('SELECT count(*) FROM sim_order WHERE account_id=$1', account) == 0


@pytest.mark.parametrize(('tactical', 'provider', 'model', 'base', 'expected_effort'), [
    (True, 'openai', 'gpt-6.1-sol', None, {'reasoning_effort': 'low'}),
    (True, 'openai', 'gpt-6.1-sol', 'https://api.openai.com/v1/', {'reasoning_effort': 'low'}),
    (True, 'openai', 'gpt-6.1-sol', 'https://custom.example/v1', {}),
    (True, 'openai', 'kimi-for-coding', 'https://api.kimi.com/coding/v1', {}),
    (True, 'kimi', 'custom-model', 'https://custom.example/v1', {}),
    (False, 'openai', 'gpt-6.1-sol', None, {}),
])
async def test_output_budget_and_effort_do_not_change_byok_routing(
        monkeypatch, tactical, provider, model, base, expected_effort):
    response = LLMResponse(json.dumps(PACKET), model, 100, 200, 'stop')

    async def chat(messages, *, temperature, max_tokens):
        assert llm_retries_disabled.get() == tactical
        assert max_tokens == (8192 if tactical else 4096)
        return response

    client = SimpleNamespace(chat=AsyncMock(side_effect=chat), close=AsyncMock())
    factory = Mock(return_value=client)
    monkeypatch.setattr(bot_runner, '_build_byok_client', factory)
    monkeypatch.setattr(bot_runner, 'decrypt', lambda *_: 'test-key')
    monkeypatch.setattr(bot_store, 'credential', AsyncMock(return_value={
        'ciphertext': b'test', 'nonce': b'nonce', 'base_url': base,
    }))
    monkeypatch.setenv('BYOK_MASTER_KEY', 'test-master')
    pool = SimpleNamespace(fetchval=AsyncMock(return_value=1), execute=AsyncMock())
    config = BotConfig(provider=provider, model=model, credential_source='account')
    result = await bot_runner.model_decision(pool, {'account_id': 5, 'llm_calls': 0},
                                             TACTICAL if tactical else {}, config)
    assert result == response
    factory.assert_called_once_with(provider, 'test-key', base, model, **expected_effort)
    client.chat.assert_awaited_once()
    client.close.assert_awaited_once()
    assert not llm_retries_disabled.get()
    assert 'UPDATE sim_bot_credential SET last_used_at' in pool.execute.call_args.args[0]


def test_tactical_opening_and_review_prompt_distinguishes_cash_and_historical_edge():
    config = BotConfig(horizon_sessions=27)
    tactical = build_decision_messages(config, TACTICAL, llm_calls=0)
    standard = build_decision_messages(config, {}, llm_calls=0)
    assert json.loads(tactical[1].content)['strategy']['horizon_sessions'] == 5
    assert json.loads(standard[1].content)['strategy']['horizon_sessions'] == 27
    for instruction in ('EMPTY BOOK', 'compare the strongest eligible', 'staying in cash',
                        'tactical.historical_net_5_session_edge', 'tactical.comparisons', 'n>=10',
                        'candidate_reasons', 'positive value never compels a trade'):
        assert instruction in tactical[0].content
        assert instruction not in standard[0].content
    assert 'single compact JSON' in standard[0].content
    assert '4096-token budget' not in standard[0].content


@pytest.mark.parametrize(('patch', 'kind'), [
    ({'candidate_reasons': {f'T{i}': '观察' for i in range(9)}}, 'schema_mismatch'),
    ({'candidate_reasons': {'AAPL': '长' * 61}}, 'schema_mismatch'),
    ({'candidate_reasons': {'aapl': '观察'}}, 'schema_mismatch'),
    ({'holding_decisions': [{'ticker': 'MSFT', 'decision': 'defer', 'reason': '长' * 61}]}, 'schema_mismatch'),
])
def test_tactical_explanations_have_small_schema_bounds(patch, kind):
    response = LLMResponse(json.dumps(PACKET | patch), 'm', 0, 1, 'stop')
    with pytest.raises(DecisionParseError) as error:
        parse_model_decision(response, 'frozen-run', token_limit=8192, tactical=True)
    assert error.value.kind == kind


@pytest.mark.parametrize('reason', ['tool_use', 'pause_turn', 'content_filter', 'refusal'])
def test_standard_bot_rejects_a_parseable_but_unfinished_response(reason):
    response = LLMResponse(json.dumps(PACKET), 'm', 100, 100, reason)
    with pytest.raises(DecisionParseError, match='provider_output_incomplete'):
        parse_model_decision(response, 'frozen-run', token_limit=4096)


def test_standard_bot_rejects_inferred_truncation_even_when_json_parses():
    response = LLMResponse(json.dumps(PACKET), 'k3.1-pro', 100, 8192, None)
    with pytest.raises(DecisionParseError, match='truncated'):
        parse_model_decision(response, 'frozen-run', token_limit=8192)


def test_complete_tactical_json_after_old_limit_accepts_short_explanations():
    packet = PACKET | {'candidate_reasons': {'AAPL': '新证据不足'},
                       'holding_decisions': [{'ticker': 'MSFT', 'decision': 'defer', 'reason': '报价过期'}]}
    response = LLMResponse(json.dumps(packet), 'm', 1000, 5000, 'stop', reasoning_tokens=4800)
    decision = parse_model_decision(response, 'frozen-run', token_limit=8192, tactical=True)
    assert decision.candidate_reasons == {'AAPL': '新证据不足'}
    assert decision.holding_decisions[0].reason == '报价过期'


@pytest.mark.parametrize(('reason', 'content', 'tokens', 'kind'), [
    ('max_tokens', json.dumps(PACKET), 8192, 'truncated'),
    ('length', '{"context_id":', 8192, 'truncated'),
    (None, '{"context_id":', 8192, 'truncated'),
    ('tool_use', json.dumps(PACKET), 100, 'provider_output_incomplete'),
    ('stop', '```json\n' + json.dumps(PACKET), 100, 'invalid_json'),
    ('stop', '{"context_id":', 100, 'invalid_json'),
])
async def test_tactical_worker_rejects_incomplete_output_without_review_or_retry(monkeypatch, reason, content, tokens, kind):
    run = {'id': 'frozen-run', 'account_id': 1, 'stage': 'deciding', 'config_version': 1,
           'config_snapshot': BotConfig().model_dump(), 'context': TACTICAL, 'lease_token': 'lease',
           'expires_at': datetime.now(UTC) + timedelta(minutes=10), 'llm_calls': 0}
    monkeypatch.setattr(bot_store, 'claim', AsyncMock(return_value=run))
    monkeypatch.setattr(bot_runner, 'market_session', lambda: {'is_open': True})
    monkeypatch.setattr(bot_runner, 'model_budget', lambda _: {'can_call_model': True})
    model = AsyncMock(return_value=LLMResponse(content, 'm', 10, tokens, reason, reasoning_tokens=42))
    finish, diagnose, submit, review = AsyncMock(), AsyncMock(), AsyncMock(), Mock()
    monkeypatch.setattr(bot_runner, 'model_decision', model)
    monkeypatch.setattr(bot_runner, 'submit_targets', submit)
    monkeypatch.setattr(bot_runner, 'review_tactical', review)
    monkeypatch.setattr(bot_store, 'finish', finish)
    monkeypatch.setattr(bot_store, 'diagnose', diagnose)
    pool = SimpleNamespace(fetchval=AsyncMock(return_value=1),
                           fetchrow=AsyncMock(return_value={'id': run['id'], 'status': 'failed', 'stage': 'failed'}))
    assert (await bot_runner.step(pool))['status'] == 'failed'
    model.assert_awaited_once()
    review.assert_not_called()
    submit.assert_not_called()
    assert finish.call_args.kwargs['error'] == ('output_truncated' if kind == 'truncated' else 'invalid_output')
    output = diagnose.call_args.args[2]['model_output']
    assert output['token_limit'] == decision_output_token_limit(tactical=True) == 8192
    assert output['reasoning_tokens'] == 42 and output['parse_status'] == kind
    assert content not in json.dumps(output)
