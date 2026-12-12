// frontend/src/components/picks/SimOrderDrawer.tsx
"use client";

import type { RatingCard } from "@/lib/api/picks";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmDrawer } from "@/components/tm/TmDrawer";
import SimOrderForm from "./SimOrderForm";
import { t } from "@/lib/i18n";
import type { PickOrderSource } from "./paper-order-source";
import { useContext } from "react";
import { PaperUserScope } from "./PaperUserScope";

interface Props {
  readonly open: boolean;
  readonly source: PickOrderSource;
  readonly card: RatingCard;
  readonly cash?: number;
  readonly onClose: () => void;
  readonly onOrderPlaced: () => void;
}

export default function SimOrderDrawer({ open, source, card, cash, onClose, onOrderPlaced }: Props) {
  const { locale } = useLocale();
  const { notifyOrder, accountId, manualPositions, manualFeeBps } = useContext(PaperUserScope);

  return (
    <TmDrawer
      open={open}
      onClose={onClose}
      closeLabel={t(locale, "sim.close")}
      eyebrow={`${locale === "zh" ? "推荐快照" : "Pick snapshot"} #${source.runId} · ${source.marketDate}`}
      title={locale === "zh" ? "模拟下单" : "Simulated Order"}
      description={
        locale === "zh"
          ? (accountId == null ? "默认人类账户 · 不涉及真实资金" : `人类账户 #${accountId} · 不涉及真实资金`)
          : (accountId == null ? "Default human account · Paper funds only" : `Human account #${accountId} · Paper funds only`)
      }
      width="md"
      bodyClassName="sm:p-6"
    >
      <SimOrderForm
        key={`${accountId}:${source.runId}:${source.ticker}`}
        disabled={!accountId}
        manualFeeBps={manualFeeBps}
        manualSellQuantity={manualPositions?.get(source.ticker) ?? 0}
        layout="ticket"
        fixedTicker={source.ticker}
        locale={locale}
        onOrderCommitted={() => {
          notifyOrder?.(source.ticker);
          onOrderPlaced();
        }}
        onPlaced={onClose}
        pickSource={source}
        pickRating={card.rating}
        latestPrice={card.latest_price}
        priceDate={card.price_date}
        availableCash={cash}
      />
    </TmDrawer>
  );
}
