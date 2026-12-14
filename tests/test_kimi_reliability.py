from __future__ import annotations

from unittest.mock import AsyncMock

import httpx
import pytest

from alpha_agent.core.exceptions import LLMEmptyAttempt, LLMEmptyResponseError
from alpha_agent.llm._legacy.kimi import KimiClient
from alpha_agent.llm.base import Message


def _response(content: list[dict], *, output_tokens: int, stop: str = "end_turn"):
    return httpx.Response(
        200,
        request=httpx.Request("POST", "https://api.kimi.com/coding/v1/messages"),
        json={
            "model": "kimi-for-coding",
            "content": content,
            "stop_reason": stop,
            "usage": {"input_tokens": 8, "output_tokens": output_tokens},
        },
    )


@pytest.mark.asyncio
async def test_kimi_retries_empty_reasoning_budget_with_more_room() -> None:
    client = KimiClient(api_key="test-only")
    fake = AsyncMock()
    fake.post = AsyncMock(side_effect=[
        _response([], output_tokens=4096, stop="max_tokens"),
        _response([{"type": "text", "text": "OK"}], output_tokens=4300),
    ])
    fake.aclose = AsyncMock()
    await client._client.aclose()
    client._client = fake

    result = await client.chat([Message(role="user", content="test")], max_tokens=128)

    assert result.content == "OK"
    assert [call.kwargs["json"]["max_tokens"] for call in fake.post.call_args_list] == [4096, 8192]


@pytest.mark.asyncio
async def test_kimi_empty_after_retry_is_an_explicit_failure() -> None:
    client = KimiClient(api_key="test-only")
    fake = AsyncMock()
    fake.post = AsyncMock(side_effect=[
        _response([], output_tokens=4096, stop="max_tokens"),
        _response([], output_tokens=8192, stop="max_tokens"),
    ])
    fake.aclose = AsyncMock()
    await client._client.aclose()
    client._client = fake

    with pytest.raises(LLMEmptyResponseError) as exc:
        await client.chat([Message(role="user", content="test")], max_tokens=128)
    assert exc.value.attempts == (
        LLMEmptyAttempt('max_tokens', 8, 4096, 4096),
        LLMEmptyAttempt('max_tokens', 8, 8192, 8192),
    )


async def test_kimi_empty_receipt_keeps_explicit_zero_but_excludes_untrusted_fields(caplog):
    client = KimiClient(api_key="test-only")
    await client.close()
    client._client = AsyncMock()
    client._client.post.return_value = httpx.Response(
        200, request=httpx.Request("POST", "https://api.kimi.com/coding/v1/messages"), json={
            'model': 'private-model-id', 'stop_reason': 'private-finish-detail',
            'content': [{'type': 'thinking', 'thinking': 'private-reasoning'},
                        {'type': 'text', 'text': '   '}],
            'usage': {'output_tokens': 0},
        },
    )

    with pytest.raises(LLMEmptyResponseError) as exc:
        await client.chat([Message('user', 'private-prompt')], max_tokens=8192)

    assert exc.value.attempts == (LLMEmptyAttempt(completion_tokens=0, token_limit=8192),)
    assert 'private-' not in str(exc.value) + repr(exc.value.attempts) + caplog.text
    client._client.post.assert_awaited_once()


async def test_kimi_nullable_usage_does_not_discard_a_complete_response(monkeypatch):
    async def send(_client, request, **kwargs):
        return httpx.Response(200, request=request, json={
            'content': [{'type': 'text', 'text': 'OK'}], 'stop_reason': 'end_turn',
            'usage': {'input_tokens': None, 'output_tokens': None},
        })

    monkeypatch.setattr(httpx.AsyncClient, 'send', send)
    client = KimiClient('test-only')
    try:
        result = await client.chat([Message(role='user', content='test')])
        assert (result.content, result.prompt_tokens, result.completion_tokens) == ('OK', 0, 0)
    finally:
        await client.close()


async def test_kimi_preserves_truncation_without_retrying_visible_output():
    client = KimiClient(api_key="test-only")
    await client._client.aclose()
    client._client = AsyncMock()
    client._client.post.return_value = _response(
        [{"type": "text", "text": '{"decision":'}], output_tokens=4096, stop="max_tokens")
    result = await client.chat([Message('user', 'test')])
    assert result.finish_reason == 'max_tokens'
    assert result.completion_tokens == 4096
    client._client.post.assert_awaited_once()


async def test_queued_worker_does_not_retry_empty_kimi_response():
    from alpha_agent.llm.base import llm_retries_disabled

    client = KimiClient(api_key="test-only")
    await client.close()
    client._client = AsyncMock()
    client._client.post.return_value = _response([], output_tokens=4096, stop="max_tokens")
    token = llm_retries_disabled.set(True)
    try:
        with pytest.raises(LLMEmptyResponseError, match="without user-visible text"):
            await client.chat([Message(role="user", content="test")], max_tokens=128)
    finally:
        llm_retries_disabled.reset(token)
        await client.close()
    client._client.post.assert_awaited_once()
