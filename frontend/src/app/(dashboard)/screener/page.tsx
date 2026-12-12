"use client";

/** In-place workstation refinement. Zoo handoff and API contracts stay intact. */

import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { extractOps } from "@/lib/factor-spec";
import { t } from "@/lib/i18n";
import { useWatchlist } from "@/hooks/useWatchlist";
import WatchlistStar from "@/components/ui/WatchlistStar";
import {
  listZoo,
  seedZooIfFirstRun,
  readDirection,
  type ZooEntry,
  type ZooDirection,
} from "@/lib/factor-zoo";
import { runScreener, fetchSectors, fetchUniverses } from "@/lib/api";
import type {
  CombineMethod,
  ScreenerFactorInput,
  ScreenerResponse,
} from "@/lib/types";
import { TmScreen, TmPane, TmCols2 } from "@/components/tm/TmPane";
import { TmChip } from "@/components/tm/TmSubbar";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";
import { DecisionStrip } from "@/components/workbench/DecisionStrip";
import { ResearchDiagram } from "@/components/workbench/ResearchDiagram";
import { ResultArrival } from "@/components/research/ResultArrival";
import { TmKpi, TmKpiGrid } from "@/components/tm/TmKpi";
import { TmButton, TmIconButton } from "@/components/tm/TmButton";
import { TmInput, TmNumberInput, TmRange } from "@/components/tm/TmField";
import { TmSelectMenu } from "@/components/tm/TmSelectMenu";
import { TmPagination } from "@/components/tm/TmPagination";
import {
  TmTable,
  TmTableBody,
  TmTableCell,
  TmTableFrame,
  TmTableHead,
  TmTableHeaderCell,
  TmTableRow,
  TmTableRowHeader,
} from "@/components/tm/TmTable";
import { GlossaryTip } from "@/components/zoo/GlossaryTip";
import { useDataRequest } from "@/components/data/DataControls";
import { isClassifiedScreenerSector, screenerCapRange, screenerDraftKey, screenerSectorLabel } from "./screener-state";

const loadSectors = () => fetchSectors();
const loadUniverses = () => fetchUniverses();

const PREFILL_KEY = "alphacore.screener.prefill.v1";
const CONCENTRATION_THRESHOLD = 0.5; // ≥50% of top N in one sector → warn

interface FactorSelection {
  readonly id: string;
  readonly direction: ZooDirection;
  readonly weight: number;
}

/* ── Cap quintile bins (for RECS.CAPMIX) ─────────────────────────── */
const CAP_BUCKETS: readonly { lo: number; hi: number; label: string }[] = [
  { lo: 0, hi: 2e9, label: "<2B" },
  { lo: 2e9, hi: 10e9, label: "2-10B" },
  { lo: 10e9, hi: 50e9, label: "10-50B" },
  { lo: 50e9, hi: 200e9, label: "50-200B" },
  { lo: 200e9, hi: Infinity, label: "≥200B" },
];

export default function ScreenerPage() {
  const { locale } = useLocale();
  const [zoo, setZoo] = useState<readonly ZooEntry[]>([]);
  const [selections, setSelections] = useState<readonly FactorSelection[]>([]);
  // Sectors: chip multi-select. Set<string> for O(1) toggle + dedup.
  const sectorRequest = useDataRequest("sectors", 0, loadSectors);
  const universeRequest = useDataRequest("universes", 0, loadUniverses);
  const availableSectors = sectorRequest.data?.sectors.filter(isClassifiedScreenerSector) ?? [];
  const universeSize = universeRequest.data?.universes.find((universe) => universe.id === "SP500_subset")?.ticker_count ?? null;
  const restored = useRef(false);
  const [selectedSectors, setSelectedSectors] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const [excludeInput, setExcludeInput] = useState("");
  const [minCap, setMinCap] = useState("");
  const [maxCap, setMaxCap] = useState("");
  const [lookback, setLookback] = useState(60);
  const [topN, setTopN] = useState(20);
  const [combineMethod, setCombineMethod] = useState<CombineMethod>("equal_z");
  const [asOfDate, setAsOfDate] = useState("");
  const [neutralize, setNeutralize] = useState<"none" | "sector">("none");
  const [pending, setPending] = useState<{ topN: number; factors: number; date: string } | null>(null);
  const running = pending !== null;
  const runLock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScreenerResponse | null>(null);
  const [arrivalRunId, setArrivalRunId] = useState<number | null>(null);
  const [resultDraftKey, setResultDraftKey] = useState<string | null>(null);
  const [expandedTicker, setExpandedTicker] = useState<string | null>(null);
  const capRange = screenerCapRange(minCap, maxCap);
  const zh = locale === "zh";
  const validationError = !capRange
    ? (zh ? "市值上下限须为有限非负数，且下限不能大于上限。" : "Market caps must be finite and non-negative, with minimum at or below maximum.")
    : selections.length > 10 ? (zh ? "每次最多选择 10 个因子。" : "Select at most 10 factors per screen.") : null;
  const draftKey = screenerDraftKey({
    selections, selectedSectors, excludeInput, minCap, maxCap,
    lookback, topN, combineMethod, asOfDate, neutralize,
  });
  const draftChanged = result !== null && resultDraftKey !== draftKey;

  // Restore the one-time factor selection after the Zoo loads.
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    seedZooIfFirstRun();
    const entries = listZoo();
    setZoo(entries);

    let preselectIds: string[] = [];
    try {
      const raw = window.sessionStorage.getItem(PREFILL_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { ids?: string[] };
        preselectIds = Array.isArray(parsed.ids) ? parsed.ids : [];
        window.sessionStorage.removeItem(PREFILL_KEY);
      }
    } catch {
      /* malformed prefill — ignore */
    }

    const validPreselect = [...new Set(preselectIds)]
      .filter((id) => entries.some((e) => e.id === id))
      .map<FactorSelection>((id) => {
        const e = entries.find((x) => x.id === id)!;
        return { id, direction: readDirection(e), weight: 1.0 };
      });
    setSelections(validPreselect);

  }, []);

  const selectedById = useMemo(() => {
    const m = new Map<string, FactorSelection>();
    for (const s of selections) m.set(s.id, s);
    return m;
  }, [selections]);

  function toggleFactor(entry: ZooEntry) {
    if (selectedById.has(entry.id)) {
      setSelections((prev) => prev.filter((s) => s.id !== entry.id));
    } else {
      setSelections((prev) => [
        ...prev,
        { id: entry.id, direction: readDirection(entry), weight: 1.0 },
      ]);
    }
  }

  function updateSelection(id: string, patch: Partial<FactorSelection>) {
    setSelections((prev) =>
      prev.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    );
  }

  function toggleSector(sector: string) {
    setSelectedSectors((prev) => {
      const next = new Set(prev);
      if (next.has(sector)) next.delete(sector);
      else next.add(sector);
      return next;
    });
  }

  async function run() {
    if (runLock.current || selections.length === 0 || validationError || !capRange) return;
    runLock.current = true;
    setPending({ topN, factors: selections.length, date: asOfDate });
    setError(null);
    try {
      const factors: ScreenerFactorInput[] = selections.map((sel) => {
        const entry = zoo.find((item) => item.id === sel.id)!;
        return {
          spec: {
            name: entry.name,
            hypothesis: entry.hypothesis ?? "",
            expression: entry.expression,
            operators_used: [...extractOps(entry.expression)],
            lookback: 12,
            universe: "SP500",
            justification: entry.intuition ?? entry.hypothesis ?? "screener factor",
          },
          direction: sel.direction,
          weight: sel.weight,
        };
      });
      const exclude = excludeInput.split(/[,，\s]+/).map((ticker) => ticker.trim().toUpperCase()).filter(Boolean);
      const sectors = Array.from(selectedSectors);
      const res = await runScreener({
        factors,
        universe_filter: {
          sectors: sectors.length ? sectors : undefined,
          ...capRange,
          exclude_tickers: exclude.length ? exclude : undefined,
        },
        lookback_days: lookback,
        top_n: topN,
        combine_method: combineMethod,
        as_of_date: asOfDate.trim() || null,
        neutralize,
      });
      if (res.error || !res.data) {
        setError(res.error ?? (zh ? "未收到选股结果。" : "No screening result returned."));
        return;
      }
      setResult(res.data);
      setArrivalRunId((runId) => (runId ?? 0) + 1);
      setResultDraftKey(draftKey);
      setExpandedTicker(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      runLock.current = false;
      setPending(null);
    }
  }

  function exportCsv() {
    if (!result) return;
    const headers = [
      "rank",
      "ticker",
      "sector",
      "cap",
      "composite",
      ...result.factor_diagnostics.map((_, i) => `factor${i}_z`),
    ];
    const rows = result.recommendations.map((r) => [
      String(r.rank),
      r.ticker,
      r.sector ?? "",
      r.cap != null ? r.cap.toFixed(0) : "",
      r.composite_score.toFixed(4),
      ...r.per_factor_scores.map((p) => p.z?.toFixed(4) ?? ""),
    ]);
    const csv = [headers, ...rows]
      .map((row) => row.map((c) => `"${c.replace(/"/g, '""')}"`).join(","))
      .join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `screener_${result.metadata.as_of_date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  /* ── Aggregate stats from result (memoized) ────────────────────── */
  const aggregates = useMemo(() => {
    if (!result) return null;
    return computeAggregates(result);
  }, [result]);

  const survivorshipCorrected = result?.metadata.survivorship_corrected ?? false;
  const survivorshipAsOf = result?.metadata.membership_as_of ?? null;
  const concentrationWarn =
    aggregates !== null && aggregates.maxSectorShare >= CONCENTRATION_THRESHOLD;

  return (
    <TmScreen>
      <WorkbenchHeader
        eyebrow={locale === "zh" ? "研究 · 组合构建" : "Research · portfolio construction"}
        title={locale === "zh" ? "选股" : "Screener"}
        subtitle={locale === "zh" ? "构建组合，审查排名与集中度" : "Build a basket. Review ranks and concentration."}
        statuses={[
          { label: locale === "zh" ? "因子库" : "Zoo", value: String(zoo.length) },
          { label: locale === "zh" ? "已选择" : "Selected", value: String(selections.length), tone: selections.length ? "positive" : "default" },
          { label: locale === "zh" ? "数据日期" : "As of", value: result?.metadata.as_of_date ?? "—" },
          { label: locale === "zh" ? "校正模式" : "Membership", value: result ? (survivorshipCorrected ? `PIT ${survivorshipAsOf ?? ""}` : "LEGACY") : "—", tone: result ? (survivorshipCorrected ? "positive" : "warning") : "default" },
        ]}
      />
      <DecisionStrip
        headline={running ? (locale === "zh" ? "正在筛选候选股" : "Screening candidates") : error ? (locale === "zh" ? "本次选股失败，可调整后重试" : "Screening failed; review and retry") : draftChanged ? (locale === "zh" ? "参数已修改，等待重新选股" : "Configuration changed; rerun to apply") : result ? (locale === "zh" ? `${result.recommendations.length} 只候选股待审查` : `${result.recommendations.length} candidates to review`) : (locale === "zh" ? "从因子组合，找到候选股票" : "From factor signals to a candidate basket")}
        description={draftChanged || (running && result) ? (locale === "zh" ? "下方仍为上次成功结果；本次成功后更新。" : "Results below belong to the last successful screen and update after success.") : concentrationWarn && aggregates ? (locale === "zh" ? `${screenerSectorLabel(aggregates.maxSectorLabel, locale)}占 ${(aggregates.maxSectorShare * 100).toFixed(0)}%，请审查行业集中风险。` : `${screenerSectorLabel(aggregates.maxSectorLabel, locale)} is ${(aggregates.maxSectorShare * 100).toFixed(0)}% of the basket; review concentration.`) : !result ? (locale === "zh" ? "选择因子，设置股票池后运行。" : "Select factors, configure the universe, then run.") : undefined}
        metrics={[
          { label: locale === "zh" ? "目标候选数" : "Target size", value: topN, detail: locale === "zh" ? "当前配置" : "current configuration" },
          { label: locale === "zh" ? "合格股票" : "Eligible", value: result?.metadata.n_eligible_tickers ?? "—", detail: locale === "zh" ? "上次成功筛选" : "last successful screen" },
          { label: locale === "zh" ? "最大行业占比" : "Max sector", value: aggregates && result?.recommendations.length ? `${(aggregates.maxSectorShare * 100).toFixed(0)}%` : "—", detail: aggregates ? screenerSectorLabel(aggregates.maxSectorLabel, locale) : undefined, tone: concentrationWarn ? "warning" : "default" },
        ]}
        action={<TmButton variant="primary" onClick={run} loading={running} loadingLabel={t(locale, "screener.running")} disabled={selections.length === 0 || Boolean(validationError)} className="h-11 px-5">{t(locale, "screener.run")}</TmButton>}
      />

      {validationError && <p role="alert" className="border-b border-tm-rule px-4 py-2 text-xs text-tm-warn">{validationError}</p>}
      {pending && <p role="status" className="border-b border-tm-rule px-4 py-2 text-xs text-tm-muted">
        {zh
          ? `正在筛选 · ${pending.factors} 个因子，目标 ${pending.topN} 只 · ${pending.date || "最新面板交易日"}`
          : `Screening · ${pending.factors} factors, target ${pending.topN} · ${pending.date || "Latest panel session"}`}
      </p>}
      {error && (
        <TmPane title={locale === "zh" ? "选股失败" : "Screening failed"} meta={locale === "zh" ? "配置已保留" : "Configuration preserved"}>
          <p role="alert" className="px-3 py-2.5 font-tm-mono text-xs text-tm-neg [overflow-wrap:anywhere]">
            {error}
          </p>
        </TmPane>
      )}

      <div className="grid grid-cols-1 items-start bg-tm-bg xl:grid-cols-[minmax(0,1.15fr)_minmax(340px,0.85fr)]">
        <div className="min-w-0 border-b border-tm-rule xl:border-b-0 xl:border-r">
        <FactorPickerPane zoo={zoo} selectedById={selectedById} onToggle={toggleFactor} onUpdate={updateSelection} showWeights={combineMethod === "user_weighted"} />
        <CombineParamsPane
          lookback={lookback}
          onLookback={setLookback}
          topN={topN}
          onTopN={setTopN}
          combineMethod={combineMethod}
          onCombineMethod={setCombineMethod}
          neutralize={neutralize}
          onNeutralize={setNeutralize}
        />
        </div>
        <UniverseFilterPane
          availableSectors={availableSectors}
          sectorLoading={sectorRequest.pending}
          sectorFailed={sectorRequest.error !== null}
          onRetrySectors={sectorRequest.retry}
          selectedSectors={selectedSectors}
          onToggleSector={toggleSector}
          onClearSectors={() => setSelectedSectors(new Set())}
          excludeInput={excludeInput}
          onExclude={setExcludeInput}
          minCap={minCap}
          onMinCap={setMinCap}
          maxCap={maxCap}
          onMaxCap={setMaxCap}
          asOfDate={asOfDate}
          onAsOfDate={setAsOfDate}
        />
      </div>

      {result && aggregates && (
        <ResultsPane
          key={resultDraftKey}
          result={result}
          arrivalRunId={running || error ? null : arrivalRunId}
          universeSize={universeSize}
          expandedTicker={expandedTicker}
          onExpand={setExpandedTicker}
          onExport={exportCsv}
        />
      )}

      {result && aggregates && (
        <TmCols2>
          <RecsSectorsPane
            breakdown={aggregates.sectorBreakdown}
            totalRecs={result.recommendations.length}
            warn={concentrationWarn}
          />
          <RecsCapMixPane
            breakdown={aggregates.capBreakdown}
            totalRecs={result.recommendations.length}
            unknownCount={aggregates.unknownCapCount}
          />
        </TmCols2>
      )}

      {result && aggregates && aggregates.factorContribution.length > 0 && (
        <AggregateContributionPane
          rows={aggregates.factorContribution}
          diagnostics={result.factor_diagnostics}
        />
      )}

      {result && result.factor_diagnostics.length > 0 && (
        <DiagnosticsPane
          diagnostics={result.factor_diagnostics}
          universeSize={universeSize}
        />
      )}

      {!result && (
        <TmPane title={locale === "zh" ? "候选清单" : "Candidate basket"} meta={running ? (locale === "zh" ? "运行中" : "Running") : (locale === "zh" ? "尚未运行" : "Not run")}>
          <div className="flex min-h-[132px] items-center gap-5 px-5 py-4" role="status" aria-busy={running}>
            <div className="hidden w-40 shrink-0 sm:block"><ResearchDiagram kind="screen" /></div>
            <div>
              <p className="font-tm-serif text-lg font-semibold text-tm-fg">{running ? (locale === "zh" ? "正在计算因子排名" : "Calculating factor ranks") : (locale === "zh" ? "候选股将在这里呈现" : "Your candidate basket appears here")}</p>
              <p className="mt-2 text-sm leading-5 text-tm-fg-2">{running ? (locale === "zh" ? "筛选完成后可检查综合排名、行业结构与因子贡献。" : "When complete, review ranks, sector exposure, and factor contributions.") : selections.length ? (locale === "zh" ? "已选因子。检查配置后运行选股，综合分不代表预期收益。" : "Factors selected. Review the configuration and run; rank scores are not expected returns.") : (locale === "zh" ? "先勾选一个或多个因子，再运行选股。" : "Choose one or more factors before running the screen.")}</p>
              {!running && <p className="mt-3 font-tm-mono text-xs text-tm-muted">{locale === "zh" ? "01 综合排名　 02 行业分布　 03 因子贡献" : "01 Rank　 02 Sector mix　 03 Factor contribution"}</p>}
            </div>
          </div>
        </TmPane>
      )}
    </TmScreen>
  );
}

/* ── Aggregate computation ────────────────────────────────────────── */

interface AggregateBucket {
  readonly label: string;
  readonly count: number;
  readonly share: number; // 0..1
}
interface FactorContributionRow {
  readonly factor_idx: number;
  readonly absSum: number;
  readonly netSum: number;
  readonly share: number; // share of total absolute contribution
}
interface ScreenerAggregates {
  readonly sectorBreakdown: readonly AggregateBucket[];
  readonly capBreakdown: readonly AggregateBucket[];
  readonly unknownCapCount: number;
  readonly factorContribution: readonly FactorContributionRow[];
  readonly maxSectorShare: number;
  readonly maxSectorLabel: string;
}
function computeAggregates(result: ScreenerResponse): ScreenerAggregates {
  const recs = result.recommendations;
  const total = recs.length || 1;

  // Sector breakdown
  const sectorMap = new Map<string, number>();
  for (const r of recs) {
    const key = r.sector ?? "Unknown";
    sectorMap.set(key, (sectorMap.get(key) ?? 0) + 1);
  }
  const sectorBreakdown: AggregateBucket[] = Array.from(sectorMap.entries())
    .map(([label, count]) => ({ label, count, share: count / total }))
    .sort((a, b) => b.count - a.count);

  // Cap quintile bucketing
  const capCounts = CAP_BUCKETS.map(() => 0);
  let unknownCap = 0;
  for (const r of recs) {
    if (r.cap == null) {
      unknownCap += 1;
      continue;
    }
    const idx = CAP_BUCKETS.findIndex((b) => r.cap! > b.lo && r.cap! <= b.hi);
    if (idx >= 0) capCounts[idx] += 1;
    else unknownCap += 1;
  }
  const capBreakdown: AggregateBucket[] = CAP_BUCKETS.map((b, i) => ({
    label: b.label,
    count: capCounts[i],
    share: capCounts[i] / total,
  }));

  // Factor contribution: for each factor, sum |contribution| and signed
  // contribution across all top-N picks.
  const factorMap = new Map<number, { abs: number; net: number }>();
  for (const r of recs) {
    for (const p of r.per_factor_scores) {
      const cur = factorMap.get(p.factor_idx) ?? { abs: 0, net: 0 };
      cur.abs += Math.abs(p.contribution);
      cur.net += p.contribution;
      factorMap.set(p.factor_idx, cur);
    }
  }
  const totalAbs =
    Array.from(factorMap.values()).reduce((a, c) => a + c.abs, 0) || 1;
  const factorContribution: FactorContributionRow[] = Array.from(
    factorMap.entries(),
  )
    .map(([factor_idx, v]) => ({
      factor_idx,
      absSum: v.abs,
      netSum: v.net,
      share: v.abs / totalAbs,
    }))
    .sort((a, b) => b.absSum - a.absSum);

  const maxSector = sectorBreakdown[0] ?? { label: "—", share: 0 };

  return {
    sectorBreakdown,
    capBreakdown,
    unknownCapCount: unknownCap,
    factorContribution,
    maxSectorShare: maxSector.share,
    maxSectorLabel: maxSector.label,
  };
}

/* ── SCREENER.FACTORS pane ────────────────────────────────────────── */

function FactorPickerPane({
  zoo,
  selectedById,
  onToggle,
  onUpdate,
  showWeights,
}: {
  readonly zoo: readonly ZooEntry[];
  readonly selectedById: Map<string, FactorSelection>;
  readonly onToggle: (e: ZooEntry) => void;
  readonly onUpdate: (id: string, patch: Partial<FactorSelection>) => void;
  readonly showWeights: boolean;
}) {
  const { locale } = useLocale();
  const selectedCount = selectedById.size;

  // Search + pagination over the factor list (ALPHACORE design, screener block
  // lines 734/748-751). The Zoo can grow well past a screenful, so the picker
  // gets a name/expression filter + a pager. Selection is keyed by id in
  // selectedById (global), so a factor filtered out of the current view STAYS
  // selected and the SELECTED count is unaffected.
  const [facQuery, setFacQuery] = useState("");
  const [facPage, setFacPage] = useState(0);
  const FAC_PAGE_SIZE = 5;
  const filteredZoo = useMemo(() => {
    const needle = facQuery.trim().toLowerCase();
    if (!needle) return zoo;
    return zoo.filter(
      (e) =>
        e.name.toLowerCase().includes(needle) ||
        e.expression.toLowerCase().includes(needle),
    );
  }, [zoo, facQuery]);
  const facPageCount = Math.max(1, Math.ceil(filteredZoo.length / FAC_PAGE_SIZE));
  const facPageClamped = Math.min(facPage, facPageCount - 1);
  const facPageRows = filteredZoo.slice(
    facPageClamped * FAC_PAGE_SIZE,
    facPageClamped * FAC_PAGE_SIZE + FAC_PAGE_SIZE,
  );
  const facCopy =
    locale === "zh"
      ? { search: "搜索因子…" }
      : { search: "Search factors…" };

  if (zoo.length === 0) {
    return (
      <TmPane title={locale === "zh" ? "因子选择" : "Factor selection"} meta={locale === "zh" ? "因子库为空" : "Zoo empty"}>
        <p className="px-3 py-6 text-center font-tm-mono text-xs text-tm-muted">
          {t(locale, "screener.factors.empty")}
        </p>
      </TmPane>
    );
  }

  return (
    <TmPane
      title={locale === "zh" ? "因子选择" : "Factor selection"}
      meta={locale === "zh" ? `已选 ${selectedCount} / ${zoo.length}` : `${selectedCount} / ${zoo.length} SELECTED`}
    >
      <div className="flex items-center gap-2 border-b border-tm-rule px-3 py-2">
        <TmInput
          value={facQuery}
          onChange={(value) => {
            setFacQuery(value);
            setFacPage(0);
          }}
          placeholder={facCopy.search}
          aria-label={facCopy.search}
          fieldSize="sm"
          className="min-w-0 flex-1"
          inputClassName="border-0 bg-transparent px-0 font-tm-mono text-xs placeholder:text-tm-muted focus:border-0"
        />
        <span className="font-tm-mono text-xs tabular-nums text-tm-muted">
          {filteredZoo.length} / {zoo.length}
        </span>
      </div>
      <TmTableFrame className="max-h-[340px] overflow-y-auto">
        <TmTable
          density="standard"
          caption={locale === "zh" ? "因子选择" : "Screener factors"}
          className="table-fixed text-left text-xs"
        >
          <TmTableHead>
            <TmTableRow>
              <TmTableHeaderCell className="w-10 px-2 py-2 font-medium"><span className="sr-only">{locale === "zh" ? "选择" : "Select"}</span></TmTableHeaderCell>
              <TmTableHeaderCell className="px-3 py-2 font-medium">
                {t(locale, "screener.factors.colName")}
              </TmTableHeaderCell>
              <TmTableHeaderCell textAlign="right" className="w-20 px-3 py-2 font-medium">
                {t(locale, "screener.factors.colDirection")}
              </TmTableHeaderCell>
              {showWeights && (
                <TmTableHeaderCell textAlign="right" className="w-24 px-3 py-2 font-medium">
                  {t(locale, "screener.factors.colWeight")}
                </TmTableHeaderCell>
              )}
            </TmTableRow>
          </TmTableHead>
          <TmTableBody>
            {facPageRows.map((e) => {
              const sel = selectedById.get(e.id);
              const isSelected = Boolean(sel);
              const dir = sel?.direction ?? readDirection(e);
              return (
                <TmTableRow
                  key={e.id}
                  selected={isSelected}
                  onClick={() => onToggle(e)}
                  className="cursor-pointer"
                >
                  <TmTableCell className="px-2 py-2.5">
                    <TmIconButton
                      label={locale === "zh" ? `${isSelected ? "取消选择" : "选择"} ${e.name}` : `${isSelected ? "Deselect" : "Select"} ${e.name}`}
                      aria-pressed={isSelected}
                      icon={<span aria-hidden="true" className={`flex h-4 w-4 items-center justify-center border ${isSelected ? "border-tm-accent bg-tm-accent text-tm-bg" : "border-tm-rule-2"}`}>{isSelected ? "✓" : ""}</span>}
                      onClick={(event) => { event.stopPropagation(); onToggle(e); }}
                    />
                  </TmTableCell>
                  <TmTableRowHeader
                    className={`px-3 py-2.5 ${
                      isSelected ? "text-tm-accent" : "text-tm-fg"
                    }`}
                  >
                    <span className="block break-words font-semibold">{e.name}</span>
                    <code className="mt-1 block break-all text-xs font-normal leading-5 text-tm-muted">{e.expression}</code>
                  </TmTableRowHeader>
                  <TmTableCell textAlign="right" className="px-3.5 py-2.5">
                    <ScreenerDirBadge direction={dir} />
                  </TmTableCell>
                  {showWeights && (
                    <TmTableCell
                      textAlign="right"
                      className="px-3 py-2.5"
                      onClick={(ev) => ev.stopPropagation()}
                    >
                      {sel ? (
                        <TmNumberInput
                          min={0}
                          max={10}
                          step={0.1}
                          value={sel.weight}
                          onChange={(value) => onUpdate(e.id, { weight: value })}
                          aria-label={locale === "zh" ? `${e.name} 权重` : `${e.name} weight`}
                          fieldSize="sm"
                          className="w-20"
                          inputClassName="text-right"
                        />
                      ) : (
                        <span className="text-tm-muted">—</span>
                      )}
                    </TmTableCell>
                  )}
                </TmTableRow>
              );
            })}
          </TmTableBody>
        </TmTable>
      </TmTableFrame>
      {filteredZoo.length === 0 && <p className="px-4 py-5 font-tm-mono text-xs text-tm-muted">{locale === "zh" ? "没有匹配因子，请修改搜索词。已选因子仍保留。" : "No matching factors. Try another search; selected factors remain selected."}</p>}
      {facPageCount > 1 ? (
        <TmPagination
          page={facPage + 1}
          pageSize={FAC_PAGE_SIZE}
          totalItems={filteredZoo.length}
          pageSizeOptions={[FAC_PAGE_SIZE]}
          labels={{
            navigation:
              locale === "zh" ? "因子列表分页" : "Factor list pagination",
            previous: (
              <>
                <span aria-hidden="true">←</span>
                <span className="sr-only">
                  {locale === "zh" ? "上一页" : "Previous"}
                </span>
              </>
            ),
            previousAriaLabel: locale === "zh" ? "上一页" : "Previous page",
            next: (
              <>
                <span aria-hidden="true">→</span>
                <span className="sr-only">
                  {locale === "zh" ? "下一页" : "Next"}
                </span>
              </>
            ),
            nextAriaLabel: locale === "zh" ? "下一页" : "Next page",
            page: (currentPage, totalPages) =>
              locale === "zh"
                ? `第 ${currentPage}/${totalPages} 页`
                : `PAGE ${currentPage}/${totalPages}`,
            pageSize: locale === "zh" ? "每页" : "PAGE SIZE",
            total: (total) =>
              locale === "zh" ? `共 ${total} 个` : `${total} FACTORS`,
          }}
          onPageChange={(nextPage) => setFacPage(nextPage - 1)}
          onPageSizeChange={() => setFacPage(0)}
        />
      ) : null}
    </TmPane>
  );
}

function ScreenerDirBadge({ direction }: { readonly direction: ZooDirection }) {
  const map = {
    long_short: { label: "LS", cls: "border-tm-accent text-tm-accent" },
    long_only: { label: "LO", cls: "border-tm-pos text-tm-pos" },
    short_only: { label: "SO", cls: "border-tm-neg text-tm-neg" },
  } as const;
  const { label, cls } = map[direction];
  return (
    <GlossaryTip term={label} underline={false}>
      <span
        className={`inline-block border px-1.5 py-px font-tm-mono text-xs tabular-nums ${cls}`}
      >
        {label}
      </span>
    </GlossaryTip>
  );
}

/* ── UNIVERSE.FILTER pane (with chip multi-select + presets) ─────── */

function UniverseFilterPane({
  availableSectors,
  sectorLoading,
  sectorFailed,
  onRetrySectors,
  selectedSectors,
  onToggleSector,
  onClearSectors,
  excludeInput,
  onExclude,
  minCap,
  onMinCap,
  maxCap,
  onMaxCap,
  asOfDate,
  onAsOfDate,
}: {
  readonly availableSectors: readonly string[];
  readonly sectorLoading: boolean;
  readonly sectorFailed: boolean;
  readonly onRetrySectors: () => void;
  readonly selectedSectors: ReadonlySet<string>;
  readonly onToggleSector: (s: string) => void;
  readonly onClearSectors: () => void;
  readonly excludeInput: string;
  readonly onExclude: (v: string) => void;
  readonly minCap: string;
  readonly onMinCap: (v: string) => void;
  readonly maxCap: string;
  readonly onMaxCap: (v: string) => void;
  readonly asOfDate: string;
  readonly onAsOfDate: (v: string) => void;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [tickerAdd, setTickerAdd] = useState("");

  const sectorTags = Array.from(selectedSectors);
  const sectorAvail = availableSectors.filter((s) => !selectedSectors.has(s));
  const sectorMeta = sectorLoading ? (zh ? "正在读取行业" : "Loading sectors")
    : sectorFailed ? (zh ? "行业读取失败" : "Could not load sectors")
    : availableSectors.length === 0
      ? (zh ? "暂无可筛选行业" : "No sectors available")
      : sectorTags.length > 0
        ? (zh ? `已选 ${sectorTags.length} / ${availableSectors.length} 个行业` : `${sectorTags.length} / ${availableSectors.length} sectors`)
        : zh
          ? "全部行业"
          : "all sectors";

  const capPresets: { label: string; value: string }[] = [
    { label: "10B", value: "10000000000" },
    { label: "100B", value: "100000000000" },
    { label: "1T", value: "1000000000000" },
  ];

  // Excluded tickers are derived from the comma-sep string the parent owns,
  // rendered as removable red tags (design lines 766-773).
  const excluded = Array.from(
    new Set(
      excludeInput
        .split(/[,，\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    ),
  );
  function addTicker() {
    const tickers = tickerAdd.split(/[,，\s]+/).map((ticker) => ticker.trim().toUpperCase()).filter(Boolean);
    if (tickers.length) onExclude([...new Set([...excluded, ...tickers])].join(", "));
    setTickerAdd("");
  }
  function removeTicker(tk: string) {
    onExclude(excluded.filter((x) => x !== tk).join(", "));
  }

  return (
    <TmPane title={zh ? "股票池与数据" : "Universe & data"} meta={sectorMeta}>
      <div className="flex flex-col gap-4 px-4 py-4">
        {/* Sectors — add via dropdown, selected shown as accent tags */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="font-tm-mono text-xs text-tm-muted">
              {zh ? "行业" : "Sectors"}
            </span>
            {sectorTags.length > 0 && (
              <TmButton
                variant="ghost"
                size="xs"
                onClick={onClearSectors}
                className="font-tm-mono text-xs"
              >
                {zh ? "清空" : "clear"}
              </TmButton>
            )}
          </div>
          {sectorFailed && <TmButton variant="secondary" size="xs" className="mb-2" onClick={onRetrySectors}>{zh ? "重试读取行业" : "Retry sectors"}</TmButton>}
          <div className="flex max-h-36 flex-wrap items-center gap-2 overflow-y-auto">
            <TmSelectMenu
              value=""
              onChange={onToggleSector}
              ariaLabel={zh ? "添加行业" : "Add sector"}
              placeholder={!sectorAvail.length ? sectorMeta : (zh ? "+ 添加行业…" : "+ Add sector…")}
              options={sectorAvail.map((sector) => ({ value: sector, label: screenerSectorLabel(sector, locale) }))}
              disabled={sectorLoading || !sectorAvail.length}
              size="md"
              buttonClassName="text-tm-accent"
            />
            {sectorTags.map((s) => (
              <span
                key={s}
                className="inline-flex items-center gap-1.5 border border-tm-accent bg-tm-accent-soft px-2 py-1 font-tm-mono text-xs text-tm-accent"
              >
                {screenerSectorLabel(s, locale)}
                <TmIconButton
                  label={zh ? `移除行业 ${screenerSectorLabel(s, locale)}` : `Remove sector ${s}`}
                  icon="✕"
                  onClick={() => onToggleSector(s)}
                  className="text-tm-muted hover:text-tm-fg"
                />
              </span>
            ))}
            {sectorTags.length === 0 && (
              <span className="font-tm-mono text-xs text-tm-muted">
                {zh ? "全部行业" : "all sectors"}
              </span>
            )}
          </div>
        </div>

        {/* Exclude tickers — removable red tags + add field */}
        <div>
          <div className="mb-2 font-tm-mono text-xs text-tm-muted">
            {zh ? "排除标的（逗号分隔）" : "Exclude tickers (comma-sep)"}
          </div>
          {excluded.length > 0 && <div className="flex max-h-24 flex-wrap items-center gap-2 overflow-y-auto">
            {excluded.map((tk) => (
              <span
                key={tk}
                className="inline-flex items-center gap-1.5 border border-tm-neg bg-tm-neg/10 px-2 py-0.5 font-tm-mono text-xs text-tm-neg"
              >
                {tk}
                <TmIconButton
                  label={zh ? `移除排除标的 ${tk}` : `Remove excluded ticker ${tk}`}
                  icon="✕"
                  onClick={() => removeTicker(tk)}
                  className="text-tm-muted hover:text-tm-neg"
                />
              </span>
            ))}
          </div>}
          <div className={`${excluded.length ? "mt-2 " : ""}flex gap-2`}>
            <TmInput
              value={tickerAdd}
              onChange={setTickerAdd}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  addTicker();
                }
              }}
              placeholder={zh ? "如 TSLA, AAPL" : "e.g. TSLA, AAPL"}
              aria-label={zh ? "输入要排除的股票代码" : "Ticker to exclude"}
              fieldSize="sm"
              className="min-w-0 flex-1"
              inputClassName="bg-tm-bg-3 font-tm-mono text-xs uppercase"
            />
            <TmButton
              onClick={addTicker}
              variant="secondary"
              size="sm"
              disabled={!tickerAdd.trim()}
              className="font-tm-mono text-xs"
            >
              {zh ? "排除" : "Exclude"}
            </TmButton>
          </div>
        </div>

        {/* Cap inputs with preset chips */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <CapInputWithPresets
            label={t(locale, "screener.universe.minCap")}
            value={minCap}
            onChange={onMinCap}
            presets={capPresets}
          />
          <CapInputWithPresets
            label={t(locale, "screener.universe.maxCap")}
            value={maxCap}
            onChange={onMaxCap}
            presets={capPresets}
          />
        </div>
        <div className="border-t border-tm-rule pt-4">
          <AsOfWithPresets value={asOfDate} onChange={onAsOfDate} label={t(locale, "screener.params.asOf")} hint={t(locale, "screener.params.asofHint")} />
        </div>
      </div>
    </TmPane>
  );
}

function CapInputWithPresets({
  label,
  value,
  onChange,
  presets,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (v: string) => void;
  readonly presets: readonly { label: string; value: string }[];
}) {
  const { locale } = useLocale();
  const cap = Number(value);
  const formatted = value.trim() && Number.isFinite(cap) && cap >= 1_000_000
    ? new Intl.NumberFormat(locale === "zh" ? "zh-CN" : "en-US", { notation: "compact", maximumSignificantDigits: 4 }).format(cap)
    : null;
  return (
    <div className="flex flex-col gap-1.5">
      <TmInput
        label={label}
        value={value}
        onChange={onChange}
        placeholder={locale === "zh" ? "不限" : "No limit"}
        type="number"
      />
      <div className="flex flex-wrap items-center gap-1">
        {formatted && <span className="order-last ml-auto font-tm-mono text-xs tabular-nums text-tm-fg-2">≈ ${formatted}</span>}
        {presets.map((p) => (
          <TmChip
            key={p.value}
            on={value === p.value}
            onClick={() => onChange(value === p.value ? "" : p.value)}
          >
            {p.label}
          </TmChip>
        ))}
      </div>
    </div>
  );
}

/* ── COMBINE.PARAMS pane (with preset chips) ──────────────────────── */

function CombineParamsPane({
  lookback,
  onLookback,
  topN,
  onTopN,
  combineMethod,
  onCombineMethod,
  neutralize,
  onNeutralize,
}: {
  readonly lookback: number;
  readonly onLookback: (v: number) => void;
  readonly topN: number;
  readonly onTopN: (v: number) => void;
  readonly combineMethod: CombineMethod;
  readonly onCombineMethod: (v: CombineMethod) => void;
  readonly neutralize: "none" | "sector";
  readonly onNeutralize: (v: "none" | "sector") => void;
}) {
  const { locale } = useLocale();
  const methods: readonly { value: CombineMethod; labelKey: string }[] = [
    { value: "equal_z", labelKey: "screener.params.combineEqualZ" },
    { value: "ic_weighted", labelKey: "screener.params.combineIcWeighted" },
    { value: "user_weighted", labelKey: "screener.params.combineUserWeighted" },
  ];

  const lookbackPresets = [30, 60, 120, 252];
  const topNPresets = [10, 20, 50, 100];

  return (
    <TmPane title={locale === "zh" ? "组合参数" : "Combination"} className="border-t border-tm-rule">
      <div className="flex flex-col gap-4 px-4 py-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <SliderWithPresets
            label={t(locale, "screener.params.lookback")}
            min={10}
            max={252}
            step={1}
            value={lookback}
            unit={locale === "zh" ? "天" : "d"}
            onChange={onLookback}
            presets={lookbackPresets}
          />
          <SliderWithPresets
            label={t(locale, "screener.params.topN")}
            min={5}
            max={100}
            step={5}
            value={topN}
            onChange={onTopN}
            presets={topNPresets}
          />
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="min-w-0">
            <span className="mb-1.5 block font-tm-mono text-xs font-semibold text-tm-muted">{t(locale, "screener.params.combine")}</span>
            <TmSelectMenu
              value={combineMethod}
              onChange={(value) => onCombineMethod(value as CombineMethod)}
              ariaLabel={t(locale, "screener.params.combine")}
              options={methods.map((method) => ({ value: method.value, label: t(locale, method.labelKey as Parameters<typeof t>[1]) }))}
              className="w-full"
              buttonClassName="w-full"
            />
          </div>
          <div className="min-w-0">
            <span className="mb-1.5 block font-tm-mono text-xs font-semibold text-tm-muted">{t(locale, "backtest.form.neutralize")}</span>
            <TmSelectMenu
              value={neutralize}
              onChange={(value) => onNeutralize(value as "none" | "sector")}
              ariaLabel={t(locale, "backtest.form.neutralize")}
              options={(["none", "sector"] as const).map((method) => ({ value: method, label: t(locale, `backtest.form.neutralize.${method}`) }))}
              className="w-full"
              buttonClassName="w-full"
            />
          </div>
        </div>
      </div>
    </TmPane>
  );
}

function SliderWithPresets({
  label,
  value,
  min,
  max,
  step = 1,
  unit = "",
  onChange,
  presets,
}: {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly step?: number;
  readonly unit?: string;
  readonly onChange: (n: number) => void;
  readonly presets: readonly number[];
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <TmRange
        label={label}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={onChange}
        formatValue={(current) => `${current}${unit}`}
      />
      <div className="flex flex-wrap items-center gap-1">
        {presets.map((p) => (
          <TmChip key={p} on={value === p} onClick={() => onChange(p)}>
            {p}
            {unit}
          </TmChip>
        ))}
      </div>
    </div>
  );
}

function AsOfWithPresets({
  value,
  onChange,
  label,
  hint,
}: {
  readonly value: string;
  readonly onChange: (v: string) => void;
  readonly label: string;
  readonly hint: string;
}) {
  const { locale } = useLocale();
  // Compute preset dates relative to today. "today" sends empty (panel
  // last day) so we don't ship a date the panel might not cover.
  function offsetDate(daysBack: number): string {
    const d = new Date();
    d.setDate(d.getDate() - daysBack);
    return d.toISOString().slice(0, 10);
  }
  const presets: { label: string; value: string }[] = [
    { label: locale === "zh" ? "最新可用" : "Latest available", value: "" },
    { label: locale === "zh" ? "7 天前" : "−7d", value: offsetDate(7) },
    { label: locale === "zh" ? "30 天前" : "−30d", value: offsetDate(30) },
    { label: locale === "zh" ? "90 天前" : "−90d", value: offsetDate(90) },
  ];
  return (
    <div className="flex flex-col gap-1.5">
      <TmInput
        label={label}
        value={value}
        onChange={onChange}
        placeholder="YYYY-MM-DD"
        hint={hint}
      />
      <div className="flex flex-wrap items-center gap-1">
        {presets.map((p) => (
          <TmChip key={p.label} on={value === p.value} onClick={() => onChange(p.value)}>
            {p.label}
          </TmChip>
        ))}
      </div>
    </div>
  );
}

/* ── RESULTS pane ─────────────────────────────────────────────────── */

function ResultsPane({
  result,
  arrivalRunId,
  universeSize,
  expandedTicker,
  onExpand,
  onExport,
}: {
  readonly result: ScreenerResponse;
  readonly arrivalRunId: number | null;
  readonly universeSize: number | null;
  readonly expandedTicker: string | null;
  readonly onExpand: (t: string | null) => void;
  readonly onExport: () => void;
}) {
  const { locale } = useLocale();
  const recs = result.recommendations;
  const [page, setPage] = useState(1);
  const pageSize = 10;
  const currentPage = Math.min(page, Math.max(1, Math.ceil(recs.length / pageSize)));
  const visibleRecs = recs.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  const { isWatched } = useWatchlist();
  const subtitle = t(locale, "screener.results.subtitle").replace(
    "{n}",
    String(recs.length),
  );
  const composites = recs.map((r) => r.composite_score);
  const meanComposite =
    composites.length > 0
      ? composites.reduce((a, b) => a + b, 0) / composites.length
      : null;
  const topScore = composites[0] ?? null;
  const eligible = result.metadata.n_eligible_tickers;
  const eligRate =
    universeSize && universeSize > 0 ? (eligible / universeSize) * 100 : null;

  return (
    <TmPane
      title={<ResultArrival runId={arrivalRunId}>{locale === "zh" ? "选股结果" : "SCREENER.RESULTS"}</ResultArrival>}
      meta={locale === "zh" ? `${recs.length} 只候选 · ${result.metadata.method}` : `${recs.length} TOP · ${result.metadata.method}`}
    >
      <TmKpiGrid>
        <TmKpi
          label={<GlossaryTip term="N_UNIVERSE">{locale === "zh" ? "股票池总数" : "N_UNIVERSE"}</GlossaryTip>}
          value={universeSize != null ? universeSize.toString() : "—"}
          sub={locale === "zh" ? "完整 SP500 面板" : "full SP500 panel"}
        />
        <TmKpi
          label={<GlossaryTip term="N_ELIGIBLE">{locale === "zh" ? "合格股票" : "N_ELIGIBLE"}</GlossaryTip>}
          value={eligible.toString()}
          sub={locale === "zh" ? "有可用的加权因子评分" : "has a weighted factor score"}
        />
        <TmKpi
          label={<GlossaryTip term="ELIG_RATE">{locale === "zh" ? "合格率" : "ELIG_RATE"}</GlossaryTip>}
          value={eligRate != null ? `${eligRate.toFixed(1)}%` : "—"}
          tone={
            eligRate == null ? "default" : eligRate > 50 ? "pos" : "warn"
          }
          sub={locale === "zh" ? "合格数 / 总数" : "elig / universe"}
        />
        <TmKpi
          label={<GlossaryTip term="TOP_SCORE">{locale === "zh" ? "最高综合分" : "TOP_SCORE"}</GlossaryTip>}
          value={topScore?.toFixed(3) ?? "—"}
          tone={topScore === null ? "default" : topScore > 0 ? "pos" : "neg"}
          sub={locale === "zh" ? "排名第 1" : "rank #1"}
        />
        <TmKpi
          label={<GlossaryTip term="AVG_SCORE">{locale === "zh" ? "平均综合分" : "AVG_SCORE"}</GlossaryTip>}
          value={meanComposite?.toFixed(3) ?? "—"}
          tone={meanComposite === null ? "default" : meanComposite > 0 ? "pos" : "neg"}
          sub={locale === "zh" ? `${recs.length} 只候选` : `${recs.length} basket`}
        />
        <TmKpi
          label={locale === "zh" ? "组合方法" : "METHOD"}
          value={result.metadata.method.toUpperCase()}
          sub={locale === "zh" ? "因子合成方式" : "combine"}
        />
      </TmKpiGrid>

      <div className="flex items-center justify-between border-t border-tm-rule bg-tm-bg-2 px-3 py-1.5">
        <span className="font-tm-mono text-xs text-tm-muted">
          {subtitle}
        </span>
        <TmButton
          variant="ghost"
          onClick={onExport}
          className="-my-1 h-6 px-2 text-xs"
        >
          {t(locale, "screener.results.exportCsv")}
        </TmButton>
      </div>

      {recs.length === 0 ? (
        <p className="px-3 py-6 text-center font-tm-mono text-xs text-tm-muted">
          {t(locale, "screener.results.empty")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <div
            className="grid min-w-[800px] gap-px bg-tm-rule"
            style={{
              gridTemplateColumns:
                "48px minmax(80px, 100px) minmax(140px, 1fr) minmax(80px, 100px) minmax(80px, 100px) 32px",
            }}
          >
            <RHeader>{t(locale, "screener.results.colRank")}</RHeader>
            <RHeader>{t(locale, "screener.results.colTicker")}</RHeader>
            <RHeader>{t(locale, "screener.results.colSector")}</RHeader>
            <RHeader align="right">{t(locale, "screener.results.colCap")}</RHeader>
            <RHeader align="right">
              {t(locale, "screener.results.colComposite")}
            </RHeader>
            <RHeader>·</RHeader>
            {visibleRecs.map((r) => {
              const isOpen = expandedTicker === r.ticker;
              return (
                <Fragment key={r.ticker}>
                  <RCell>
                    <span className="text-tm-muted">
                      {String(r.rank).padStart(2, "0")}
                    </span>
                  </RCell>
                  <RCell>
                    <span className="font-semibold text-tm-accent">
                      {isWatched(r.ticker) ? (
                        <WatchlistStar className="mr-1 inline-block h-2.5 w-2.5 align-middle text-tm-accent" />
                      ) : null}
                      {r.ticker}
                    </span>
                  </RCell>
                  <RCell>
                    <span className="text-tm-fg-2">{screenerSectorLabel(r.sector, locale)}</span>
                  </RCell>
                  <RCell align="right">
                    <span className="tabular-nums text-tm-muted">
                      {r.cap != null ? formatCap(r.cap) : "—"}
                    </span>
                  </RCell>
                  <RCell align="right">
                    <span
                      className={`tabular-nums ${r.composite_score >= 0 ? "text-tm-pos" : "text-tm-neg"}`}
                    >
                      {r.composite_score >= 0 ? "+" : ""}
                      {r.composite_score.toFixed(3)}
                    </span>
                  </RCell>
                  <RCell align="right">
                    <TmIconButton
                      label={locale === "zh" ? `${isOpen ? "收起" : "展开"} ${r.ticker}` : `${isOpen ? "Collapse" : "Expand"} ${r.ticker}`}
                      aria-expanded={isOpen}
                      icon={isOpen ? "▾" : "▸"}
                      onClick={() => onExpand(isOpen ? null : r.ticker)}
                      className="font-tm-mono text-tm-muted hover:text-tm-accent"
                    />
                  </RCell>
                  {isOpen && (
                    <div
                      className="bg-tm-bg-2 px-3 py-3"
                      style={{ gridColumn: "1 / -1" }}
                    >
                      <ContributionBars
                        scores={r.per_factor_scores}
                        diagnostics={result.factor_diagnostics}
                      />
                    </div>
                  )}
                </Fragment>
              );
            })}
          </div>
        </div>
      )}
      {recs.length > pageSize && (
        <TmPagination
          page={currentPage}
          pageSize={pageSize}
          totalItems={recs.length}
          pageSizeOptions={[pageSize]}
          labels={{
            navigation: locale === "zh" ? "候选股分页" : "Candidate pagination",
            previous: "←",
            previousAriaLabel: locale === "zh" ? "上一页" : "Previous page",
            next: "→",
            nextAriaLabel: locale === "zh" ? "下一页" : "Next page",
            page: (current, total) => locale === "zh" ? `第 ${current}/${total} 页` : `PAGE ${current}/${total}`,
            pageSize: locale === "zh" ? "每页" : "Page size",
            total: (total) => locale === "zh" ? `共 ${total} 只候选` : `${total} candidates`,
          }}
          onPageChange={(next) => { setPage(next); onExpand(null); }}
          onPageSizeChange={() => { setPage(1); onExpand(null); }}
        />
      )}
    </TmPane>
  );
}

function RHeader({
  children,
  align = "left",
}: {
  readonly children: React.ReactNode;
  readonly align?: "left" | "right";
}) {
  return (
    <div
      className={`bg-tm-bg-2 px-2 py-1.5 font-tm-mono text-xs font-semibold uppercase tracking-[0.06em] text-tm-muted ${
        align === "right" ? "text-right" : ""
      }`}
    >
      {children}
    </div>
  );
}

function RCell({
  children,
  align = "left",
}: {
  readonly children: React.ReactNode;
  readonly align?: "left" | "right";
}) {
  return (
    <div
      className={`flex min-h-8 min-w-0 items-center bg-tm-bg px-2 py-1 font-tm-mono text-xs ${
        align === "right" ? "justify-end" : ""
      }`}
    >
      {children}
    </div>
  );
}

function ContributionBars({
  scores,
  diagnostics,
}: {
  readonly scores: ScreenerResponse["recommendations"][number]["per_factor_scores"];
  readonly diagnostics: ScreenerResponse["factor_diagnostics"];
}) {
  const max = Math.max(0.1, ...scores.map((s) => Math.abs(s.contribution)));
  return (
    <div className="flex flex-col gap-1">
      {scores.map((s) => {
        const diag = diagnostics[s.factor_idx];
        const pct = (Math.abs(s.contribution) / max) * 100;
        const positive = s.contribution >= 0;
        return (
          <div
            key={s.factor_idx}
            className="flex items-center gap-3 font-tm-mono text-xs"
          >
            <code
              className="w-48 truncate text-tm-fg"
              title={diag?.expression ?? ""}
            >
              {diag?.expression ?? `factor[${s.factor_idx}]`}
            </code>
            <div className="relative flex h-3 flex-1 items-center bg-tm-bg-3">
              <div
                className="absolute left-1/2 h-full w-px bg-tm-rule-2"
                aria-hidden="true"
              />
              <div
                className={`absolute h-full ${positive ? "bg-tm-pos" : "bg-tm-neg"}`}
                style={{
                  [positive ? "left" : "right"]: "50%",
                  width: `${pct / 2}%`,
                }}
              />
            </div>
            <span
              className={`w-16 text-right tabular-nums ${positive ? "text-tm-pos" : "text-tm-neg"}`}
            >
              {s.contribution >= 0 ? "+" : ""}
              {s.contribution.toFixed(3)}
            </span>
            <span className="w-14 text-right tabular-nums text-tm-muted">
              z={s.z?.toFixed(2) ?? "—"}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/* ── RECS.SECTORS pane ────────────────────────────────────────────── */

function RecsSectorsPane({
  breakdown,
  totalRecs,
  warn,
}: {
  readonly breakdown: readonly AggregateBucket[];
  readonly totalRecs: number;
  readonly warn: boolean;
}) {
  const { locale } = useLocale();
  return (
    <TmPane
      title={locale === "zh" ? "候选股行业分布" : "RECS.SECTORS"}
      meta={locale === "zh" ? `${breakdown.length} 个行业 · ${totalRecs} 只候选` : `${breakdown.length} GROUPS · ${totalRecs} TOP-N`}
    >
      {breakdown.length === 0 ? (
        <p className="px-3 py-3 font-tm-mono text-xs text-tm-muted">
          {t(locale, "screener.sectors.empty")}
        </p>
      ) : (
        <ul className="flex flex-col">
          {breakdown.map((b, i) => {
            const isMax = i === 0;
            const tone =
              warn && isMax
                ? "text-tm-warn"
                : isMax
                  ? "text-tm-accent"
                  : "text-tm-fg-2";
            const barClass =
              warn && isMax ? "bg-tm-warn" : "bg-tm-accent";
            return (
              <li
                key={b.label}
                className="grid items-center gap-3 border-b border-tm-rule px-3 py-1 last:border-b-0"
                style={{
                  gridTemplateColumns: "minmax(140px, 180px) 1fr 50px 50px",
                }}
              >
                <span className={`truncate font-tm-mono text-xs ${tone}`}>
                  {screenerSectorLabel(b.label, locale)}
                </span>
                <div className="relative h-3 w-full bg-tm-bg-2">
                  <div
                    className={`h-full opacity-60 ${barClass}`}
                    style={{ width: `${b.share * 100}%` }}
                  />
                </div>
                <span className="text-right font-tm-mono text-xs tabular-nums text-tm-fg-2">
                  {b.count}
                </span>
                <span className="text-right font-tm-mono text-xs tabular-nums text-tm-muted">
                  {(b.share * 100).toFixed(0)}%
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </TmPane>
  );
}

/* ── RECS.CAPMIX pane ─────────────────────────────────────────────── */

function RecsCapMixPane({
  breakdown,
  totalRecs,
  unknownCount,
}: {
  readonly breakdown: readonly AggregateBucket[];
  readonly totalRecs: number;
  readonly unknownCount: number;
}) {
  const { locale } = useLocale();
  // When every recommendation lacks a cap value (panel.cap all-NaN), 5
  // empty bars look broken. Show a single empty-state instead so the
  // user knows it's a data gap, not a UI hang.
  const allUnknown = totalRecs > 0 && unknownCount === totalRecs;

  if (allUnknown) {
    return (
      <TmPane title={locale === "zh" ? "候选股市值结构" : "RECS.CAPMIX"} meta={locale === "zh" ? "无市值数据" : "NO CAP DATA"}>
        <div className="flex flex-col gap-1.5 px-3 py-3 font-tm-mono text-xs">
          <p className="text-tm-warn">
            {t(locale, "screener.capmix.warn").replace("{n}", String(totalRecs))}
          </p>
          <p className="leading-relaxed text-tm-muted">
            {t(locale, "screener.capmix.descP1")}{" "}
            <code className="text-tm-fg-2">cap</code>{" "}
            {t(locale, "screener.capmix.descP2")}{" "}
            <code className="text-tm-fg-2">close × shares_outstanding</code>
            {t(locale, "screener.capmix.descP3")}{" "}
            <code>cshoq</code>{" "}
            {t(locale, "screener.capmix.descP4")}
          </p>
        </div>
      </TmPane>
    );
  }

  const unknownShare = totalRecs > 0 ? unknownCount / totalRecs : 0;
  const meta = locale === "zh"
    ? `5 档 · ${totalRecs} 只候选${unknownCount ? ` · ${unknownCount} 只缺失` : ""}`
    : unknownCount ? `5 BUCKETS · ${totalRecs} TOP-N · ${unknownCount} UNKNOWN` : `5 BUCKETS · ${totalRecs} TOP-N`;
  return (
    <TmPane title={locale === "zh" ? "候选股市值结构" : "RECS.CAPMIX"} meta={meta}>
      <ul className="flex flex-col">
        {breakdown.map((b) => (
          <li
            key={b.label}
            className="grid items-center gap-3 border-b border-tm-rule px-3 py-1 last:border-b-0"
            style={{
              gridTemplateColumns: "minmax(80px, 100px) 1fr 50px 50px",
            }}
          >
            <span className="font-tm-mono text-xs text-tm-info">
              {b.label}
            </span>
            <div className="relative h-3 w-full bg-tm-bg-2">
              <div
                className="h-full bg-tm-info opacity-60"
                style={{ width: `${b.share * 100}%` }}
              />
            </div>
            <span className="text-right font-tm-mono text-xs tabular-nums text-tm-fg-2">
              {b.count}
            </span>
            <span className="text-right font-tm-mono text-xs tabular-nums text-tm-muted">
              {(b.share * 100).toFixed(0)}%
            </span>
          </li>
        ))}
        {unknownCount > 0 && (
          <li
            className="grid items-center gap-3 border-b border-tm-rule bg-tm-bg-2 px-3 py-1 last:border-b-0"
            style={{
              gridTemplateColumns: "minmax(80px, 100px) 1fr 50px 50px",
            }}
          >
            <span className="font-tm-mono text-xs text-tm-warn">
              UNKNOWN
            </span>
            <div className="relative h-3 w-full bg-tm-bg-3">
              <div
                className="h-full bg-tm-warn opacity-50"
                style={{ width: `${unknownShare * 100}%` }}
              />
            </div>
            <span className="text-right font-tm-mono text-xs tabular-nums text-tm-fg-2">
              {unknownCount}
            </span>
            <span className="text-right font-tm-mono text-xs tabular-nums text-tm-warn">
              {(unknownShare * 100).toFixed(0)}%
            </span>
          </li>
        )}
      </ul>
    </TmPane>
  );
}

/* ── AGGREGATE.CONTRIBUTION pane ──────────────────────────────────── */

function AggregateContributionPane({
  rows,
  diagnostics,
}: {
  readonly rows: readonly FactorContributionRow[];
  readonly diagnostics: ScreenerResponse["factor_diagnostics"];
}) {
  const { locale } = useLocale();
  const maxAbs = rows[0]?.absSum ?? 1;
  return (
    <TmPane
      title={locale === "zh" ? "组合因子贡献" : "AGGREGATE.CONTRIBUTION"}
      meta={locale === "zh" ? `${rows.length} 个因子 · 候选组合绝对贡献合计` : `${rows.length} FACTORS · sum |contribution| across top-N`}
    >
      <ul className="flex flex-col">
        {rows.map((r) => {
          const diag = diagnostics[r.factor_idx];
          const widthPct = (r.absSum / maxAbs) * 100;
          const netPositive = r.netSum >= 0;
          return (
            <li
              key={r.factor_idx}
              className="grid items-center gap-3 border-b border-tm-rule px-3 py-1.5 last:border-b-0"
              style={{
                gridTemplateColumns:
                  "minmax(220px, 320px) 1fr minmax(80px, 100px) 50px",
              }}
            >
              <span
                className="truncate font-tm-mono text-xs text-tm-accent"
                title={diag?.expression ?? `factor[${r.factor_idx}]`}
              >
                {diag?.expression ?? `factor[${r.factor_idx}]`}
              </span>
              <div className="relative h-3 w-full bg-tm-bg-2">
                <div
                  className={`h-full opacity-70 ${netPositive ? "bg-tm-pos" : "bg-tm-neg"}`}
                  style={{ width: `${widthPct}%` }}
                />
              </div>
              <span
                className={`text-right font-tm-mono text-xs tabular-nums ${netPositive ? "text-tm-pos" : "text-tm-neg"}`}
              >
                {netPositive ? "+" : ""}
                {r.netSum.toFixed(3)}
              </span>
              <span className="text-right font-tm-mono text-xs tabular-nums text-tm-muted">
                {(r.share * 100).toFixed(0)}%
              </span>
            </li>
          );
        })}
      </ul>
      <p className="border-t border-tm-rule px-3 py-1.5 font-tm-mono text-xs leading-relaxed text-tm-muted">
        {t(locale, "screener.contribution.footer1")}{" "}
        {t(locale, "screener.contribution.footer2")}
      </p>
    </TmPane>
  );
}

/* ── DIAGNOSTICS pane (with IC + n_eligible bars) ─────────────────── */

function DiagnosticsPane({
  diagnostics,
  universeSize,
}: {
  readonly diagnostics: ScreenerResponse["factor_diagnostics"];
  readonly universeSize: number | null;
}) {
  const { locale } = useLocale();
  // IC bar scale: max(|ic|) across diagnostics, floored at 0.05 so a
  // tiny-IC factor doesn't visually dominate by being normalized to full.
  const maxAbsIc = Math.max(
    0.05,
    ...diagnostics.map((d) => Math.abs(d.in_window_ic)),
  );
  const denom = universeSize && universeSize > 0 ? universeSize : null;
  return (
    <TmPane
      title={locale === "zh" ? "因子诊断" : "SCREENER.DIAGNOSTICS"}
      meta={locale === "zh" ? `${diagnostics.length} 个因子` : `${diagnostics.length} FACTORS`}
    >
      <div className="overflow-x-auto">
        <div
          className="grid min-w-[840px] gap-px bg-tm-rule"
          style={{
            gridTemplateColumns:
              "1fr minmax(140px, 180px) minmax(80px, 100px) minmax(160px, 200px)",
          }}
        >
          <RHeader>{t(locale, "screener.diagnostics.colExpr")}</RHeader>
          <RHeader>{t(locale, "screener.diagnostics.colIc")}</RHeader>
          <RHeader align="right">
            {t(locale, "screener.diagnostics.colWeight")}
          </RHeader>
          <RHeader>{t(locale, "screener.diagnostics.colEligible")}</RHeader>
          {diagnostics.map((d) => {
            const ic = d.in_window_ic;
            const icPct = (Math.abs(ic) / maxAbsIc) * 100;
            const positive = ic >= 0;
            const eligPct = denom ? (d.n_eligible / denom) * 100 : null;
            return (
              <Fragment key={d.factor_idx}>
                <RCell>
                  <span
                    className="block truncate text-tm-fg-2"
                    title={d.expression}
                  >
                    {d.expression}
                  </span>
                </RCell>
                <div className="flex items-center gap-2 bg-tm-bg px-2 py-1 font-tm-mono">
                  <div className="relative flex h-3 flex-1 items-center bg-tm-bg-3">
                    <div
                      className="absolute left-1/2 h-full w-px bg-tm-rule-2"
                      aria-hidden="true"
                    />
                    <div
                      className={`absolute h-full ${positive ? "bg-tm-pos" : "bg-tm-neg"}`}
                      style={{
                        [positive ? "left" : "right"]: "50%",
                        width: `${icPct / 2}%`,
                      }}
                    />
                  </div>
                  <span
                    className={`w-12 text-right text-xs tabular-nums ${positive ? "text-tm-pos" : "text-tm-neg"}`}
                  >
                    {ic.toFixed(3)}
                  </span>
                </div>
                <RCell align="right">
                  <span className="tabular-nums text-tm-fg">
                    {(d.used_weight * 100).toFixed(1)}%
                  </span>
                </RCell>
                <div className="flex items-center gap-2 bg-tm-bg px-2 py-1 font-tm-mono">
                  <div className="relative flex h-3 flex-1 items-center bg-tm-bg-2">
                    {eligPct != null && (
                      <div
                        className="h-full bg-tm-info opacity-60"
                        style={{ width: `${eligPct}%` }}
                      />
                    )}
                  </div>
                  <span className="w-16 text-right text-xs tabular-nums text-tm-muted">
                    {d.n_eligible}
                    {eligPct != null
                      ? ` / ${eligPct.toFixed(0)}%`
                      : ""}
                  </span>
                </div>
              </Fragment>
            );
          })}
        </div>
      </div>
    </TmPane>
  );
}

/* ── Helpers ──────────────────────────────────────────────────────── */

function formatCap(cap: number): string {
  if (cap >= 1e12) return `${(cap / 1e12).toFixed(2)}T`;
  if (cap >= 1e9) return `${(cap / 1e9).toFixed(1)}B`;
  if (cap >= 1e6) return `${(cap / 1e6).toFixed(0)}M`;
  return cap.toFixed(0);
}
