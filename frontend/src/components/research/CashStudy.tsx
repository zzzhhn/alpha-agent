"use client";

import { useId, useState } from "react";
import type { components } from "../../../api-types.gen";
import { TmDisclosureButton } from "@/components/tm/TmButton";
import { TmSelectMenu } from "@/components/tm/TmSelectMenu";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import { Delta, dollars, gap, percent, StudyTable, tone } from "./StudyTable";

type Schema = components["schemas"];
export type SeatStudy = Schema["SeatStudy"];
type Row = Schema["SeatObservation"];
type Group = Schema["SeatGroup"];
type Metric = Schema["SeatMetric"];
type Horizon = "1" | "3" | "5";
type Unit = "pnl_usd" | "net_pct";
type View = "cash" | "model" | "expiry";
type Copy = [string, string];

const methods: Record<Metric["arm"], Copy> = {
  cash: ["持币", "Cash"], first: ["机械买首选", "Buy first"], spy: ["同额 SPY", "Same-budget SPY"],
  supported: ["证据达标才买", "Evidence gate"], empty_only: ["仅空仓买首选", "First if flat"],
  timing: ["模型选时＋首选", "Model timing + first"], model: ["模型选时与选股", "Model timing & pick"],
};
const decisions: Record<Row["decision"], Copy> = {
  opened: ["买入", "Bought"], hold: ["原仓不动", "Held"], cash: ["主动持币", "Kept cash"],
  unchanged: ["不调整", "No change"], failed: ["技术失败", "Failed"], unfilled: ["成交未核实", "Unverified fill"],
  sell_only: ["只卖未买", "Sales only"], other: ["调整原仓", "Existing positions"],
  incomplete: ["复核不全", "Partial review"], insufficient: ["证据不足", "Low evidence"],
  outside_menu: ["候选外买入", "Outside menu"], unavailable: ["无有效决定", "No valid decision"],
  running: ["运行中", "In progress"], awaiting_close: ["待收盘核对", "Reconcile at close"],
};
const blocks: Record<Row["status"], Copy> = {
  ready: ["可配置", "Available"], full: ["无空位", "Full book"], open_orders: ["有未决订单", "Open orders"],
  missing_mark: ["持仓缺报价", "Stale holdings"], no_budget: ["预算不足", "No budget"],
  no_research: ["研究不可用", "No usable research"], no_candidate: ["无合格候选", "No candidate"],
  outside_session: ["时段不符", "Off session"], missing_input: ["缺少输入", "Missing input"],
};
const receipts: Record<Schema["ExpiryCheck"]["resolution"], Copy> = {
  no_support: ["无正向支持，退出", "No support · sold"], no_update: ["无新证据，退出", "No update · sold"],
  model_exit: ["有依据，模型退出", "Supported · model sold"], unconfirmed: ["未确认续持", "Unconfirmed renewal"],
  renewed: ["续持", "Renewed"], deferred: ["暂缓", "Deferred"], unfilled: ["未核实成交", "Unverified fill"],
  awaiting_close: ["待收盘核对", "Reconcile at close"],
};
const missing = {
  pending: ["待到期", "Pending"], cancelled: ["超限取消", "Size cancelled"],
  no_price: ["缺价", "Missing"], incompatible: ["口径冲突", "Incompatible"],
};

const slot = (o: Row, zh: boolean) => o.trigger === "open_after" ? (zh ? "早盘" : "AM") : (zh ? "盘末" : "PM");
const version = (o: Row) => o.prompt?.match(/(?:^|-)v\d+/)?.[0].replace("-", "") || o.prompt || "?";
const stamp = (o: Row, zh: boolean) => [o.model ?? "?", version(o), "C" + o.config_version, slot(o, zh)].join(" · ");
function trace(o: Row, ticker: string | null, h: Horizon) {
  return o.tickets.find(t => t.ticker === ticker)?.results[h];
}
function ticketLabel(o: Row, ticker: string | null, h: Horizon, unit: Unit, zh: boolean) {
  const r = trace(o, ticker, h);
  if (!r) return "—";
  if (r.status !== "scored") return missing[r.status][zh ? 0 : 1];
  return unit === "pnl_usd" ? dollars(r.pnl_usd, true) : percent(r.net_pct);
}
export function modelNet(o: Row, h: Horizon, unit: Unit = "net_pct") {
  if (!o.model || !o.prompt || !o.first || trace(o, o.first, h)?.status !== "scored") return null;
  if (o.decision === "opened") {
    const selected = trace(o, o.chosen, h);
    return selected?.status === "scored" ? selected[unit] ?? null : null;
  }
  return ["hold", "cash", "unchanged"].includes(o.decision) ? 0 : null;
}

function OpportunityReasons({ rows, zh }: { rows: Row[]; zh: boolean }) {
  const counts = new Map<Row["decision"], number>();
  for (const o of rows) if (o.first) counts.set(o.decision, (counts.get(o.decision) ?? 0) + 1);
  if (!counts.size) return null;
  return <div className="flex flex-wrap gap-x-3 gap-y-1">
    <span className="text-tm-muted">{zh ? "可买时的决定" : "When eligible"}</span>
    {Object.entries(decisions).map(([key, label]) => {
      const count = counts.get(key as Row["decision"]);
      return count ? <span key={key} className={key === "failed" ? "text-tm-warn" : ""}>
        {label[zh ? 0 : 1]} <b className="font-tm-mono tabular-nums">{count}</b>
      </span> : null;
    })}
  </div>;
}

export function defaultGroup(data: SeatStudy, h: Horizon = "5"): number {
  // Prefer the newest group with pairs for this horizon, then mechanical evidence.
  // Never rank groups by returns. The latest plan stays visible above the selector.
  const index = data.groups.findIndex(g => g.horizons[h].paired_n > 0);
  if (index >= 0) return index;
  return Math.max(0, data.groups.findIndex(g => g.horizons[h].cash_n > 0));
}

function Comparisons({ rows, group, h, model, zh }: {
  rows: Row[]; group: Group; h: Horizon; model: boolean; zh: boolean;
}) {
  const c = group.horizons[h], metrics = model ? c.paired : c.cash;
  const n = model ? c.paired_n : c.cash_n;
  const scale = Math.max(0, ...metrics.map(m => Math.abs(m.vs_first_pp ?? 0)));
  const first = metrics.find(m => m.arm === "first");
  const value = model ? metrics.find(m => m.arm === "model")?.vs_first_pp : first?.net_pct;
  const head = zh ? ["路径", "组数", "平均净收益", "比机械首选", "最差回撤", "平均换手", "平均成本"]
    : ["Path", "N", "Mean net", "vs first", "Worst drawdown", "Mean turnover", "Mean cost"];
  const failed = rows.filter(o => o.decision === "failed").length;
  const unpriced = c.opportunities - c.pending - c.cancelled - c.cash_n;
  return <div className="space-y-2">
    <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1" role="status">
      <span className="text-sm text-tm-fg">{model ? (zh ? "模型比机械首选" : "Model vs first") : (zh ? "机械首选比持币" : "First vs cash")}</span>
      <strong className="text-lg"><Delta n={value} /></strong>
      <span>{zh ? "可比" : "Matched"} {n} / {c.opportunities}</span>
      {n > 0 && <span>{zh ? "按日历不重叠 " : "Scheduled non-overlap "}{model ? c.disjoint_paired_n : c.disjoint_cash_n}</span>}
      {model && n > 0 && <span>{zh ? "分歧 " + c.disagreements + " 次，模型胜 " + c.better + "，负 " + c.worse
        : c.disagreements + " disagreements · model wins " + c.better + ", losses " + c.worse}</span>}
    </div>
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-tm-muted">
      <span>{rows.length} {zh ? "轮" : "runs"} · {c.opportunities} {zh ? "次可买首选" : "opportunities"}</span>
      <span>{zh ? "待到期 " : "Pending "}{c.pending} · {zh ? "超限取消 " : "Cancelled "}{c.cancelled} · {zh ? "缺价或口径冲突 " : "Missing or incompatible "}{unpriced}</span>
      <span className={failed ? "text-tm-warn" : ""}>{zh ? "技术失败 " : "Failed "}{failed}</span>
      <span>{zh ? "有规则结果但无法对照模型 " : "Rule scored, model not paired "}{c.cash_n - c.paired_n}</span>
    </div>
    {n > 0 ? <StudyTable title={model ? (zh ? "模型与规则配对" : "Paired decisions") : (zh ? "现金去向" : "Cash alternatives")}
      zh={zh} headers={head} rows={metrics.map(m => [methods[m.arm][zh ? 0 : 1], m.n,
        <Delta key="return" n={m.net_pct} pp={false}/>, <Delta key="delta" n={m.vs_first_pp} scale={scale}/>,
        percent(m.worst_drawdown_pct), percent(m.mean_turnover_pct, "%", false), dollars(m.mean_cost_usd)])} />
      : <p className="border-y border-tm-rule py-2 text-tm-fg-2">{c.opportunities === 0
        ? (zh ? "这组没有可买的空位或候选。可在逐轮记录里查看原因。" : "No eligible seat or pick. See the run log for reasons.")
        : c.pending === c.opportunities
        ? (zh ? "这组还未到期。最早复查日 " : "No mature labels yet. First review ") + rows.filter(o => o.first).at(-1)?.due[h]
        : model ? (zh ? "没有可核实的模型配对。失败、只卖、复核不全与未成交都不算主动持币。" : "No verified pairs. Failures, sales only, partial reviews and unfilled orders do not count as cash decisions.")
        : (zh ? "没有完整的五日或所选区间价格，或建仓超限。" : "No complete price path within the seat limit.")}</p>}
    {model && n > 0 && !c.disagreements && <p className="text-tm-fg-2">{zh ? "本组模型和首选做了相同选择，无法据此判断模型是否有增量。" : "The model matched the rule. These decisions cannot establish added value."}</p>}
    {model && <p className="text-tm-muted">{zh ? "只比较同轮可核实的决定。模型选时沿用它是否新开仓，再买机械首选。选股路径按记录的首笔新买标的等额重算。未单独询问否决意见。"
      : "Same verified decisions only. Timing buys the first pick when the model opened a new name. The model path re-sizes its recorded first new buy. No separate veto was requested."}</p>}
  </div>;
}

function RunLog({ rows, h, zh }: { rows: Row[]; h: Horizon; zh: boolean }) {
  const [open, setOpen] = useState(false);
  const [unit, setUnit] = useState<Unit>("pnl_usd");
  const id = useId(), i = zh ? 0 : 1;
  const title = zh ? "逐轮记录" : "Run log";
  return <div>
    <TmDisclosureButton label={title} meta={zh ? "股数、预算、分歧和复查日" : "Size, budget, decisions and dates"}
      expanded={open} aria-controls={id} onClick={() => setOpen(!open)} />
    <div hidden={!open} id={id}>{open && <>
      <div className="flex flex-wrap items-center gap-3 py-2">
        <TmToggleGroup value={unit} onChange={setUnit} ariaLabel={zh ? "逐轮计价单位" : "Run log units"} options={[
          {value:"pnl_usd", label:zh ? "美元" : "USD"}, {value:"net_pct", label:zh ? "收益率" : "Return"},
        ]}/>
        <span className="text-tm-muted">{zh ? "首选和 SPY 均相对持币。模型差额只算这笔预算，不是账户盈亏。"
          : "First and SPY vs cash. Model difference is for this budget only, not account P&L."}</span>
      </div>
      <StudyTable zh={zh} title={title} paginate numericFrom={3}
      headers={zh ? ["日期", "模型决定", "机械首选", "模型比首选", "首选比持币", "同额 SPY", "一席预算", "达标标的", "复查日"]
        : ["Session", "Decision", "First pick", "Model vs first", "First net", "SPY", "Budget", "Gated pick", "Review"]}
      rows={rows.map(o => {
        const pick = o.tickets.find(t => t.ticker === o.first);
        const diff = gap(modelNet(o, h, unit), trace(o, o.first, h)?.[unit]);
        const kept = !o.chosen && diff != null && Math.abs(diff) >= .005;
        const note = !kept ? "" : diff > 0 ? (zh ? "避开亏损 " : "Avoided ") : (zh ? "错过收益 " : "Missed ");
        return [o.day, decisions[o.decision][i] + (o.chosen ? " " + o.chosen : ""),
          pick ? pick.ticker + " × " + pick.shares : blocks[o.status][i],
          <span key="diff" className={tone(diff)}>{note}{unit === "pnl_usd" ? dollars(diff, true) : percent(diff, " pp")}</span>,
          ticketLabel(o, o.first, h, unit, zh), ticketLabel(o, "SPY", h, unit, zh), dollars(o.budget_usd),
          o.supported ?? (o.first ? (zh ? "持币" : "Cash") : "—"), o.first || o.tickets.length ? o.due[h] : "—"];
      })} /></>}</div>
  </div>;
}

function Reviews({ data, h, zh }: { data: SeatStudy; h: Horizon; zh: boolean }) {
  const [filter, setFilter] = useState<"all" | "conflict">("all");
  const all = data.observations.flatMap(o => o.expiries.map(check => ({ o, check })));
  const conflicts = all.filter(r => r.check.resolution === "model_exit");
  const entries = filter === "all" ? all : conflicts;
  if (!all.length) return <p>{zh ? "当前周期没有五日到期复核。" : "No five-session reviews in this cycle."}</p>;
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-3">
      <TmToggleGroup ariaLabel={zh ? "退出原因" : "Exit reason"} value={filter} onChange={setFilter} options={[
        {value:"all", label:(zh ? "全部 " : "All ") + all.length},
        {value:"conflict", label:(zh ? "模型与续持规则分歧 " : "Model exits vs renew ") + conflicts.length},
      ]}/>
      <span>{zh ? "近 20 个交易日，保留原批次与版本" : "Last 20 sessions · original cohorts and versions"}</span>
    </div>
    {entries.length ? <StudyTable key={filter} zh={zh} paginate numericFrom={4} title={zh ? "到期复核" : "Expiry reviews"}
      headers={zh ? ["日期", "持仓", "简单规则", "复核结果", "卖出比续持", "复查日", "模型与时段"]
        : ["Session", "Holding", "Rule", "Recorded review", "Exit vs keep", "Review", "Model and slot"]}
      rows={entries.map(({o, check: e}) => {
        const value = e.exit_vs_keep_usd[h];
        const rule = e.rule === "exit" ? (zh ? "退出" : "Exit") : e.rule === "renew" ? (zh ? "续持" : "Renew") : (zh ? "暂缓" : "Defer");
        const sold = !["renewed", "deferred", "unfilled", "awaiting_close"].includes(e.resolution);
        return [o.day, e.ticker + (e.inherited ? (zh ? " · 继承" : " · copied") : ""), rule, receipts[e.resolution][zh ? 0 : 1],
          !sold ? "—" : value != null ? <span key="usd" className={tone(value)}>{dollars(value, true)}</span> :
            o.due[h] > data.last_close ? (zh ? "待到期" : "Pending") : (zh ? "缺凭证" : "No receipt"),
          sold ? o.due[h] : "—", stamp(o, zh)];
      })} /> : <p>{zh ? "没有确认的主动退出分歧。" : "No verified discretionary exits."}</p>}
    <p className="text-tm-muted">{zh ? "简单规则在有正向支持和新增证据时续持，资料不全则暂缓。差额用模拟卖出净回款减去原股数的复查日市值，要求逐日原始价格凭证。继承批次、规则退出和模型选择分别列示。"
      : "The rule renews on positive support plus new evidence and defers incomplete reviews. Differences use net sale proceeds less the original position marked at review, with continuous raw-price receipts. Copied lots and mechanical exits are marked separately."}</p>
  </div>;
}

export default function CashStudy({ data, zh }: { data: SeatStudy; zh: boolean }) {
  const [view, setView] = useState<View>("cash");
  const [h, setH] = useState<Horizon>("5");
  const [manualGroup, setManualGroup] = useState<number | null>(null);
  const selected = manualGroup ?? defaultGroup(data, h);
  const latest = data.observations[0], group = data.groups[selected];
  if (!latest || !group) return <p role="status">{zh ? "近 20 个交易日内，这个账户还没有定时决策。" : "No scheduled decisions in this account over the last 20 sessions."}</p>;
  const rows = group.indices.map(i => data.observations[i]);
  const active = rows[0], first = latest.tickets.find(t => t.ticker === latest.first);
  const i = zh ? 0 : 1;
  const anyCandidate = data.observations.filter(o => o.first).length;
  const failures = data.observations.filter(o => o.decision === "failed").length;
  const alwaysFull = data.observations.every(o => o.status === "full");
  return <div className="min-w-0 space-y-3 text-xs leading-5 text-tm-fg-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <TmToggleGroup value={view} onChange={setView} ariaLabel={zh ? "影子实验" : "Shadow study"} options={[
        {value:"cash",label:zh ? "现金去向" : "Cash"}, {value:"model",label:zh ? "模型增量" : "Model"},
        {value:"expiry",label:zh ? "到期退出" : "Expiry"}]}/>
      <TmToggleGroup value={h} onChange={setH} ariaLabel={zh ? "收盘后持有期" : "Holding period"}
        options={(["1", "3", "5"] as const).map(value => ({ value, label:value + (zh ? " 日" : "D") }))}/>
    </div>
    <div className="space-y-1 border-y border-tm-rule py-2">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span>{zh ? "最近一轮 " : "Latest "}{latest.day} · {slot(latest, zh)}</span>
        <span>{zh ? "可用 " : "Available "}<strong className="font-tm-mono text-sm text-tm-fg">{dollars(latest.available_usd)}</strong></span>
        <span>{zh ? "空位 " : "Free slots "}{latest.free_slots ?? "—"}</span>
        {first ? <><span>{zh ? "一席预算 " : "One seat "}{dollars(latest.budget_usd)}</span>
          <span>{zh ? "首选 " : "First "}{first.ticker} × {first.shares} @ {dollars(first.reference)}</span>
          <span>{zh ? "证据门槛 " : "Evidence gate "}{latest.supported ?? (zh ? "留现" : "Cash")} · {zh ? "首选样本 " : "First N "}{first.samples ?? "—"}</span></>
          : <strong>{blocks[latest.status][i]}</strong>}
        <span>{zh ? "模型 " : "Model "}{decisions[latest.decision][i]} {latest.chosen}</span>
      </div>
      <p className="text-tm-muted">{data.start} → {data.through} · {zh ? "定时运行 " : "Scheduled "}{data.observations.length} · {zh ? "可买首选 " : "Opportunities "}{anyCandidate} · {zh ? "技术失败 " : "Failures "}{failures} · {zh ? "仅模拟，不会下单" : "Shadow only · no orders"}</p>
      <OpportunityReasons rows={data.observations} zh={zh} />
    </div>
    {view === "expiry" ? <Reviews data={data} zh={zh} h={h}/> : alwaysFull ?
      <p role="status">{zh ? "每次定时决策前都已满仓，没有可用于新开仓的空位。要查看已有持仓的买卖影响，请展开下方的「换手归因」。"
        : "All slots were occupied before every scheduled decision. See Turnover attribution below for changes to existing holdings."}</p> : <>
      <div className="flex flex-wrap items-center gap-2">
        <TmSelectMenu value={String(selected)} ariaLabel={zh ? "模型版本和时段" : "Model version and slot"}
          onChange={key => setManualGroup(Number(key))} size="sm" className="max-w-full" menuMinWidth={260}
          options={data.groups.map((g, k) => {
            const o = data.observations[g.indices[0]], comparison = g.horizons[h];
            return { value: String(k), label: stamp(o, zh), meta: [o.forward ? (zh ? "前向" : "Forward") : (zh ? "历史" : "Replay"),
              o.day, (zh ? "规则 " : "Rule ") + comparison.cash_n, (zh ? "配对 " : "Paired ") + comparison.paired_n].join(" · ") };
          })}/>
        <span>{active.forward ? (zh ? "前向观察" : "Forward") : (zh ? "历史回放" : "Replay")} · {rows.at(-1)?.day} → {active.day}</span>
        {selected !== 0 && <span className="text-tm-muted">{zh ? "最新一组在菜单顶部" : "Latest group is first in menu"}</span>}
      </div>
      <Comparisons rows={rows} group={group} h={h} model={view === "model"} zh={zh}/>
      <RunLog key={selected} rows={rows} h={h} zh={zh}/>
      <div className="text-tm-muted">
        <p>{zh ? "单席预算等额比较。决策时定整股，收盘模拟买入，计双边费率和滑点。净收益按预算算，pp 为百分点。不重叠样本先排期再核对，不能累加成账户收益。未计模型账单。"
          : "Equal seat budgets. Fixed whole shares, close entry and two-way costs. Net on budget. pp = percentage points. Non-overlap dates fixed before scoring. Do not compound. Model bill excluded."}</p>
        <p>{zh ? "证据门槛取首个历史样本至少 10 组、扣费后估计下界为正的候选，否则持币。股票按首发收盘标签测算，SPY 用账户原始收盘。"
          : "The gate takes the first pick with at least 10 historical samples and a positive lower bound after costs, otherwise cash. First-published stock closes vs raw account SPY closes."}
          {rows.some(o => o.spy_source === "reconstructed") && (zh ? " 部分 SPY 股数按历史前收盘重建。" : " Some SPY sizes use reconstructed prior closes.")}</p>
      </div>
    </>}
  </div>;
}
