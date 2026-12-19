"""Read-side classifications. Neither a proposed target nor a worker status is a fill."""
from __future__ import annotations


def run_outcome(run: dict) -> str:
    status = run.get('status')
    result = run.get('result') or {}
    decision = result.get('decision') or {}
    reason = result.get('outcome_reason') or decision.get('no_trade_reason')
    orders = run.get('order_summary') or {}
    if status in ('queued', 'running'):
        return status
    if status == 'failed':
        if orders.get('filled'):
            return 'failed_after_fill'
        if (run.get('error') == 'LLMEmptyResponseError' or
                reason in ('model_empty_response', 'model_timeout', 'output_truncated', 'invalid_output')):
            return 'model_failure'
        return 'stage_failure'
    if orders.get('filled'):
        if status == 'partial' or orders['filled'] < orders['total']:
            return 'partial_fill'
        return 'filled'
    if orders.get('pending'):
        return 'pending'
    if orders.get('total'):
        return 'unfilled'
    if status in ('skipped', 'stopped'):
        return status
    if reason in ('execution_blocked', 'execution_partial') or any(
        a.get('status') in ('rejected', 'deferred') for a in result.get('actions') or []
    ):
        return 'blocked'
    if reason in ('evidence_insufficient', 'research_budget_exhausted'):
        return 'insufficient'
    if status == 'no_trade' and reason in ('keep_positions', 'keep_cash'):
        held = result.get('holding_reviews') or {}
        if any(v.get('status') != 'reviewed_hold' for v in held.values()):
            return 'review_incomplete'
        if reason == 'keep_cash' and not held and run.get('occupied') == 0 and run.get('pending') == 0:
            return 'cash'
        return 'hold' if held else 'review_incomplete'
    if reason in ('targets_unchanged', 'strategy_no_op'):
        return 'unchanged'
    return 'unclassified'
