import pytest

from alpha_agent.paper.bot_outcomes import run_outcome


@pytest.mark.parametrize('status,reason,total,filled,expected', [
    ('failed', 'output_truncated', 0, 0, 'model_failure'),
    ('failed', 'model_timeout', 0, 0, 'model_failure'),
    ('failed', 'stage_failed', 1, 1, 'failed_after_fill'),
    ('failed', 'stage_failed', 0, 0, 'stage_failure'),
    ('partial', 'execution_blocked', 0, 0, 'blocked'),
    ('partial', 'execution_partial', 2, 0, 'unfilled'),
    ('completed', 'orders_settled', 2, 1, 'partial_fill'),
    ('completed', 'orders_settled', 2, 2, 'filled'),
    ('no_trade', 'evidence_insufficient', 0, 0, 'insufficient'),
    ('no_trade', 'keep_positions', 0, 0, 'review_incomplete'),
    ('no_trade', 'keep_cash', 0, 0, 'review_incomplete'),
])
def test_only_fills_are_fills(status, reason, total, filled, expected):
    run = dict(status=status, result={'outcome_reason': reason},
               order_summary={'total': total, 'filled': filled})
    assert run_outcome(run) == expected


def test_a_hold_requires_all_reviews():
    reviews = {'A': {'status': 'reviewed_hold'}}
    run = dict(status='no_trade', result=dict(outcome_reason='keep_positions', holding_reviews=reviews))
    assert run_outcome(run) == 'hold'
    reviews['B'] = {'status': 'not_confirmed'}
    assert run_outcome(run) == 'review_incomplete'


def test_deliberate_cash_requires_a_known_empty_book():
    run = dict(status='no_trade', occupied=0, pending=0, result=dict(outcome_reason='keep_cash'))
    assert run_outcome(run) == 'cash'
    assert run_outcome({**run, 'pending': 1}) == 'review_incomplete'
    run['result']['holding_reviews'] = {'T': {'status': 'reviewed_hold'}}
    assert run_outcome({**run, 'occupied': 1}) == 'hold'
