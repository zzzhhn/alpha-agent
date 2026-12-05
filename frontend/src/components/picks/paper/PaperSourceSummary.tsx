"use client";

import type { TickerAttribution } from "@/lib/api/paper";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";

function money(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

export default function PaperSourceSummary({ rows }: { readonly rows: readonly TickerAttribution[] }) {
  const { locale } = useLocale();
  const groups = (["pick", "manual", "copy", "mixed"] as const).map((source) => {
    const matching = rows.filter((row) => row.source_type === source);
    return {
      source,
      count: matching.length,
      pnl: matching.reduce<number | null>((sum, row) => sum === null || row.unrealized_pnl === null ? null : sum + row.realized_pnl + row.unrealized_pnl, 0),
    };
  });
  const label = {
    pick: t(locale, "sim.workspace.source_pick"),
    manual: t(locale, "sim.workspace.source_manual"),
    copy: locale === "zh" ? "跟单" : "Copy",
    mixed: t(locale, "sim.workspace.source_mixed"),
  } as const;

  return (
    <div className="border-t border-tm-rule">
      <div className="border-b border-tm-rule bg-tm-bg-2 px-3 py-1.5 font-tm-mono text-xs uppercase tracking-wide text-tm-muted">
        {t(locale, "sim.workspace.source_record")}
      </div>
      <div className="grid grid-cols-2 divide-x divide-tm-rule sm:grid-cols-4">
        {groups.map((group) => (
          <div key={group.source} className="px-3 py-2.5">
            <div className="font-tm-mono text-xs uppercase tracking-wide text-tm-muted">{label[group.source]}</div>
            <div className={`mt-1 font-tm-mono text-[16px] font-semibold tabular-nums ${!group.count || !group.pnl ? "text-tm-fg-2" : group.pnl > 0 ? "text-tm-pos" : "text-tm-neg"}`}>{group.count && group.pnl !== null ? money(group.pnl) : "—"}</div>
            <div className="mt-0.5 font-tm-mono text-xs text-tm-muted">{t(locale, "sim.workspace.tracked_tickers")} {group.count}</div>
          </div>
        ))}
      </div>
      {rows.some(row => row.copy_trades !== undefined) ? <p className="border-t border-tm-rule px-3 py-2 font-tm-mono text-xs text-tm-muted">
        {locale === "zh" ? "跟单成交" : "Copy fills"} {rows.reduce((sum, row) => sum + (row.copy_trades ?? 0), 0)}
      </p> : null}
    </div>
  );
}
