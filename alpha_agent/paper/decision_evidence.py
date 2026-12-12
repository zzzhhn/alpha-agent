"""Read-only shadow review of the *frozen* bot context, never an execution dependency."""

import re
from datetime import timedelta

from fastapi import HTTPException

from alpha_agent.paper.bot_store import bot_account, unpack
from alpha_agent.paper.market_clock import as_utc

_OFFICIAL_EVENT_ID = re.compile(r"official_event:[0-9]+")
_TICKER = re.compile(r"[A-Z0-9^][A-Z0-9.^=\-]{0,19}")


def _record(value):
    return value if isinstance(value, dict) else {}


def _items(value):
    return value if isinstance(value, list) else []


def frozen_official_events(context, result):
    """Project proven input IDs, not event prose or evidence of provider delivery."""
    tickers_by_id = {}
    held_tickers_by_id = {}

    def add(ticker, evidence, *, held=False):
        if not isinstance(ticker, str) or not _TICKER.fullmatch(ticker):
            return
        for value in _items(evidence):
            item = _record(value)
            event_id = item.get("id")
            if (item.get("source") == "official_event" and isinstance(event_id, str)
                    and _OFFICIAL_EVENT_ID.fullmatch(event_id)):
                tickers_by_id.setdefault(event_id, set()).add(ticker)
                if held:
                    held_tickers_by_id.setdefault(event_id, set()).add(ticker)

    for ticker, packet in _record(context.get("holding_research")).items():
        add(ticker, _record(packet).get("evidence"), held=True)
    for value in _items(context.get("recommendations")):
        row = _record(value)
        add(row.get("ticker"), row.get("recent_observations"))

    # The persisted decision may have gone through policy review. An ID counts
    # here only when the persisted citation can be matched to its frozen symbol.
    decision = _record(result.get("decision"))
    cited = set()

    def collect(ticker, ids):
        if not isinstance(ticker, str):
            return
        for event_id in _items(ids):
            if isinstance(event_id, str) and ticker in tickers_by_id.get(event_id, ()):
                cited.add(event_id)

    for value in _items(decision.get("holding_decisions")):
        review = _record(value)
        collect(review.get("ticker"), review.get("evidence_ids"))
    symbols = {
        str(row["instrument_id"]): row.get("ticker")
        for row in map(_record, _items(context.get("instruments"))) if "instrument_id" in row
    }
    for value in _items(decision.get("actions")):
        action = _record(value)
        if action.get("type", "set_target_weight") == "set_target_weight":
            collect(symbols.get(str(action.get("instrument_id"))), action.get("evidence_ids"))
    # Older decisions cite unchanged holdings with a flat list. Match only an
    # occurrence with an unambiguous held symbol, never candidate-only evidence.
    for event_id in _items(decision.get("hold_evidence_ids")):
        if isinstance(event_id, str) and len(held_tickers_by_id.get(event_id, ())) == 1:
            cited.add(event_id)

    return [
        {"id": event_id, "tickers": sorted(tickers),
         "cited_in_recorded_decision": (event_id in cited) if decision else None}
        for event_id, tickers in sorted(tickers_by_id.items())
    ]


def screen_actions(context, result):
    """A rating/rank is not a forecast. Reductions are kept separate from proposed buys."""
    symbols = {str(i.get("instrument_id")): i.get("ticker") for i in context.get("instruments", [])}
    recs = {r.get("ticker"): r for r in context.get("recommendations", [])}
    positions = {p.get("ticker"): p for p in context.get("account", {}).get("positions", [])}
    nav = context.get("account", {}).get("portfolio_value")
    actions = []
    for a in (result.get("decision") or {}).get("actions") or []:
        if a.get("type") != "set_target_weight":
            continue
        ticker = symbols.get(str(a.get("instrument_id")))
        rec = recs.get(ticker, {})
        quote = (context.get("quotes") or {}).get(ticker) or {}
        qty = positions.get(ticker, {}).get("qty", 0)
        target = a.get("target_weight")
        known_weight = (
            0
            if not qty
            else (
                qty * quote["price"] / nav
                if nav and quote.get("price") and quote.get("quality") == "fresh"
                else None
            )
        )
        if ticker is None or target is None:
            reason = "insufficient_evidence"
        elif qty and (target == 0 or (known_weight is not None and target < known_weight)):
            reason = "review_risk_reduction"
        elif known_weight is None:
            reason = "insufficient_evidence"
        elif target == known_weight:
            reason = "unchanged"
        else:
            used = {i for i in a.get("evidence_ids", []) if isinstance(i, str)}
            tier_change = bool(
                rec.get("previous_tier")
                and rec.get("tier")
                and rec["previous_tier"] != rec["tier"]
                and rec.get("evidence_id") in used
            )
            reason = "review_rating_change" if tier_change else "withhold_unproven_replacement"
        actions.append({"ticker": ticker, "disposition": reason})
    return actions


async def decision_evidence(pool, user_id, account_id, run_id):
    await bot_account(pool, user_id, account_id)
    row = await pool.fetchrow(
        "SELECT context,result FROM sim_bot_run WHERE id=$1 AND account_id=$2", run_id, account_id
    )
    if row is None:
        raise HTTPException(404, "Run not found")
    context, result = _record(unpack(row["context"])), _record(unpack(row["result"]))
    cutoff = context.get("created_at")
    try:
        at = as_utc(cutoff)
    except (TypeError, ValueError):
        at = cutoff = None
    # Keep the legacy flat projection for old consumers. It is not delivery
    # evidence, and current tactical snapshots use the nested projection below.
    seen = [
        key
        for key in _items(context.get("evidence_ids"))
        if isinstance(key, str) and key.startswith("official:")
    ]
    comparable = []
    if at is not None:
        tickers = [i["ticker"] for i in context.get("instruments", []) if i.get("ticker")]
        comparable = await pool.fetch(
            "SELECT ticker,title,first_seen_at FROM official_event_watch WHERE ticker=ANY($1::text[]) "
            "AND first_seen_at BETWEEN $2 AND $3 ORDER BY first_seen_at DESC,id DESC LIMIT 8",
            tickers,
            at - timedelta(days=2),
            at,
        )
    return {
        "context_at": cutoff,
        "seen_event_ids": seen,
        "shadow_events_known_by_then": [dict(x) for x in comparable],
        "actions": screen_actions(context, result),
        "context_available": at is not None,
        "frozen_official_events": frozen_official_events(context, result) if at is not None else None,
        "frozen_context_includes_expansion": (
            bool(_record(context.get("previous_research_request"))) if at is not None else None
        ),
    }
