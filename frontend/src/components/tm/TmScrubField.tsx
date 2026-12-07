"use client";

import { useId, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { GripVertical } from "lucide-react";
import { TmFieldShell } from "./TmField";
import styles from "./scrub-field.module.css";

interface Props {
  label: string;
  handleLabel: string;
  dragHint: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  suffix: string;
  disabled?: boolean;
  error?: string;
  className?: string;
}

export function TmScrubField({ label, handleLabel, dragHint, value, onChange, min, max, step = 1, suffix, disabled, error, className }: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const drag = useRef<{ pointer: number; startX: number; startValue: number } | null>(null);
  const [delta, setDelta] = useState<number | null>(null);
  const fill = Math.max(0, Math.min(100, 100 * (value - min) / (max - min)));

  function begin(event: PointerEvent<HTMLSpanElement>) {
    if (!event.isPrimary || event.button !== 0 || input.current?.matches(":disabled")) return;
    event.preventDefault();
    input.current?.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, startX: event.clientX, startValue: value };
  }
  function move(event: PointerEvent<HTMLSpanElement>) {
    const active = drag.current;
    if (!active || active.pointer !== event.pointerId || input.current?.matches(":disabled")) return;
    const steps = Math.round((event.clientX - active.startX) / 3);
    const next = Math.max(min, Math.min(max, active.startValue + steps * step));
    setDelta(next - active.startValue);
    if (next !== value) onChange(next);
  }
  function finish() {
    drag.current = null;
    setDelta(null);
  }
  return (
    <TmFieldShell label={label} htmlFor={id} className={className} error={error} errorId={`${id}-error`}>
      <div className={styles.field} data-invalid={error ? "true" : undefined} style={{ "--scrub-fill": `${fill}%` } as CSSProperties}>
        <span className={styles.grip} aria-hidden="true" title={dragHint} onPointerDown={begin} onPointerMove={move} onLostPointerCapture={finish}>
          <GripVertical size={15} aria-hidden="true" />{handleLabel}
        </span>
        <input ref={input} id={id} type="number" min={min} max={max} step={step} disabled={disabled} value={value}
          aria-invalid={Boolean(error) || undefined} aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
          onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) onChange(next); }} />
        <span className={styles.unit}>{suffix}</span>
        {delta !== null && <span className={styles.delta} aria-hidden="true">{delta > 0 ? "+" : ""}{Number(delta.toFixed(2))} {suffix}</span>}
      </div>
      <span className="sr-only" id={`${id}-hint`}>{dragHint}</span>
    </TmFieldShell>
  );
}
