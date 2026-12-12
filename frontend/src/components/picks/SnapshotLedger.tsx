"use client";

import { useState } from "react";
import { ArrowRight, Info, ListPlus, ListMinus, ArrowRightLeft } from "lucide-react";
import type { PickChange, RecommendationChanges } from "@/lib/api/picks";
import { TmButton } from "@/components/tm/TmButton";
import { TmDialog } from "@/components/tm/TmDialog";
import { TmTooltip } from "@/components/tm/TmTooltip";

type Group = "added" | "removed" | "tier_changes";

// _recommendation_changes returns only the first ten examples per category.
// The backend's turnover uses the entire set; the preview lengths do not.
const SAMPLE_LIMIT = 10;
const countLabel = (n: number) => n === SAMPLE_LIMIT ? `≥${n}` : String(n);

function Entry({ item, group }: { item: PickChange; group: Group }) {
  return <span className="inline-flex items-center gap-1 whitespace-nowrap font-tm-mono text-xs">
    <span className="font-medium text-tm-fg">{item.ticker}</span>
    <span className="text-tm-muted">
      {group === "tier_changes"
        ? `${item.prior_tier ?? "—"}→${item.current_tier ?? "—"}`
        : `#${(group === "added" ? item.current_rank : item.prior_rank) ?? "—"}`}
    </span>
  </span>;
}

export function SnapshotLedger({ changes, marketDate, strategic, zh }: {
  changes: RecommendationChanges;
  marketDate?: string;
  strategic: boolean;
  zh: boolean;
}) {
  const [open, setOpen] = useState(false);
  const groups = [
    { key: "added", label: zh ? "新增" : "Added", icon: ListPlus },
    { key: "removed", label: zh ? "移出" : "Removed", icon: ListMinus },
    { key: "tier_changes", label: zh ? "评级变化" : "Tier changes", icon: ArrowRightLeft },
  ] as const;
  const capped = groups.some(({ key }) => changes[key].length === SAMPLE_LIMIT);
  const title = zh ? "快照变化" : "Snapshot changes";
  const period = `${changes.prior_market_date ?? "—"} → ${changes.current_market_date ?? marketDate ?? "—"}`;
  const scope = zh ? "交易所交易日 · 同策略 · 各自 Top 50" : "Exchange sessions · same policy · each snapshot’s Top 50";
  const definition = zh
    ? "两期均在榜的股票，BUY、OW、HOLD、UW 或 SELL 档位发生变化。不是 A–F 维度评级、价格涨跌或交易指令。"
    : "A change in BUY/OW/HOLD/UW/SELL tier for a stock on both lists. Not an A–F grade change, a price move or an order.";
  return (
    <section className="border-b border-tm-rule px-4 py-2 sm:px-5" aria-labelledby="changes-heading">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <h2 id="changes-heading" className="text-sm font-semibold text-tm-fg">{title}</h2>
        {changes.available && <>
          <span className="font-tm-mono text-tm-fg-2">{period}</span>
          <span className="text-tm-muted">{scope}</span>
          {changes.turnover != null && <span className="ml-auto text-tm-fg-2">
            {zh ? "名单换手" : "Turnover"} <span className="font-tm-mono text-tm-fg">{(changes.turnover * 100).toFixed(1)}%</span>
          </span>}
          <TmButton size="xs" variant="ghost" className="text-tm-accent" onClick={() => setOpen(true)} aria-haspopup="dialog">
            {zh ? "对照明细" : "View changes"} <ArrowRight className="size-3.5" aria-hidden />
          </TmButton>
        </>}
      </div>
      {changes.available ? <>
        <div className="mt-2 grid gap-y-2 sm:grid-cols-3 sm:divide-x sm:divide-tm-rule">
          {groups.map(({ key, label, icon: Icon }) => {
            const list = changes[key];
            const preview = key === "tier_changes" ? 2 : 3;
            return (
              <div key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1 sm:px-4 sm:first:pl-0 sm:last:pr-0">
                <div className="flex items-center gap-1.5 text-xs text-tm-fg-2">
                  <Icon aria-hidden className="size-4 text-tm-muted" />
                  {label}
                  {key === "tier_changes" && <TmTooltip ariaLabel={zh ? "评级变化定义" : "Tier-change definition"} width={300} content={definition}><Info className="size-3.5" /></TmTooltip>}
                  <strong className="ml-1 font-tm-mono text-lg font-medium leading-6 text-tm-fg">{countLabel(list.length)}</strong>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  {list.slice(0, preview).map(item => <Entry key={item.ticker} item={item} group={key} />)}
                  {list.length > preview && <TmButton variant="ghost" size="xs" aria-haspopup="dialog"
                    aria-label={zh ? `查看${label}明细，展示 ${list.length} 只` : `${label} · view ${list.length} entries`}
                    className="!px-1 text-tm-accent" onClick={() => setOpen(true)}>+{list.length - preview}</TmButton>}
                </div>
              </div>
            );
          })}
        </div>
        <TmDialog className="!max-w-[880px]" open={open} onClose={() => setOpen(false)} title={title} description={`${period} · ${scope}`} closeLabel={zh ? "关闭对照" : "Close comparison"}>
          <p className="mb-4 text-sm text-tm-fg-2">{definition}</p>
          {capped && <p className="mb-4 text-xs text-tm-warn">{zh
            ? "每类仅列排名靠前的 10 只。≥10 表示实际数量可能更多，不影响名单换手率。"
            : "Each category lists up to 10 stocks by rank. ≥10 may include further changes. Turnover uses the full list."}</p>}
          <div className="grid gap-5 sm:grid-cols-3">
            {groups.map(({ key, label }) => (
              <section key={key}>
                <h3 className="flex items-baseline gap-2 border-b border-tm-rule-2 pb-2 text-sm font-semibold">
                  {label} <span className="font-tm-mono text-tm-accent">{countLabel(changes[key].length)}</span>
                </h3>
                <ul className="divide-y divide-tm-rule/50">
                  {changes[key].map(item => <li key={item.ticker} className="py-1 [&>span]:grid [&>span]:grid-cols-[8ch_1fr]"><Entry item={item} group={key} /></li>)}
                </ul>
              </section>
            ))}
          </div>
        </TmDialog>
      </> : <p className="mt-1 text-xs leading-5 text-tm-muted">
        {strategic
          ? (zh ? "战略策略尚未积累两份可比快照。" : "Two comparable strategic snapshots are not yet available.")
          : (zh ? "尚无可比的上一份同策略快照。" : "No comparable prior snapshot exists for this policy.")}
      </p>}
    </section>
  );
}
