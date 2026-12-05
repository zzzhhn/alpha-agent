import asyncio
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException

from alpha_agent.api.routes.paper import AccountUpdate, CreateBotAccountRequest
from alpha_agent.paper.accounts import change_account, create_account, resolve_account


async def test_concurrent_slots_retries_and_default_promotion(applied_db):
    async with asyncpg.create_pool(applied_db, min_size=1, max_size=4) as db:
        uid = await db.fetchval("INSERT INTO users(email) VALUES('slots@test.invalid') RETURNING id")
        for kind in ('human', 'bot'):
            bodies = [CreateBotAccountRequest(kind=kind, request_id=uuid4(), name=str(i), initial_cash=1000)
                      for i in range(6)]
            rows = await asyncio.gather(*(create_account(db, uid, b) for b in bodies), return_exceptions=True)
            assert sorted(r['slot'] for r in rows if isinstance(r, dict)) == [1,2,3,4,5]
            assert [r.status_code for r in rows if isinstance(r, HTTPException)] == [409]
            first = next(r for r in rows if isinstance(r, dict) and r['is_default'])
            assert (await create_account(db, uid, bodies[int(first['name'])]))['id'] == first['id']
            with pytest.raises(HTTPException) as exc:
                await resolve_account(db, uid+1, first['id'])
            assert exc.value.status_code == 404
            await change_account(db, uid, first['id'], AccountUpdate(archive=True))
            if kind == 'human':
                assert (await resolve_account(db, uid))['slot'] == 2
            rejected = next(body for body, r in zip(bodies, rows) if isinstance(r, HTTPException))
            assert (await create_account(db, uid, rejected))['slot'] == 1
