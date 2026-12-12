import type { EquityPoint } from "@/lib/api/paper";

export interface NormalizedEquityPoint extends EquityPoint {
  readonly portfolio_index: number | null;
}

function positive(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value > 0;
}

/** Keep the account's full history. Start SPY at the account's index on
 * their first common close, not at 100 on a potentially later date. */
export function normalizePaperCurve(
  series: readonly EquityPoint[],
): readonly NormalizedEquityPoint[] {
  const base = series.find(point => positive(point.portfolio_value))?.portfolio_value;
  if (!base) return [];
  const first = series.findIndex(p => positive(p.portfolio_value) && positive(p.benchmark_index));
  const joint = series[first];
  const scale = joint && positive(joint.portfolio_value) && positive(joint.benchmark_index)
    ? (joint.portfolio_value / base) * 100 / joint.benchmark_index : null;
  return series.map((point, i) => ({
    ...point,
    portfolio_index: point.portfolio_value !== null && Number.isFinite(point.portfolio_value)
      ? (point.portfolio_value / base) * 100
      : null,
    benchmark_index: scale !== null && i >= first && positive(point.benchmark_index)
      ? point.benchmark_index * scale
      : null,
  }));
}

/**
 * A cash-only account has a flat 100 line by construction; plotting it against
 * SPY reads as underperformance that never involved a decision. Only chart
 * once the account has held a position or has an order in flight.
 */
export function shouldChartPaperCurve(account: {
  readonly positions: readonly unknown[];
  readonly pending_orders?: number;
  readonly realized_pnl?: number | null;
} | null): boolean {
  if (!account) return true;
  return account.positions.length > 0 || (account.pending_orders ?? 0) > 0 || (account.realized_pnl ?? 0) !== 0;
}
