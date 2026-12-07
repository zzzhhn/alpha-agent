"use client";

import { useId, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { Clock3 } from "lucide-react";
import { TmButton, TmRowButton } from "@/components/tm/TmButton";

type Grip = { id: number; x: number; y: number; width: number; open: boolean; dragging: boolean };

export function AlertSwipeRow({ id, ticker, active, eligible, open, locked, zh, onOpenChange, onInspect, onSnooze, children }: {
  id: number;
  ticker: string;
  active: boolean;
  eligible: boolean;
  open: boolean;
  locked: boolean;
  zh: boolean;
  onOpenChange: (open: boolean) => void;
  onInspect: () => void;
  onSnooze: () => void;
  children: ReactNode;
}) {
  const railId = useId();
  const rail = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const pick = useRef<HTMLButtonElement>(null);
  const grip = useRef<Grip | null>(null);
  const suppressClick = useRef(false);

  function resetDrag() {
    grip.current = null;
    if (pick.current) {
      delete pick.current.dataset.dragging;
      pick.current.style.removeProperty("--alert-drag-offset");
    }
  }

  useLayoutEffect(() => {
    if (locked || !eligible) resetDrag();
  }, [eligible, locked]);

  function pointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0 || grip.current) return;
    suppressClick.current = false;
    if (!eligible || locked || !rail.current) return;
    if (event.pointerType === "touch" && (event.clientX < 24 || event.clientX > window.innerWidth - 24)) return;
    grip.current = { id: event.pointerId, x: event.clientX, y: event.clientY, width: rail.current.offsetWidth, open, dragging: false };
  }

  function pointerMove(event: PointerEvent<HTMLButtonElement>) {
    const drag = grip.current;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.dragging) {
      if (Math.abs(dy) >= 10 && Math.abs(dy) >= Math.abs(dx)) {
        suppressClick.current = true;
        resetDrag();
        return;
      }
      if (Math.abs(dx) < 10 || Math.abs(dx) <= Math.abs(dy) * 1.25) return;
      suppressClick.current = true;
      drag.dragging = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.dataset.dragging = "true";
    }
    const exposure = Math.min(drag.width, Math.max(0, (drag.open ? drag.width : 0) - dx));
    event.currentTarget.style.setProperty("--alert-drag-offset", `${-exposure}px`);
  }

  function finish(event: PointerEvent<HTMLButtonElement>, cancelled: boolean) {
    const drag = grip.current;
    if (!drag || drag.id !== event.pointerId) return;
    resetDrag();
    if (cancelled || !drag.dragging || locked || !eligible) return;
    const dx = event.clientX - drag.x;
    const distance = drag.width * .38;
    onOpenChange(drag.open ? dx < distance : dx <= -distance);
  }

  return (
    <div className={eligible ? "alert-swipe-row" : undefined} data-open={eligible && open || undefined}
      onKeyDown={event => {
        if (open && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          toggle.current?.focus({ preventScroll: true });
          onOpenChange(false);
        }
      }}>
      <div className={eligible ? "alert-swipe-viewport" : undefined}>
        <TmRowButton
          ref={pick}
          data-alert-row={id}
          aria-pressed={active}
          aria-controls="alert-inspector"
          className={`alerts-inbox-row w-full border-l-2 px-4 py-3 text-left transition-colors ${active ? "border-tm-accent bg-tm-accent-soft" : "border-transparent hover:bg-tm-bg-2"}`}
          onPointerDown={pointerDown}
          onPointerMove={pointerMove}
          onPointerUp={event => finish(event, false)}
          onPointerCancel={event => finish(event, true)}
          onPointerLeave={event => { if (!grip.current?.dragging) finish(event, true); }}
          onLostPointerCapture={event => { if (event.target === event.currentTarget) finish(event, true); }}
          onClick={event => {
            if (event.detail > 0 && suppressClick.current) return;
            onInspect();
          }}>
          {children}
        </TmRowButton>
        {eligible && (
          <TmButton ref={toggle} variant="ghost" className="alert-swipe-toggle" aria-disabled={locked || undefined}
            aria-expanded={open} aria-controls={railId} aria-label={zh ? `${ticker} 快捷操作` : `${ticker} quick actions`}
            onClick={() => { if (!locked) onOpenChange(!open); }}>
            {zh ? "操作" : "Actions"}
          </TmButton>
        )}
        {eligible && (
          <div ref={rail} id={railId} className="alert-swipe-rail" aria-hidden={!open}>
            {open ? <TmButton variant="secondary" disabled={locked} onClick={onSnooze}
              aria-label={zh ? `将 ${ticker} 稍后 4 小时` : `Snooze ${ticker} for 4 hours`}>
              <Clock3 className="h-3.5 w-3.5" aria-hidden="true" />
              {zh ? "稍后 4 小时" : "Snooze 4h"}
            </TmButton> : <span aria-hidden="true"><Clock3 className="h-3.5 w-3.5" />{zh ? "稍后 4 小时" : "Snooze 4h"}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
