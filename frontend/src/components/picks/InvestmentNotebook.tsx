"use client";

import { useEffect, useRef, useState } from "react";
import { RESEARCH_URL as url, useUtcDay } from "@/hooks/useReviewQueue";
import { apiGet, apiPost, ApiException } from "@/lib/api/client";
import { expectedUserHeaders } from "@/lib/api/expected-user";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmPane } from "@/components/tm/TmPane";
import { TmButton, TmLinkButton } from "@/components/tm/TmButton";
import { TmCheckbox, TmInput, TmSelect, TmTextarea } from "@/components/tm/TmField";
import { useWorkflowUser } from "@/hooks/useWorkflowUser";
import ThesisObservation from "./ThesisObservation";

type RecordFields = { ticker: string; rationale: string; counterevidence: string; invalidation: string;
  source_notes: string; next_review: string; status: string; revision: number };
type Receipt = { at: string; status: string; next_review: string; revision: number;
  account_id?: number; order_id?: number; run_id?: number | null };
type Checkpoint = { sessions: number; close: string; review: string };
type Entry = RecordFields & { review_due?: boolean; reviews?: Receipt[]; checkpoints?: Checkpoint[] };
type Props = {
  ticker?: string; compact?: boolean; embedded?: boolean;
  orderId?: number; runId?: number;
  onCount?: (n: number) => void; onDirty?: (dirty: boolean) => void; onSaving?: (saving: boolean) => void;
};
// A receipt is optional. Never copy account, order or run metadata into private prose.
export const newResearchEntry = (ticker = ""): Entry => ({ ticker, source_notes: "", rationale: "",
  counterevidence: "", invalidation: "", next_review: "", status: "watch", revision: 0 });

// Never echo old review receipts when editing a note from a different account.
export function reviewPayload(entry: Entry, link: boolean, orderId?: number, runId?: number) {
  const { ticker, rationale, counterevidence, invalidation, source_notes, next_review, status, revision } = entry;
  return { ticker, rationale, counterevidence, invalidation, source_notes, next_review, status, revision,
    ...(link && orderId != null ? { review_order_id: orderId } : {}),
    ...(link && runId != null ? { review_run_id: runId } : {}) };
}

export default function InvestmentNotebook(props: Props) {
  const { compact, embedded } = props;
  const zh = useLocale().locale === "zh";
  const [open, setOpen] = useState(Boolean(embedded));
  const [visited, setVisited] = useState(false);
  const toggle = <TmButton variant="secondary" size={compact ? "sm" : undefined} aria-expanded={open}
    aria-label={zh ? "打开或收起研究记录" : "Open or collapse research notebook"} onClick={() => { setVisited(true); setOpen(!open); }}>
    {open ? (zh ? "收起" : "Collapse") : (zh ? "打开研究记录" : "Open notebook")}
  </TmButton>;
  if (embedded) return <PrivateNotebook {...props} zh={zh} />;
  return <TmPane title={zh ? "逐股研究与复查" : "Per-ticker research and review"} meta={compact ? toggle : undefined}
    bodyClassName={compact && !open ? undefined : "gap-3 p-4"}>
    {!compact ? <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs text-tm-muted">{zh ? "为什么关注，什么证据会让你改变判断？" : "Why follow this stock? What would change your mind?"}</p>
      {toggle}
    </div> : null}
    {visited ? <div hidden={!open}><PrivateNotebook {...props} zh={zh} /></div> : null}
  </TmPane>;
}

function PrivateNotebook(props: Props & { zh: boolean }) {
  const { userId, pending } = useWorkflowUser();
  if (pending) return <p role="status">{props.zh ? "正在确认账户…" : "Checking account…"}</p>;
  if (!userId) return <TmLinkButton href="/signin">{props.zh ? "登录后使用私人研究记录" : "Sign in to use private research records"}</TmLinkButton>;
  return <Editor key={userId} {...props} owner={userId} />;
}

function Editor({ ticker, zh, owner, onCount, onDirty, onSaving, orderId, runId }: Props & { owner: string; zh: boolean }) {
  const [link, setLink] = useState(false);
  const day = useUtcDay();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [draft, setDraft] = useState<Entry>(() => newResearchEntry(ticker));
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const feedback = useRef<HTMLSpanElement>(null);
  useEffect(() => { if (saved) feedback.current?.focus(); }, [saved]);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<"load" | "save" | "conflict" | "session" | null>(null);
  const [asOf, setAsOf] = useState("");
  const [identityGaps, setIdentityGaps] = useState<string[]>();
  useEffect(() => {
    let current = true;
    apiGet<{ entries: Entry[]; due_count: number; as_of: string; identity_gaps?: string[] }>(url, { headers: expectedUserHeaders(owner) })
      .then(data => {
        if (!current) return;
        setEntries(data.entries);
        setAsOf(data.as_of);
        setIdentityGaps(data.identity_gaps);
        onCount?.(data.due_count);
        const entry = ticker ? data.entries.find(e => e.ticker === ticker) : data.entries[0];
        setDraft(entry ?? newResearchEntry(ticker));
        setEditing(!entry);
      }).catch(() => { if (current) setError("load"); });
    return () => { current = false; };
  }, [ticker, owner, reload, onCount]);

  const changeDirty = (value: boolean) => { setDirty(value); onDirty?.(value); };
  const select = (symbol: string) => {
    const entry = entries?.find(item => item.ticker === symbol);
    setDraft(entry ?? newResearchEntry(ticker));
    setEditing(!entry); setLink(false); setSaved(false); setError(null); changeDirty(false);
  };
  const edit = (key: keyof RecordFields) => (value: string) => {
    setDraft(current => ({ ...current, [key]: value,
      ...((key === "ticker" || key === "status") && current.next_review === "after_first_window"
        ? { next_review: "" } : {}) }));
    changeDirty(true); setSaved(false);
  };
  const save = async () => {
    setSaving(true); onSaving?.(true); setError(null); setSaved(false);
    const symbol = draft.ticker;
    try {
      const data = await apiPost<{ entry: Entry; due_count: number; as_of: string }, object>(url,
        reviewPayload(draft, link, orderId, runId),
        expectedUserHeaders(owner));
      if (!mounted.current) return;
      setDraft(data.entry);
      setEntries(old => [data.entry, ...(old ?? []).filter(e => e.ticker !== symbol)]);
      onCount?.(data.due_count); setAsOf(data.as_of);
      setEditing(false); setLink(false); changeDirty(false); setSaved(true);
    } catch (e) {
      setError(e instanceof ApiException && e.body.code === "session_changed" ? "session" :
        e instanceof ApiException && e.status === 409 ? "conflict" : "save");
    } finally {
      if (mounted.current) { setSaving(false); onSaving?.(false); }
    }
  };
  const retry = <TmButton variant="secondary" size="sm" onClick={() => {
    setError(null); setLink(false); changeDirty(false); setEntries(null); setReload(n => n + 1);
  }}>{dirty ? (zh ? "放弃修改并重读" : "Discard and reload") : (zh ? "重试" : "Retry")}</TmButton>;
  if (!entries) return error ? <div role="alert" className="flex items-center gap-3 text-tm-warn">
    {zh ? "暂时无法读取记录。" : "Records unavailable."}{retry}
  </div> : <p role="status" className="text-tm-muted">{zh ? "正在读取研究记录…" : "Loading records…"}</p>;

  const date = day > asOf ? day : asOf;
  const checkpoint = draft.checkpoints?.find(c => c.review > date);
  const firstWindow = draft.next_review === "after_first_window";
  const atCheckpoint = draft.status === "watch" && draft.next_review === checkpoint?.review;
  const sorted = entries.map(e => ({ ...e, review_due: e.status === "review" || (e.status === "watch" && e.next_review <= date) }))
    .sort((a,b) => Number(Boolean(b.review_due)) - Number(Boolean(a.review_due))
    || Number(a.status === "closed") - Number(b.status === "closed") || a.next_review.localeCompare(b.next_review) || a.ticker.localeCompare(b.ticker));
  const queue = sorted.filter(e => e.review_due);
  const duplicate = !draft.revision && entries.some(e => e.ticker === draft.ticker);
  const full = !draft.revision && entries.length >= 30;
  const valid = /^[A-Z][A-Z0-9.\-]{0,11}$/.test(draft.ticker);
  const fields = [
    ["rationale", zh ? "关注或持有理由" : "Rationale"],
    ["invalidation", zh ? "什么条件使判断失效" : "What would invalidate it?"],
    ["counterevidence", zh ? "反面证据与风险" : "Counterevidence and risks"],
    ["source_notes", zh ? "来源与待核实事项" : "Sources and open questions"],
  ] as const;
  const willBeDue = draft.status === "review" || (draft.status === "watch" && draft.next_review && draft.next_review <= date);
  return <div className="min-w-0 space-y-4 text-sm">
    {!ticker ? <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="mr-auto">{zh ? `待复查 ${queue.length} 只` : `${queue.length} to review`}</strong>
        <span className="font-tm-mono text-xs text-tm-muted">{entries.length} / 30</span>
        <TmButton variant="secondary" size="sm" disabled={dirty || saving || !draft.revision || entries.length >= 30}
          onClick={() => select("")}>{zh ? "新建记录" : "New record"}</TmButton>
      </div>
      {queue.length > 0 ? <div className="flex flex-wrap gap-1" role="group" aria-label={zh ? "待复查股票" : "Due tickers"}>
        {queue.slice(0, 4).map(e => <TmButton key={e.ticker} variant={draft.ticker === e.ticker && draft.revision ? "primary" : "secondary"}
          aria-pressed={Boolean(draft.revision && draft.ticker === e.ticker)} size="sm" disabled={dirty || saving}
          onClick={() => select(e.ticker)}>{e.ticker} <span className="font-tm-mono">{e.next_review.slice(5)}</span></TmButton>)}
        {queue.length > 4 ? <span className="self-center text-xs text-tm-muted">{zh ? `另 ${queue.length - 4} 只见下方` : `+${queue.length - 4} below`}</span> : null}
      </div> : null}
      {entries.length > 0 ? <TmSelect label={zh ? "全部研究记录" : "All research records"} value={draft.revision ? draft.ticker : ""}
        disabled={dirty || saving} onChange={select} options={[
          ...(entries.length < 30 ? [{ value: "", label: zh ? "新建记录" : "New record" }] : []),
          ...sorted.map(e => ({ value: e.ticker, label: [e.ticker, e.next_review, e.review_due ? (zh ? "待复查" : "Review due")
            : e.status === "closed" ? (zh ? "已结束" : "Stopped") : (zh ? "观察中" : "Watching")].join(" · ") })),
        ]} /> : null}
    </div> : null}
    {full ? <p role="status" className="text-tm-warn">{zh ? "已达到 30 只上限，仍可在全部记录中复查已有观点。" : "30-ticker limit reached. You can still review existing records."}</p> : <>
    {orderId || runId ? <TmCheckbox checked={link} onChange={next => { setLink(next); changeDirty(true); setSaved(false); }} disabled={saving} label={zh
      ? "本次复查关联上方来源。笔记由本人各模拟账户共用。" : "Link the source to this review. Your paper accounts share these notes."} /> : null}
    {editing ? <div className="grid gap-3 sm:grid-cols-2">
      {!draft.revision ? <div className="sm:col-span-2">
        <TmInput required label={zh ? "股票代码" : "Ticker"} value={draft.ticker} disabled={!!ticker || saving} maxLength={12}
          error={duplicate ? (zh ? "已有记录，请放弃新建后选择原记录。" : "Already saved. Discard this draft and select its record.")
            : draft.ticker && !valid ? (zh ? "请检查代码格式" : "Check the symbol") : undefined}
          onChange={value => edit("ticker")(value.toUpperCase().trim())} />
      </div> : null}
      {fields.map(([key, label]) => <TmTextarea required key={key} rows={3} maxLength={1000}
        label={label} disabled={saving} value={draft[key]} onChange={edit(key)} />)}
    </div> : null}
    <div className="grid gap-3 sm:grid-cols-2">
      <TmSelect label={zh ? "研究状态" : "Tracking status"} value={draft.status} disabled={saving}
        onChange={edit("status")} options={[{ value: "watch", label: zh ? "继续观察" : "Watch" },
          { value: "review", label: zh ? "需要复查" : "Review required" }, { value: "closed", label: zh ? "结束跟踪" : "Stop tracking" }]} />
      <TmInput required type="date" label={zh ? "下次复查（UTC）" : "Next review (UTC)"} value={firstWindow ? "" : draft.next_review}
        hint={firstWindow ? (zh ? "保存时按交易日确定，手填日期可替换。" : "Resolved at save. Enter a date to override.") : undefined}
        disabled={saving || (draft.status === "closed" && !!draft.revision && !!draft.next_review)} onChange={edit("next_review")} />
    </div>
    {identityGaps?.includes(draft.ticker) ? <p className="text-xs text-tm-warn">{zh ?
      "该股票代码已被复用，无法核对当前价格窗口。可保留笔记，手动选复查日。" :
      "Ticker reused. Current price windows cannot be verified. Keep your note and choose a date."}</p> :
      !draft.revision && identityGaps && valid && draft.status === "watch" ?
        <TmCheckbox label={zh ? "首个 5 日观察窗收盘后复查（次日 UTC）" :
          "Review the day after the first 5-session window closes (UTC)"}
          disabled={saving} checked={firstWindow} onChange={v => edit("next_review")(v ? "after_first_window" : "")} /> :
    checkpoint && draft.status !== "closed" ?
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
        <span className="text-tm-muted">{zh ? `${checkpoint.sessions} 日观察窗 · ${checkpoint.close} 收盘` :
          `${checkpoint.sessions}-session window · ${checkpoint.close} close`}</span>
        <TmButton size="sm" variant="secondary" disabled={saving} aria-disabled={atCheckpoint} onClick={() => {
          if (atCheckpoint) return;
          setDraft(d => ({ ...d, status: "watch", next_review: checkpoint.review }));
          changeDirty(true); setSaved(false);
        }}>{atCheckpoint ? (zh ? `已选 ${checkpoint.review} 复查` : `Review date selected: ${checkpoint.review}`) :
          (zh ? `继续观察，${checkpoint.review} 复查` : `Watch and review on ${checkpoint.review}`)}</TmButton>
      </div> : null}
    {(dirty || draft.revision > 0) && willBeDue && !saved ? <p role="status" className="text-xs text-tm-warn">{zh ?
      "选「继续观察」并改到未来日期，再保存即可完成复查。选「需要复查」会留在队列中。" :
      "Choose Watch and a future date, then save to clear this review. Review required keeps it in the queue."}</p> : null}
    {error ? <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-tm-neg">
      {error === "session" ? (zh ? "登录账户已变更，未保存。请重新打开页面。" : "Account changed. Not saved; reopen the page.") :
        error === "conflict" ? <>{zh ? "记录已在别处更改，或已达上限。请先保留需要的文字。" : "Record changed or limit reached. Copy your changes first."}{retry}</>
        : (zh ? "未保存。请检查输入和登录状态再重试。" : "Not saved. Check your inputs and session, then retry.")}
    </div> : null}
    <div className="flex flex-wrap items-center gap-2">
      <TmButton variant="primary" loading={saving} disabled={!dirty || duplicate || !valid ||
        !draft.next_review || !fields.every(([key]) => draft[key].trim())} onClick={() => void save()}>
        {editing ? (zh ? "保存研究记录" : "Save research") : (zh ? "保存复查" : "Save review")}
      </TmButton>
      {dirty || (editing && draft.revision > 0) ? <TmButton variant="secondary" disabled={saving}
        onClick={() => select(draft.revision ? draft.ticker : "")}>{zh ? "放弃修改" : "Discard changes"}</TmButton> : null}
      {!editing ? <TmButton variant="secondary" disabled={saving} onClick={() => { setEditing(true); setSaved(false); }}>
        {zh ? "编辑观点" : "Edit notes"}</TmButton> : null}
      {valid && draft.revision > 0 ? <TmLinkButton target="_blank" rel="noopener noreferrer" href={`/stock/${encodeURIComponent(draft.ticker)}`}>{zh ? "核对股票事实 ↗" : "Check stock evidence ↗"}</TmLinkButton> : null}
      {saved ? <span role="status" tabIndex={-1} ref={feedback} className="text-xs text-tm-pos">
        {willBeDue ? (zh ? "已保存，仍待复查。未下单。" : "Saved. Still due. No trade created.") :
          (zh ? "已保存，不在待复查队列。未下单。" : "Saved. Not due. No trade created.")}
      </span> : null}
    </div></>}
    {!editing && draft.revision > 0 ? <dl className="divide-y divide-tm-rule border-y border-tm-rule text-sm">
      {fields.map(([key, label]) => <div key={key} className="grid gap-1 py-2 sm:grid-cols-[10rem_1fr] sm:gap-3">
        <dt className="text-tm-muted">{label}</dt><dd className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{draft[key]}</dd>
      </div>)}
    </dl> : null}
    {draft.revision > 0 ? <ThesisObservation key={draft.ticker + ":" + draft.revision + day}
      owner={owner} ticker={draft.ticker} revision={draft.revision} zh={zh} /> : null}
    {draft.reviews?.length ? <section className="space-y-1 border-t border-tm-rule pt-3 text-xs text-tm-muted">
      <strong>{zh ? "最近保存 · 最多三次" : "Recent saves · last three"}</strong>
      {draft.reviews.map(r => <p key={r.revision} className="font-tm-mono">
        {[r.at.slice(0, 16).replace("T", " ") + " UTC",
          r.status === "closed" ? (zh ? "已结束" : "Stopped") : (r.status === "review" ? (zh ? "待复查" : "Review") : (zh ? "观察至 " : "Watch until ") + r.next_review),
          r.order_id && (zh ? "账户 #" : "Account #") + r.account_id + (zh ? " 订单 #" : " Order #") + r.order_id,
          r.run_id && (zh ? "快照 #" : "Run #") + r.run_id].filter(Boolean).join(" · ")}
      </p>)}
    </section> : null}
    <p className="text-xs leading-5 text-tm-muted">{zh ?
      "个人记录按股票保存最新一份，跨模拟账户共用。只在站内提醒，不自动交易。重新开启跟踪会重新计时。" :
      "One latest note per ticker across your paper accounts. In-app reminders only. Reopening restarts tracking. No automatic orders."}</p>
  </div>;
}
