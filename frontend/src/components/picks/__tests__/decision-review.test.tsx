import { renderToStaticMarkup as render } from "react-dom/server";
import { describe, it, expect } from "vitest";
import { intervalSeries } from "@/components/charts/PublishedIntervals";
import { TurnoverReview, type Attribution } from "@/components/research/TurnoverReview";
import type { HorizonEdge, PublishedCheck } from "@/lib/api/basket_edge";
import type { OrderOut } from "@/lib/api/paper";
import { PublishedResult, HorizonSamples } from "../BasketEdgeStrip";
import { newResearchEntry, reviewPayload } from "../InvestmentNotebook";
import { sourceForRecord } from "../ResearchRecords";
import SimOrderForm, { suggestedOrderSide, ticketEconomics } from "../SimOrderForm";

const dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"];
const observations: PublishedCheck["daily_coverage"] = [
  [.09, .01], [.03, .02], [-.02, -.08],
].map(([long_net, spy_net], i) => ({
  snapshot_run_id: i+1, scheduled_for_date: dates[i+1], evaluated: true,
  entry_date: dates[i+1], exit_date: "2026-12-07",
  five_session: { status: "observed", exit_date: "2026-12-11", long_net, spy_net },
}));
function published(rows: typeof observations) {
  return render(<PublishedResult zh sb={{
    basis: "executable_only", market_dates: dates, top_n: 10, cost_bps_used: 10,
    executable: null, executable_status: "insufficient_history", unscored_coverage: rows,
  }} />);
}

describe("published list evidence", () => {
  it("distinguishes a missing session from a measured tie", () => {
    const rows = [...observations];
    rows[0] = { ...rows[0], five_session: { ...rows[0].five_session!, long_net: .01 } };
    const line = intervalSeries(dates, rows);
    expect(line[0].gap).toBeNull();
    expect(line[1].gap).toBe(0);
  });

  it("takes the median of paired gaps, never the difference of the medians", () => {
    const html = published(observations);
    expect(html).toContain("+6.00 个百分点");
    expect(html).not.toContain("+2.00 个百分点");
    expect(html).toContain("缺榜 1 日");
    expect(html).toContain('role="slider"');
    expect(html).toContain("跑赢 SPY 3/3");
    expect(html).toContain("正收益 2/3");
    expect(html).toContain("两者兼有 2/3");
  });

  it("counts the intersection, not the smaller of absolute or relative wins", () => {
    const rows = observations.map((row, i) => i === 0 ?
      { ...row, five_session: { ...row.five_session!, long_net: .03, spy_net: .04 } } : row);
    const html = published(rows);
    expect(html).toContain("跑赢 SPY 2/3");
    expect(html).toContain("正收益 2/3");
    expect(html).toContain("两者兼有 1/3");
  });

  it("does not leak a return or a sign through the graph when fewer than three holds settle", () => {
    const html = published(observations.slice(0, 2));
    expect(html).toContain("不足 3 期");
    expect(html).not.toContain("跑赢 SPY 2/");
    expect(html).not.toContain("+9.00%");
    expect(html).not.toContain("fill-tm-pos");
    expect(html).toContain("◆ 已配对");
    expect(html).toContain("满 3 期后展示收益");
    expect(published([])).toContain("没有可核对的完整日终榜");
  });

  it("inspects large moves without dropping the period or implying a verified split", () => {
    const rows = observations.map((row, i) => i === 2 ?
      { ...row, five_session: { ...row.five_session!, review_moves: { XYZ: -.50 } } } : row);
    const html = published(rows);
    expect(html).toContain("复权版本未核验");
    expect(html).toContain("核对大幅波动 · 1 期");
    expect(html).toMatch(/XYZ [−-]50.00%/);
    expect(html).toContain("跑赢 SPY 3/3");
  });

  it("reports the IC denominator separately from basket dates", () => {
    const horizon = { horizon: 5, n_days: 8, coverage: { selected_days: 10, ic_days: 9,
      missing_tail_days: 2, tied_boundary_days: 1, ic_observed_stock_days: 80, ranked_stock_days: 95 } } as HorizonEdge;
    const html = render(<HorizonSamples zh horizons={[horizon]} />);
    expect(html).toContain("8 / 10");
    expect(html).toContain(">9<");
    expect(html).toContain("80 / 95");
  });
});

describe("my decision, not an automatic trade", () => {
  it("distinguishes buy debit, sale proceeds and a two-sided fee hurdle", () => {
    const buy = ticketEconomics("buy", 1000, 10)!;
    expect(buy.cashChange).toBe(-1001);
    expect(buy.breakEvenPct).toBeCloseTo(0.2002002);
    expect(ticketEconomics("sell", 1000, 10)).toEqual({ fee: 1, cashChange: 999, breakEvenPct: null });
    expect(ticketEconomics(null, 1000, 10)).toBeNull();
    expect(ticketEconomics("buy", 1000, null)).toBeNull();
    expect(ticketEconomics("buy", 1000, 0)?.fee).toBe(0);
    const html = render(<SimOrderForm locale="zh" layout="ticket" fixedTicker="ABC"
      availableCash={100} latestPrice={100} manualFeeBps={10} onPlaced={() => {}} />);
    expect(html).toContain("$100.10");
    expect(html).toContain("超过可用现金");
  });
  it("doesn't coerce HOLD, a missing value, or a new rating into buy", () => {
    expect(["HOLD", "", "UNRATED", "BUY", "UW"].map(suggestedOrderSide)).toEqual([null, null, null, "buy", "sell"]);
  });

  it("keeps the displayed source separate and saves only the current receipt when opted in", () => {
    const draft = newResearchEntry("PH");
    const order = { id: 702, side: "buy", qty: 5, status: "filled", fill_price: 100 } as OrderOut;
    expect(sourceForRecord(true, undefined, order, 7)).toContain("订单 #702");
    expect(sourceForRecord(true)).toBe("");
    expect(draft.source_notes).toBe("");
    const edited = { ...draft, reviews: [{ at: "", revision: 1, next_review: "", status: "review", order_id: 701 }] };
    expect(reviewPayload(edited, false, 702, 46)).toEqual(draft);
    expect(reviewPayload(edited, true, 702)).toEqual({ ...draft, review_order_id: 702 });
    expect(reviewPayload(edited, true, undefined, 48)).toEqual({ ...draft, review_run_id: 48 });
  });
});

describe("counterfactual evidence", () => {
  const data: Attribution = {
    window: { status: "complete", start_date: "2026-12-01", end_date: "2026-12-11", start_as_of: "", end_as_of: "" },
    opening: { nav: 1000, cash: 100, position_count: 2, basis: null, basis_as_of: null, recorded_at: null },
    coverage: { filled: 2, ledger_complete: true, trade_attribution: 2, terminal_marks: 2, terminal_marks_required: 2 },
    totals: { fees: 2, slippage_usd: 1, net_vs_hold_usd: -48, actual_vs_reduce_only_usd: 76 },
    scenarios: { actual: { nav: 1000, delta_vs_hold_usd: -48, nav_source: null },
      hold: { nav: 1048, nav_source: null }, reduce_only: { nav: 924, nav_source: null } },
    trades: [], reasons: [],
  };
  it("can trail holding still while beating a sales-only portfolio", () => {
    const html = render(<TurnoverReview data={data} zh />);
    expect(html).toContain("-$48.00");
    expect(html).toContain("+$76.00");
  });
  it("keeps verified dollar deltas when the only missing evidence is the slippage reference", () => {
    const partial = { ...data, window: { ...data.window, status: "partial" },
      totals: { ...data.totals, slippage_usd: null }, reasons: ["missing_slippage_evidence"] };
    const html = render(<TurnoverReview data={partial} zh />);
    expect(html).toContain("无完整滑点参考");
    expect(html).toContain("-$48.00");
    expect(html).toContain("+$76.00");
    const one = render(<TurnoverReview data={{ ...partial, reasons: ["missing_reduce_only_fee"] }} zh />);
    expect(one).toContain("-$48.00");
    expect(one).not.toContain("+$76.00");
  });
  it("separates sold names from missing open-position marks", () => {
    const gaps = render(<TurnoverReview zh data={{ ...data, window: { ...data.window, status: "partial" },
      reasons: ["missing_terminal_marks"], coverage: { ...data.coverage, missing_terminal_tickers: ["OLD", "NEW"],
        missing_exited_tickers: ["OLD"], terminal_marks: 0 } }} />);
    expect(gaps).toContain("清仓后缺少可核实的收盘记录：");
    expect(gaps).toContain("OLD");
    expect(gaps).toContain("NEW");
    expect(gaps).not.toContain("+$76.00");
  });
  it("withholds conclusions on partial evidence, and treats inactivity separately", () => {
    const partial = render(<TurnoverReview zh data={{ ...data, window: { ...data.window, status: "partial" } }} />);
    expect(partial).toContain("暂不可比");
    expect(partial).not.toContain("-$48.00");
    expect(partial).not.toContain("+$76.00");
    const none = render(<TurnoverReview zh data={{ ...data, coverage: { ...data.coverage, filled: 0 } }} />);
    expect(none).toContain("区间内未记录成交");
  });
});
