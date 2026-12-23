from alpha_agent.api.routes import paper_bot, picks
from alpha_agent.auth.dependencies import require_user


def test_private_study_requires_auth_and_public_empty_evidence_can_be_cached(client_with_db):
    client = client_with_db
    path = '/api/paper/accounts/5/bot/shadow/allocation'
    assert client.get(path).status_code == 401
    response = client.get('/api/picks/top50-study')
    assert response.status_code == 200
    assert response.json()['periods'] == [] and response.json()['no_publication'] == 62
    assert response.headers['cache-control'] == 'public, s-maxage=600, stale-while-revalidate=1800'
    assert not any(k in response.text for k in ['account_id', 'instructions', 'provider'])


def test_private_result_is_no_store_and_owner_is_taken_from_auth(client_with_db, monkeypatch):
    from alpha_agent.paper import shadow_allocation_store as store
    from unittest.mock import AsyncMock

    client = client_with_db
    client.app.dependency_overrides[require_user] = lambda: 3
    monkeypatch.setattr(paper_bot, 'get_db_pool', AsyncMock(return_value='pool'))
    mock = AsyncMock(return_value=dict(start='2026-12-01', through='2026-12-22', last_close='2026-12-22',
                                     observations=[], groups=[]))
    monkeypatch.setattr(store, 'read_allocation', mock)
    response = client.get('/api/paper/accounts/7/bot/shadow/allocation?user_id=20')
    mock.assert_awaited_once_with('pool', 3, 7)
    assert response.status_code == 200 and response.headers['cache-control'] == 'private, no-store'
    assert not hasattr(picks, 'read_allocation')
