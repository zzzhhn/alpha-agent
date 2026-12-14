"""Shared exception types."""

from dataclasses import dataclass


_SAFE_FINISH_REASONS = (
    'end_turn', 'stop', 'stop_sequence', 'length', 'max_tokens',
    'tool_calls', 'tool_use', 'function_call', 'content_filter', 'refusal', 'pause_turn',
)


class ProviderUnavailableError(RuntimeError):
    """LLM provider health check failed at startup."""


@dataclass(frozen=True)
class LLMEmptyAttempt:
    """Safe metadata for a completed blank response; None is not reported."""

    finish_reason: str | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    token_limit: int | None = None
    reasoning_tokens: int | None = None

    def __post_init__(self) -> None:
        if type(self.finish_reason) is not str or self.finish_reason not in _SAFE_FINISH_REASONS:
            object.__setattr__(self, 'finish_reason', None)
        for field in ('prompt_tokens', 'completion_tokens', 'token_limit', 'reasoning_tokens'):
            value = getattr(self, field)
            if type(value) is not int or not 0 <= value <= 2_147_483_647:
                object.__setattr__(self, field, None)


class LLMEmptyResponseError(RuntimeError):
    """The provider completed a request without user-visible text."""

    def __init__(self, message: str = 'Provider completed without user-visible text', *,
                 attempts: tuple[LLMEmptyAttempt, ...] = ()) -> None:
        super().__init__(message)
        self.attempts = attempts


class FactorValidationError(ValueError):
    """FactorSpec failed Pydantic/AST/smoke-test validation."""


class DataIntegrityError(RuntimeError):
    """Panel data violates expected invariants (e.g., non-trading-day dates)."""
