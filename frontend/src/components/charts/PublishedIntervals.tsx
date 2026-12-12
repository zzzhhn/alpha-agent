"use client";

import { useState, type PointerEvent } from "react";
import { TmButton } from "@/components/tm/TmButton";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import type { PublishedCheck } from "@/lib/api/basket_edge";

type Entry = PublishedCheck["daily_coverage"][number];
const signed = (x: number) => (x > 0 ? "+" : "") + (100 * x).toFixed(2);
const reasons = {
  duplicate: ["重复入场，仅取较新榜单", "Same entry; newer list retained"],
  immature: ["未到期", "Pending"],
  invalid_rank: ["排名不全或冲突", "Rank gap or conflict"],
  missing_stock: ["组合缺价", "Basket price missing"],
  missing_spy: ["SPY 缺价", "SPY price missing"],
} as const;

export function intervalSeries(dates: string[], rows: Entry[]) {
  const lookup = new Map(rows.map(r => [r.scheduled_for_date, r]));
  return dates.map(day => {
    const row = lookup.get(day);
    const mark = row?.five_session;
    const gap = mark?.status === "observed" && mark.long_net != null && mark.spy_net != null
      ? mark.long_net - mark.spy_net : null;
    return { day, row, mark, gap };
  });
}

/** Equal-width exchange sessions, including those with no retained publication.
 * A single keyboard stop, instead of one focus target per session. */
export default function PublishedIntervals({ dates, rows, zh }: {
  dates: string[]; rows: Entry[]; zh: boolean;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [mode, setMode] = useState<"gap" | "net">("gap");
  const relative = mode === "gap";
  // Both views use exactly the same paired holds and retain the selected date.
  const series = intervalSeries(dates, rows).map(s => ({
    ...s, value: relative || s.gap == null ? s.gap : s.mark!.long_net,
  }));
  const values = series.flatMap(s => s.value == null ? [] : [s.value]);
  const last = series.reduce((i, s, j) => s.gap == null ? i : j, -1);
  if (!dates.length) return null;
  const n = series.length;
  const selected = Math.min(n - 1, active ?? (last === -1 ? n - 1 : last));
  const { day, row, mark, gap } = series[selected];
  const settled = values.length >= 3;
  const unit = zh ? "个百分点" : "pp";
  const limit = Math.max(0.1, Math.ceil(1000 * Math.max(0, ...values.map(Math.abs))) / 10);
  const scale = limit / 100;
  const wins = series.filter(s => s.gap != null && s.gap > 0).length;
  const positive = series.filter(s => s.gap != null && (s.mark?.long_net ?? 0) > 0).length;
  const both = series.filter(s => s.gap != null && s.gap > 0 && (s.mark?.long_net ?? 0) > 0).length;
  const total = values.reduce((a,b) => a + b, 0);
  const best = Math.max(...values), worst = Math.min(...values);
  const sensitive = values.length >= 4 && total - best <= 0 && total - worst >= 0 && best !== worst;
  const missing = series.filter(s => !s.row).length;
  const flagged = settled ? series.flatMap((s, i) => s.gap != null && Object.keys(s.mark?.review_moves ?? {}).length ? [i] : []) : [];
  const selectedFlags = flagged.includes(selected) ? Object.entries(mark?.review_moves ?? {}) : [];
  const result = !row ? (zh ? "无完整日终榜" : "No complete close list") :
    mark && mark.status !== "observed" ? reasons[mark.status]?.[zh ? 0 : 1] :
    gap != null && mark?.long_net != null && mark.spy_net != null && settled ?
      `${zh ? "组合" : "Basket"} ${signed(mark.long_net)}% · SPY ${signed(mark.spy_net)}% · ${zh ? "差" : "Gap"} ${signed(gap)} ${unit}` :
      (zh ? "已配对 · 满 3 期后展示收益" : "Matched · returns shown after 3 holds");
  const select = (i: number) => setActive(Math.max(0, Math.min(n - 1, i)));
  const inspect = (e: PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    select(Math.floor((e.clientX - rect.left) * n / rect.width));
  };
  return <section className="min-w-0 space-y-2 text-xs leading-5">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {settled ? <TmToggleGroup<"gap" | "net"> value={mode} onChange={setMode}
        ariaLabel={zh ? "五日对照口径" : "Five-session view"} options={[
          { value: "gap", label: zh ? `跑赢 SPY ${wins}/${values.length}` : `Beat SPY ${wins}/${values.length}` },
          { value: "net", label: zh ? `正收益 ${positive}/${values.length}` : `Positive ${positive}/${values.length}` },
        ]} /> : <strong>{zh ? "逐期对照" : "By period"}</strong>}
      {settled && <span className="tabular-nums">{zh ? "两者兼有" : "Both"} {both}/{values.length}</span>}
      <span className="font-tm-mono text-tm-muted">
        {zh ? `完整日终榜 ${n - missing}/${n} 日` : `Complete lists on ${n - missing}/${n} sessions`}
      </span>
    </div>
    <div className="flex items-stretch border-y border-tm-rule bg-tm-bg-2">
    {settled && <div aria-hidden="true" className="flex shrink-0 flex-col justify-between px-2 text-right font-tm-mono tabular-nums text-tm-muted">
      <span>+{limit}</span><span>0</span><span>−{limit}</span>
    </div>}
    <div className="min-w-0 flex-1 cursor-crosshair touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-tm-accent"
      role="slider" tabIndex={0} aria-label={relative ? (zh ? "逐日核对五日差值" : "Inspect five-session gaps by market date")
        : (zh ? "逐日核对五日净收益" : "Inspect five-session net returns by market date")}
      aria-valuemin={1} aria-valuemax={n} aria-valuenow={selected + 1} aria-valuetext={`${day} · ${result}`}
      onPointerMove={inspect}
      onPointerDown={e => {
        e.currentTarget.focus({ preventScroll: true });
        inspect(e);
      }}
      onKeyDown={e => {
        const steps: Record<string, number> = { ArrowLeft: selected - 1, ArrowDown: selected - 1,
          ArrowRight: selected + 1, ArrowUp: selected + 1, PageUp: selected + 5, PageDown: selected - 5,
          Home: 0, End: n - 1 };
        if (Object.hasOwn(steps, e.key)) { e.preventDefault(); select(steps[e.key]); }
      }}>
      <svg aria-hidden="true" className="block h-24 w-full" viewBox={`0 0 ${n * 10} 100`} preserveAspectRatio="none">
        <path d={`M0 50H${n*10}`} stroke="var(--tm-rule-2)" />
        {series.map(({ day: d, row: r, value: g, mark: m }, i) => {
          const h = g == null || !settled ? 0 : Math.abs(g) / scale * 40;
          return <g key={d} transform={`translate(${i * 10},0)`}>
            {selected === i && <rect width="10" height="100" fill="var(--tm-accent)" opacity="0.16" />}
            {!r ? <rect x="2" y="49" width="6" height="2" fill="var(--tm-muted)" /> :
              g != null && !settled ? <path d="M5 44L9 50L5 56L1 50Z" fill="var(--tm-fg-2)" /> :
              g == null ? <rect x="2" y="45" width="6" height="10"
                stroke={m?.status === "immature" ? "none" : "var(--tm-muted)"}
                fill={m?.status === "immature" ? "var(--tm-warn)" : "none"} /> :
              <rect x="1.5" y={g > 0 ? 50 - h : 50} width="7" height={Math.max(h, 1)}
                className={g > 0 ? "fill-tm-pos" : g < 0 ? "fill-tm-neg" : "fill-tm-fg-2"} />}
          </g>;
        })}
      </svg>
    </div>
    </div>
    <div className="flex flex-wrap items-baseline gap-x-3 text-tm-muted">
      <span>{dates[0]} → {dates[n - 1]} · {relative ? unit : "%"}</span>
      <span>{zh ? `━ 缺榜 ${missing} 日` : `━ Missing ${missing}`}</span>
      <span><span className="text-tm-warn">■</span> {zh ? "未到期" : "Pending"}</span>
      <span>□ {zh ? "未计入" : "Excluded"}</span>
      {!settled && values.length > 0 && <span>◆ {zh ? "已配对" : "Matched"}</span>}
    </div>
    <div className="flex flex-wrap items-baseline gap-x-3 font-tm-mono tabular-nums">
      <strong>{day}</strong><span>{result}</span>
      {row && mark && mark.status !== "duplicate" && <span className="text-tm-muted">{zh ? "持有" : "Hold"} {row.entry_date} → {mark.exit_date}</span>}
    </div>
    {selectedFlags.length > 0 && <p className="break-words text-tm-warn">
      {zh ? "5 日涨跌幅达到 30%，请核对复权；仍计入本期：" : "5-session move ≥30% in magnitude. Check adjustments; still included: "}
      {selectedFlags.map(([name, move]) => name + " " + signed(move) + "%").join(" · ")}
    </p>}
    {settled && <div className="flex flex-wrap items-center gap-2">
      {([ [zh ? "最差一期" : "Worst", worst], [zh ? "最好一期" : "Best", best] ] as const).map(([label, value]) =>
        <TmButton key={label} size="xs" variant="secondary" onClick={() => select(series.findIndex(s => s.value === value))}>
          {label} {signed(value)}{relative ? "" : "%"}
        </TmButton>)}
      {flagged.length > 0 && <TmButton size="xs" variant="secondary"
        onClick={() => select(flagged.find(i => i > selected) ?? flagged[0])}>
        {zh ? `核对大幅波动 · ${flagged.length} 期` : `Inspect large moves · ${flagged.length} holds`}
      </TmButton>}
      {sensitive && relative && <span className="text-tm-warn">{zh
        ? "少算一期，平均差就可能变号或归零。"
        : "Omitting one hold can erase or reverse the mean gap."}</span>}
    </div>}
    <p className="text-tm-muted">{!relative ?
      (zh ? "上方为组合盈利，下方为亏损。切换口径保留同一期。" : "Above is a gain, below a loss. Switching preserves the selected hold.") : zh ?
      "按榜单日期排列。上方跑赢，下方落后。悬停或用方向键核对。" :
      "By list date. Above beats SPY, below trails. Hover or use arrow keys."}</p>
  </section>;
}
