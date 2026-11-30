import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DispatchProgress } from "../RefreshButton";

describe("estimated refresh progress", () => {
  it("moves a fixed-width fill and exposes the ETA", () => {
    const html = renderToStaticMarkup(<DispatchProgress pct={0.42} remainingMin={5} done={false} locale="en" />);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="42"');
    expect(html).toContain('aria-valuetext="about 5 min remaining"');
    expect(html).toContain("motion-safe:transition-transform");
    expect(html).toContain('style="transform:scaleX(0.42)"');
  });

  it("reports that publication is still being verified after the ETA elapses", () => {
    const html = renderToStaticMarkup(<DispatchProgress pct={1} remainingMin={0} done locale="zh" />);
    expect(html).toContain('aria-valuenow="100"');
    expect(html).toContain('aria-valuetext="预计时间已到，正在确认快照发布结果"');
  });
});
