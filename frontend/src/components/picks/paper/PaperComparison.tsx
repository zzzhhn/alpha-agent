"use client";

import { useEffect, useMemo, useState } from "react";
import { CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { TM_CHART_CSS, TM_CHART_SERIES_CSS, TM_CHART_TYPOGRAPHY } from "@/components/charts/chartTokens";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmButton } from "@/components/tm/TmButton";
import { TmCheckbox } from "@/components/tm/TmField";
import { TmPane } from "@/components/tm/TmPane";
import { type EquityCurveResponse, fetchEquityCurve } from "@/lib/api/paper";
import type { PaperAccountSummary } from "@/lib/api/paper-bot";
import { buildPaperComparison, paperComparisonKey, PAPER_SLOT_COUNT } from "@/lib/paper-comparison";

const DASH = [undefined, "7 3", "2 2", "9 3 2 3", "5 2"] as const;
const tick = { fontSize: TM_CHART_TYPOGRAPHY.tick, fill: TM_CHART_CSS.muted, fontFamily: "var(--font-tm-mono)" };

export default function PaperComparison({ userId, accounts, initialId, revision }: {
  readonly userId: string;
  readonly accounts: readonly PaperAccountSummary[];
  readonly initialId: number | undefined;
  readonly revision: number;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [ids, setIds] = useState<readonly number[]>(initialId === undefined ? [] : [initialId]);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{
    requestKey: string;
    curves: { id: number; series: EquityCurveResponse["series"] }[];
    errors: number[];
  } | null>(null);
  const chosen = accounts.filter(account => ids.includes(account.account_id));
  const selectionKey = chosen.map(account => account.account_id).join(",");
  const requestKey = `${selectionKey}/${revision}/${retry}`;

  useEffect(() => {
    if (!selectionKey) return;
    let cancelled = false;
    const activeIds = selectionKey.split(",").map(Number);
    void Promise.allSettled(activeIds.map(async id => ({ id, series: (await fetchEquityCurve(userId, id)).series }))).then(results => {
      if (cancelled) return;
      setResult({
        requestKey,
        curves: results.flatMap(value => value.status === "fulfilled" ? [value.value] : []),
        errors: results.flatMap((value, index) => value.status === "rejected" ? [activeIds[index]] : []),
      });
    });
    return () => { cancelled = true; };
  }, [requestKey, selectionKey, userId]);

  const current = result?.requestKey === requestKey ? result : null;
  const normalized = useMemo(() => current && current.errors.length === 0 ? buildPaperComparison(current.curves) : null, [current]);
  const points = normalized?.points ?? [];
  const gaps = normalized?.points.some(point => Object.entries(point).some(([key, value]) =>
    value === null && (key !== "benchmark" || normalized.benchmarkAvailable)));
  const failed = accounts.filter(account => current?.errors.includes(account.account_id));

  function label(account: PaperAccountSummary) {
    const kindLabel = account.kind === "human" ? (zh ? "人类" : "Human") : (zh ? "机器人" : "Bot");
    return `${kindLabel} ${account.slot ?? ""} · ${account.name}`;
  }

  return <section id="paper-comparison" className="shrink-0">
    <TmPane title={zh ? "账户净值对比" : "Account equity comparison"} meta={`${chosen.length} / ${PAPER_SLOT_COUNT}`}>
      <div className="space-y-3 px-4 py-3">
        <fieldset className="grid grid-cols-1 gap-x-3 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-3">
          <legend className="mb-2 text-xs text-tm-muted">{zh ? "最多选择 5 个账户；共同起点 = 100" : "Choose up to 5 accounts · Common start = 100"}</legend>
          {accounts.map(account => {
            const id = account.account_id;
            const checked = ids.includes(id);
            return <TmCheckbox key={id} label={<span className="[overflow-wrap:anywhere]">{label(account)}</span>} checked={checked}
              disabled={!checked && chosen.length >= PAPER_SLOT_COUNT}
              onChange={next => setIds(active => next ? [...active.filter(value => accounts.some(row => row.account_id === value)), id] : active.filter(value => value !== id))} />;
          })}
        </fieldset>
        {!selectionKey ? <p className="text-xs text-tm-muted">{zh ? "选择账户后查看净值与 SPY。" : "Select accounts to compare equity with SPY."}</p>
          : !current ? <p role="status" className="text-xs text-tm-muted">{zh ? "读取净值记录…" : "Loading equity marks…"}</p>
          : failed.length ? <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-tm-neg">
            <span>{zh ? "无法载入：" : "Unavailable: "}{failed.map(label).join(zh ? "、" : ", ")}</span>
            <TmButton variant="secondary" size="xs" onClick={() => setRetry(value => value + 1)}>{zh ? "重试" : "Retry"}</TmButton>
          </div>
          : points.length < 2 ? <p role="status" className="text-xs text-tm-muted">{zh ? "至少需要两个共同交易日的有效净值，暂不能比较。" : "At least two shared sessions with valid equity marks are needed."}</p>
          : <>
            <div className="h-[280px] min-w-0">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={points} accessibilityLayer>
                  <CartesianGrid strokeDasharray="3 3" stroke={TM_CHART_CSS.grid} />
                  <XAxis dataKey="date" minTickGap={40} tick={tick} />
                  <YAxis domain={["auto", "auto"]} tick={tick} tickFormatter={value => Number(value).toFixed(1)} />
                  <ReferenceLine y={100} stroke={TM_CHART_CSS.gridStrong} />
                  <Tooltip contentStyle={{ background: TM_CHART_CSS.surface, border: `1px solid ${TM_CHART_CSS.grid}`, color: TM_CHART_CSS.foreground, fontSize: TM_CHART_TYPOGRAPHY.tooltip, maxWidth: 240, whiteSpace: "normal", overflowWrap: "anywhere" }}
                    formatter={value => typeof value === "number" ? value.toFixed(2) : "—"} />
                  {chosen.map((account, index) => <Line key={account.account_id} name={label(account)}
                    dataKey={paperComparisonKey(account.account_id)} stroke={TM_CHART_SERIES_CSS[index]}
                    strokeDasharray={DASH[index]} strokeWidth={2} connectNulls={false} dot={false} activeDot={false} isAnimationActive={false} />)}
                  {normalized?.benchmarkAvailable ? <Line dataKey="benchmark" name="SPY" stroke={TM_CHART_CSS.muted} strokeDasharray="3 4" strokeWidth={2}
                    connectNulls={false} dot={false} activeDot={false} isAnimationActive={false} /> : null}
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-tm-fg-2">
              {chosen.map((account, index) => <li key={account.account_id} className="flex min-w-0 items-center gap-1.5">
                <svg width="24" height="2" aria-hidden="true" className="shrink-0"><line x1="0" x2="24" y1="1" y2="1" stroke={TM_CHART_SERIES_CSS[index]} strokeWidth="2" strokeDasharray={DASH[index]} /></svg>
                <span className="break-all">{label(account)}</span>
              </li>)}
              {normalized?.benchmarkAvailable ? <li className="flex items-center gap-1.5">
                <svg width="24" height="2" aria-hidden="true"><line x1="0" x2="24" y1="1" y2="1" stroke={TM_CHART_CSS.muted} strokeWidth="2" strokeDasharray="3 4" /></svg>SPY
              </li> : null}
            </ul>
            <p className="text-xs text-tm-muted">{points[0].date} → {points.at(-1)?.date}
              {!normalized?.benchmarkAvailable ? (zh ? " · 缺少同期 SPY 报价" : " · Matched SPY marks unavailable") : null}
              {gaps ? (zh ? " · 缺失估值处留空" : " · Missing marks are shown as gaps") : null}</p>
          </>}
      </div>
    </TmPane>
  </section>;
}
