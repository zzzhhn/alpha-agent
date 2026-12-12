"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet } from "@/lib/api/client";
import { expectedUserHeaders } from "@/lib/api/expected-user";

export const RESEARCH_URL = "/api/user/investment/theses";

export function useUtcDay() {
  const today = () => new Date().toISOString().slice(0, 10);
  const [day, setDay] = useState(today);
  useEffect(() => {
    const refresh = () => setDay(today());
    const next = Date.parse(day + "T00:00:00Z") + 86_400_100;
    const timer = window.setTimeout(refresh, Math.max(0, next - Date.now()));
    window.addEventListener("focus", refresh);
    return () => { clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [day]);
  return day;
}

export function useReviewQueue(userId: string | null) {
  const day = useUtcDay();
  const [summary, showCount] = useState<{ owner: string; count: number } | null>(null);
  const version = useRef(0);
  const setCount = useCallback((count: number) => {
    version.current++;
    if (userId) showCount({ owner: userId, count });
  }, [userId]);
  useEffect(() => {
    if (!userId) return;
    // Another tab may have reviewed an order. Only request a count, never
    // replace an open note or let an older response undo a local save.
    let disposed = false;
    const refresh = () => {
      const request = ++version.current;
      apiGet<{ due_count: number }>(RESEARCH_URL + "?view=queue", { headers: expectedUserHeaders(userId) })
        .then(data => { if (!disposed && version.current === request) showCount({ owner: userId, count: data.due_count }); })
        .catch(() => { if (!disposed && version.current === request) showCount(null); });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { disposed = true; window.removeEventListener("focus", refresh); };
  }, [userId, day]);
  return { dueCount: summary && summary.owner === userId ? summary.count : null, setCount };
}
