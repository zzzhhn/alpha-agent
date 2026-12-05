import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { OrderOut } from "@/lib/api/paper";
import PaperPositionsWithSource from "../PaperPositionsWithSource";
import PaperSourceSummary from "../PaperSourceSummary";
import PaperOrdersPane from "../PaperOrdersPane";
import PaperCurvePane from "../PaperCurvePane";
import SimOrderForm from "../../SimOrderForm";
import PaperBotScreen from "../PaperBotScreen";
import { PaperAccountSlots } from "../PaperAccountControls";
import type { PaperAccountSummary } from "@/lib/api/paper-bot";

describe("paper workspace refinement", () => {
  it("renders five numbered slots with the selected account and next free slot identified", () => {
    const account: PaperAccountSummary = { account_id: 12, kind: "human", name: "Second test", slot: 2, is_default: false, initial_cash: 10000, status: "active", strategy: "standard" };
    const html = renderToStaticMarkup(<PaperAccountSlots accounts={[account]} selected={account} onSelect={() => {}} onCreate={() => {}} onManage={() => {}} comparisonOpen={false} onCompare={() => {}} />);
    expect(html.match(/aria-label="(?:席位 [1345]|2 · Second test)/g)).toHaveLength(5);
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('aria-label="席位 1：创建账户"');
    expect(html).toContain('aria-label="席位 3：空席位"');
  });

  it("breaks out copied shares and reports the actual bot review cycle", () => {
    const position = { ticker: "AAPL", qty: 10, manual_qty: 4, copy_qty: 6, avg_cost: 100, current_price: 110, unrealized_pnl: 100, unrealized_pct: 10 };
    const human = renderToStaticMarkup(<PaperPositionsWithSource positions={[position]} attribution={[]} />);
    expect(human).toContain("手动 4 / 跟单 6");
    const bot = renderToStaticMarkup(<PaperPositionsWithSource accountKind="bot" positions={[position]} attribution={[]} onReview={() => {}} reviews={{
      AAPL: { status:"not_confirmed", in_snapshot:false, citation:null, evidence:[], holding_sessions:5, remaining_sessions:0, cycle_status:"review_due" },
    }} />);
    expect(bot).toContain("已持有 5 / 剩余 0 个交易日");
    expect(bot).toContain("到期，待复核");
  });
  it("reserves the bot title while its account name is loading", () => {
    const html = renderToStaticMarkup(<PaperBotScreen userId="fixture" summary={null} />);
    const heading = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "";
    expect(heading).toContain('aria-hidden="true"');
    expect(heading).toContain("加载中");
    expect(heading).not.toContain("机器人模拟投资");
  });

  it("keeps confirmed positions visible when attribution is unavailable", () => {
    const html = renderToStaticMarkup(<PaperPositionsWithSource positions={[{ticker:"AAPL",qty:10,avg_cost:100,current_price:110,unrealized_pnl:100,unrealized_pct:10}]} attribution={[]} attributionAvailable={false} />);
    expect(html).toContain("AAPL");
    expect(html).toContain("来源待确认");
    expect(html).not.toContain("自主交易");
  });
  it("distinguishes pending execution from a filled position", () => {
    const html = renderToStaticMarkup(<PaperPositionsWithSource positions={[]} attribution={[]} pendingOrders={2} onChoose={() => {}} />);
    expect(html).toContain("2 笔订单待成交");
    expect(html).toContain("查看下单区");
    expect(html).not.toContain("下单”标签");
  });
  it("does not report unrecorded sources or equity as zero returns", () => {
    const sources = renderToStaticMarkup(<PaperSourceSummary rows={[]} />);
    expect(sources).not.toContain("+$0");
    const curve = renderToStaticMarkup(<PaperCurvePane curve={{series:[],base_date:null}} compact showDisclaimer={false} />);
    expect(curve).toContain("等待首个净值记录");
    expect(curve).toContain("没有数据不代表零收益");
  });
  it("distinguishes an incomplete limit window from a verified expiry", () => {
    const order: OrderOut = {
      id: 1, ticker: "XYZ", side: "buy", order_type: "limit", qty: 1,
      limit_price: 10, signal_date: "2026-10-30", fill_date: null, fill_price: null, status: "expired",
    };
    const orders = [
      {...order, fail_reason: "limit_expired_missing_quotes", execution_evidence: {missing_quote_dates: ["2026-11-02"]}},
      {...order, id: 2, fail_reason: "limit_expired_no_cross"},
    ];
    const html = renderToStaticMarkup(<PaperOrdersPane orders={orders} onCancel={async () => {}} attribution={[]} attributionStatus="ready" />);
    expect(html).toContain("窗口内缺少报价");
    expect(html).toContain("2026-11-02");
    expect(html).toContain("窗口内收盘价未穿过限价");
  });
  it("bounds loaded order history while preserving its total", () => {
    const orders:OrderOut[] = Array.from({length:12},(_,i)=>({id:i+1,ticker:`TEST${i+1}`,side:"buy",order_type:"market",qty:1,limit_price:null,signal_date:"2026-10-30",fill_date:null,fill_price:null,status:"pending"}));
    const html = renderToStaticMarkup(<PaperOrdersPane orders={orders} onCancel={async()=>{}} attribution={[]} attributionStatus="ready" showAttribution={false} />);
    const body = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/)?.[1] ?? "";
    expect(body.match(/<tr\b/g)).toHaveLength(5);
    expect(html).toContain("本次已载入 12 笔订单");
  });
  it("explains a pending human market order without showing a later price or a fill", () => {
    const order: OrderOut = {id:1,ticker:"STALE",side:"buy",order_type:"market",qty:1,limit_price:null,signal_date:"2026-07-02",fill_date:null,fill_price:null,status:"pending"};
    const html = renderToStaticMarkup(<PaperOrdersPane orders={[order]} onCancel={async()=>{}} attribution={[]} attributionStatus="ready" showAttribution={false} showDisclaimer={false} />);
    expect(html).toContain("最多待核一交易日");
    expect(html).toContain("STALE");
    expect(html).not.toContain("$99");
  });
  it("shows the missing-close reason, review deadline, and cash still reserved", () => {
    const order: OrderOut = {
      id:1,ticker:"STALE",side:"buy",order_type:"market",qty:1,limit_price:null,
      signal_date:"2026-07-13",fill_date:null,fill_price:null,status:"pending",
      fail_reason:"market_awaiting_exact_t1_close",reserved_notional:100.10,
      execution_evidence:{target_session_date:"2026-07-14",quote_deadline_session_date:"2026-07-15"},
    };
    const html = renderToStaticMarkup(<PaperOrdersPane orders={[order]} onCancel={async()=>{}} attribution={[]} attributionStatus="ready" showAttribution={false} showDisclaimer={false} />);
    expect(html).toContain("缺少目标收盘价");
    expect(html).toContain("待核至 2026-07-15");
    expect(html).toContain("预留 $100.10");
    expect(html).toContain("撤销");
  });
  it("disables submission while account context is refreshing", () => {
    const html = renderToStaticMarkup(<SimOrderForm fixedTicker="TEST" locale="zh" layout="ticket" disabled availableCash={1000} onPlaced={() => {}} />);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });

  it("keeps missing bot PnL unknown and identifies account-level provenance", () => {
    const html = renderToStaticMarkup(<PaperPositionsWithSource accountKind="bot" positions={[{ticker:"TEST",qty:10,avg_cost:100,current_price:110,unrealized_pnl:null,unrealized_pct:null}]} attribution={[]} attributionAvailable={false} />);
    expect(html).toContain("机器人账户");
    expect(html).not.toContain("自主交易");
    expect(html).not.toContain("+$0");
  });

  it("does not expose manual cancellation controls on bot orders", () => {
    const order:OrderOut = {id:1,ticker:"TEST",side:"buy",order_type:"market",qty:1,limit_price:null,signal_date:"2026-10-30",fill_date:null,fill_price:null,status:"pending"};
    const html = renderToStaticMarkup(<PaperOrdersPane botMode orders={[order]} onCancel={async()=>{}} attribution={[]} attributionStatus="unavailable" showAttribution={false} showDisclaimer={false} />);
    expect(html).not.toMatch(/<button\b/);
    expect(html).toContain("待成交");
  });
});
