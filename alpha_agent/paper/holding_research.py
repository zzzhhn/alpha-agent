"""Point-in-time research for owned symbols, independent of the trading universe."""
from math import isfinite
from zoneinfo import ZoneInfo

from alpha_agent.data.security_identity import valid_research_symbol
from alpha_agent.market_session import latest_completed_xnys_session


async def holding_inputs(db, held, recommendations, asof, research_day, usable, *, tactical=False):
    ranked = {r["ticker"]: r for r in recommendations}
    inputs = {}
    expected = latest_completed_xnys_session(asof)
    for t in dict.fromkeys(held):
        r = ranked.get(t)
        evidence = []
        if r and usable and research_day == expected and valid_research_symbol(t, expected):
            signals = (r.get("drivers") or []) + (r.get("drags") or [])
            if ((tactical and r.get('tier') in {'BUY', 'OW', 'HOLD', 'UW', 'SELL'}) or
                    (not tactical and signals)):
                observation = dict(id=r["evidence_id"], source="snapshot", date=str(expected),
                                   detail=" / ".join(signals[:5]))
                if tactical:
                    observation['tier'] = r['tier']
                evidence.append(observation)
        inputs[t] = dict(in_snapshot=r is not None, evidence=evidence)
    missing = [t for t, v in inputs.items() if not v["evidence"] and valid_research_symbol(t, expected)]
    if not missing:
        return inputs
    # The slow cron covers more stocks than the published ranking. Use its observed
    # factor, not a synthetic tier/rank from its partial composite. Check BOTH the
    # underlying price-panel session and when the observation was available.
    rows = await db.fetch("""
        SELECT DISTINCT ON (s.ticker) s.ticker,s.fetched_at,f->>'z' AS z,
               left(f#>>'{raw,factor_source,expression}',160) AS expression
        FROM daily_signals_slow s
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.breakdown->'breakdown')='array'
            THEN s.breakdown->'breakdown' ELSE '[]'::jsonb END) f
        WHERE s.ticker=ANY($1::text[]) AND s.date BETWEEN $2 AND $3 AND s.fetched_at<=$4
          AND f->>'signal'='factor' AND f->>'error' IS NULL AND jsonb_typeof(f->'z')='number'
          AND f#>>'{raw,factor_source,data_date}'=$5
        ORDER BY s.ticker,s.fetched_at DESC,s.date DESC
        """, missing, expected, asof.astimezone(ZoneInfo("America/New_York")).date(), asof, str(expected))
    for row in rows:
        z = float(row["z"])
        if isfinite(z):
            t = row["ticker"]
            observation = dict(id=f"held-factor:{t}:{expected}", source="holding_factor",
                date=str(expected), observed_at=row["fetched_at"].isoformat(),
                detail=f"factor z = {z:+.3f}" + (f" · {row['expression']}" if row["expression"] else ""))
            if tactical:
                observation['z'] = z
            inputs[t]['evidence'].append(observation)
    return inputs


def review_receipts(inputs, decision, instruments):
    targets = {str(a.get("instrument_id")) for a in decision.get("actions", [])
               if a.get("type", "set_target_weight") == "set_target_weight"}
    targeted = {i["ticker"] for i in instruments if str(i["instrument_id"]) in targets}
    cited = set(decision.get("hold_evidence_ids") or [])
    can_hold = (decision.get("decision") == "rebalance" or (
        decision.get("decision") == "no_trade" and decision.get("no_trade_reason") == "keep_positions"))
    result = {}
    for t, item in inputs.items():
        ev = item["evidence"]
        match = next((e["id"] for e in ev if e["id"] in cited), None)
        status = ("target_proposed" if t in targeted else "insufficient" if not ev
                  else "reviewed_hold" if match and can_hold else "not_confirmed")
        result[t] = {**item, "status": status, "citation": match if status == "reviewed_hold" else None}
    return result
