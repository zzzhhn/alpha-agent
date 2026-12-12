"use client";

import { useEffect, useRef, useState } from "react";
import { expectedUserHeaders } from "@/lib/api/expected-user";
import { apiGet, apiPost, ApiException } from "@/lib/api/client";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmPane } from "@/components/tm/TmPane";
import { TmInput, TmSelect, TmTextarea } from "@/components/tm/TmField";
import { TmButton, TmLinkButton } from "@/components/tm/TmButton";
import { parseHoldings, replayScope, weightTotal, type Holding } from "@/lib/plan-stress";
import { PlanStress } from "./PlanStress";

type Profile = { horizon_months: number; drawdown_review_pct: number; review_frequency: "weekly" | "monthly"; max_position_pct: number; max_sector_pct: number; holdings_as_of: string; holdings: { ticker: string; weight_pct: number }[] };
type Review = { status: string; warnings?: { code: string; subject: string; actual_pct: number; limit_pct: number }[]; unknown_sector_tickers?: string[]; unallocated_pct?: number; holdings_age_days?: number };

export default function InvestmentProfile({ compact = false, embedded = false, owner, onDirty, onSaving }: {
  compact?: boolean; embedded?: boolean; owner?: string;
  onDirty?: (next: boolean) => void; onSaving?: (saving: boolean) => void;
}) {
  const headers = owner ? expectedUserHeaders(owner) : undefined;
  const { locale } = useLocale(); const zh = locale === "zh";
  const [open, setOpen] = useState(false); const [loading, setLoading] = useState(false);
  const [error, setError] = useState(""); const [signin, setSignin] = useState(false);
  const [months, setMonths] = useState(""); const [drawdown, setDrawdown] = useState("");
  const [position, setPosition] = useState(""); const [sector, setSector] = useState("");
  const [frequency, setFrequency] = useState("weekly"); const [holdings, setHoldings] = useState("");
  const [asOf, setAsOf] = useState(""); const [review, setReview] = useState<Review | null>(null);
  const [dirty, setDirty] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [baseline, setBaseline] = useState<Holding[]>([]);
  const draft = parseHoldings(holdings);
  const fail = (e: unknown, reading = false) => {
    setSignin(e instanceof ApiException && e.status === 401);
    if (reading) {
      setError(zh ? "未能读取原计划，已暂停编辑。" : "Could not load the saved plan. Editing is paused.");
      return;
    }
    setError(zh ? "无法读取或保存，请确认登录状态、字段范围和持仓合计不超过 100%。" : "Unable to load or save. Check sign-in, field ranges and total allocation ≤100%.");
  };
  const loadReview = async () => {
    try {
      setReview(await apiGet<Review>("/api/user/investment/review", { headers }));
    } catch {
      setReview(null);
      setError(zh ? "暂时无法读取原计划的集中度检查。" : "Saved plan concentration check unavailable.");
    }
  };
  const populate = (p: Profile | null) => {
    setBaseline(p?.holdings ?? []);
    setMonths(p ? String(p.horizon_months) : ""); setDrawdown(p ? String(p.drawdown_review_pct) : "");
    setPosition(p ? String(p.max_position_pct) : ""); setSector(p ? String(p.max_sector_pct) : "");
    setFrequency(p?.review_frequency ?? "weekly"); setAsOf(p?.holdings_as_of ?? "");
    setHoldings(p?.holdings.map(h => `${h.ticker}, ${h.weight_pct}`).join("\n") ?? "");
    setDirty(false); onDirty?.(false);
  };
  const load = async () => {
    setOpen(true); setLoading(true); setLoaded(false); setError(""); setSignin(false); setReview(null);
    try {
      const { profile } = await apiGet<{ profile: Profile | null }>("/api/user/investment/profile", { headers });
      if (profile === undefined) throw Error("Missing plan response");
      populate(profile);
      setLoaded(true);
      if (profile) await loadReview();
    } catch(e) { fail(e, true); } finally { setLoading(false); }
  };
  const save = async () => {
    if (!loaded || !draft) return;
    setError(""); setLoading(true); onSaving?.(true); setReview(null);
    try {
      const payload: Profile = { horizon_months: Number(months), drawdown_review_pct: Number(drawdown),
        max_position_pct: Number(position), max_sector_pct: Number(sector), review_frequency: frequency === "monthly" ? "monthly" : "weekly",
        holdings_as_of: asOf, holdings: draft };
      const { profile } = await apiPost<{ profile: Profile }, Profile>("/api/user/investment/profile", payload, headers);
      populate(profile);
      await loadReview();
    } catch(e) { fail(e); } finally { setLoading(false); onSaving?.(false); }
  };
  const initialLoad = useRef<typeof load | undefined>(load);
  useEffect(() => {
    if (embedded && initialLoad.current) {
      void initialLoad.current();
      initialLoad.current = undefined;
    }
  }, [embedded]);
  const update = (setter: (v: string) => void) => (v: string) => { setter(v); setDirty(true); onDirty?.(true); setReview(null); };
  const toggle = <TmButton variant="secondary" size={compact ? "sm" : undefined} loading={loading} aria-expanded={open} aria-label={zh ? "查看或收起投资计划" : "View or collapse investment plan"} onClick={() => open ? setOpen(false) : dirty ? setOpen(true) : void load()}>{open ? (zh ? "收起" : "Collapse") : (zh ? "查看与编辑" : "View / edit")}</TmButton>;
  return <TmPane title={embedded ? undefined : zh ? "全局投资约束" : "Global investment constraints"} meta={compact ? toggle : undefined} bodyClassName={embedded ? "gap-4" : compact && !open ? undefined : "gap-3 p-4"}>
    {!compact || open ? <>
    {!embedded ? <>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs text-tm-muted">{zh ? "期限、风险和持仓约束；未填写不影响浏览推荐。" : "Horizon, risk and holdings constraints. Browsing works without a profile."}</p>
      {!compact && !embedded ? toggle : null}
    </div>
    </> : null}
    {open && !loaded && (loading ? <p role="status" className="text-xs text-tm-muted">
      {zh ? "正在读取投资计划…" : "Loading investment plan…"}</p> : <div className="space-y-2">
      <p role="alert" className="text-xs text-tm-warn">{error}</p>
      {signin ? <TmLinkButton href="/signin">{zh ? "登录" : "Sign in"}</TmLinkButton> :
        <TmButton variant="secondary" onClick={() => void load()}>{zh ? "重新读取计划" : "Reload plan"}</TmButton>}
    </div>)}
    {open && loaded ? <>
      <fieldset disabled={loading} className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-tm-rule pb-2 text-xs">
        <strong className="text-tm-accent">{zh ? "组合权重" : "Portfolio weights"}</strong>
        {draft && <span className="font-tm-mono tabular-nums text-tm-muted">
          {zh ? `${draft.length} 只 · 已填 ${Number(weightTotal(draft).toFixed(2))}%` :
            `${draft.length} names · ${Number(weightTotal(draft).toFixed(2))}% entered`}
        </span>}
      </div>
      <TmTextarea label={zh ? "手动填报 · 每行股票代码和总资产占比（%）" : "Enter a ticker and weight (% of total assets) per line"}
        hint={zh ? "例如 AAPL, 5。仅试算不改原计划，不联动模拟仓。" :
          "Example: AAPL, 5. Replays do not save or affect paper accounts."}
        value={holdings} onChange={update(setHoldings)} rows={4} />
      {draft === null ? <p role="alert" className="text-xs text-tm-warn">{zh ?
        "请按「代码，权重」逐行填写，代码不重复，权重大于 0，合计不超过 100%，最多 100 只。" :
        "Use ticker, weight. Up to 100 unique tickers, positive weights, total ≤ 100%."}</p> : null}
      <PlanStress key={replayScope(owner, baseline, holdings)}
        owner={owner} saved={baseline} draft={draft ?? []} zh={zh} />
      <h4 className="border-b border-tm-rule pb-2 text-xs font-semibold text-tm-accent">{zh ? "计划约束" : "Plan limits"}</h4>
      <div className="grid gap-4 md:grid-cols-3">
        <TmInput type="number" label={zh ? "计划持有（月）" : "Horizon (months)"} min={1} max={120} value={months} onChange={update(setMonths)} />
        <TmInput type="number" label={zh ? "触发复查的组合回撤（%）" : "Drawdown review trigger (%)"} min={1} max={80} value={drawdown} onChange={update(setDrawdown)} />
        <TmSelect label={zh ? "计划复查频率" : "Review cadence"} value={frequency} onChange={update(setFrequency)} options={[{value: "weekly", label: zh ? "每周" : "Weekly"}, {value: "monthly", label: zh ? "每月" : "Monthly"}]} />
        <TmInput type="number" label={zh ? "自设单股上限（%）" : "Your position cap (%)"} min={1} max={100} value={position} onChange={update(setPosition)} />
        <TmInput type="number" label={zh ? "自设行业上限（%）" : "Your sector cap (%)"} min={1} max={100} value={sector} onChange={update(setSector)} />
        <TmInput type="date" label={zh ? "持仓数据日期" : "Holdings date"} value={asOf} onChange={update(setAsOf)} />
      </div>
      <p className="text-xs leading-5 text-tm-muted">{zh ? "回撤阈值仅作记录，不监控真实账户，也不会自动下单或止损。" :
        "Drawdown is a planning input only. No account monitoring, automated trades or stops."}</p>
      </fieldset>
      {error ? <p role="alert" className="text-xs text-tm-neg">{error}</p> : null}
      {signin ? <TmLinkButton href="/signin">{zh ? "登录" : "Sign in"}</TmLinkButton> : <TmButton variant="primary" loading={loading} disabled={!dirty || !draft || !months || !drawdown || !position || !sector || !asOf} onClick={() => void save()}>{zh ? "保存并检查组合" : "Save and review portfolio"}</TmButton>}
      {dirty ? <p className="text-xs text-tm-muted">{zh ? "草稿未保存，原计划的集中度检查已隐藏。" : "Draft not saved. Original concentration check hidden."}</p> : null}
      {review?.status === "ready" ? <div className="space-y-2 border-t border-tm-rule pt-3 text-xs">
        <p>{zh ? `持仓填报距今 ${review.holdings_age_days} 天；未分配 ${review.unallocated_pct?.toFixed(1)}%。` : `Holdings entered ${review.holdings_age_days} days ago; ${review.unallocated_pct?.toFixed(1)}% unallocated.`}</p>
        {review.warnings?.length ? review.warnings.map(w => <p key={w.code + w.subject} className="text-tm-warn">{w.subject}：{w.actual_pct.toFixed(1)}% &gt; {w.limit_pct}% · {zh ? (w.code === "position_limit" ? "超过自设单股上限，请复查" : "超过自设行业上限，请复查") : "Above your cap; review required"}</p>) : <p>{zh ? "已知持仓未超过自设集中度上限。这不等于组合安全或应该买入。" : "Known holdings are within your caps. This does not establish safety or a reason to buy."}</p>}
        <p className="text-tm-muted">{zh ? "行业未知或暂不可核验" : "Unknown sector"}：{review.unknown_sector_tickers?.join(", ") || "—"}。{zh ? "不包含 ETF 穿透与持仓相关性分析。" : "ETF look-through and correlation are not included."}</p>
      </div> : null}
    </> : null}
    </> : null}
  </TmPane>;
}
