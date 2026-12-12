"""Daily scenario data is never persisted as a plan, fill or forecast."""
from datetime import UTC, date, datetime
from unittest.mock import AsyncMock

import httpx

from alpha_agent.api.plan_stress import stress_history
from alpha_agent.auth.dependencies import require_user


async def test_sixty_matched_moves_no_gap_crossing_or_mixed_split_vintage():
    pool = AsyncMock()

    async def fetch(sql, names, days):
        assert len(days) == 61 and 'PARA' not in names
        assert 'daily_prices' in sql and 'ANY' in sql and 'user_' not in sql
        return [
            {'ticker': name, 'date': d,
             'close': 50 if name == 'SEAM' and i > 2 else float('inf') if name == 'BAD' and i == 5 else 100 + i}
            for i, d in enumerate(days) for name in names
            if name != 'NOQUOTE' and (name, i) not in {('GAP', 2), ('LATE', 60)}
        ]

    pool.fetch.side_effect = fetch
    symbols = ['SPY', 'GAP', 'BAD', 'OK', 'OK', 'LATE', 'SEAM', 'NOQUOTE', 'PARA']
    early = await stress_history(pool, symbols, datetime(2026, 11, 27, 17, 59, tzinfo=UTC))
    assert early['dates'][-1] == date(2026, 11, 25)
    assert len(early['dates']) == len(early['moves_pct']['OK']) == 60
    assert set(early['moves_pct']) == {'OK', 'SPY', 'SEAM'}
    assert {t: g['reason'] for t, g in early['gaps'].items()} == {
        'LATE': 'latest', 'NOQUOTE': 'not_covered', 'PARA': 'identity',
        'GAP': 'incomplete', 'BAD': 'incomplete',
    }
    assert early['gaps']['GAP']['count'] == 1 and early['jumps'][0]['move_pct'] < -50
    assert early['jumps'][0]['move_pct'] == early['moves_pct']['SEAM'][2]
    pool.fetch.assert_awaited_once()
    latest = await stress_history(pool, symbols, datetime(2026, 11, 27, 18, 1, tzinfo=UTC))
    assert latest['dates'][-1] == date(2026, 11, 27)


async def test_stress_is_authenticated_ticker_only_and_bound_to_one_read(client_with_db):
    app = client_with_db.app
    url = '/api/user/investment/stress'
    payload = {'tickers': ['XYZ']}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        assert (await client.post(url, json=payload)).status_code == 401
        app.dependency_overrides[require_user] = lambda: 11
        try:
            for invalid in [{'tickers': ['ABC'] * 201}, {'tickers': ['A?']}, payload | {'weights': [2]}]:
                assert (await client.post(url, json=invalid)).status_code == 422
            r = await client.post(url, json=payload)
            assert r.status_code == 200 and 'no-store' in r.headers['cache-control']
            assert r.json()['gaps']['XYZ']['reason'] == 'not_covered'
            assert (await client.get('/api/user/investment/profile')).json() == {'profile': None}
        finally:
            app.dependency_overrides.pop(require_user)
