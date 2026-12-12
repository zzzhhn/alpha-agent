from datetime import UTC, date, datetime, timedelta
from json import dumps
from pathlib import Path
from unittest.mock import AsyncMock, patch

import asyncpg
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from alpha_agent.market_session import xnys_close, xnys_sessions
from alpha_agent.paper.intraday import SOURCE
from alpha_agent.paper.turnover_attribution import (
    _mark,
    _session_bounds,
    load_turnover_attribution,
    replay_turnover,
)


def _fill(order_id, day, side, qty, price, reference, ticker='TEST'):
    at = datetime(2026, 11, day, 15, 31, tzinfo=UTC)
    return {
        'id': order_id, 'ticker': ticker, 'side': side, 'qty': qty,
        'fill_date': at.date(), 'filled_at': at, 'fill_price': price,
        'reference_price': reference, 'transaction_cost': price * qty / 1_000, 'fee_bps': 10,
        'execution_evidence': {
            'reference_price': reference, 'fill_price': price,
            'confirmed_at': (at + timedelta(minutes=2)).isoformat(),
            'bar': {
                'source': 'fixture:raw', 'price_basis': 'raw_unadjusted', 'open': reference,
                'start': at.isoformat(), 'end': (at + timedelta(minutes=1)).isoformat(),
                'fetched_at': (at + timedelta(minutes=2)).isoformat(), 'corporate_actions_known': True,
            },
        },
    }


def _args():
    start, end = date(2026, 11, 10), date(2026, 11, 20)
    opening, ending = _session_bounds(start, end)
    return {
        'start_date': start, 'end_date': end, 'starting_at': opening, 'ending_at': ending,
        'observed_at': ending + timedelta(hours=1),
        'cohort_started_at': datetime(2026, 11, 2, tzinfo=UTC), 'initial_cash': 10_000,
        'pre_fills': [_fill(1, 9, 'buy', 10, 100, 100)],
        'fills': [_fill(2, 10, 'buy', 5, 110.11, 110), _fill(3, 12, 'sell', 12, 119.88, 120)],
        'opening_prices': {'TEST': {'price': 100}},
        'terminal_prices': {'TEST': {'price': 130, 'source': 'fixture:raw_terminal'}},
    }


def _seed_args():
    seed_day = date(2026, 11, 9)
    closing = _session_bounds(seed_day, seed_day)[1]
    return {
        'account': {'kind': 'bot', 'reset_count': 1, 'reset_at': None, 'initial_cash': 230,
                    'created_at': closing + timedelta(minutes=1)},
        'receipt': {'cohort_id': 1, 'cash': 30, 'equity': 230, 'session_date': seed_day,
                    'created_at': closing + timedelta(hours=1),
                    'lots': dumps([{'ticker': 'TEST', 'qty': 2, 'mark_price': 100,
                                    'fill_date': '2026-11-02', 'entry_order_id': 42}])},
        'start': date(2026, 11, 10), 'end': date(2026, 11, 20),
    }


async def _seed_report(*, account, receipt, start, end, fills=(), anchors=(),
                       mark_price=110, price_quality='session_close', observed_at=None):
    ending = _session_bounds(start, end)[1]
    conn = type('Connection', (), {
        'fetchrow': AsyncMock(side_effect=[account, receipt]),
        'fetch': AsyncMock(side_effect=[fills, anchors, [
            {'ticker': 'TEST', 'mark_price': mark_price, 'mark_at': ending,
             'price_quality': price_quality},
        ]]),
    })()
    with patch("alpha_agent.paper.turnover_attribution.datetime", wraps=datetime) as clock:
        clock.now.return_value = ending + timedelta(hours=1)
        report = await load_turnover_attribution(conn, 5, 7, start, end, observed_at=observed_at)
    assert conn.fetchrow.call_args.args[1:] == (7,)
    assert conn.fetch.call_args_list[0].args[1:3] == (7, account['reset_count'])
    return report


async def test_replay_excludes_execution_not_confirmed_at_observation():
    args = _seed_args()
    cutoff = _session_bounds(args["start"], args["end"])[1] + timedelta(minutes=1)
    row = _fill(1, 20, "sell", 1, 110, 110)
    row["execution_evidence"]["confirmed_at"] = (cutoff + timedelta(minutes=1)).isoformat()
    result = await _seed_report(**args, observed_at=cutoff, fills=[row])
    assert result["coverage"]["filled"] == 0
    assert result["totals"]["fees"] == 0


def test_public_summary_never_outputs_private_missing_tickers(monkeypatch, capsys):
    import sys

    from scripts.research import paper_turnover_attribution as cli

    report = {"window": {}, "coverage": {"filled": 3, "missing_terminal_tickers": ["TEST"]},
              "reasons": ["missing_terminal_marks"]}
    monkeypatch.setattr(cli, "_report", AsyncMock(return_value=report))
    monkeypatch.setattr(sys, "argv", ["cli", "--start-date", "2026-11-10", "--end-date", "2026-11-20"])
    assert cli.main() == 0
    output = capsys.readouterr().out
    assert "TEST" not in output and '"filled": 3' in output
    assert report["coverage"]["missing_terminal_tickers"] == ["TEST"]


@pytest.mark.parametrize('start_day', [6, 10])
async def test_seeded_no_trades_replay_opening_lots_without_inheriting_old_costs(start_day):
    args = _seed_args()
    args['start'] = date(2026, 11, start_day)
    report = await _seed_report(**args)
    closing = '2026-11-09T21:00:00+00:00'
    assert report['window']['start_as_of'] == closing
    assert report['opening'] == {'basis': 'seeded_opening_book', 'basis_as_of': closing,
                                 'recorded_at': '2026-11-09T22:00:00+00:00',
                                 'cash': 30, 'nav': 230, 'nav_source': 'seeded_opening_book',
                                 'position_count': 1}
    assert all(book['nav'] == 250 for book in report['scenarios'].values())
    assert all(book['return_pct'] == pytest.approx(100 * 20 / 230)
               for book in report['scenarios'].values())
    assert report['trades'] == [] and report['totals']['fees'] == 0
    assert report['totals']['net_vs_hold_usd'] == 0
    if start_day == 6:
        assert report['window']['status'] == 'partial'
        assert report['reasons'] == ['window_starts_before_cohort']
    else:
        assert report['window']['status'] == 'complete'


async def test_seed_session_close_can_mark_itself_but_never_supplies_a_later_quote():
    args = _seed_args()
    at_seed = await _seed_report(**(args | {'start': date(2026, 11, 6),
                                           'end': date(2026, 11, 9)}), mark_price=None)
    assert all(book['nav'] == 230 for book in at_seed['scenarios'].values())
    unavailable = await _seed_report(**args, mark_price=110, price_quality='stale')
    assert all(book['nav'] is None for book in unavailable['scenarios'].values())
    assert unavailable['coverage']['terminal_marks_required'] == 1
    assert 'missing_terminal_marks' in unavailable['reasons']
    later_start = await _seed_report(**(args | {'start': date(2026, 11, 12)}))
    assert later_start['opening']['cash'] == 30 and later_start['opening']['nav'] is None
    assert 'opening_nav_unavailable' in later_start['reasons']
    assert later_start['scenarios']['hold']['nav'] == 250


async def test_seeded_sale_and_prior_window_fills_apply_only_destination_fees():
    args = _seed_args()
    args['anchors'] = _close_history(args)
    sell = _fill(1, 10, 'sell', 1, 120, 120)
    report = await _seed_report(**args, fills=[sell])
    assert report['window']['status'] == 'complete'
    assert report['scenarios']['hold']['nav'] == 250
    assert report['scenarios']['actual']['nav'] == pytest.approx(259.88)
    assert report['scenarios']['reduce_only']['nav'] == pytest.approx(259.88)
    assert report['trades'][0]['reduce_only_qty'] == 1
    assert report['totals']['fees'] == pytest.approx(.12)
    assert report['totals']['net_vs_hold_usd'] == pytest.approx(9.88)
    day = date(2026, 11, 12)
    prior = (await _seed_report(**(args | {'start': day}), fills=[sell]))
    assert prior['opening']['cash'] == pytest.approx(149.88)
    assert prior['opening']['position_count'] == 1
    assert prior['trades'] == [] and prior['totals']['fees'] == 0
    assert prior['scenarios']['hold']['nav'] == pytest.approx(259.88)


def _close_history(args):
    return [
        {'as_of_date': day, 'review_closes': {
            'source': SOURCE, 'basis': 'raw_unadjusted', 'prices': {'TEST': 110},
            'as_of': xnys_close(day).isoformat(),
            'observed_at': (xnys_close(day) + timedelta(minutes=2)).isoformat(),
        }} for day in xnys_sessions(args['start'], args['end'])
    ]


async def test_prior_sale_requires_an_unbroken_action_free_raw_price_trail():
    args = _seed_args()
    anchors = _close_history(args)
    args.update(fills=[_fill(1, 10, 'sell', 2, 120, 120)], anchors=anchors, mark_price=None)
    observed = await _seed_report(**args)
    assert observed['coverage']['archived_terminal_marks'] == 1
    assert observed['totals']['net_vs_hold_usd'] == pytest.approx(19.76)
    conflict = await _seed_report(**(args | {'mark_price': 108}))
    assert conflict['coverage']['missing_exited_tickers'] == ['TEST']
    for mismatch in [{'prices': {}}, {'source': 'unverified'}, {'basis': 'adjusted'},
                     {'observed_at': anchors[-1]['review_closes']['as_of'][:10] + 'T23:59:59Z'},
                     {'as_of': anchors[1]['review_closes']['as_of']}]:
        old = anchors[2]['review_closes']
        anchors[2]['review_closes'] = old | mismatch
        partial = await _seed_report(**args)
        assert partial['coverage']['missing_exited_tickers'] == ['TEST']
        assert partial['totals']['net_vs_hold_usd'] is None
        reentry = await _seed_report(**(args | {'mark_price': 110,
            'fills': [*args['fills'], _fill(2, 19, 'buy', 1, 100, 100)]}))
        assert reentry['scenarios']['hold']['nav'] is None
        assert reentry['coverage']['missing_terminal_tickers'] == ['TEST']
        anchors[2]['review_closes'] = old


@pytest.mark.parametrize(('key', 'value'), [
    ('cash', 31), ('equity', 229), ('session_date', date(2026, 11, 8)), ('cohort_id', 2),
    ('lots', '[{"ticker":"TEST","qty":2,"mark_price":-100}]'),
    ('lots', '[{"ticker":"TEST","qty":1,"mark_price":100},'
             '{"ticker":"TEST","qty":1,"mark_price":100}]'),
])
async def test_invalid_seed_never_promotes_total_equity_to_cash(key, value):
    args = _seed_args()
    args['receipt'][key] = value
    report = await _seed_report(**args)
    assert 'opening_book_invalid' in report['reasons']
    assert not report['coverage']['ledger_complete']
    assert report['opening']['basis'] is report['opening']['cash'] is None
    assert all(book['nav'] is None for book in report['scenarios'].values())


async def test_missing_unobservable_and_reset_seed_receipts_are_distinguished():
    args = _seed_args()
    missing = await _seed_report(**(args | {'receipt': None}))
    assert 'opening_book_missing' in missing['reasons']
    assert missing['scenarios']['hold']['nav'] is None
    historical = await _seed_report(**(args | {'start': date(2026, 11, 6),
                                              'end': date(2026, 11, 9)}),
                                    observed_at=datetime(2026, 11, 9, 21, 30, tzinfo=UTC))
    assert 'opening_book_not_observed' in historical['reasons']
    assert historical['scenarios']['hold']['nav'] is None
    args['account'].update(reset_count=2, reset_at=datetime(2026, 11, 10, tzinfo=UTC))
    reset = await _seed_report(**args)
    assert reset['opening']['basis'] == 'cash_only_cohort'
    assert reset['opening']['cash'] == reset['scenarios']['hold']['nav'] == 230


async def test_pre_seed_cohort_fill_does_not_enter_window_or_disguise_an_inconsistent_ledger():
    args = _seed_args()
    report = await _seed_report(**args, fills=[_fill(42, 9, 'buy', 2, 90, 90)])
    assert report['trades'] == [] and report['totals']['fees'] == 0
    assert 'opening_book_fill_before_baseline' in report['reasons']
    assert all(book['nav'] is None for book in report['scenarios'].values())


async def test_seed_sql_turnover_uses_current_cohort_receipt(applied_db):
    sql = (Path(__file__).parents[2] / 'scripts/seed_tactical_book.sql').read_text()
    conn = await asyncpg.connect(applied_db)
    try:
        email = 'turnover-seed@example.test'
        owner = await conn.fetchval('INSERT INTO users(email) VALUES($1) RETURNING id', email)
        source = await conn.fetchval(
            "INSERT INTO sim_account(user_id,kind,cash) VALUES($1,'bot',30) RETURNING id", owner)
        dest = await conn.fetchval(
            "INSERT INTO sim_account(user_id,kind,slot,is_default,strategy) "
            "VALUES($1,'bot',2,false,'tactical5') RETURNING id", owner)
        await conn.execute("INSERT INTO sim_bot_config(account_id,config) VALUES($1,'{\"max_positions\":8}')", dest)
        await conn.execute("INSERT INTO sim_order(account_id,ticker,side,order_type,qty,signal_date,fill_date,"
                           "status,filled_at,transaction_cost) VALUES($1,'TEST','buy','market',2,'2026-11-02',"
                           "'2026-11-02','filled','2026-11-02 17:00Z',5)", source)
        instrument = await conn.fetchval("INSERT INTO sim_instrument(ticker) VALUES('TEST') RETURNING id")
        await conn.execute("INSERT INTO sim_position(account_id,ticker,qty,avg_cost,mark_price,mark_at,"
                           "price_quality,instrument_id) VALUES($1,'TEST',2,90,100,'2026-11-09 21:00Z',"
                           "'session_close',$2)", source, instrument)
        await conn.execute("INSERT INTO sim_equity_daily(account_id,as_of_date,portfolio_value,cash,"
                           "unrealized_pnl,realized_pnl,valuation_quality) "
                           "VALUES($1,'2026-11-09',230,30,20,0,'session_close')", source)
        assert await conn.fetchrow(sql, email, source, dest, date(2026, 11, 9), 1)
        await conn.execute("UPDATE sim_position SET mark_price=110,mark_at='2026-11-10 21:00Z' "
                           "WHERE account_id=$1 AND cohort_id=1", dest)
        async with conn.transaction(readonly=True, isolation='repeatable_read'):
            day = date(2026, 11, 10)
            report = await load_turnover_attribution(conn, owner, dest, day, day)
        assert report['opening']['cash'] == 30 and report['opening']['nav'] == 230
        assert all(book['nav'] == 250 for book in report['scenarios'].values())
        assert report['window']['status'] == 'complete'
        assert report['trades'] == [] and report['totals']['fees'] == 0
    finally:
        await conn.close()


def test_common_initial_book_and_trade_bridge_charge_each_cost_once():
    report = replay_turnover(**_args())
    actual, hold, reduced = (report['scenarios'][key] for key in ('actual', 'hold', 'reduce_only'))
    assert report['window']['status'] == 'complete'
    assert report['opening']['cash'] == 8999
    assert report['opening']['nav'] == 9999
    assert hold['nav'] == 10299
    assert reduced['nav'] == pytest.approx(8999 + 10 * 119.88 * 0.999)
    assert report['trades'][1]['reduce_only_qty'] == 10  # no sale of the bought lot
    assert report['trades'][1]['reduce_only_fee'] == pytest.approx(10 * 119.88 / 1000)
    assert report['totals']['slippage_usd'] == pytest.approx(5 * 0.11 + 12 * 0.12)
    for row in report['trades']:
        assert row['net_vs_hold_usd'] == pytest.approx(row['gross_vs_hold_usd'] - row['slippage_usd'] - row['fee'])
    assert report['totals']['net_vs_hold_usd'] == pytest.approx(actual['nav'] - hold['nav'])
    assert report['totals']['actual_vs_reduce_only_usd'] == pytest.approx(actual['nav'] - reduced['nav'])


def test_unproven_reference_alone_does_not_change_a_fee_paid_fill():
    args = _args()
    original = replay_turnover(**args)
    args["fills"][0]["execution_evidence"]["bar"]["open"] += 1
    partial = replay_turnover(**args)
    assert partial["reasons"] == ["missing_slippage_evidence"]
    assert partial["totals"]["slippage_usd"] is None
    for field in ("net_vs_hold_usd", "actual_vs_reduce_only_usd"):
        assert partial["totals"][field] == original["totals"][field] != 0


def test_missing_price_fee_and_unproven_slippage_are_independent_unknowns():
    args = _args()
    args['terminal_prices'] = {}
    args['fills'][0]['execution_evidence']['bar']['open'] += 1
    args['fills'][1]['transaction_cost'] = None
    report = replay_turnover(**args)
    assert report['window']['status'] == 'partial'
    assert report['coverage']['filled'] == 2
    assert report['coverage']['fees'] == 1
    assert report['coverage']['slippage'] == 1
    assert report['coverage']['trade_attribution'] == 0
    assert report['coverage']['terminal_marks'] == 0
    assert report['totals']['fees'] is None
    assert report['totals']['slippage_usd'] is None
    assert report['totals']['net_vs_hold_usd'] is None
    assert report['scenarios']['actual']['cash'] is None
    assert report['scenarios']['hold']['nav'] is None
    assert {'missing_terminal_marks', 'missing_fees', 'missing_slippage_evidence'} <= set(report['reasons'])


def test_no_fill_verified_nav_only_applies_to_identical_books():
    args = _args()
    args.update(fills=[], terminal_prices={}, ending_sample={
        "cash": 8999, "portfolio_value": 10299,
        "valuation_quality": "session_close", "valued_at": args["ending_at"],
    })
    result = replay_turnover(**args)
    assert all(book["nav"] == 10299 for book in result["scenarios"].values())
    assert result["scenarios"]["actual"]["delta_vs_hold_usd"] == 0
    assert result["window"]["status"] == "partial"  # No invented security prices.
    assert result["coverage"]["terminal_marks"] == 0
    args["ending_sample"]["cash"] = 8000
    assert replay_turnover(**args)["scenarios"]["hold"]["nav"] is None
    args["ending_sample"]["cash"] = 8999
    assert replay_turnover(**args, ledger_complete=False)["scenarios"]["hold"]["nav"] is None


def test_pending_session_never_promotes_provided_quotes_or_fake_cash_only_nav():
    args = _args()
    args['observed_at'] = args['ending_at'] - timedelta(seconds=1)
    result = replay_turnover(**args)
    assert result['window']['status'] == 'pending_close'
    assert result['coverage']['filled'] == result['coverage']['fees'] == 2
    assert result['coverage']['trade_attribution'] == 0
    assert result['totals']['net_vs_hold_usd'] is None
    assert all(book['nav'] is None for book in result['scenarios'].values())


def test_dividend_sensitivity_uses_pre_ex_session_holdings_and_does_not_change_cash():
    args = _args()
    event = {'ticker': 'TEST', 'date': date(2026, 11, 12), 'rate': 0.5}  # sale occurs on ex-date
    before, report = replay_turnover(**args), replay_turnover(**args, ex_dividends=[event])
    assert report['scenarios'] == before['scenarios']
    sensitivity = report['cash_dividend_sensitivity']
    assert sensitivity['by_scenario_usd'] == {'actual': 7.5, 'hold': 5, 'reduce_only': 5}
    assert sensitivity['net_vs_hold_usd']['actual'] == pytest.approx(before['totals']['net_vs_hold_usd'] + 2.5)


def test_xnys_weekend_previous_close_and_shortened_session():
    opening, closing = _session_bounds(date(2026, 11, 21), date(2026, 11, 27))
    assert opening == datetime(2026, 11, 20, 21, tzinfo=UTC)
    assert closing == datetime(2026, 11, 27, 18, tzinfo=UTC)
    assert _mark({'mark_price': 100, 'mark_at': closing, 'price_quality': 'fresh'}, closing) is None
    assert _mark({'mark_price': 100, 'mark_at': opening, 'price_quality': 'session_close'}, closing) is None
    with pytest.raises(ValueError, match='contain an XNYS session'):
        _session_bounds(date(2026, 11, 21), date(2026, 11, 22))


async def test_unowned_account_fails_before_loading_any_trades():
    conn = type('Connection', (), {'fetchrow': AsyncMock(return_value=None), 'fetch': AsyncMock()})()
    from fastapi import HTTPException

    with pytest.raises(HTTPException, match='account not found'):
        await load_turnover_attribution(conn, 9, 2, date(2026, 11, 10), date(2026, 11, 20))
    assert conn.fetchrow.call_args.args[1:] == (2, 9)
    conn.fetch.assert_not_called()


def test_route_requires_auth_and_serves_only_private_results(monkeypatch):
    from alpha_agent.api.routes import paper_bot
    from alpha_agent.auth.dependencies import require_user
    from alpha_agent.paper import turnover_attribution

    conn = object()
    loader = AsyncMock(return_value={'window': {'status': 'partial'}})
    monkeypatch.setattr(paper_bot, 'get_db_pool', AsyncMock(return_value=conn))
    monkeypatch.setattr(turnover_attribution, 'read_turnover_attribution', loader)
    app = FastAPI()
    app.include_router(paper_bot.router)
    path = '/api/paper/accounts/7/bot/turnover-attribution?start_date=2026-11-10&end_date=2026-11-20'
    client = TestClient(app)
    assert client.get(path).status_code == 401
    loader.assert_not_called()
    app.dependency_overrides[require_user] = lambda: 42
    response = client.get(path)
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'private, no-store'
    loader.assert_awaited_once_with(conn, 42, 7, date(2026, 11, 10), date(2026, 11, 20))
    base = path.split('?')[0]
    assert client.get(path + '&sessions=5').status_code == 422
    # Sunday after Thanksgiving: Friday was a shortened, but real, session.
    assert client.get(base + '?end_date=2026-11-29&sessions=5').status_code == 200
    loader.assert_awaited_with(conn, 42, 7, date(2026, 11, 20), date(2026, 11, 27))
