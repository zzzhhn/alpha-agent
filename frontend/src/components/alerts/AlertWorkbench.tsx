"use client";
import { EventInbox } from "@/components/research/ForwardEvidence";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  BellRing,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Inbox,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { useToast } from "@/components/ui/toast";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";
import { DecisionStrip } from "@/components/workbench/DecisionStrip";
import { TmButton, TmDisclosureButton, TmLinkButton, TmRowButton } from "@/components/tm/TmButton";
import { TmInput, TmSelect } from "@/components/tm/TmField";
import { TmPagination } from "@/components/tm/TmPagination";
import { TmStatePane } from "@/components/tm/TmStatePane";
import { TmScreen } from "@/components/tm/TmPane";
import { ApiException } from "@/lib/api/client";
import { useWorkflowUser } from "@/hooks/useWorkflowUser";
import { useResultMotion } from "@/hooks/useResultMotion";
import {
  fetchAlertInbox,
  appendAlertInboxPage,
  applyInboxAlertState,
  type AlertTriageState,
  type AlertInboxItem,
  type AlertInboxResponse,
  type AlertWorkflowStatus,
} from "@/lib/api/alertsFeed";
import {
  alertTypeLabel,
  changeSummary,
  ratingMove,
  evidenceRows,
  impactSummary,
  queueFor,
  relevanceLabel,
  relativeTime,
  severityLabel,
  confidenceLabel,
  workflowLabel,
  selectedAlert,
  type AlertQueue,
} from "./alertPresentation";
import { AlertGroupReadWindow } from "./AlertGroupReadWindow";
import { AlertSwipeRow } from "./AlertSwipeRow";
import { ALERT_STACKED_QUERY, canQuickSnooze } from "./alert-quick-snooze";
import { ALERT_INBOX_PAGE_SIZE, fetchAlertWindow } from "./alert-inbox-window";
import { alertStockHref } from "@/components/stock/stock-navigation";
import "./alerts-workbench.css";

const QUEUES: Array<{
  id: AlertQueue;
  icon: typeof Inbox;
}> = [
  { id: "needs_action", icon: ShieldAlert },
  { id: "watch", icon: BellRing },
  { id: "record", icon: Inbox },
  { id: "resolved", icon: CheckCircle2 },
];
const SEVERITIES = ["all", "critical", "warning", "info"] as const;
const RELEVANCES = ["all", "position", "recommendation", "watchlist", "market", "record"] as const;

const SEVERITY_CLASS = {
  critical: "text-tm-neg",
  warning: "text-tm-warn",
  info: "text-tm-info",
};

type SeverityFilter = "all" | AlertInboxItem["severity"];
type RelevanceFilter = "all" | AlertInboxItem["relevance"];
const SAVED_VIEW_KEY = "alphacore.alerts.saved-view.v2";
const RETURN_VIEW_KEY = "alphacore.alerts.return-view.v2";

type QueueFilters = { queue: AlertQueue; severity: SeverityFilter; relevance: RelevanceFilter; search: string };
type ActionOrigin = "inspector" | "list";
type ReturnView = QueueFilters & {
  userId: string;
  selectedId: number; selectedGroup?: string | null; page: number; loadedPages: number;
  mainScroll: number; listScroll: number; inspectorScroll: number;
};

function readView<T>(storage: Storage, key: string): Partial<T> | null {
  try {
    return JSON.parse(storage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function queueLabel(queue: AlertQueue, zh: boolean): string {
  return {
    needs_action: zh ? "需处理" : "To review",
    watch: zh ? "关注" : "Watch",
    record: zh ? "仅记录" : "Records",
    resolved: zh ? "已处理" : "Resolved",
  }[queue];
}

function queueCount(data: AlertInboxResponse | null, queue: AlertQueue): number {
  if (!data) return 0;
  return data.alerts.filter((item) => queueFor(item) === queue).length;
}

function alertHeading(zh: boolean) {
  return {
    title: zh ? "警报" : "Alerts",
    subtitle: zh ? "先看变化，再决定如何处理。" : "Review the change, then decide what to do.",
  };
}

function animateDetailHeading(heading: HTMLDivElement | null) {
  const ticker = heading?.querySelector("h2");
  const cue = heading?.querySelector(".alerts-inspector-cue");
  if (!heading || !ticker || !cue) return [];
  const easing = getComputedStyle(heading).getPropertyValue("--tm-motion-ease").trim() || "ease-out";
  return [
    ticker.animate([{ transform: "translateX(-10px)" }, { transform: "none" }], { duration: 240, easing }),
    cue.animate([
      { transform: "scaleX(.12)", opacity: 1 },
      { transform: "scaleX(1)", opacity: 1, offset: .55 },
      { transform: "scaleX(1)", opacity: 0 },
    ], { duration: 340, easing }),
  ];
}

export default function AlertWorkbench() {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const { userId, pending } = useWorkflowUser();
  const confirmedUser = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!pending) confirmedUser.current = userId;
  }, [pending, userId]);
  const viewUser = pending ? confirmedUser.current : userId;

  return <>
    {pending || !userId ? <TmScreen className="alerts-workbench font-tm-mono text-tm-fg">
      <WorkbenchHeader {...alertHeading(zh)} />
      <div className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm text-tm-muted">
        <p role="status">{pending
          ? (zh ? "正在确认登录账户…" : "Checking your session…")
          : (zh ? "登录后查看警报" : "Sign in to view alerts")}</p>
        {pending ? null : <TmLinkButton href="/signin?callbackUrl=%2Falerts">{zh ? "前往登录" : "Sign in"}</TmLinkButton>}
      </div>
    </TmScreen> : null}
    {viewUser ? <div hidden={pending} className={pending ? "hidden" : "contents"}>
      <AlertWorkbenchView key={viewUser} userId={viewUser} pending={pending} />
    </div> : null}
  </>;
}

function AlertWorkbenchView({ userId, pending }: { userId: string; pending: boolean }) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const { toast } = useToast();
  const [data, setData] = useState<AlertInboxResponse | null>(null);
  const [queue, setQueue] = useState<AlertQueue>("needs_action");
  const [severityFilter, setSeverityFilter] = useState<SeverityFilter>("all");
  const [relevanceFilter, setRelevanceFilter] = useState<RelevanceFilter>("all");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ message: string; offset: number } | null>(null);
  const error = loadFailure?.message;
  const [authRequired, setAuthRequired] = useState(false);
  const [auditExpanded, setAuditExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [receipt, setReceipt] = useState<{ message: string; undo?: () => Promise<AlertTriageState>; item: AlertInboxItem; queue: AlertQueue; page: number; origin: ActionOrigin } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionOrigin, setActionOrigin] = useState<ActionOrigin>("inspector");
  const [stacked, setStacked] = useState(false);
  const [openQuickRow, setOpenQuickRow] = useState<number | null>(null);
  const pageSize = 5;
  const locked = useRef(false);
  const loadedPages = useRef(1);
  const returnView = useRef<Partial<ReturnView> | null>(null);
  const loaded = useRef(false);
  const listScrollRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLDivElement>(null);
  const researchRef = useRef<HTMLDivElement>(null);
  const inspectorFeedbackRef = useRef<HTMLDivElement>(null);
  const listFeedbackRef = useRef<HTMLDivElement>(null);
  const focusFeedback = useRef(false);

  useEffect(() => {
    const media = window.matchMedia(ALERT_STACKED_QUERY);
    function sync() { setStacked(media.matches); }
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  const feedbackInList = stacked && actionOrigin === "list";
  useLayoutEffect(() => {
    if (!focusFeedback.current) return;
    focusFeedback.current = false;
    (feedbackInList ? listFeedbackRef : inspectorFeedbackRef).current?.focus({ preventScroll: true });
  }, [busyId, feedbackInList]);

  const load = useCallback(async (offset = 0) => {
    if (pending || locked.current || !listScrollRef.current) return;
    locked.current = true;
    setLoading(true);
    setLoadFailure(null);
    setAuthRequired(false);
    try {
      if (offset > 0) {
        const next = await fetchAlertInbox(userId, ALERT_INBOX_PAGE_SIZE, offset);
        if (!listScrollRef.current) return;
        loadedPages.current++;
        setData(current => current ? appendAlertInboxPage(current, next) : next);
        return;
      }
      const { data: next, pages } = await fetchAlertWindow(userId, loadedPages.current);
      if (!listScrollRef.current) return;
      loadedPages.current = pages;
      setData(next);
    } catch (cause) {
      if (cause instanceof ApiException && (cause.status === 401 || cause.status === 409)) {
        setData(null);
        setReceipt(null);
        setActionError(null);
        loadedPages.current = 1;
        if (cause.status === 401) {
          setAuthRequired(true);
          return;
        }
      }
      setLoadFailure({ message: cause instanceof Error ? cause.message : String(cause), offset });
    } finally {
      locked.current = false;
      setLoading(false);
    }
  }, [pending, userId]);

  useLayoutEffect(() => {
    if (pending || loaded.current) return;
    loaded.current = true;
    try {
      const snapshot = readView<ReturnView>(window.sessionStorage, RETURN_VIEW_KEY);
      window.sessionStorage.removeItem(RETURN_VIEW_KEY);
      const restored = snapshot?.userId === userId ? snapshot : null;
      returnView.current = restored;
      if (restored) {
        setSelectedId(restored.selectedId ?? null);
        if (typeof restored.page === "number" && Number.isInteger(restored.page) && restored.page > 0) setPage(restored.page);
        if (typeof restored.loadedPages === "number" && Number.isInteger(restored.loadedPages) && restored.loadedPages > 0) {
          loadedPages.current = restored.loadedPages;
        }
      }
      const saved = restored ?? readView<QueueFilters>(window.localStorage, `${SAVED_VIEW_KEY}:${userId}`);
      if (saved?.queue && QUEUES.some(item => item.id === saved.queue)) setQueue(saved.queue);
      if (saved?.severity && SEVERITIES.includes(saved.severity)) setSeverityFilter(saved.severity);
      if (saved?.relevance && RELEVANCES.includes(saved.relevance)) setRelevanceFilter(saved.relevance);
      if (typeof saved?.search === "string") setSearch(saved.search);
    } catch {
      // A malformed browser-local view must never block the real inbox.
    }
    void load();
  }, [load, pending, userId]);

  const visible = useMemo(
    () => data?.alerts.filter((item) =>
      queueFor(item) === queue
      && (severityFilter === "all" || item.severity === severityFilter)
      && (relevanceFilter === "all" || item.relevance === relevanceFilter)
      && (!search.trim() || `${item.ticker} ${alertTypeLabel(item, locale)} ${changeSummary(item, locale)}`.toLowerCase().includes(search.trim().toLowerCase()))
    ) ?? [],
    [data, queue, severityFilter, relevanceFilter, search, locale],
  );
  const auditCandidates = useMemo(
    () => (data?.alerts ?? [])
      .filter((item) => item.state.updated_at)
      .sort((a, b) => (b.state.updated_at ?? "").localeCompare(a.state.updated_at ?? "")),
    [data],
  );
  const auditItems = useMemo(
    () => auditExpanded ? auditCandidates : auditCandidates.slice(0, 3),
    [auditCandidates, auditExpanded],
  );
  const currentPage = Math.min(page, Math.max(1, Math.ceil(visible.length / pageSize)));
  const navigation = useMemo(() => ({ queue, page, severityFilter, relevanceFilter, search }), [queue, page, severityFilter, relevanceFilter, search]);
  const latestNavigation = useRef(navigation);
  useLayoutEffect(() => { latestNavigation.current = navigation; }, [navigation]);
  const pageItems = useMemo(() => visible.slice((currentPage - 1) * pageSize, currentPage * pageSize), [visible, currentPage]);
  const selected = selectedAlert(pageItems, selectedId);
  const requestDetailMotion = useResultMotion(selected?.group_id ?? selected?.id ?? null);

  const selectGroup = useCallback((item: AlertInboxItem) => {
    requestDetailMotion(item.group_id ?? item.id, () => animateDetailHeading(headingRef.current));
    setSelectedId(item.id);
    setOpenQuickRow(null);
  }, [requestDetailMotion]);

  useEffect(() => {
    // Only navigation resets the list; saving can clamp the current page without a navigation.
    listScrollRef.current?.scrollTo({ top: 0, behavior: "instant" });
  }, [navigation]);

  useLayoutEffect(() => {
    setOpenQuickRow(null);
  }, [navigation, currentPage, stacked, loading]);

  useEffect(() => {
    inspectorRef.current?.scrollTo({ top: 0, behavior: "instant" });
  }, [selected?.id]);

  useEffect(() => {
    const saved = returnView.current;
    if (pending || !data || !saved) return;
    const index = visible.findIndex(item =>
      saved.selectedGroup ? item.group_id === saved.selectedGroup : item.id === saved.selectedId);
    if (index >= 0) {
      const targetPage = Math.floor(index / pageSize) + 1;
      if (currentPage !== targetPage || selected?.id !== visible[index].id) {
        setPage(targetPage);
        setSelectedId(visible[index].id);
        return;
      }
    }
    const frame = requestAnimationFrame(() => {
      returnView.current = null;
      const main = inspectorRef.current?.closest("main");
      if (main) main.scrollTop = saved.mainScroll ?? 0;
      if (listScrollRef.current) listScrollRef.current.scrollTop = saved.listScroll ?? 0;
      if (inspectorRef.current) inspectorRef.current.scrollTop = saved.inspectorScroll ?? 0;
      if (index >= 0) researchRef.current?.querySelector("a")?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentPage, data, pending, selected?.id, visible]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (pending || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || (event.key !== "j" && event.key !== "k") || pageItems.length === 0) return;
      if (target?.closest("input, textarea, select, a, [contenteditable], [role=listbox], [role=menu], [role=dialog], [role=combobox]")) return;
      if (target?.closest("button") && !target.closest("[data-alert-row]")) return;
      event.preventDefault();
      const index = Math.max(0, pageItems.findIndex((item) => item.id === selected?.id));
      const nextIndex = event.key === "j"
        ? Math.min(pageItems.length - 1, index + 1)
        : Math.max(0, index - 1);
      selectGroup(pageItems[nextIndex]);
      listScrollRef.current?.querySelector<HTMLButtonElement>(`[data-alert-row="${pageItems[nextIndex].id}"]`)?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pending, selected?.id, pageItems, selectGroup]);

  function applySavedState(item: AlertInboxItem, saved: AlertTriageState) {
    const displayed = data?.alerts.find(row =>
      item.group_id ? row.group_id === item.group_id : row.id === item.id);
    // A refreshed group may contain members outside the receipt's read window.
    if (!displayed || displayed.group_token !== item.group_token) return false;
    setData(current => current ? {
      ...current,
      alerts: current.alerts.map(row =>
        row.id === displayed.id ? { ...row, state: saved } : row),
    } : current);
    return true;
  }

  async function persistState(
    item: AlertInboxItem,
    status: AlertWorkflowStatus,
    snoozeUntil: string | null = null,
    undoReceipt?: NonNullable<typeof receipt>,
    origin: ActionOrigin = undoReceipt?.origin ?? "inspector",
  ) {
    if (pending || locked.current || !listScrollRef.current) return;
    locked.current = true;
    setBusyId(item.id);
    setActionError(null);
    setActionOrigin(origin);
    setOpenQuickRow(null);
    let reload = false;
    const trigger = document.activeElement;
    focusFeedback.current = origin === "list" || inspectorRef.current?.contains(trigger) === true || listFeedbackRef.current?.contains(trigger) === true;
    try {
      if (undoReceipt?.undo) {
        const state = await undoReceipt.undo();
        if (!listScrollRef.current) return;
        reload = !applySavedState(item, state);
        if (origin === "inspector" && latestNavigation.current === navigation && latestNavigation.current.queue === undoReceipt.queue && !reload) {
          setSelectedId(item.id);
          setPage(undoReceipt.page);
        }
        setReceipt({ ...undoReceipt, undo: undefined, message: zh ? `已撤销 ${item.ticker} 的处理` : `Undid action on ${item.ticker}` });
      } else {
        const result = await applyInboxAlertState(userId, item, { status, snooze_until: snoozeUntil });
        if (!listScrollRef.current) return;
        if (origin === "list" && (result.updated !== 1 || result.state?.status !== status)) {
          throw new ApiException(409, { detail: zh ? "服务端未确认暂缓，请重试。" : "The server did not confirm the snooze. Try again." });
        }
        reload = !applySavedState(item, result.state);
        const message = status === "resolved"
          ? (zh ? `已处理 ${item.ticker}（${result.updated} 条）` : `Resolved ${item.ticker} (${result.updated})`)
          : status === "open" ? (zh ? `已重新打开 ${item.ticker}` : `Reopened ${item.ticker}`)
            : (zh ? `已将 ${item.ticker} 推迟 4 小时` : `Snoozed ${item.ticker} for 4 hours`);
        setReceipt({ item, message, undo: result.undo ?? undefined, queue, page: currentPage, origin });
      }
    } catch (cause) {
      const conflict = cause instanceof ApiException && [403, 404, 409, 410, 422].includes(cause.status);
      if (undoReceipt && conflict) setReceipt(null);
      reload = conflict;
      setActionError(undoReceipt
        ? (zh ? `撤销失败：${String(cause)}` : `Undo failed: ${String(cause)}`)
        : (zh ? `状态保存失败：${String(cause)}` : `Failed to save state: ${String(cause)}`));
    } finally {
      locked.current = false;
      setBusyId(null);
      if (reload) void load();
    }
  }

  function snooze(item: AlertInboxItem, origin: ActionOrigin) {
    if (origin === "list" && (!window.matchMedia(ALERT_STACKED_QUERY).matches || !canQuickSnooze(item, queue))) {
      setOpenQuickRow(null);
      return;
    }
    void persistState(item, "snoozed", new Date(Date.now() + 4 * 3600_000).toISOString(), undefined, origin);
  }

  function renderFeedback(inList: boolean) {
    const populated = receipt || actionError || busyId !== null;
    return <div ref={inList ? listFeedbackRef : inspectorFeedbackRef} role="group" tabIndex={-1}
      aria-label={zh ? "警报处理反馈" : "Alert action feedback"}
      className={`${inList ? "alert-inline-feedback" : ""}${populated ? " border-b border-tm-rule px-4 py-2 text-xs" : ""}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span role="status">{busyId !== null ? (zh ? "正在保存处理结果…" : "Saving alert action…") : receipt?.message}</span>
        {receipt?.undo ? <TmButton variant="secondary" size="sm" disabled={loading || busyId !== null}
          onClick={() => void persistState(receipt.item, receipt.item.state.status, null, receipt)}>
          {zh ? "撤销" : "Undo"}
        </TmButton> : null}
      </div>
      {actionError ? <p role="alert" className="break-words text-tm-neg">{actionError}</p> : null}
    </div>;
  }

  function rememberResearch(event: React.MouseEvent, item: AlertInboxItem) {
    if (pending || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const saved: ReturnView = { userId, queue, severity: severityFilter, relevance: relevanceFilter, search,
      page: currentPage, selectedId: item.id, selectedGroup: item.group_id, loadedPages: loadedPages.current,
      mainScroll: inspectorRef.current?.closest("main")?.scrollTop ?? 0,
      listScroll: listScrollRef.current?.scrollTop ?? 0,
      inspectorScroll: inspectorRef.current?.scrollTop ?? 0 };
    try {
      window.sessionStorage.setItem(RETURN_VIEW_KEY, JSON.stringify(saved));
    } catch {
      // Navigation still works without browser storage.
    }
  }

  function saveView() {
    if (pending) return;
    try {
      window.localStorage.setItem(`${SAVED_VIEW_KEY}:${userId}`, JSON.stringify({
        queue,
        severity: severityFilter,
        relevance: relevanceFilter,
        search,
      }));
      toast.success(zh ? "当前队列视图已保存到此浏览器" : "Queue view saved in this browser");
    } catch {
      toast.error(zh ? "浏览器未允许保存视图" : "The browser did not allow saving this view");
    }
  }

  const needsAction = queueCount(data, "needs_action");
  const positionCount = data?.alerts.filter(
    (item) => queueFor(item) === "needs_action" && item.relevance === "position",
  ).length ?? 0;
  const recommendationCount = data?.alerts.filter(
    (item) => queueFor(item) === "needs_action" && item.relevance === "recommendation",
  ).length ?? 0;
  const newest = data?.alerts.reduce<string | null>((latest, item) => !latest || item.created_at > latest ? item.created_at : latest, null);
  const hasFilters = severityFilter !== "all" || relevanceFilter !== "all" || !!search.trim();
  const move = selected && ratingMove(selected);
  const stamp = (value: string | null | undefined) => value ? new Date(value).toLocaleString(zh ? "zh-CN" : "en-US", {month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit"}) : "—";
  function clearFilters() { setSeverityFilter("all"); setRelevanceFilter("all"); setSearch(""); setPage(1); }

  return (
    <TmScreen className="alerts-workbench font-tm-mono text-tm-fg">
      <WorkbenchHeader
        {...alertHeading(zh)}
        statuses={[
          { label: zh ? "最新事件" : "Latest event", value: stamp(newest), tone: data?.source_status === "stale" ? "warning" : "default" },
          { label: zh ? "队列更新" : "Inbox fetched", value: stamp(data?.as_of) },
        ]}
        action={(
          <TmButton variant="secondary" disabled={pending || busyId !== null} loading={loading} loadingLabel={zh ? "刷新中" : "Refreshing"} onClick={() => void load()}>
            <RefreshCw className="h-3 w-3" /> {zh ? "刷新" : "Refresh"}
          </TmButton>
        )}
      />

      <DecisionStrip
        headline={<span className="inline-flex items-center gap-2"><AlertTriangle className={`h-5 w-5 ${needsAction > 0 ? "text-tm-warn" : "text-tm-muted"}`} />{data ? (zh ? `已载入 ${needsAction} 组待复核` : `${needsAction} loaded for review`) : authRequired ? (zh ? "登录后查看队列" : "Sign in to view queues") : error ? (zh ? "警报暂不可用" : "Alerts unavailable") : (zh ? "正在读取警报" : "Loading alerts")}</span>}
        description={data?.source_status === "stale"
          ? (zh ? "最新事件已超过 24 小时，以下为历史记录，并非今日新增。" : "Latest event is over 24 hours old. These are historical records, not new alerts today.")
          : data?.source_status === "empty" ? (zh ? "尚无事件记录，不能据此判断没有风险。" : "No events recorded yet; this does not establish an absence of risk.")
          : (zh ? "先复核持仓与候选相关变化；警报不是交易指令。" : "Review changes linked to holdings and picks. Alerts are not trade instructions.")}
        metrics={[
          { label: zh ? "关联持仓组" : "Holding groups", value: data ? positionCount : "—" },
          { label: zh ? "关联候选组" : "Pick groups", value: data ? recommendationCount : "—" },
          { label: zh ? "已载入警报组" : "Alert groups loaded", value: data?.alerts.length ?? "—" },
        ]}
        action={<TmLinkButton href="/methodology#alerts" variant="secondary" size="md">{zh ? "规则与阈值" : "Rules & thresholds"}</TmLinkButton>}
      />

      <EventInbox userId={userId} />
      <div className="alerts-body">
        <div className="alerts-grid">
          <aside className="alerts-filters border-r border-tm-rule bg-tm-bg-2 p-3" aria-label={zh ? "警报队列与筛选" : "Alert queues and filters"}>
            <p className="px-2 py-1 text-xs uppercase tracking-[0.12em] text-tm-muted">
              {zh ? "队列导航" : "Queues"}
            </p>
            <nav className="mt-1 space-y-1">
              {QUEUES.map(({ id, icon: Icon }) => {
                const active = queue === id;
                return (
                  <TmRowButton
                    key={id}
                    onClick={() => {setQueue(id);setPage(1);}}
                    aria-pressed={active}
                    className={`flex min-h-10 w-full items-center gap-2 border-l-2 px-3 py-2 text-left text-[12px] ${active ? "border-tm-accent bg-tm-accent/10 text-tm-accent" : "border-transparent text-tm-fg-2 hover:bg-tm-bg-2 hover:text-tm-fg"}`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    <span className="flex-1">{queueLabel(id, zh)}</span>
                    <span className="min-w-7 text-right tabular-nums font-semibold">{data ? queueCount(data, id) : "—"}</span>
                  </TmRowButton>
                );
              })}
            </nav>

            {!pending ? <div className="mt-4 space-y-4 border-t border-tm-rule pt-4">
                <TmSelect
                  label={zh ? "严重性" : "Severity"}
                  value={severityFilter}
                  onChange={value => {setSeverityFilter(value as SeverityFilter);setPage(1);}}
                  options={SEVERITIES.map((value) => ({
                    value,
                    label: value === "all" ? (zh ? "全部" : "All") : severityLabel(value, locale),
                  }))}
                />
                <TmSelect
                  label={zh ? "关联对象" : "Relevance"}
                  value={relevanceFilter}
                  onChange={value => {setRelevanceFilter(value as RelevanceFilter);setPage(1);}}
                  options={RELEVANCES.map((value) => ({
                    value,
                    label: value === "all" ? (zh ? "全部关联" : "All relevance") : relevanceLabel(value, locale),
                  }))}
                />
            </div> : null}

            <div className="mt-5 border-t border-tm-rule px-2 pt-3 text-xs leading-5 text-tm-muted">
              {hasFilters ? <TmButton variant="ghost" size="sm" onClick={clearFilters} className="w-full">{zh ? "清除筛选" : "Clear filters"}</TmButton> : null}
              <TmButton variant="secondary" size="sm" disabled={pending} onClick={saveView} className="mt-3 w-full">
                {zh ? "保存当前视图" : "Save view"}
              </TmButton>
              <p className="mt-2">{zh ? "仅保存到此浏览器" : "Saved only in this browser"}</p>
              <p className="mt-4">J / K {zh ? "选择本页警报" : "select on this page"}</p>
            </div>
          </aside>

          <section className="alerts-inbox min-w-0 border-r border-tm-rule" aria-label={zh ? "警报列表" : "Alert list"}>
            <div className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-tm-rule bg-tm-bg-2 px-4 py-2 text-xs">
              <span className="font-semibold text-tm-fg">{queueLabel(queue, zh)} · {data ? visible.length : "—"}</span>
              <TmInput aria-label={zh ? "搜索警报" : "Search alerts"} placeholder={zh ? "搜索标的或变化" : "Search ticker or change"} value={search} onChange={value=>{setSearch(value);setPage(1);}} className="w-56 max-w-full" />
            </div>
            <div className="flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-x-3 border-b border-tm-rule px-4 text-xs text-tm-muted"><span>{zh ? "按决策优先级排序" : "Ranked by decision priority"}</span><span>{stacked && pageItems.some(item => canQuickSnooze(item, queue)) ? (zh ? "候选可左滑或点「操作」" : "Swipe left or choose Actions on eligible alerts") : (zh ? "选择一条，查看详情并处理" : "Select to inspect and act")}</span></div>
            {feedbackInList ? renderFeedback(true) : null}
            <div ref={listScrollRef} aria-busy={loading} className="alerts-list-scroll">
            {loadFailure && data ? (
              <div role="alert" className="flex items-center justify-between gap-3 border-b border-tm-neg/50 bg-tm-neg/5 px-4 py-2 text-xs">
                <span className="text-tm-neg">{loadFailure.offset > 0
                  ? (zh ? "更早的警报加载失败。" : "Earlier alerts failed to load.")
                  : (zh ? "刷新失败，显示上次可用队列。" : "Refresh failed; showing the last available queue.")}</span>
                <TmButton type="button" onClick={() => void load(loadFailure.offset)} disabled={busyId !== null} variant="danger" size="xs">
                  {zh ? "重试" : "Retry"}
                </TmButton>
              </div>
            ) : null}
            {authRequired ? (
              <div className="flex min-h-[360px] items-center justify-center border-b border-tm-rule bg-tm-bg-2/30 p-6 text-center">
                <div className="max-w-md">
                  <ShieldAlert className="mx-auto h-7 w-7 text-tm-muted" />
                  <h2 className="mt-3 text-sm">{zh ? "登录后启用决策分诊" : "Sign in for decision triage"}</h2>
                  <p className="mt-2 text-xs leading-5 text-tm-muted">
                    {zh ? "持仓、今日候选、关注列表与处理状态都属于你的账户上下文。" : "Positions, picks, watchlists, and triage state belong to your account context."}
                  </p>
                  <TmLinkButton href="/signin?callbackUrl=%2Falerts" variant="primary" size="sm" className="mt-4">
                    {zh ? "前往登录" : "Sign in"}
                  </TmLinkButton>
                </div>
              </div>
            ) : !data ? (
              <TmStatePane
                state={error ? "error" : "loading"}
                title={error
                  ? (zh ? "警报队列加载失败" : "Alert queue failed to load")
                  : (zh ? "正在建立决策上下文" : "Building decision context")}
                description={error ?? (zh
                  ? "正在读取数据源、持仓与候选关联。"
                  : "Loading feed, position, and recommendation relationships.")}
                action={error ? {
                  label: zh ? "重试此队列" : "Retry this queue",
                  onClick: () => void load(),
                  variant: "secondary",
                } : undefined}
                className="min-h-[360px] rounded-none border-0 border-b border-tm-rule"
              />
            ) : visible.length === 0 ? (
              <TmStatePane
                state="empty"
                title={hasFilters ? (zh ? "没有符合筛选条件的警报" : "No alerts match your filters") : queue === "needs_action"
                  ? (zh ? "当前没有需要立即处理的警报" : "Nothing needs immediate action")
                  : (zh ? "这个队列目前为空" : "This queue is empty")}
                description={data.next_offset != null
                  ? (zh ? "已载入的警报中没有匹配项，可以继续加载更早的警报。" : "No matches among loaded alerts. You can load earlier alerts.")
                  : (zh ? "更改筛选条件或刷新队列以检查新变化。" : "Change the filters or refresh the queue to check for new changes.")}
                action={loading ? undefined : {
                  label: hasFilters ? (zh ? "清除筛选" : "Clear filters") : (zh ? "刷新队列" : "Refresh queue"),
                  onClick: hasFilters ? clearFilters : () => void load(),
                  variant: "secondary",
                }}
                className="h-full min-h-80 rounded-none border-0"
              />
            ) : (
              <div key={`${queue}-${currentPage}`} className="alerts-page-enter divide-y divide-tm-rule">
                {pageItems.map((item) => {
                  const active = selected?.id === item.id;
                  return (
                    <AlertSwipeRow
                      key={item.group_id ?? item.id}
                      id={item.id}
                      ticker={item.ticker}
                      active={active}
                      eligible={stacked && canQuickSnooze(item, queue)}
                      open={openQuickRow === item.id}
                      locked={pending || loading || busyId !== null}
                      zh={zh}
                      onOpenChange={open => setOpenQuickRow(current => open ? item.id : current === item.id ? null : current)}
                      onSnooze={() => snooze(item, "list")}
                      onInspect={() => {
                        selectGroup(item);
                        if (window.matchMedia(ALERT_STACKED_QUERY).matches) {
                          inspectorRef.current?.focus({ preventScroll: true });
                          inspectorRef.current?.scrollIntoView({ block: "start" });
                        }
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-2"><span className="min-w-16 font-semibold text-lg">{item.ticker}</span><span className={`inline-flex items-center gap-1.5 text-xs font-medium ${SEVERITY_CLASS[item.severity]}`}><span aria-hidden className="size-1.5 rounded-full bg-current" />{severityLabel(item.severity, locale)}</span><span className="text-xs text-tm-muted">{alertTypeLabel(item, locale)}</span>{(item.occurrences ?? 1) > 1 ? <span className="border border-tm-rule px-1.5 py-0.5 text-xs text-tm-fg-2" title={zh ? `同一标的同类警报在美东同一天出现 ${item.occurrences} 次，已合并显示` : `${item.occurrences} same-type alerts for this ticker on one New York date, shown as one`}>{zh ? `同日 ${item.occurrences} 次` : `${item.occurrences}× that day`}</span> : null}<time dateTime={item.created_at} className="ml-auto shrink-0 text-xs tabular-nums text-tm-muted">{stamp(item.created_at)} · {relativeTime(item.created_at, locale)}</time></div>
                      <p className="mt-1.5 font-tm-sans text-sm leading-5 text-tm-fg">{changeSummary(item, locale)}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-tm-muted"><span>{relevanceLabel(item.relevance, locale)}{item.context.recommendation_rank ? ` #${item.context.recommendation_rank}` : ""}</span><span className={item.confidence === "low" ? "text-tm-warn" : ""}>{zh ? "证据" : "Evidence"} {confidenceLabel(item.confidence,locale)} · {item.confidence_score}/100</span><span>{item.source_count} {zh ? "个来源" : "source(s)"}</span><span className={active ? "ml-auto text-tm-fg" : "ml-auto"}>{workflowLabel(item.state.status,locale)}</span></div>
                    </AlertSwipeRow>
                  );
                })}
              </div>
            )}
            </div>
            {data?.next_offset != null ? (
              <div className="flex justify-end border-t border-tm-rule px-3 py-2">
                <TmButton size="xs" variant="secondary" disabled={busyId !== null} loading={loading} onClick={() => void load(data.next_offset ?? 0)}>
                  {zh ? "加载更早的警报组" : "Load older alert groups"}
                </TmButton>
              </div>
            ) : null}
            <TmPagination page={currentPage} pageSize={pageSize} totalItems={visible.length} pageSizeOptions={[5]} onPageChange={setPage} onPageSizeChange={()=>{}} disabled={!data || authRequired} labels={{navigation:zh ? "警报分页" : "Alert pagination",previous:zh ? "上一页" : "Previous",previousAriaLabel:zh ? "上一页警报" : "Previous alerts",next:zh ? "下一页" : "Next",nextAriaLabel:zh ? "下一页警报" : "Next alerts",page:(current,total)=>`${current} / ${total}`,pageSize:zh ? "每页" : "Per page",total:total=>zh ? `共 ${total} 组 · 每页 5 组` : `${total} groups · 5 per page`}} className="shrink-0" />
          </section>

          <aside ref={inspectorRef} tabIndex={-1} id="alert-inspector" className="alerts-inspector min-w-0 bg-tm-bg-2" aria-label={zh ? "警报详情" : "Alert details"}>
            <div className="sticky top-0 z-10 bg-tm-bg-2">
              {!feedbackInList ? renderFeedback(false) : null}
              {selected && (
                <div ref={headingRef} className="relative flex min-h-12 items-center justify-between border-b border-tm-rule px-4 text-xs">
                  <span aria-hidden="true" className="alerts-inspector-cue" />
                  <h2 className="relative font-tm-mono text-[18px] font-semibold">{selected.ticker}</h2>
                  <span className={`relative ${SEVERITY_CLASS[selected.severity]}`}>
                    {severityLabel(selected.severity, locale)} · {workflowLabel(selected.state.status,locale)}
                  </span>
                </div>
              )}
            </div>
            {!selected ? (
              <div className="flex h-full items-center justify-center p-6 text-center text-xs text-tm-muted">
                {zh ? "选择一条警报查看证据和关联对象。" : "Select an alert to inspect its evidence and linked objects."}
              </div>
            ) : (
              <div>
                <section className="border-b border-tm-rule px-4 py-3">
                  {move ? (
                    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
                      <span className="sr-only">{changeSummary(selected,locale)}</span>
                      <span aria-hidden className="font-tm-mono text-lg text-tm-muted">{move.from}</span>
                      <ArrowRight aria-hidden className="size-4 text-tm-muted" />
                      <strong aria-hidden className="font-tm-mono text-2xl font-semibold text-tm-fg">{move.to}</strong>
                      <span aria-hidden className="ml-auto text-xs text-tm-muted">{alertTypeLabel(selected, locale)}</span>
                    </p>
                  ) : <p className="text-lg font-medium leading-6 text-tm-fg">{changeSummary(selected,locale)}</p>}
                  {selected.stale && <p className="mt-2 border-l-2 border-tm-warn bg-tm-warn-soft px-2 py-1 text-xs leading-5 text-tm-warn">
                    {zh ? "历史事件：请先确认最新情况，再判断影响。" : "Historical event: check current conditions before acting."}
                  </p>}
                  <p className="mt-1.5 font-tm-sans text-sm leading-5 text-tm-fg-2">{impactSummary(selected, locale)}</p>
                  <AlertGroupReadWindow item={selected} locale={locale} formatTime={stamp} />
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <TmButton disabled={loading || busyId !== null} loading={busyId === selected.id} onClick={()=>void persistState(selected,selected.state.status === "resolved" ? "open" : "resolved")} className="col-span-2 !h-auto min-h-8 !whitespace-normal py-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5" />{selected.state.status === "resolved" ? (zh ? "重新打开" : "Reopen alert") : (selected.occurrences ?? 1) > 1 ? (zh ? `将本组 ${selected.occurrences} 条标记为已处理` : `Resolve all ${selected.occurrences} in group`) : (zh ? "标记已处理" : "Mark resolved")}
                    </TmButton>
                    <TmButton disabled={loading || busyId !== null} onClick={() => snooze(selected, "inspector")} variant="secondary" size="sm"><Clock3 className="h-3 w-3" />{zh ? "稍后 4 小时" : "Snooze 4h"}</TmButton>
                    <div ref={researchRef} className="min-w-0"><TmLinkButton href={alertStockHref(selected.ticker)} onClick={event => rememberResearch(event, selected)} variant="secondary" size="sm" className="w-full"><ExternalLink className="h-3 w-3" />{zh ? "打开研究" : "Research"}</TmLinkButton></div>
                  </div>
                </section>

                <section className="border-b border-r border-tm-rule p-4 min-[1680px]:border-r-0">
                  <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-tm-accent">
                    {zh ? "变化证据" : "Change evidence"}
                  </h2>
                  <div className="mt-3 bg-tm-bg px-3 py-3">
                    <p className="text-xs uppercase tracking-[0.1em] text-tm-muted">{zh ? "证据时间窗" : "Evidence window"}</p>
                    <div className="mt-2 grid grid-cols-[1fr_auto_1fr] items-center gap-2 text-xs">
                      <div><p className="text-tm-muted">{zh ? "事件产生" : "Event"}</p>
                        <p className="mt-1 font-tm-mono text-tm-fg-2">{stamp(selected.created_at)}</p></div>
                      <ArrowRight aria-hidden className="size-4 text-tm-muted" />
                      <div className="text-right"><p className="text-tm-muted">{zh ? "队列读取" : "Fetched"}</p>
                        <p className="mt-1 font-tm-mono text-tm-fg-2">{stamp(data?.as_of)}</p></div>
                    </div>
                    <p className="mt-2 flex flex-wrap items-center justify-between gap-1 border-t border-tm-rule pt-2 text-xs text-tm-muted">
                      {selected.state.updated_at ? (
                        <>{zh ? "最近处理" : "Last action"}<span className="font-tm-mono text-tm-fg-2">{stamp(selected.state.updated_at)}</span></>
                      ) : (zh ? "暂无处理时间记录" : "No action timestamp recorded")}
                    </p>
                  </div>
                  <div className="mt-3 divide-y divide-tm-rule border border-tm-rule">
                    {evidenceRows(selected,locale).length > 0 ? evidenceRows(selected,locale).map(([key, value]) => (
                      <div key={key} className="flex min-h-8 items-center justify-between px-3 py-1.5 text-xs">
                        <span className="text-tm-muted">{key}</span>
                        <span className="max-w-[190px] break-words text-right font-mono text-tm-fg-2">{value}</span>
                      </div>
                    )) : (
                      <p className="px-2 py-2 text-xs text-tm-muted">
                        {zh ? "当前事件没有更多结构化字段。" : "No additional structured facts are available."}
                      </p>
                    )}
                  </div>
                  <p className="mt-2 text-xs leading-4 text-tm-muted">
                    {zh ? "事件与指标同期发生，仅作相关性线索，不推断因果。" : "Events and metrics are contemporaneous evidence only; no causal claim is inferred."}
                  </p>
                </section>

                <section className="border-b border-r border-tm-rule p-4 min-[1680px]:border-r-0">
                  <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-tm-accent">
                    {zh ? "决策影响" : "Decision impact"}
                  </h2>
                  <div className="mt-3 grid grid-cols-2 gap-px bg-tm-rule border border-tm-rule text-xs">
                    <div className="bg-tm-bg px-2 py-2">
                      <p className="text-tm-muted">{zh ? "关联对象" : "Linked object"}</p>
                      <p className="mt-1 text-tm-fg">{relevanceLabel(selected.relevance, locale)}</p>
                    </div>
                    <div className="bg-tm-bg px-2 py-2">
                      <p className="text-tm-muted">{zh ? "分诊分数" : "Triage score"}</p>
                      <p className="mt-1 font-mono text-tm-fg">{selected.triage_score}/100</p>
                    </div>
                    <div className="bg-tm-bg px-2 py-2">
                      <p className="text-tm-muted">{zh ? "置信等级" : "Confidence"}</p>
                      <p className={`mt-1 ${selected.confidence === "low" ? "text-tm-warn" : "text-tm-fg"}`}>{confidenceLabel(selected.confidence,locale)} · {selected.confidence_score}/100</p>
                    </div>
                    <div className="bg-tm-bg px-2 py-2">
                      <p className="text-tm-muted">{zh ? "推荐来源" : "Recommendation"}</p>
                      <p className="mt-1 text-tm-fg">
                        {selected.context.recommendation_run_id
                          ? `RUN #${selected.context.recommendation_run_id}`
                          : (zh ? "未关联" : "Not linked")}
                      </p>
                    </div>
                  </div>
                  <div className="mt-2 flex gap-2 text-xs">
                    {selected.context.in_position ? (
                      <Link href="/paper" className="text-tm-accent hover:underline">
                        {zh ? "打开当前持仓" : "Open position"} ↗
                      </Link>
                    ) : null}
                    {selected.context.in_recommendation ? (
                      <Link href="/picks" className="text-tm-accent hover:underline">
                        {zh ? "打开今日推荐" : "Open picks"} ↗
                      </Link>
                    ) : null}
                  </div>
                </section>

                <section className="p-4 text-xs leading-5 text-tm-muted">
                    <p>{zh ? "当前状态" : "Current state"}: <span className="text-tm-fg-2">{workflowLabel(selected.state.status,locale)}</span></p>
                    <p>{zh ? "最近更新" : "Last update"}: {selected.state.updated_at ? new Date(selected.state.updated_at).toLocaleString(zh ? "zh-CN" : "en-US") : (zh ? "尚无处理记录" : "No triage action yet")}</p>
                </section>
              </div>
            )}
          </aside>
        </div>
        <section className="alerts-audit border-x border-b border-tm-rule">
          <TmDisclosureButton expanded={auditExpanded} onClick={()=>setAuditExpanded(value=>!value)} label={zh ? "处理记录" : "Review history"} meta={zh ? `${auditCandidates.length} 条 · 本次载入记录的最近状态` : `${auditCandidates.length} · latest state of loaded records`} aria-controls="alert-review-history" />
          {auditExpanded ? <div id="alert-review-history" className="max-h-48 overflow-auto">
          <div className="grid h-9 grid-cols-[190px_100px_120px_minmax(0,1fr)_120px] items-center gap-3 border-b border-tm-rule bg-tm-bg-2/40 px-4 text-xs uppercase tracking-[0.08em] text-tm-muted">
            <span>{zh ? "处理时间" : "Action time"}</span>
            <span>{zh ? "标的" : "Ticker"}</span>
            <span>{zh ? "动作" : "Action"}</span>
            <span>{zh ? "状态说明" : "Status note"}</span>
            <span>{zh ? "可恢复" : "Recovery"}</span>
          </div>
          {auditItems.length > 0 ? auditItems.map((item) => (
            <div key={`audit-${item.id}`} className="grid min-h-9 grid-cols-[190px_100px_120px_minmax(0,1fr)_120px] items-center gap-3 border-b border-tm-rule px-4 text-xs last:border-b-0">
              <span className="text-tm-muted">{item.state.updated_at ? new Date(item.state.updated_at).toLocaleString(zh ? "zh-CN" : "en-US") : "—"}</span>
              <span className="font-mono text-tm-fg">{item.ticker}</span>
              <span className="text-tm-fg-2">{workflowLabel(item.state.status,locale)}</span>
              <span className="truncate text-tm-muted">{item.state.note ?? (zh ? "状态由当前账户更新" : "State updated by the current account")}</span>
              <TmButton variant="ghost" size="xs" onClick={()=>{setQueue(queueFor(item));clearFilters();setPage(Math.floor((data?.alerts.filter(row=>queueFor(row)===queueFor(item)).findIndex(row=>row.id===item.id) ?? 0)/pageSize)+1);selectGroup(item);}}>{zh ? "查看记录" : "View record"}</TmButton>
            </div>
          )) : (
            <div className="flex min-h-12 items-center px-4 text-xs text-tm-muted">
              {zh ? "当前没有处理记录。完成一次稍后提醒或标记处理后，记录会显示在这里。" : "No triage actions yet. Snooze or resolve an item to create an audit entry."}
            </div>
          )}
          </div> : null}
        </section>
        </div>

      <footer className="flex min-h-7 shrink-0 flex-wrap items-center justify-between gap-x-3 border-t border-tm-rule px-4 py-1 text-xs text-tm-muted">
        <span>{zh ? "数据仅供研究参考，不构成投资建议，也不代表系统可执行任何交易。" : "Research only. Not investment advice and not an automated trading instruction."}</span>
        <span>{zh ? "排序可解释，可撤销，有审计记录" : "Explainable ranking · reversible · auditable"}</span>
      </footer>
    </TmScreen>
  );
}
