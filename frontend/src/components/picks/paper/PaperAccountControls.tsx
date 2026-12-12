"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { ChartNoAxesCombined, Settings2 } from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmButton } from "@/components/tm/TmButton";
import { TmDrawer } from "@/components/tm/TmDrawer";
import { TmInput, TmSelect } from "@/components/tm/TmField";
import {
  createPaperAccount, patchPaperAccount, resetPaperBotAccount,
  type PaperAccountKind, type PaperAccountStrategy, type PaperAccountSummary,
} from "@/lib/api/paper-bot";
import { PAPER_SLOT_COUNT } from "@/lib/paper-comparison";
import { TwoStepConfirm } from "./PaperUi";

export function PaperAccountSlots({ accounts, selected, onSelect, onCreate, onManage, comparisonOpen, onCompare }: {
  readonly accounts: readonly PaperAccountSummary[];
  readonly selected: PaperAccountSummary | null;
  readonly onSelect: (account: PaperAccountSummary) => void;
  readonly onCreate: () => void;
  readonly onManage: () => void;
  readonly comparisonOpen: boolean;
  readonly onCompare: () => void;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const slots = Array.from({length: PAPER_SLOT_COUNT}, (_, index) => accounts.find(account => account.slot === index + 1));
  const firstFree = slots.findIndex(account => account === undefined);
  return <div className="border-b border-tm-rule px-4 py-2.5 sm:px-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div role="group" aria-label={zh ? "账户席位" : "Account slots"} className="grid min-w-0 flex-[1_1_36rem] grid-cols-2 gap-1.5 sm:grid-cols-5">
        {slots.map((account, index) => {
          const slot = index + 1;
          const active = account?.account_id === selected?.account_id && !!account;
          return <TmButton key={slot} size="sm"
            variant="secondary"
            className={`min-w-0 !px-2.5 [&>span]:w-full [&>span]:grid-cols-1 [&>span>span]:min-w-0 [&>span>span]:w-full ${active
              ? "!border-tm-accent !bg-tm-accent-soft !text-tm-accent"
              : !account ? "border-dashed !bg-transparent" : ""}`}
            disabled={!account && firstFree !== index}
            aria-current={active ? "true" : undefined}
            aria-label={account ? `${slot} · ${account.name}` : zh ? `席位 ${slot}：${index === firstFree ? "创建账户" : "空席位"}` : `Slot ${slot}: ${index === firstFree ? "Create account" : "Empty"}`}
            onClick={account ? () => onSelect(account) : onCreate}>
            <span className="shrink-0 tabular-nums opacity-70">{String(slot).padStart(2, "0")}</span>
            <span className="truncate" title={account?.name}>{account?.name ?? (index === firstFree ? (zh ? "＋ 创建" : "+ Create") : (zh ? "空席位" : "Empty"))}</span>
          </TmButton>;
        })}
      </div>
      <div className="ml-auto flex min-w-0 flex-wrap justify-end gap-1">
        <TmButton variant="ghost" size="sm" onClick={onManage} disabled={!selected}><Settings2 className="size-3.5" aria-hidden />{zh ? "管理账户" : "Manage account"}</TmButton>
        <TmButton variant="ghost" size="sm" aria-expanded={comparisonOpen} aria-controls={comparisonOpen ? "paper-comparison" : undefined} onClick={onCompare}><ChartNoAxesCombined className="size-3.5" aria-hidden />{zh ? "净值对比" : "Compare equity"}</TmButton>
      </div>
    </div>
  </div>;
}

export type PaperAccountEditorTarget = {
  readonly kind: PaperAccountKind;
  readonly account?: PaperAccountSummary;
  readonly canArchive?: boolean;
};

export function PaperAccountEditor({ userId, target, onClose, onSaved, onReset }: {
  readonly userId: string;
  readonly target: PaperAccountEditorTarget;
  readonly onClose: () => void;
  readonly onSaved: (account: PaperAccountSummary, action: "create" | "rename" | "archive") => void;
  readonly onReset: (accountId: number) => void;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const { kind, account, canArchive } = target;
  const [name, setName] = useState(account?.name ?? "");
  const [cash, setCash] = useState("100000");
  const [strategy, setStrategy] = useState<PaperAccountStrategy>("standard");
  const [busyAction, setBusyAction] = useState<"save" | "archive" | "reset" | null>(null);
  const busy = busyAction !== null;
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  // Keep a retry attached to this creation attempt even if the first response is lost.
  const requestId = useRef<string | undefined>(undefined);
  const formId = useId();
  const kindLabel = zh ? (kind === "human" ? "人类账户" : "机器人账户") : (kind === "human" ? "Human account" : "Bot account");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!name.trim() || inFlight.current) return;
    if (!account && (!Number.isFinite(Number(cash)) || Number(cash) <= 0)) return;
    setError(null); setBusyAction("save"); inFlight.current = true;
    try {
      if (account) onSaved(await patchPaperAccount(userId, account.account_id, { name: name.trim() }), "rename");
      else {
        requestId.current ??= crypto.randomUUID();
        onSaved(await createPaperAccount(userId, {
          kind, name: name.trim(), initial_cash: Number(cash), strategy, request_id: requestId.current,
        }), "create");
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { inFlight.current = false; setBusyAction(null); }
  }

  async function confirm(action: "archive" | "reset") {
    if (!account || inFlight.current || (action === "archive" && !canArchive)) return;
    inFlight.current = true; setBusyAction(action); setError(null);
    try {
      if (action === "archive") onSaved(await patchPaperAccount(userId, account.account_id, { archive: true }), "archive");
      else { await resetPaperBotAccount(userId, account.account_id); onReset(account.account_id); }
    } finally { inFlight.current = false; setBusyAction(null); }
  }

  return <TmDrawer open onClose={() => { if (!inFlight.current) onClose(); }}
    title={account ? (zh ? "管理账户" : "Manage account") : (zh ? `创建${kindLabel}` : `Create ${kindLabel.toLowerCase()}`)}
    closeLabel={zh ? "关闭" : "Close"}
    footer={<div className="space-y-2">
      {error ? <p role="alert" className="break-words text-xs text-tm-neg">{error}</p> : null}
      <div className="flex justify-end gap-2">
        <TmButton variant="secondary" disabled={busy} onClick={onClose}>{zh ? "取消" : "Cancel"}</TmButton>
        <TmButton type="submit" form={formId} loading={busyAction === "save"} disabled={busy || !name.trim() || account?.name === name.trim()}>
          {account ? (zh ? "保存名称" : "Save name") : (zh ? "创建账户" : "Create account")}
        </TmButton>
      </div>
    </div>}>
    <form id={formId} className="space-y-4" onSubmit={event => void save(event)}>
      <TmInput label={zh ? "账户名称" : "Account name"} value={name} onChange={setName} required maxLength={80} disabled={busy} />
      {!account ? <>
        <TmInput label={zh ? "初始资金（美元）" : "Initial cash (USD)"} value={cash} onChange={setCash} type="number" min={0.01} step={0.01} required disabled={busy} />
        {kind === "bot" ? <TmSelect label={zh ? "策略" : "Strategy"} value={strategy} onChange={value => setStrategy(value === "tactical5" ? "tactical5" : "standard")} disabled={busy}
          options={[{ value: "standard", label: zh ? "常规模拟" : "Standard" }, { value: "tactical5", label: zh ? "5 个交易日战术策略" : "5-session tactical" }]} /> : null}
      </> : null}
    </form>
    {account ? <div className="mt-6 flex flex-col items-start gap-4 border-t border-tm-rule pt-4">
      {kind === "bot" ? <TwoStepConfirm
        idleLabel={zh ? "重置机器人账户" : "Reset bot account"}
        warnText={zh ? `重置「${account.name}」的当前账期并恢复初始资金。请先暂停定时运行；有未完成运行、挂单或跟单时不能重置。` : `Reset the current cohort of “${account.name}” to its starting cash. Pause its schedule first; active runs, orders or copy links block reset.`}
        doneText={zh ? "已重置" : "Account reset"} onConfirm={() => confirm("reset")} disabled={busy} /> : null}
      {canArchive ? <TwoStepConfirm
        idleLabel={zh ? "归档账户" : "Archive account"}
        warnText={zh ? `归档「${account.name}」后会释放此席位并停止使用该账户，历史记录仍保留。` : `Archiving “${account.name}” frees this slot and stops use of the account. Its history is retained.`}
        doneText={zh ? "已归档" : "Account archived"} onConfirm={() => confirm("archive")} disabled={busy} />
        : <p className="text-xs text-tm-muted">{zh ? "至少保留一个人类账户。" : "Keep at least one human account."}</p>}
    </div> : null}
  </TmDrawer>;
}
