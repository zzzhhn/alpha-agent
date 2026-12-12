"use client";

import type { RatingCard, GradeMethod, RankScoreMethod, PicksSide } from "@/lib/api/picks";
import { t } from "@/lib/i18n";
import { useLocale } from "@/components/layout/LocaleProvider";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HoverTip } from "@/components/ui/HoverTip";
import PickRow from "./PickRow";
import { GradeStripHeader, computeHiddenDims } from "./GradeStrip";
import PicksCards from "./PicksCards";
import {
  TmTable,
  TmTableBody,
  TmTableFrame,
  TmTableHead,
  TmTableHeaderCell,
  TmTableRow,
} from "@/components/tm/TmTable";
import { TmStatePane } from "@/components/tm/TmStatePane";
import { TmPagination } from "@/components/tm/TmPagination";
import PicksEvidenceDialog from "./PicksEvidenceDialog";
import GradeLegend from "./GradeLegend";
import { TmTooltip } from "@/components/tm/TmTooltip";
import { useResultMotion } from "@/hooks/useResultMotion";
import styles from "./PicksTable.module.css";

const HEADER_CLASS = "text-[12px] select-none";

export default function PicksTable({
  picks, gradeMethod, rankMethod, pagination, onPaginationChange, onResearchOpen, stockHref,
  isWatched,
  simPositions,
  cash,
  onOrderPlaced,
  ranked = true,
  ordersDisabled = false,
  side = "long",
  pending = false,
}: {
  picks: RatingCard[];
  gradeMethod?: GradeMethod;
  rankMethod?: RankScoreMethod;
  pagination?: { page: number; pageSize: number };
  onPaginationChange?: (next: { page: number; pageSize: number }) => void;
  onResearchOpen?: (card: RatingCard) => void;
  stockHref?: (ticker: string) => string;
  isWatched?: (ticker: string) => boolean;
  simPositions?: ReadonlyMap<string, number>;
  cash?: number;
  onOrderPlaced?: () => void;
  ranked?: boolean;
  ordersDisabled?: boolean;
  side?: PicksSide;
  pending?: boolean;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [compact, setCompact] = useState(false);
  const [localPageSize, setPageSize] = useState(10);
  const pageSize = pagination?.pageSize ?? localPageSize;
  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;
  const [paging, setPaging] = useState({ source: picks, page: 1 });
  const [evidence, setEvidence] = useState<{ source: RatingCard[]; card: RatingCard; open: boolean } | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  // A new result set starts on page one immediately, including search recovery.
  const pageCount = Math.max(1, Math.ceil(picks.length / pageSize));
  const page = Math.min(pagination?.page ?? (paging.source === picks ? paging.page : 1), pageCount);
  const offset = (page - 1) * pageSize;
  const visiblePicks = picks.slice(offset, offset + pageSize);
  useLayoutEffect(() => {
    const frame = viewportRef.current?.querySelector<HTMLElement>("[data-picks-scroll]");
    if (frame) frame.scrollTop = 0;
  }, [page, pageSize]);
  const requestPageMotion = useResultMotion(page);

  function changePage(next: number) {
    // TmPagination also calls onPageChange(1) when the page size changes.
    if (pageSizeRef.current === pageSize) {
      requestPageMotion(next, () => {
        // A page replaces records; its rows did not move between positions.
        const body = viewportRef.current?.querySelector<HTMLElement>("[data-picks-scroll] tbody, [role=list]");
        return body ? [body.animate([{ opacity: 0.94 }, { opacity: 1 }], { duration: 140, easing: "ease-out" })] : [];
      });
    }
    setPaging({ source: picks, page: next });
    onPaginationChange?.({ page: next, pageSize: pageSizeRef.current });
  }
  useEffect(() => {
    const query = window.matchMedia("(max-width: 767px)");
    const sync = () => setCompact(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  // Drop dimension columns that are dead across every visible pick.
  const hiddenDims = useMemo(() => computeHiddenDims(picks), [picks]);
  // Freshest as_of in the list, so each row can flag if its own data lags it.
  const freshestAsOf = useMemo(
    () =>
      picks.reduce<string | null>(
        (mx, p) => (p.as_of && (!mx || p.as_of > mx) ? p.as_of : mx),
        null,
      ),
    [picks],
  );

  if (picks.length === 0) {
    return (
      <TmStatePane state="empty" title={t(locale, "picks_table.empty")} className="rounded-none border-0" />
    );
  }

  return (
    <div ref={viewportRef}>
    {compact ? <div className={styles.cardsViewport}><PicksCards onResearchOpen={onResearchOpen} stockHref={stockHref} picks={visiblePicks} rankOffset={offset} ranked={ranked} ordersDisabled={ordersDisabled} side={side} onEvidenceOpen={card => setEvidence({ source: picks, card, open: true })} /></div> : <TmTableFrame data-picks-scroll role="region" aria-label={zh ? "候选表滚动区" : "Candidate table scroll area"} tabIndex={0} className="max-h-[min(68vh,44rem)] overflow-y-auto overscroll-contain">
    <TmTable density="compact" caption={locale === "zh" ? "今日推荐明细" : "Today's recommendations"} className="w-full [&_td]:px-2 [&_th]:px-2 2xl:[&_td]:px-3 2xl:[&_th]:px-3">
      <TmTableHead className="sticky top-0 z-10 shadow-[0_1px_0_var(--tm-rule)]">
        <TmTableRow>
          <TmTableHeaderCell className={`${HEADER_CLASS} w-8`}>
            <HoverTip content={t(locale, "picks_table.col_rank_tip")} placement="bottom" width={200}>
              <span className="cursor-help">{t(locale, "picks_table.col_rank")}</span>
            </HoverTip>
          </TmTableHeaderCell>
          <TmTableHeaderCell className={HEADER_CLASS}>{t(locale, "picks_table.col_ticker")}</TmTableHeaderCell>
          <TmTableHeaderCell className={HEADER_CLASS}>
            <HoverTip content={t(locale, "picks_table.col_rating_tip")} placement="bottom" width={240}>
              <span className="cursor-help">{t(locale, "picks_table.col_rating")}</span>
            </HoverTip>
          </TmTableHeaderCell>
          <TmTableHeaderCell className={HEADER_CLASS}>
            <HoverTip content={t(locale, "picks_table.col_suggestion_tip")} placement="bottom" width={240}>
              <span className="cursor-help">{t(locale, "picks_table.col_suggestion")}</span>
            </HoverTip>
          </TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right" className={HEADER_CLASS}>
            <TmTooltip width={300} content={<>{zh ? "同一快照、可比股票池内的横截面百分位，不是胜率、置信度或预期收益。高分更偏多；做空榜不反转。" : "Cross-sectional percentile within one snapshot's comparable population; not win probability, confidence or expected return. Higher is more bullish; shorts are not inverted."}<br />n={rankMethod?.population ?? "—"} · {rankMethod?.version ?? "—"}{rankMethod?.status !== "available" ? <><br />{zh ? "搜索／非标准视图或样本不足时不可用。" : "Unavailable for exploratory views or insufficient population."}</> : null}</>}>
              <span className="cursor-help">{zh ? "排名分" : "Rank score"}</span>
            </TmTooltip>
          </TmTableHeaderCell>
          <TmTableHeaderCell textAlign="right" className={`${HEADER_CLASS} w-[calc(28ch+3rem)] min-w-[calc(28ch+3rem)] border-l border-tm-rule`}>
            <HoverTip content={zh ? "次日方向的历史一致度，不是未来胜率。点击行内数值查看样本详情。" : "Historical next-day direction agreement, not future win probability. Select a row's values for sample details."} placement="bottom" width={280}>
              <span className="flex flex-col gap-1 cursor-help">
                <span>{zh ? "次日方向一致度" : "Next-day agreement"}</span>
                <span className="grid grid-cols-4 gap-x-2 text-right font-normal normal-case tracking-normal">
                  {(["picks_table.cons_5d", "picks_table.cons_1m", "picks_table.cons_1y", "picks_table.cons_hist"] as const).map(key => <span key={key} className="min-w-[7ch]">{t(locale, key).replace(/^1[日dD]\s*\/\s*/, "")}</span>)}
                </span>
              </span>
            </HoverTip>
          </TmTableHeaderCell>
          <TmTableHeaderCell className={`${HEADER_CLASS} border-l border-tm-rule`}>
            <GradeLegend method={gradeMethod} hidden={hiddenDims} locale={locale} />
            <GradeStripHeader locale={locale} hidden={hiddenDims} />
          </TmTableHeaderCell>
          <TmTableHeaderCell className={HEADER_CLASS}>
            <HoverTip content={t(locale, "picks_table.col_drivers_drags_tip")} placement="bottom" width={260}>
              <span className="cursor-help">{t(locale, "picks_table.col_drivers_drags")}</span>
            </HoverTip>
          </TmTableHeaderCell>
          <TmTableHeaderCell className={HEADER_CLASS}>{zh ? "操作" : "Actions"}</TmTableHeaderCell>
        </TmTableRow>
      </TmTableHead>
      <TmTableBody>
        {visiblePicks.map((card, i) => (
          <PickRow
            key={JSON.stringify([card.ticker, card.sleeve, side, card.run_id, card.market_date])}
            rank={ranked ? offset + i + 1 : null}
            card={card}
            gradeMethod={gradeMethod}
            onResearchOpen={onResearchOpen}
            stockHref={stockHref}
            watched={isWatched?.(card.ticker) ?? false}
            locale={locale}
            hiddenDims={hiddenDims}
            freshestAsOf={freshestAsOf}
            simPositions={simPositions}
            cash={cash}
            onOrderPlaced={onOrderPlaced}
            onEvidenceOpen={card => setEvidence({ source: picks, card, open: true })}
            ordersDisabled={ordersDisabled}
            side={side}
          />
        ))}
      </TmTableBody>
    </TmTable>
    </TmTableFrame>}
    <TmPagination page={page} pageSize={pageSize} totalItems={picks.length} pageSizeOptions={[10, 25, 50]} loading={pending}
      onPageChange={changePage}
      onPageSizeChange={next => { pageSizeRef.current = next; setPageSize(next); setPaging({ source: picks, page: 1 }); onPaginationChange?.({ page: 1, pageSize: next }); }}
      labels={{
        navigation: zh ? "候选分页" : "Candidate pagination",
        previous: zh ? "上一页" : "Previous", previousAriaLabel: zh ? "上一页候选" : "Previous candidates",
        next: zh ? "下一页" : "Next", nextAriaLabel: zh ? "下一页候选" : "Next candidates",
        page: (current, count) => zh ? `第 ${current} / ${count} 页` : `${current} / ${count}`,
        pageSize: zh ? "每页" : "Per page",
        total: total => zh ? `第 ${offset + 1} 至 ${Math.min(offset + pageSize, total)} 条，共 ${total} 条` : `${offset + 1} to ${Math.min(offset + pageSize, total)} of ${total}`,
      }} />
    {evidence?.source === picks ? <PicksEvidenceDialog key={evidence.card.ticker} card={evidence.card} open={evidence.open} locale={locale} onClose={() => setEvidence({ ...evidence, open: false })} /> : null}
    </div>
  );
}
