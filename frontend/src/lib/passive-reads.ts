"use client";

import { createContext, useContext } from "react";

// Applies only to passive dashboard reads, never to jobs or active run polling.
export const PassiveReadsPaused = createContext(false);
export const useReadsPaused = () => useContext(PassiveReadsPaused);

const ny = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", weekday: "short", hour: "2-digit", hourCycle: "h23",
});

export function protectedHours(now: number) {
  // A conservative display window, not a trading calendar. Includes weekday
  // holidays and early closes; the exchange clock on the server remains final.
  const parts = ny.formatToParts(now);
  const weekday = parts.find(p => p.type === "weekday")?.value;
  const hour = Number(parts.find(p => p.type === "hour")?.value);
  if (!weekday || !Number.isFinite(hour)) return true;
  return weekday !== "Sun" && weekday !== "Sat" && hour >= 9 && hour < 17;
}

export function observePassiveReads(change: (paused: boolean) => void) {
  let activity = Date.now();
  let paused = false;
  function update(next: boolean) {
    if (next !== paused) {
      paused = next;
      change(next);
    }
  }
  function resume() {
    if (document.hidden) return;
    activity = Date.now();
    update(false);
  }
  function check() {
    const now = Date.now();
    update(now - activity >= 120_000 && !protectedHours(now));
  }
  const events = ["focus", "pointerdown", "keydown", "wheel", "pointermove"];
  for (const name of events) window.addEventListener(name, resume, { passive: true });
  document.addEventListener("visibilitychange", resume);
  const timer = setInterval(check, 30_000);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", resume);
    for (const name of events) window.removeEventListener(name, resume);
  };
}
