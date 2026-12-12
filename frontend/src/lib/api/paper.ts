// frontend/src/lib/api/paper.ts
import type { FactorMode, PicksSide } from "./picks";
import { expectedUserHeaders } from "./expected-user";

// All calls go through same-origin /api/* so the Next.js middleware injects
// the Authorization Bearer header automatically (see middleware.ts).

export interface PositionOut {
  readonly ticker: string;
  readonly qty: number;
  readonly manual_qty?: number | null;
  readonly copy_qty?: number | null;
  readonly avg_cost: number;
  readonly current_price: number | null;
  readonly unrealized_pnl: number | null;
  readonly unrealized_pct: number | null;
  readonly price_quality?: string | null;
  readonly mark_at?: string | null;
}

export interface AccountResponse {
  readonly account_id: number;
  readonly manual_fee_bps?: number | null;
  readonly cash: number;
  readonly reserved_cash: number;
  readonly available_cash: number;
  readonly initial_cash: number;
  readonly portfolio_value: number | null;
  readonly total_return_pct: number | null;
  readonly unrealized_pnl: number | null;
  readonly realized_pnl: number;
  readonly positions: readonly PositionOut[];
  readonly pending_orders: number;
  readonly reset_count: number;
  readonly valuation_quality?: string | null;
  readonly valued_at?: string | null;
  readonly reference_valuation?: {
    readonly portfolio_value: number;
    readonly unrealized_pnl: number;
    readonly total_return_pct: number | null;
    readonly valued_at: string;
    readonly newest_mark_at: string;
    readonly market_date: string;
    readonly valuation_quality: "indicative";
  } | null;
  readonly valuation_issues?: readonly { readonly ticker: string; readonly quality: string; readonly as_of: string | null }[];
  readonly last_valid_valuation?: {
    readonly portfolio_value: number;
    readonly unrealized_pnl: number;
    readonly total_return_pct: number | null;
    readonly valued_at: string;
    readonly market_date: string;
    readonly valuation_quality: string;
  } | null;
}

export interface PlaceOrderRequest {
  readonly ticker: string;
  readonly side: "buy" | "sell";
  readonly order_type: "market" | "limit";
  readonly qty: number;
  readonly limit_price?: number;
  // Attribution (V038, optional): when the order originates from a picks-row
  // "模拟" quick action, the pick's as_of date + ticker are sent so the
  // backend can link the fill back to the recommendation. Manual orders
  // placed from the /paper trade tab omit these — backend column is nullable.
  readonly pick_date?: string;
  readonly pick_ticker?: string;
  readonly pick_run_id?: number;
  readonly pick_mode?: FactorMode;
  readonly pick_side?: PicksSide;
}

export interface OrderResponse {
  readonly order_id: number;
  readonly status: string;
  readonly signal_date: string;
  readonly message: string;
}

export interface OrderOut {
  readonly id: number;
  readonly ticker: string;
  readonly side: string;
  readonly order_type: string;
  readonly qty: number;
  readonly limit_price: number | null;
  readonly signal_date: string;
  readonly fill_date: string | null;
  readonly fill_price: number | null;
  readonly status: string;
  // Optional — populated once the backend fill-review lands (cash-shortfall
  // check at fill time). Absent on older rows / before the backend deploys;
  // the orders table renders it only when present.
  readonly fail_reason?: string | null;
  readonly pick_date?: string | null;
  readonly pick_ticker?: string | null;
  readonly source_run_id?: number | null;
  readonly source_policy_id?: string | null;
  readonly source_payload_hash?: string | null;
  readonly reserved_notional?: number;
  readonly fee_bps?: number;
  readonly transaction_cost?: number;
  readonly cohort_id?: number;
  readonly bot_run_id?: string | null;
  readonly execution_model?: string;
  readonly accepted_at?: string | null;
  readonly expires_at?: string | null;
  readonly filled_at?: string | null;
  readonly reference_price?: number | null;
  readonly slippage_bps?: number;
  readonly execution_evidence?: Readonly<Record<string, unknown>> | null;
}

// Per-ticker attribution rollup (V038). Field names/shape confirmed against
// the backend's generated api-types.gen.ts (TickerAttribution/AttributionResponse).
export interface TickerAttribution {
  readonly ticker: string;
  readonly realized_pnl: number;
  readonly unrealized_pnl: number | null;
  readonly pick_linked_trades: number;
  readonly self_directed_trades: number;
  readonly latest_pick_date: string | null;
  readonly source_type: "pick" | "manual" | "mixed" | "copy";
  readonly copy_trades?: number;
}

export interface AttributionResponse {
  readonly tickers: readonly TickerAttribution[];
}

export interface OrderListResponse {
  readonly orders: readonly OrderOut[];
  readonly total: number;
}

export interface EquityPoint {
  readonly date: string;
  readonly portfolio_value: number | null;
  readonly benchmark_index: number | null;
  readonly valuation_quality?: string | null;
  readonly valued_at?: string | null;
}

export interface EquityCurveResponse {
  readonly series: readonly EquityPoint[];
  readonly base_date: string | null;
}

export interface ResetResponse {
  readonly reset_count: number;
  readonly cash: number;
  readonly message: string;
}

export interface ContinuousL2Account {
  readonly status: "awaiting_forward_run" | "active" | "execution_delayed" | "identity_quarantined";
  readonly overdue_orders?: number;
  readonly accounting: "continuous_share_delta";
  readonly nav: number;
  readonly cash: number;
  readonly cumulative_return: number | null;
  readonly positions: number;
  readonly pending_orders: number;
  readonly transaction_costs: number;
  readonly latest_turnover: number | null;
  readonly last_fill_date: string | null;
  readonly last_valuation_date?: string | null;
  readonly start_after_run_id: number;
}

export interface L2Summary {
  readonly status: "empty" | "accumulating" | "ready" | "identity_quarantined";
  readonly periods?: number;
  readonly net_return?: number;
  readonly spy_return?: number | null;
  readonly rsp_return?: number | null;
  readonly benchmark_status?: Readonly<Record<"SPY" | "RSP", "complete" | "partial" | "missing">>;
  readonly series: readonly {
    readonly date: string;
    readonly nav: number;
    readonly spy: number | null;
    readonly rsp: number | null;
  }[];
  readonly beta_spy?: number | null;
  readonly max_drawdown?: number;
  readonly mean_turnover?: number | null;
  readonly latest_positions?: number;
  readonly cost_sensitivity?: Readonly<Record<string, number>>;
  readonly exceptions?: {
    readonly unfilled: number;
    readonly exited: number;
    readonly stale_marks: number;
    readonly missing_marks: number;
  };
  readonly sector_exposure: readonly {
    readonly sector: string;
    readonly weight: number;
    readonly positions: number;
  }[];
  readonly continuous_account?: ContinuousL2Account | null;
  readonly strategic_continuous_account?: ContinuousL2Account | null;
}

/** Fetch error that keeps the HTTP status: the UI must render a 401 as a
 * sign-in prompt, not parrot the backend's raw English detail at the user. */
export class PaperApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function paperFetch<T>(userId: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  for (const [name, value] of Object.entries(expectedUserHeaders(userId))) headers.set(name, value);
  return fetchPaperJSON<T>(path, { ...init, headers });
}

async function fetchPaperJSON<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "application/json");
  const r = await fetch(path, {
    ...init,
    headers,
    cache: "no-store",
    // A hung read must not pin the UI in an old "running" state indefinitely.
    // Writes retain their existing semantics; a read timeout never replays them.
    signal: init?.signal ?? (!init?.method || init.method === "GET" ? AbortSignal.timeout(20000) : undefined),
  });
  if (!r.ok) {
    throw await readPaperError(r);
  }
  return r.json() as Promise<T>;
}

async function readPaperError(response: Response) {
  const body = await response.json().catch(() => ({})) as { detail?: unknown; message?: unknown };
  const message = body.message ?? body.detail;
  return new PaperApiError(typeof message === "string" ? message : `HTTP ${response.status}`, response.status);
}

export function paperAccountPath(accountId: number) {
  return `/api/paper/accounts/${accountId}`;
}

function scopedHumanMutation(path: string, accountId?: number) {
  return accountId === undefined ? path : `${path}?account_id=${accountId}`;
}

export async function fetchPaperAccount(userId: string, accountId?: number): Promise<AccountResponse> {
  return paperFetch<AccountResponse>(userId, accountId === undefined ? "/api/paper/account" : paperAccountPath(accountId));
}

export async function placeOrder(userId: string, req: PlaceOrderRequest, accountId?: number): Promise<OrderResponse> {
  return paperFetch<OrderResponse>(userId, scopedHumanMutation("/api/paper/order", accountId), {
    method: "POST",
    body: JSON.stringify(req),
  });
}

export async function fetchOrders(userId: string, params?: {
  status?: string;
  limit?: number;
  offset?: number;
  accountId?: number;
}): Promise<OrderListResponse> {
  const qs = new URLSearchParams();
  if (params?.status) qs.set("status", params.status);
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.offset !== undefined) qs.set("offset", String(params.offset));
  const query = qs.toString() ? `?${qs}` : "";
  const path = params?.accountId === undefined ? "/api/paper/orders" : `${paperAccountPath(params.accountId)}/orders`;
  return paperFetch<OrderListResponse>(userId, `${path}${query}`);
}

export async function cancelOrder(userId: string, orderId: number, accountId?: number): Promise<void> {
  const r = await fetch(scopedHumanMutation(`/api/paper/order/${orderId}`, accountId), {
    method: "DELETE",
    headers: expectedUserHeaders(userId),
    cache: "no-store",
  });
  if (!r.ok && r.status !== 204) {
    throw await readPaperError(r);
  }
}

export async function fetchEquityCurve(userId: string, accountId?: number): Promise<EquityCurveResponse> {
  const path = accountId === undefined ? "/api/paper" : paperAccountPath(accountId);
  return paperFetch<EquityCurveResponse>(userId, `${path}/equity-curve`);
}

export async function resetAccount(userId: string, accountId?: number): Promise<ResetResponse> {
  return paperFetch<ResetResponse>(userId, scopedHumanMutation("/api/paper/reset", accountId), { method: "POST" });
}

export async function fetchAttribution(userId: string, accountId?: number): Promise<AttributionResponse> {
  const path = accountId === undefined ? "/api/paper" : paperAccountPath(accountId);
  return paperFetch<AttributionResponse>(userId, `${path}/attribution`);
}

export async function fetchL2Summary(): Promise<L2Summary> {
  return fetchPaperJSON<L2Summary>("/api/l2/summary");
}
