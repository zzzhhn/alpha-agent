"use client";

import { ArrowRight } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { stockReturnHref } from "./stock-navigation";
import { useTimezonePreference } from "@/hooks/useTimezonePreference";
import { formatZonedDateTime } from "@/lib/format-datetime";
import type {
  ChartEvent,
  GexInfo,
  OhlcvBar,
  RatingCard,
} from "@/lib/api/picks";
import type { SignalHealthEntry } from "@/lib/api/signal_health";
import type { Locale } from "@/lib/i18n";
import LetterGradeRibbon from "./LetterGradeRibbon";
import PersonaPanel from "./PersonaPanel";
import { useWatchlist } from "@/hooks/useWatchlist";
import WatchlistStar from "@/components/ui/WatchlistStar";
import { t } from "@/lib/i18n";
import { useLocale } from "@/components/layout/LocaleProvider";
import RatingBadge, { type CalibrationBasis } from "./RatingBadge";
import { useEffect, useState } from "react";
import { fetchEvolutionCalibration } from "@/lib/api/evolution";
import ActionBox from "./ActionBox";
import CompanyProfile from "./CompanyProfile";
import LeanThesis from "./LeanThesis";
import RichThesis from "./RichThesis";
import InvestmentNotebook from "@/components/picks/InvestmentNotebook";
import AttributionRadar from "./AttributionRadar";
import AttributionTable from "./AttributionTable";
import PriceChart from "./PriceChart";
import FundamentalsBlock from "./FundamentalsBlock";
import CatalystsBlock from "./CatalystsBlock";
import MarketContextWidget from "./MarketContextWidget";
import SourcesBlock from "./SourcesBlock";
import { useWeightsOverride } from "@/hooks/useWeightsOverride";
import { applyWeightsToCard } from "@/lib/weights-override";
import { TmScreen } from "@/components/tm/TmPane";
import { TmLinkButton } from "@/components/tm/TmButton";
import { WorkbenchHeader, type WorkbenchStatus } from "@/components/workbench/WorkbenchHeader";

export function stockDataStatus(partial: boolean, stale: boolean, locale: Locale): WorkbenchStatus {
  return {
    label: locale === "zh" ? "数据状态" : "Data status",
    value: stale ? (locale === "zh" ? "需刷新" : "STALE")
      : partial ? (locale === "zh" ? "部分（仅日线）" : "Partial (daily only)")
        : (locale === "zh" ? "最新" : "CURRENT"),
    tone: stale || partial ? "warning" : "positive",
  };
}

export default function StockCardLayout({
  card,
  stale,
  healthMap,
  bars,
  chartEvents,
}: {
  card: RatingCard;
  stale: boolean;
  // Forwarded down to AttributionTable so the per-page client fetch of
  // /api/_health/signals is eliminated. Empty object when the upstream
  // RSC fetch failed (table degrades gracefully to "-" cells).
  healthMap: Record<string, SignalHealthEntry>;
  // Pre-fetched on the RSC, passed to PriceChart so the chart paints
  // on first hydration tick rather than after a second client fetch.
  // Empty bars = upstream fetch failed; PriceChart shows the empty state.
  bars: OhlcvBar[];
  chartEvents: ChartEvent[];
}) {
  const { isWatched } = useWatchlist();
  const { timeZone } = useTimezonePreference();
  // Basis of the calibrated value shown in RatingBadge: the APPLIED map's
  // sample size, number of output levels and fit date. Public, low-frequency.
  const [calibration, setCalibration] = useState<CalibrationBasis | null>(null);
  useEffect(() => {
    let alive = true;
    fetchEvolutionCalibration()
      .then((value) => {
        if (!alive) return;
        const active = value.active ?? (value.applied ? { as_of: value.as_of ?? "", n_pairs: value.n_pairs, levels: value.levels ?? null } : null);
        setCalibration(active ? { nPairs: active.n_pairs, levels: active.levels, asOf: active.as_of || null } : null);
      })
      .catch(() => { if (alive) setCalibration(null); });
    return () => { alive = false; };
  }, []);
  const watched = isWatched(card.ticker);
  const { locale } = useLocale();
  const returnHref = stockReturnHref(useSearchParams());
  const returnLabel = returnHref === "/alerts"
    ? (locale === "zh" ? "返回警报" : "Back to alerts")
    : (locale === "zh" ? "返回今日推荐" : "Back to picks");
  // Personal weight override (settings → WeightsEditor): recompute the header
  // rating + composite from the saved weights. null = no override = backend
  // canonical card untouched. confidence/agreement are weight-independent so
  // they stay from the original card.
  const weights = useWeightsOverride();
  const shownCard = weights ? applyWeightsToCard(card, weights) : card;
  const composite =
    typeof shownCard.composite_score === "number" && Number.isFinite(shownCard.composite_score)
      ? shownCard.composite_score
      : 0;
  const agreement =
    typeof card.agreement === "number" && Number.isFinite(card.agreement)
      ? card.agreement
      : card.confidence;
  return (
    <TmScreen>
      <WorkbenchHeader
        eyebrow={locale === "zh" ? "研究 · 股票详情" : "Research · Stock detail"}
        title={<>{card.ticker} <span className="font-normal text-tm-fg-2">{shownCard.rating}</span></>}
        subtitle={locale === "zh" ? "从组合判断进入单股证据、风险与来源。" : "Inspect single-name evidence, risk, and sources from the portfolio decision."}
        statuses={[
          stockDataStatus(Boolean(card.partial), stale, locale),
          {
            label: locale === "zh" ? "综合分" : "Composite",
            value: `${composite >= 0 ? "+" : ""}${composite.toFixed(2)}σ`,
            tone: composite >= 0 ? "positive" : "negative",
          },
          {
            label: locale === "zh" ? "信号一致度" : "Agreement",
            value: typeof agreement === "number" ? `${Math.round(agreement * 100)}%` : "—",
            tone: typeof agreement === "number" && agreement < 0.5 ? "warning" : "default",
          },
        ]}
        action={<TmLinkButton href={returnHref} variant="secondary" size="md" className="!h-[56px] !items-end pb-2"><ArrowRight aria-hidden="true" className="h-4 w-4 rotate-180" strokeWidth={1.75} />{returnLabel}</TmLinkButton>}
      />
      {/* P3-5: single column on mobile, 3+9 split from lg up. The sidebar is
          only sticky on lg; when stacked above the main column on mobile,
          sticky would pin it awkwardly. */}
    <div className="grid grid-cols-1 gap-6 px-4 py-6 lg:grid-cols-12">
      {/* Left rail (sticky on lg) */}
      <aside className="lg:col-span-3 lg:sticky lg:top-4 self-start space-y-4">
        <div
          className={`flex items-center gap-1.5 text-2xl font-bold ${watched ? "text-tm-accent" : "text-tm-fg"}`}
        >
          {watched ? <WatchlistStar className="h-5 w-5 text-tm-accent" /> : null}
          <span>{card.ticker}</span>
        </div>
        <RatingBadge
          rating={shownCard.rating}
          confidence={card.confidence}
          agreement={card.agreement}
          composite={shownCard.composite_score}
          calibration={calibration}
          locale={locale}
        />
        {card.gex_info ? (
          <GexBadge info={card.gex_info} locale={locale} />
        ) : null}
        {card.dimension_grades && Object.keys(card.dimension_grades).length > 0 ? (
          <LetterGradeRibbon grades={card.dimension_grades} scores={card.dimension_scores} method={card.grade_method} locale={locale} />
        ) : null}
        <ActionBox card={card} />
        {/* Company "About" card directly below the Action card, per request.
            key remounts it on ticker change so its async state never bleeds. */}
        <CompanyProfile key={`profile-${card.ticker}`} ticker={card.ticker} />
        <div className="text-xs text-tm-muted space-y-0.5">
          <div>{t(locale, "stock_layout.as_of")} {`${formatZonedDateTime(card.as_of, timeZone)} · ${timeZone}`}</div>
          {stale ? (
            <div className="rounded-[2px] bg-tm-warn-soft px-2 py-1 text-tm-warn">
              ⚠ {t(locale, "stock_layout.stale_warning")}
              {staleLagSuffix(card.as_of, locale)}
            </div>
          ) : null}
          {card.partial ? (
            <div className="rounded-[2px] bg-tm-bg-2 px-2 py-1 text-tm-muted">
              {t(locale, "stock_layout.partial_data")}
            </div>
          ) : null}
        </div>
      </aside>

      {/* Right scroll. Three visual tiers replace the old flat stack of ~10
          equal-weight blocks: Tier 1 (decision: thesis) leads, Tier 2
          (analysis: attribution / chart / fundamentals) follows, and Tier 3
          (reference: catalysts / news / market context / sources) sits under a
          demoting "Reference" divider so the eye reads top-down by importance. */}
      <main className="lg:col-span-9 space-y-8 min-w-0">
        <LeanThesis card={card} />
        {/* key={ticker} forces remount on SPA ticker change so RichThesis's */}
        {/* internal state (sections / cachedByLang / status) is reset and any */}
        {/* in-flight SSE stream is aborted via the unmount path. Without the */}
        {/* key, useState carries over and the stale brief from the prior */}
        {/* ticker renders briefly under the new ticker's heading. */}
        <RichThesis key={`thesis-${card.ticker}`} ticker={card.ticker} />
        <InvestmentNotebook key={`notebook-${card.ticker}`} ticker={card.ticker} />
        <section>
          <h2 className="text-lg font-semibold mb-3 text-tm-fg">{t(locale, "stock_layout.signal_attribution")}</h2>
          <div className="grid grid-cols-1 2xl:grid-cols-12 gap-4">
            <div className="2xl:col-span-5">
              <AttributionRadar card={card} />
            </div>
            <div className="2xl:col-span-7 min-w-0">
              <AttributionTable card={card} healthMap={healthMap} />
            </div>
          </div>
        </section>
        {/* Same remount-on-ticker discipline as RichThesis: persona result */}
        {/* state must not bleed across tickers. */}
        <PersonaPanel key={`persona-${card.ticker}`} ticker={card.ticker} />
        <PriceChart
          key={`chart-${card.ticker}`}
          ticker={card.ticker}
          bars={bars}
          events={chartEvents}
        />
        <FundamentalsBlock card={card} />
        {/* Tier 3 — reference: demoted below a labeled divider so the long
            supporting tail no longer competes with the decision/analysis tiers. */}
        <div className="flex items-center gap-3 pt-2" aria-hidden>
          <span className="font-tm-sans text-xs uppercase tracking-[0.08em] text-tm-muted">
            {t(locale, "stock_layout.reference")}
          </span>
          <span className="h-px flex-1 bg-tm-rule" />
        </div>
        <CatalystsBlock card={card} />
        {/* The standalone news analysis section was removed 2026-06-04: it
            duplicated the per-day news the user sees after clicking a candle,
            where the LLM summary + sentiment analysis now lives
            (IntradayDrawer). Catalysts / MarketContext / Sources stay. */}
        <MarketContextWidget ticker={card.ticker} />
        <SourcesBlock card={card} />
      </main>
    </div>
    </TmScreen>
  );
}


/**
 * Human-readable lag from `as_of` to now, e.g. " · 滞后 3 天" / " · 3d behind".
 * Honest specifics beat a generic ">24h" pill (the user could not tell a
 * 1-day lag from a 3-day one). Returns "" when as_of is unparseable.
 */
function staleLagSuffix(raw: string | null | undefined, locale: Locale): string {
  if (!raw) return "";
  const ms = Date.now() - new Date(raw).getTime();
  if (isNaN(ms) || ms <= 0) return "";
  const hours = Math.floor(ms / 3_600_000);
  const days = Math.floor(hours / 24);
  if (locale === "zh") {
    return days >= 1 ? ` · 滞后 ${days} 天` : ` · 滞后 ${hours} 小时`;
  }
  return days >= 1 ? ` · ${days}d behind` : ` · ${hours}h behind`;
}


/**
 * B5 GEX regime pill. Three states:
 *   pinned   (signed_notional > +band) — dealers net-long gamma, "buy
 *            weakness / sell strength", low realized vol expected;
 *            green pill, signals "buy-the-dip works today".
 *   volatile (signed_notional < −band) — dealers net-short gamma,
 *            "buy strength / sell weakness", trend continuation;
 *            warn pill, signals "trend day, avoid mean reversion".
 *   mixed    (within ±band) — neutral, no actionable regime signal.
 *
 * Notional rendered in $B / $M depending on magnitude for legibility.
 */
function GexBadge({ info, locale }: { info: GexInfo; locale: Locale }) {
  const absNotional = Math.abs(info.signed_notional);
  const fmtNotional =
    absNotional >= 1e9
      ? `${(info.signed_notional / 1e9).toFixed(1)}B`
      : absNotional >= 1e6
        ? `${(info.signed_notional / 1e6).toFixed(0)}M`
        : `${info.signed_notional.toFixed(0)}`;
  const sign = info.signed_notional >= 0 ? "+$" : "−$";
  const display = `${sign}${fmtNotional.replace(/^-/, "")}`;

  const tone = {
    pinned: "border-tm-pos/40 bg-tm-pos/10 text-tm-pos",
    volatile: "border-tm-warn/40 bg-tm-warn/10 text-tm-warn",
    mixed: "border-tm-rule bg-tm-bg-2 text-tm-muted",
  }[info.regime];

  const label = {
    zh: { pinned: "钉住", volatile: "趋势", mixed: "中性" },
    en: { pinned: "PINNED", volatile: "VOLATILE", mixed: "MIXED" },
  }[locale][info.regime];

  const tip =
    locale === "zh"
      ? `GEX 衡量做市商净 gamma 暴露。钉住=做市商净多头 gamma 倾向于反向交易(买跌卖涨),volatile=做市商净空头 gamma 倾向于追涨杀跌。\n当前 signed_notional=${display},n_strikes=${info.n_strikes},dominant_expiry=${info.dominant_expiry}。ALPHA_GEX_REGIME_BAND_USD 调整阈值。`
      : `GEX measures dealer net-gamma exposure. PINNED = dealers net-long gamma, reversion-friendly (buy dip / sell rip). VOLATILE = dealers net-short gamma, trend continuation. signed_notional=${display}, n_strikes=${info.n_strikes}, dominant_expiry=${info.dominant_expiry}. Tune via ALPHA_GEX_REGIME_BAND_USD.`;

  return (
    <div
      title={tip}
      className={`inline-flex items-center gap-1.5 rounded-[2px] border px-2 py-1 font-tm-mono text-xs ${tone}`}
    >
      <span className="opacity-70">GEX</span>
      <span className="font-semibold">{label}</span>
      <span className="opacity-60">{display}</span>
    </div>
  );
}
