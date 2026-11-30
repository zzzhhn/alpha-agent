import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelOrder, fetchOrders, fetchPaperAccount, placeOrder, resetAccount } from "../api/paper";
import { fetchBotOrders } from "../api/paper-bot";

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
});
