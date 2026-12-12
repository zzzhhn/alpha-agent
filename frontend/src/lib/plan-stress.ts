/** Historical shocks applied to specified weights. Not a portfolio return or a drawdown. */
export type Holding = { ticker: string; weight_pct: number };
export type StressHistory = {
  dates: string[];
  moves_pct: Record<string, number[]>;
  gaps: Record<string, { reason: "identity" | "latest" | "not_covered" | "incomplete" | "invalid";
    date?: string; count?: number }>;
  jumps: { ticker: string; date: string; move_pct: number; previous_date: string; previous_close: number; close: number }[];
};
export function parseHoldings(input: string): Holding[] | null {
  const rows: Holding[] = [];
  const seen = new Set<string>();
  for (const line of input.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = line.split(/[,，]/).map(v => v.trim());
    const ticker = cells[0].toUpperCase();
    const weight_pct = Number(cells[1]);
    if (cells.length !== 2 || !/^[A-Z][A-Z0-9.\-]{0,11}$/.test(ticker) || seen.has(ticker)
        || !/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(cells[1]) || !(weight_pct > 0 && weight_pct <= 100)) return null;
    rows.push({ ticker, weight_pct });
    seen.add(ticker);
  }
  return rows.length <= 100 && weightTotal(rows) <= 100.00001 ? rows : null;
}

export const weightTotal = (rows: Holding[]) => rows.reduce((sum, h) => sum + h.weight_pct, 0);
export const stressSymbols = (saved: Holding[], draft: Holding[]) =>
  Array.from(new Set([...saved, ...draft].map(h => h.ticker))).sort();

// A half-edited weight hides the replay without discarding its history.
// Only validated rows from parseHoldings are ever sent to the price endpoint.
export function replayScope(owner: string | undefined, saved: Holding[], input: string) {
  const symbols = input.split(/\r?\n/).map(line => line.split(/[,，]/, 1)[0].trim().toUpperCase()).filter(Boolean);
  return JSON.stringify([owner, Array.from(new Set([...saved.map(h => h.ticker), ...symbols])).sort()]);
}

export function stressScenarios(data: StressHistory, saved: Holding[], draft: Holding[], includeJumps = false) {
  const moves = data.moves_pct;
  const missing = (t: string) => !!data.gaps[t] || !Array.isArray(moves[t]) ||
    moves[t].length !== data.dates.length || !moves[t].every(Number.isFinite);
  if (!draft.length || data.dates.length !== 60 || missing("SPY") ||
    (data.jumps.length > 0 && !includeJumps) || draft.some(h => missing(h.ticker))) return null;
  const savedGap = saved.some(h => missing(h.ticker));
  if (savedGap) saved = [];

  const changed = saved.length > 0 && (saved.length !== draft.length ||
    saved.some(h => draft.find(d => d.ticker === h.ticker)?.weight_pct !== h.weight_pct));
  const impact = (rows: Holding[], i: number) => rows.reduce((sum, h) =>
    sum + moves[h.ticker][i] * h.weight_pct / 100, 0);
  const days = data.dates.map((date, i) => ({
    date, spy: moves.SPY[i], original: impact(saved, i), draft: impact(draft, i),
  }));
  const worst = (by: "spy" | "original" | "draft") =>
    days.reduce((lowest, d, i) => d[by] < days[lowest][by] ? i : lowest, 0);
  const marketLow = worst("spy"), originalLow = changed ? worst("original") : -1, draftLow = worst("draft");
  const keyDates = Array.from(new Set([marketLow, originalLow, draftLow])).filter(i => i >= 0);
  const explain = (rows: Holding[], i: number) => {
    const parts = rows.map(h => ({ ticker: h.ticker, pp: moves[h.ticker][i] * h.weight_pct / 100 }));
    const losses = parts.filter(h => h.pp < 0).sort((a, b) => a.pp - b.pp || a.ticker.localeCompare(b.ticker));
    return { down: losses.length, count: parts.length, losses: losses.slice(0, 3), weight: weightTotal(rows) };
  };
  return { changed, savedGap, scenarios: keyDates.map(i => ({
    ...days[i], marketLow: i === marketLow, originalLow: i === originalLow,
    draftLow: i === draftLow, before: changed ? explain(saved, i) : null, after: explain(draft, i),
  })) };
}
