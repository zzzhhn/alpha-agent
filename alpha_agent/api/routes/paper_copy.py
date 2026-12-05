"""Private owner-controlled simulated copy trading."""
from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query, Response

from alpha_agent.api.dependencies import get_db_pool
from alpha_agent.auth.dependencies import require_user
from alpha_agent.paper import copy_store as store

router = APIRouter(tags=['paper-copy'])
BASE = '/api/paper/accounts/{account_id}/copy'
OwnerAccountId = Annotated[int, Path(gt=0, le=2**63-1)]


@router.get(BASE)
async def get_copy(account_id: OwnerAccountId, response: Response, user_id: int = Depends(require_user)):
    response.headers['Cache-Control'] = 'private, no-store'
    return await store.read_state(await get_db_pool(), user_id, account_id)


@router.post(BASE, status_code=201)
async def start_copy(account_id: OwnerAccountId, body: store.Start, user_id: int = Depends(require_user)):
    return await store.start(await get_db_pool(), user_id, account_id, body)


@router.patch(BASE)
async def update_copy(account_id: OwnerAccountId, body: store.Update, user_id: int = Depends(require_user)):
    return await store.update(await get_db_pool(), user_id, account_id, body)


@router.delete(BASE)
async def stop_copy(account_id: OwnerAccountId, user_id: int = Depends(require_user)):
    return await store.stop(await get_db_pool(), user_id, account_id)


@router.post(BASE + '/preview')
async def preview_copy(account_id: OwnerAccountId, body: store.Preview, response: Response, user_id: int = Depends(require_user)):
    response.headers['Cache-Control'] = 'private, no-store'
    return await store.preview(await get_db_pool(), user_id, account_id, body)


@router.post(BASE + '/realign', status_code=202)
async def realign_copy(account_id: OwnerAccountId, body: store.Confirm, user_id: int = Depends(require_user)):
    return await store.realign(await get_db_pool(), user_id, account_id, body.preview_token)


@router.get(BASE + '/events')
async def copy_events(account_id: OwnerAccountId, response: Response, limit: int = Query(20, ge=1, le=50),
                      before_id: int | None = Query(None, ge=1, le=2**63-1), user_id: int = Depends(require_user)):
    response.headers['Cache-Control'] = 'private, no-store'
    return await store.read_events(await get_db_pool(), user_id, account_id, limit, before_id)
