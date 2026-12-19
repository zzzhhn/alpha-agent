"""Five-session paper policy. Planning/replay stays separate from order execution."""
from datetime import date, timedelta
from math import isfinite

from alpha_agent.market_session import is_xnys_session, next_xnys_session, xnys_sessions
from alpha_agent.paper.bot_models import BotAction, TacticalBotDecision
from alpha_agent.paper.intraday import EXECUTION_MODEL
from alpha_agent.paper.market_clock import NEW_YORK, as_utc

STRATEGY = 'tactical5'
CYCLE_LENGTH = 5
ALTERNATIVE_LIMIT = 8
POSITIVE_TIERS = {'BUY', 'OW'}


def detailed_alternatives(screen, held, requested=()):
    """Prioritize requested names from the screen, not invented model tickers."""
    by_ticker = {r['ticker']: r for r in screen if r['ticker'] not in held}
    ranked = sorted(by_ticker.values(), key=lambda r: (r['tier'] not in POSITIVE_TIERS, r['rank']))
    return list(dict.fromkeys([t for t in requested if t in by_ticker] +
                             [r['ticker'] for r in ranked]))[:ALTERNATIVE_LIMIT]


def cycle_clock(row, position_qty, session):
    """Day 1 is the actual first fill; a renewal begins the next XNYS session."""
    unknown = {'holding_sessions': None, 'cycle_sessions': None, 'remaining_sessions': None,
               'cycle_status': 'deferred', 'cycle_reason': 'position_fill_unverified'}
    if not row or row['book_qty'] != position_qty or row['fill_date'] is None:
        return unknown
    entry_session, filled_at = row['fill_date'], row['filled_at']
    if (entry_session != filled_at.astimezone(NEW_YORK).date()
            or entry_session > session or not is_xnys_session(entry_session)):
        return unknown
    renewed_at = row['reviewed_at']
    start = row['next_cycle_session'] or entry_session
    holding_sessions = len(xnys_sessions(entry_session, session))
    cycle_sessions = len(xnys_sessions(start, session)) if start <= session else 0
    return {
        'entry_order_id': row['entry_order_id'], 'entry_session': str(entry_session),
        'cycle_start_session': str(start), 'evidence_after': (renewed_at or filled_at).isoformat(),
        'holding_sessions': holding_sessions, 'cycle_sessions': cycle_sessions,
        'remaining_sessions': max(0, CYCLE_LENGTH - cycle_sessions),
        'cycle_status': ('review_due' if cycle_sessions >= CYCLE_LENGTH else
                         'renewed' if renewed_at and cycle_sessions == 0 else 'active'),
        'cycle_reason': 'evidence_confirmed' if renewed_at and not cycle_sessions else None,
        'incurred_fees_usd': row['incurred_fees_usd'],
        'incurred_slippage_usd': row['incurred_slippage_usd'],
    }


async def tactical_cycles(db, account_id, cohort_id, positions, session, asof):
    if not positions:
        return {}
    # Rebuild the current continuous episode from filled deltas instead of the
    # position row's created/updated timestamp (which also changes on marks).
    rows = await db.fetch('''
        WITH movements AS (
            SELECT id,ticker,side,qty,fill_date,filled_at,fill_price,reference_price,
                   transaction_cost,execution_model
            FROM sim_order WHERE account_id=$1 AND cohort_id=$2 AND ticker=ANY($3::text[])
                AND status='filled' AND filled_at<=$4
            UNION ALL
            -- Opening lots carry the source clock, never its fees or slippage.
            SELECT x.entry_order_id,x.ticker,'buy',x.qty,x.fill_date,x.filled_at,
                   x.mark_price,x.mark_price,0,$5
            FROM sim_bot_opening_book b CROSS JOIN LATERAL jsonb_to_recordset(b.lots)
                x(entry_order_id bigint,ticker text,qty int,fill_date date,filled_at timestamptz,mark_price float8)
            WHERE b.account_id=$1 AND b.cohort_id=$2 AND b.created_at<=$4 AND x.ticker=ANY($3::text[])
        ), fills AS MATERIALIZED (
            SELECT *,
                   SUM(CASE side WHEN 'buy' THEN qty ELSE -qty END) OVER (
                     PARTITION BY ticker ORDER BY filled_at,id) AS running_qty,
                   SUM(CASE side WHEN 'buy' THEN qty ELSE -qty END) OVER (
                     PARTITION BY ticker) AS book_qty
            FROM movements
        ), entries AS (
            SELECT DISTINCT ON (ticker) ticker,id,fill_date,filled_at,book_qty FROM fills
            WHERE side='buy' AND running_qty=qty ORDER BY ticker,filled_at DESC,id DESC
        ), costs AS (
            SELECT e.ticker,
                 CASE WHEN bool_and(f.transaction_cost IS NOT NULL) THEN SUM(f.transaction_cost) END AS fees,
                 CASE WHEN bool_and(f.fill_price>0 AND f.reference_price>0
                     AND f.execution_model=$5)
                 AND count(f.fill_price)=count(*) AND count(f.reference_price)=count(*) THEN
                     SUM(f.qty * CASE f.side WHEN 'buy' THEN f.fill_price-f.reference_price
                                               ELSE f.reference_price-f.fill_price END) END AS slippage
            FROM entries e JOIN fills f ON f.ticker=e.ticker AND (f.filled_at,f.id)>=(e.filled_at,e.id)
            GROUP BY e.ticker
        )
        SELECT e.ticker,e.id AS entry_order_id,e.fill_date,e.filled_at,e.book_qty,
               c.fees AS incurred_fees_usd,c.slippage AS incurred_slippage_usd,r.reviewed_at,r.next_cycle_session
        FROM entries e JOIN costs c ON c.ticker=e.ticker
        LEFT JOIN LATERAL (
            SELECT reviewed_at,next_cycle_session FROM sim_bot_tactical_renewal
            WHERE account_id=$1 AND cohort_id=$2 AND ticker=e.ticker AND entry_order_id=e.id AND reviewed_at<=$4
            ORDER BY next_cycle_session DESC LIMIT 1
        ) r ON true
        ''', account_id, cohort_id, [p['ticker'] for p in positions], asof, EXECUTION_MODEL)
    by_ticker = {r['ticker']: r for r in rows}
    return {p['ticker']: cycle_clock(by_ticker.get(p['ticker']), p['qty'], session) for p in positions}


async def tactical_observations(db, tickers, asof):
    """Bounded, already-stored point-in-time observations; no remote enrichment."""
    if not tickers:
        return {}
    rows = await db.fetch('''
        SELECT t.ticker, n.id, n.published_at, n.fetched_at AS observed_at,
               left(n.headline,160) AS detail, 'company_news' AS source, left(n.source,60) AS publisher,
               CASE WHEN n.llm_processed_at<=$2 AND n.impact_bucket IN ('medium','high')
                         THEN n.direction_bucket END AS direction
        FROM unnest($1::text[]) t(ticker) CROSS JOIN LATERAL (
            SELECT * FROM news_items WHERE ticker=t.ticker AND fetched_at<=$2
                AND published_at BETWEEN $3 AND $2 ORDER BY published_at DESC,id DESC LIMIT 2
        ) n
        UNION ALL
        SELECT t.ticker, o.id, o.published_at, o.first_seen_at, left(o.title,160), 'official_event', o.source,
               NULL::text
        FROM unnest($1::text[]) t(ticker) CROSS JOIN LATERAL (
            SELECT * FROM official_event_watch o WHERE o.ticker=t.ticker AND o.first_seen_at<=$2
                AND o.status='observed' AND o.published_at BETWEEN $3 AND $2
                AND o.published_at_quality IN ('sec_accepted','source_timestamp')
                AND o.kind IN ('management_change','earnings','guidance','merger_acquisition','regulatory')
                AND NOT EXISTS (SELECT 1 FROM official_event_watch newer
                    WHERE newer.ticker=o.ticker AND newer.source=o.source AND newer.source_key=o.source_key
                    AND newer.first_seen_at<=$2 AND (newer.first_seen_at,newer.id)>(o.first_seen_at,o.id))
            ORDER BY o.first_seen_at DESC,o.id DESC LIMIT 2
        ) o
        ORDER BY ticker,published_at DESC,source,id DESC
        ''', tickers, asof, asof - timedelta(days=10))
    by_ticker = {t: [] for t in tickers}
    for row in rows:
        by_ticker[row['ticker']].append({
            'id': f"{row['source']}:{row['id']}", 'source': row['source'], 'publisher': row['publisher'],
            'published_at': row['published_at'].isoformat(), 'observed_at': row['observed_at'].isoformat(),
            'date': str(row['published_at'].astimezone(NEW_YORK).date()), 'detail': row['detail'],
            'direction': row['direction'],
        })
    return by_ticker


def assess_data(cycle, evidence, *, quotes_usable):
    """Categorize evidence mechanically; the model still has to confirm causality."""
    official_rating = next((item for item in evidence if item['source'] == 'snapshot'), None)
    factor = next((item for item in evidence if item['source'] == 'holding_factor'), None)
    observations = [item for item in evidence if item['source'] in {'company_news', 'official_event'}]
    supporting_news = [item['id'] for item in observations if item.get('direction') == 'bullish']
    positive_factor = factor and isfinite(factor.get('z', 0)) and factor.get('z', 0) > 0
    if official_rating:
        positive = [official_rating['id']] if official_rating.get('tier') in POSITIVE_TIERS else []
        corroboration = []
    elif positive_factor and supporting_news:
        positive, corroboration = [factor['id']], supporting_news
    else:
        positive, corroboration = [], []
    baseline = as_utc(cycle['evidence_after']) if cycle.get('evidence_after') else None
    new = [item['id'] for item in observations if baseline and item.get('direction') != 'bearish'
           and as_utc(item['published_at']) > baseline and as_utc(item['observed_at']) > baseline]
    return {
        'research_complete': bool(official_rating or (factor and observations)),
        'quotes_usable': quotes_usable,
        'positive_evidence_ids': positive, 'corroborating_evidence_ids': corroboration,
        'new_evidence_ids': new,
    }


def fault_reviews(context, reason):
    """A failed review cannot renew or turn an overdue position into an exit."""
    return {ticker: {**item, 'status': 'not_confirmed' if item['evidence'] else 'insufficient',
                     'citation': None, 'cycle_status': 'deferred',
                     'cycle_reason': item.get('cycle_reason') if item.get('cycle_status') == 'deferred' else reason}
            for ticker, item in context.get('holding_research', {}).items()}


def review_tactical(context, decision):
    """Pure no-order replay of the worker's exact tactical policy and receipts."""
    if decision.decision == 'research':
        return decision, fault_reviews(context, 'model_requested_research'), []
    inputs = context.get('holding_research', {})
    session = date.fromisoformat(context['market']['session_date'])
    by_ticker = {i['ticker']: str(i['instrument_id']) for i in context['instruments']}
    targets = {str(a.instrument_id): a for a in decision.actions if a.type == 'set_target_weight'}
    used_ids = {a.action_id for a in decision.actions}
    choices = {h.ticker: h for h in decision.holding_decisions}
    reviews, generated, renewals = {}, [], []
    blocked_targets = set()
    for ticker, item in inputs.items():
        instrument = by_ticker.get(ticker)
        target = targets.get(instrument)
        choice = choices.get(ticker)
        offered = {e['id'] for e in item['evidence']}
        cited = set(choice.evidence_ids) if choice else set()
        # A secondary position reference is harmless for a routine hold, but
        # is never research. Do not turn a previously deferred expiry into a
        # sale/renewal by relaxing its stricter evidence contract.
        position_ref = f'position:{ticker}'
        position = context.get('evidence_map', {}).get(position_ref) or {}
        if (choice and choice.decision == 'hold' and item['cycle_status'] not in ('review_due', 'deferred')
                and position.get('kind') == 'position' and position.get('ticker') == ticker):
            cited.discard(position_ref)
        confirmed = bool(cited and cited <= offered)
        current_evidence = [e['id'] for e in item['evidence'] if e['id'] in cited]
        base_evidence = any(e['id'] in cited and e['source'] in {'snapshot', 'holding_factor'}
                            for e in item['evidence'])
        can_hold = (confirmed and choice.decision == 'hold' and not target
                    and decision.no_trade_reason != 'evidence_insufficient')
        receipt = {**item, 'status': ('target_proposed' if target else 'reviewed_hold' if can_hold else
                                     'not_confirmed' if offered else 'insufficient'),
                   'citation': current_evidence[0] if can_hold and current_evidence else None}
        reviews[ticker] = receipt
        if item['cycle_status'] not in {'review_due', 'deferred'}:
            continue
        blocked_targets.add(instrument)
        if item['cycle_status'] == 'deferred' or not instrument:
            reason = item.get('cycle_reason') or 'position_fill_unverified'
        elif not item['research_complete']:
            reason = 'current_research_unavailable'
        elif not item['quotes_usable']:
            reason = 'execution_quote_unavailable'
        elif choice and (choice.decision == 'defer' or (choice.decision == 'renew' and target)):
            reason = 'model_review_deferred'
        elif decision.no_trade_reason == 'evidence_insufficient' or not confirmed or not base_evidence:
            reason = 'model_review_unconfirmed'
        else:
            positive = set(item['positive_evidence_ids'])
            new = set(item['new_evidence_ids'])
            corroborating = set(item['corroborating_evidence_ids'])
            if (choice.decision == 'renew' and positive & cited and new & cited
                    and (not corroborating or corroborating & cited)):
                next_session = str(next_xnys_session(session))
                receipt.update(status='reviewed_hold', citation=next(e for e in current_evidence if e in positive),
                               cycle_status='renewed', cycle_reason='evidence_confirmed', cycle_sessions=0,
                               remaining_sessions=CYCLE_LENGTH, cycle_start_session=next_session,
                               renewal_evidence_ids=sorted(cited))
                renewals.append({'ticker': ticker, 'entry_order_id': item['entry_order_id'],
                                 'next_cycle_session': next_session})
                continue
            reason = ('no_positive_support' if not positive else 'no_new_evidence' if not new else
                      'model_exit' if choice.decision == 'exit' else 'renewal_not_confirmed')
            base_id = action_id = f'tact-expiry-{instrument}'
            for suffix in range(1, 22):
                if action_id not in used_ids:
                    break
                action_id = f'{base_id}-{suffix}'
            used_ids.add(action_id)
            evidence_ids = [f'position:{ticker}']
            evidence_ids.extend(e for e in current_evidence if e in context.get('evidence_map', {}))
            generated.append(BotAction(action_id=action_id, instrument_id=instrument, target_weight=0,
                                       evidence_ids=evidence_ids, reason='五交易日到期，复核未确认续持。'))
            receipt.update(status='target_proposed', citation=None, cycle_status='exit_proposed',
                           cycle_reason=reason, exit_action_id=action_id)
            continue
        receipt.update(status='not_confirmed' if offered else 'insufficient', citation=None,
                       cycle_status='deferred', cycle_reason=reason)

    actions = generated + [a for a in decision.actions if a.instrument_id not in blocked_targets]
    if actions != decision.actions:
        summary = ('五交易日到期，逐股复核后提出退出目标；是否成交以订单回执为准。' if generated else
                   '到期持仓复核暂缓，未替这些持仓提交目标。')
        update = decision.model_dump() | {'actions': actions[:20], 'summary': summary,
                                          'decision': 'rebalance' if actions else 'no_trade',
                                          'no_trade_reason': None if actions else 'evidence_insufficient'}
        decision = TacticalBotDecision.model_validate(update)
    return decision, reviews, renewals


async def persist_tactical_result(db, run, result, summary, context, renewals, next_stage):
    from alpha_agent.paper.bot_store import dump

    # Persist the same reviewed decision receipt and clock reset atomically.
    # A stale worker cannot renew, and retrying a run cannot add a second cycle.
    return await db.fetchval('''
        WITH saved AS (
            UPDATE sim_bot_run r SET result=$3::jsonb,summary=$4,stage=$8
            FROM sim_account a,sim_bot_config c
            WHERE r.id=$1 AND r.lease_token=$2 AND r.status='running' AND r.lease_until>now()
                AND r.stage IN ('deciding','researching') AND r.expires_at>now()
                AND a.id=r.account_id AND a.status='active' AND a.strategy='tactical5' AND a.reset_count=$5
                AND c.account_id=r.account_id AND c.config_version=r.config_version
            RETURNING r.id,r.account_id
        ), renewals AS (
            INSERT INTO sim_bot_tactical_renewal(account_id,cohort_id,ticker,entry_order_id,renewed_by_run_id,
                                               reviewed_at,next_cycle_session)
            SELECT saved.account_id,$5,j.ticker,j.entry_order_id,saved.id,$6,j.next_cycle_session
            FROM saved CROSS JOIN jsonb_to_recordset($7::jsonb) j(
                ticker text,entry_order_id bigint,next_cycle_session date)
            ON CONFLICT DO NOTHING
        ) SELECT id FROM saved
        ''', run['id'], run['lease_token'], dump(result), summary,
        context['account']['reset_count'], as_utc(context['created_at']), dump(renewals), next_stage)
