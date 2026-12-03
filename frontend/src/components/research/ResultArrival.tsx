"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

export function ResultArrival({ runId, children }: {
  readonly runId: number | string | null;
  readonly children: ReactNode;
}) {
  const markerRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const marker = markerRef.current;
    if (runId === null || !marker?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const animation = marker.animate([
      { opacity: 1, transform: "scaleX(0.12)" },
      { opacity: 1, transform: "scaleX(1)", offset: 0.35 },
      { opacity: 1, transform: "scaleX(1)", offset: 0.62 },
      { opacity: 0, transform: "scaleX(1)" },
    ], { duration: 650, easing: "ease-out" });
    return () => animation.cancel();
  }, [runId]);

  return (
    <span className="relative inline-block">
      <span
        ref={markerRef}
        data-result-arrival=""
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-0.5 left-0 h-0.5 w-full max-w-16 origin-left bg-tm-accent opacity-0 motion-reduce:hidden print:hidden"
      />
      {children}
    </span>
  );
}
