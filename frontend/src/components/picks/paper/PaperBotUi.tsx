"use client";

import { useState } from "react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { useTimezonePreference } from "@/hooks/useTimezonePreference";
import { TmStatePane } from "@/components/tm/TmStatePane";
import { TmPagination } from "@/components/tm/TmPagination";
import { TmDrawer } from "@/components/tm/TmDrawer";
import { TmButton, TmLinkButton } from "@/components/tm/TmButton";
import { PaperApiError, type OrderOut } from "@/lib/api/paper";
import { type HoldingReview, type PaperBotRun, type PaperBotRunStatus, type PaperBotTickerReview } from "@/lib/api/paper-bot";
import { t, type Locale, type TranslationKey } from "@/lib/i18n";
import { holdingReviewLabel } from "./holdingReviewLabel";
import { SegmentedTabs } from "@/components/ui/SegmentedTabs";
import { RunEventEvidence } from "@/components/research/ForwardEvidence";
import { Metric } from "./PaperUi";

export function botModelLabel(provider: string | null, model: string | null) {
  return model || provider || "—";
}

export function botRunLabel(locale: Locale, status: PaperBotRunStatus) {
  return t(locale, `sim.bot.status.${status}`);
}

export function botOutcomeLabel(locale: Locale, run: PaperBotRun) {
  const outcome = run.outcome;
  if (outcome && outcome !== "unclassified" && outcome !== "queued" && outcome !== "running" &&
      outcome !== "skipped" && outcome !== "stopped") {
    const key = `sim.bot.disposition.${outcome}` as const;
    return t(locale, key) ?? botRunLabel(locale, run.status);
  }
  if (run.status === "partial" || (run.status === "completed" &&
      ["orders_settled", "execution_partial"].includes(String(run.result?.outcome_reason)))) {
    const orders = run.order_summary;
    if (!orders) return botRunLabel(locale, run.status);
    if (!orders.filled && orders.pending) return t(locale, "sim.bot.disposition.pending");
    if (!orders.filled && orders.total) return t(locale, "sim.bot.disposition.unfilled");
    if (!orders.filled) return botRunLabel(locale, run.status);
    if (run.status === "partial" || orders.filled < orders.total) return t(locale, "sim.bot.outcome.partial");
  }
  if (run.status === "completed") {
    switch (run.result?.outcome_reason) {
      case "orders_settled": return t(locale, "sim.bot.outcome.orders_settled");
      case "targets_unchanged": return t(locale, "sim.bot.outcome.targets_unchanged");
      case "execution_partial": return t(locale, "sim.bot.outcome.partial");
    }
  }
  return botRunLabel(locale, run.status);
}

const botTextKeys: Record<string, TranslationKey> = {
  keep_positions: "sim.bot.text.keep_positions",
  keep_cash: "sim.bot.text.keep_cash",
  target_weight: "sim.bot.text.target_weight",
  max_positions: "sim.bot.text.max_positions",
  max_position_weight: "sim.bot.text.max_position_weight",
  horizon_sessions: "sim.bot.text.horizon_sessions",
  research_run_id: "sim.bot.text.research_run_id",
  evidence_ids: "sim.bot.text.evidence_ids",
  top_n: "sim.bot.text.top_n",
  held_outside_top_n: "sim.bot.text.held_outside_top_n",
  rebalance: "sim.bot.text.rebalance",
  no_trade_reason: "sim.bot.text.no_trade_reason",
};
const botTextPattern = new RegExp(`\\b(${Object.keys(botTextKeys).join("|")})\\b`, "g");

/** Translate known field tokens without rewriting the model's reasoning or values. */
export function humanizeBotText(text: string, locale: Locale) {
  return text.replace(botTextPattern, token => t(locale, botTextKeys[token]));
}

export function botStageLabel(locale: Locale, run: PaperBotRun) {
  const keys: Record<string, TranslationKey> = {
    gathering: "sim.bot.stage.gathering", deciding: "sim.bot.stage.deciding",
    validating: "sim.bot.stage.validating", executing: "sim.bot.stage.executing",
    researching: "sim.bot.stage.researching", settling: "sim.bot.stage.settling",
    valuing: "sim.bot.stage.valuing",
  };
  return run.stage && keys[run.stage] ? t(locale, keys[run.stage]) : botRunLabel(locale, run.status);
}

export function botTriggerLabel(locale: Locale, trigger: string) {
  if (trigger === "manual") return t(locale, "sim.bot.manual");
  if (trigger.includes("open")) return t(locale, "sim.bot.open_trigger");
  if (trigger.includes("close")) return t(locale, "sim.bot.close_trigger");
  return t(locale, "sim.bot.schedule_trigger");
}

export function botZoneLabel(zone: string, locale: Locale) {
  if (zone === "Asia/Shanghai") return t(locale, "sim.bot.zone.beijing");
  if (zone === "America/New_York") return t(locale, "sim.bot.zone.new_york");
  return zone;
}

export function botTime(value: string | null | undefined, locale: Locale, zone: string) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat(locale === "zh" ? "zh-CN" : "en-US", {
    timeZone: zone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(date);
}

export function botZonedTime(value: string | null | undefined, locale: Locale, zone: string) {
  const time = botTime(value, locale, zone);
  return time === "—" ? time : `${time} ${botZoneLabel(zone, locale)}`;
}

const reasonKeys: Record<string, TranslationKey> = {
  review_incomplete:"sim.bot.reason.review_incomplete",
  market_closed:"sim.bot.reason.market_closed", near_close:"sim.bot.reason.near_close",
  credential_missing:"sim.bot.reason.credential_missing", storage_headroom_low:"sim.bot.reason.storage_headroom_low",
  account_inactive:"sim.bot.reason.account_inactive", daily_limit:"sim.bot.reason.daily_limit",
  run_active:"sim.bot.reason.run_active", research_unavailable:"sim.bot.reason.research_unavailable",
  research_stale:"sim.bot.reason.research_stale", schedule_paused:"sim.bot.reason.schedule_paused",
  schedule_disabled:"sim.bot.reason.schedule_paused", paused:"sim.bot.reason.schedule_paused",
  scheduled:"sim.bot.scheduled", no_slots_enabled:"sim.bot.reason.no_slots_enabled",
  keep_cash:"sim.bot.reason.keep_cash", keep_positions:"sim.bot.reason.keep_positions", hold:"sim.bot.text.keep_positions",
  strategy_no_op:"sim.bot.reason.strategy_no_op", evidence_insufficient:"sim.bot.reason.evidence_insufficient",
  config_changed:"sim.bot.reason.config_changed", execution_window_expired:"sim.bot.reason.execution_window_expired",
  decision_budget_exhausted:"sim.bot.reason.decision_budget_exhausted", model_timeout:"sim.bot.reason.model_timeout",
  invalid_output:"sim.bot.reason.invalid_output", research_budget_exhausted:"sim.bot.reason.research_budget_exhausted",
  output_truncated:"sim.bot.reason.output_truncated", model_empty_response:"sim.bot.reason.model_empty_response",
  execution_blocked:"sim.bot.reason.execution_blocked", targets_unchanged:"sim.bot.reason.targets_unchanged",
  execution_partial:"sim.bot.reason.execution_partial", orders_settled:"sim.bot.reason.orders_settled",
  stage_failed:"sim.bot.reason.stage_failed", dispatch_failed:"sim.bot.reason.dispatch_failed",
  targets_proposed:"sim.bot.reason.targets_proposed", orders_accepted:"sim.bot.reason.orders_accepted",
  account_unavailable:"sim.bot.reason.account_inactive", enqueue_failed:"sim.bot.reason.dispatch_failed", slot_expired:"sim.bot.reason.slot_expired",
  trigger_not_observed:"sim.bot.reason.trigger_not_observed", runner_dispatch_failed:"sim.bot.reason.dispatch_failed",
};

export function botReason(locale: Locale, reason: string | null | undefined) {
  if (!reason) return "—";
  return reasonKeys[reason] ? t(locale, reasonKeys[reason]) : reason;
}

export function PaperBotState({ error, loading, onRetry }: { readonly error?: unknown; readonly loading?: boolean; readonly onRetry?: () => void }) {
  const { locale } = useLocale();
  const auth = error instanceof PaperApiError && error.status === 401;
  return <div className="p-3">
    <TmStatePane state={loading ? "loading" : auth ? "unauthorized" : "error"} title={t(locale, loading ? "common.loading" : auth ? "sim.bot.auth" : "sim.bot.unavailable")} description={!loading && !auth ? t(locale, "sim.bot.unavailable_hint") : undefined} action={!loading && !auth && onRetry ? {label:t(locale,"sim.bot.retry"),onClick:onRetry} : undefined} className="border-0 !bg-transparent" />
    {!loading && !auth && error instanceof Error ? <details className="px-3 text-xs leading-5 text-tm-muted"><summary className="cursor-pointer">{t(locale,"sim.bot.diagnostics")}</summary><p className="mt-2 whitespace-pre-wrap break-words">{error.message}</p></details> : null}
    {auth ? <TmLinkButton href="/signin?callbackUrl=%2Fpaper%3Faccount%3Dbot">{t(locale,"sim.auth.cta")}</TmLinkButton> : null}
  </div>;
}

const BOT_PAGE_SIZE = 5;

export function PaperBotPagination({ page, total, loading, onChange }: { readonly page: number; readonly total: number; readonly loading: boolean; readonly onChange: (page: number) => void }) {
  const { locale } = useLocale();
  return <TmPagination page={page} pageSize={BOT_PAGE_SIZE} totalItems={total} pageSizeOptions={[BOT_PAGE_SIZE]} onPageChange={onChange} onPageSizeChange={() => {}} loading={loading} labels={{navigation:t(locale,"sim.bot.pagination"),previous:t(locale,"sim.bot.previous"),previousAriaLabel:t(locale,"sim.bot.previous"),next:t(locale,"sim.bot.next_page"),nextAriaLabel:t(locale,"sim.bot.next_page"),page:(current,count)=>`${current} / ${count}`,pageSize:t(locale,"sim.bot.per_page"),total:n=>t(locale,"sim.bot.total").replace("{n}",String(n))}} />;
}

export function botRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function recordedBotActions(run: PaperBotRun) {
  const decision=botRecord(run.result?.decision);
  const planned=Array.isArray(decision?.actions) ? decision.actions.map(botRecord).filter((row): row is Record<string,unknown>=>row!==null) : [];
  const actual=run.result?.actions ?? run.result?.action_results;
  const raw=Array.isArray(actual) && actual.length ? actual : decision?.actions ?? actual;
  return Array.isArray(raw) ? raw.map(botRecord).filter((row): row is Record<string,unknown>=>row!==null).map(action=>({...planned.find(plan=>plan.action_id === action.action_id),...action})) : [];
}

export function PaperBotDecisionSummary({ run, timeZone: explicitZone, actionLimit = 4, compact = false }: {
  readonly run: PaperBotRun; readonly timeZone?: string; readonly actionLimit?: number; readonly compact?: boolean;
}) {
  const { locale } = useLocale();
  const { timeZone: preferredZone } = useTimezonePreference();
  const timeZone = explicitZone ?? preferredZone;
  const result = run.result;
  const decision = botRecord(result?.decision);
  const cash = result?.cash_review;
  const context = botRecord(result?.context) ?? botRecord(botRecord(run)?.context);
  const sources = [result, decision, context];
  const evidenceIds = [...new Set([
    ...sources.flatMap(source => Array.isArray(source?.evidence_ids) ? source.evidence_ids.filter((id): id is string => typeof id === "string" && !!id) : []),
    ...recordedBotActions(run).flatMap(action => Array.isArray(action.evidence_ids) ? action.evidence_ids.filter((id): id is string => typeof id === "string" && !!id) : []),
  ])];
  const researchId = sources.map(source => source?.research_run_id).find(value => typeof value === "string" && !!value || typeof value === "number");
  const snapshot = sources.flatMap(source => [source?.snapshot_date, source?.research_as_of]).find((value): value is string => typeof value === "string" && !!value);
  const reason = runReason(run, result?.outcome_reason ?? decision?.no_trade_reason);
  const active = run.status === "queued" || run.status === "running";
  const hasReferences = evidenceIds.length > 0 || researchId != null || Boolean(snapshot);
  const headingClass = "text-xs font-medium leading-6 text-tm-muted";
  if (modelDecisionFailed(run) && !hasReferences) {
    // The compact parent already shows the cause. A failed generation
    // isn't a decision with an empty action and a missing citation.
    return <div className="space-y-2 text-xs leading-6 text-tm-muted">
      {!compact && <p className="text-tm-fg">{botRunSummary(run, locale)}</p>}
      <p>{t(locale, "sim.bot.output.not_decided")}</p>
      {run.summary && <details><summary className="cursor-pointer">{t(locale, "sim.bot.summary.original")}</summary>
        <p className="mt-2 whitespace-pre-wrap break-words">{run.summary}</p>
      </details>}
    </div>;
  }
  return <div className="paper-decision-notes grid min-w-0 gap-2 text-sm leading-6 text-tm-fg">
    {(!compact || (typeof reason === "string" && reason)) && <section className="space-y-1"><h3 className={headingClass}>{t(locale, "sim.bot.summary.conclusion")}</h3><div>{!compact && <p>{botOutcomeLabel(locale, run)}</p>}<p className="text-xs leading-6 text-tm-fg-2">{modelDecisionFailed(run) ? botRunSummary(run, locale) : botReason(locale, typeof reason === "string" ? reason : null)}</p></div></section>}
    <section><h3 className={headingClass}>{t(locale, "sim.bot.summary.actions")}</h3><div className="min-w-0">{recordedBotActions(run).length ? <PaperBotActions run={run} limit={actionLimit} showHeading={false} timeZone={timeZone} /> : <p className="text-xs text-tm-muted">{active ? "—" : t(locale, "sim.bot.no_order_evidence")}</p>}</div></section>
    {(!compact || !run.summary) && <section className="space-y-1"><h3 className={headingClass}>{t(locale, "sim.bot.summary.reason")}</h3><p className="whitespace-pre-wrap break-words">{run.summary ? humanizeBotText(run.summary, locale) : t(locale, active ? "sim.bot.running_hint" : "sim.bot.no_result")}</p></section>}
    {cash && <section>
      <h3 className={headingClass}>{locale === "zh" ? "现金取舍" : "Cash trade-off"}</h3>
      <div className="flex flex-wrap items-baseline gap-x-3 text-xs leading-6 text-tm-fg-2">
        <span>{locale === "zh" ? "当时可用" : "Available then"} <b className="font-tm-mono">${cash.available_usd.toLocaleString("en-US")}{cash.available_pct == null ? "" : ` (${cash.available_pct.toFixed(1)}%)`}</b></span>
        <span>{locale === "zh" ? `空位 ${cash.free_slots} · 往返成本 ${cash.round_trip_bps} bps` : `${cash.free_slots} free slots · ${cash.round_trip_bps} bps round trip`}</span>
        <span>{locale === "zh" ? "相对 SPY，若涨 / 跌 1%，现金约" : "Cash vs SPY if +1% / −1%:"} <span className="font-tm-mono">−${Math.abs(cash.cash_vs_spy_up_1pct_usd).toFixed(2)} / +${cash.cash_vs_spy_down_1pct_usd.toFixed(2)}</span></span>
      </div>
    </section>}
    <section className="space-y-1"><h3 className={headingClass}>{t(locale, "sim.bot.summary.evidence")}</h3>{compact && !hasReferences ? (
      <p className="text-xs text-tm-muted">{active ? "—" : t(locale, "sim.bot.summary.no_references")}</p>
    ) : <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs text-tm-muted">
      <dt>{t(locale, "sim.bot.text.evidence_ids")}</dt><dd className="break-words font-tm-mono">{evidenceIds.length ? evidenceIds.join(", ") : "—"}</dd>
      <dt>{t(locale, "sim.bot.text.research_run_id")}</dt><dd className="break-words font-tm-mono">{researchId == null ? "—" : String(researchId)}</dd>
      <dt>{t(locale, "sim.bot.summary.snapshot_date")}</dt><dd>{snapshot ? /^\d{4}-\d{2}-\d{2}$/.test(snapshot) ? snapshot : botZonedTime(snapshot, locale, timeZone) : "—"}</dd>
    </dl>}</section>
    <details className="text-xs text-tm-muted"><summary className="cursor-pointer">{t(locale, "sim.bot.summary.original")}</summary><p className="mt-2 whitespace-pre-wrap break-words">{run.summary || "—"}</p></details>
  </div>;
}

export function PaperBotOutcome({ run }: { readonly run: PaperBotRun }) {
  const { locale }=useLocale();
  const decision=botRecord(run.result?.decision);
  const reason = runReason(run, decision?.no_trade_reason ?? run.result?.outcome_reason);
  const active=run.status === "queued" || run.status === "running";
  const noActions=!recordedBotActions(run).length;
  return <div className="space-y-1 text-xs leading-5 text-tm-muted">
    {typeof reason === "string" && reason ? <p>{t(locale,"sim.bot.outcome_reason")} · {modelDecisionFailed(run) ? botRunSummary(run, locale) : botReason(locale, reason)}</p> : null}
    {noActions && !active ? <p>{t(locale,"sim.bot.no_order_evidence")}</p> : null}
  </div>;
}

function runReason(run: PaperBotRun, fallback: unknown) {
  if (run.outcome === "review_incomplete") return "review_incomplete";
  // Old rows may describe an earlier successful research pass in diagnostics.
  return run.status === "failed" && run.error === "LLMEmptyResponseError" ? "model_empty_response" : fallback;
}

function modelDecisionFailed(run: PaperBotRun) {
  if (run.status !== "failed" || run.order_summary?.total || recordedBotActions(run).length) return false;
  const reason = runReason(run, run.result?.outcome_reason);
  return reason === "model_empty_response" || reason === "model_timeout" ||
    reason === "output_truncated" || reason === "invalid_output";
}

/** Localize the failure at read time. The original summary remains in the disclosure. */
export function botRunSummary(run: PaperBotRun, locale: Locale) {
  if (run.outcome === "review_incomplete") return t(locale,"sim.bot.reason.review_incomplete");
  const fallback = run.summary ? humanizeBotText(run.summary, locale) : "—";
  if (run.status !== "failed" || run.order_summary?.total || recordedBotActions(run).length) return fallback;
  const reason = runReason(run, run.result?.outcome_reason);
  const output = botRecord(botRecord(run.result?.diagnostics)?.model_output);
  if (reason === "output_truncated" && output?.parse_status === "truncated" && output.truncation_source === "provider") {
    return t(locale, "sim.bot.output.confirmed_limit");
  }
  if (modelDecisionFailed(run) && typeof reason === "string") return botReason(locale, reason);
  const stage = run.result?.failed_stage;
  if (reason === "stage_failed" && typeof stage === "string") {
    const label = botStageLabel(locale, { ...run, stage });
    if (label !== botRunLabel(locale, run.status)) {
      return t(locale, "sim.bot.output.failed_at").replace("{stage}", label);
    }
  }
  return fallback;
}

export function botRecordedUsage(run: PaperBotRun, locale: Locale) {
  // The run counters default to zero. A reported zero for the final attempt
  // says nothing about earlier attempts, so show it only on the receipt.
  const input = run.prompt_tokens || null;
  const output = run.completion_tokens || null;
  return input == null && output == null ? t(locale, "sim.bot.tokens_unknown")
    : `${input ?? "—"} / ${output ?? "—"}`;
}

export function PaperBotOutputEvidence({ value, priorEmpty = false }: {
  readonly value: unknown; readonly priorEmpty?: boolean;
}) {
  const {locale}=useLocale();
  const output=botRecord(value);
  if (priorEmpty) return <p className="text-xs text-tm-warn">
    {t(locale, output?.parse_status === "valid" ? "sim.bot.output.prior" : "sim.bot.output.empty")}
  </p>;
  if(!output) return null;
  const statuses:Record<string,TranslationKey> = {
    valid:"sim.bot.output.valid", empty:"sim.bot.output.empty",
    provider_output_incomplete:"sim.bot.output.incomplete",
    truncated:output.truncation_source === "token_limit_inferred" ? "sim.bot.output.inferred" : "sim.bot.output.truncated",
    invalid_json:"sim.bot.output.invalid_json", schema_mismatch:"sim.bot.output.schema_mismatch",
    context_mismatch:"sim.bot.output.context_mismatch", output_size_exceeded:"sim.bot.output.too_large",
  };
  const stop = output.finish_reason && output.finish_reason !== "unknown"
    ? String(output.finish_reason) : t(locale, "sim.bot.output.unspecified");
  const hasSubtotal = output.recorded_prompt_tokens != null || output.recorded_completion_tokens != null;
  // Legacy adapters use zero when the provider omitted usage. Only a typed
  // receipt with a known subtotal can certify zero for the final attempt.
  const lastOutput = output.completion_tokens === 0 && output.recorded_completion_tokens == null
    ? null : output.completion_tokens;
  return <section className="space-y-2 text-xs text-tm-muted">
    <h3 className="font-semibold text-tm-fg">{t(locale,"sim.bot.output.title")}</h3>
    <p>{t(locale,statuses[String(output.parse_status)] ?? "sim.bot.output.unknown")}</p>
    <p>{t(locale,"sim.bot.output.stop")} · {stop} · {String(lastOutput ?? "—")} / {String(output.token_limit ?? "—")} tokens</p>
    {hasSubtotal && <p>{t(locale,"sim.bot.output.subtotal")} · {String(output.recorded_prompt_tokens ?? "—")} / {String(output.recorded_completion_tokens ?? "—")}</p>}
    {Array.isArray(output.fields) && output.fields.length
      ? <p className="break-words font-tm-mono">{output.fields.map(String).join(", ")}</p> : null}
  </section>;
}

export function PaperBotExecutionSummary({ run }: { readonly run: PaperBotRun }) {
  const {locale}=useLocale();
  const summary=run.order_summary;
  if(!summary) return <p className="text-xs text-tm-muted">{t(locale,"sim.bot.execution_unknown")}</p>;
  return <section aria-label={t(locale,"sim.bot.execution_summary")} className="space-y-2 border-y border-tm-rule py-2">
    <div className="flex items-center justify-between text-xs text-tm-muted"><span>{t(locale,"sim.bot.execution_summary")} · {t(locale,"sim.bot.scope.run")} · {summary.total}</span>{summary.cancelled>0 ? <span>{t(locale,"sim.bot.execution_cancelled")} {summary.cancelled}</span> : null}</div>
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
      <Metric label={t(locale,"sim.status.filled")} value={String(summary.filled)} />
      <Metric label={t(locale,"sim.status.pending")} value={String(summary.pending)} tone={summary.pending>0 ? "text-tm-warn" : "text-tm-fg"} />
      <Metric label={t(locale,"sim.bot.execution_failed")} value={String(summary.failed+summary.expired)} tone={summary.failed+summary.expired>0 ? "text-tm-neg" : "text-tm-fg"} />
      <Metric label={t(locale,"sim.bot.fee")} value={summary.paid_fees == null ? "—" : `$${summary.paid_fees.toFixed(2)}`} />
    </div>
  </section>;
}

/** Only render recorded actions. Unknown result shapes remain available in details. */
export function PaperBotActions({ run, limit, page, showHeading = true, timeZone: explicitZone }: { readonly run: PaperBotRun; readonly limit?: number; readonly page?: number; readonly showHeading?: boolean; readonly timeZone?: string }) {
  const { locale } = useLocale();
  const { timeZone: preferredZone } = useTimezonePreference();
  const timeZone = explicitZone ?? preferredZone;
  const allActions=recordedBotActions(run);
  const actions=page != null ? allActions.slice((page-1)*5,page*5) : limit == null ? allActions : allActions.slice(0,limit);
  if(!actions.length) return null;
  const statusKeys: Record<string,TranslationKey> = {
    accepted:"sim.bot.order.accepted", rejected:"sim.bot.order.rejected", held:"sim.bot.action.held",
    deferred:"sim.bot.action.deferred", existing:"sim.bot.action.existing", cancel_requested:"sim.bot.order.cancel_requested",
    filled:"sim.status.filled", failed:"sim.status.failed", expired:"sim.bot.order.expired", cancelled:"sim.status.cancelled",
    pending_market_data:"sim.bot.order.pending_market_data", pending:"sim.bot.order.pending_market_data",
  };
  const reasons:Record<string,TranslationKey> = {
    ticker_has_pending_order:"sim.bot.reason.ticker_has_pending_order", awaiting_settled_cash:"sim.bot.reason.awaiting_settled_cash", bot_order_not_found:"sim.bot.reason.bot_order_not_found",
  };
  return <div className="space-y-2">{showHeading ? <h3 className="text-xs font-semibold text-tm-muted">{t(locale,"sim.bot.actions")}</h3> : null}<ul className="divide-y divide-tm-rule border-y border-tm-rule">{actions.map((action,index)=>{
    const status=typeof action.status === "string" ? action.status : "";
    const orderStatus=typeof action.order_status === "string" ? action.order_status : null;
    const reason=typeof action.reason === "string" ? action.reason : "";
    const symbol=typeof action.ticker === "string" ? action.ticker : typeof action.instrument_id === "string" ? action.instrument_id : "—";
    return <li key={typeof action.action_id === "string" ? action.action_id : index} className="space-y-1 py-3 text-xs leading-5"><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-tm-mono font-semibold text-tm-fg">{symbol}</span><span className={status === "rejected" || status === "failed" ? "text-tm-neg" : "text-tm-muted"}>{t(locale,"sim.bot.action_result")} · {t(locale,statusKeys[status] ?? "sim.bot.action.unknown")}</span></div><div className="flex flex-wrap gap-3 text-tm-fg-2">{action.side === "buy" || action.side === "sell" ? <span>{t(locale,action.side === "buy" ? "sim.order_side.buy" : "sim.order_side.sell")}{typeof action.qty === "number" ? ` · ${action.qty}` : ""}</span> : null}{typeof action.target_weight === "number" ? <span>{t(locale,"sim.bot.target")} {(action.target_weight*100).toFixed(1)}%</span> : null}{action.type === "cancel_order" ? <span>{t(locale,"sim.bot.action.cancel_order")}</span> : null}</div>{orderStatus ? <p className={orderStatus === "failed" || orderStatus === "rejected" ? "text-tm-neg" : "text-tm-fg-2"}>{t(locale,"sim.bot.actual_order_status")} · {t(locale,statusKeys[orderStatus] ?? "sim.bot.action.unknown")}{typeof action.filled_at === "string" ? ` · ${botZonedTime(action.filled_at,locale,timeZone)}` : ""}{typeof action.filled_price === "number" ? ` · $${action.filled_price.toFixed(2)}` : ""}{typeof action.fee === "number" ? ` · ${t(locale,"sim.bot.fee")} $${action.fee.toFixed(2)}` : ""}</p> : status === "accepted" ? <p>{t(locale,"sim.bot.order_status_unknown")}</p> : null}{reason ? <p className="break-words text-tm-muted">{reasons[reason] ? t(locale,reasons[reason]) : reason}</p> : null}</li>;
  })}</ul>{page == null && allActions.length>actions.length ? <p className="text-xs text-tm-muted">{t(locale,"sim.bot.more_actions").replace("{shown}",String(actions.length)).replace("{total}",String(allActions.length))}</p> : null}</div>;
}

const tickerReasons = [
  "reviewed_hold", "insufficient", "not_confirmed", "target_proposed", "quote_unavailable",
  "research_unavailable", "not_positive", "not_selected", "keep_cash", "keep_positions",
  "evidence_insufficient", "output_truncated", "model_empty_response", "decision_unavailable", "review_deferred",
  "renewed", "exit_proposed",
] as const;
const tickerReasonSet: ReadonlySet<string> = new Set(tickerReasons);
type TickerReason = typeof tickerReasons[number];

function tickerReasonKey(reason: string): TranslationKey {
  return tickerReasonSet.has(reason) ? `sim.bot.ticker_review.reason.${reason as TickerReason}` : "sim.bot.ticker_review.reason.unknown";
}

type RecordedRunReview = {
  readonly ticker: string;
  readonly review?: PaperBotTickerReview;
  readonly receipt?: HoldingReview;
  readonly note?: Record<string, unknown>;
};

export function recordedRunReviews(run: PaperBotRun | null): RecordedRunReview[] {
  const decision = botRecord(run?.result?.decision);
  const receipts = run?.result?.holding_reviews ?? {};
  const notes = new Map<string, Record<string, unknown>>();
  if (Array.isArray(decision?.position_notes)) for (const item of decision.position_notes) {
    const note = botRecord(item);
    if (typeof note?.ticker === "string" && !notes.has(note.ticker)) notes.set(note.ticker, note);
  }
  const reviews = new Map((run?.result?.ticker_reviews ?? []).map(review => [review.ticker, review]));
  return [...new Set([...reviews.keys(), ...Object.keys(receipts), ...notes.keys()])].map(ticker => ({
    ticker, review: reviews.get(ticker), receipt: receipts[ticker], note: notes.get(ticker),
  }));
}

function TickerReviewResult({ review, locale }: { readonly review: PaperBotTickerReview; readonly locale: Locale }) {
  const { edge, comparison, model_reason: modelReason } = review;
  const format = new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en-US", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
  const bps = (value: number | null) => value != null && Number.isFinite(value) ? `${format.format(value)} bps` : null;
  const net = edge?.status === "estimated" ? bps(edge.net_bps) : null;
  const low = edge?.status === "estimated" ? bps(edge.low_bps) : null;
  const high = edge?.status === "estimated" ? bps(edge.high_bps) : null;
  const advantage = comparison?.status === "estimated" ? bps(comparison.advantage_bps) : null;
  return <>
    <div className="flex flex-wrap items-baseline justify-between gap-x-4">
      <strong className="min-w-0 break-all font-tm-mono">{review.ticker}</strong>
      <span className="text-xs text-tm-muted">{t(locale, `sim.bot.ticker_review.${review.role}`)}</span>
    </div>
    <p>{t(locale, tickerReasonKey(review.reason))}</p>
    {modelReason?.trim() ? <p className="[overflow-wrap:anywhere] text-xs text-tm-fg-2">{t(locale, "sim.bot.ticker_review.model_reason")} · {modelReason}</p> : null}
    {edge ? <p className="flex flex-wrap gap-x-3 text-xs text-tm-muted">
      <span>{edge.status === "insufficient" ? t(locale, "sim.bot.ticker_review.edge_insufficient") : <>{t(locale, "sim.bot.ticker_review.edge")} <span className="font-tm-mono">{net ?? "—"}</span></>}</span>
      {low !== null && high !== null ? <span>{t(locale, "sim.bot.ticker_review.range")} <span className="font-tm-mono">[{low}, {high}]</span></span> : null}
      <span>{t(locale, "sim.bot.ticker_review.samples").replace("{n}", String(edge.n))}</span>
      {edge.status === "insufficient" && <span>{locale === "zh" ? "至少需要 10 个不重叠窗口" : "Need 10 non-overlapping windows"}</span>}
      {!!edge.missing && <span>{locale === "zh" ? `缺价 ${edge.missing} 期` : `${edge.missing} missing prices`}</span>}
      {!!edge.incompatible && <span>{locale === "zh" ? `口径不一致 ${edge.incompatible} 期` : `${edge.incompatible} incompatible windows`}</span>}
      {!!edge.observed_paths && <span>{locale === "zh" ? `含逐日留存 ${edge.observed_paths} 期` : `${edge.observed_paths} observed paths`}</span>}
    </p> : null}
    {comparison ? <p className="[overflow-wrap:anywhere] text-xs text-tm-muted">
      {t(locale, comparison.status === "insufficient" ? "sim.bot.ticker_review.comparison_insufficient" : "sim.bot.ticker_review.comparison").replace("{ticker}", comparison.candidate)}
      {comparison.status === "estimated" ? <> <span className="font-tm-mono">{advantage ?? "—"}</span></> : null}
    </p> : null}
  </>;
}

export function PaperBotRunReviews({ rows, locale, page, onChange }: {
  readonly rows: readonly RecordedRunReview[]; readonly locale: Locale; readonly page: number; readonly onChange: (page: number) => void;
}) {
  if (!rows.length) return <p className="text-sm text-tm-muted">{t(locale,"sim.bot.review_missing")}</p>;
  const shownPage = Math.min(page, Math.ceil(rows.length / BOT_PAGE_SIZE));
  return <section>
    <ul className="divide-y divide-tm-rule">
      {rows.slice((shownPage - 1) * BOT_PAGE_SIZE, shownPage * BOT_PAGE_SIZE).map(({ ticker, review, receipt, note }) => <li key={ticker} className="space-y-1 py-3 text-sm leading-5">
        {review ? <TickerReviewResult review={review} locale={locale} /> : <p><strong>{ticker}</strong> · {holdingReviewLabel(locale, receipt)}</p>}
        {(["note", "thesis", "invalidation", "review_after"] as const).map(field => {
          const value = note?.[field];
          if (typeof value !== "string" || (field === "note" && value === review?.model_reason)) return null;
          const label = field === "note" ? review ? t(locale, "sim.bot.ticker_review.model_reason") : "" : t(locale, `sim.bot.position_${field}`);
          return <p key={field} className="[overflow-wrap:anywhere] text-tm-muted">{label ? `${label} · ` : ""}{value}</p>;
        })}
      </li>)}
    </ul>
    {rows.length > BOT_PAGE_SIZE ? <PaperBotPagination page={shownPage} total={rows.length} loading={false} onChange={onChange} /> : null}
  </section>;
}

export function PaperBotRunDrawer({ userId, run, open, onClose, loading, error, onRetry }: { readonly userId: string; readonly run: PaperBotRun | null; readonly open?: boolean; readonly onClose: () => void; readonly loading?: boolean; readonly error?: unknown; readonly onRetry?: () => void }) {
  const { locale } = useLocale();
  const { timeZone } = useTimezonePreference();
  const [tab,setTab]=useState<"overview" | "actions" | "reviews" | "evidence">("overview");
  const [actionPage,setActionPage]=useState(1);
  const [reviewPage,setReviewPage]=useState(1);
  const decision=botRecord(run?.result?.decision);
  const diagnostics=botRecord(run?.result?.diagnostics);
  const timings=botRecord(diagnostics?.stage_timings_ms ?? diagnostics?.stage_timings);
  const stages=Array.isArray(diagnostics?.stages) ? diagnostics.stages.map(botRecord).filter((stage): stage is Record<string,unknown>=>stage !== null) : [];
  const reviews = recordedRunReviews(run);
  return <TmDrawer open={open ?? !!run} onClose={onClose} closeLabel={t(locale,"sim.bot.close")} title={t(locale,"sim.bot.decision")}
    description={run ? <span className="font-tm-mono [overflow-wrap:anywhere]">{botZonedTime(run.created_at,locale,timeZone)} · #{run.id}</span> : undefined}
    width="xl">
    {!run ? <PaperBotState loading={loading} error={error} onRetry={onRetry} /> : <div className="space-y-5 text-sm leading-6 text-tm-fg">
      {loading ? <p role="status" className="text-xs text-tm-muted">{t(locale,"sim.bot.refreshing_details")}</p> : error ? <div><p className="text-xs text-tm-warn">{t(locale,"sim.bot.details_stale")}</p><PaperBotState error={error} onRetry={onRetry} /></div> : null}
      <div className="flex flex-wrap gap-3 font-tm-mono text-xs text-tm-muted"><span>{botOutcomeLabel(locale,run)}{run.status === "queued" || run.status === "running" ? ` · ${botStageLabel(locale,run)}` : ""}</span><span>{botTriggerLabel(locale,run.trigger)}</span><span>{botModelLabel(run.provider,run.model)}</span></div>
      <SegmentedTabs active={tab} onChange={setTab} ariaLabel={t(locale,"sim.bot.details")} items={[{key:"overview",label:t(locale,"sim.bot.run_overview")},{key:"actions",label:`${t(locale,"sim.bot.actions")} (${recordedBotActions(run).length})`},{key:"reviews",label:`${t(locale,run.result?.ticker_reviews?.length ? "sim.bot.ticker_review.title" : "sim.bot.holding_review")} (${reviews.length})`},{key:"evidence",label:t(locale,"sim.bot.run_diagnostics")}]} />
      {tab === "overview" ? <>
      <PaperBotExecutionSummary run={run} />
      <PaperBotDecisionSummary run={run} timeZone={timeZone} />
      {decision?.target_semantics === "patch_targets" ? <p className="text-xs text-tm-muted">{t(locale,"sim.bot.patch_targets")}</p> : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-5 gap-y-2 font-tm-mono text-xs"><dt>{t(locale,"sim.bot.started")}</dt><dd>{run.started_at ? `${botZonedTime(run.started_at,locale,timeZone)}` : "—"}</dd><dt>{t(locale,"sim.bot.finished")}</dt><dd>{run.finished_at ? `${botZonedTime(run.finished_at,locale,timeZone)}` : "—"}</dd><dt>{t(locale,"sim.bot.tokens")}</dt><dd>{botRecordedUsage(run, locale)}</dd></dl>
      </> : null}
      {tab === "actions" ? <><PaperBotActions run={run} page={actionPage} />{recordedBotActions(run).length ? <PaperBotPagination page={actionPage} total={recordedBotActions(run).length} loading={false} onChange={setActionPage} /> : <PaperBotOutcome run={run} />}</> : null}
      {tab === "reviews" ? <PaperBotRunReviews rows={reviews} locale={locale} page={reviewPage} onChange={setReviewPage} /> : null}
      {tab === "evidence" ? <>
      <RunEventEvidence userId={userId} accountId={run.account_id} runId={run.id}/>
      <PaperBotOutputEvidence value={diagnostics?.model_output} priorEmpty={run.error === "LLMEmptyResponseError"} />
      {run.error ? <details><summary className="cursor-pointer text-tm-neg">{t(locale,"sim.bot.diagnostics")}</summary><p className="mt-2 whitespace-pre-wrap break-words text-xs text-tm-muted">{run.error}</p></details> : null}
      {timings ? <details><summary className="cursor-pointer text-xs">{t(locale,"sim.bot.stage_timings")}</summary><dl className="mt-2 grid grid-cols-[1fr_auto] gap-2 font-tm-mono text-xs text-tm-muted">{Object.entries(timings).map(([stage,value])=><div key={stage} className="contents"><dt>{botStageLabel(locale,{...run,stage})}</dt><dd>{typeof value === "number" ? `${value.toLocaleString()} ms` : "—"}</dd></div>)}</dl></details> : null}
      {stages.length ? <details><summary className="cursor-pointer text-xs">{t(locale,"sim.bot.stage_timings")}</summary><dl className="mt-2 grid grid-cols-[1fr_auto] gap-2 font-tm-mono text-xs text-tm-muted">{stages.map((stage,index)=><div key={index} className="contents"><dt>{typeof stage.stage === "string" ? botStageLabel(locale,{...run,stage:stage.stage}) : "—"}</dt><dd>{typeof stage.duration_ms === "number" ? `${stage.duration_ms.toLocaleString()} ms` : "—"}</dd></div>)}</dl></details> : null}
      {run.result ? <details><summary className="cursor-pointer">{t(locale,"sim.bot.result")}</summary><pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-words font-tm-mono text-xs text-tm-muted">{JSON.stringify(run.result,null,2)}</pre></details> : null}
      </> : null}
    </div>}
  </TmDrawer>;
}

export function PaperBotOrderDrawer({ order, onClose, onRun }: { readonly order: OrderOut | null; readonly onClose: () => void; readonly onRun: (runId: string) => void }) {
  const { locale } = useLocale();
  const { timeZone } = useTimezonePreference();
  const price=(value:number | null | undefined)=>value == null ? "—" : `$${value.toFixed(2)}`;
  return <TmDrawer open={!!order} onClose={onClose} closeLabel={t(locale,"sim.bot.close")} title={order ? `${order.ticker} · #${order.id}` : t(locale,"sim.bot.orders")} width="lg">
    {order ? <div className="space-y-5 text-xs leading-5 text-tm-muted">
      <div className="flex flex-wrap items-center gap-4 text-sm text-tm-fg"><span>{t(locale,order.side === "buy" ? "sim.order_side.buy" : "sim.order_side.sell")} · {order.qty}</span><span>{["pending","filled","failed","cancelled"].includes(order.status) ? t(locale,`sim.status.${order.status}` as "sim.status.filled") : order.status === "expired" ? t(locale,"sim.bot.order.expired") : t(locale,"sim.bot.action.unknown")}</span></div>
      <p>{t(locale,"sim.bot.execution_note")}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 font-tm-mono">
        <dt>{t(locale,"sim.bot.accepted_at")}</dt><dd>{order.accepted_at ? `${botZonedTime(order.accepted_at,locale,timeZone)}` : "—"}</dd>
        <dt>{t(locale,"sim.bot.filled_at")}</dt><dd>{order.filled_at ? `${botZonedTime(order.filled_at,locale,timeZone)}` : "—"}</dd>
        <dt>{t(locale,"sim.bot.reference_price")}</dt><dd>{price(order.reference_price)}</dd>
        <dt>{t(locale,"sim.bot.fill_price")}</dt><dd>{price(order.fill_price)}</dd>
        <dt>{t(locale,"sim.bot.fee")}</dt><dd>{price(order.transaction_cost)}{order.fee_bps == null ? "" : ` · ${order.fee_bps} bps`}</dd>
        <dt>{t(locale,"sim.bot.slippage")}</dt><dd>{order.slippage_bps == null ? "—" : `${order.slippage_bps} bps`}</dd>
      </dl>
      {order.bot_run_id ? <TmButton variant="secondary" onClick={()=>onRun(order.bot_run_id!)}>{t(locale,"sim.bot.source_run")}</TmButton> : null}
      {order.fail_reason ? <p role="status" className="break-words text-tm-warn">{order.fail_reason}</p> : null}
      {order.execution_evidence ? <details><summary className="cursor-pointer">{t(locale,"sim.bot.execution_evidence")}</summary><pre className="mt-2 whitespace-pre-wrap break-words font-tm-mono">{JSON.stringify(order.execution_evidence,null,2)}</pre></details> : null}
    </div> : null}
  </TmDrawer>;
}
