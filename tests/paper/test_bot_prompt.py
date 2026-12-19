import json

from alpha_agent.paper.bot_models import BotConfig, BotDecision
from alpha_agent.paper.bot_prompt import PROMPT_VERSION, SYSTEM, build_decision_messages


def test_prompt_extraction_preserves_approved_policy_and_wire_text():
    assert "For actions use only evidence_map" in SYSTEM
    assert "hold_evidence_ids" in SYSTEM
    assert PROMPT_VERSION == "bot-system-v4-20261219-cash-review"
    config = BotConfig(provider="kimi", model="kimi-for-coding")
    context = {"context_id": "fixture", "quotes": {}, "text": "示例"}
    messages = build_decision_messages(config, context, llm_calls=1)
    assert [m.role for m in messages] == ["system", "user"]
    assert messages[0].content == SYSTEM.format(schema=json.dumps(
        BotDecision.model_json_schema(), ensure_ascii=False, default=str, allow_nan=False, separators=(',', ':'),
    ))
    assert json.loads(messages[1].content) == {
        "strategy": config.model_dump(), "context": context, "remaining_research_rounds": 1,
    }
    assert config.provider == "kimi" and context == {"context_id": "fixture", "quotes": {}, "text": "示例"}


def test_replay_has_no_extra_research_allowance():
    messages = build_decision_messages(BotConfig(), {}, llm_calls=3)
    assert json.loads(messages[1].content)["remaining_research_rounds"] == 0


def test_cash_review_is_frozen_symmetric_and_cannot_authorize_a_trade():
    context = {'account': {'positions': [{'ticker': 'A', 'qty': 10}], 'cash': 900, 'available_cash': 700,
                           'reference_valuation': {'nav': 100000}, 'last_valid_valuation': {'nav': 1}},
               'quotes': {'A': {'quality': 'fresh', 'price': 10}},
               'open_orders': [{'side': 'buy', 'ticker': 'B'}],
               'evidence_ids': ['a'], 'evidence_map': {'a': {}}}
    for tactical in [False, True]:
        context['tactical'] = {'strategy': 'tactical5'} if tactical else None
        before = json.dumps(context)
        system, message = build_decision_messages(BotConfig(max_positions=3), context, llm_calls=1)
        assert 'Never force a trade' in system.content
        data = json.loads(message.content)['context']
        assert data['cash_review'] == dict(available_usd=700, available_pct=70, free_slots=1, round_trip_bps=30,
                                           cash_vs_spy_up_1pct_usd=-7, cash_vs_spy_down_1pct_usd=7)
        assert 'last_valid_valuation' not in data['account'] and 'reference_valuation' not in data['account']
        assert 'evidence_ids' not in data and data['evidence_map'] == context['evidence_map']
        assert json.dumps(context) == before
    context['quotes']['A']['quality'] = 'stale'
    message = build_decision_messages(BotConfig(), context, llm_calls=0)[1]
    assert json.loads(message.content)['context']['cash_review']['available_pct'] is None
