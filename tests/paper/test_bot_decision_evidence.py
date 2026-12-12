"""Frozen bot evidence stays distinct from shadow observations and model delivery."""
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

from fastapi import HTTPException
import pytest

from alpha_agent.paper import decision_evidence as evidence


NOW = datetime(2026, 12, 11, 20, tzinfo=UTC)


def official(number):
    return {'id': f'official_event:{number}', 'source': 'official_event',
            'detail': 'Raw official event detail must not be returned'}


def test_frozen_ids_have_proven_tickers_and_only_matching_decision_citations():
    context = {
        'holding_research': {'ABC': {'evidence': [official(41), official(43), official(45)]}},
        'recommendations': [
            {'ticker': 'ABC', 'recent_observations': [official(41)]},
            {'ticker': 'XYZ', 'recent_observations': [official(41), official(42), official('raw')]},
            {'ticker': 'ZZZ', 'recent_observations': [official(46) | {'source': 'company_news'}]},
        ],
        'instruments': [{'instrument_id': 1, 'ticker': 'ABC'},
                        {'instrument_id': 2, 'ticker': 'XYZ'}],
    }
    result = {'decision': {
        'holding_decisions': [{'ticker': 'ABC', 'evidence_ids': ['official_event:41']}],
        'actions': [{'type': 'set_target_weight', 'instrument_id': 2,
                     'evidence_ids': ['official_event:42', 'official_event:43', 'official_event:77']}],
    }, 'actions': [{'evidence_ids': ['official_event:45']}]}
    assert evidence.frozen_official_events(context, result) == [
        {'id': 'official_event:41', 'tickers': ['ABC', 'XYZ'], 'cited_in_recorded_decision': True},
        {'id': 'official_event:42', 'tickers': ['XYZ'], 'cited_in_recorded_decision': True},
        {'id': 'official_event:43', 'tickers': ['ABC'], 'cited_in_recorded_decision': False},
        {'id': 'official_event:45', 'tickers': ['ABC'], 'cited_in_recorded_decision': False},
    ]


async def test_frozen_input_without_a_persisted_decision_is_not_a_delivery_receipt(monkeypatch):
    run_id = uuid4()
    context = {
        'created_at': NOW.isoformat(),
        'evidence_ids': ['official:7', 'rating:8'],
        'holding_research': {'ABC': {'evidence': [official(41)]}},
        'instruments': [{'instrument_id': 1, 'ticker': 'ABC'}],
        'previous_research_request': {'tickers': ['ABC']},
    }
    pool = AsyncMock()
    pool.fetchrow.return_value = {'context': context, 'result': {}}
    pool.fetch.return_value = [{'ticker': 'ABC', 'title': 'Shadow only', 'first_seen_at': NOW}]
    owner = AsyncMock()
    monkeypatch.setattr(evidence, 'bot_account', owner)

    result = await evidence.decision_evidence(pool, 12, 39, run_id)

    owner.assert_awaited_once_with(pool, 12, 39)
    assert pool.fetchrow.await_args.args[1:] == (run_id, 39)
    assert pool.fetch.await_args.args[1:] == (['ABC'], NOW - timedelta(days=2), NOW)
    assert result['context_available'] and result['frozen_context_includes_expansion']
    assert result['frozen_official_events'] == [
        {'id': 'official_event:41', 'tickers': ['ABC'], 'cited_in_recorded_decision': None},
    ]
    assert result['seen_event_ids'] == ['official:7']  # Compatibility only, not a receipt.
    assert result['shadow_events_known_by_then'] == pool.fetch.return_value


@pytest.mark.parametrize('context,status,events,expansion', [
    ({}, False, None, None),
    ({'created_at': 'unknown'}, False, None, None),
    ({'created_at': NOW.isoformat()}, True, [], False),
])
async def test_unavailable_snapshot_is_not_an_empty_frozen_event_list(monkeypatch, context, status,
                                                                       events, expansion):
    pool = AsyncMock()
    pool.fetchrow.return_value = {'context': context, 'result': {}}
    pool.fetch.return_value = []
    monkeypatch.setattr(evidence, 'bot_account', AsyncMock())

    result = await evidence.decision_evidence(pool, 12, 39, uuid4())

    assert result['context_available'] is status
    assert result['frozen_official_events'] == events
    assert result['frozen_context_includes_expansion'] is expansion
    assert pool.fetch.await_count == int(status)


async def test_event_evidence_checks_owner_before_reading_context(monkeypatch):
    pool = AsyncMock()
    monkeypatch.setattr(evidence, 'bot_account', AsyncMock(side_effect=HTTPException(404)))

    with pytest.raises(HTTPException) as exc:
        await evidence.decision_evidence(pool, 12, 39, uuid4())

    assert exc.value.status_code == 404
    pool.fetchrow.assert_not_awaited()
    pool.fetch.assert_not_awaited()
