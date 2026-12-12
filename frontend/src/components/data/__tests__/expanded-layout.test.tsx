import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { UniverseCoverage, UniverseOverview, UniverseTickers } from "../UniverseCard";
import { OperandCatalog } from "../OperandCatalog";
import type { CoverageResponse, UniverseInfo } from "@/lib/types";

const coverage: CoverageResponse = {
  universe_id: "test", n_tickers: 20, n_days: 10, start_date: "2026-10-01", end_date: "2026-10-15",
  ohlcv_total_cells: 200, ohlcv_missing_cells: 10, ohlcv_coverage_pct: 95,
  field_coverage: Array.from({ length: 18 }, (_, index) => ({
    name: `field_${index}`, category: "fundamental", tier: "T1", fill_rate: .9, n_present: 180, n_total: 200,
  })), ticker_coverage: [],
};
const universe: UniverseInfo = {
  id: "test", name: "Test universe", ticker_count: 20, benchmark: "SPY", tickers: [],
  start_date: "2026-10-01", end_date: "2026-10-15", n_days: 10, currency: "USD",
};

describe("expanded workspace layout contracts", () => {
  it("keeps the overview independent of variable-length coverage evidence", () => {
    const html = renderToStaticMarkup(<UniverseOverview universe={universe} closePct={95} />);
    expect(html).toContain("95.00%");
    expect(html).not.toContain("<details");
  });
  it("summarizes measured fields across pages without counting missing denominators as zero", () => {
    const fields = coverage.field_coverage.map((field, i) => ({
      ...field, n_total: i === 0 ? 0 : 200, n_present: i === 0 ? 0 : i === 17 ? 10 : 180,
    }));
    const html = renderToStaticMarkup(<UniverseCoverage coverage={{ ...coverage, field_coverage: fields }} />);
    const summary = html.split("</summary>")[0];
    expect(summary).toContain("17/18 个字段可测");
    expect(summary).toContain("field_17");
    expect(summary).toContain("5.00%");
    expect(summary).toContain("85.00%");
  });

  it("bounds a long coverage group to eight fields and retains its full count", () => {
    const html = renderToStaticMarkup(<UniverseCoverage coverage={coverage} />);
    expect(html).toContain("18 个字段");
    expect(html).toContain("1 / 3");
    expect((html.match(/<code\b/g) ?? []).length).toBe(8);
    expect(html).toMatch(/<details name="[^"]+"/);
    expect(html).not.toContain("field_17");
  });
  it("keeps coverage sections in one initially closed native disclosure group", () => {
    const html = renderToStaticMarkup(<UniverseCoverage coverage={{
      ...coverage,
      field_coverage: [
        ...coverage.field_coverage,
        { ...coverage.field_coverage[0], name: "close", category: "ohlcv" },
      ],
    }} />);
    const names = [...html.matchAll(/<details name="([^"]+)"/g)].map((match) => match[1]);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(1);
    expect(html).not.toMatch(/<details[^>]*\bopen/);
  });
  it("keeps all sixteen roster items available in the wider layout", () => {
    const html = renderToStaticMarkup(<UniverseTickers universe={{
      ...universe, tickers: Array.from({ length: 20 }, (_, index) => `STOCK${String(index).padStart(2, "0")}`),
    }} />);
    expect((html.match(/<li\b/g) ?? []).length).toBe(16);
    expect(html).toContain("STOCK15");
    expect(html).not.toContain("STOCK16");
    expect(html).toContain("1 / 2");
  });
  it("keeps directory evidence out of the results list until a detail opens", () => {
    const html = renderToStaticMarkup(<OperandCatalog catalog={{
      operators: [{ name: "rank", category: "cross_section", tier: "T1", implemented: true, description_zh: "长说明".repeat(100) }],
      operands: [], tier_summary: { operators: { total: 1, T1: 1, T2: 0, T3: 0 }, operands: { total: 0, T1: 0, T2: 0, T3: 0 } },
    }} />);
    expect(html).toContain('role="listbox"');
    expect(html).not.toContain('aria-haspopup="dialog"');
    expect(html).not.toContain("<details");
    expect(html).not.toContain("长说明");
  });
  it("renders every implemented match in name order in one keyboard stop", () => {
    const operators = Array.from({ length: 12 }, (_, index) => ({
      name: `op_${String(11 - index).padStart(2, "0")}`, category: "time_series", tier: "T1" as const, implemented: index > 0,
    }));
    const html = renderToStaticMarkup(<OperandCatalog catalog={{
      operators, operands: [], tier_summary: { operators: { total: 12, T1: 12, T2: 0, T3: 0 }, operands: { total: 0, T1: 0, T2: 0, T3: 0 } },
    }} />);
    expect(html).toMatch(/role="listbox" tabindex="0"[^>]*aria-label="算子"/);
    expect(html.match(/role="option"/g)).toHaveLength(11);
    expect(html).toContain("11 项结果");
    expect(html).toContain("时间序列");
    expect(html.indexOf("op_00")).toBeLessThan(html.indexOf("op_10"));
    expect(html).not.toContain("op_11");
    expect(html).not.toContain("1 / 2");
  });
});
