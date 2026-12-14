"""Read-only planning evidence and per-symbol explanations, never order instructions."""
from datetime import datetime


def comparisons(held, candidates, edges, switch_bps):
    """Compare a switch with keeping the same notional invested, not a rank gap."""
    eligible = [t for t in candidates if edges.get(t, {}).get('status') == 'estimated']
    # Prefer the strongest lower bound, not the largest noisy point estimate.
    best = max(eligible, key=lambda t: edges[t]['low_bps'], default=None)
    if not candidates:
        return []
    result = []
    for ticker in held:
        current = edges.get(ticker, {})
        ready = best is not None and current.get('status') == 'estimated'
        result.append({
            'held': ticker, 'candidate': best or candidates[0],
            'advantage_bps': round(edges[best]['net_bps'] - current['net_bps'] - switch_bps, 2) if ready else None,
            'status': 'estimated' if ready else 'insufficient',
        })
    return result


async def add_tactical_evidence(pool, context):
    from alpha_agent.paper.bot_edge import historical_edges

    plan = context['tactical']
    held = list(context['holding_research'])
    alternatives = plan['detailed_alternatives']
    cost = plan['configured_round_trip_fee_bps'] + plan['configured_round_trip_slippage_bps']
    edges = await historical_edges(pool, held + alternatives, datetime.fromisoformat(context['created_at']), cost)
    eligible = [r['ticker'] for r in context['recommendations']
                if r['ticker'] in alternatives and r['tier'] in ('BUY', 'OW') and r.get('usable_for_new_buy')
                and context['quotes'].get(r['ticker'], {}).get('quality') == 'fresh']
    plan.update(
        mode='manage' if held else 'open_from_cash',
        eligible_candidates=eligible,
        historical_net_5_session_edge=edges,
        historical_edge_status='estimated' if any(e['status'] == 'estimated' for e in edges.values()) else 'insufficient',
        comparisons=comparisons(held, eligible, edges, cost),
    )


def ticker_reviews(context, result):
    """Expose only facts actually frozen for this run, including on historical failures."""
    plan = context.get('tactical') or {}
    held = context.get('holding_research') or {}
    recs = {r['ticker']: r for r in context.get('recommendations', [])}
    candidates = plan.get('detailed_alternatives')
    if candidates is None:
        candidates = [t for t in recs if t not in held and t in context.get('quotes', {})][:8]
    decision = result.get('decision') or {}
    models = {r['ticker']: r.get('reason') for r in decision.get('holding_decisions', [])}
    targets = {str(a.get('instrument_id')): a for a in decision.get('actions', [])
               if a.get('type', 'set_target_weight') == 'set_target_weight'}
    actions = {i['ticker']: targets[str(i['instrument_id'])] for i in context.get('instruments', [])
               if str(i['instrument_id']) in targets}
    pairs = {p['held']: p for p in plan.get('comparisons', [])}
    rows = []
    for ticker in dict.fromkeys([*held, *candidates]):
        receipt = (result.get('holding_reviews') or {}).get(ticker, {})
        rec = recs.get(ticker, {})
        if result.get('outcome_reason') in ('output_truncated', 'model_empty_response'):
            reason = result['outcome_reason']
        elif not decision or decision.get('decision') == 'research':
            reason = 'decision_unavailable'
        elif receipt.get('cycle_status') in ('deferred', 'renewed', 'exit_proposed'):
            reason = 'review_deferred' if receipt['cycle_status'] == 'deferred' else receipt['cycle_status']
        elif ticker in actions:
            reason = 'target_proposed'
        elif ticker in held:
            reason = receipt.get('status', 'not_confirmed')
        elif not rec.get('usable_for_new_buy'):
            reason = 'research_unavailable'
        elif rec.get('tier') not in ('BUY', 'OW'):
            reason = 'not_positive'
        elif context.get('quotes', {}).get(ticker, {}).get('quality') != 'fresh':
            reason = 'quote_unavailable'
        else:
            reason = 'not_selected'
        row = {'ticker': ticker, 'role': 'held' if ticker in held else 'candidate', 'reason': reason}
        explanation = (models.get(ticker) if ticker in held else decision.get('candidate_reasons', {}).get(ticker))
        explanation = explanation or actions.get(ticker, {}).get('reason')
        if explanation:
            row['model_reason'] = explanation
        edge = (plan.get('historical_net_5_session_edge') or {}).get(ticker)
        if edge:
            row['edge'] = edge
        if ticker in pairs:
            row['comparison'] = pairs[ticker]
        rows.append(row)
    return rows
