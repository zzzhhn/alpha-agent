import type { AlertInboxItem } from "@/lib/api/alertsFeed";
import { queueFor, type AlertQueue } from "./alertPresentation";

export const ALERT_STACKED_QUERY = "(max-width: 1279px)";

export function canQuickSnooze(item: AlertInboxItem, queue: AlertQueue, now = Date.now()): boolean {
  if (queue !== "needs_action" || queueFor(item) !== queue || item.state.status !== "open" ||
    item.relevance !== "recommendation" || !item.context.in_recommendation || item.context.in_position ||
    item.severity === "critical" || item.stale || item.occurrences !== 1 ||
    item.member_ids?.length !== 1 || item.member_ids[0] !== item.id || !item.group_token) return false;

  // The server verifies the signature. Here we only gate the shortcut on the read window's shape/expiry.
  try {
    const [header, payload, signature, extra] = item.group_token.split(".");
    if (!header || !payload || !signature || extra !== undefined) return false;
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return claims?.kind === "window" && claims.ids?.length === 1 && claims.ids[0] === item.id &&
      (claims.exp === undefined || (Number.isFinite(claims.exp) && claims.exp * 1000 > now));
  } catch {
    return false;
  }
}
