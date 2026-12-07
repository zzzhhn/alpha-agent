import { describe, expect, it } from "vitest";
import { historyReferenceAt, insertHistoryReference, searchLocalHistory } from "../history-reference";

describe("local hypothesis references", () => {
  it("replaces only the reference before the caret and preserves the rest verbatim", () => {
    const prefix = "只看大盘股\n约束：";
    const suffix = "，随后按行业中性化。";
    const draft = `${prefix}@成交量${suffix}`;
    const caret = prefix.length + "@成交量".length;
    const range = historyReferenceAt(draft, caret, caret);
    expect(range).toEqual({ from: prefix.length, to: caret, query: "成交量" });
    expect(insertHistoryReference(draft, range!, "20 日成交量异常放大")).toEqual({
      draft: `${prefix}20 日成交量异常放大${suffix}`,
      caret: prefix.length + "20 日成交量异常放大".length,
    });
  });

  it("leaves email, ordinary text, and non-collapsed selections alone", () => {
    for (const draft of ["name@example", "constraint @volume ", "no reference"]) {
      expect(historyReferenceAt(draft, draft.length, draft.length)).toBeNull();
    }
    expect(historyReferenceAt("@abc", 0, 4)).toBeNull();
    expect(historyReferenceAt("@abc @", 6, 6)).toEqual({ from: 5, to: 6, query: "" });
  });

  it("matches prose or expression without merging duplicate hypotheses", () => {
    const history = [
      { id: "one", timestamp: "today", request: { text: "成交量放大" }, result: { spec: { expression: "rank(volume)" } } },
      { id: "two", timestamp: "yesterday", request: { text: "成交量放大" } },
      { id: "three", timestamp: "yesterday", request: { text: "Momentum" } },
    ];
    expect(searchLocalHistory(history, "成交量").map(entry => entry.id)).toEqual(["one", "two"]);
    expect(searchLocalHistory(history, "ＶＯＬＵＭＥ")).toEqual([history[0]]);
    expect(searchLocalHistory(history, "absent")).toEqual([]);
  });
});
