"use client";

import { useEffect, useLayoutEffect, useRef } from "react";

const useBeforePaint = typeof window === "undefined" ? useEffect : useLayoutEffect;

interface Placement {
  target: HTMLElement;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The positioned root scrolls its direct children and the absolute indicator together. */
export function useSelectionIndicator<T extends HTMLElement = HTMLDivElement>(selectedSelector: string) {
  const rootRef = useRef<T>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const previous = useRef<Placement | null>(null);

  // Reconnect after commits so inserted, removed and reordered items are measured too.
  useBeforePaint(() => {
    const root = rootRef.current;
    const indicator = indicatorRef.current;
    if (!root || !indicator) return;

    const measure = () => {
      const target = root.querySelector<HTMLElement>(selectedSelector);
      const box = target?.getBoundingClientRect();
      if (!target || !box?.width || !box.height) {
        delete root.dataset.selectionReady;
        previous.current = null;
        return;
      }

      const origin = root.getBoundingClientRect();
      const x = box.left - origin.left - root.clientLeft + root.scrollLeft;
      const y = box.top - origin.top - root.clientTop + root.scrollTop;
      const { width, height } = box;
      const last = previous.current;
      if (last?.target === target && last.x === x && last.y === y
          && last.width === width && last.height === height) {
        return;
      }

      // Layout repairs snap. A selection change lets CSS retarget from the painted position.
      indicator.toggleAttribute("data-moving", last !== null && last.target !== target);
      Object.assign(indicator.style, {
        transform: `translate(${x}px, ${y}px)`,
        width: `${width}px`,
        height: `${height}px`,
      });
      root.dataset.selectionReady = "";
      previous.current = { target, x, y, width, height };
    };

    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(root);
    // An earlier sibling can move the selection without resizing the selected item.
    for (const child of root.children) {
      if (child !== indicator) observer?.observe(child, { box: "border-box" });
    }
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  });

  return { rootRef, indicatorRef };
}
