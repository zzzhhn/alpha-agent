// frontend/src/lib/api/basket_edge.ts
import { apiGet, type ApiGetOptions } from "./client";

// One horizon's long-short basket edge. All metrics are null when the horizon
// is `insufficient` (the daily_signals_fast history is too short for that
// horizon's forward window to have observable exits yet) — the UI shows a
// muted "—" / "数据不足" instead of fabricating a number.
export interface HorizonEdge {
  coverage?: {
    selected_days: number;
    missing_tail_days: number;
    tied_boundary_days: number;
    ranked_stock_days: number;
    ic_observed_stock_days: number;
    ic_days?: number;
    ic_post_cutoff_days?: number;
  } | null;
  // Trading-day horizon: 5 / 20 / 60.
  horizon: number;
  // Mean per-date Spearman rank-IC between composite and forward return.
  // Honest magnitude is small (|IC| typically < 0.1).
  mean_ic: number | null;
  // mean_ic / std(per-date ICs); null when < 2 dates or zero dispersion.
  ic_ir: number | null;
  // Mean per-date forward return of the top-20%-by-composite long sleeve.
  long_mean_return: number | null;
  // Mean per-date forward return of the bottom-20%-by-composite short sleeve.
  // A negative value is favorable for the short sleeve.
  short_mean_return: number | null;
  // Mean per-date long-short quintile spread, as a per-period return (e.g.
  // 0.012 = +1.2%): long_mean_return - short_mean_return. This is not a
  // claim of market-beta neutrality.
  long_short_spread: number | null;
  // Number of trailing dates the aggregation used.
  n_days: number;
  // True when n_days is below the statistical floor (~10): metrics are null.
  insufficient: boolean;
  // Legacy significance fields are intentionally null for overlapping labels.
  ic_t_stat: number | null;
  // Out-of-sample (post frozen-panel-fix, 2026-07-12) split; accrues forward.
  oos_mean_ic?: number | null;
  oos_long_short_spread?: number | null;
  oos_n_days?: number;
  oos_insufficient?: boolean;
  ic_t_gt2: boolean | null;   // |t| > 2.0 conventional significance
  ic_t_gt3: boolean | null;   // |t| > 3.0 Harvey-Liu-Zhu multiple-testing hurdle
}

export interface BasketEdgeResponse {
  as_of: string;
  universe_n: number;
  horizons: HorizonEdge[];
}

export const fetchBasketEdge = (opts?: ApiGetOptions) =>
  apiGet<BasketEdgeResponse>("/api/picks/edge", opts);

// Mutable reconstruction and archived publications are separate experiments.
export interface PublishedCheck {
  basis?: "executable_v1" | "published_long_v1";
  continuous?: {
    rebalanced_net_cum: number;
    spy_hold_net_cum: number;
    rebalanced_max_drawdown: number;
    spy_hold_max_drawdown: number;
  } | null;
  days_evaluated: number; excluded_days: number; top_n: number;
  long_gross_cum: number | null; long_net_cum: number | null; spy_net_cum?: number | null; spy_cum: number | null;
  cost_bps_used: number; first_entry_date: string; last_exit_date: string;
  daily_coverage: Array<{
    snapshot_run_id: number; scheduled_for_date?: string; evaluated: boolean; boundary_tie?: boolean;
    exclusion_reason?: string | null; entry_date: string; exit_date: string;
    five_session?: {
      exit_date: string;
      status: "observed" | "immature" | "invalid_rank" | "duplicate" | "missing_stock" | "missing_spy";
      long_net: number | null; spy_net: number | null;
      review_moves?: Record<string, number> | null;
    } | null;
  }>;
}

export interface PicksScoreboard {
  unscored_coverage?: PublishedCheck["daily_coverage"];
  basis?: "retrospective_v0";
  executable?: PublishedCheck | null;
  executable_status?: "available" | "insufficient_history" | "unavailable" | "not_requested";
  coverage?: {
    selected_dates: string[]; evaluated_dates: string[]; tied_boundary_dates: string[];
    insufficient_breadth_days: number; missing_tail_days: number; matched_spy_days: number;
  } | null;
  days: number;
  top_n: number;
  long_cum: number;
  short_cum: number;
  market_cum: number | null;
  spread_cum: number;
  long_hit_rate: number | null;
  short_hit_rate?: number | null;
  // Compatibility field retained for older API consumers; not rendered by UI.
  base_rate: number | null;
  // 2026-07-12: cost/turnover/SPY/significance (display-only, does not affect ranking)
  spy_cum: number | null;
  mean_daily_turnover: number | null;
  long_net_cum: number | null;
  cost_bps_used: number;
  breakeven_cost_bps: number | null;
  beta: number | null;
  alpha_ann: number | null;
  alpha_t: number | null;
}

export type BasketChecks = PicksScoreboard | {
  top_n?: number; cost_bps_used?: number;
  retrospective_status?: "not_requested"; market_dates?: string[];
  basis: "executable_only"; executable: PublishedCheck | null; executable_status: "available" | "insufficient_history";
  unscored_coverage?: PublishedCheck["daily_coverage"];
};

export const fetchPicksScoreboard = (opts?: ApiGetOptions) =>
  apiGet<BasketChecks | null>("/api/picks/scoreboard?view=published_long&days=63", opts);

export const fetchScoreReconstruction = (opts?: ApiGetOptions) =>
  apiGet<PicksScoreboard | null>("/api/picks/scoreboard?view=reconstruction", opts);
