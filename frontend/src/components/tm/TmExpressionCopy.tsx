"use client";

import { useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type PointerEvent, type RefObject } from "react";
import { Check, Clipboard, X } from "lucide-react";
import { TmButton, TmIconButton } from "./TmButton";
import { TmTextarea } from "./TmField";
import { usePausableCountdown } from "./usePausableCountdown";
import styles from "./expression-copy.module.css";

const RECEIPT_MS = 4000;
const SWIPE_THRESHOLD = 44;

type Source = { text: string; sourceLabel: string; button: HTMLButtonElement; keyboard: boolean };
type Result = { id: number; source: Source; ok: boolean };

export function useExpressionCopyReceipt(zh: boolean, scope?: number | null) {
  const [result, setResult] = useState<Result | null>(null);
  const [retrying, setRetrying] = useState(false);
  const sequence = useRef(0);
  const view = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    setResult(null);
    setRetrying(false);
    return () => { sequence.current++; };
  }, [scope]);

  function restoreFocus(source: Source) {
    if (view.current?.contains(document.activeElement) && source.button.isConnected) {
      source.button.focus({ preventScroll: true });
    }
  }

  function dismiss() {
    if (!result) return;
    if (retrying) sequence.current++;
    restoreFocus(result.source);
    setResult((current) => current?.id === result.id ? null : current);
    setRetrying(false);
  }

  async function copy(source: Source, retry = false) {
    const id = ++sequence.current;
    setRetrying(retry);
    if (!retry) setResult(null);

    let ok = false;
    try {
      if (typeof navigator.clipboard?.writeText === "function") {
        await navigator.clipboard.writeText(source.text);
        ok = true;
      }
    } catch {
      // A denied write follows the same manual recovery path as a missing API.
    }
    if (id !== sequence.current) return;
    if (retry && ok) restoreFocus(source);
    setRetrying(false);
    setResult({ id, source, ok });
  }

  const success = zh ? "已复制表达式" : "Expression copied";
  const failure = zh ? "无法复制表达式" : "Could not copy expression";
  return {
    zh,
    copy,
    dismissFrom(button: HTMLButtonElement) {
      if (result?.source.button !== button) return false;
      dismiss();
      return true;
    },
    receipt: (
      <>
        <div role="status" aria-atomic="true" className="sr-only">
          {result && <span key={result.id}>{result.source.sourceLabel} · {result.ok ? success : (zh ? `${failure}。可选中原文手动复制，或重试。` : `${failure}. Select the original text to copy manually, or retry.`)}</span>}
        </div>
        {result && (
          <ExpressionReceipt
            key={result.ok ? result.id : "failure"} result={result} view={view} zh={zh}
            title={result.ok ? success : failure} retrying={retrying} onDismiss={dismiss}
            onRetry={() => { if (!retrying) void copy(result.source, true); }}
          />
        )}
      </>
    ),
  };
}

export type ExpressionCopy = ReturnType<typeof useExpressionCopyReceipt>;

export function TmExpressionCopyButton({ text, sourceLabel, controller, ...props }: {
  text: string;
  sourceLabel: string;
  controller: ExpressionCopy;
} & Pick<ComponentProps<typeof TmIconButton>, "variant" | "size" | "className">) {
  return (
    <TmIconButton
      {...props}
      label={controller.zh ? "复制表达式" : "Copy expression"}
      icon={<Clipboard className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />}
      onClick={(event) => {
        event.stopPropagation();
        void controller.copy({ text, sourceLabel, button: event.currentTarget, keyboard: event.detail === 0 });
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && controller.dismissFrom(event.currentTarget)) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    />
  );
}

function ExpressionReceipt({ result, view, zh, title, retrying, onDismiss, onRetry }: {
  result: Result;
  view: RefObject<HTMLElement>;
  zh: boolean;
  title: string;
  retrying: boolean;
  onDismiss: () => void;
  onRetry: () => void;
}) {
  const manual = useRef<HTMLTextAreaElement>(null);
  const [focus, setFocus] = useState(false);
  const [hover, setHover] = useState(false);
  const [offset, setOffset] = useState<number | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const { remaining } = usePausableCountdown(result.ok ? RECEIPT_MS : null, focus || hover || offset !== null, onDismiss);

  useLayoutEffect(() => {
    setHover(window.matchMedia("(any-hover: hover)").matches && Boolean(view.current?.matches(":hover")));
  }, [view]);

  useLayoutEffect(() => {
    if (!result.ok && result.source.keyboard && document.activeElement === result.source.button) {
      manual.current?.focus({ preventScroll: true });
    }
  }, [result]);

  function endDrag(event: PointerEvent<HTMLDivElement>, released = false) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    setOffset(null);
    const dy = event.clientY - start.y;
    if (released && dy >= SWIPE_THRESHOLD && dy > Math.abs(event.clientX - start.x)) onDismiss();
  }

  return (
    <section
      ref={view}
      aria-label={title}
      className={`${styles.receipt} ${result.ok ? styles.success : styles.failure}`}
      style={{ "--swipe-offset": `${offset ?? 0}px`, "--receipt-left": remaining / RECEIPT_MS } as CSSProperties}
      data-dragging={offset !== null || undefined}
      onPointerEnter={(event) => { if (event.pointerType === "mouse" || event.pointerType === "pen") setHover(true); }}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false); }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onDismiss();
        }
      }}
    >
      <div
        className={result.ok ? styles.swipe : styles.heading}
        onPointerDown={(event) => {
          if (!result.ok || !event.isPrimary || event.button !== 0 || drag.current) return;
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
          event.currentTarget.setPointerCapture(event.pointerId);
          setOffset(0);
        }}
        onPointerMove={(event) => {
          if (drag.current?.id === event.pointerId) {
            setOffset(Math.min(56, Math.max(0, event.clientY - drag.current.y)));
          }
        }}
        onPointerUp={(event) => endDrag(event, true)}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
      >
        <strong className="flex items-center gap-1.5 text-xs font-semibold">
          {result.ok && <Check className="h-3.5 w-3.5 text-tm-pos" aria-hidden="true" />}
          {title} · {result.source.sourceLabel}
        </strong>
        {result.ok ? <code className="line-clamp-2 break-all font-tm-mono text-xs text-tm-fg-2" title={result.source.text}>{result.source.text}</code>
          : <p className="text-xs text-tm-fg-2">{zh ? "可选中原文手动复制，或重试。" : "Select the original text to copy manually, or retry."}</p>}
      </div>
      <TmIconButton className={styles.close} label={zh ? "关闭复制回执" : "Dismiss copy receipt"}
        onClick={onDismiss} icon={<X className="h-4 w-4" aria-hidden="true" />} />
      {!result.ok && (
        <div className="flex flex-col gap-2 px-3 pb-3">
          <TmTextarea ref={manual} readOnly rows={2} aria-label={zh ? "手动复制的表达式" : "Expression for manual copy"}
            value={result.source.text} onChange={() => {}} textareaClassName="!min-h-0 select-text resize-none" />
          <div className="flex flex-wrap gap-2">
            <TmButton className="min-h-11" variant="secondary" onClick={() => {
              manual.current?.focus({ preventScroll: true });
              manual.current?.select();
            }}>{zh ? "选中原文" : "Select original"}</TmButton>
            <TmButton className="min-h-11" variant="secondary" aria-disabled={retrying} onClick={onRetry}>
              {retrying ? (zh ? "正在重试" : "Retrying") : (zh ? "重试复制" : "Retry copy")}
            </TmButton>
          </div>
        </div>
      )}
    </section>
  );
}
