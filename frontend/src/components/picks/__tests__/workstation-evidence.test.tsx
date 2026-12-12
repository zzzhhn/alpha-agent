import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { getSuggestion } from "@/lib/suggestion";
import { NavTrace } from "../paper/AccountMetrics";
import SimOrderForm from "../SimOrderForm";
import { Disclaimer } from "../paper/PaperUi";
import { SnapshotLedger } from "../SnapshotLedger";

describe("workstation evidence boundaries", () => {
  it("does not present unavailable calibration as a measured low confidence", () => {
    expect(getSuggestion("BUY", null, "zh").caution).toBe(false);
    expect(getSuggestion("BUY", 0, "zh").caution).toBe(true);
    expect(getSuggestion("BUY", 0.5, "zh").caution).toBe(true);
    expect(getSuggestion("HOLD", 0.3, "zh").caution).toBe(false);
  });

  it("never draws a continuous trace through a missing valuation", () => {
    const trace = (...values: (number | null)[]) => renderToStaticMarkup(<NavTrace curve={{
      base_date: "2026-12-01",
      series: values.map((portfolio_value, i) => ({ portfolio_value, date: `2026-12-0${i + 1}`, benchmark_index: null })),
    }} />);
    expect(trace(103, null, 114)).toBe("");
    expect(trace(103, 114)).toBe("");
    expect(trace(103, 103, 103)).not.toContain("NaN");
    expect(trace(103, 105, 104)).toContain("$103.00 → $104.00");
  });

  it("states which funds determine the prefill and distinguishes limit directions", () => {
    const ticket = (portfolioValue?: number) => renderToStaticMarkup(<SimOrderForm layout="ticket" fixedTicker="TEST"
      latestPrice={55} availableCash={1500} portfolioValue={portfolioValue} locale="zh" onPlaced={() => {}} />);
    expect(ticket()).toContain("按可用现金的 2%");
    expect(ticket(10000)).toContain("按组合净值的 2%");
    expect(renderToStaticMarkup(<Disclaimer limitSide="buy" />)).toContain("低于限价");
    expect(renderToStaticMarkup(<Disclaimer limitSide="sell" />)).toContain("高于限价");
  });

  it("does not treat a missing comparison as a zero-turnover day", () => {
    const html = renderToStaticMarkup(<SnapshotLedger strategic={false} zh changes={{
      available: false, turnover: null, prior_run_id: null, added: [], removed: [], tier_changes: [], reason: null,
    }} />);
    expect(html).toContain("尚无可比");
    expect(html).not.toContain("名单换手");
    expect(html).not.toContain("对照明细");
  });

  it("does not mistake the ten returned examples for the total number of changes", () => {
    const html = renderToStaticMarkup(<SnapshotLedger strategic={false} zh changes={{
      available: true, turnover: 0.46, prior_run_id: 12, removed: [], tier_changes: [], reason: null,
      added: Array.from({ length: 10 }, (_, i) => ({
        ticker: `T${i}`, current_rank: i + 1, prior_rank: null, prior_tier: null, current_tier: "BUY",
      })),
    }} />);
    expect(html).toContain("≥10");
    expect(html).toContain("46.0%");
    expect(html).not.toContain("共 10 只");
  });
});
