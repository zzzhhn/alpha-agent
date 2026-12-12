"use client";

import { lazy, Suspense, useContext, useEffect, useRef, useState } from "react";
import type { RatingCard } from "@/lib/api/picks";
import type { OrderOut } from "@/lib/api/paper";
import { TmDrawer } from "@/components/tm/TmDrawer";
import { TmButton } from "@/components/tm/TmButton";
import { useLocale } from "@/components/layout/LocaleProvider";
import { PaperUserScope } from "./PaperUserScope";

// Keep the shell and its focus/escape handling synchronous on the first open.
const InvestmentProfile = lazy(() => import("./InvestmentProfile").catch(reviewUnavailable));
const InvestmentNotebook = lazy(() => import("./InvestmentNotebook").catch(reviewUnavailable));

function Unavailable() {
  const { locale } = useLocale();
  return <p role="alert" className="px-3 py-2 text-xs text-tm-warn">{locale === "zh"
    ? "此面板未能加载。请保留未保存的内容，刷新页面后重试。"
    : "Panel failed to load. Keep a copy of unsaved edits, then refresh the page."}</p>;
}

export const reviewUnavailable = () => ({ default: Unavailable });

export function sourceForRecord(zh: boolean, card?: RatingCard, order?: OrderOut, accountId?: number) {
  const snapshot = zh ? "快照" : "Run";
  if (order) {
    const price = order.status === "filled" && order.fill_price != null ? "$" + order.fill_price.toFixed(2) : null;
    return [
      accountId && (zh ? "模拟账户 #" : "Paper account #") + accountId,
      (zh ? "订单 #" : "Order #") + order.id, order.signal_date, order.side.toUpperCase(), order.qty,
      price && [zh ? "成交" : "Filled", order.fill_date, price].filter(Boolean).join(" "),
      price && order.transaction_cost != null ? (zh ? "费用 $" : "Fee $") + order.transaction_cost.toFixed(2) : null,
      order.source_run_id && snapshot + " #" + order.source_run_id, order.source_policy_id,
    ].filter(Boolean).join(" · ");
  }
  // Never attach the current board to a free-form note or a different ticker.
  if (!card) return "";
  return [card.run_id && snapshot + " #" + card.run_id, card.market_date, card.policy_id, card.rating]
    .filter(Boolean).join(" · ");
}

export default function ResearchRecords({ open, onClose, card, plan, order, orderStatus, onCount, zh }: {
  open: boolean; onClose: () => void; card?: RatingCard; plan?: boolean; order?: OrderOut; orderStatus?: string;
  onCount?: (count: number) => void; zh: boolean;
}) {
  const { accountId, userId } = useContext(PaperUserScope);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const busy = saving;
  const unsaved = dirty;
  useEffect(() => {
    if (confirm && !busy) keepEditing.current?.focus();
  }, [confirm, busy]);
  const ticker = order?.ticker ?? card?.ticker;
  const context = sourceForRecord(zh, card, order, accountId);
  const heading = plan ? (zh ? "投资计划与压力试算" : "Investment plan & replay") : (zh ? "研究记录" : "Research records");
  const title = ticker ? ticker + " · " + heading : heading;
  const closeLabel = plan ? (zh ? "关闭投资计划" : "Close investment plan") : (zh ? "关闭研究记录" : "Close research records");
  // TmDrawer retains its shell to fade out; its parent clears the record
  // immediately. Keep only the label, never a draft or an order receipt.
  const [exitLabel, setExitLabel] = useState({ title, closeLabel });
  const close = () => {
    setExitLabel({ title, closeLabel });
    setDirty(false); setConfirm(false); onClose();
  };
  const cancel = () => {
    setConfirm(false);
    if (previous.current?.isConnected) previous.current.focus();
  };
  const requestClose = () => {
    if (busy) return;
    if (!unsaved) { close(); return; }
    if (confirm) { cancel(); return; }
    previous.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirm(true);
  };
  const markDirty = (changed: boolean) => { setDirty(changed); setConfirm(false); };
  return <TmDrawer open={open} onClose={requestClose}
    title={open ? title : exitLabel.title} width="xl"
    description={context ? [orderStatus, context].filter(Boolean).join(" · ") : undefined}
    closeLabel={open ? closeLabel : exitLabel.closeLabel}
    footer={busy ? <span role="status">{zh ? "正在保存，请稍候…" : "Saving, please wait…"}</span> : unsaved && confirm ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="mr-auto">{zh ? "仍有修改尚未保存" : "You have unsaved changes"}</span>
      <TmButton ref={keepEditing} variant="secondary" onClick={cancel}>{zh ? "继续编辑" : "Keep editing"}</TmButton>
      <TmButton variant="danger" onClick={close}>{zh ? "放弃并关闭" : "Discard and close"}</TmButton>
    </div> : null}>
    {open && <Suspense fallback={<p role="status" className="text-xs text-tm-muted">{zh ? "正在打开…" : "Opening…"}</p>}>
      {plan && userId ?
      <InvestmentProfile embedded key={userId} owner={userId} onDirty={markDirty} onSaving={setSaving} /> :
      <InvestmentNotebook key={`${ticker ?? "all"}:${order?.id ?? ""}:${card?.run_id ?? ""}`} ticker={ticker} embedded
        orderId={order?.id} runId={card?.run_id ?? undefined}
        onCount={onCount} onSaving={setSaving} onDirty={markDirty} />}
    </Suspense>}
  </TmDrawer>;
}
