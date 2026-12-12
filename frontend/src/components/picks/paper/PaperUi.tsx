"use client";

/**
 * PaperUi — small shared pieces for the /paper screen, styled to match the
 * BrainMiningPanel visual language (the platform's tm- baseline):
 *   - Metric: label-over-value, no card shell (KPI fix #1)
 *   - StatusChip: border-only 9px chip, GradeBadge geometry (fix #5)
 *   - Disclaimer: persistent honesty label (fix #6), lucide icon not emoji
 *   - TwoStepConfirm: inline two-step confirm, replaces window.confirm (fix #3)
 */
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import { TmButton } from "@/components/tm/TmButton";

export function Metric({
  label,
  value,
  tone = "text-tm-fg",
}: {
  readonly label: string;
  readonly value: string;
  readonly tone?: string;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="font-tm-mono text-xs uppercase tracking-[0.08em] text-tm-muted">
        {label}
      </span>
      <span className={`font-tm-mono text-base font-semibold tabular-nums ${tone}`}>
        {value}
      </span>
    </div>
  );
}

const STATUS_CLS: Record<string, string> = {
  pending: "border-tm-warn text-tm-warn",
  filled: "border-tm-pos text-tm-pos",
  cancelled: "border-tm-rule text-tm-muted",
  expired: "border-tm-rule text-tm-muted",
  failed: "border-tm-neg text-tm-neg",
};

export function StatusChip({ status, label }: { readonly status: string; readonly label: string }) {
  const cls = STATUS_CLS[status] ?? "border-tm-rule text-tm-muted";
  return (
    <span className={`border px-1 py-px font-tm-mono text-xs font-bold uppercase ${cls}`}>
      {label}
    </span>
  );
}

export function Disclaimer({ limitSide }: { limitSide?: "buy" | "sell" } = {}) {
  const { locale } = useLocale();
  const limitRule = limitSide === "buy"
    ? (locale === "zh" ? "低于" : "below")
    : (locale === "zh" ? "高于" : "above");
  return (
    <p
      data-tour="sim-disclaimer"
      className="flex items-center gap-1.5 font-tm-mono text-xs leading-snug text-tm-muted"
    >
      <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={1.75} />
      {limitSide ? (
        locale === "zh"
          ? `模拟限价单：最多等 5 个交易日。收盘价须${limitRule}限价，才按限价撮合；相等不成交。`
          : `Paper limit order: a close strictly ${limitRule} the limit fills at the limit price. Expires after 5 trading sessions.`
      ) : t(locale, "sim.disclaimer")}
    </p>
  );
}

type ConfirmState = "idle" | "confirm" | "sending" | "done" | "error";

/**
 * Two-step inline confirm — replaces window.confirm. Idle → click shows an
 * inline warning + [confirm]/[cancel]; confirming runs `onConfirm`; success
 * flashes a checkmark for 2s. Tone "neg" is for destructive actions (reset).
 */
export function TwoStepConfirm({
  idleLabel,
  warnText,
  doneText,
  onConfirm,
  tone = "neg",
  disabled = false,
}: {
  readonly idleLabel: string;
  readonly warnText: string;
  readonly doneText: string;
  readonly onConfirm: () => Promise<void>;
  readonly tone?: "neg" | "accent";
  readonly disabled?: boolean;
}) {
  const { locale } = useLocale();
  const [state, setState] = useState<ConfirmState>("idle");
  const [err, setErr] = useState<string | null>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const feedbackRef = useRef<HTMLSpanElement>(null);
  const focusNext = useRef(false);
  const pending = useRef(false);

  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    (state === "done" ? feedbackRef.current : actionRef.current)?.focus({ preventScroll: true });
  }, [state]);

  useEffect(() => {
    if (state !== "done") return;
    const timer = setTimeout(() => {
      focusNext.current = document.activeElement === feedbackRef.current;
      setState("idle");
    }, 2000);
    return () => clearTimeout(timer);
  }, [state]);

  function dismiss() {
    focusNext.current = true;
    setState("idle");
  }

  async function confirm() {
    if (pending.current || disabled) return;
    pending.current = true;
    setState("sending");
    setErr(null);
    try {
      await onConfirm();
      focusNext.current = document.activeElement === actionRef.current || document.activeElement === document.body;
      setState("done");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      focusNext.current = document.activeElement === actionRef.current || document.activeElement === document.body;
      setState("error");
    } finally {
      pending.current = false;
    }
  }

  if (state === "done") {
    return (
      <span ref={feedbackRef} role="status" tabIndex={-1} className="inline-flex items-center gap-1.5 font-tm-mono text-xs text-tm-pos">
        <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} />
        {doneText}
      </span>
    );
  }

  if (state === "confirm" || state === "sending" || state === "error") {
    return (
      <div className="flex flex-wrap items-center gap-2" onKeyDown={event => {
        if (event.key === "Escape" && !pending.current) {
          event.preventDefault();
          dismiss();
        }
      }}>
        <span className="font-tm-mono text-xs text-tm-muted">{warnText}</span>
        <TmButton
          ref={actionRef}
          variant={tone === "neg" ? "danger" : "secondary"}
          size="xs"
          onClick={() => void confirm()}
          loading={state === "sending"}
          disabled={disabled}
          loadingLabel={t(locale, "sim.confirm_btn")}
        >
          {t(locale, "sim.confirm_btn")}
        </TmButton>
        <TmButton
          variant="ghost"
          size="xs"
          disabled={state === "sending"}
          onClick={dismiss}
        >
          {t(locale, "sim.cancel_btn")}
        </TmButton>
        {state === "error" && err ? (
          <span role="alert" className="break-words font-tm-mono text-xs text-tm-neg">{err}</span>
        ) : null}
      </div>
    );
  }

  return (
    <TmButton
      ref={actionRef}
      variant="secondary"
      size="xs"
      disabled={disabled}
      onClick={() => { focusNext.current = true; setState("confirm"); }}
      className="hover:border-tm-neg hover:text-tm-neg"
    >
      {idleLabel}
    </TmButton>
  );
}
