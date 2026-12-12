"use client";

import { useId, useState } from "react";
import { TmDisclosureButton } from "@/components/tm/TmButton";
import { TmDisclosurePanel } from "@/components/tm/TmDisclosurePanel";
import { TmPagination } from "@/components/tm/TmPagination";
import { TmTable, TmTableBody, TmTableCell, TmTableFrame, TmTableHead, TmTableHeaderCell, TmTableRow, TmTableRowHeader } from "@/components/tm/TmTable";

type Fill = { order_id: number; ticker: string; side: string; qty: number; fee: number | null;
  fill_date: string; fill_price: number | null; terminal_price: number | null; net_vs_hold_usd: number | null };
export type Attribution = {
  window: { start_date: string; end_date: string; start_as_of: string; end_as_of: string; status: string };
  opening: { nav: number | null; cash: number | null; position_count: number | null;
    basis: string | null; basis_as_of: string | null; recorded_at: string | null };
  coverage: { filled: number; ledger_complete: boolean; trade_attribution: number;
    terminal_marks: number; terminal_marks_required: number; missing_terminal_tickers?: string[];
    missing_exited_tickers?: string[]; archived_terminal_marks?: number };
  totals: { fees: number | null; slippage_usd: number | null; net_vs_hold_usd: number | null;
    actual_vs_reduce_only_usd?: number | null };
  scenarios: Record<string, { nav: number | null; nav_source: string | null; delta_vs_hold_usd?: number | null }>;
  trades: Fill[]; reasons: string[];
};

const money = (n?: number | null) => n == null || !Number.isFinite(n) ? "—" :
  n.toLocaleString("en-US", { style:"currency", currency:"USD", maximumFractionDigits:2 });
const stamp = (t?: string | null) => t ? t.slice(0, 16).replace("T", " ") + " UTC" : "—";

const gaps: Record<string, [string, string]> = {
  opening_book_missing: ["缺少期初凭据", "Opening receipt missing"],
  opening_book_invalid: ["期初凭据未通过核对", "Opening receipt invalid"],
  opening_book_not_observed: ["当时还未导入期初仓位", "Opening book not yet recorded"],
  opening_book_fill_before_baseline: ["成交早于期初凭据", "Fill precedes opening receipt"],
  window_starts_before_cohort: ["仅从本周期起算", "Clipped to this cycle"],
  missing_fees: ["手续费未记全", "Incomplete fees"],
  positions_not_reconciled: ["持仓无法核平", "Unreconciled positions"],
  opening_nav_unavailable: ["期初估值未知", "Opening NAV unavailable"],
  missing_slippage_evidence: ["无完整滑点参考", "Partial slippage evidence"],
  missing_reduce_only_fee: ["仅卖出对照缺费用", "Missing sell-only fees"],
  ledger_limit_exceeded: ["成交超出回放上限", "Fill limit exceeded"],
  unassigned_fill_date: ["成交缺日期", "Undated fill"],
  fill_timestamp_unavailable: ["成交时间缺失", "Missing fill time"],
  terminal_book_mismatch: ["账本与逐笔之和不符", "Ledger and attribution disagree"],
  end_session_not_closed: ["尚未收盘", "Close pending"],
  missing_terminal_marks: ["期末收盘价不全", "Missing closing prices"],
};

function FillReview({ trades, zh }: { trades: Fill[]; zh: boolean }) {
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(5);
  const current = Math.min(page, Math.ceil(trades.length / size));
  return <>
    <TmTableFrame><TmTable density="compact" caption={zh ? "模拟成交对期末差额的贡献" : "Fill contributions to the terminal difference"}>
      <TmTableHead><TmTableRow>
        {(zh ? ["成交日", "股票", "操作", "成交价", "期末价", "费用", "相对不动"] :
          ["Fill date", "Ticker", "Action", "Fill", "End", "Fee", "Vs hold"]).map((label, i) =>
          <TmTableHeaderCell key={label} textAlign={i < 3 ? "left" : "right"}>{label}</TmTableHeaderCell>)}
      </TmTableRow></TmTableHead>
      <TmTableBody>{trades.slice((current - 1) * size, current * size).map(t =>
        <TmTableRow key={t.order_id}>
          <TmTableCell>{t.fill_date}</TmTableCell>
          <TmTableRowHeader>{t.ticker}</TmTableRowHeader>
          <TmTableCell>{zh ? (t.side === "buy" ? "买" : "卖") : t.side} {t.qty}</TmTableCell>
          {[t.fill_price, t.terminal_price, t.fee, t.net_vs_hold_usd].map((v, index) =>
            <TmTableCell key={index} numeric textAlign="right">{money(v)}</TmTableCell>)}
        </TmTableRow>)}</TmTableBody>
    </TmTable></TmTableFrame>
    {trades.length > 5 ? <TmPagination page={current} pageSize={size} totalItems={trades.length}
      pageSizeOptions={[5,10,20]} onPageChange={setPage} onPageSizeChange={s => { setPage(1); setSize(s); }}
      labels={{ navigation: zh ? "成交分页" : "Fill pagination", previous: zh ? "上一页" : "Previous",
        previousAriaLabel: zh ? "上一页成交" : "Previous fills", next: zh ? "下一页" : "Next",
        nextAriaLabel: zh ? "下一页成交" : "Next fills", page: (n, count) => n + " / " + count,
        pageSize: zh ? "每页" : "Per page", total: n => zh ? n + " 笔成交" : n + " fills" }} /> : null}
  </>;
}

export function TurnoverReview({ data: a, zh }: { data: Attribution; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { coverage: c, scenarios: s, opening, totals, window: w } = a;
  const missing = c.missing_terminal_tickers ?? [];
  const exited = c.missing_exited_tickers ?? [];
  const otherMissing = missing.filter(t => !exited.includes(t));
  const names = (tickers: string[]) => tickers.slice(0, 8).join(", ") + (tickers.length > 8 ? "…" : "");
  const pending = w.status === "pending_close";
  // A missing reference to decompose slippage does not erase an actual fill.
  // An opening NAV is necessary for a percentage, not a matched dollar delta.
  const missingOnlyContext = w.status === "partial" && a.reasons.length > 0 && a.reasons.every(r =>
    ["missing_slippage_evidence", "opening_nav_unavailable", "window_starts_before_cohort", "missing_reduce_only_fee"].includes(r));
  const comparable = (w.status === "complete" || missingOnlyContext) && c.ledger_complete && s.actual?.nav != null
    && c.terminal_marks === c.terminal_marks_required && !missing.length && totals.fees != null
    && c.trade_attribution === c.filled && totals.net_vs_hold_usd != null;
  const reconciled = comparable && w.status === "complete";
  const comparisons = [
    [zh ? "比原仓不动" : "Vs holding still", comparable && s.hold?.nav != null ? s.actual.delta_vs_hold_usd : null],
    [zh ? "比只卖不买" : "Vs sells only", comparable && s.reduce_only?.nav != null && !a.reasons.includes("missing_reduce_only_fee")
      ? totals.actual_vs_reduce_only_usd : null],
  ] as const;
  const noFills = !c.filled && c.ledger_complete && !(a.reasons ?? []).includes("unassigned_fill_date");
  const seeded = opening?.basis === "seeded_opening_book";
  const issues = (a.reasons ?? []).map(r => gaps[r]?.[zh ? 0 : 1] ?? (zh ? "凭据不全" : "Evidence incomplete"));
  return <section className="min-w-0 space-y-3 text-sm">
    <div className="flex flex-wrap items-baseline justify-between gap-x-5 gap-y-1">
      <span className="font-tm-mono text-xs text-tm-muted">{w.start_date} → {w.end_date} · {c.filled} {zh ? "笔成交" : "fills"}</span>
      <span className={reconciled ? "text-tm-accent" : "text-tm-warn"}>
        {pending ? (zh ? "等待收盘" : "Pending close") : reconciled ?
          (zh ? "已核对" : "Reconciled") : (zh ? "部分可核对" : "Partial evidence")}
      </span>
    </div>
    <div className="flex flex-wrap items-baseline gap-x-6 gap-y-2 border-y border-tm-rule bg-tm-bg-2 px-3 py-3">
      <span className="text-tm-muted">{zh ? "模拟账本期末差额" : "Ending paper value"}</span>
      {comparisons.map(([label, diff]) => <span key={label} className="inline-flex flex-wrap items-baseline gap-x-3">
        {label}
        <strong className={`font-tm-mono text-lg tabular-nums ${!diff ? "text-tm-fg" : diff > 0 ? "text-tm-pos" : "text-tm-neg"}`}>
          {diff == null ? (zh ? "暂不可比" : "Not comparable") : (diff > 0 ? "+" : "") + money(diff)}
        </strong>
      </span>)}
      <span className="ml-auto text-xs text-tm-muted">{totals.fees == null ? (zh ? "手续费未核全" : "Fees incomplete") :
        (zh ? "已扣手续费 " : "Fees included ") + money(totals.fees)}</span>
    </div>
    <dl className="grid gap-2 sm:grid-cols-3 sm:divide-x sm:divide-tm-rule">
      {(["actual", "hold", "reduce_only"] as const).map((key,i) => <div key={key} className="px-3">
        <dt className="text-xs text-tm-muted">{(zh ? ["模拟账本", "原仓不动", "仅重放原仓卖单"] :
          ["Paper ledger", "Hold opening book", "Replay sells only"])[i]}</dt>
        <dd className="mt-1 font-tm-mono text-base tabular-nums">{money(s[key]?.nav)}</dd>
      </div>)}
    </dl>
    {issues.length > 0 ? <p className="text-xs leading-5 text-tm-warn">
      {issues.join(" · ")}{otherMissing.length ? (zh ? "：" : ": ") + names(otherMissing) : ""}
      {!pending && exited.length ? <span className="block">{zh ? "清仓后缺少可核实的收盘记录：" :
        "Missing verified closes after exit: "}{names(exited)}</span> : null}
    </p> : null}
    {noFills ? <p className="text-xs text-tm-muted">{zh ? "区间内未记录成交，不能据此判断模型好坏。" : "No recorded fills. This does not test model skill."}</p> : null}
    <TmDisclosureButton expanded={open} onClick={() => setOpen(!open)} aria-controls={id}
      label={zh ? "期初来源与逐笔核对" : "Opening basis and fills"}
      meta={zh ? `可归因 ${c.trade_attribution}/${c.filled} · 期末价 ${c.terminal_marks}/${c.terminal_marks_required}` :
        `Attributed ${c.trade_attribution}/${c.filled} · Prices ${c.terminal_marks}/${c.terminal_marks_required}`} />
    <TmDisclosurePanel id={id} open={open}><div className="space-y-3 py-2 text-xs leading-5 text-tm-muted">
      <p>{zh ? "实际核对时间" : "Effective window"} · {stamp(w.start_as_of)} → {stamp(w.end_as_of)}</p>
      {c.archived_terminal_marks ? <p>{zh ? `${c.archived_terminal_marks} 只采用该账户留存的未复权收盘价，仅供复盘。` :
        `Archived unadjusted closes for ${c.archived_terminal_marks} symbols. Review only.`}</p> : null}
      <p>{zh ? "期初净值" : "Opening NAV"} {money(opening?.nav)} · {zh ? "现金" : "Cash"} {money(opening?.cash)} · {zh ? "持仓" : "Positions"} {opening?.position_count ?? "—"}</p>
      {seeded ? <p>{zh ? "导入持仓按历史收盘起算" : "Seeded from historical close"} {stamp(opening.basis_as_of)} · {zh ? "凭据写入" : "Recorded"} {stamp(opening.recorded_at)}</p> : null}
      <p>{zh ? "可核实滑点" : "Observed slippage"} {money(totals.slippage_usd)} · {zh ?
        "滑点已在成交价中，不再重复扣除。逐笔差额相对持有至期末，不等于已实现盈亏。" :
        "Slippage is in fill prices, not charged twice. Per-fill differences to the end mark are not realized P&L."}</p>
      {a.trades.length ? <FillReview trades={a.trades} zh={zh} /> : null}
    </div></TmDisclosurePanel>
  </section>;
}
