"use client";

import { useEffect, useRef, type RefObject } from "react";

export const TM_FOCUSABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

const modalStack: HTMLElement[] = [];
let savedOverflow = "";

/** Shared modal focus entry, trap, Escape close, scroll lock, and restore. */
export function useTmModalFocus(
  open: boolean,
  onClose: () => void,
  containerRef: RefObject<HTMLElement | null>,
  initialFocusRef?: RefObject<HTMLElement | null>,
) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const container = containerRef.current;
    if (!open || !container) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    if (!modalStack.length) savedOverflow = document.body.style.overflow;
    modalStack.push(container);
    document.body.style.overflow = "hidden";

    const focusable = () =>
      Array.from(containerRef.current?.querySelectorAll<HTMLElement>(TM_FOCUSABLE) ?? []).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0 && !element.closest("[inert], [hidden]"));
    (initialFocusRef?.current ?? focusable()[0] ?? containerRef.current)?.focus({ preventScroll: true });

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || modalStack[modalStack.length - 1] !== container) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const items = focusable();
      if (items.length === 0) {
        event.preventDefault();
        containerRef.current?.focus({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const topmost = modalStack[modalStack.length - 1] === container;
      modalStack.splice(modalStack.indexOf(container), 1);
      if (!modalStack.length) document.body.style.overflow = savedOverflow;
      if (topmost && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [containerRef, initialFocusRef, open]);
}
