import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlertGroupReadWindow } from "../AlertGroupReadWindow";
import { fetchAlertWindow } from "../alert-inbox-window";
import {
  appendAlertInboxPage,
  applyInboxAlertState,
  fetchAlertInbox,
  type AlertInboxItem,
  type AlertInboxResponse,
  type AlertTriageState,
} from "@/lib/api/alertsFeed";
import { apiGet, apiPost } from "@/lib/api/client";

vi.mock("@/lib/api/client", () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));

const open: AlertTriageState = {
  status: "open", snooze_until: null, resolved_at: null, note: null, updated_at: null,
};
const resolved: AlertTriageState = { ...open, status: "resolved" };
const userId = "101";
const headers = { "X-Alpha-Expected-User": userId };

function group(overrides: Partial<AlertInboxItem> = {}): AlertInboxItem {
  return {
    id: 51, ticker: "AAPL", type: "rating_change", payload: null, dedup_bucket: 51,
    created_at: "2026-11-11T05:15:00Z", first_seen_at: "2026-11-11T05:01:00Z",
    last_seen_at: "2026-11-11T05:15:00Z", member_ids: [51, 1], occurrences: 2,
    group_id: "AAPL-rating-2026-11-11", group_token: "read-window",
    severity: "critical", relevance: "position", triage_score: 90, freshness_score: 80,
    confidence_score: 80, confidence: "high", source_count: 3, stale: false,
    context: {
      in_position: true, in_recommendation: false, in_watchlist: false,
      recommendation_rank: null, recommendation_run_id: null, recommendation_market_date: null,
    },
    state: open,
    ...overrides,
  };
}

afterEach(() => vi.resetAllMocks());

describe("alert group windows", () => {
  it("renders both timestamps and the number of members covered by actions", () => {
    const html = renderToStaticMarkup(
      <AlertGroupReadWindow item={group()} locale="zh" formatTime={iso => iso.slice(11, 16)} />,
    );
    expect(html).toContain('dateTime="2026-11-11T05:01:00Z">05:01');
    expect(html).toContain('dateTime="2026-11-11T05:15:00Z">05:15');
    expect(html).toContain("处理和撤销只覆盖本次读取的 2 条");
  });

  it("uses the same observed group credential for the undo even after refresh", async () => {
    const item = group({ member_ids: Array.from({ length: 201 }, (_, index) => index + 1) });
    vi.mocked(apiPost)
      .mockResolvedValueOnce({ state: resolved, updated: 201, undo_token: "original-receipt" })
      .mockResolvedValueOnce({ state: open, updated: 201, undo_token: null });
    const receipt = await applyInboxAlertState(userId, item, { status: "resolved", snooze_until: null });
    item.group_token = "refreshed-window";
    item.member_ids?.push(999);
    expect(receipt.updated).toBe(201);
    expect(await receipt.undo?.()).toEqual(open);
    expect(apiPost).toHaveBeenNthCalledWith(1, "/api/alerts/state/group", {
      group_token: "read-window", status: "resolved", snooze_until: null,
    }, headers);
    expect(apiPost).toHaveBeenNthCalledWith(2, "/api/alerts/state/group/undo", {
      group_token: "read-window", undo_token: "original-receipt",
    }, headers);
  });

  it("keeps sending explicit ids when an older server returns no group credential", async () => {
    vi.mocked(apiPost).mockResolvedValueOnce({ updated: 2, states: { 51: resolved } });
    const receipt = await applyInboxAlertState(userId, group({ group_token: undefined }), { status: "resolved" });
    expect(receipt.state).toEqual(resolved);
    expect(apiPost).toHaveBeenCalledWith("/api/alerts/state/batch", { alert_ids: [51, 1], status: "resolved" }, headers);
    vi.mocked(apiPost).mockResolvedValueOnce({ updated: 2, states: { 51: open } });
    expect(await receipt.undo?.()).toEqual(open);
    expect(apiPost).toHaveBeenLastCalledWith("/api/alerts/state/batch",
      { alert_ids: [51, 1], status: "open", snooze_until: null, note: null }, headers);
  });

  it("requests the next group page and keeps separate New York dates for the same ticker", async () => {
    const current: AlertInboxResponse = {
      alerts: [group()], counts: { needs_action: 1, watch: 0, record: 0, resolved: 0 },
      as_of: "2026-11-11T06:00:00Z", source_status: "fresh", next_offset: 50,
    };
    const oldDay = group({
      id: 2, group_id: "AAPL-rating-2026-11-10", group_token: "prior-day-window",
      created_at: "2026-11-11T04:59:00Z", first_seen_at: "2026-11-11T04:59:00Z",
      last_seen_at: "2026-11-11T04:59:00Z", occurrences: 1, member_ids: [2],
    });
    const olderPage = { ...current, next_offset: null, alerts: [
      group({ id: 52, group_token: "duplicate-from-live-page" }), oldDay,
    ] };
    vi.mocked(apiGet).mockResolvedValue(olderPage);
    const page = await fetchAlertInbox(userId, 50, current.next_offset ?? 0);
    expect(apiGet).toHaveBeenCalledWith("/api/alerts/inbox?limit=50&offset=50", { headers });
    const merged = appendAlertInboxPage(current, page);
    expect(merged.alerts.map(item => item.group_token)).toEqual(["read-window", "prior-day-window"]);
    expect(merged.next_offset).toBeNull();
  });

  it("reloads the previously read pages using fresh cursors", async () => {
    const first: AlertInboxResponse = {
      alerts: [group()], counts: { needs_action: 1, watch: 0, record: 0, resolved: 0 },
      as_of: "2026-11-11T06:00:00Z", source_status: "fresh", next_offset: 48,
    };
    const older = group({ id: 2, group_id: "older-group", group_token: "older-window" });
    vi.mocked(apiGet)
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, alerts: [older], next_offset: null });

    const restored = await fetchAlertWindow(userId, 3);
    expect(restored.pages).toBe(2);
    expect(restored.data.alerts.map(item => item.id)).toEqual([51, 2]);
    expect(apiGet).toHaveBeenCalledTimes(2);
    expect(apiGet).toHaveBeenNthCalledWith(1, "/api/alerts/inbox?limit=50", { headers });
    expect(apiGet).toHaveBeenNthCalledWith(2, "/api/alerts/inbox?limit=50&offset=48", { headers });
  });
});
