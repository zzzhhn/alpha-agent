"use client";
import { useAdminAccess } from "@/components/layout/SystemHealth";

import { useEffect, useRef, useState, useTransition } from "react";
import { ArrowRight } from "lucide-react";
import clsx from "clsx";
import {
  approveProposal,
  rejectProposal,
  type Proposal,
} from "@/lib/api/evolution";
import { useRouter } from "next/navigation";
import { t, type Locale } from "@/lib/i18n";
import { formatUtc8DateTime } from "@/lib/format-datetime";
import {
  TmTable,
  TmTableBody,
  TmTableCell,
  TmTableFrame,
  TmTableHead,
  TmTableHeaderCell,
  TmTableRow,
  TmTableRowHeader,
} from "@/components/tm/TmTable";
import { TmButton } from "@/components/tm/TmButton";
import { TmDialog } from "@/components/tm/TmDialog";
import { EvolutionPagination } from "./EvolutionPagination";
import { evolutionPage } from "./review-state";

// Localized status label. Falls back to the raw enum for any unmapped status.
function statusLabel(status: string, locale: Locale): string {
  const key = `evolution.proposals.status_${status}`;
  const translated = t(locale, key as Parameters<typeof t>[1]);
  return translated === key ? status : translated;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function formatNum(v: unknown, decimals = 4): string {
  if (typeof v !== "number" || isNaN(v)) return "—";
  return v.toFixed(decimals);
}

function formatChangedAt(raw: string): string {
  return formatUtc8DateTime(raw, { year: "two-digit", fallback: raw });
}

// ── Status badge ───────────────────────────────────────────────────────────

const STATUS_STYLE: Record<string, { border: string; bg: string; text: string }> = {
  pending: {
    border: "border-tm-warn/40",
    bg: "bg-tm-warn/10",
    text: "text-tm-warn",
  },
  approved: {
    border: "border-tm-pos/40",
    bg: "bg-tm-pos/10",
    text: "text-tm-pos",
  },
  rejected: {
    border: "border-tm-neg/40",
    bg: "bg-tm-neg/10",
    text: "text-tm-neg",
  },
};

function StatusBadge({ status, locale }: { status: string; locale: Locale }) {
  const style = STATUS_STYLE[status] ?? {
    border: "border-tm-rule",
    bg: "bg-tm-bg-3/40",
    text: "text-tm-fg-2",
  };
  return (
    <span
      className={clsx(
        "inline-flex items-center rounded border px-1.5 py-0 font-tm-mono text-xs leading-[18px]",
        style.border,
        style.bg,
        style.text,
      )}
    >
      {statusLabel(status, locale)}
    </span>
  );
}

// ── Evidence cell ──────────────────────────────────────────────────────────

function EvidenceCell({ evidence }: { evidence: Record<string, unknown> }) {
  const deflated =
    typeof evidence.deflated_sharpe === "number"
      ? formatNum(evidence.deflated_sharpe, 3)
      : null;
  const icOos =
    typeof evidence.ic_oos === "number"
      ? formatNum(evidence.ic_oos, 4)
      : null;
  const nTrials =
    typeof evidence.n_trials === "number"
      ? String(evidence.n_trials)
      : null;
  const rationale =
    typeof evidence.rationale === "string" ? evidence.rationale : null;

  const lines: string[] = [];
  if (deflated !== null) lines.push(`dSharpe=${deflated}`);
  if (icOos !== null) lines.push(`IC_OOS=${icOos}`);
  if (nTrials !== null) lines.push(`n_trials=${nTrials}`);

  return (
    <TmTableCell className="max-w-[260px] px-2 py-1 text-xs">
      {lines.length > 0 && (
        <div className="whitespace-nowrap text-tm-fg-2 mb-0.5">
          {lines.join(" · ")}
        </div>
      )}
      {rationale && (
        <div className="text-tm-muted leading-snug break-words">{rationale}</div>
      )}
      {lines.length === 0 && !rationale && (
        <span className="text-tm-muted">—</span>
      )}
    </TmTableCell>
  );
}

// ── Main component ─────────────────────────────────────────────────────────

export function ProposalsTable({
  proposals,
  locale,
}: {
  proposals: Proposal[];
  locale: Locale;
}) {
  const router = useRouter();
  const isAdmin = useAdminAccess();
  const [requestedPage, setPage] = useState(1);
  const { page, visible } = evolutionPage(proposals, requestedPage);
  const zh = locale === "zh";
  const [target, setTarget] = useState<{ id: number; action: "approve" | "reject" } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [confirmed, setConfirmed] = useState<Record<number, "approved" | "rejected">>({});
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const actionLock = useRef(false);
  const receiptRef = useRef<HTMLParagraphElement>(null);
  // The approved or rejected row no longer has its action button to restore.
  useEffect(() => {
    const active = document.activeElement;
    if (notice && (active === document.body || active?.closest('[data-tm-layer="dialog"][inert]'))) {
      receiptRef.current?.focus({ preventScroll: true });
    }
  }, [notice]);
  const selected = proposals.find((proposal) => proposal.id === target?.id && proposal.status === "pending");
  const busy = submitting || refreshing;

  function review(id: number, action: "approve" | "reject") {
    setError("");
    setTarget({ id, action });
  }

  async function handleAction() {
    if (!isAdmin || actionLock.current || busy || !target || !selected || confirmed[selected.id]) return;
    actionLock.current = true;
    setSubmitting(true);
    setError("");
    setNotice("");
    try {
      const approved = target.action === "approve";
      if (approved) await approveProposal(selected.id);
      else await rejectProposal(selected.id);
      setConfirmed((current) => ({ ...current, [selected.id]: approved ? "approved" : "rejected" }));
      setNotice(zh
        ? `提案 #${selected.id} 已${approved ? "批准" : "拒绝"}。`
        : `Proposal #${selected.id} ${approved ? "approved" : "rejected"}.`);
      setTarget(null);
      startRefresh(() => router.refresh());
    } catch (err) {
      setError(err instanceof Error ? err.message : t(locale, "evolution.proposals.request_failed"));
    } finally {
      actionLock.current = false;
      setSubmitting(false);
    }
  }

  return (
    <>
    {notice && <p ref={receiptRef} tabIndex={-1} role="status" className="border-b border-tm-rule px-3 py-2 text-xs text-tm-pos">{notice}</p>}
    {proposals.length === 0 ? (
      <p className="px-3 py-4 text-center font-tm-mono text-xs text-tm-muted">
        {zh ? "没有待审策略参数。" : "No policy parameter changes await review."}
      </p>
    ) : <TmTableFrame>
      <TmTable
        density="compact"
        caption={t(locale, "evolution.proposals")}
        className="min-w-[620px] text-xs"
      >
        <TmTableHead>
          <TmTableRow>
            <TmTableHeaderCell textAlign="right" className="w-8 px-2 py-1.5 text-xs">#</TmTableHeaderCell>
            <TmTableHeaderCell className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_field")}</TmTableHeaderCell>
            <TmTableHeaderCell className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_change")}</TmTableHeaderCell>
            <TmTableHeaderCell className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_evidence")}</TmTableHeaderCell>
            <TmTableHeaderCell className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_status")}</TmTableHeaderCell>
            <TmTableHeaderCell className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_when")}</TmTableHeaderCell>
            <TmTableHeaderCell textAlign="center" className="px-2 py-1.5 text-xs">{t(locale, "evolution.proposals.col_actions")}</TmTableHeaderCell>
          </TmTableRow>
        </TmTableHead>
        <TmTableBody>
          {visible.map((p) => {
            const status = p.status === "pending" ? confirmed[p.id] ?? p.status : p.status;
            const isPending = status === "pending";

            return (
              <TmTableRow key={p.id} className="align-top">
                {/* ID */}
                <TmTableCell numeric textAlign="right" className="px-2 py-1.5 text-tm-muted">
                  {p.id}
                </TmTableCell>

                {/* Field */}
                <TmTableRowHeader className="whitespace-nowrap px-2 py-1.5 font-normal text-tm-fg">
                  {p.field}
                </TmTableRowHeader>

                {/* old -> new */}
                <TmTableCell className="whitespace-nowrap px-2 py-1.5 text-xs">
                  <span className="text-tm-neg">{formatValue(p.old_value)}</span>
                  <ArrowRight
                    className="inline mx-1 text-tm-muted"
                    size={10}
                    strokeWidth={1.75}
                  />
                  <span className="text-tm-pos">{formatValue(p.new_value)}</span>
                </TmTableCell>

                {/* Evidence */}
                <EvidenceCell evidence={p.evidence} />

                {/* Status */}
                <TmTableCell className="px-2 py-1.5">
                  <StatusBadge status={status} locale={locale} />
                </TmTableCell>

                {/* Timestamp */}
                <TmTableCell className="whitespace-nowrap px-2 py-1.5 text-xs">
                  {formatChangedAt(p.changed_at)}
                </TmTableCell>

                {/* Actions */}
                <TmTableCell textAlign="center" className="px-2 py-1.5">
                  {isPending ? (
                    <div className="flex items-center gap-1.5 justify-center">
                      <TmButton
                        variant="secondary"
                        size="xs"
                        disabled={!isAdmin || busy}
                        aria-haspopup="dialog"
                        onClick={() => review(p.id, "approve")}
                        className="text-xs leading-[16px]"
                      >
                        {t(locale, "evolution.proposals.approve")}
                      </TmButton>
                      <TmButton
                        variant="danger"
                        size="xs"
                        disabled={!isAdmin || busy}
                        aria-haspopup="dialog"
                        onClick={() => review(p.id, "reject")}
                        className="text-xs leading-[16px]"
                      >
                        {t(locale, "evolution.proposals.reject")}
                      </TmButton>
                    </div>
                  ) : (
                    <span className="font-tm-mono text-xs text-tm-muted">
                      {statusLabel(status, locale)}
                    </span>
                  )}
                </TmTableCell>
              </TmTableRow>
            );
          })}
        </TmTableBody>
      </TmTable>
    </TmTableFrame>}
    <EvolutionPagination locale={locale} label={locale === "zh" ? "策略参数提案分页" : "Policy proposals pagination"} page={page} total={proposals.length} onPageChange={setPage} />
    <TmDialog open={target !== null} onClose={() => { if (!actionLock.current) setTarget(null); }}
      title={target?.action === "approve" ? (zh ? "批准策略参数变更？" : "Approve policy change?") : (zh ? "拒绝策略参数提案？" : "Reject policy proposal?")}
      closeLabel={zh ? "取消" : "Cancel"}>
      {selected ? (
        <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
          <p className="font-tm-mono">#{selected.id} · {selected.field}</p>
          <p className="font-tm-mono">{formatValue(selected.old_value)} → {formatValue(selected.new_value)}</p>
          <p className="text-tm-muted">{target?.action === "approve"
            ? (zh ? "这将更新全局策略参数，并写入变更账本。" : "This updates a global policy parameter and records it in the change ledger.")
            : (zh ? "这将关闭待审提案并保留审批记录。" : "This closes the pending proposal and preserves the review record.")}</p>
        </div>
      ) : <p role="status" className="text-sm text-tm-warn">{zh ? "提案已变化，请返回列表重新核对。" : "The proposal changed. Review the list again."}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-tm-neg [overflow-wrap:anywhere]">{error}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <TmButton variant="secondary" disabled={submitting} onClick={() => setTarget(null)}>{zh ? "取消" : "Cancel"}</TmButton>
        <TmButton variant={target?.action === "reject" ? "danger" : "primary"} loading={submitting}
          disabled={!isAdmin || busy || !selected} onClick={() => void handleAction()}>
          {target?.action === "approve" ? (zh ? "确认批准" : "Confirm approval") : (zh ? "确认拒绝" : "Confirm rejection")}
        </TmButton>
      </div>
    </TmDialog>
    </>
  );
}
