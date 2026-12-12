import type { ReactNode } from "react";
import type { EquityCurveResponse } from "@/lib/api/paper";
import { useLocale } from "@/components/layout/LocaleProvider";

/** The small trace is a reading aid, never a replacement for the full NAV chart. */
export function NavTrace({ curve, className }: { curve: EquityCurveResponse; className?: string }) {
  const { locale } = useLocale();
  const points = curve.series.slice(-20);
  const values = points.map(p => p.portfolio_value);
  // A missing valuation must not produce a continuous line.
  if (values.length < 3 || !values.every((n): n is number => n !== null && Number.isFinite(n))) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = Math.max(max - min, Math.abs(values[0]) * 0.01);
  if (range === 0) return null;
  const y = (v: number) => 19 - (v - (max + min) / 2) * 28 / range;
  const line = values.map((v, i) => `${i ? "L" : "M"}${2 + i * 172 / (values.length - 1)} ${y(v)}`).join(" ");
  const label = locale === "zh" ? "近期净值" : "Recent NAV";
  const dates = `${points[0].date} → ${points[points.length - 1].date}`;
  return (
    <figure className={className}>
      <figcaption className="flex flex-wrap justify-between gap-x-2 text-xs text-tm-muted">
        <span>{label}</span>
        <span className="font-tm-mono">{points[0].date.slice(5)} → {points[points.length - 1].date.slice(5)}</span>
      </figcaption>
      <svg role="img" aria-label={`${label} · ${dates} · $${values[0].toFixed(2)} → $${values[values.length - 1].toFixed(2)}`}
        viewBox="0 0 178 38" className="h-10 w-full text-tm-accent" preserveAspectRatio="none">
        <path d={`M0 ${y(values[0])}H178`} stroke="var(--tm-rule-2)" strokeDasharray="3 3" />
        <path d={`${line} L174 38 H2 Z`} fill="var(--tm-accent-soft)" />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.6" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        <circle cx="174" cy={y(values[values.length - 1])} r="2.5" fill="currentColor" />
      </svg>
    </figure>
  );
}

export function AccountMetrics({ children, curve }: { children: ReactNode; curve?: EquityCurveResponse | null }) {
  return <div className="account-metrics grid grid-cols-2 gap-y-4 px-1 py-4 sm:grid-cols-4 xl:grid-flow-col xl:auto-cols-fr xl:grid-cols-none">
    {children}
    {curve ? <NavTrace curve={curve} className="hidden min-w-0 border-l border-tm-rule px-4 xl:block" /> : null}
  </div>;
}
