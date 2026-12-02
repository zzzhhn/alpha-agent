import type { HoldingReview } from "@/lib/api/paper-bot";
import type { Locale } from "@/lib/i18n";

export function holdingReviewLabel(locale: Locale, review?: HoldingReview) {
  const labels = {
    reviewed_hold: ["复核后继续持有", "Reviewed · hold"],
    insufficient: ["证据不足，无法复核", "Insufficient evidence to review"],
    not_confirmed: ["有研究，本轮未确认持有", "Research available · hold not confirmed"],
    target_proposed: ["已提出调仓", "Target change proposed"],
    missing: ["本轮无复核记录", "No review recorded this run"],
  } as const;
  return labels[review?.status ?? "missing"][locale === "zh" ? 0 : 1];
}
