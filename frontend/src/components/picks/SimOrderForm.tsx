// frontend/src/components/picks/SimOrderForm.tsx
"use client";

/**
 * SimOrderForm — reusable, COMPACT order-ticket form (terminal density).
 * Layout: one horizontal controls row (side · type · qty · limit · ticker) that
 * wraps gracefully in the narrow row-drawer, then a footer row with buying
 * power + a single primary "下单" action. Matches the dense reference mockup —
 * no full-width giant buttons, one green primary, border+text segmented toggles
 * (GradeBadge geometry — visual parity fix #4, no solid-fill segments besides
 * the one primary CTA).
 *
 * Used by:
 *  - SimOrderDrawer (fixedTicker set → ticker input hidden; attribution props
 *    set so the order links back to the pick it came from)
 *  - PaperTradePane, the /paper "下单" tab (ticker editable, no attribution)
 */
import { useContext, useEffect, useRef, useState } from "react";
import { placeOrder, fetchPaperAccount } from "@/lib/api/paper";
import { t, type Locale } from "@/lib/i18n";
import { CheckCircle } from "lucide-react";
import { TmButton } from "@/components/tm/TmButton";
import { TmInput } from "@/components/tm/TmField";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import type { PickOrderSource } from "./paper-order-source";
import { Disclaimer } from "./paper/PaperUi";
import { PaperUserScope } from "./PaperUserScope";

interface Props {
  /** When provided the ticker input is hidden and this value is used. */
  readonly fixedTicker?: string;
  readonly locale: Locale;
  readonly onPlaced?: () => void;
  /** Reports an accepted order to the owning page even after this form closes. */
  readonly onOrderCommitted?: (receipt: { id: number; ticker: string }) => void;
  /** Attribution (V038): set together by SimOrderDrawer when the order
   *  originates from a picks-row quick action. Omitted from the /paper trade
   *  tab, where orders are manual by definition. */
  readonly pickSource?: PickOrderSource;
  readonly latestPrice?: number | null;
  readonly priceDate?: string | null;
  readonly availableCash?: number | null;
  readonly portfolioValue?: number | null;
  readonly targetWeight?: number;
  readonly initialSide?: "buy" | "sell";
  readonly layout?: "compact" | "ticket";
  readonly disabled?: boolean;
  readonly manualSellQuantity?: number;
}

// sim_order.qty is a PostgreSQL int.
const MAX_ORDER_QTY = 2_147_483_647;

export function parseOrderQuantity(value: string): number | null {
  const quantity = Number(value);
  return Number.isSafeInteger(quantity) && quantity > 0 && quantity <= MAX_ORDER_QTY
    ? quantity
    : null;
}

const AMOUNT = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

const FIELD_LABEL =
  "mb-1 block font-tm-mono text-xs uppercase tracking-wide text-tm-muted";

/** Compact segmented pills — border+text active state (GradeBadge language),
 *  no solid fill. The order form's one primary CTA (submit) stays solid. */
function Segmented<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T;
  options: ReadonlyArray<{ key: T; label: string }>;
  onChange: (v: T) => void;
  ariaLabel: string;
}) {
  return (
    <TmToggleGroup
      value={value}
      onChange={onChange}
      ariaLabel={ariaLabel}
      size="sm"
      options={options.map((o) => ({ value: o.key, label: o.label }))}
    />
  );
}

export default function SimOrderForm({
  fixedTicker,
  locale,
  onPlaced,
  onOrderCommitted,
  pickSource,
  latestPrice,
  priceDate,
  availableCash,
  portfolioValue,
  targetWeight = 0.02,
  initialSide = "buy",
  layout = "compact",
  disabled = false,
  manualSellQuantity,
}: Props) {
  const { userId, accountId } = useContext(PaperUserScope);
  const formRef = useRef<HTMLFormElement>(null);
  const [ticker, setTicker] = useState(fixedTicker ?? "");
  const [side, setSide] = useState<"buy" | "sell">(initialSide);
  const [orderType, setOrderType] = useState<"market" | "limit">("market");
  const [qty, setQty] = useState<string>("1");
  const quantityEdited = useRef(false);
  const [limitPrice, setLimitPrice] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placed, setPlaced] = useState(false);
  const [cash, setCash] = useState<number | null>(availableCash ?? null);

  useEffect(() => {
    if (availableCash !== undefined) {
      setCash(availableCash);
      return;
    }
    if (!userId) return;
    let cancelled = false;
    fetchPaperAccount(userId, accountId)
      .then((a) => { if (!cancelled) setCash(a.available_cash); })
      .catch(() => { /* non-fatal — cash display remains blank */ });
    return () => { cancelled = true; };
  }, [accountId, availableCash, userId]);

  const allocation = portfolioValue ?? availableCash;
  useEffect(() => {
    if (quantityEdited.current || !fixedTicker || typeof latestPrice !== "number" || latestPrice <= 0) return;
    if (typeof allocation !== "number" || allocation <= 0) return;
    const suggested = Math.max(1, Math.floor((allocation * targetWeight) / latestPrice));
    setQty(String(suggested));
  }, [allocation, fixedTicker, latestPrice, targetWeight]);

  const canEstimateQuantity = allocation != null && allocation > 0 && latestPrice != null && latestPrice > 0;
  const sizingBasis = portfolioValue != null
    ? (locale === "zh" ? "组合净值" : "NAV")
    : (locale === "zh" ? "可用现金" : "available cash");
  const sizingHint = canEstimateQuantity
    ? (locale === "zh"
      ? `按${sizingBasis}的 ${(targetWeight * 100).toFixed(0)}% 估算初始数量，可调整。`
      : `Initial quantity uses ${(targetWeight * 100).toFixed(0)}% of ${sizingBasis}. Adjust as needed.`)
    : (locale === "zh" ? "请手动核对下单数量。" : "Review the share quantity manually.");

  const qtyNum = parseOrderQuantity(qty);
  const limitNum = parseFloat(limitPrice);
  const referencePrice = orderType === "limit" ? limitNum : latestPrice;
  const estimatedCost =
    qtyNum !== null && typeof referencePrice === "number" && isFinite(referencePrice)
      ? qtyNum * referencePrice
      : null;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!userId || disabled || submitting || !formRef.current) return;
    setError(null);
    setPlaced(false);
    const effectiveTicker = (fixedTicker ?? ticker).trim().toUpperCase();
    if (!effectiveTicker) { setError(t(locale, "sim.form.ticker_required")); return; }
    if (qtyNum === null) { setError(t(locale, "sim.form.qty_error")); return; }
    if (side === "sell" && manualSellQuantity !== undefined && qtyNum > manualSellQuantity) {
      setError(locale === "zh" ? `可手动卖出 ${manualSellQuantity} 股；跟单持仓不计入可卖数量。` : `You can sell ${manualSellQuantity} shares manually. Copied holdings are excluded.`);
      return;
    }
    if (orderType === "limit" && (!Number.isFinite(limitNum) || limitNum <= 0)) {
      setError(t(locale, "sim.form.limit_error")); return;
    }
    setSubmitting(true);
    let order;
    try {
      order = await placeOrder(userId, {
        ticker: effectiveTicker, side, order_type: orderType, qty: qtyNum,
        ...(orderType === "limit" ? { limit_price: limitNum } : {}),
        ...(pickSource ? {
          pick_date: pickSource.marketDate,
          pick_ticker: pickSource.ticker,
          pick_run_id: pickSource.runId,
          pick_mode: pickSource.mode,
          pick_side: pickSource.side,
        } : {}),
      }, accountId);
    } catch (err) {
      if (formRef.current) setError(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      if (formRef.current) setSubmitting(false);
    }
    onOrderCommitted?.({ id: order.order_id, ticker: effectiveTicker });
    if (!formRef.current) return;
    setPlaced(!onOrderCommitted);
    if (availableCash === undefined) {
      fetchPaperAccount(userId, accountId).then((a) => { if (formRef.current) setCash(a.available_cash); }).catch(() => {});
    }
    onPlaced?.();
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-3">
      {/* Controls row — packs horizontally, wraps in the narrow drawer */}
      <div className={layout === "ticket" ? "grid grid-cols-2 items-start gap-4 [&_[role=radiogroup]]:w-full [&_[role=radiogroup]>button]:flex-1 [&_[role=radiogroup]>button]:px-1" : "flex flex-wrap items-end gap-x-5 gap-y-3"}>
        {!fixedTicker && (
          <TmInput
            label={t(locale, "sim.form.ticker_label")}
            value={ticker}
            onChange={(next) => setTicker(next.toUpperCase())}
            placeholder="AAPL"
            fieldSize="sm"
            className="w-28"
            inputClassName="uppercase placeholder:normal-case"
          />
        )}
        {fixedTicker && (
          <div className={layout === "ticket" ? "col-span-2 flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5 border-b border-tm-rule pb-3" : undefined}>
            <div>
            <span className={FIELD_LABEL}>{t(locale, "sim.workspace.selected")}</span>
            <span className={`font-tm-mono font-semibold text-tm-fg ${layout === "ticket" ? "text-2xl" : "text-base"}`}>{fixedTicker}</span>
            </div>
            {typeof latestPrice === "number" ? (
              <span className="text-right font-tm-mono text-xs tabular-nums text-tm-fg-2">
                <span className={FIELD_LABEL}>{locale === "zh" ? "参考收盘价" : "Reference close"}</span>
                <span className="text-base font-medium text-tm-fg">${latestPrice.toFixed(2)}</span>
                {priceDate ? <span className="ml-1 text-tm-muted">({priceDate})</span> : null}
              </span>
            ) : null}
          </div>
        )}
        <div>
          <span className={FIELD_LABEL}>{t(locale, "sim.form.side_label")}</span>
          <Segmented
            value={side}
            onChange={setSide}
            ariaLabel={t(locale, "sim.form.side_label")}
            options={[
              { key: "buy", label: t(locale, "sim.order_side.buy") },
              { key: "sell", label: t(locale, "sim.order_side.sell") },
            ]}
          />
        </div>
        <div>
          <span className={FIELD_LABEL}>{t(locale, "sim.form.type_label")}</span>
          <Segmented
            value={orderType}
            onChange={setOrderType}
            ariaLabel={t(locale, "sim.form.type_label")}
            options={[
              { key: "market", label: t(locale, "sim.order_type.market") },
              { key: "limit", label: t(locale, "sim.order_type.limit") },
            ]}
          />
        </div>
        <div className={layout === "ticket" && orderType === "market" ? "col-span-2" : undefined}>
          <TmInput
            label={t(locale, "sim.form.qty_label")}
            type="number"
            min={1}
            max={MAX_ORDER_QTY}
            step={1}
            required
            value={qty}
            onChange={value => { quantityEdited.current = true; setQty(value); }}
            fieldSize="sm"
            className={layout === "ticket" ? "w-full" : "w-24"}
          />
          {fixedTicker && layout === "compact" ? <p className="mt-1 max-w-44 font-tm-mono text-xs leading-4 text-tm-muted">{sizingHint}</p> : null}
        </div>
        {orderType === "limit" && (
          <div>
            <TmInput
              label={t(locale, "sim.form.limit_label")}
              type="number"
              min={0.01}
              step={0.01}
              value={limitPrice}
              onChange={setLimitPrice}
              placeholder="0.00"
              fieldSize="sm"
              className={layout === "ticket" ? "w-full" : "w-28"}
            />
          </div>
        )}
      </div>
      {fixedTicker && layout === "ticket" && <p className="text-xs leading-5 text-tm-muted">{sizingHint}</p>}

      <div className={layout === "ticket" ? "space-y-4 border-t border-dashed border-tm-rule-2 pt-4" : "flex flex-wrap items-center justify-between gap-3 border-t border-tm-rule pt-3"}>
        <dl className={layout === "ticket" ? "space-y-2" : "flex flex-wrap gap-x-4 gap-y-2"}>
          <div className="flex items-baseline justify-between gap-2 text-xs text-tm-muted">
            <dt>{t(locale, "sim.available_cash")}</dt>
            <dd className="font-tm-mono text-tm-fg-2">{cash !== null ? `$${FMT.format(cash)}` : "—"}</dd>
          </div>
          {(layout === "ticket" || estimatedCost !== null) && (
            <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs text-tm-fg-2">
              <dt>{locale === "zh" ? "预计成交额" : "Estimated value"}</dt>
              <dd className={`font-tm-mono text-tm-fg ${layout === "ticket" ? "text-2xl" : ""}`}>
                {estimatedCost != null && estimatedCost > 0 ? `≈ $${AMOUNT.format(estimatedCost)}` : "—"}
              </dd>
            </div>
          )}
        </dl>
        {layout === "ticket" && <Disclaimer limitSide={orderType === "limit" ? side : undefined} />}
        <TmButton type="submit" disabled={!userId || submitting || disabled} size={layout === "ticket" ? "md" : "sm"} className={layout === "ticket" ? "w-full" : undefined}>
          {submitting ? t(locale, "sim.form.submitting") : t(locale, "sim.place_order")}
        </TmButton>
      </div>

      {error && (
        <p role="alert" className="break-words border border-tm-neg/40 bg-tm-neg/10 px-3 py-2 font-tm-mono text-xs text-tm-neg">{error}</p>
      )}
      {placed && (
        <div role="status" className="flex items-center gap-2 border border-tm-pos/40 bg-tm-pos/10 px-3 py-2 font-tm-mono text-xs text-tm-pos">
          <CheckCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          {locale === "zh" ? "模拟单已提交，请在订单列表查看状态。" : "Paper order submitted. Check the orders list for its status."}
        </div>
      )}
    </form>
  );
}
