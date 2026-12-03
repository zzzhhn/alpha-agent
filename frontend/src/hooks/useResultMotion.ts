"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

type ViewKey = string | number | null;
type Play = () => Animation[];

/** Play on the committed destination of an explicit action, before the first paint. */
export function useResultMotion(view: ViewKey) {
  const intent = useRef<{ target: ViewKey; play: Play } | null>(null);

  useLayoutEffect(() => {
    const request = intent.current;
    if (!request || request.target !== view) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (preference.matches) return;

    const animations = request.play();
    const stop = () => animations.forEach(animation => animation.cancel());
    preference.addEventListener("change", stop, { once: true });
    return () => {
      preference.removeEventListener("change", stop);
      stop();
    };
  }, [view]);

  // Discard even an ignored or superseded action, so a later refresh cannot play it.
  useLayoutEffect(() => { intent.current = null; });

  return useCallback((target: ViewKey, play: Play) => {
    intent.current = view !== null && target !== view ? { target, play } : null;
  }, [view]);
}

/** Paging controls can be below a long list on phones. Move the items in sight. */
export function slideVisibleResults(list: HTMLElement | null | undefined, selector: string, forward: boolean) {
  if (!list) return [];
  const bounds = list.getBoundingClientRect();
  const workspace = list.closest("main")?.getBoundingClientRect();
  const top = Math.max(0, workspace?.top ?? 0, bounds.top);
  const bottom = Math.min(window.innerHeight, workspace?.bottom ?? window.innerHeight, bounds.bottom);
  const visible: HTMLElement[] = [];
  for (const item of list.querySelectorAll<HTMLElement>(selector)) {
    const rect = item.getBoundingClientRect();
    if (rect.top >= bottom) break;
    if (rect.bottom <= top) continue;
    visible.push(item);
    if (visible.length === 4) break;
  }
  const easing = getComputedStyle(list).getPropertyValue("--tm-motion-ease").trim() || "ease-out";
  return visible.map((item, index) => item.animate(
    [{ transform: `translateX(${forward ? 12 : -12}px)` }, { transform: "none" }],
    { duration: 240, delay: index * 24, easing, fill: "backwards" },
  ));
}
