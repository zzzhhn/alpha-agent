import { TmTooltip } from "@/components/tm/TmTooltip";

const TIERS = ["BUY", "OW", "HOLD", "UW", "SELL"] as const;

/** A cross-section in board order. All bands are categorical, never a return series. */
export function RatingRibbon({ ratings, zh }: { ratings: readonly string[]; zh: boolean }) {
  if (ratings.length < 5 || ratings.length > 50) return null;
  const counts = new Map<string, number>();
  for (const tier of ratings) counts.set(tier, (counts.get(tier) ?? 0) + 1);
  const labels = TIERS.filter(tier => counts.has(tier)).map(tier => `${tier} ${counts.get(tier)}`);
  const other = ratings.length - TIERS.reduce((n, tier) => n + (counts.get(tier) ?? 0), 0);
  if (other) labels.push(`${zh ? "其他" : "Other"} ${other}`);
  const summary = labels.join(" · ");
  const note = zh ? "按当前列表顺序，每格一只股票。颜色和格高表示评级，不是价格走势。"
    : "One tick per stock, in list order. Color and height encode rating, not price history.";
  return (
    <TmTooltip ariaLabel={summary} content={`${summary}\n${note}`} width={300} placement="bottom">
      <svg width={ratings.length * 3.5} height="18" className="cursor-help" aria-hidden>
        {ratings.map((tier, i) => {
          const long = tier === "BUY" || tier === "OW";
          const short = tier === "SELL" || tier === "UW";
          const height = tier === "BUY" || tier === "SELL" ? 16 : long || short ? 10 : 4;
          return <rect key={i} x={i * 3.5} y={(18 - height) / 2} width="2.5" height={height}
            fill={long ? "var(--tm-pos)" : short ? "var(--tm-neg)" : "var(--tm-muted)"} />;
        })}
      </svg>
    </TmTooltip>
  );
}
