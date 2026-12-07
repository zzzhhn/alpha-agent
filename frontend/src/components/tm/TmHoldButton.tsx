"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import clsx from "clsx";
import { TmButton } from "./TmButton";
import styles from "./hold-button.module.css";

const HOLD_MS = 900;
type HoldInput = { pointerId: number } | { key: string };

export function TmHoldButton({ label, holdingLabel, describedBy, onConfirm }: {
  readonly label: string;
  readonly holdingLabel: string;
  readonly describedBy?: string;
  readonly onConfirm: () => void;
}) {
  const [holding, setHolding] = useState(false);
  const active = useRef<{ input: HoldInput; timer: number } | null>(null);
  const confirm = useRef(onConfirm);

  const clearHold = useCallback(() => {
    if (!active.current) return false;
    window.clearTimeout(active.current.timer);
    active.current = null;
    return true;
  }, []);

  const cancel = useCallback(() => {
    if (clearHold()) setHolding(false);
  }, [clearHold]);

  useLayoutEffect(() => { confirm.current = onConfirm; }, [onConfirm]);
  useLayoutEffect(() => () => { clearHold(); }, [clearHold]);

  useEffect(() => {
    const cancelWhenHidden = () => { if (document.hidden) cancel(); };
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancelWhenHidden);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancelWhenHidden);
    };
  }, [cancel]);

  function begin(input: HoldInput) {
    if (active.current || document.hidden) return;
    const timer = window.setTimeout(() => {
      cancel();
      if (!document.hidden) confirm.current();
    }, HOLD_MS);
    active.current = { input, timer };
    setHolding(true);
  }

  function cancelPointer(pointerId: number) {
    const input = active.current?.input;
    if (input && "pointerId" in input && input.pointerId === pointerId) cancel();
  }

  return (
    <TmButton
      variant="danger"
      size="md"
      className={styles.button}
      data-holding={holding || undefined}
      style={{ "--hold-duration": `${HOLD_MS}ms` } as CSSProperties}
      aria-label={label}
      aria-describedby={describedBy}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary || active.current) return;
        // Keep Safari's subsequent mouse event from blurring the newly focused button.
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        begin({ pointerId: event.pointerId });
      }}
      onPointerMove={(event) => {
        const input = active.current?.input;
        if (!input || !("pointerId" in input) || input.pointerId !== event.pointerId) return;
        // Pointer capture still sends moves here when the pointer leaves the button.
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX >= rect.right ||
          event.clientY < rect.top || event.clientY >= rect.bottom) cancel();
      }}
      onPointerLeave={(event) => cancelPointer(event.pointerId)}
      onPointerUp={(event) => cancelPointer(event.pointerId)}
      onPointerCancel={(event) => cancelPointer(event.pointerId)}
      onLostPointerCapture={(event) => cancelPointer(event.pointerId)}
      onContextMenu={(event) => event.preventDefault()}
      onBlur={cancel}
      onKeyDown={(event) => {
        if (event.key === "Escape" && active.current) {
          event.preventDefault();
          cancel();
          return;
        }
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        if (!event.repeat && !event.altKey && !event.ctrlKey && !event.metaKey) begin({ key: event.key });
      }}
      onKeyUp={(event) => {
        if (event.key !== " " && event.key !== "Enter") return;
        event.preventDefault();
        const input = active.current?.input;
        if (input && "key" in input && input.key === event.key) cancel();
      }}
    >
      <span className="grid">
        <span className={clsx("col-start-1 row-start-1", holding && "invisible")}>{label}</span>
        <span className={clsx("col-start-1 row-start-1", !holding && "invisible")}>{holdingLabel}</span>
      </span>
    </TmButton>
  );
}
