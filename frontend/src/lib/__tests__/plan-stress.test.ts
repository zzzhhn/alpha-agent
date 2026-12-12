import { describe, expect, it } from "vitest";
import { parseHoldings, replayScope, stressScenarios, stressSymbols, type StressHistory } from "../plan-stress";

const rows = (s: string) => parseHoldings(s)!;
const original = rows("AA, 20");
const draft = rows("BB, 10");
const moves = (...first: number[]) => [...first, ...Array<number>(60 - first.length).fill(0)];
const data: StressHistory = {
  dates: Array.from({ length: 60 }, (_, i) => "d" + i),
  moves_pct: { SPY: moves(-5, -1, -2), AA: moves(-10, -12, 4), BB: moves(-10, 1, -11) },
  gaps: {}, jumps: [],
};

describe("investment plan historical replay", () => {
  it("hides an unfinished edit without invalidating the owner's price matrix", () => {
    const scope = replayScope("1", original, "BB, 10");
    expect(parseHoldings("BB，")).toBeNull();
    expect(replayScope("1", original, "bb，")).toBe(scope);
    expect(replayScope("1", original, "BB, 15\nAA, 3")).toBe(scope);
    expect(replayScope("1", original, "CC, 10")).not.toBe(scope);
    expect(replayScope("2", original, "BB, 10")).not.toBe(scope);
  });
  it("uses the union of loaded and proposed names; validates unsaved weights before saving", () => {
    expect(stressSymbols(original, rows("aa， 10\nBB, 1.5"))).toEqual(["AA", "BB"]);
    expect(rows("")).toEqual([]);
    for (const invalid of ["A, 0", "A, -10", "A, 0x10", "A, 10, 10", "A, 4\na,5", "A,80\nB,21"]) {
      expect(parseHoldings(invalid)).toBeNull();
    }
  });
  it("uses an identical date for both columns and does not scale unknown holdings to 100%", () => {
    const result = stressScenarios(data, original, draft)!;
    expect(result.scenarios.map(d => d.date)).toEqual(["d0", "d1", "d2"]);
    const [market, oldLow, nextLow] = result.scenarios;
    expect([market.original, market.draft, market.before?.weight, market.after.weight]).toEqual([-2, -1, 20, 10]);
    expect(oldLow.original).toBeCloseTo(-2.4);
    expect(oldLow.after.losses).toEqual([]);
    expect(nextLow.after.losses[0].pp).toBeCloseTo(-1.1);
  });
  it("does not show an empty history as cash, and merges identical dates", () => {
    expect(stressScenarios(data, original, [])).toBeNull();
    const common = { ...data, moves_pct: { ...data.moves_pct, AA: data.moves_pct.SPY } };
    expect(stressScenarios(common, [], original)?.scenarios).toHaveLength(1);
    expect(stressScenarios(common, original, [...original])?.changed).toBe(false);
    expect(stressScenarios(common, [], original)?.scenarios[0].before).toBeNull();
  });
  it("only allows intact extreme moves after an explicit choice; gaps cannot be waived", () => {
    const jump = { ...data, moves_pct: { ...data.moves_pct, BB: moves(-50) },
      jumps: [{ ticker: "BB", date: "d0", move_pct: -50, previous_date: "prev", previous_close: 200, close: 100 }] };
    expect(stressScenarios(jump, original, draft)).toBeNull();
    expect(stressScenarios(jump, original, draft, true)?.scenarios[0].draft).toBe(-5);
    expect(stressScenarios({ ...jump, gaps: { BB: { reason: "identity" } } }, original, draft, true)).toBeNull();
    const alone = stressScenarios({ ...data, moves_pct: { ...data.moves_pct, AA: [2] } }, original, draft);
    expect(alone?.savedGap).toBe(true);
    expect(alone?.scenarios.every(d => !d.before && !d.originalLow)).toBe(true);
    expect(stressScenarios({ ...data, dates: data.dates.slice(1) }, original, draft)).toBeNull();
  });
});
