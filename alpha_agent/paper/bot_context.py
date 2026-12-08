"""Small, timestamped research packets; no training or full-universe ingestion."""
from __future__ import annotations

import asyncio
import math
from datetime import UTC, date, datetime, timedelta

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import latest_completed_xnys_session
from alpha_agent.paper.bot_store import dump, unpack
from alpha_agent.paper.holding_research import holding_inputs
from alpha_agent.paper.bot_models import BotConfig
from alpha_agent.paper.bot_policy import research_age
from alpha_agent.paper.bot_tactical import (
    CYCLE_LENGTH, STRATEGY, assess_data, detailed_alternatives, tactical_cycles, tactical_observations,
)
from alpha_agent.paper.bot_valuation import CORPORATE_ACTION_REASON, corporate_action_blocked
from alpha_agent.paper.intraday import fetch_bars
from alpha_agent.paper.market_clock import as_utc, market_session
from alpha_agent.storage.product_ledger import get_latest_canonical_run


def recommendation_evidence(payload):
    """Read the published pick schema; attribution names are not detailed research."""
    def signals(name, legacy):
        value = payload.get(name, payload.get(legacy, []))
        return [item[:80] for item in value[:5] if isinstance(item, str)] if isinstance(value, list) else []

    horizon = payload.get('horizon_days')
    return {
        'drivers': signals('top_drivers', 'drivers'),
        'drags': signals('top_drags', 'drags'),
        'recommendation_policy_id': str(payload['policy_id'])[:80] if payload.get('policy_id') else None,
        'recommendation_horizon_days': horizon if type(horizon) is int and 0 < horizon <= 252 else None,
        'attribution_basis': 'signal_names_not_full_research',
    }


def ranking_context(recommendations, held, top_n, source):
    """Current snapshot facts, not a reconstruction from previous model prose."""
    ranks = {r['ticker']: r['rank'] for r in recommendations}
    top = [r['ticker'] for r in recommendations
           if type(r['rank']) is int and 1 <= r['rank'] <= top_n]
    held_set = set(held)
    top_set = set(top)
    complete = len(top_set) == top_n
    return {
        'research_run_id': source['id'] if source else None,
        'as_of': str(source['data_asof']) if source and source['data_asof'] else None,
        'basis': 'current_snapshot_eligible_in_universe',
        'top_n': top_n, 'top_n_complete': complete, 'top_tickers': top,
        'held_ranks': {ticker: ranks.get(ticker) for ticker in sorted(held_set)},
        'held_in_top_n': len(held_set & top_set),
        'held_outside_top_n': sorted(t for t in held_set
                                    if type(ranks.get(t)) is int and ranks[t] > top_n),
        'held_rank_unknown': sorted(t for t in held_set if ranks.get(t) is None),
        'top_n_not_held': [ticker for ticker in top if ticker not in held_set],
        'holdings_equal_top_n': held_set == top_set if complete else None,
    }


def decision_history(history):
    """Preserve outcomes, not self-reinforcing historical price/rank narratives."""
    return [{
        'run_id': str(row['id']), 'created_at': row['created_at'], 'status': row['status'],
        'research_run_id': row.get('research_run_id'),
        'decision': (unpack(row['result']).get('decision') or {}).get('decision'),
        'outcome_reason': unpack(row['result']).get('outcome_reason'),
        'basis': 'historical_decision_not_current_market_evidence',
    } for row in history]


async def quotes_for(tickers, now=None):
    now = now or datetime.now(UTC)
    market = market_session(now)
    semaphore = asyncio.Semaphore(2)

    async def one(ticker):
        result = {'price': None, 'as_of': None, 'source': 'yfinance:history:1m',
                  'quality': 'unavailable', 'price_basis': 'raw_unadjusted', 'reason': 'no_complete_bar'}
        if not market['is_open']:
            return ticker, {**result, 'reason': 'market_closed'}
        if not valid_research_symbol(ticker, now.date()):
            return ticker, {**result, 'reason': 'instrument_identity_unresolved'}
        try:
            async with semaphore:
                bars = await asyncio.wait_for(fetch_bars(ticker, now), timeout=12)
            completed = [b for b in bars if as_utc(b['end']) <= now]
            if completed:
                bar = completed[-1]
                price = bar['close']
                if bar.get('corporate_actions') or not bar.get('corporate_actions_known'):
                    return ticker, {**result, 'reason': CORPORATE_ACTION_REASON}
                if price and math.isfinite(price) and price > 0:
                    result.update(price=price, as_of=bar['end'], source=bar['source'],
                                  quality='fresh' if now-as_utc(bar['end']) <= timedelta(minutes=5) else 'stale',
                                  reason=None if now-as_utc(bar['end']) <= timedelta(minutes=5) else 'stale_quote')
        except Exception as exc:
            # Provider messages can contain request details. Persist only class.
            result['reason'] = type(exc).__name__
        return ticker, result

    symbols = list(dict.fromkeys(tickers))
    if len(symbols) > 40:
        raise ValueError('本轮行情标的超过 40 个查询上限')
    return dict(await asyncio.gather(*(one(t) for t in symbols)))


async def _planning_quotes(tickers, positions):
    frozen = {
        position['ticker']: {
            'price': None, 'as_of': position.get('mark_at'), 'source': None,
            'quality': 'unavailable', 'price_basis': 'raw_unadjusted',
            'reason': CORPORATE_ACTION_REASON,
        }
        for position in positions if corporate_action_blocked(position)
    }
    quotes = await quotes_for([ticker for ticker in tickers if ticker not in frozen])
    return quotes | frozen


def bound_tactical_context(context):
    """Sacrifice optional past narration before dropping any review/citation ID."""
    def clip(value, limit):
        return value.encode()[:limit].decode(errors='ignore')

    for row in context['recommendations']:
        for key in ('drivers', 'drags'):
            row[key] = [clip(value, 24) for value in row[key][:3]]
        for key in ('previous_tier', 'previous_rank'):
            row.pop(key, None)
    for packet in context['holding_research'].values():
        for evidence in packet['evidence']:
            evidence['detail'] = clip(evidence['detail'], 96)
            if evidence.get('publisher'):
                evidence['publisher'] = clip(evidence['publisher'], 36)
    # Leave headroom for the previous request record attached by the runner.
    if len(dump(context).encode()) <= 62_000:
        return context
    context['position_memory'] = []
    context['recent_decisions'] = []
    if len(dump(context).encode()) <= 62_000:
        return context
    for row in context['recommendations']:
        row.pop('recent_observations', None)
    if len(dump(context).encode()) <= 62_000:
        return context
    # Quotes and packet-level timestamps already carry these repeated facts.
    for row in context['recommendations']:
        for key in ('as_of', 'market_date', 'age_sessions', 'attribution_basis',
                    'recommendation_policy_id', 'recommendation_horizon_days'):
            row.pop(key, None)
        for key in ('drivers', 'drags'):
            row[key] = row[key][:1]
    for packet in context['holding_research'].values():
        for evidence in packet['evidence']:
            if evidence['source'] == 'snapshot':
                # Rating drivers/drags remain on the recommendation packet.
                evidence['detail'] = ''
    for position in context['account']['positions']:
        for key in ('current_price', 'mark_at', 'price_quality'):
            position.pop(key, None)
    if len(dump(context).encode()) > 62_000:
        # Preserve the complete citation map and cycle facts. The flat ID list
        # duplicates its keys, and missing benchmark pairs carry no extra signal.
        context.pop('evidence_ids', None)
        for edge in context['tactical']['historical_net_5_session_edge'].values():
            if not edge.get('benchmark_n'):
                edge.pop('benchmark_n', None)
                edge.pop('benchmark_excess_bps', None)
        for packet in context['holding_research'].values():
            for evidence in packet['evidence']:
                evidence.pop('publisher', None)
                evidence['detail'] = clip(evidence['detail'], 48)
    return context


def _latest_observation_channels(events):
    """Keep the latest item per independent source class, not only bullish items."""
    by_source = {}
    for event in events:
        by_source.setdefault(event['source'], event)
    return list(by_source.values())


async def build_context(pool, run, research_tickers=None):
    from alpha_agent.api.routes.paper import _read_account

    account = await pool.fetchrow('SELECT * FROM sim_account WHERE id=$1', run['account_id'])
    book = await _read_account(pool, account['user_id'], account['id'])
    book = book.model_dump()
    tactical = account.get('strategy') == STRATEGY
    cutoff = datetime.now(UTC) if tactical else None
    if tactical:
        source = await pool.fetchrow(
            "SELECT * FROM research_run WHERE run_type='daily_close' AND status='complete' "
            'AND finished_at<=$1 AND data_asof<=$1 AND scheduled_for_date<=$2 '
            'ORDER BY scheduled_for_date DESC,finished_at DESC,id DESC LIMIT 1',
            cutoff, latest_completed_xnys_session(cutoff))
    else:
        source = await get_latest_canonical_run(pool)
    config = BotConfig.model_validate(unpack(run['config_snapshot']))
    age = research_age(source, cutoff)
    research_usable = age is not None and age <= config.max_research_age_sessions
    if tactical:
        research_usable = bool(research_usable and source['scheduled_for_date'] == latest_completed_xnys_session(cutoff))
    held = [p['ticker'] for p in book['positions']]
    requested = list(dict.fromkeys(held + (research_tickers or [])))[:25]
    rows = []
    screen, alternatives = [], []
    if source and tactical:
        compact_rows = await pool.fetch(
            'SELECT ticker,tier,rank FROM rating_snapshot WHERE run_id=$1 AND eligible=true AND in_universe=true '
            'AND rank BETWEEN 1 AND 50 ORDER BY rank,ticker LIMIT 50', source['id'])
        screen = [dict(r) for r in compact_rows if valid_research_symbol(r['ticker'])]
        alternatives = detailed_alternatives(screen, held, research_tickers or [])
        requested = held + alternatives
        rows = await pool.fetch(
            'SELECT id,ticker,tier,rank,composite_z,coverage,user_visible_payload_json '
            'FROM rating_snapshot WHERE run_id=$1 AND eligible=true AND in_universe=true '
            'AND ticker=ANY($2::text[]) ORDER BY rank NULLS LAST,ticker LIMIT 28', source['id'], requested)
    elif source:
        rows = await pool.fetch(
            'SELECT id,ticker,tier,rank,composite_z,coverage,user_visible_payload_json '
            'FROM rating_snapshot WHERE run_id=$1 AND eligible=true AND in_universe=true '
            'AND (rank<=20 OR ticker=ANY($2::text[])) ORDER BY rank NULLS LAST,ticker LIMIT 45',
            source['id'], requested)
    rows = [r for r in rows if valid_research_symbol(r['ticker'])]
    symbols = list(dict.fromkeys([r['ticker'] for r in rows] + held))[:40]
    if symbols:
        await pool.execute('INSERT INTO sim_instrument(ticker) SELECT unnest($1::text[]) ON CONFLICT(ticker) DO NOTHING', symbols)
    instruments = await pool.fetch('SELECT id AS instrument_id,ticker,identity_status FROM sim_instrument WHERE ticker=ANY($1::text[]) ORDER BY id', symbols)
    instruments = [{**dict(i), 'instrument_id': str(i['instrument_id'])} for i in instruments]
    notes = await pool.fetch('SELECT ticker,note,metadata,updated_at FROM sim_bot_position_note WHERE account_id=$1 '
                             'AND ($2::timestamptz IS NULL OR updated_at>=$2) ORDER BY updated_at DESC LIMIT $3',
                             account['id'], account.get('reset_at'), 3 if tactical else 20)
    orders = await pool.fetch("SELECT id,ticker,side,qty,status,accepted_at,expires_at FROM sim_order "
                              "WHERE account_id=$1 AND cohort_id=$2 AND status='pending' ORDER BY id LIMIT 40",
                              account['id'], book['reset_count'])
    history = await pool.fetch(
        "SELECT id,created_at,status,result,context->>'research_run_id' AS research_run_id "
        "FROM sim_bot_run WHERE account_id=$1 AND id<>$2 "
        "AND status NOT IN ('queued','running') AND ($3::timestamptz IS NULL OR created_at>=$3) "
        "ORDER BY created_at DESC LIMIT 3", account['id'], run['id'], account.get('reset_at'))
    prior = []
    if source and rows and not tactical:
        prior = await pool.fetch(
            'SELECT ticker,tier,rank FROM rating_snapshot WHERE run_id=(SELECT id FROM research_run '
            "WHERE run_type='daily_close' AND status='complete' AND id<$1 ORDER BY finished_at DESC NULLS LAST,id DESC LIMIT 1) "
            'AND ticker=ANY($2::text[]) LIMIT 45', source['id'], [r['ticker'] for r in rows])
    previous = {r['ticker']: r for r in prior}
    recommendations = []
    for row in rows:
        payload = unpack(row['user_visible_payload_json'])
        recommendations.append({k: row[k] for k in ('ticker', 'tier', 'rank', 'composite_z', 'coverage')} | {
            'evidence_id': f"rating:{row['id']}",
            'as_of': str(source['data_asof']) if source and source['data_asof'] else None,
            'market_date': str(source['scheduled_for_date']) if source else None,
            'age_sessions': age, 'usable_for_new_buy': research_usable,
            'previous_tier': previous[row['ticker']]['tier'] if row['ticker'] in previous else None,
            'previous_rank': previous[row['ticker']]['rank'] if row['ticker'] in previous else None,
            **recommendation_evidence(payload)})
    quote_symbols = held + [t for t in requested if t in symbols] + [r['ticker'] for r in rows[:8]]
    quotes = await _planning_quotes(quote_symbols, book['positions'])
    evidence = {r['evidence_id']: {'ticker': r['ticker'], 'kind': 'research', 'usable_for_new_buy': research_usable}
                for r in recommendations}
    evidence.update({f"position:{p['ticker']}": {'ticker': p['ticker'], 'kind': 'position', 'usable_for_new_buy': False} for p in book['positions']})
    evidence.update({f"order:{o['id']}": {'ticker': o['ticker'], 'kind': 'order', 'usable_for_new_buy': False} for o in orders})
    observed_at = datetime.now(UTC)
    held_research = await holding_inputs(pool, held, recommendations, observed_at,
                                         source['scheduled_for_date'] if source else None, research_usable,
                                         tactical=tactical)
    tactical_context = {}
    if tactical:
        session = date.fromisoformat(market_session(observed_at)['session_date'])
        cycles = await tactical_cycles(pool, account['id'], book['reset_count'], book['positions'], session, observed_at)
        observations = await tactical_observations(pool, held + alternatives, observed_at)
        quotes_usable = all(quotes.get(t, {}).get('quality') == 'fresh' for t in held)
        for ticker, item in held_research.items():
            item['evidence'].extend(_latest_observation_channels(observations.get(ticker, [])))
            item.update(cycles[ticker], **assess_data(cycles[ticker], item['evidence'], quotes_usable=quotes_usable))
        for recommendation in recommendations:
            ticker = recommendation['ticker']
            if ticker in alternatives:
                # One official and one independent observation is enough for
                # detail; the full 50 never incur per-name research/quote calls.
                recommendation['recent_observations'] = _latest_observation_channels(observations.get(ticker, []))
        tactical_context = {'tactical': {
            'strategy': STRATEGY, 'cycle_length': CYCLE_LENGTH, 'top50_screen': screen,
            'top50_complete': {r['rank'] for r in screen} == set(range(1, 51)),
            'screen_count': len(screen), 'detailed_alternatives': alternatives,
            'configured_round_trip_fee_bps': 2 * config.fee_bps,
            'configured_round_trip_slippage_bps': 2 * config.slippage_bps,
        }}
    covered = {r['ticker'] for r in recommendations} | {t for t, item in held_research.items() if item['evidence']}
    missing_research = [t for t in (research_tickers or []) if t not in covered]
    context = {
        'schema_version': 5 if tactical else 4, 'context_id': str(run['id']), 'created_at': observed_at.isoformat(),
        **tactical_context,
        'holding_research': held_research,
        'config_version': run['config_version'], 'market': market_session(observed_at) if tactical else market_session(),
        'account': book, 'instruments': instruments, 'open_orders': [dict(o) for o in orders],
        'position_memory': [dict(n) for n in notes], 'recommendations': recommendations,
        'ranking_context': ranking_context(screen + [r for r in recommendations if r['rank'] is None or r['rank'] > 50]
                                           if tactical else recommendations, held, config.max_positions, source),
        'recent_decisions': decision_history(history),
        'evidence_ids': list(evidence), 'evidence_map': evidence, 'quotes': quotes,
        'quote_coverage': {'requested': len(quotes), 'fresh': sum(q['quality'] == 'fresh' for q in quotes.values()),
                           'unavailable': sum(q['quality'] != 'fresh' for q in quotes.values())},
        'research_run_id': source['id'] if source else None,
        'research_as_of': str(source['data_asof']) if source else None,
        'research_age_sessions': age, 'research_usable_for_new_buy': research_usable,
        'research_unavailable': missing_research,
        'warnings': ([] if source else ['no_complete_research_snapshot']) +
                    ([] if research_usable else ['research_unavailable_or_stale_no_new_buys']) +
                    ['recommendations_are_not_return_guarantees', 'unquoted_symbols_require_research_before_trading'],
    }
    if tactical:
        from alpha_agent.paper.bot_evidence import add_tactical_evidence
        await add_tactical_evidence(pool, context)
        return bound_tactical_context(context)
    return context


async def execution_context(pool, run, context, decision):
    """Refresh execution prices and balances without rewriting the model's input."""
    from alpha_agent.api.routes.paper import _read_account
    account = await pool.fetchrow('SELECT user_id FROM sim_account WHERE id=$1', run['account_id'])
    book = (await _read_account(pool, account['user_id'], run['account_id'])).model_dump()
    ids = {a.instrument_id for a in decision.actions if a.instrument_id}
    tickers = [p['ticker'] for p in book['positions']] + [i['ticker'] for i in context['instruments'] if i['instrument_id'] in ids]
    held = book['positions']
    quotes = await _planning_quotes(tickers, held)
    # Acceptance rechecks stored freezes and raw quotes under the account lock.
    complete = all(quotes.get(p['ticker'], {}).get('quality') == 'fresh' for p in held)
    book['portfolio_value'] = (
        book['cash'] + sum(quotes[p['ticker']]['price'] * p['qty'] for p in held)
        if complete else None
    )
    return {**context, 'account': book, 'quotes': quotes}
