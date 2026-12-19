from datetime import UTC, date, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from alpha_agent.market_session import xnys_sessions
from alpha_agent.paper.bot_edge import historical_edges


def _signal(ticker, session, tier='BUY'):
    return dict(ticker=ticker, session=session, tier=tier, close=None, daily_change_pct=None)


def _mark(ticker, session, price, *, source='yfinance', mode='adjusted', move=None):
    return dict(ticker=ticker, session=session, tier=None, close=price, price_source=source,
                adjustment_mode=mode, daily_change_pct=move)


def _pool(rows):
    return SimpleNamespace(fetch=AsyncMock(return_value=rows))


async def test_exact_nonoverlapping_close_intervals_and_matched_benchmark():
    days = xnys_sessions(date(2026, 11, 23), date(2026, 12, 10))
    assert days[1] == date(2026, 11, 24) and days[6] == date(2026, 12, 2)
    rows = [
        _signal('AAA', days[0]), _signal('AAA', days[1], 'OW'),
        _signal('AAA', days[5], 'OW'),
        _mark('AAA', days[0], 90), _mark('AAA', days[1], 100),
        _mark('AAA', days[2], 101), _mark('AAA', days[6], 105),
        _mark('AAA', days[7], 120), _mark('AAA', days[11], 102.9),
        _mark('SPY', days[1], 100), _mark('SPY', days[6], 102),
    ]
    pool = _pool(list(reversed(rows)))
    result = await historical_edges(pool, ['AAA', 'NONE', 'AAA'],
                                    datetime(2026, 12, 10, 22, tzinfo=UTC), 30)
    assert result == {
        'AAA': dict(n=2, net_bps=120.0, low_bps=None, high_bps=None, status='insufficient',
                    benchmark_n=1, benchmark_excess_bps=270.0),
        'NONE': dict(n=0, net_bps=None, low_bps=None, high_bps=None, status='insufficient',
                     benchmark_n=0, benchmark_excess_bps=None),
    }
    pool.fetch.assert_awaited_once()
    assert pool.fetch.await_args.args[1] == ['AAA', 'NONE', 'SPY']


async def test_open_session_never_contributes_an_exit_and_query_uses_publication_cutoffs():
    as_of = datetime(2026, 11, 27, 17, 59, tzinfo=UTC)  # One minute before early close.
    days = xnys_sessions(date(2026, 11, 18), date(2026, 11, 27))
    assert days[6] == date(2026, 11, 27)
    pool = _pool([_signal('AAA', days[0]), _mark('AAA', days[1], 100),
                  _mark('AAA', days[6], 105)])
    result = await historical_edges(pool, ['AAA'], as_of, 30)
    assert result['AAA']['n'] == 0
    sql, symbols, sessions, closes, next_closes, query_as_of = pool.fetch.await_args.args
    assert symbols == ['AAA', 'SPY']
    assert sessions[-1] == date(2026, 11, 25)
    assert closes[-1] == datetime(2026, 11, 25, 21, tzinfo=UTC)
    assert next_closes[-1] == datetime(2026, 11, 27, 18, tzinfo=UTC)
    assert query_as_of == as_of
    assert 'p.first_yf_observed_at<=$5' in sql and 'p.first_yf_factor' in sql
    assert 'p.close' not in sql
    assert "r.run_type='daily_close' AND r.status='complete'" in sql
    assert 'r.created_at, r.finished_at, r.data_asof, r.input_data_cutoff' in sql
    assert '<d.next_close' in sql and '<=$5' in sql
    assert 'FROM available ORDER BY session, finished_at DESC, id DESC' in sql
    assert 'FROM available ORDER BY session, published_at, id' in sql
    assert "->>'price_date'=to_char(p.session," in sql


async def test_missing_exact_mark_does_not_slide_window_or_select_overlapping_signal():
    days = xnys_sessions(date(2026, 11, 23), date(2026, 12, 9))
    pool = _pool([_signal('AAA', days[0]), _signal('AAA', days[1]),
                  _mark('AAA', days[1], 100), _mark('AAA', days[2], 102),
                  _mark('AAA', days[7], 112)])
    result = await historical_edges(pool, ['AAA'], datetime(2026, 12, 9, 22, tzinfo=UTC), 0)
    assert result['AAA']['n'] == 0
    assert result['AAA']['missing'] == 1


async def test_complete_observed_path_only_no_splice_or_replacement_of_bad_pairs():
    days = xnys_sessions(date(2026, 11, 23), date(2026, 12, 3))
    rows = [_signal(t, days[0]) for t in ['A', 'B', 'C']]
    for ticker in ['A', 'B', 'C', 'SPY']:
        for i in range(1, 7):
            if ticker == 'B' and i == 3:
                continue
            rows.append(_mark(ticker, days[i], None, source='yf_observed_move',
                              move=2 if i == 1 else (1.01 if ticker != 'SPY' else 1)))
    rows += [_mark('C', days[1], 50), _mark('C', days[6], 100, mode='raw')]
    result = await historical_edges(_pool(rows), ['A', 'B', 'C'], datetime(2026, 12, 3, 22, tzinfo=UTC), 30)
    assert result['A']['n'] == result['A']['observed_paths'] == result['A']['benchmark_n'] == 1
    assert result['A']['net_bps'] == round((1.01 ** 5 - 1) * 10_000 - 30, 2)
    assert result['B']['n'] == 0 and result['B']['missing'] == 1
    assert result['C']['n'] == 0 and result['C']['incompatible'] == 1


async def test_inconsistent_price_vintage_and_non_long_tiers_do_not_produce_sample():
    days = xnys_sessions(date(2026, 11, 23), date(2026, 12, 3))
    rows = []
    for ticker, tier in [('SPLIT', 'BUY'), ('MIXED', 'OW'), ('BEAR', 'SELL'), ('NAN', 'BUY')]:
        rows.extend([_signal(ticker, days[0], tier), _mark(ticker, days[1], 100)])
    rows.extend([_mark('SPLIT', days[5], 102), _mark('SPLIT', days[6], 51, move=0.0),
                 _mark('MIXED', days[6], 105, mode='raw'), _mark('BEAR', days[6], 105),
                 _mark('NAN', days[6], float('nan'))])
    result = await historical_edges(_pool(rows), ['SPLIT', 'MIXED', 'BEAR', 'NAN'],
                                    datetime(2026, 12, 3, 22, tzinfo=UTC), 0)
    assert all(result[t]['n'] == 0 for t in result)


async def test_sufficient_sample_has_descriptive_uncertainty_and_round_trip_cost():
    days = xnys_sessions(date(2026, 6, 1), date(2026, 12, 8))
    rows = []
    price = 100.0
    for i in range(10):
        entry = 1 + i * 5
        rows.append(_signal('AAA', days[entry - 1]))
        rows.append(_mark('AAA', days[entry], price))
        price *= 1.01 if i % 2 else 1.03
    rows.append(_mark('AAA', days[51], price))
    result = await historical_edges(_pool(rows), ['AAA'],
                                    datetime(2026, 12, 8, 22, tzinfo=UTC), 20)
    edge = result['AAA']
    assert (edge['n'], edge['net_bps'], edge['status']) == (10, 180.0, 'estimated')
    assert edge['low_bps'] == pytest.approx(104.57)
    assert edge['high_bps'] == pytest.approx(255.43)
    assert edge['benchmark_n'] == 0 and edge['benchmark_excess_bps'] is None


async def test_empty_and_invalid_inputs_do_not_query():
    now = datetime(2026, 12, 8, 22, tzinfo=UTC)
    pool = _pool([])
    assert await historical_edges(pool, [], now, 0) == {}
    with pytest.raises(ValueError, match='nonnegative'):
        await historical_edges(pool, ['AAA'], now, -1)
    with pytest.raises(ValueError, match='at most 40'):
        await historical_edges(pool, [str(i) for i in range(41)], now, 0)
    pool.fetch.assert_not_awaited()
