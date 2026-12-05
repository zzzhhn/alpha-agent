import type { EquityPoint } from "./api/paper";

export const PAPER_SLOT_COUNT = 5;

export interface PaperComparisonPoint {
  date: string;
  benchmark: number | null;
  [key: `account_${number}`]: number | null;
}

export function paperComparisonKey(id: number): `account_${number}` {
  return `account_${id}`;
}

const validBase = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;
const validValue = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** All selected books start at the same confirmed mark and end at the same
 * comparable date. Keep intermediate gaps and don't splice SPY series that
 * have different reference bases. */
export function buildPaperComparison(
  curves: readonly { id: number; series: readonly EquityPoint[] }[],
) {
  if (curves.length === 0) return { points: [], benchmarkAvailable: false };
  const books = curves.map(curve => new Map(curve.series.map(point => [point.date, point])));
  const dates = [...new Set(books.flatMap(book => [...book.keys()]))].sort();
  const common = dates.filter(date => books.every(book => validValue(book.get(date)?.portfolio_value)));
  const bases = common.filter(date => books.every(book => validBase(book.get(date)?.portfolio_value)));
  // Use one SPY reference series with a valid starting mark and a later match.
  // Default to account-only history if no such benchmark window exists.
  let benchmark: Map<string, EquityPoint> | undefined;
  let first = bases[0];
  let last = common.at(-1);
  for (const base of bases) {
    const candidates = books.map(book => ({
      book, matches: validBase(book.get(base)?.benchmark_index)
        ? common.filter(date => date >= base && validBase(book.get(date)?.benchmark_index)) : [],
    })).sort((a, b) => b.matches.length - a.matches.length);
    if (candidates[0].matches.length >= 2) {
      benchmark = candidates[0].book;
      first = base;
      last = candidates[0].matches.at(-1);
      break;
    }
  }

  if (!first || !last || first >= last) return { points: [], benchmarkAvailable: false };
  const benchmarkBase = benchmark?.get(first)?.benchmark_index;
  const points: PaperComparisonPoint[] = dates.filter(date => date >= first && date <= last).map(date => {
    const mark = benchmark?.get(date)?.benchmark_index;
    const point: PaperComparisonPoint = {
      date,
      benchmark: validBase(mark) && validBase(benchmarkBase) ? (mark / benchmarkBase) * 100 : null,
    };
    books.forEach((book, index) => {
      const value = book.get(date)?.portfolio_value;
      const base = book.get(first)?.portfolio_value;
      point[paperComparisonKey(curves[index].id)] = validValue(value) && validBase(base) ? (value / base) * 100 : null;
    });
    return point;
  });
  return { points, benchmarkAvailable: !!benchmark };
}
