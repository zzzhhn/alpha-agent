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
    <div className="tm-notice pointer-events-auto ml-auto max-w-sm">
      <div className="flex items-start gap-3 rounded-[2px] border border-tm-rule-2 bg-tm-bg-2 px-4 py-3 shadow-[var(--tm-shadow-floating)]">
        <RefreshCw
          className="mt-0.5 h-4 w-4 shrink-0 text-tm-accent"
          strokeWidth={1.75}
        />
        <div className="flex flex-col gap-2">
          <div role="status" className="font-tm-mono text-[12px] text-tm-fg">
            {t(locale, "version.new_available")}
          </div>
          <div className="font-tm-mono text-xs text-tm-muted">
            {t(locale, "version.refresh_hint")}
          </div>
          <div className="mt-0.5 flex items-center gap-2">
            <TmButton
              variant="secondary"
              size="xs"
              onClick={() => window.location.reload()}
              className="rounded"
            >
              {t(locale, "version.refresh_now")}
            </TmButton>
            <TmButton
              variant="secondary"
              size="xs"
              onClick={dismiss}
              className="rounded"
            >
              {t(locale, "version.later")}
            </TmButton>
          </div>
        </div>
      </div>
    </div>
  );
}
