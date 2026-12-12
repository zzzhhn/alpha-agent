// frontend/src/lib/suggestion.ts
import { t, type Locale } from "./i18n";

type I18nKey = Parameters<typeof t>[1];

export interface Suggestion {
  label: string;
  tone: "pos" | "neg" | "muted";
  // True when the 5d calibrated directional confidence is at/below coin-flip, so a
  // directional model view should be shown with a caution affordance. This
  // is the honesty gate from the "今日推荐 meaningful?" discussion: short-horizon
  // single-name edge is structurally modest, and the UI must say so rather than
  // dress a ~50% call up as conviction.
  caution: boolean;
}

const ACTION: Record<string, { key: I18nKey; tone: "pos" | "neg" | "muted" }> = {
  BUY: { key: "picks_table.sug_buy", tone: "pos" },
  OW: { key: "picks_table.sug_add", tone: "pos" },
  HOLD: { key: "picks_table.sug_hold", tone: "muted" },
  UW: { key: "picks_table.sug_trim", tone: "neg" },
  SELL: { key: "picks_table.sug_sell", tone: "neg" },
};

// Plain-language model view for a rating tier.  It deliberately does not emit
// a portfolio action: without current holdings, target weights, sector limits,
// and a risk budget the engine has no basis for saying "buy" or "add".
export function getSuggestion(
  rating: string,
  hitRate: number | null,
  locale: Locale,
): Suggestion {
  const a = ACTION[rating] ?? ACTION.HOLD;
  const caution = a.tone !== "muted" && hitRate !== null && hitRate <= 0.5;
  return { label: t(locale, a.key), tone: a.tone, caution };
}
