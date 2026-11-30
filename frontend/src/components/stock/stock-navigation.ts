import type { FactorMode, PicksSide } from "@/lib/api/picks";

function picksParams(mode?: FactorMode, side?: PicksSide) {
  const query = new URLSearchParams();
  if (mode) query.set("mode", mode);
  if (side === "short") query.set("side", side);
  return query;
}

export function picksEntryHref(mode?: FactorMode, side?: PicksSide): string {
  const query = picksParams(mode, side);
  return query.size ? `/picks?${query}` : "/picks";
}

export function picksStockHref(ticker: string, mode?: FactorMode, side?: PicksSide): string {
  const query = new URLSearchParams({ from: "picks" });
  picksParams(mode, side).forEach((value, key) => query.set(key, value));
  return `/stock/${encodeURIComponent(ticker)}?${query}`;
}

export function alertStockHref(ticker: string): string {
  return `/stock/${encodeURIComponent(ticker)}?from=alerts`;
}

export function stockReturnHref(params: Pick<URLSearchParams, "get"> | null): string {
  if (params?.get("from") === "alerts") return "/alerts";
  if (params?.get("from") !== "picks") return "/picks";
  const mode = params.get("mode");
  return picksEntryHref(mode === "short" || mode === "long" ? mode : undefined,
    params.get("side") === "short" ? "short" : "long");
}
