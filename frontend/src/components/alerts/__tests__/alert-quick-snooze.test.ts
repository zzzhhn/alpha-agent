import { describe, expect, it } from "vitest";
import type { AlertInboxItem } from "@/lib/api/alertsFeed";
import { canQuickSnooze } from "../alert-quick-snooze";

const now = Date.parse("2026-12-07T06:00:00Z");
const credential = (claims: object) => `header.${Buffer.from(JSON.stringify({ kind: "window", ids: [7], ...claims })).toString("base64url")}.signature`;
const candidate: AlertInboxItem = {
  id: 7, ticker: "AMD", type: "rating_change", payload: null, dedup_bucket: 7,
  created_at: "2026-12-07T05:00:00Z", occurrences: 1, member_ids: [7], group_token: credential({}),
  severity: "warning", relevance: "recommendation", triage_score: 62, freshness_score: 90,
  confidence_score: 72, confidence: "medium", source_count: 2, stale: false,
  context: {
    in_position: false, in_recommendation: true, in_watchlist: false,
    recommendation_rank: 4, recommendation_run_id: null, recommendation_market_date: null,
  },
  state: { status: "open", snooze_until: null, resolved_at: null, note: null, updated_at: null },
};

describe("inline alert snooze eligibility", () => {
  it("accepts an open, actionable, single-candidate read window", () => {
    expect(canQuickSnooze(candidate, "needs_action", now)).toBe(true);
    expect(canQuickSnooze({ ...candidate, group_token: credential({ exp: now / 1000 + 1 }) }, "needs_action", now)).toBe(true);
  });

  it.each<Partial<AlertInboxItem>>([
    { severity: "critical" }, { relevance: "position" }, { relevance: "market" },
    { context: { ...candidate.context, in_position: true } },
    { context: { ...candidate.context, in_recommendation: false } },
    { triage_score: 44 }, { stale: true }, { occurrences: 2 }, { member_ids: [7, 8] },
    { state: { ...candidate.state, status: "snoozed" } },
    { group_token: null }, { group_token: "not-a-token" }, { group_token: credential({ ids: [8] }) },
    { group_token: credential({ exp: now / 1000 }) },
  ])("keeps ineligible alerts in the inspector path (%o)", (overrides) => {
    expect(canQuickSnooze({ ...candidate, ...overrides }, "needs_action", now)).toBe(false);
  });

  it("does not expose the action in other queues", () => {
    expect(canQuickSnooze(candidate, "watch", now)).toBe(false);
  });
});
