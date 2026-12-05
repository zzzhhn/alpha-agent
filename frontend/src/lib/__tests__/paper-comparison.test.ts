import { describe, expect, it } from "vitest";
import { buildPaperComparison } from "../paper-comparison";

const mark = (day: number, portfolio_value: number | null, benchmark_index: number | null = null) =>
  ({ date: `2026-12-0${day}`, portfolio_value, benchmark_index });

describe("paper account comparison", () => {
  it("rebases unequal cash and SPY references, keeps gaps, and stops at a common mark", () => {
    const result = buildPaperComparison([
      { id: 1, series: [mark(1, 50, 100), mark(2, 100, 125), mark(3, 95, 130), mark(4, 90, 150), mark(5, 105, 160)] },
      { id: 2, series: [mark(2, 300, 100), mark(3, null, 101), mark(4, 330, 120)] },
    ]);
    expect(result).toEqual({
      benchmarkAvailable: true,
      points: [
        { date: "2026-12-02", account_1: 100, account_2: 100, benchmark: 100 },
        { date: "2026-12-03", account_1: 95, account_2: null, benchmark: 104 },
        { date: "2026-12-04", account_1: 90, account_2: expect.closeTo(110), benchmark: 120 },
      ],
    });
  });

  it("does not invent a benchmark or a second comparison date", () => {
    const curves = [{ id: 7, series: [mark(1, 0, 100), mark(2, 110), mark(3, 121)] }];
    expect(buildPaperComparison(curves)).toEqual({
      benchmarkAvailable: false,
      points: [
        { date: "2026-12-02", account_7: 100, benchmark: null },
        { date: "2026-12-03", account_7: expect.closeTo(110), benchmark: null },
      ],
    });
    expect(buildPaperComparison([...curves, { id: 8, series: [mark(3, 50)] }]).points).toEqual([]);
  });
});
