"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import { TmButton } from "@/components/tm/TmButton";

// The commit SHA baked into THIS bundle at build time (next.config env). The
// live deploy's SHA comes from /api/fe/version at runtime; when they diverge,
// a newer version has shipped and we prompt a refresh.
const BAKED = process.env.NEXT_PUBLIC_BUILD_ID;
const POLL_MS = 60_000;

export default function VersionWatcher() {
  const { locale } = useLocale();
  const [newVersion, setNewVersion] = useState<string | null>(null);
  // Versions the user explicitly dismissed — don't re-prompt for the same one.
  const dismissedRef = useRef<string | null>(null);

  // Poll the live deploy version. Skip entirely when there's no real baked id
  // (local dev / "dev"), so localhost never shows the prompt.
  useEffect(() => {
    if (!BAKED || BAKED === "dev") return;

    let cancelled = false;
    const poll = async () => {
      try {
        const r = await fetch("/api/fe/version", { cache: "no-store" });
        if (!r.ok) return;
        const data: { version?: string } = await r.json();
        const live = data.version;
        if (
          !cancelled &&
          live &&
          live !== "dev" &&
          live !== BAKED &&
          live !== dismissedRef.current
        ) {
          setNewVersion(live);
        }
      } catch {
        // Transient network/poll failure — ignore; next tick retries.
      }
    };

    poll();
    const id = setInterval(poll, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  if (!newVersion) return null;

  const dismiss = () => {
    // Forgiveness: let the user defer the reload if mid-task. Remember this
    // version so the prompt doesn't immediately reappear on the next poll.
    dismissedRef.current = newVersion;
    setNewVersion(null);
  };

  return (
    <div data-version-notice className="tm-notice pointer-events-auto ml-auto max-w-[min(100%,24rem)]">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 rounded-[2px] border border-tm-rule-2 bg-tm-bg-2 px-3 py-2 shadow-[var(--tm-shadow-floating)] md:px-4 md:py-3">
        <RefreshCw
          aria-hidden
          className="col-start-1 row-start-1 mt-0.5 h-4 w-4 text-tm-accent"
          strokeWidth={1.75}
        />
        <div role="status" className="col-start-2 row-start-1 font-tm-mono text-[12px] text-tm-fg">
          {t(locale, "version.new_available")}
        </div>
        <div className="col-span-2 font-tm-mono text-xs text-tm-muted md:col-span-1 md:col-start-2">
          {t(locale, "version.refresh_hint")}
        </div>
        <div className="col-span-2 mt-0.5 flex flex-wrap items-center gap-2 md:col-span-1 md:col-start-2">
          <TmButton
            variant="secondary"
            size="xs"
            onClick={() => window.location.reload()}
            className="!h-auto min-h-6 max-w-full !whitespace-normal rounded [overflow-wrap:anywhere]"
          >
            {t(locale, "version.refresh_now")}
          </TmButton>
          <TmButton
            variant="secondary"
            size="xs"
            onClick={dismiss}
            className="!h-auto min-h-6 max-w-full !whitespace-normal rounded [overflow-wrap:anywhere]"
          >
            {t(locale, "version.later")}
          </TmButton>
        </div>
      </div>
    </div>
  );
}
