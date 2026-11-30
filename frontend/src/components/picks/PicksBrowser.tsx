"use client";

// Client shell for /picks: the server component hands us the initial
// top-50 board, and this layers a debounced ticker search on top that
// re-queries /api/picks/lean. A search widens the limit to 600 so a match
// anywhere in the full ~557-ticker universe (including slow-only "partial"
// rows) is reachable, not just the top of the default board.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  fetchPicks,
  type FactorMode,
  type PicksResponse,
  type PicksSide,
  type RatingCard,
} from "@/lib/api/picks";
import PicksTable from "./PicksTable";
import { RECOMMENDATION_BOARD_SIZE } from "./paper-order-source";
import PremarketReview from "./PremarketReview";
import { fetchPaperAccount } from "@/lib/api/paper";
import RefreshButton from "./RefreshButton";
import BasketEdgeStrip from "./BasketEdgeStrip";
import InvestmentEvidence from "./InvestmentEvidence";
import ResearchRecords from "./ResearchRecords";
import TimezoneMenu from "./TimezoneMenu";
import { useTimezonePreference } from "@/hooks/useTimezonePreference";
import { formatZonedDateTime } from "@/lib/format-datetime";
import { loadPicksView, storePicksView, clearPicksView, type PicksViewState } from "@/lib/picks-view-state";
import { TmTooltip } from "@/components/tm/TmTooltip";
import { Info } from "lucide-react";
import ConvictionBand from "./ConvictionBand";
import { TmPane } from "@/components/tm/TmPane";
import { TmStatePane } from "@/components/tm/TmStatePane";
import {
  TmSubbar,
  TmSubbarKV,
  TmSubbarSep,
  TmStatusPill,
} from "@/components/tm/TmSubbar";
import { TmButton, TmDisclosureButton, TmLinkButton } from "@/components/tm/TmButton";
import { TmInput } from "@/components/tm/TmField";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import { useWatchlist } from "@/hooks/useWatchlist";
// Shared hook so a flip on Stock detail's AttributionTable / Radar
// propagates back here via the storage event broadcast inside the hook.
import { useFactorMode } from "@/hooks/useFactorMode";
import { useWorkflowUser } from "@/hooks/useWorkflowUser";
import { PaperUserScope } from "./PaperUserScope";
import { useToast } from "@/components/ui/toast";
import { picksSnapshotStatus } from "@/lib/picks-freshness";
import {
  DISPATCH_EVENT,
  isInFlight,
  loadDispatch,
  loadSnapshot,
  REFRESH_SETTLED_EVENT,
  saveSnapshot,
  type RefreshSettledDetail,
} from "@/lib/dispatch-state";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";
import { picksEntryHref, picksStockHref } from "@/components/stock/stock-navigation";

type PicksData = PicksResponse;
type PicksQuery = { search: string; mode: FactorMode; side: PicksSide };
type SavedView = PicksViewState & { entry?: string; resultQuery?: PicksQuery; tableScrollLeft?: number };
type PicksBrowserProps = { initialData: PicksData; initialMode?: FactorMode; initialSide?: PicksSide };

function sameQuery(a: PicksQuery, b: PicksQuery) {
  return a.search === b.search && a.mode === b.mode && a.side === b.side;
}

export default function PicksBrowser(props: PicksBrowserProps) {
  const { userId, pending } = useWorkflowUser();
  const [account, setAccount] = useState<{ owner: string | null | undefined; generation: number }>({
    owner: undefined, generation: 0,
  });
  // The first session response adds account controls to the public board.
  // Only an actual change of owner should discard the board and its drafts.
  if (!pending && account.owner !== userId) {
    setAccount({ owner: userId, generation: account.generation + (account.owner === undefined ? 0 : 1) });
  }
  return <PicksBrowserView key={account.generation} {...props} userId={userId} pending={pending} />;
}

function PicksBrowserView({
  initialData,
  initialMode,
  initialSide = "long",
  userId,
  pending,
}: PicksBrowserProps & { userId: string | null; pending: boolean }) {
  const [data, setData] = useState<PicksData>(initialData);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  // SHORT (12d/60d, default — short-line/intraday-aligned) vs LONG (252d/126d,
  // academic). Hook handles SSR-safe hydration + cross-tab + same-tab storage
  // event broadcast so AttributionTable's pill on Stock detail flips here.
  const [preferredMode, setFactorMode] = useFactorMode();
  const [linkedMode, setLinkedMode] = useState(initialMode);
  const factorMode = linkedMode ?? preferredMode;
  // P1-2: long = top-N by composite (highest-conviction longs, the SSR
  // default), short = bottom-N (most bearish UW/SELL names the top view
  // never surfaces). A link from Paper can select either board.
  const [side, setSide] = useState<PicksSide>(initialSide);
  const [simPositions, setSimPositions] = useState<ReadonlyMap<string, number>>(new Map());
  const [paperCash, setPaperCash] = useState<number | undefined>();
  const [showResearch, setShowResearch] = useState(false);
  const [records, setRecords] = useState<{ card?: RatingCard } | null>(null);
  const [pagination, setPagination] = useState({ page: 1, pageSize: 10 });
  const paginationRef = useRef(pagination);
  paginationRef.current = pagination;
  const restoreRef = useRef<SavedView | null>(null);
  const editedView = useRef(false);
  const [viewReady, setViewReady] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  // The server-rendered field can already contain text when React attaches.
  useLayoutEffect(() => {
    const typed = searchInput.current?.value;
    if (typed) {
      editedView.current = true;
      setViewReady(true);
      setSearch(typed);
    }
  }, []);
  const rootRef = useRef<HTMLDivElement>(null);
  const entry = picksEntryHref(initialMode, initialSide);
  const stockHref = (ticker: string) => picksStockHref(ticker, initialMode, initialSide);
  const { timeZone, preference, localZone, ready: zoneReady } = useTimezonePreference();
  const [showMethod, setShowMethod] = useState(false);
  const [resultQuery, setResultQuery] = useState<PicksQuery>({
    search: "", mode: initialMode ?? "short", side: initialSide,
  });

  // Paper trading is now the standalone /paper route (V2), not an in-page
  // modal, so this is the sole source of the "held qty" badge on each pick
  // row: load once on mount, then refresh after any order placed from the
  // SimOrderDrawer quick-entry so the badge stays live without reopening
  // anything.
  const loadSimPositions = useCallback(async () => {
    if (!userId || !rootRef.current) return;
    try {
      const acct = await fetchPaperAccount(userId);
      if (!rootRef.current) return;
      setSimPositions(new Map(acct.positions.map((p) => [p.ticker, p.qty])));
      setPaperCash(acct.available_cash);
    } catch {
      if (!rootRef.current) return;
      setSimPositions(new Map());
      setPaperCash(undefined);
    }
  }, [userId]);

  useEffect(() => {
    void loadSimPositions();
  }, [loadSimPositions]);

  const { locale } = useLocale();
  const { toast } = useToast();
  const dismissOrder = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { dismissOrder.current?.(); }, []);
  const notifyOrder = (ticker: string) => {
    if (!userId || !rootRef.current) return;
    dismissOrder.current?.();
    const id = toast.success(locale === "zh" ? `${ticker} 模拟单已提交，请在模拟仓查看订单状态。` : `${ticker} paper order submitted. Check Paper Trading for its status.`);
    dismissOrder.current = () => toast.dismiss(id);
  };
  // Called once here, threaded down as a prop, so the localStorage read +
  // storage listener happen per-table rather than per-row.
  const { isWatched } = useWatchlist();

  // Generation counter discards stale fetch results when the user types
  // quickly. Without it, the response for "NV" can arrive AFTER "NVDA" and
  // overwrite the narrower result set with broader data, making subsequent
  // clicks navigate to the wrong ticker.
  const reqIdRef = useRef(0);
  const requestedSearch = search.trim().toUpperCase();
  const requestedQuery = { search: requestedSearch, mode: factorMode, side };
  const liveRef = useRef({ data, requestedQuery, resultQuery });
  liveRef.current = { data, requestedQuery, resultQuery };

  const runSearch = useCallback(
    async (query: PicksQuery) => {
      const reqId = reqIdRef.current + 1;
      reqIdRef.current = reqId;
      const isCurrent = () => reqId === reqIdRef.current && sameQuery(query, liveRef.current.requestedQuery);
      setLoading(true);
      setRequestError(null);
      try {
        // No query: default top-50 board. Query: widen to the full universe
        // so the match is found wherever it ranks.
        const next = await fetchPicks(
          query.search ? 600 : RECOMMENDATION_BOARD_SIZE,
          query.search || undefined,
          query.mode,
          query.side,
        );
        if (!isCurrent()) return;
        if (!sameQuery(query, liveRef.current.resultQuery)) {
          setPagination({ page: 1, pageSize: paginationRef.current.pageSize });
          const table = rootRef.current?.querySelector<HTMLElement>("[data-picks-scroll]");
          if (table) table.scrollTop = 0;
        }
        setData(next);
        setResultQuery(query);
      } catch (error) {
        if (isCurrent()) {
          setRequestError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (pending) return;
    if (editedView.current) {
      clearPicksView();
      setViewReady(true);
      return;
    }
    const saved: SavedView | null = restoreRef.current ?? loadPicksView(userId);
    if (saved && (saved.entry ?? "/picks") === entry) {
      clearPicksView();
      restoreRef.current = saved;
      setSearch(saved.search);
      setSide(saved.side);
      if (initialMode) setLinkedMode(saved.mode);
      else setFactorMode(saved.mode);
      setData(saved.data);
      setResultQuery(saved.resultQuery ?? { search: saved.search.trim().toUpperCase(), mode: saved.mode, side: saved.side });
      setPagination({ page: saved.page, pageSize: saved.pageSize });
    }
    setViewReady(true);
  }, [entry, initialMode, pending, setFactorMode, userId]);

  useEffect(() => {
    const saved = restoreRef.current;
    if (!viewReady || !saved) return;
    const frame = requestAnimationFrame(() => {
      const root = rootRef.current;
      const scrollHost = root?.closest("main") ?? document.scrollingElement;
      if (scrollHost) scrollHost.scrollTop = saved.scroll;
      const table = root?.querySelector<HTMLElement>("[data-picks-scroll]");
      if (table) {
        table.scrollTop = saved.tableScroll;
        table.scrollLeft = saved.tableScrollLeft ?? 0;
      }
      [...(root?.querySelectorAll<HTMLAnchorElement>("a[href^='/stock/']") ?? [])]
        .find(link => link.pathname === `/stock/${encodeURIComponent(saved.ticker)}` && link.getClientRects().length)
        ?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [viewReady]);

  useEffect(() => {
    if (!viewReady) return;
    const { requestedQuery: query, resultQuery: shown } = liveRef.current;
    const matches = sameQuery(query, shown);
    const frozen = isInFlight(loadDispatch()) && !query.search;
    const verify = !frozen && (!!restoreRef.current || initialData.stale);
    if (matches && !verify) restoreRef.current = null;
    setLoading(false);
    setRequestError(null);
    const id = !matches || verify ? setTimeout(() => {
      restoreRef.current = null;
      void runSearch(query);
    }, matches ? 0 : 300) : undefined;
    return () => {
      clearTimeout(id);
      ++reqIdRef.current;
    };
  }, [viewReady, requestedSearch, factorMode, side, runSearch, initialData.stale]);

  const onModeToggle = useCallback(() => {
    editedView.current = true;
    setViewReady(true);
    setLinkedMode(undefined);
    setFactorMode(factorMode === "short" ? "long" : "short");
  }, [factorMode, setFactorMode]);

  const onSideToggle = useCallback(() => {
    editedView.current = true;
    setViewReady(true);
    setSide((s) => (s === "long" ? "short" : "long"));
  }, []);

  // ── Refresh-window snapshot freeze (#4) ──────────────────────────────────
  // The board updates progressively over the ~18min dispatch window, so a
  // mid-window reload would otherwise show a different half-updated list each
  // time. PicksBrowser doesn't poll, so same-tab the list is frozen naturally;
  // the only thing that changes it mid-window is a page reload (SSR re-fetch).
  // So: on dispatch, snapshot the default board; on mount during the window,
  // serve that snapshot instead of the half-updated SSR data; only a terminal
  // backend publish audit releases the freeze and chooses the result banner.
  const [now, setNow] = useState(() => Date.now());
  const [refreshResult, setRefreshResult] =
    useState<RefreshSettledDetail | null>(null);
  // Gate localStorage-derived UI on mount so SSR and first client render agree
  // (loadDispatch returns null server-side but a value client-side -> mismatch).
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    setHydrated(true);
    // Mount: during an in-flight window, prefer the frozen snapshot over the
    // progressively-updating SSR data.
    if (!restoreRef.current && isInFlight(loadDispatch())) {
      const snap = loadSnapshot();
      if (snap?.mode === (initialMode ?? "short") && snap.side === initialSide) {
        setData(snap.data);
      }
    }
    const onDispatch = () => {
      // Snapshot the default board (no active search) for reload-freeze.
      const l = liveRef.current;
      if (!l.requestedQuery.search && !l.resultQuery.search) {
        saveSnapshot({ data: l.data, mode: l.resultQuery.mode, side: l.resultQuery.side });
      }
      setRefreshResult(null);
      setNow(Date.now());
    };
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const onSettled = (event: Event) => {
      const detail = (event as CustomEvent<RefreshSettledDetail>).detail;
      const l = liveRef.current;
      void runSearch(l.requestedQuery).finally(() => {
        if (!active) return;
        setRefreshResult(detail);
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => setRefreshResult(null), 12_000);
      });
    };
    window.addEventListener(DISPATCH_EVENT, onDispatch);
    window.addEventListener(REFRESH_SETTLED_EVENT, onSettled);
    const id = setInterval(() => {
      setNow(Date.now());
    }, 5000);
    return () => {
      active = false;
      clearTimeout(refreshTimer);
      window.removeEventListener(DISPATCH_EVENT, onDispatch);
      window.removeEventListener(REFRESH_SETTLED_EVENT, onSettled);
      clearInterval(id);
    };
    // Mount-only: refs carry the latest values into the listener/interval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runSearch, initialMode, initialSide]);

  const dispatch = hydrated ? loadDispatch() : null;
  const refreshing = isInFlight(dispatch, now);
  const refreshRemainingMin = dispatch
    ? Math.max(Math.ceil((dispatch.at + dispatch.etaMin * 60_000 - now) / 60_000), 0)
    : 0;

  const searching = !!requestedSearch;
  const queryMismatch = !sameQuery(resultQuery, requestedQuery);
  const verifyingReturn = !!restoreRef.current && (!refreshing || searching);
  const queryPending = loading || verifyingReturn || (queryMismatch && !requestError);
  const count = data.picks.length;
  const snapshotStatus = picksSnapshotStatus(data.as_of, data.stale);
  const snapshotStale = !data.tradable || snapshotStatus !== "current";
  const zoneLabel = !zoneReady ? "UTC" : preference === "local"
    ? (locale === "zh" ? `本地 ${localZone}` : `Local ${localZone}`)
    : preference === "Asia/Shanghai" ? (locale === "zh" ? "北京时间" : "Beijing")
    : preference === "America/New_York" ? (locale === "zh" ? "纽约交易所" : "New York exchange") : "UTC";
  const asOf = `${formatZonedDateTime(data.as_of, timeZone)} · ${zoneLabel}`;
  const rememberView = (event: React.MouseEvent) => {
    if (pending) return;
    const anchor = (event.target as HTMLElement).closest<HTMLAnchorElement>("a[href^='/stock/']");
    if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const scrollHost = rootRef.current?.closest("main") ?? document.scrollingElement;
    const table = rootRef.current?.querySelector<HTMLElement>("[data-picks-scroll]");
    const saved: SavedView = { version: 1, userId, ticker: decodeURIComponent(anchor.pathname.split("/").at(-1) ?? ""),
      search, mode: factorMode, side, ...pagination, data, entry, resultQuery,
      scroll: scrollHost?.scrollTop ?? window.scrollY,
      tableScroll: table?.scrollTop ?? 0,
      tableScrollLeft: table?.scrollLeft ?? 0 };
    storePicksView(saved);
  };

  const copy =
    locale === "zh"
      ? {
          picks: "选股",
          signals: resultQuery.search ? `${count} 条匹配` : `${count} 条信号`,
          asOf: "数据时间",
          marketDate: "交易所交易日",
          run: "快照",
          coverage: "覆盖率",
          stale: "推荐快照不可交易",
          placeholder: "搜索股票代码，如 NVDA",
          paneTitle: "候选明细",
          paneMeta: searching
            ? `“${search.trim().toUpperCase()}” 的搜索结果`
            : "真实信号优先，其后覆盖完整 universe（partial 行数据可能最旧 1 天）",
          loading: "正在更新候选…",
          empty: "没有匹配的股票代码",
          modeLabel: "决策策略",
          modeShort: "战术 5 日",
          modeLong: "战略 60 日",
          modeTip:
            "战术策略使用冻结的 5 日生产政策与校准。战略策略是独立冻结的 60 日前瞻验证政策，只使用 20 日以上原生周期信号，不沿用 5 日校准置信度。",
          sideLabel: "方向",
          sideLong: "做多榜",
          sideShort: "做空榜",
          sideTip:
            "做多榜按模型排名分从高到低排列；做空榜从低到高排列，展示偏空评级候选。排名与评级不是交易指令。点击切换方向。",
          metaLong:
            "模型排名分由高到低 · 不完整信号单独标注",
          metaShort:
            "模型排名分由低到高 · 偏空候选 UW／SELL",
        }
      : {
          picks: "PICKS",
          signals: resultQuery.search ? `${count} matches` : `${count} signals`,
          asOf: "AS OF",
          marketDate: "EXCHANGE SESSION",
          run: "RUN",
          coverage: "COVERAGE",
          stale: "SNAPSHOT NOT TRADABLE",
          placeholder: "Search ticker (e.g. NVDA)",
          paneTitle: "CANDIDATE DETAIL",
          paneMeta: searching
            ? `results for "${search.trim().toUpperCase()}"`
            : "real signals first, then the full universe (partial rows can be ~1d old)",
          loading: "Updating candidates…",
          empty: "No matching ticker",
          modeLabel: "DECISION POLICY",
          modeShort: "Tactical 5d",
          modeLong: "Strategic 60d",
          modeTip:
            "Tactical uses the frozen 5d production policy and calibration. Strategic is an independent frozen 60d forward-validation policy using only signals with 20d+ native horizons; it does not reuse the 5d calibrated confidence.",
          sideLabel: "SIDE",
          sideLong: "Longs",
          sideShort: "Shorts",
          sideTip:
            "Longs = the highest-composite names (strongest conviction). Shorts = the lowest-composite names (weakest / UW/SELL tier), which the default board never surfaces because they rank at the bottom of the universe. Click to toggle.",
          metaLong:
            "Highest model rank first · partial signals are marked",
          metaShort:
            "Lowest model rank first · bearish candidates UW / SELL",
        };

  const directionalCount = data.picks.filter((card) =>
    resultQuery.side === "short" ? ["UW", "SELL"].includes(card.rating) : ["BUY", "OW"].includes(card.rating),
  ).length;

  return (
    <PaperUserScope.Provider value={{ userId, notifyOrder }}>
    <div ref={rootRef} onClickCapture={rememberView}>
      <WorkbenchHeader
        eyebrow={`01 · ${locale === "zh" ? "理解变化" : "UNDERSTAND CHANGES"}`}
        title={locale === "zh" ? "今日组合决策" : "Today’s Portfolio Decision"}
        subtitle={locale === "zh" ? "核对快照与驱动，再进入模拟仓验证。" : "Review the snapshot and drivers, then validate on paper."}
        statuses={[
          { label: locale === "zh" ? "数据时间" : "As of", value: asOf },
          { label: locale === "zh" ? "快照" : "Snapshot", value: requestError ? (locale === "zh" ? "更新失败" : "UPDATE FAILED") : queryPending ? (locale === "zh" ? "待更新" : "UPDATING") : snapshotStatus === "unknown" ? (locale === "zh" ? "未确认" : "UNCONFIRMED") : snapshotStatus === "stale" ? (locale === "zh" ? "过期" : "STALE") : (locale === "zh" ? "有效" : "CURRENT"), tone: snapshotStatus !== "current" || queryPending || requestError ? "warning" : "positive" },
          { label: locale === "zh" ? "方向" : "Side", value: side === "short" ? (locale === "zh" ? "做空" : "SHORT") : (locale === "zh" ? "做多" : "LONG") },
        ]}
        action={<TmLinkButton href="/paper" variant="primary" size="md">{locale === "zh" ? "02 · 打开组合工作台" : "02 · OPEN PORTFOLIO WORKSPACE"}</TmLinkButton>}
      />
      <section className="border-b border-tm-rule bg-tm-bg px-4" aria-label={locale === "zh" ? "策略说明" : "Policy note"}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
        <p className="text-sm leading-6 text-tm-fg-2">
          {locale === "zh"
            ? `${data.picks.length} 只候选 · ${directionalCount} 只方向评级。排名不是交易指令，HOLD 表示观望。`
            : `${data.picks.length} candidates · ${directionalCount} directional ratings. Rank is not an order; HOLD means wait.`}
        </p>
        <TmButton variant="ghost" size="sm" aria-expanded={showMethod} aria-controls="picks-method" onClick={() => setShowMethod(v => !v)}>{locale === "zh" ? "统计口径" : "Metric definitions"}</TmButton>
        </div>
        {showMethod ? <p id="picks-method" className="border-t border-tm-rule py-3 text-sm leading-6 text-tm-fg-2">{locale === "zh" ? "五日／一月列统计的是快照截至日之前的次日方向命中率，不是持有五日／一月的收益。缺失值下方显示有效样本数／最低要求；不完整信号的更新时间以对应行提示为准。" : "Trailing windows measure next-day direction hits as of the snapshot, not holding-period returns. Missing rates show evaluated samples / minimum required. Partial signals may be older; check each row's date warning."}</p> : null}
        {factorMode === "long" ? (
          <p className="border border-tm-warn/40 bg-tm-warn/10 px-3 py-2 font-tm-mono text-xs leading-5 text-tm-warn">
            {locale === "zh" ? "战略 60 日策略正在独立前瞻验证，未使用 5 日校准置信度，不应直接与战术榜单的置信度横向比较。" : "The strategic 60d policy is in independent forward validation. It does not use the 5d calibrated confidence and should not be compared as if both figures shared one basis."}
          </p>
        ) : null}
      </section>
      <TmSubbar>
        <TmSubbarKV label={copy.picks} value={copy.signals} />
        <TmSubbarSep />
        <TimezoneMenu zh={locale === "zh"} />
        {data.run ? (
          <>
            <TmSubbarSep />
            <TmSubbarKV label={copy.marketDate} value={data.run.market_date} />
            <TmSubbarSep />
            <TmSubbarKV label={copy.run} value={`#${data.run.run_id}`} />
            <TmSubbarSep />
            <TmSubbarKV
              label={copy.coverage}
              value={`${Math.round(data.run.coverage * 100)}%`}
            />
          </>
        ) : null}
        <TmSubbarSep />
        <TmButton
          variant="secondary"
          size="xs"
          onClick={onModeToggle}
          title={copy.modeTip}
          className="rounded-[2px] border-tm-accent/40 bg-tm-accent/10 text-tm-accent hover:bg-tm-accent/20 focus:outline-none focus:ring-1 focus:ring-tm-accent"
          aria-label={copy.modeLabel}
        >
          <span className="opacity-70">{copy.modeLabel}</span>
          <span className="font-semibold">
            {factorMode === "short" ? copy.modeShort : copy.modeLong}
          </span>
        </TmButton>
        <TmSubbarSep />
        <TmButton
          variant="secondary"
          size="xs"
          onClick={onSideToggle}
          title={copy.sideTip}
          className={
            side === "short"
              ? "rounded-[2px] border-tm-neg/40 bg-tm-neg/10 text-tm-neg hover:bg-tm-neg/20 focus:outline-none focus:ring-1 focus:ring-tm-neg"
              : "rounded-[2px] border-tm-pos/40 bg-tm-pos/10 text-tm-pos hover:bg-tm-pos/20 focus:outline-none focus:ring-1 focus:ring-tm-pos"
          }
          aria-label={copy.sideLabel}
        >
          <span className="opacity-70">{copy.sideLabel}</span>
          <span className="font-semibold">
            {side === "short" ? copy.sideShort : copy.sideLong}
          </span>
        </TmButton>
        {snapshotStale ? (
          <>
            <TmSubbarSep />
            <TmStatusPill tone="err">{copy.stale}</TmStatusPill>
          </>
        ) : null}

      </TmSubbar>
      {!searching && !queryMismatch && data.canonical && resultQuery.mode === "short" && resultQuery.side === "long" && <PremarketReview />}

      <>
        {requestError ? (
          <TmStatePane
            state="error"
            title={locale === "zh" ? "请求未成功，下方保留上次结果" : "Request failed; showing the previous result"}
            description={requestError}
            action={{ label: t(locale, "common.retry"), onClick: () => { void runSearch(requestedQuery); }, loading }}
            className="shrink-0 !min-h-0 !py-3"
          />
        ) : null}
        {!searching && !queryMismatch && data.changes ? (
          <section className="border-b border-tm-rule bg-tm-bg px-4 py-3" aria-labelledby="changes-heading">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="changes-heading" className="font-tm-mono text-xs font-semibold uppercase tracking-[0.08em] text-tm-fg">
                <span className="inline-flex items-center gap-2">{locale === "zh" ? "相对上一快照的组合变化 · 评级变化" : "PORTFOLIO / TIER CHANGES VS PRIOR SNAPSHOT"}<TmTooltip ariaLabel={locale === "zh" ? "评级变化定义" : "Tier-change definition"} width={300} content={locale === "zh" ? "同一股票在当前与上一份同政策快照各自 Top-50 中，BUY/OW/HOLD/UW/SELL 档位改变。不是 A–F 维度评级、价格涨跌、盈利或交易指令。" : "The same stock changed BUY/OW/HOLD/UW/SELL tier within each comparable same-policy snapshot’s Top-50. Not A–F grades, price moves, profit or orders."}><Info className="h-3.5 w-3.5" strokeWidth={1.75} /></TmTooltip></span>
              </h2>
              {data.changes.available && data.changes.turnover != null ? <span className="font-tm-mono text-xs text-tm-muted">{locale === "zh" ? "名单换手" : "NAME TURNOVER"} {(data.changes.turnover * 100).toFixed(1)}%</span> : null}
            </div>
            <p className="mt-1 text-xs text-tm-muted">{data.changes.prior_market_date ?? "—"} → {data.changes.current_market_date ?? data.run?.market_date ?? "—"} · {locale === "zh" ? "交易所交易日 · 同政策 · 各快照 Top-50" : "Exchange sessions · same policy · each snapshot’s Top-50"}</p>
            {data.changes.available ? (
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <ChangeList tone="text-tm-pos" title={locale === "zh" ? "新增" : "ADDED"} empty={locale === "zh" ? "无新增" : "No additions"} items={data.changes.added.map((item) => `${item.ticker} #${item.current_rank ?? "—"}`)} />
                <ChangeList tone="text-tm-neg" title={locale === "zh" ? "移出" : "REMOVED"} empty={locale === "zh" ? "无移出" : "No removals"} items={data.changes.removed.map((item) => `${item.ticker} #${item.prior_rank ?? "—"}`)} />
                <ChangeList tone="text-tm-accent" title={locale === "zh" ? "评级变化" : "TIER CHANGES"} empty={locale === "zh" ? "无评级变化" : "No tier changes"} items={data.changes.tier_changes.map((item) => `${item.ticker} ${item.prior_tier ?? "—"}→${item.current_tier ?? "—"}`)} />
              </div>
            ) : (
              <p className="mt-2 font-tm-mono text-xs leading-5 text-tm-muted">{factorMode === "long" ? (locale === "zh" ? "独立战略政策尚未积累两个同政策快照，因此不伪造跨政策变化。" : "The independent strategic policy does not yet have two same-policy snapshots, so cross-policy changes are not fabricated.") : (locale === "zh" ? "尚无可比的上一份同政策快照。" : "No comparable prior snapshot exists for this policy.")}</p>
            )}
          </section>
        ) : null}
        {/* Keep personal context and policy evidence reachable without
            placing closed panel bodies ahead of the candidate table. */}
        <div className="flex flex-wrap items-center gap-3 border-b border-tm-rule px-4 py-2">
          <TmButton variant="secondary" size="sm" aria-haspopup="dialog" onClick={() => setRecords({})}>{locale === "zh" ? "研究记录" : "Research records"}</TmButton>
          <InvestmentEvidence compact sleeve={data.run?.sleeve === "strategic" ? "strategic" : "tactical"} policyId={data.run?.policy_id} showPaperLink={false} />
        </div>

          {/* ★ Highest-Conviction hero band — top-3 of the current board as
              decision-first cards (ALPHACORE design). Hidden during an active
              search, where the result set is a lookup, not a conviction ranking. */}


          <TmPane
            title={copy.paneTitle}
            meta={
              queryMismatch
                ? (locale === "zh"
                  ? `仍显示${resultQuery.mode === "short" ? copy.modeShort : copy.modeLong} · ${resultQuery.side === "long" ? copy.sideLong : copy.sideShort}${resultQuery.search ? ` · ${resultQuery.search}` : ""}`
                  : `Still showing ${resultQuery.mode === "short" ? copy.modeShort : copy.modeLong} · ${resultQuery.side === "long" ? copy.sideLong : copy.sideShort}${resultQuery.search ? ` · ${resultQuery.search}` : ""}`)
                : searching
                ? copy.paneMeta
                : side === "short"
                  ? copy.metaShort
                  : copy.metaLong
            }
          >
            {refreshing ? (
              <div className="mx-3 mt-2 rounded-[2px] border border-tm-accent/40 bg-tm-accent/10 px-3 py-1.5 font-tm-mono text-xs text-tm-accent">
                {refreshRemainingMin > 0
                  ? t(locale, "picks.freeze_banner").replace(
                      "{min}",
                      String(refreshRemainingMin),
                    )
                  : t(locale, "picks.verify_banner")}
              </div>
            ) : refreshResult?.status === "published" ? (
              <div className="mx-3 mt-2 rounded-[2px] border border-tm-pos/40 bg-tm-pos/10 px-3 py-1.5 font-tm-mono text-xs text-tm-pos">
                {t(locale, "picks.published_banner").replace(
                  "{run}",
                  refreshResult.runId == null ? "—" : `#${refreshResult.runId}`,
                )}
              </div>
            ) : refreshResult?.status === "no_op_same_market_date" ? (
              <div className="mx-3 mt-2 rounded-[2px] border border-tm-warn/40 bg-tm-warn/10 px-3 py-1.5 font-tm-mono text-xs text-tm-warn">
                {t(locale, "picks.noop_banner").replace(
                  "{date}",
                  refreshResult.marketDate ?? "—",
                )}
              </div>
            ) : refreshResult ? (
              <div className="mx-3 mt-2 rounded-[2px] border border-tm-neg/40 bg-tm-neg/10 px-3 py-1.5 font-tm-mono text-xs text-tm-neg">
                {t(
                  locale,
                  refreshResult.status === "health_gate_failed"
                    ? "picks.health_failed_banner"
                    : "picks.publish_failed_banner",
                )}
              </div>
            ) : snapshotStale ? (
              <div className="mx-3 mt-2 rounded-[2px] border border-tm-neg/40 bg-tm-neg/10 px-3 py-2 font-tm-mono text-xs leading-5 text-tm-neg">
                {t(locale, "picks.stale_freeze_banner")}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3">
            <div className="flex flex-wrap items-center gap-3">
              <TmInput
                ref={searchInput}
                aria-label={copy.placeholder}
                value={search}
                onChange={(value) => {
                  editedView.current = true;
                  setSearch(value);
                  setViewReady(true);
                }}
                placeholder={copy.placeholder}
                maxLength={12}
                fieldSize="sm"
                className="w-64 max-w-full"
                inputClassName="rounded-[2px]"
              />
              {searching ? <TmButton variant="ghost" size="sm" onClick={() => setSearch("")}>{locale === "zh" ? "清除搜索" : "Clear search"}</TmButton> : null}
              {queryPending && queryMismatch ? (
                <span role="status" className="font-tm-mono text-xs text-tm-muted">
                  {copy.loading}
                </span>
              ) : null}
            </div>
            <RefreshButton />
            </div>
            {count === 0 && requestError ? null : count === 0 && queryPending ? (
              <TmStatePane state="loading" title={copy.loading} />
            ) : count === 0 && searching ? (
              <div role="status" className="px-3 py-6 font-tm-mono text-xs text-tm-muted">
                {copy.empty}
              </div>
            ) : count === 0 ? (
              <TmStatePane state="empty" title={locale === "zh" ? "当前快照暂无可用候选" : "No candidates in this snapshot"} />
            ) : (
              <PicksTable
                stockHref={stockHref}
                picks={data.picks}
                gradeMethod={data.grade_method}
                rankMethod={data.rank_score_method}
                pagination={pagination}
                onPaginationChange={setPagination}
                onResearchOpen={card => setRecords({ card })}
                pending={queryPending}
                isWatched={isWatched}
                simPositions={userId ? simPositions : undefined}
                cash={userId ? paperCash : undefined}
                onOrderPlaced={loadSimPositions}
                ranked={data.ranked && !resultQuery.search}
                side={resultQuery.side}
                ordersDisabled={!userId || snapshotStale || !data.tradable || searching || queryPending || !!requestError || !viewReady}
              />
            )}
          </TmPane>
          {!searching && !snapshotStale && !queryMismatch ? <ConvictionBand picks={data.picks} gradeMethod={data.grade_method} stockHref={stockHref} /> : null}
          <TmDisclosureButton expanded={showResearch} aria-controls="picks-research" onClick={() => setShowResearch(v => !v)} label={locale === "zh" ? "辅助研究指标" : "Research diagnostics"} meta={locale === "zh" ? "非当前策略跟随收益" : "Not this policy's following return"} />
          {showResearch ? <div id="picks-research"><BasketEdgeStrip paperHref={`/paper?mode=${factorMode}&side=${side}`} /></div> : null}
        </>
      <ResearchRecords open={records !== null} onClose={() => setRecords(null)} card={records?.card} run={data.run} zh={locale === "zh"} />
    </div>
    </PaperUserScope.Provider>
  );
}

function ChangeList({ title, items, empty, tone }: { readonly title: React.ReactNode; readonly items: readonly string[]; readonly empty: string; readonly tone: string }) {
  return <div className="rounded-[2px] border border-tm-rule bg-tm-bg-2 px-3 py-2"><div className={`font-tm-mono text-xs font-semibold uppercase ${tone}`}>{title}</div><p className="mt-1 truncate font-tm-mono text-xs text-tm-fg-2" title={items.join(" · ")}>{items.length ? items.slice(0, 5).join(" · ") : empty}</p></div>;
}
