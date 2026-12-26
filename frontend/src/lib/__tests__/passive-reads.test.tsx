import { afterEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TmServiceStatus } from "@/components/tm/TmServiceStatus";
import { observePassiveReads, protectedHours } from "../passive-reads";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(time: string) {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(time));
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  const change = vi.fn();
  return { change, doc, win, stop: observePassiveReads(change) };
}

it("uses New York daylight and standard time, not the browser's time zone", () => {
  expect(protectedHours(Date.parse("2026-07-06T13:00Z"))).toBe(true);
  expect(protectedHours(Date.parse("2026-12-28T13:59Z"))).toBe(false);
  expect(protectedHours(Date.parse("2026-12-28T14:00Z"))).toBe(true);
  expect(protectedHours(Date.parse("2026-12-28T21:59Z"))).toBe(true);
  expect(protectedHours(Date.parse("2026-12-28T22:00Z"))).toBe(false);
  expect(protectedHours(Date.parse("2026-12-26T16:00Z"))).toBe(false);
});

it("resumes once on visible activity, never from a hidden tab or after cleanup", () => {
  const { doc, win, change, stop } = setup("2026-12-26T17:00Z");
  vi.advanceTimersByTime(90_000);
  win.dispatchEvent(new Event("keydown"));
  vi.advanceTimersByTime(90_000);
  expect(change).not.toHaveBeenCalled();
  vi.advanceTimersByTime(30_000);
  expect(change.mock.calls).toEqual([[true]]);
  doc.hidden = true;
  win.dispatchEvent(new Event("focus"));
  vi.advanceTimersByTime(600_000);
  expect(change).toHaveBeenCalledOnce();
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  win.dispatchEvent(new Event("pointermove"));
  expect(change.mock.calls).toEqual([[true], [false]]);
  vi.advanceTimersByTime(120_000);
  stop();
  win.dispatchEvent(new Event("pointerdown"));
  expect(change).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("restores unattended read-only monitoring before open and leaves it on", () => {
  const { change, stop } = setup("2026-12-28T13:55Z");
  vi.advanceTimersByTime(5 * 60_000);
  expect(change.mock.calls).toEqual([[true], [false]]);
  vi.advanceTimersByTime(7 * 3600_000);
  expect(change).toHaveBeenCalledTimes(2);
  stop();
});

it("labels the UI pause without implying a halted bot or healthy database", () => {
  const zh = renderToStaticMarkup(<TmServiceStatus state="idle" locale="zh" />);
  expect(zh).toContain("闲置暂停刷新");
  expect(zh).toContain("不影响机器人定时任务");
  expect(zh).not.toContain("系统运行正常");
  expect(renderToStaticMarkup(<TmServiceStatus state="idle" locale="en" compact />))
    .toContain("Refresh paused");
});
