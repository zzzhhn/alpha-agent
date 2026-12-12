"use client";

// Published tactical lists answer the primary question. Reconstructed scores
// and cross-sectional diagnostics are a separate, opt-in research tool.
import { useEffect, useId, useState } from "react";

import {
  fetchBasketEdge,
  fetchPicksScoreboard, fetchScoreReconstruction,
  type BasketEdgeResponse,
  type HorizonEdge,
  type PicksScoreboard,
  type BasketChecks,
} from "@/lib/api/basket_edge";
import PublishedIntervals from "@/components/charts/PublishedIntervals";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import { HoverTip } from "@/components/ui/HoverTip";
import { TmDisclosureButton } from "@/components/tm/TmButton";
import { TmDisclosurePanel } from "@/components/tm/TmDisclosurePanel";
import {
  TmTable, TmTableBody, TmTableCell, TmTableFrame, TmTableHead,
  TmTableHeaderCell, TmTableRow, TmTableRowHeader,
} from "@/components/tm/TmTable";

function fmtPct(v: number | null): string {
  if (v === null) return "—";
  const pct = v * 100;
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

function fmtIc(v: number | null): string {
  if (v === null) return "—";
  return `${v >= 0 ? "+" : ""}${v.toFixed(3)}`;
}

function spreadToneClass(v: number | null): string {
  if (v === null) return "text-tm-muted";
  if (v > 0) return "text-tm-pos";
  if (v < 0) return "text-tm-neg";
  return "text-tm-fg";
}

function sleeveToneClass(v: number | null, side: "long" | "short"): string {
  if (v === null) return "text-tm-muted";
  const favorable = side === "long" ? v > 0 : v < 0;
  if (favorable) return "text-tm-pos";
  if (v !== 0) return "text-tm-neg";
  return "text-tm-fg";
}

function HorizonCell({ h }: { h: HorizonEdge }) {
  const { locale } = useLocale();
  const insufficientLabel = t(locale, "edge.insufficient");
  const tip = t(locale, "edge.horizon_tip")
    .replace("{h}", String(h.horizon))
    .replace("{n}", String(h.n_days));
  return (
    <HoverTip content={tip} placement="bottom" width={286}>
      <div className="flex min-w-0 cursor-help flex-col gap-0.5 sm:min-w-[104px]">
        <span className="font-tm-mono text-xs uppercase tracking-wide text-tm-muted">
          {h.horizon}d · n={h.n_days}
        </span>
        {h.insufficient ? (
          <span className="font-tm-mono text-xs text-tm-muted">
            {insufficientLabel}
          </span>
        ) : (
          <>
            <span
              className={`font-tm-mono text-sm font-semibold tabular-nums ${spreadToneClass(
                h.long_short_spread,
              )}`}
            >
              {t(locale, "edge.spread_label")} {fmtPct(h.long_short_spread)}
            </span>
            <span className="font-tm-mono text-xs tabular-nums">
              <span className={sleeveToneClass(h.long_mean_return, "long")}>
                {t(locale, "edge.long_label")} {fmtPct(h.long_mean_return)}
              </span>
              <span className="mx-1 text-tm-muted">·</span>
              <span className={sleeveToneClass(h.short_mean_return, "short")}>
                {t(locale, "edge.short_label")} {fmtPct(h.short_mean_return)}
              </span>
            </span>
            <span className="font-tm-mono text-xs tabular-nums text-tm-muted">
              {t(locale, "edge.ic_label")} {fmtIc(h.mean_ic)}
            </span>
          </>
        )}
      </div>
    </HoverTip>
  );
}

// Secondary, mutable score reconstruction. Kept apart from archived publications.
function ScoreboardCells({ sb }: { sb: PicksScoreboard }) {
  const { locale } = useLocale();
  const items: Array<{ label: string; value: string; tone: string }> = [
    {
      label: t(locale, "edge.sb_long").replace("{n}", String(sb.top_n)),
      value: fmtPct(sb.long_cum),
      tone: spreadToneClass(sb.long_cum),
    },
    {
      label: t(locale, "edge.sb_short").replace("{n}", String(sb.top_n)),
      value: fmtPct(sb.short_cum),
      tone: sleeveToneClass(sb.short_cum, "short"),
    },
    {
      label: t(locale, "edge.sb_market"),
      value: fmtPct(sb.market_cum),
      tone: "text-tm-fg-2",
    },
    {
      label: t(locale, "edge.sb_spread"),
      value: fmtPct(sb.spread_cum),
      tone: spreadToneClass(sb.spread_cum),
    },
  ];
  const shortHitRate = sb.short_hit_rate ?? null;
  if (sb.long_hit_rate !== null || shortHitRate !== null) {
    items.push({
      label: `${t(locale, "edge.sb_long_hit")} / ${t(locale, "edge.sb_short_hit")}`,
      value: `${sb.long_hit_rate === null ? "—" : `${Math.round(sb.long_hit_rate * 100)}%`} / ${shortHitRate === null ? "—" : `${Math.round(shortHitRate * 100)}%`}`,
      tone: "text-tm-fg-2",
    });
  }
  return (
    <HoverTip
      content={t(locale, "edge.sb_tip").replace("{d}", String(sb.days))}
      placement="bottom"
      width={272}
    >
      <div className="flex cursor-help flex-wrap items-center gap-x-4 gap-y-1 border-l border-tm-rule pl-4">
        <span className="font-tm-mono text-xs uppercase tracking-wide text-tm-muted">
          {t(locale, "edge.sb_title").replace("{d}", String(sb.days))}
        </span>
        {items.map((it) => (
          <span key={it.label} className="flex items-baseline gap-1">
            <span className="font-tm-mono text-xs text-tm-muted">{it.label}</span>
            <span className={`font-tm-mono text-[12px] font-semibold tabular-nums ${it.tone}`}>
              {it.value}
            </span>
          </span>
        ))}
      </div>
    </HoverTip>
  );
}

const dropReasons: Record<string, [string, string]> = {
  duplicate_interval: ["重复区间", "Duplicate window"],
  invalid_snapshot: ["快照异常", "Invalid snapshot"],
  immature_interval: ["未到收盘", "Not mature"],
  empty_basket: ["名单不全", "Incomplete ranks"],
  incomplete_basket: ["名单不全", "Incomplete ranks"],
  missing_basket_prices: ["个股缺价", "Missing stock prices"],
  missing_spy_prices: ["SPY 缺价", "Missing SPY"],
};

export function HorizonSamples({ horizons, zh }: { horizons: HorizonEdge[]; zh: boolean }) {
  if (!horizons.some(h => h.coverage)) return null;
  const columns = zh ? ["持有期", "有效日 / 选定日", "头尾缺价日", "边界同分日", "IC 有效日", "已知价格 / 排名股日"] :
    ["Horizon", "Usable / selected days", "Missing tail days", "Cutoff tie days", "Valid IC days", "Observed / ranked stock-days"];
  return <TmTableFrame>
    <TmTable density="compact" caption={zh ? "按交易日核对样本覆盖" : "Coverage by trading horizon"}>
      <TmTableHead><TmTableRow>{columns.map((label, i) =>
        <TmTableHeaderCell key={label} textAlign={i ? "right" : "left"}>{label}</TmTableHeaderCell>)}</TmTableRow></TmTableHead>
      <TmTableBody>{horizons.map(({ horizon, n_days, coverage: c }) => c ? <TmTableRow key={horizon}>
        <TmTableRowHeader>{horizon}{zh ? " 日" : "d"}</TmTableRowHeader>
        <TmTableCell numeric textAlign="right">{n_days} / {c.selected_days}</TmTableCell>
        <TmTableCell numeric textAlign="right">{c.missing_tail_days}</TmTableCell>
        <TmTableCell numeric textAlign="right">{c.tied_boundary_days}</TmTableCell>
        <TmTableCell numeric textAlign="right">{c.ic_days ?? "—"}</TmTableCell>
        <TmTableCell numeric textAlign="right">{c.ic_observed_stock_days.toLocaleString("en-US")} / {c.ranked_stock_days.toLocaleString("en-US")}</TmTableCell>
      </TmTableRow> : null)}</TmTableBody>
    </TmTable>
  </TmTableFrame>;
}

function FiveSessionResult({ sb, zh }: { sb: BasketChecks; zh: boolean }) {
  const coverage = sb.executable?.daily_coverage ?? sb.unscored_coverage ?? [];
  const marks = coverage.flatMap(c => c.five_session ? [{ ...c.five_session, entry: c.entry_date }] : []);
  if (!marks.length) return null;
  const pairs = marks.flatMap(m => m.status === "observed" && m.long_net != null && m.spy_net != null
    ? [{ entry: m.entry, exit: m.exit_date, top: m.long_net, spy: m.spy_net, gap: m.long_net - m.spy_net }] : [])
    .sort((a, b) => a.entry.localeCompare(b.entry));
  const n = pairs.length;
  const pending = marks.filter(m => m.status === "immature").length;
  const gaps = marks.filter(m => m.status === "missing_stock" || m.status === "missing_spy").length;
  const other = marks.length - n - pending - gaps;
  const k = sb.executable?.top_n ?? sb.top_n;
  const fee = sb.executable?.cost_bps_used ?? sb.cost_bps_used;
  const gapText = (v: number) => `${v > 0 ? "+" : ""}${(v * 100).toFixed(2)}${zh ? " 个百分点" : " pp"}`;
  const stats = (field: "top" | "spy" | "gap") => {
    const values = pairs.map(p => p[field]).sort((a, b) => a - b);
    return [values.reduce((a, b) => a + b, 0) / n, (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2];
  };
  const formats = [["top", zh ? `前 ${k} 名` : `Top ${k}`], ["spy", "SPY"], ["gap", zh ? "同期差值" : "Paired gap"]] as const;
  return <section className="min-w-0 space-y-2 text-xs leading-5">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <strong>{zh ? `战术做多前 ${k} 名 · 每期持有 5 个交易日` : `Tactical long Top ${k} · 5-session holds`}</strong>
      <span className="font-tm-mono text-tm-muted">{zh ? "有效" : "Matched"} {n}/{marks.length}</span>
    </div>
    {n >= 3 ? <TmTableFrame>
      <TmTable density="compact" caption={zh ? "同窗扣费后五日收益" : "Matched five-session net returns"}>
        <TmTableHead><TmTableRow>
          <TmTableHeaderCell>{zh ? "每期净收益" : "Net per hold"}</TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right">{zh ? "均值" : "Mean"}</TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right">{zh ? "中位数" : "Median"}</TmTableHeaderCell>
        </TmTableRow></TmTableHead>
        <TmTableBody>{formats.map(([field, label]) => <TmTableRow key={field}>
          <TmTableRowHeader>{label}</TmTableRowHeader>
          {stats(field).map((value, i) => <TmTableCell key={i} numeric textAlign="right" className={field === "gap" ? spreadToneClass(value) : ""}>
            {field === "gap" ? gapText(value) : fmtPct(value)}
          </TmTableCell>)}
        </TmTableRow>)}</TmTableBody>
      </TmTable>
    </TmTableFrame> : <p className="text-tm-warn">{zh ? "不足 3 期，暂不计表现。" : "Fewer than 3 complete observations."}</p>}
    <p className="font-tm-mono text-tm-muted">{[
      n > 0 && `${pairs[0].entry} → ${pairs[n - 1].exit}`,
      pending && (zh ? `未到期 ${pending}` : `${pending} pending`),
      gaps && (zh ? `缺价 ${gaps}` : `${gaps} missing prices`),
      other && (zh ? `重复或名单不全 ${other}` : `${other} duplicate or incomplete`),
    ].filter(Boolean).join(" · ")}</p>
    <p className="text-tm-muted">{zh ?
      `按库内收盘价回看，复权版本未核验。发布后下一交易日收盘等权买入。双方买卖各扣 ${fee} bp，不计滑点。差值逐期计算，各期重叠，不累乘。` :
      `Stored closes; adjustment versions unverified. Equal weight at the next session close. Both pay ${fee} bp each way, no slippage. Gaps are paired before summarizing. Overlapping holds are not compounded.`}</p>
  </section>;
}

export function PublishedResult({ sb, zh }: { sb: BasketChecks | null; zh: boolean }) {
  const rows = sb?.executable?.daily_coverage ?? sb?.unscored_coverage ?? [];
  const dates = sb?.basis === "executable_only" ? sb.market_dates : null;
  if (sb && (sb.basis !== "executable_only" || sb.executable && sb.executable.basis !== "published_long_v1")) {
    return <p role="status" className="text-xs text-tm-warn">{zh ? "未取得独立做多样本，请稍后重试。" : "Independent long-only history unavailable."}</p>;
  }
  const withChart = !!dates?.length && rows.some(c => c.five_session);
  return <div className="space-y-3">
    {sb && <div className={withChart ? "grid items-start gap-4 xl:grid-cols-2 xl:gap-6" : ""}>
      <FiveSessionResult sb={sb} zh={zh} />
      {withChart && <PublishedIntervals dates={dates} rows={rows} zh={zh} />}
    </div>}
    {!rows.length && dates?.length ? <p className="text-xs text-tm-warn">
      {zh ? `近 ${dates.length} 个交易日没有可核对的完整日终榜。` : `No complete close lists over the last ${dates.length} sessions.`}
    </p> : <DailyComparison sb={sb} zh={zh} />}
  </div>;
}

function DailyComparison({ sb, zh }: { sb: BasketChecks | null; zh: boolean }) {
  const check = sb?.executable;
  const coverage = check?.daily_coverage ?? sb?.unscored_coverage ?? [];
  const dropped = new Map<string, number>();
  for (const row of coverage) {
    if (row.evaluated) continue;
    const label = dropReasons[row.exclusion_reason ?? ""]?.[zh ? 0 : 1] ?? (zh ? "其他" : "Other");
    dropped.set(label, (dropped.get(label) ?? 0) + 1);
  }
  const reasons = Array.from(dropped, ([reason, total]) => reason + " " + total);
  if (!check && coverage.length) return <p className="text-xs leading-5 text-tm-warn">
    {zh ? "逐日调仓完整区间不足 3 段，暂不计收益" : "Fewer than 3 full intervals; returns withheld"} · {coverage.filter(row => row.evaluated).length}/{coverage.length}
    {reasons.length ? " · " + reasons.join(" · ") : null}
  </p>;
  if (check?.continuous && check.spy_net_cum == null) return <p className="text-xs text-tm-muted">
    {zh ? "当前快照缺少同口径成本对照，暂不比较。" : "No matched cost basis for this snapshot."}
  </p>;
  if (!check) {
    const failed = sb?.executable_status === "unavailable";
    return <p className="text-xs text-tm-muted">{failed ?
      (zh ? "已发布快照暂不可用，请稍后重试。" : "Published snapshots unavailable. Try again later.") :
      (zh ? "发布后对照待积累：需至少 3 段独立、完整的收盘区间。" : "Waiting for at least 3 complete, distinct close-to-close intervals.")}</p>;
  }
  const { daily_coverage: rows, days_evaluated: n, excluded_days: excluded, cost_bps_used: cost } = check;
  const ties = rows.filter(r => r.evaluated && r.boundary_tie).length;
  const live = check.continuous;
  if (!live) return <p className="border-t border-tm-rule pt-2 text-xs leading-5 text-tm-muted">
    <strong>{zh ? "每日调仓" : "Daily rebalance"}</strong> · {zh
      ? `有 ${n} 段可核对，但收盘路径不连续，不计算累计净值与回撤。`
      : `${n} observed intervals. Gaps prevent a continuous return or drawdown.`}
    {reasons.length ? " · " + reasons.join(" · ") : null}
  </p>;
  const comparison = [
    [zh ? `前 ${check.top_n} 名 · 等权调仓` : `Top ${check.top_n} · rebalance`, live.rebalanced_net_cum, live.rebalanced_max_drawdown],
    [zh ? "SPY · 买入持有" : "SPY · buy and hold", live.spy_hold_net_cum, live.spy_hold_max_drawdown],
  ] as const;
  return <section className="min-w-0 space-y-2 text-xs leading-5">
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
      <strong>{zh ? "战术做多 · 每日调仓" : "Tactical long · daily rebalance"}</strong>
      <span className="font-tm-mono text-tm-muted">{zh ? `纳入 ${n}/${n + excluded} 段` : `${n}/${n + excluded} intervals`}</span>
    </div>
    <TmTableFrame>
      <TmTable density="compact" caption={zh ? "连续调仓与买入持有" : "Rebalance vs buy and hold"}>
        <TmTableHead><TmTableRow>
          <TmTableHeaderCell>{zh ? "同窗策略" : "Matched strategy"}</TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right">{zh ? "净收益" : "Net return"}</TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right">{zh ? "收盘最大回撤" : "Close drawdown"}</TmTableHeaderCell>
        </TmTableRow></TmTableHead>
        <TmTableBody>{comparison.map(([name, net, drawdown]) => <TmTableRow key={name}>
          <TmTableRowHeader>{name}</TmTableRowHeader>
          <TmTableCell numeric textAlign="right" className={spreadToneClass(net)}>{fmtPct(net)}</TmTableCell>
          <TmTableCell numeric textAlign="right">{fmtPct(drawdown)}</TmTableCell>
        </TmTableRow>)}</TmTableBody>
      </TmTable>
    </TmTableFrame>
    <p className="font-tm-mono text-tm-muted">
      {[`${check.first_entry_date} → ${check.last_exit_date}`, ...reasons, ...(ties ?
        [zh ? `${ties} 段入选边界同分` : `${ties} rank ties at cutoffs`] : [])].join(" · ")}
    </p>
    <p className="text-xs leading-5 text-tm-muted">{zh ?
      `按收盘调到等权，原持仓只交易差额。基准只买卖一次。双方按成交额单边扣 ${cost} bp，可持碎股，不计滑点。每段全卖再买：前 ${check.top_n} 名 ${fmtPct(check.long_net_cum)}，SPY ${fmtPct(check.spy_net_cum ?? null)}。` :
      `Equal weights at the close, trading differences only. SPY buys and sells once. Both allow fractional shares, ${cost} bp per side, no slippage. Daily full round trips: Top ${check.top_n} ${fmtPct(check.long_net_cum)} vs SPY ${fmtPct(check.spy_net_cum ?? null)}.`}</p>
  </section>;
}

export default function BasketEdgeStrip() {
  const { locale } = useLocale();
  const [data, setData] = useState<BasketEdgeResponse | null>(null);
  const [sb, setSb] = useState<BasketChecks | null | "loading" | "failed">("loading");
  const [details, setDetails] = useState(false);
  const detailsId = useId();
  const zh = locale === "zh";
  const [history, setHistory] = useState<PicksScoreboard | null | "failed">();
  const legacy = history && history !== "failed" ? history : null;
  const h5 = data?.horizons.find(h => h.horizon === 5);
  const [requested, setRequested] = useState(0);
  const [failed, setFailed] = useState(false);

  // Keep the expensive research read off both the page and the primary comparison.
  useEffect(() => {
    let cancelled = false;
    fetchPicksScoreboard()
      .then(res => { if (!cancelled) setSb(res); })
      .catch(() => { if (!cancelled) setSb("failed"); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    fetchScoreReconstruction()
      .then(res => { if (!cancelled) setHistory(res); })
      .catch(() => { if (!cancelled) setHistory("failed"); });
    fetchBasketEdge()
      .then(res => { if (!cancelled) setData(res); })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [requested]);

  return (
    <div className="space-y-3 border-b border-tm-rule px-4 py-3 sm:px-5">
      {sb === "loading" || sb === "failed" ? <p role="status" className="text-xs text-tm-muted">
        {sb === "loading" ? (zh ? "正在核对发布窗口…" : "Matching published intervals…")
          : (zh ? "快照对照暂不可用，收起后可重试。" : "Snapshots unavailable. Close and reopen to retry.")}
      </p> : <PublishedResult sb={sb} zh={zh} />}
      <TmDisclosureButton label={zh ? "查看排名诊断" : "Ranking diagnostics"}
        meta={zh ? "历史重建 · 5 / 20 / 60 日样本" : "Reconstruction · 5 / 20 / 60d samples"}
        expanded={details} aria-controls={detailsId} onClick={() => {
          setDetails(!details);
          if (!details && (!requested || failed || history === "failed")) {
            setFailed(false); setHistory(undefined); setRequested(v => v + 1);
          }
        }} />
      <TmDisclosurePanel id={detailsId} open={details}>
        <div className="space-y-3 py-2 text-xs leading-5 text-tm-muted">
          {history === undefined ? <p role="status">{t(locale, "edge.loading")}</p> : !legacy &&
            <p role="status">{history === "failed" ?
              (zh ? "历史重建暂不可用，已发布快照独立核算。" : "Reconstruction unavailable. Published snapshots are checked separately.") :
              (zh ? "历史重建样本不足。" : "Not enough reconstructed samples.")}</p>}
          {legacy ? <>
            <ScoreboardCells sb={legacy} />
            {legacy.coverage ? <p className="font-tm-mono">
              {zh ? `结算 ${legacy.days}/${legacy.coverage.selected_dates.length} 日 · 头尾缺价 ${legacy.coverage.missing_tail_days} · 样本不足 ${legacy.coverage.insufficient_breadth_days} · 边界同分 ${legacy.coverage.tied_boundary_dates.length}` :
                `Settled ${legacy.days}/${legacy.coverage.selected_dates.length} · Missing tails ${legacy.coverage.missing_tail_days} · Too few assets ${legacy.coverage.insufficient_breadth_days} · Boundary ties ${legacy.coverage.tied_boundary_dates.length}`}
            </p> : null}
            <p>{zh ? `按留存分数重建，非当时可成交记录。平均换名比例 ${fmtPct(legacy.mean_daily_turnover)}，不等于成交额换手率。` :
              `Stored scores, not fills. Mean name turnover ${fmtPct(legacy.mean_daily_turnover)} is not traded notional.`}</p>
          </> : null}
          <div className="grid items-start gap-3 border-t border-tm-rule pt-3 sm:grid-cols-4">
            <span className="text-tm-fg">{t(locale, "edge.title")}</span>
            {failed ? <span role="status" className="col-span-full text-tm-warn">{zh ? "分组统计暂不可用，收起后可重试。" : "Horizon data unavailable. Reopen to retry."}</span> :
              !data ? <span role="status">{t(locale, "edge.loading")}</span> :
                data.horizons.map(h => <HorizonCell key={h.horizon} h={h} />)}
          </div>
          {data && <><p>{t(locale, "edge.tip")}</p><HorizonSamples horizons={data.horizons} zh={zh} /></>}
          {h5 ? <p>{zh ? "5 日排名相关性" : "5d rank correlation"} · ICIR {fmtIc(h5.ic_ir)} · {zh ? "冻结日后" : "Post-cutoff"} IC {h5.oos_insufficient ? "—" : fmtIc(h5.oos_mean_ic ?? null)} (n={h5.coverage?.ic_post_cutoff_days ?? "—"})</p> : null}
        </div>
      </TmDisclosurePanel>
    </div>
  );
}
