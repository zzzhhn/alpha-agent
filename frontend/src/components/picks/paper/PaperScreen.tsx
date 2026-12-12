"use client";

import Link from "next/link";
import { Bot, UserRound } from "lucide-react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { fetchPicks, type PicksResponse } from "@/lib/api/picks";
import { useFactorMode } from "@/hooks/useFactorMode";
import { useWorkflowUser } from "@/hooks/useWorkflowUser";
import { PaperUserScope } from "../PaperUserScope";
import {
  PAPER_SHORTLIST_SIZE,
  RECOMMENDATION_BOARD_SIZE,
  pickOrderSource,
  paperOrderKey,
  readPaperPickQuery,
  resolvePaperPick,
} from "../paper-order-source";
import {
  PaperApiError,
  cancelOrder,
  fetchAttribution,
  fetchEquityCurve,
  fetchOrders,
  fetchPaperAccount,
  fetchL2Summary,
  resetAccount,
  type AccountResponse,
  type EquityCurveResponse,
  type OrderOut,
  type TickerAttribution,
  type L2Summary,
} from "@/lib/api/paper";
import { TmScreen, TmPane } from "@/components/tm/TmPane";
import { TmButton, TmDisclosureButton, TmLinkButton } from "@/components/tm/TmButton";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import { shouldChartPaperCurve } from "@/lib/paper-curve";
import { TmStatePane } from "@/components/tm/TmStatePane";
import SimOrderForm from "../SimOrderForm";
import { AccountMetrics } from "./AccountMetrics";
import { Metric, TwoStepConfirm } from "./PaperUi";
import PaperRecommendations from "./PaperRecommendations";
import PaperPositionsWithSource from "./PaperPositionsWithSource";
import PaperCurvePane from "./PaperCurvePane";
import PaperDailyValuation from "./PaperDailyValuation";
import PaperSourceSummary from "./PaperSourceSummary";
import PaperOrdersPane from "./PaperOrdersPane";
import PaperL2Evidence from "./PaperL2Evidence";
import RecommendationPerformance from "../RecommendationPerformance";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";
import { PaperAccountHeader, PaperHeaderHost } from "./PaperAccountHeader";
import { SegmentedTabs } from "@/components/ui/SegmentedTabs";
import PaperBotScreen from "./PaperBotScreen";
import { fetchPaperAccounts, type PaperAccountKind, type PaperAccountSummary } from "@/lib/api/paper-bot";
import { PaperAccountEditor, PaperAccountSlots, type PaperAccountEditorTarget } from "./PaperAccountControls";
import PaperComparison from "./PaperComparison";
import CopyPanel from "./CopyPanel";
import "./paper-bot.css";

const FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export default function PaperScreen() {
  const { locale } = useLocale();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [preferredMode] = useFactorMode();
  const { userId, pending } = useWorkflowUser();
  const [headerHost, setHeaderHost] = useState<HTMLDivElement | null>(null);
  const [navigating, startNavigation] = useTransition();
  const pickQuery = readPaperPickQuery(searchParams, preferredMode);
  const kind = searchParams.get("account") === "bot" ? "bot" : "human";
  const explicitId = searchParams.get("accountId");
  function changeAccount(next: PaperAccountKind, accountId?: number) {
    if (next === kind && (accountId === undefined ? explicitId === null : explicitId === String(accountId))) return;
    const query = new URLSearchParams(searchParams.toString());
    query.set("account", next);
    if (accountId === undefined) query.delete("accountId");
    else query.set("accountId", String(accountId));
    if (next === "bot") {
      for (const key of ["ticker", "mode", "side", "run", "date"]) query.delete(key);
    }
    startNavigation(() => router.replace(`${pathname}?${query}`, { scroll: false }));
  }
  const query = searchParams.toString();
  const returnUrl = query ? `${pathname}?${query}` : pathname;
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-y-auto">
      <div ref={setHeaderHost} className="shrink-0">
        {(!userId || !headerHost) && <WorkbenchHeader title={t(locale, "sim.page_title")}
          subtitle={locale === "zh" ? "选择推荐、提交模拟单，再回看持仓与收益。" : "Select a recommendation, place a paper order, then review positions and returns."} />}
      </div>
      <SegmentedTabs
        className="paper-account-tabs shrink-0" active={kind} idBase="paper-accounts"
        ariaLabel={t(locale, "sim.accounts.label")}
        items={[
          { key: "human", icon: <UserRound aria-hidden className="size-[17px]" />, label: t(locale, "sim.accounts.human") },
          { key: "bot", icon: <Bot aria-hidden className="size-[18px]" />, label: t(locale, "sim.accounts.bot") },
        ]}
        onChange={next => {
          if (next !== kind) changeAccount(next);
          else if (navigating) {
            // A second click can reverse an in-flight route. Keep the committed account and its query intact.
            startNavigation(() => router.replace(returnUrl, { scroll: false }));
          }
        }}
      />
      <PaperHeaderHost.Provider value={headerHost}>
        <div role="tabpanel" id={`paper-accounts-panel-${kind === "human" ? "bot" : "human"}`} hidden />
        <div role="tabpanel" id={`paper-accounts-panel-${kind}`}
          aria-labelledby={`paper-accounts-tab-${kind}`} className="paper-account-panel min-w-0 grow shrink-0">
          {userId && headerHost ? (
            <PaperAccountPanel key={userId} userId={userId} kind={kind} explicitId={explicitId}
              navigating={navigating} onSelect={changeAccount} pickQuery={pickQuery} returnUrl={returnUrl} />
          ) : pending || userId ? <Loading /> : (
            <AuthPrompt hint={t(locale, "sim.auth.hint")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} />
          )}
        </div>
      </PaperHeaderHost.Provider>
    </div>
  );
}

function PaperAccountPanel({ userId, kind, explicitId, navigating, onSelect, pickQuery, returnUrl }: {
  readonly userId: string;
  readonly kind: PaperAccountKind;
  readonly explicitId: string | null;
  readonly navigating: boolean;
  readonly onSelect: (kind: PaperAccountKind, accountId?: number) => void;
  readonly pickQuery: HumanPaperProps["pickQuery"];
  readonly returnUrl: string;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [accounts, setAccounts] = useState<readonly PaperAccountSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editor, setEditor] = useState<PaperAccountEditorTarget | null>(null);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [comparisonRevision, setComparisonRevision] = useState(0);
  const [botReset, setBotReset] = useState<{ id: number; revision: number } | null>(null);
  const alive = useRef(false);
  const request = useRef({ generation: 0 });
  const routeKey = `${kind}:${explicitId ?? ""}`;
  const currentRoute = useRef(routeKey);
  const loadAccounts = useCallback(async () => {
    const version = ++request.current.generation;
    setError(null);
    try {
      const response = await fetchPaperAccounts(userId);
      if (alive.current && request.current.generation === version) setAccounts(response.accounts);
    } catch (reason) {
      if (alive.current && request.current.generation === version) setError(reason);
    }
  }, [userId]);
  useEffect(() => {
    const current = request.current;
    alive.current = true;
    void loadAccounts();
    return () => { alive.current = false; ++current.generation; };
  }, [loadAccounts]);

  const active = (accounts ?? []).filter(account => account.slot !== null);
  const slots = active.filter(account => account.kind === kind);
  const selected = (explicitId !== null
    ? slots.find(account => String(account.account_id) === explicitId)
    : (slots.find(account => account.is_default) ?? slots[0])) ?? null;
  const refreshComparison = () => setComparisonRevision(previous => previous + 1);
  useEffect(() => { currentRoute.current = routeKey; setEditor(null); }, [routeKey]);

  function saveAccount(account: PaperAccountSummary, action: "create" | "rename" | "archive") {
    if (!alive.current) return;
    const stillEditing = currentRoute.current === routeKey;
    if (stillEditing) setEditor(null);
    // Server owns allocation and default promotion. Update the changed row
    // immediately (especially an archived selection) and read back the list.
    setAccounts(previous => [...(previous ?? []).filter(row => row.account_id !== account.account_id), account]
      .sort((a, b) => Number(a.kind === "bot") - Number(b.kind === "bot") || (a.slot ?? 6) - (b.slot ?? 6)));
    if (stillEditing && action === "create") onSelect(account.kind, account.account_id);
    if (stillEditing && action === "archive") onSelect(account.kind);
    void loadAccounts();
  }

  function fallback(content: ReactNode) {
    return <div className="min-w-0">
      {kind === "bot" && !accounts && !error ? <PaperBotScreen userId={userId} summary={null} /> : <PaperAccountHeader
        title={kind === "bot" ? t(locale, "sim.bot.title") : t(locale, "sim.page_title")}
        subtitle={kind === "bot" ? t(locale, "sim.bot.subtitle") : (zh ? "选择推荐、提交模拟单，再回看持仓与收益。" : "Select a recommendation, place a paper order, then review positions and returns.")} />}
      {content}
    </div>;
  }

  if (error) return fallback(error instanceof PaperApiError && error.status === 401
    ? <AuthPrompt hint={t(locale, "sim.auth.hint")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} />
    : <SectionError detail={error instanceof Error ? error.message : String(error)} onRetry={() => void loadAccounts()} />);
  if (!accounts) return fallback(kind === "human" ? <Loading /> : null);

  const workspace = navigating ? fallback(<Loading />) : !selected ? fallback(
    <TmStatePane state="empty" className="m-4"
      title={explicitId !== null ? (zh ? "此账户不可用" : "This account is unavailable") : (zh ? "尚未创建账户" : "No accounts yet")}
      description={explicitId !== null ? (zh ? "请从上方选择一个可用账户。" : "Choose an available account above.") : (zh ? "从上方空席位创建一个模拟账户。" : "Create a paper account in the first free slot above.")}
    />,
  ) : (
    <PaperUserScope.Provider key={selected.account_id} value={{userId, accountId: selected.account_id}}>
      {kind === "bot"
        ? <PaperBotScreen key={botReset?.id === selected.account_id ? botReset.revision : 0} userId={userId} summary={selected} />
        : <HumanPaperAccount userId={userId} summary={selected} pickQuery={pickQuery} returnUrl={returnUrl} onLedgerChange={refreshComparison} />}
    </PaperUserScope.Provider>
  );

  return <>
    <PaperAccountSlots accounts={slots} selected={selected} onSelect={account => onSelect(kind, account.account_id)}
      onCreate={() => setEditor({ kind })} onManage={() => {
        if (selected) setEditor({ kind, account: selected, canArchive: kind === "bot" || slots.length > 1 });
      }} comparisonOpen={comparisonOpen} onCompare={() => setComparisonOpen(open => !open)} />
    {comparisonOpen ? <PaperComparison userId={userId} accounts={active} initialId={selected?.account_id} revision={comparisonRevision} /> : null}
    {workspace}
    {editor?.kind === kind && (!editor.account || editor.account.account_id === selected?.account_id) ? <PaperAccountEditor
      userId={userId} target={editor} onClose={() => setEditor(null)} onSaved={saveAccount}
      onReset={id => {
        if (!alive.current) return;
        setBotReset(previous => ({ id, revision: (previous?.revision ?? 0) + 1 }));
        refreshComparison();
      }}
    /> : null}
  </>;
}

type OrderReceipt = { id: number; ticker: string };
interface HumanPaperProps {
  readonly userId: string;
  readonly summary: PaperAccountSummary;
  readonly pickQuery: ReturnType<typeof readPaperPickQuery>;
  readonly returnUrl: string;
  readonly onLedgerChange: () => void;
}

function HumanPaperAccount(props: HumanPaperProps) {
  const [receipt, setReceipt] = useState<OrderReceipt | null>(null);
  return <HumanPaperScreen key={`${props.pickQuery.mode}:${props.returnUrl}`} {...props}
    receipt={receipt} onOrderCommitted={setReceipt} />;
}

function HumanPaperScreen({ userId, summary, pickQuery, returnUrl, receipt, onOrderCommitted, onLedgerChange }: HumanPaperProps & {
  receipt: OrderReceipt | null;
  onOrderCommitted: (receipt: OrderReceipt | null) => void;
}) {
  const { locale } = useLocale();
  const accountId = summary.account_id;
  const { ticker, mode, side } = pickQuery;
  const [account, setAccount] = useState<AccountResponse | null>(null);
  const [orders, setOrders] = useState<readonly OrderOut[]>([]);
  const [curve, setCurve] = useState<EquityCurveResponse | null>(null);
  const [attribution, setAttribution] = useState<readonly TickerAttribution[]>([]);
  const [l2Summary, setL2Summary] = useState<L2Summary | null>(null);
  const [snapshot, setSnapshot] = useState<PicksResponse | null>(null);
  // Undefined follows the deep link or initial shortlist. Null clears the ticket.
  const [selection, setSelection] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [resourceErrors, setResourceErrors] = useState<Partial<Record<"picks" | "account" | "orders" | "curve" | "attribution" | "l2", string>>>({});
  const [cancelledOrder, setCancelledOrder] = useState<number | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [researchOpen, setResearchOpen] = useState(false);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const orderTicket = useRef<HTMLDivElement>(null);
  const ordersSection = useRef<HTMLDivElement>(null);
  const loadGeneration = useRef(0);
  const mounted = useRef(false);

  const loadAll = useCallback(async (showLoading = true) => {
    if (!mounted.current) return;
    const generation = loadGeneration.current + 1;
    loadGeneration.current = generation;
    if (showLoading) setLoading(true);
    setRefreshing(true);
    const [picksResult, accountResult, ordersResult, curveResult, attributionResult, l2Result] = await Promise.allSettled([
      fetchPicks(ticker ? RECOMMENDATION_BOARD_SIZE : PAPER_SHORTLIST_SIZE, undefined, mode, side),
      fetchPaperAccount(userId, accountId),
      fetchOrders(userId, { limit: 20, accountId }),
      fetchEquityCurve(userId, accountId),
      fetchAttribution(userId, accountId),
      fetchL2Summary(),
    ]);
    if (!orderTicket.current || generation !== loadGeneration.current) return;

    const nextErrors: typeof resourceErrors = {};
    const reason = (value: unknown) => value instanceof Error ? value.message : String(value);

    if (picksResult.status === "fulfilled") setSnapshot(picksResult.value);
    else nextErrors.picks = reason(picksResult.reason);
    const accountConflict = [accountResult, ordersResult, curveResult, attributionResult].find(result =>
      result.status === "rejected" && result.reason instanceof PaperApiError && result.reason.status === 409);
    if (accountConflict?.status === "rejected") {
      setAccount(null);
      setOrders([]);
      setCurve(null);
      setAttribution([]);
      setSelection(undefined);
      setGuideOpen(false);
      setCancelledOrder(null);
      setAuthRequired(false);
      const detail = reason(accountConflict.reason);
      setResourceErrors({ ...nextErrors, account: detail, orders: detail, curve: detail, attribution: detail });
      setLoading(false);
      setRefreshing(false);
      return;
    }
    if (accountResult.status === "fulfilled") {
      setAccount(accountResult.value);
      setAuthRequired(false);
    } else if (accountResult.reason instanceof PaperApiError && accountResult.reason.status === 401) {
      setAuthRequired(true);
      setAccount(null);
    } else {
      setAuthRequired(false);
      nextErrors.account = reason(accountResult.reason);
    }
    if (ordersResult.status === "fulfilled") setOrders(ordersResult.value.orders);
    else nextErrors.orders = reason(ordersResult.reason);
    if (curveResult.status === "fulfilled") setCurve(curveResult.value);
    else nextErrors.curve = reason(curveResult.reason);
    if (attributionResult.status === "fulfilled") setAttribution(attributionResult.value.tickers);
    else nextErrors.attribution = reason(attributionResult.reason);
    if (l2Result.status === "fulfilled") setL2Summary(l2Result.value);
    else nextErrors.l2 = reason(l2Result.reason);
    setResourceErrors(nextErrors);
    setLoading(false);
    setRefreshing(false);
  }, [accountId, mode, side, ticker, userId]);

  useEffect(() => {
    mounted.current = true;
    void loadAll();
    return () => {
      mounted.current = false;
      ++loadGeneration.current;
    };
  }, [loadAll]);

  const lastReceipt = useRef(receipt);
  useEffect(() => {
    if (lastReceipt.current !== receipt && receipt) void loadAll(false);
    lastReceipt.current = receipt;
  }, [receipt, loadAll]);

  const picksRun = snapshot?.run;
  const board = snapshot ? resolvePaperPick(snapshot, pickQuery, null) : null;
  const picksFrozen = board?.status === "frozen" || board?.status === "mode_unavailable";
  const ticket = snapshot ? resolvePaperPick(snapshot, pickQuery, selection) : null;
  const selectedPick = ticket?.status === "ready" ? ticket.pick : null;
  const selectedSource = selectedPick ? pickOrderSource(selectedPick, side) : null;
  const picks = snapshot?.picks.slice(0, PAPER_SHORTLIST_SIZE) ?? [];
  if (selectedPick && !picks.some(pick => pick.ticker === selectedPick.ticker)) picks.push(selectedPick);

  async function handleCancel(orderId: number) {
    const trigger = document.activeElement;
    setCancelledOrder(null);
    await cancelOrder(userId, orderId, accountId);
    if (!ordersSection.current) return;
    if (document.activeElement === trigger || document.activeElement === document.body) {
      ordersSection.current?.focus({ preventScroll: true });
    }
    setCancelledOrder(orderId);
    await loadAll(false);
  }

  async function handleReset() {
    await resetAccount(userId, accountId);
    if (!orderTicket.current) return;
    onOrderCommitted(null);
    setCancelledOrder(null);
    onLedgerChange();
    await loadAll(false);
  }

  const totalReturn = account?.total_return_pct;
  const zh = locale === "zh";
  const paperError = resourceErrors.account;
  const orderReadError = paperError ?? resourceErrors.picks;
  const equityError = resourceErrors.curve ?? paperError;
  const accountUnavailable = authRequired || !!resourceErrors.account || !account;
  const selectedPosition = account?.positions.find(position => position.ticker === selectedPick?.ticker);
  const modeLabel = mode === "long" ? (zh ? "战略" : "Strategic") : (zh ? "战术" : "Tactical");
  const boardLabel = side === "short" ? (zh ? " · 偏空榜" : " · Bearish board") : "";
  const picksHref = `/picks?mode=${mode}&side=${side}`;
  const showOrderTicket = () => {
    orderTicket.current?.scrollIntoView({ block: "nearest" });
    orderTicket.current?.focus({ preventScroll: true });
  };
  const selectRecommendation = (pick: PicksResponse["picks"][number]) => {
    setSelection(pick.ticker);
    if (window.matchMedia("(max-width: 1023px)").matches) showOrderTicket();
  };

  return (
    <TmScreen className="paper-account-body">
      <PaperAccountHeader
        title={<span className="[overflow-wrap:anywhere]">{summary.name}</span>}
        subtitle={zh ? "选择推荐、提交模拟单，再回看持仓与收益。" : "Select a recommendation, place a paper order, then review positions and returns."}
        statuses={[
          { label: zh ? "账户状态" : "Account", value: loading ? (zh ? "读取中" : "Loading") : authRequired ? (zh ? "需登录" : "Sign in") : paperError ? (zh ? "待重试" : "Retry needed") : account ? (zh ? "就绪" : "Ready") : "—", tone: paperError ? "negative" : account ? "positive" : "warning" },
          { label: zh ? "持仓 / 待成交" : "Positions / pending", value: accountUnavailable ? "—" : `${account.positions.length} / ${account.pending_orders}` },
          { label: locale === "zh" ? "推荐来源" : "Pick source", value: picksRun ? `${modeLabel} · RUN #${picksRun.run_id}${boardLabel}` : "—", tone: picksFrozen ? "warning" : picksRun ? "positive" : "default" },
        ]}
        action={<TmButton variant="secondary" loading={refreshing} loadingLabel={zh ? "更新中" : "Updating"} onClick={() => void loadAll(false)}>{zh ? "刷新账户" : "Refresh account"}</TmButton>}
      />
      <TmPane
        title={locale === "zh" ? "账户概览" : "Account overview"}
        meta={
          <TmButton variant="ghost" aria-expanded={guideOpen} aria-controls="paper-account-help" onClick={() => setGuideOpen(open => !open)}>{zh ? "账户与规则" : "Account & rules"}</TmButton>
        }
      >
        <AccountMetrics curve={!accountUnavailable && !equityError && shouldChartPaperCurve(account) ? curve : null}>
          <Metric label={t(locale, "sim.account.nav")} value={!accountUnavailable && account.portfolio_value !== null ? `$${FMT.format(account.portfolio_value)}` : "—"} />
          <Metric label={t(locale, "sim.account.cash")} value={!accountUnavailable ? `$${FMT.format(account.available_cash)}` : "—"} />
          <Metric label={t(locale, "sim.account.unrealized")} value={!accountUnavailable && account.unrealized_pnl !== null ? `${account.unrealized_pnl > 0 ? "+" : account.unrealized_pnl < 0 ? "-" : ""}$${FMT.format(Math.abs(account.unrealized_pnl))}` : "—"} tone={accountUnavailable || !account.unrealized_pnl ? "text-tm-fg" : account.unrealized_pnl > 0 ? "text-tm-pos" : "text-tm-neg"} />
          <Metric label={t(locale, "sim.workspace.total_return")} value={!accountUnavailable && totalReturn != null ? `${totalReturn > 0 ? "+" : ""}${totalReturn.toFixed(2)}%` : "—"} tone={accountUnavailable || !totalReturn ? "text-tm-fg" : totalReturn > 0 ? "text-tm-pos" : "text-tm-neg"} />
        </AccountMetrics>
        {!accountUnavailable ? <PaperDailyValuation account={account} locale={locale} /> : null}
        {guideOpen ? (
          <div id="paper-account-help" className="flex flex-wrap items-center justify-between gap-4 border-t border-tm-rule px-6 py-3 text-xs leading-5 text-tm-muted">
            <div><p>{t(locale, "sim.workspace.disclosure")}</p><p>{t(locale, "sim.workspace.source_note")}</p>{!accountUnavailable && account.reserved_cash > 0 ? <p>{zh ? "待成交订单预留现金" : "Cash reserved for pending orders"} ${FMT.format(account.reserved_cash)}</p> : null}</div>
            {!accountUnavailable ? <TwoStepConfirm idleLabel={t(locale, "sim.reset_btn")}
              warnText={zh
                ? `重置「${summary.name}」会取消挂单，并以 ${USD.format(account.initial_cash)} 开启空仓新账期。旧账期记录保留；请先停止跟单。`
                : `Resetting “${summary.name}” cancels pending orders and starts an empty cohort with ${USD.format(account.initial_cash)}. Prior records are retained. Stop copying first.`}
              doneText={t(locale, "sim.reset_done")} onConfirm={handleReset} disabled={refreshing} /> : null}
          </div>
        ) : null}
      </TmPane>

      {picksFrozen ? <FrozenRecommendations /> : null}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.65fr)_minmax(330px,0.85fr)]">
        <TmPane
          className="min-w-0 lg:border-r lg:border-tm-rule"
          bodyClassName="lg:grow"
          title={zh ? "今日推荐 · 选择标的" : "Today's picks · Select a ticker"}
          meta={
            <span className="flex flex-wrap items-center gap-3"><span>{picksRun ? `${picksRun.market_date} · RUN #${picksRun.run_id}` : "—"}</span><TmLinkButton href={picksHref}>{zh ? "全部推荐" : "All picks"}</TmLinkButton></span>
          }
        >
          {resourceErrors.picks ? <SectionError detail={resourceErrors.picks} onRetry={() => void loadAll(false)} /> : null}
          {loading ? <Loading /> : !resourceErrors.picks || picks.length > 0 ? <PaperRecommendations picks={picks} selectedTicker={selectedPick?.ticker ?? null} actionable={!picksFrozen && !refreshing && !resourceErrors.picks} onSelect={selectRecommendation} /> : null}
        </TmPane>
        <TmPane className="min-w-0" title={t(locale, "sim.workspace.order_title")} meta={selectedPick ? <TmButton variant="ghost" onClick={() => setSelection(null)}>{t(locale, "sim.workspace.clear")}</TmButton> : undefined}>
          <div ref={orderTicket} role="region" tabIndex={-1} aria-label={zh ? "模拟下单区" : "Paper order ticket"} className="px-4 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-tm-accent">
            {receipt && !authRequired && <p role="status" className="mb-3 border-l-2 border-tm-pos pl-2 text-sm text-tm-fg">
              {zh ? `${receipt.ticker} 模拟单 #${receipt.id} 已提交，可在订单列表查看状态。` : `${receipt.ticker} paper order #${receipt.id} submitted. See the orders list for its status.`}
            </p>}
            {loading ? <Loading />
              : authRequired ? <AuthPrompt hint={t(locale, "sim.workspace.order_auth")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} />
              : selectedPick && selectedSource && account ? <>
                {orderReadError ? <SectionError detail={orderReadError} onRetry={() => void loadAll(false)} /> : null}
                <SimOrderForm
                  key={paperOrderKey(selectedSource)}
                  layout="ticket"
                  disabled={refreshing || !!orderReadError}
                  fixedTicker={selectedPick.ticker}
                  locale={locale}
                  onOrderCommitted={onOrderCommitted}
                  pickSource={selectedSource}
                  latestPrice={selectedPick.latest_price}
                  priceDate={selectedPick.price_date}
                  availableCash={paperError ? null : account.available_cash}
                  portfolioValue={paperError ? null : account.portfolio_value}
                  targetWeight={0.02}
                  manualSellQuantity={selectedPosition?.manual_qty ?? selectedPosition?.qty ?? 0}
                  initialSide={selectedPick.rating === "SELL" || selectedPick.rating === "UW" ? "sell" : "buy"}
                />
              </> : orderReadError ? <SectionError detail={orderReadError} onRetry={() => void loadAll(false)} />
              : ticket?.status === "frozen" ? <OrderingPaused market={picksRun?.market_date ?? null} picksHref={picksHref} />
              : ticket && ticket.status !== "ready" && ticket.status !== "unselected" ? <PickTicketStatus status={ticket.status} ticker={ticker} />
              : <p className="py-6 text-sm leading-6 text-tm-muted">{zh ? "从推荐列表选择一个标的，核对数量后再提交模拟单。" : "Choose a ticker from the recommendations, then review the quantity before submitting."}</p>}
          </div>
        </TmPane>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.65fr)_minmax(330px,0.85fr)]">
        <TmPane className="min-w-0 lg:border-r lg:border-tm-rule" title={t(locale, "sim.workspace.positions")} meta={accountUnavailable ? "—" : `${account.positions.length} ${zh ? "个标的" : "positions"}`}>
          {loading ? <Loading /> : authRequired ? <AuthPrompt hint={t(locale, "sim.auth.hint")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} /> : resourceErrors.account ? <SectionError detail={resourceErrors.account} onRetry={() => void loadAll(false)} /> : account ? <>
            {resourceErrors.attribution ? <SectionError detail={resourceErrors.attribution} onRetry={() => void loadAll(false)} /> : null}
            <PaperPositionsWithSource positions={account.positions} attribution={attribution} attributionAvailable={!resourceErrors.attribution} pendingOrders={account.pending_orders} onChoose={picksFrozen ? undefined : showOrderTicket} chooseDisabledReason={picksFrozen ? (zh ? "推荐快照暂不可交易，下单区已暂停；见页面顶部的快照状态。" : "The recommendation snapshot is not tradable, so the order ticket is paused; see the snapshot status at the top.") : undefined} />
          </> : null}
        </TmPane>
        <TmPane className="min-w-0" title={zh ? "我的模拟净值" : "My paper equity"} meta={curve?.base_date ?? (zh ? "按日估值" : "Daily marks")}>
          {loading ? <Loading /> : authRequired ? <AuthPrompt hint={t(locale, "sim.auth.hint")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} /> : equityError ? <SectionError detail={equityError} onRetry={() => void loadAll(false)} /> : shouldChartPaperCurve(account) ? <PaperCurvePane curve={curve} compact showDisclaimer={false} /> : <TmStatePane state="empty" title={zh ? "尚无持仓，暂不比较收益" : "No holdings yet, so no return comparison"} description={zh ? "账户一直是现金，净值固定在起点。产生持仓后才与 SPY 在同一起点比较。" : "The account has only held cash, so its value is flat by construction. SPY is compared once a position exists."} className="!min-h-[148px] rounded-none border-0 !bg-transparent" />}
          {!loading && !authRequired ? <><TmDisclosureButton expanded={sourceOpen} onClick={() => setSourceOpen(v => !v)} aria-controls="paper-source-details" label={t(locale, "sim.workspace.source_record")} />{sourceOpen ? <div id="paper-source-details">{resourceErrors.attribution ? <SectionError detail={resourceErrors.attribution} onRetry={() => void loadAll(false)} /> : <PaperSourceSummary rows={attribution} />}</div> : null}</> : null}
        </TmPane>
      </div>

      <TmPane title={t(locale, "sim.workspace.recent_orders")} meta={zh ? "最近 20 笔 · 手动市价单下一交易日收盘撮合" : "Latest 20 · Manual market orders fill at the next session's close"}>
        <div ref={ordersSection} role="region" tabIndex={-1} aria-label={t(locale, "sim.workspace.recent_orders")} className="focus-visible:outline focus-visible:outline-tm-accent">
          <div role="status" className={cancelledOrder === null ? undefined : "border-b border-tm-rule px-4 py-2 text-xs text-tm-pos"}>
            {cancelledOrder !== null ? (zh ? `已撤销模拟订单 #${cancelledOrder}` : `Paper order #${cancelledOrder} cancelled`) : null}
          </div>
          {loading ? <Loading /> : authRequired ? <AuthPrompt hint={t(locale, "sim.auth.hint")} cta={t(locale, "sim.auth.cta")} returnUrl={returnUrl} /> : resourceErrors.orders ? <SectionError detail={resourceErrors.orders} onRetry={() => void loadAll(false)} /> : <PaperOrdersPane orders={orders} onCancel={handleCancel} attribution={attribution} attributionStatus={resourceErrors.attribution ? "unavailable" : "ready"} showAttribution={false} showDisclaimer={false} />}
        </div>
      </TmPane>
      {!accountUnavailable ? <CopyPanel userId={userId} accountId={accountId} onChange={() => { onLedgerChange(); void loadAll(false); }} /> : null}
      <div>
        <TmDisclosureButton expanded={researchOpen} onClick={() => setResearchOpen(v => !v)} aria-controls="paper-system-evidence" label={zh ? "系统策略验证" : "System policy validation"} meta={zh ? "独立研究账户，不计入我的收益" : "Independent research books, excluded from my returns"} />
        {researchOpen ? <div id="paper-system-evidence"><RecommendationPerformance /><TmDisclosureButton expanded={ledgerOpen} onClick={() => setLedgerOpen(v => !v)} aria-controls="paper-ledger-details" label={zh ? "账本状态与历史异常" : "Book status & historical exceptions"} />{ledgerOpen ? <div id="paper-ledger-details">{resourceErrors.l2 ? <SectionError detail={resourceErrors.l2} onRetry={() => void loadAll(false)} /> : <PaperL2Evidence summary={l2Summary} />}</div> : null}</div> : null}
      </div>
    </TmScreen>
  );
}

function Loading() {
  const { locale } = useLocale();
  return <div role="status" className="px-3 py-10 font-tm-mono text-xs text-tm-muted">{t(locale, "common.loading")}</div>;
}

function AuthPrompt({ hint, cta, returnUrl }: {
  readonly hint: string;
  readonly cta: string;
  readonly returnUrl: string;
}) {
  return <div className="flex flex-col items-start gap-3 px-3 py-8"><p className="font-tm-mono text-xs text-tm-muted">{hint}</p><Link href={`/signin?${new URLSearchParams({ callbackUrl: returnUrl })}`} className="border border-tm-accent px-3 py-1.5 font-tm-mono text-xs text-tm-accent hover:bg-tm-accent hover:text-tm-bg">{cta}</Link></div>;
}

function SectionError({ detail, onRetry }: { readonly detail: string; readonly onRetry: () => void }) {
  const { locale } = useLocale();
  const authRequired = /authorization|authentication|unauthorized|\b401\b/i.test(detail);
  const message = authRequired
    ? (locale === "zh" ? "登录后可查看该区块，当前未将未知数据显示为空记录。" : "Sign in to view this section; unknown data is not shown as an empty record.")
    : (locale === "zh" ? "该区块暂时无法确认，未将其显示为零。" : "This section is unavailable; unknown data is not shown as zero.");
  return <div role={authRequired ? "status" : "alert"} className={`m-3 flex items-center justify-between gap-3 border px-3 py-2 font-tm-mono text-xs ${authRequired ? "border-tm-rule bg-tm-bg-2 text-tm-muted" : "border-tm-neg/40 bg-tm-neg/10 text-tm-neg"}`}><span>{message}</span><TmButton type="button" onClick={onRetry} variant={authRequired ? "secondary" : "danger"} size="xs">{locale === "zh" ? "重新检查" : "Check again"}</TmButton></div>;
}

function FrozenRecommendations() {
  const { locale } = useLocale();
  return <p role="status" className="mx-4 my-3 rounded-[2px] border border-tm-neg/40 bg-tm-neg/10 px-3 py-2 font-tm-mono text-xs leading-5 text-tm-neg">{t(locale, "picks.stale_freeze_banner")}</p>;
}

function PickTicketStatus({ status, ticker }: {
  readonly status: "invalid" | "mode_unavailable" | "superseded" | "not_ranked" | "no_close";
  readonly ticker: string | null;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const message = {
    invalid: zh ? "此推荐链接无效，请从推荐页重新打开。" : "This recommendation link is invalid. Open a new ticket from Picks.",
    mode_unavailable: zh ? "当前快照没有该推荐模式，暂时无法下单。" : "This recommendation mode is unavailable in the current snapshot.",
    superseded: zh ? "来源快照已过期或被替换，请核对当前推荐后重新选择。" : "The source snapshot has expired or been superseded. Review the current picks before selecting again.",
    not_ranked: zh ? `${ticker} 不在来源榜单中，请重新选择。` : `${ticker} is not in the source board. Select a current pick.`,
    no_close: zh ? `${ticker} 缺少快照交易日的有效收盘价，暂时无法下单。` : `${ticker}'s close is unavailable for the snapshot session.`,
  }[status];
  return <p role="status" className="py-6 text-sm leading-6 text-tm-muted">{message}</p>;
}

function OrderingPaused({ market, picksHref }: {
  readonly market: string | null;
  readonly picksHref: string;
}) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  return <div className="space-y-2 py-4 text-sm leading-6 text-tm-muted">
    <p className="text-tm-fg-2">{zh ? "下单区已暂停" : "Order ticket paused"}</p>
    <p>{zh ? `当前推荐快照（市场日 ${market ?? "—"}）未对齐最近完整交易日或未通过健康门槛，不能据此下单。新的合格快照发布后自动恢复；已有持仓与订单不受影响。` : `The current snapshot (market date ${market ?? "—"}) is not aligned with the latest complete session or failed the health gate, so it cannot be traded. Ordering resumes automatically after the next eligible snapshot; existing positions and orders are unaffected.`}</p>
    <TmLinkButton href={picksHref} variant="secondary" size="sm">{zh ? "查看快照状态" : "View snapshot status"}</TmLinkButton>
  </div>;
}
