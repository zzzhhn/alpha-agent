"use client";

import { useState } from "react";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import { TmPagination } from "@/components/tm/TmPagination";
import { TmTable, TmTableBody, TmTableCell, TmTableFrame, TmTableHead, TmTableHeaderCell, TmTableRow, TmTableRowHeader } from "@/components/tm/TmTable";
import type { PaperBotRun } from "@/lib/api/paper-bot";
import { t, type Locale } from "@/lib/i18n";

type Amount = number | null;
type Point = {
  date: string; actual_pct: Amount; hold_pct: Amount; rule_pct: Amount; spy_pct: Amount;
  cash_pct: Amount; effect_usd: Amount;
};
type Outcome = NonNullable<PaperBotRun["outcome"]>;
type Decision = { date: string; trigger: string; outcome: Outcome; orders: number; fills: number; effect_usd: Amount };
export type Shadow = {
  reason: string | null; start?: string; end?: string; points?: Point[]; decisions?: Decision[];
  rule?: { status: string; basis: string; shares: Amount; cost_usd: Amount };
  fees_usd: Amount; slippage_usd: Amount; fill_count: number;
};

const issues: Record<string, [string, string]> = {
  not_started: ["首个前向窗口从 12 月 18 日收盘起算。等待下一个交易日收盘，不发起交易。", "The forward window starts at the Dec 18 close. Waiting for the next session close."],
  missing_close: ["缺少同一周期的首尾收盘估值，不能计算完整收益。", "Missing opening or final NAV in this account cycle."],
  cohort_changed: ["期间重置过账户，不能把两个周期相连。", "This period crosses an account reset."],
  scope_exceeded: ["记录超过复盘上限，未截取局部结果。", "Too many records. No partial result shown."],
  missing_benchmark: ["SPY 收盘证据不连续，后续基准和相关对照留空。", "SPY close history has a gap. Affected comparisons are withheld."],
  missing_marks: ["缺少可核验的期末价格或持仓凭证，未估算操作贡献。", "Missing closing prices or inventory evidence. No estimated contribution."],
  ledger_mismatch: ["成交或现金对账不符，不能还原原仓。", "Fill or cash reconciliation failed. Hold path unavailable."],
  valuation_mismatch: ["成交确认时间或持仓市值与估值记录不一致，相关日期留空。", "Confirmation or inventory values do not match NAV. Affected dates are blank."],
  incomplete_path: ["中间有收盘缺口，不补齐收益。", "Some intermediate closing observations are unavailable."],
  missing_rule_input: ["缺少期初现金、席位或基准凭证，现金规则不估算。", "Cash, capacity or benchmark inputs were not verified."],
};
const rules: Record<string, [string,string]> = {
  no_slot: ["席位已满或已有 SPY，原仓不变", "Full book or existing SPY. No new allocation."],
  gap_cancelled: ["收盘时不满足预算或交易限制，取消配置", "Closing price outside constraints. Allocation cancelled."],
  below_minimum: ["闲钱不足一股或未达最小调仓比例，原仓不变", "Below share or weight minimum. No allocation."],
};
const fmt = (n: Amount, dollars = false, signed = true) => {
  if (n == null || !Number.isFinite(n)) return "—";
  const abs = Math.abs(n).toLocaleString("en-US", {minimumFractionDigits:2, maximumFractionDigits:2});
  return (n < 0 ? "−" : signed && n > 0 ? "+" : "") + (dollars ? "$" + abs : abs + "%");
};
const tone = (x: Amount) => x == null || x === 0 ? "text-tm-muted" : x > 0 ? "text-tm-pos" : "text-tm-neg";

function label(outcome: Outcome, locale: Locale) {
  if (outcome === "unclassified") return locale === "zh" ? "未核实" : "Unverified";
  if (outcome === "queued" || outcome === "running" || outcome === "skipped" || outcome === "stopped")
    return t(locale, `sim.bot.status.${outcome}`);
  return t(locale, `sim.bot.disposition.${outcome}`);
}

function ComparisonRows({ rows, labels, numericFrom }: {
  rows: string[][]; labels: string[]; numericFrom: number;
}) {
  return <TmTableFrame><TmTable density="compact" caption={labels.join(" / ")}>
    <TmTableHead><TmTableRow>{labels.map((name,i) =>
      <TmTableHeaderCell key={name} textAlign={i < numericFrom ? "left" : "right"}>{name}</TmTableHeaderCell>
    )}</TmTableRow></TmTableHead>
    <TmTableBody>{rows.map(([date,...cells],i) =>
      <TmTableRow key={date + i}>
        <TmTableRowHeader>{date}</TmTableRowHeader>
        {cells.map((cell,j) => <TmTableCell key={j} numeric={j+1 >= numericFrom} textAlign={j+1 < numericFrom ? "left" : "right"}>{cell}</TmTableCell>)}
      </TmTableRow>
    )}</TmTableBody>
  </TmTable></TmTableFrame>;
}

export function BotShadow({data, zh}: { data: Shadow; zh: boolean }) {
  const [tab,setTab] = useState<"daily" | "runs">("daily");
  const [page,setPage] = useState(1);
  const [size,setSize] = useState(5);
  const points = data.points ?? [], end = points.at(-1), all = data.decisions ?? [];
  const locale = zh ? "zh" : "en", language = zh ? 0 : 1;
  const warning = data.reason && (issues[data.reason]?.[language] ?? (zh ? "证据不全，暂不比较。" : "Incomplete evidence."));
  if (!end || !data.rule) return <p role="status" className="text-tm-muted">{warning}</p>;
  const rule = data.rule;
  const failed = all.filter(d=>["model_failure","stage_failure","failed_after_fill"].includes(d.outcome)).length;
  const pg = Math.min(page, Math.max(1, Math.ceil(all.length / size)));
  const decisionRows = [...all].reverse().slice((pg-1)*size,pg*size).map(row => [
    row.date, t(locale, row.trigger === "open_after" ? "sim.bot.open_trigger" : row.trigger === "close_before" ? "sim.bot.close_trigger" : "sim.bot.manual"),
    label(row.outcome,locale), String(row.orders),String(row.fills), fmt(row.effect_usd,true),
  ]);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span>{zh ? "实际比原仓不动" : "Actual vs hold"}</span>
        <strong className={`font-tm-mono text-lg tabular-nums ${tone(end.effect_usd)}`}>{fmt(end.effect_usd,true)}</strong>
        <span className="text-xs text-tm-muted">{data.start} → {data.end} · {zh ? "美股收盘" : "US close"}</span>
      </div>
      <TmToggleGroup ariaLabel={zh ? "对照视图" : "Comparison view"} value={tab} onChange={setTab}
        options={[{value:"daily",label:zh?"逐日路径":"Daily paths"},{value:"runs",label:zh?"逐轮贡献":"By run"}]} />
    </div>
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs text-tm-muted">
      <span className={failed ? "text-tm-warn" : undefined}>{zh ? `技术失败 ${failed} / ${all.length} 轮` : `Technical failures: ${failed} / ${all.length} runs`}</span>
      <span>{zh ? `成交 ${data.fill_count} 笔` : `${data.fill_count} fills`}</span>
      <span>{zh ? "实付手续费" : "Fees"} {fmt(data.fees_usd,true,false)}</span>
      <span>{zh ? "已含滑点" : "Embedded slippage"} {fmt(data.slippage_usd,true,false)}</span>
      {rule.basis === "retrospective" && <span>{zh ? "事后回放 · 未验证期初基准到达时间" : "Retrospective · initial benchmark arrival unverified"}</span>}
    </div>
    {warning && <p role="status" className="text-xs text-tm-warn">{warning}</p>}
    {tab === "daily" ? <ComparisonRows numericFrom={1} labels={zh ?
      ["交易日","实际收益","原仓不动","现金规则","SPY 价格","实际现金占比","实际 − 原仓"] :
      ["Session","Actual","Hold","Cash rule","SPY price","Actual cash","Actual − hold"]}
      rows={points.map(p=>[p.date,fmt(p.actual_pct),fmt(p.hold_pct),fmt(p.rule_pct),fmt(p.spy_pct),fmt(p.cash_pct,false,false),fmt(p.effect_usd,true)])} /> :
      all.length ? <>
        <ComparisonRows numericFrom={3} rows={decisionRows} labels={zh ? ["交易日","唤起","结果","订单","成交","到期末的贡献"] :
          ["Session","Trigger","Outcome","Orders","Fills","Effect at end"]} />
        {all.length > 5 && <TmPagination page={pg} totalItems={all.length} pageSize={size} onPageChange={setPage}
          pageSizeOptions={[5,10,20]} onPageSizeChange={v=>{setSize(v);setPage(1);}}
          labels={{navigation:zh?"运行分页":"Run pages",pageSize:zh?"每页":"Per page",previous:zh?"上一页":"Previous",previousAriaLabel:zh?"上一页运行":"Previous runs",
            next:zh?"下一页":"Next",nextAriaLabel:zh?"下一页运行":"Next runs",page:(n,k)=>n+" / "+k,total:n=>zh?`${n} 轮`:`${n} runs`}} />}
      </> : <p>{zh?"该窗口没有运行记录。":"No recorded runs for this period."}</p>}
    <div className="space-y-1 text-xs leading-5 text-tm-muted">
      {tab === "runs" ? <p>{zh ? "贡献按每轮实际成交持有至窗口末计算，不预测取消该轮后会怎样。失败或未复核显示「—」。" :
        "Marginal fill effects at period end, not a resimulation of later decisions. Missing decisions are not zero returns."}</p> :
        <p>{zh ? "收益均从同一收盘起算。现金规则保留原仓，只用闲钱买一个等权席位的 SPY，按前收盘定股数，次日收盘模拟成交。" :
          "Returns share one start. The cash rule keeps holdings, sizes one SPY slot at the prior close and models a next-close fill."}
          {rule.status === "allocated" ? (zh ? ` 本轮 ${rule.shares} 股，含费用与滑点 ${fmt(rule.cost_usd,true,false)}。` :
            ` ${rule.shares} shares, ${fmt(rule.cost_usd,true,false)} in costs.`) : rules[rule.status] ? " " + rules[rule.status][language] : null}</p>}
      <p>{zh ? "SPY 只计价格，不含分红。影子组合不下单，不计入账户收益；本窗口不足以证明策略有效。" :
        "SPY excludes dividends. Shadow paths never place orders or change NAV. This window cannot establish an edge."}</p>
    </div>
  </div>;
}
