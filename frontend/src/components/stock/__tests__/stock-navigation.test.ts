import { describe, expect, it } from "vitest";
import { alertStockHref, picksStockHref, stockReturnHref } from "../stock-navigation";

function returnFrom(href: string) {
  return stockReturnHref(new URL(href, "http://localhost").searchParams);
}

describe("stock detail return links", () => {
  it("returns to the original linked picks board", () => {
    expect(returnFrom(picksStockHref("BRK.B", "long", "short"))).toBe("/picks?mode=long&side=short");
    expect(returnFrom(picksStockHref("NVDA", "short", "long"))).toBe("/picks?mode=short");
    expect(returnFrom(picksStockHref("NVDA", undefined, "short"))).toBe("/picks?side=short");
  });

  it("returns alert research to the inbox", () => {
    const href = alertStockHref("MSFT");
    expect(href).toBe("/stock/MSFT?from=alerts");
    expect(returnFrom(href)).toBe("/alerts");
  });

  it("uses a safe Picks fallback for direct stock visits and unknown origins", () => {
    expect(returnFrom("/stock/NVDA")).toBe("/picks");
    expect(returnFrom("/stock/NVDA?from=https%3A%2F%2Fexample.com")).toBe("/picks");
    expect(returnFrom("/stock/NVDA?from=picks&mode=invalid&side=invalid")).toBe("/picks");
  });
});
