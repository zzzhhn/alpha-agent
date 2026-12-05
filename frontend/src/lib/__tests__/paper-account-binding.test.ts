import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelOrder, fetchAttribution, fetchEquityCurve, fetchOrders, fetchPaperAccount, placeOrder, resetAccount } from "../api/paper";
import { createPaperAccount, fetchBotOrders, patchPaperAccount, resetPaperBotAccount } from "../api/paper-bot";

const order = { ticker: "NVDA", side: "buy", order_type: "market", qty: 2 } as const;

afterEach(() => vi.unstubAllGlobals());

describe("paper account preconditions", () => {
  it("binds reads and every human paper write to the displayed account owner", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementation(async (_path, init) => init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({}));
    vi.stubGlobal("fetch", fetcher);
    await fetchPaperAccount("101");
    await fetchOrders("101", { offset: 5 });
    await placeOrder("101", order);
    await cancelOrder("101", 6);
    await resetAccount("101");
    await fetchBotOrders("202", 7, 5, 10);
    expect(fetcher.mock.calls.map(([path, init]) => [
      path, init?.method ?? "GET", new Headers(init?.headers).get("X-Alpha-Expected-User"),
    ])).toEqual([
      ["/api/paper/account", "GET", "101"],
      ["/api/paper/orders?offset=5", "GET", "101"],
      ["/api/paper/order", "POST", "101"],
      ["/api/paper/order/6", "DELETE", "101"],
      ["/api/paper/reset", "POST", "101"],
      ["/api/paper/accounts/7/orders?limit=5&offset=10", "GET", "202"],
    ]);
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body))).toEqual(order);
  });

  it("reports an account-switch conflict without retrying or dropping the precondition", async () => {
    const detail = "登录账户已切换，请刷新页面后继续。";
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ code: "session_changed", detail }, { status: 409 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(resetAccount("101")).rejects.toMatchObject({ status: 409, message: detail });
    await expect(placeOrder("101", order)).rejects.toMatchObject({ status: 409, message: detail });
    await expect(cancelOrder("101", 6)).rejects.toMatchObject({ status: 409, message: detail });
    await expect(resetAccount("")).rejects.toThrow("Missing expected user");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get("X-Alpha-Expected-User") === "101")).toBe(true);
  });

  it("targets each read and mutation at the selected account rather than the default", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockImplementation(async (_path, init) => init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({}));
    vi.stubGlobal("fetch", fetcher);
    const request = { kind: "bot", strategy: "tactical5", name: "Tactical", initial_cash: 12345, request_id: "3b7504cc-ee39-4540-87dc-d39288cf6723" } as const;
    await fetchPaperAccount("101", 8);
    await fetchOrders("101", { limit: 20, accountId: 8 });
    await fetchEquityCurve("101", 8);
    await fetchAttribution("101", 8);
    await placeOrder("101", order, 8);
    await cancelOrder("101", 6, 8);
    await resetAccount("101", 8);
    await createPaperAccount("101", request);
    await patchPaperAccount("101", 9, { name: "Tactical B" });
    await patchPaperAccount("101", 9, { archive: true });
    await resetPaperBotAccount("101", 9);

    expect(fetcher.mock.calls.map(([path, init]) => [path, init?.method ?? "GET"])).toEqual([
      ["/api/paper/accounts/8", "GET"],
      ["/api/paper/accounts/8/orders?limit=20", "GET"],
      ["/api/paper/accounts/8/equity-curve", "GET"],
      ["/api/paper/accounts/8/attribution", "GET"],
      ["/api/paper/order?account_id=8", "POST"],
      ["/api/paper/order/6?account_id=8", "DELETE"],
      ["/api/paper/reset?account_id=8", "POST"],
      ["/api/paper/accounts", "POST"],
      ["/api/paper/accounts/9", "PATCH"],
      ["/api/paper/accounts/9", "PATCH"],
      ["/api/paper/accounts/9/reset", "POST"],
    ]);
    expect(fetcher.mock.calls.every(([, init]) => new Headers(init?.headers).get("X-Alpha-Expected-User") === "101")).toBe(true);
    expect(JSON.parse(String(fetcher.mock.calls[7][1]?.body))).toEqual(request);
    expect(JSON.parse(String(fetcher.mock.calls[9][1]?.body))).toEqual({ archive: true });
  });
});
