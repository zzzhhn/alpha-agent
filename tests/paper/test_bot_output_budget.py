import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from alpha_agent.llm.base import LLMResponse, llm_retries_disabled
from alpha_agent.paper import bot_runner, bot_store
from alpha_agent.paper.bot_models import BotConfig, DecisionParseError, parse_model_decision
from alpha_agent.paper.bot_prompt import build_decision_messages, decision_output_token_limit


TACTICAL = {'tactical': {'strategy': 'tactical5'}}
PACKET = {'context_id': 'frozen-run', 'decision': 'no_trade', 'summary': '候选证据不足，保持现金。',
          'no_trade_reason': 'keep_cash'}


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
    assert '4096-token budget' in standard[0].content and '4096-token budget' not in tactical[0].content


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
