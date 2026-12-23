"use client";

import { useState } from "react";
import type { components } from "../../../api-types.gen";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import { Delta, gap, percent, StudyTable } from "./StudyTable";

type Schema = components["schemas"];
export type RankStudy = Schema["Top50Study"];
type Period = Schema["RankPeriod"];
type Scenario = Schema["RankScenario"];
type Page = "baskets" | "robustness" | "dates";
const labels: Record<Schema["RankMetric"]["name"], [string, string]> = {
  top50: ["前 50 名", "Top 50"], next50: ["第 51 至 100 名", "Ranks 51–100"],
  ten: ["前 10 名", "Top 10"], rest: ["第 11 至 50 名", "Ranks 11–50"],
  first: ["正向首选", "First positive"], eight: ["正向前 8", "First 8 positive"],
  spy: ["SPY", "SPY"], cash: ["持币", "Cash"],
};
const tests: Record<Scenario["name"], [string, string]> = {
  base: ["全部可比", "All matched"], disjoint: ["不重叠", "Non-overlapping"],
  double_cost: ["成本翻倍", "Double costs"], delay: ["延后一天入场", "One session later"],
  omit_leader: ["去掉高频首选日", "Omit modal pick dates"],
};
const top = (s: Scenario) => s.metrics.find(m => m.name === "top50")!;
const ratio = (count: number, n: number) => n ? count + " / " + n : "—";

function Baskets({ base, zh }: { base: Scenario; zh: boolean }) {
  const max = Math.max(0, ...base.metrics.map(m => Math.abs(m.vs_spy_pp ?? 0)));
  const t = top(base);
  return <div className="space-y-2">
    <StudyTable zh={zh} title={zh ? "战术日终榜五日净收益" : "Published tactical lists · five-session net returns"}
      headers={zh ? ["等权组合", "期数", "平均净收益", "相对 SPY", "跑赢 SPY", "盈利期数", "中位收益", "最差一期"]
        : ["Equal weight", "N", "Mean net", "vs SPY", "Beat SPY", "Profitable", "Median", "Worst"]}
      rows={base.metrics.map(m => [labels[m.name][zh ? 0 : 1], m.n, <Delta key="mean" pp={false} n={m.mean_pct}/>,
        <Delta key="gap" n={m.vs_spy_pp} scale={max}/>, m.name === "spy" ? "—" : ratio(m.beat_spy, m.n),
        m.name === "cash" ? "—" : ratio(m.beat_cash, m.n), percent(m.median_pct), percent(m.worst_pct)])}/>
    <p>{zh ? "前 50 名跑赢时平均领先 " : "Top 50 mean gap on wins "}<Delta n={t.mean_win_pp}/>
      {zh ? "，落后时平均差值 " : " · on losses "}<Delta n={t.mean_loss_pp}/>
      {zh ? "，差值中位数 " : " · median gap "}<Delta n={t.median_vs_spy_pp}/></p>
    <p className="text-tm-muted">{zh ? "正向指 BUY 或 OW，按原排名取前 1 或前 8。前 50 则保留所有评级。任一成分缺价，整篮不计，绝不递补。"
      : "Positive means BUY or OW, in published order. The full Top 50 retains all tiers. A missing constituent excludes its basket without backfilling."}</p>
  </div>;
}

function Stress({ period, zh }: { period: Period; zh: boolean }) {
  const max = Math.max(0, ...period.scenarios.map(s => Math.abs(top(s).vs_spy_pp ?? 0)));
  return <div className="space-y-2">
    <StudyTable zh={zh} title={zh ? "排名敏感性" : "Ranking sensitivity"}
      headers={zh ? ["条件", "期数", "前 50 净收益", "前 50 比 SPY", "比 51 至 100 名", "排名配对数", "正向首选比 SPY"]
        : ["Test", "N", "Top 50 net", "Top 50 vs SPY", "vs 51–100", "Rank pairs", "First vs SPY"]}
      rows={period.scenarios.map(s => [tests[s.name][zh ? 0 : 1], top(s).n, percent(top(s).mean_pct),
        <Delta key="spy" n={top(s).vs_spy_pp} scale={max}/>, <Delta key="next" n={s.top_vs_next_pp}/>, s.ranked_n,
        <Delta key="first" n={s.metrics.find(m => m.name === "first")?.vs_spy_pp}/>])}/>
    {period.most_frequent && <p>{zh ? "到期窗口有 " + period.leader_count + " 只不同的正向首选。" + period.most_frequent + " 成为正向首选共 " + period.frequency + " 次，末行去掉这些日期。"
      : period.leader_count + " distinct first positive picks in mature windows. The last row omits all " + period.frequency + " dates led by " + period.most_frequent + "."}</p>}
    {period.delay_gain_bps != null && <p>
      {zh ? "只看两种入场日都能核对的 " + period.delay_pairs + " 份榜单，延后一天相对 SPY 平均变化 " : "Same " + period.delay_pairs + " lists · change vs SPY after a one-session delay "}
      <strong className="font-tm-mono text-tm-fg">{period.delay_gain_bps > 0 ? "+" : ""}{period.delay_gain_bps.toFixed(2)} bp</strong>
      {zh ? "，其中 " + period.delay_wins + " 期改善。1 bp 为 0.01 个百分点。" : " · " + period.delay_wins + " improved. 1 bp = 0.01 pp."}
    </p>}
    <p className="text-tm-muted">{zh ? "不重叠组先按日历排期，再核对价格。延后组仍持有五日，可比日期可能改变。成本翻倍也适用于 SPY。"
      : "Non-overlap is scheduled before checking prices. Delayed entries still hold five sessions and may have different eligible dates. Double costs apply to SPY too."}</p>
  </div>;
}

function Dates({ period, zh }: { period: Period; zh: boolean }) {
  return <StudyTable zh={zh} title={zh ? "逐期核对" : "Window details"} paginate numericFrom={5}
    headers={zh ? ["榜单日期", "状态", "买入日", "退出日", "正向首选", "前 50", "SPY", "前 50 比 SPY", "51 至 100 名"]
      : ["List date", "Status", "Entry", "Exit", "First positive", "Top 50", "SPY", "vs SPY", "51–100"]}
    rows={period.windows.map(w => [w.day,
      w.status === "pending" ? (zh ? "待到期" : "Pending") : w.status === "no_price" ? (zh ? "缺价" : "Missing")
        : w.disjoint ? (zh ? "不重叠" : "Non-overlap") : (zh ? "重叠" : "Overlapping"),
      w.entry, w.exit, w.leader ?? "—", percent(w.top50), percent(w.spy),
      <Delta key="spread" n={gap(w.top50, w.spy)}/>, percent(w.next50)])}/>;
}

export default function Top50Study({ data, zh }: { data: RankStudy; zh: boolean }) {
  const [index, setIndex] = useState(() => Math.max(0, data.periods.findIndex(p => p.windows.some(w => w.status === "scored"))));
  const [page, setPage] = useState<Page>("baskets");
  const period = data.periods[index];
  if (!period) return <p role="status">{zh ? "近 63 个交易日没有可核对的完整战术榜。" : "No comparable tactical Top 50 in the last 63 sessions."}</p>;
  const base = period.scenarios.find(s => s.name === "base")!;
  const primary = top(base), disjoint = period.scenarios.find(s => s.name === "disjoint");
  const pending = period.windows.filter(w => w.status === "pending").length;
  const missing = period.windows.filter(w => w.status === "no_price").length;
  const signChange = period.scenarios.some(s => (top(s).vs_spy_pp ?? 0) * (primary.vs_spy_pp ?? 0) < 0);
  const scope = (forward: boolean) => forward ? (zh ? "前向观察" : "Forward") : (zh ? "历史回放" : "Replay");
  return <div className="min-w-0 space-y-3 text-xs leading-5 text-tm-fg-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        {data.periods.length > 1 ? <TmToggleGroup value={String(index)} onChange={v => setIndex(Number(v))}
          ariaLabel={zh ? "样本区间" : "Sample period"} options={data.periods.map((p,k) => ({value:String(k),label:scope(p.forward)}))}/>
          : <span>{scope(period.forward)}</span>}
        <span>{period.windows.at(-1)?.day} → {period.windows[0]?.day} · {zh ? "榜单日期" : "Signal dates"}</span>
      </div>
      <TmToggleGroup value={page} onChange={setPage} ariaLabel={zh ? "Top 50 检验视图" : "Top 50 view"}
        options={[{value:"baskets", label:zh ? "分层表现" : "Baskets"}, {value:"robustness", label:zh ? "稳健性" : "Sensitivity"},
          {value:"dates", label:zh ? "逐期" : "Dates"}]}/>
    </div>
    <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 border-y border-tm-rule py-2" role="status">
      <span>{zh ? "前 50 比 SPY " : "Top 50 vs SPY "}<strong className="text-lg"><Delta n={primary.vs_spy_pp}/></strong> · {ratio(primary.beat_spy, primary.n)} {zh ? "跑赢" : "wins"}</span>
      <span>{zh ? "比第 51 至 100 名 " : "vs ranks 51–100 "}<strong className="text-lg"><Delta n={base.top_vs_next_pp}/></strong> · {ratio(base.top_beat_next, base.ranked_n)} {zh ? "跑赢" : "wins"}</span>
      <span>{zh ? "前 10 比第 11 至 50 名 " : "Top 10 vs 11–50 "}<Delta n={base.ten_vs_rest_pp}/></span>
    </div>
    <p className="text-tm-muted">{zh ? "完整榜 " : "Lists "}{period.windows.length} · {zh ? "可比 " : "Matched "}{primary.n} · {zh ? "不重叠 " : "Non-overlapping "}{disjoint ? top(disjoint).n : "—"} · {zh ? "待到期 " : "Pending "}{pending} · {zh ? "缺价 " : "Missing "}{missing}
      {signChange && <span className="text-tm-warn"> · {zh ? "改变检验条件后，相对 SPY 的方向会翻转。" : "The sign vs SPY changes in sensitivity tests."}</span>}</p>
    {!primary.n && page !== "dates" ? <p>{zh ? "还没有完整的五日价格配对。逐期页列出复查日期。" : "No complete five-session pairs yet. See Dates for endpoints."}</p>
      : page === "dates" ? <Dates key={index} period={period} zh={zh}/> : page === "robustness" ? <Stress period={period} zh={zh}/> : <Baskets base={base} zh={zh}/>}
    <div className="text-tm-muted">
      <p>{zh ? "美东次日 10 点可见的战术日终榜，次日收盘等权买入，五个交易日后收盘卖出。股票与 SPY 单边均计 10 bp 手续费和 5 bp 滑点。pp 为百分点。窗口可重叠，不代表账户收益。"
        : "Tactical lists visible by 10am ET next session. Equal weights at that close, exit five sessions later. Stocks and SPY include 10 bp fees and 5 bp slippage each way. pp = percentage points. Overlapping windows are not portfolio returns."}
        {period.forward ? (zh ? "前向只用逐日首次留存的涨跌幅，缺一天就不计。" : " Forward labels require every first-observed daily return.")
          : (zh ? "历史日线可修订。" : " Historical prices may change.")}</p>
      <p>{data.start} → {data.last_close} · {zh ? "全部区间共 " : "All periods · "}{data.cuts} {zh ? "个入场日，无可核实的按时榜单 " : "entry dates · no verifiable timely list "}{data.no_publication} · {zh ? "异版本 " : "Other policy "}{data.other_policy} · {zh ? "榜单不全 " : "Incomplete "}{data.incomplete}</p>
    </div>
  </div>;
}
