"use client";

import { useLayoutEffect, useRef, useState } from "react";

export function usePausableCountdown(duration: number | null, held: boolean, onExpire: () => void) {
  const [snapshot, setSnapshot] = useState({ remaining: duration ?? 0, paused: held });
  const latest = useRef({ held, onExpire });
  const reschedule = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const changed = latest.current.held !== held;
    latest.current = { held, onExpire };
    if (changed) reschedule.current?.();
  }, [held, onExpire]);

  useLayoutEffect(() => {
    if (duration === null) return;
    let remaining = duration;
    let startedAt: number | null = null;
    let timer: number | undefined;
    let expired = false;

    function sync() {
      if (expired) return;
      window.clearTimeout(timer);
      const now = performance.now();
      if (startedAt !== null) remaining = Math.max(0, remaining - (now - startedAt));
      const paused = latest.current.held || document.hidden;
      startedAt = paused ? null : now;
      setSnapshot({ remaining, paused });
      if (paused) return;
      if (remaining === 0) {
        expired = true;
        latest.current.onExpire();
        return;
      }
      timer = window.setTimeout(sync, Math.min(100, Math.ceil(remaining)));
    }

    reschedule.current = sync;
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", sync);
      reschedule.current = null;
    };
  }, [duration]);

  return snapshot;
}
