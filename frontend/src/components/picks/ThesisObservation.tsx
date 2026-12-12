"use client";

import { useEffect, useState } from "react";
import { apiGet, ApiException } from "@/lib/api/client";
import { expectedUserHeaders } from "@/lib/api/expected-user";
import { TmButton } from "@/components/tm/TmButton";
import {
  TmTable, TmTableBody, TmTableCell, TmTableFrame, TmTableHead,
  TmTableHeaderCell, TmTableRow, TmTableRowHeader,
} from "@/components/tm/TmTable";

const gaps = {
  pending: ["尚未到期", "Pending"],
  stopped: ["跟踪已结束", "Tracking stopped"],
  identity_gap: ["证券身份变化", "Identity changed"],
  missing_both: ["两边都缺价", "Both prices missing"],
  missing_stock: ["个股缺价", "Stock price missing"],
  missing_spy: ["SPY 缺价", "SPY price missing"],
} as const;

export type Observation = {
  ticker: string; revision: number; since: string; legacy_anchor: boolean;
  start_date: string; cutoff: string; cost_bps_per_side: number;
  windows: { sessions: number; end_date: string; status: keyof typeof gaps | "matched";
    stock_pct: number | null; spy_pct: number | null; excess_pp: number | null }[];
};
const value = (n: number | null, unit = "%") => n == null || !Number.isFinite(n) ? "—" :
  `${n > 0 ? "+" : ""}${n.toFixed(2)}${unit}`;

export function ObservationTable({ data, zh }: { data: Observation; zh: boolean }) {
  const { ticker, windows, start_date: start, cost_bps_per_side: cost } = data;
  return <section className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-baseline justify-between gap-1 text-xs">
      <strong>{zh ? "跟踪后价格对照 · 假设做多" : "Price check · hypothetical long"}</strong>
      <span className="font-tm-mono text-tm-muted">{zh ? "起算收盘 " : "Entry close "}{start}</span>
    </div>
    <TmTableFrame>
      <TmTable density="compact" caption={zh ? "假设持有，非账户盈亏" : "Hypothetical holding, not account P&L"}>
        <TmTableHead><TmTableRow>
          <TmTableHeaderCell>{zh ? "交易日" : "Days"}</TmTableHeaderCell>
          <TmTableHeaderCell>{zh ? "期末收盘" : "End close"}</TmTableHeaderCell>
          {[ticker, "SPY", zh ? "相差（百分点）" : "Gap (pp)"].map((label, i) =>
            <TmTableHeaderCell textAlign="right" key={i}>{label}</TmTableHeaderCell>)}
        </TmTableRow></TmTableHead>
        <TmTableBody>{windows.map(row => <TmTableRow key={row.sessions}>
          <TmTableRowHeader>{row.sessions}</TmTableRowHeader>
          <TmTableCell className="font-tm-mono">{row.end_date}</TmTableCell>
          {row.status === "matched" ? <>
            <TmTableCell textAlign="right" numeric>{value(row.stock_pct)}</TmTableCell>
            <TmTableCell textAlign="right" numeric>{value(row.spy_pct)}</TmTableCell>
            <TmTableCell textAlign="right" numeric className={!row.excess_pp ? "" : row.excess_pp > 0 ? "text-tm-pos" : "text-tm-neg"}>{value(row.excess_pp, "")}</TmTableCell>
          </> : <TmTableCell colSpan={3} textAlign="right" className="text-tm-muted">{gaps[row.status]?.[zh ? 0 : 1] ?? "—"}</TmTableCell>}
        </TmTableRow>)}</TmTableBody>
      </TmTable>
    </TmTableFrame>
    <p className="text-xs leading-5 text-tm-muted">{zh ?
      `按${data.legacy_anchor ? "旧记录最后可核实的保存日" : "本次开始跟踪日"}之后的首个美股收盘起算，两边买卖各扣 ${cost} bp。按库内收盘价回看，复权版本未核验。非账户盈亏。观察终点不晚于 ${data.cutoff}。` :
      `First US close after ${data.legacy_anchor ? "the last known legacy save date" : "tracking began"}. Both sides pay ${cost} bp each way. Stored closes; adjustment versions unverified. Not account P&L. Last allowed exit: ${data.cutoff}.`}</p>
  </section>;
}

export default function ThesisObservation({ ticker, revision, owner, zh }: {
  ticker: string; revision: number; owner: string; zh: boolean;
}) {
  const [state, setState] = useState<Observation | "loading" | "failed" | "changed">("loading");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let current = true;
    apiGet<Observation>(`/api/user/investment/theses/${encodeURIComponent(ticker)}/observation?revision=${revision}`,
      { headers: expectedUserHeaders(owner) })
      .then(data => { if (current) setState(data.ticker === ticker && data.revision === revision ? data : "changed"); })
      .catch(error => { if (current) setState(error instanceof ApiException && error.status === 409 ? "changed" : "failed"); });
    return () => { current = false; };
  }, [ticker, revision, owner, attempt]);
  if (typeof state === "object") return <ObservationTable data={state} zh={zh} />;
  return <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-tm-muted">
    {state === "loading" ? (zh ? "正在核对交易日…" : "Checking sessions…") :
      state === "changed" ? (zh ? "记录有更新，请重新打开。" : "Record changed. Reopen to review.") :
      <>{zh ? "价格暂不可用，不影响写记录。" : "Prices unavailable. Editing is still available."}
        <TmButton variant="ghost" size="xs" onClick={() => { setState("loading"); retry(n => n + 1); }}>{zh ? "重试" : "Retry"}</TmButton></>}
  </div>;
}
