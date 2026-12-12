"use client";

import { useEffect, useRef, useState } from "react";
import { TmButton } from "@/components/tm/TmButton";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import { apiPost } from "@/lib/api/client";
import { expectedUserHeaders } from "@/lib/api/expected-user";
import { stressScenarios, stressSymbols, type Holding, type StressHistory } from "@/lib/plan-stress";

type Results = NonNullable<ReturnType<typeof stressScenarios>>;
type Slice = Results["scenarios"][number]["after"];

const signed = (n: number) => Math.abs(n) < 0.005 ? "0.00" : (n > 0 ? "+" : "") + n.toFixed(2);
const pct = (n: number) => Number(n.toFixed(2)) + "%";

function Impact({ title, book, delta, zh }: { title: string; book: Slice; delta: number; zh: boolean }) {
  return <section className="min-w-0 space-y-2 p-3">
    <div className="flex flex-wrap items-baseline justify-between gap-1">
      <h5 className="font-medium text-tm-fg">{title}</h5>
      <strong className="font-tm-mono text-lg tabular-nums text-tm-fg">{signed(delta)} <span className="text-xs">{zh ? "个百分点" : "pp"}</span></strong>
    </div>
    <p className="flex flex-wrap gap-x-3 tabular-nums text-tm-muted">
      <span>{zh ? "已填" : "Entered"} {pct(book.weight)}</span>
      <span>{zh ? "未填" : "Unknown"} {pct(Math.max(0, 100 - book.weight))}</span>
    </p>
    <div className="border-t border-tm-rule pt-2">
      <p className="flex flex-wrap justify-between gap-1 text-tm-muted">
        <span>{zh ? "主要拖累" : "Largest drags"}</span>
        <span>{book.down}/{book.count} {zh ? "只下跌" : "down"}</span>
      </p>
      {book.losses.map(h => <div key={h.ticker} className="flex items-center justify-between gap-3 pt-1 font-tm-mono tabular-nums">
        <span>{h.ticker}</span><span className="text-tm-neg">{h.pp > -0.005 ? "> −0.005" : signed(h.pp)} pp</span>
      </div>)}
      {!book.down && <p className="pt-1">{zh ? "当日无下跌标的" : "No decliners that day"}</p>}
    </div>
  </section>;
}

export function ShockResults({ model, zh, saved }: { model: Results; zh: boolean; saved: boolean }) {
  const [selected, setSelected] = useState("market");
  const plan = saved && !model.savedGap && !model.changed;
  const label = (v: string) => (zh ? { market: "SPY", saved: "原计划", draft: plan ? "计划" : "草稿" }
    : { market: "SPY", saved: "Original", draft: plan ? "Plan" : "Draft" })[v as "market" | "saved" | "draft"];
  const choices = model.scenarios.map(s => {
    const keys = [...(s.marketLow ? ["market"] : []), ...(s.originalLow ? ["saved"] : []), ...(s.draftLow ? ["draft"] : [])];
    return { value: keys[0], label: keys.map(label).join(" / "), keys, s };
  });
  const choice = choices.find(c => c.keys.includes(selected)) ?? choices[0];
  const day = choice.s;
  return <div className="divide-y divide-tm-rule border border-tm-rule bg-tm-bg-2 text-xs leading-5">
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <span className="text-tm-muted">{zh ? "近 60 日 · 最弱单日" : "60 sessions · Weakest day"}</span>
      {choices.length === 1 ? <strong>{choice.label}</strong> :
        <TmToggleGroup value={choice.value} onChange={setSelected} options={choices}
          ariaLabel={zh ? "按谁的最弱日回放" : "Replay whose weakest day"} />}
    </div>
    <div className="flex flex-wrap items-center justify-between gap-1 px-3 py-2 font-tm-mono tabular-nums">
      <time>{day.date}</time><span>SPY {signed(day.spy)}%</span>
    </div>
    {day.before && Math.abs(day.before.weight - day.after.weight) > 0.00001 ?
      <p className="px-3 py-2 text-tm-warn">{zh ? "已填比例不同，不能据此判断哪份计划风险更低。" :
        "Different coverage. A smaller loss here does not mean a safer plan."}</p> : null}
    <div className={model.changed ? "grid grid-cols-1 divide-y divide-tm-rule sm:grid-cols-2 sm:divide-x sm:divide-y-0" : ""}>
      {day.before ? <Impact title={label("saved")} book={day.before} delta={day.original} zh={zh} /> : null}
      <Impact title={label("draft")} book={day.after} delta={day.draft} zh={zh} />
    </div>
    <p className="px-3 py-2 text-tm-muted">
      {zh ? "按填写权重重放当日涨跌。pp 为对总资产的百分点贡献，未填部分不计。不是实际收益或回撤预测。" :
        "Replays one day with entered weights. pp = contribution to total assets in percentage points. Unknown assets excluded. Not P&L or a drawdown forecast."}
    </p>
  </div>;
}

function GapList({ data, zh, draft, canReplay }: { data: StressHistory; zh: boolean; draft: Holding[]; canReplay: boolean }) {
  const list = Object.entries(data.gaps);
  const labels = zh ? { identity: "证券身份待确认", latest: "未更新至最近收盘", not_covered: "没有行情",
    incomplete: "历史缺价", invalid: "价格无效" } :
    { identity: "Check issuer", latest: "Latest close missing", not_covered: "No prices",
      incomplete: "History incomplete", invalid: "Invalid prices" };
  return <div role="status" className="space-y-1 border-l-2 border-tm-warn pl-3 text-xs leading-5">
    <p className="text-tm-warn">{canReplay ? (zh ? "原计划缺价，仅试算草稿，不比较两份计划。" :
      "Original incomplete. Draft only, no comparison.") : (zh ? "暂停试算，未剔除缺价或异常日期。" :
      "Replay withheld. No gaps or outliers dropped.")}</p>
    <ul className="max-h-28 overflow-auto overscroll-contain">
      {list.map(([name, gap]) => <li key={name} className="tabular-nums">
        {name} · {name === "SPY" ? (zh ? "基准" : "Benchmark") : draft.some(h => h.ticker === name) ?
          (zh ? "草稿" : "Draft") : (zh ? "原计划" : "Original")} · {labels[gap.reason]}{gap.date && " · " + gap.date}
        {gap.count != null && (zh ? ` · 缺 ${gap.count}/61` : ` · ${gap.count}/61 unavailable`)}
      </li>)}
    </ul>
  </div>;
}

// The owner & ticker set key the component. Editing weights never re-fetches
// prices; a change of names or owner invalidates the entire local matrix.
export function PlanStress({ owner, saved, draft, zh }: {
  owner?: string; saved: Holding[]; draft: Holding[]; zh: boolean;
}) {
  const [data, setData] = useState<StressHistory>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [includeJumps, setIncludeJumps] = useState(false);
  const request = useRef<AbortController | null>(null);
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  const run = async () => {
    const active = new AbortController();
    request.current = active;
    setLoading(true); setFailed(false); setIncludeJumps(false);
    const timer = setTimeout(() => active.abort(), 10000);
    try {
      const body = { tickers: stressSymbols(saved, draft) };
      const result = await apiPost<StressHistory, typeof body>("/api/user/investment/stress", body,
        owner ? expectedUserHeaders(owner) : undefined, active.signal);
      if (!result?.dates?.length || !result.moves_pct || !result.gaps || !Array.isArray(result.jumps)) throw Error("missing history");
      setData(result);
    } catch { setFailed(true); }
    finally { clearTimeout(timer); setLoading(false); }
  };
  const model = data && stressScenarios(data, saved, draft, includeJumps);
  const canReplay = !!data && !data.gaps.SPY && draft.every(h => !data.gaps[h.ticker]);
  const gated = canReplay && data.jumps.length > 0;
  useEffect(() => {
    if (data) result.current?.scrollIntoView({ block: "nearest", behavior: "instant" });
  }, [data, includeJumps]);
  if (!draft.length) return null;
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-3">
      <TmButton variant="secondary" loading={loading} onClick={data ? () => setData(undefined) : run}
        loadingLabel={zh ? "读取行情…" : "Loading…"}>
        {data ? (zh ? "收起试算" : "Close replay") : (zh ? "试算同跌风险" : "Replay downside")}
      </TmButton>
      <span className="text-xs text-tm-muted">{data ?
        (zh ? "行情截至 " : "Through ") + data.dates.at(-1) :
        (zh ? "先比较权重，不保存修改" : "Try weights without saving")}</span>
    </div>
    <div ref={result} aria-live="polite" className="scroll-my-3 space-y-2 empty:hidden">
    {data && !!Object.keys(data.gaps).length && <GapList data={data} zh={zh} draft={draft} canReplay={canReplay} />}
    {gated && data ? <div className="space-y-1 border-l-2 border-tm-warn pl-3 text-xs leading-5">
      <p className="text-tm-warn">{zh ? "单日涨跌幅达到 30% · 平台日线，复权口径待核对" :
        "Move of 30% or more · Platform closes, adjustments unverified"}</p>
      <ul className="max-h-24 overflow-auto overscroll-contain font-tm-mono tabular-nums">
        {data.jumps.map(j => <li key={j.ticker + j.date}>
          {j.ticker} · {j.previous_date} {j.previous_close.toFixed(2)} → {j.date} {j.close.toFixed(2)} · {signed(j.move_pct)}%
        </li>)}
      </ul>
      {includeJumps ? <p>{zh ? "已保留全部波动，未经独立核实。" : "All moves included, not independently verified."}</p> :
        <TmButton variant="secondary" size="sm" onClick={() => setIncludeJumps(true)}>
          {zh ? "保留全部波动试算" : "Replay all moves"}
        </TmButton>}
    </div> : null}
    {failed || (data && !model && !Object.keys(data.gaps).length && (!gated || includeJumps)) ?
      <p role="alert" className="text-xs text-tm-warn">{zh ? "未取得完整行情，仍可编辑计划。" :
        "History unavailable. Your draft remains editable."}</p> : null}
    {model && <ShockResults model={model} zh={zh} saved={!!saved.length} />}
    </div>
  </div>;
}
