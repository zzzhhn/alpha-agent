from datetime import UTC, date, datetime, time, timedelta

import asyncpg
import pytest

from alpha_agent.backtest.top50_study import NY, _period, _windows, freeze_boards, load_top50
from alpha_agent.fusion.policy import get_policy
from alpha_agent.market_session import xnys_close, xnys_sessions

DAYS = xnys_sessions(date(2026, 12, 10), date(2027, 1, 19))
POLICY = get_policy('tactical').policy_id


def rows(day, n=100):
    return [dict(day=day, ticker=f'T{i}', rank=i, tier='OW' if 2 <= i <= 18 else 'HOLD',
                 policy=POLICY, composite_z=110-i) for i in range(1, n+1)]


def board(day):
    return freeze_boards(rows(day), POLICY)[0][0]


def prices():
    return {(t, d): 100.0 for d in DAYS for t in [*(f'T{i}' for i in range(1, 101)), 'SPY']}


def test_rank_integrity_policy_ties_and_positive_subsets():
    input_rows = rows(DAYS[0])
    input_rows[50]['composite_z'] = input_rows[49]['composite_z']
    b, diff, missing = freeze_boards(input_rows[::-1], POLICY)
    assert len(b) == 1 and not diff and not missing and b[0].tied
    assert b[0].top[0] == 'T1' and b[0].positive[0] == 'T2' and b[0].next50[0] == 'T51'
    assert freeze_boards(input_rows, 'unrelated') == ([], 1, 0)
    assert freeze_boards(input_rows[1:], POLICY) == ([], 0, 1)
    for mutation in [{'rank': 3}, {'ticker': 'T4'}, {'composite_z': float('nan')}, {'ticker': 'PARA'}]:
        assert freeze_boards([input_rows[0] | mutation, *input_rows[1:]], POLICY) == ([], 0, 1)
    assert not freeze_boards(input_rows[:90], POLICY)[0][0].next50


def test_trade_after_publication_costs_and_matched_comparators():
    ps = prices()
    ps['T2', DAYS[0]] = 5  # cannot be used to enter
    ps['T2', DAYS[6]] = 150
    ps['SPY', DAYS[6]] = 102
    period = _period([board(DAYS[0])], DAYS, DAYS[-1], ps, False)
    w, = period.windows
    assert w.entry == DAYS[1] and w.exit == DAYS[6] and w.status == 'scored'
    mul = (.999 * .9995) / (1.001 * 1.0005)
    assert w.top50 == pytest.approx(100 * (mul * 1.01 - 1))
    assert w.first == pytest.approx(100 * (mul * 1.5 - 1))
    assert w.eight == pytest.approx(100 * (mul * (1 + .5/8) - 1))
    base, separate, delay, double, leave_out = period.scenarios
    assert base.metrics[0].vs_spy_pp == pytest.approx(-mul)
    assert base.top_vs_next_pp == pytest.approx(mul)
    assert base.ten_vs_rest_pp == pytest.approx(mul * 5)
    assert delay.top_vs_next_pp == pytest.approx(0)
    assert period.delay_pairs == period.delay_wins == 1
    assert period.delay_gain_bps == pytest.approx(mul * 100)
    assert double.metrics[0].mean_pct < base.metrics[0].mean_pct
    assert leave_out.metrics[0].n == 0 and leave_out.metrics[0].mean_pct is None


def test_missing_names_do_not_get_replaced_or_move_disjoint_dates():
    ps = prices()
    del ps['T50', DAYS[1]]
    del ps['T98', DAYS[2]]
    del ps['SPY', DAYS[3]]
    boards = [board(d) for d in DAYS[:8]]
    period = _period(boards, DAYS, DAYS[12], ps, False)
    w = period.windows[::-1]
    assert w[0].status == 'no_price' and w[0].top50 is None
    assert w[1].next50 is None and w[1].status == 'scored'
    assert w[2].status == 'no_price' and w[-1].status == 'pending'
    assert [r.day for r in w if r.disjoint] == [DAYS[0], DAYS[5]]
    base, disjoint, *_ = period.scenarios
    assert base.metrics[0].n == 5 and base.ranked_n == 4 and disjoint.metrics[0].n == 1
    # Entry 2 loses SPY at delayed entry 3, and entry 7 is not mature at 8.
    # Only original entries 4, 5 and 6 have both observations.
    assert period.delay_pairs == 3 and period.delay_wins == 0
    assert next(_windows(boards, DAYS, DAYS[5], ps)).status == 'pending'


async def test_new_york_cutoff_selects_publication_before_checking_constituents(applied_db):
    conn = await asyncpg.connect(applied_db)
    try:
        async def publish(d, finished, n, *, created=None, policy=POLICY, cutoff=None):
            run = await conn.fetchval('''INSERT INTO research_run
                (scheduled_for_date,status,started_at,created_at,finished_at,data_asof,input_data_cutoff,weight_policy_id)
                VALUES ($1,'complete',$2,$3,$4,$2,$5,$6) RETURNING id''',
                d, xnys_close(d), created or finished, finished, cutoff or xnys_close(d), policy)
            await conn.execute('''INSERT INTO rating_snapshot(run_id,ticker,rank,composite_z,tier)
                SELECT $1,'T' || i::text,i,101-i,'BUY' FROM generate_series(1,$2::int) i''', run, n)

        for i in (0, 1, 2, 3, 4, 9):
            await publish(DAYS[i], xnys_close(DAYS[i]) + timedelta(minutes=10), 100)
        deadline = lambda i: datetime.combine(DAYS[i+1], time(10), tzinfo=NY)
        late = timedelta(microseconds=1)
        # Late writer and future input must not overwrite a publication visible at entry.
        await publish(DAYS[0], deadline(0), 1, created=deadline(0)+late)
        await publish(DAYS[1], deadline(1), 1, cutoff=deadline(1)+late)
        # Timely correction, even if it would worsen coverage, wins over older data.
        await publish(DAYS[2], deadline(2), 10)
        await publish(DAYS[3], deadline(3), 100, policy='different')
        await publish(DAYS[4], deadline(4)+late, 1)
        await conn.executemany('INSERT INTO daily_prices(ticker,date,close) VALUES ($1,$2,$3)',
                               [(t, d, v) for (t, d), v in prices().items()])
        async with conn.transaction(readonly=True):
            report = await load_top50(conn, datetime(2027, 1, 9, tzinfo=UTC))
        assert report.cuts == 62 and report.no_publication == 56
        assert report.incomplete == report.other_policy == 1
        assert len(report.periods) == 2
        forward, history = report.periods
        assert forward.forward and [r.day for r in forward.windows] == [DAYS[9]]
        assert forward.windows[0].status == 'no_price'  # revised closes cannot fill a forward gap
        assert [r.day for r in history.windows] == [DAYS[i] for i in (4, 1, 0)]
        assert all(r.status == 'scored' for r in history.windows)
        for i in range(10, 16):
            await conn.execute('''UPDATE daily_prices SET first_yf_factor=CASE WHEN ticker='SPY' THEN 1.0
                ELSE $2::float8 END,first_yf_observed_at=$3 WHERE date=$1''',
                DAYS[i], 9.0 if i == 10 else 1.01, xnys_close(DAYS[i]) + timedelta(hours=1))
        forward = (await load_top50(conn, datetime(2027, 1, 9, tzinfo=UTC))).periods[0]
        mul = (.999 * .9995) / (1.001 * 1.0005)
        assert forward.windows[0].top50 == pytest.approx(100 * (mul * 1.01**5 - 1))
        assert forward.windows[0].spy == pytest.approx(100 * (mul - 1))
        assert forward.delay_pairs == 0 and forward.delay_gain_bps is None
        await conn.execute("UPDATE daily_prices SET first_yf_observed_at=$2 WHERE date=$1 AND ticker='T1'",
                           DAYS[13], xnys_close(DAYS[14]))
        late = (await load_top50(conn, datetime(2027, 1, 9, tzinfo=UTC))).periods[0]
        assert late.windows[0].status == 'no_price'
    finally:
        await conn.close()
