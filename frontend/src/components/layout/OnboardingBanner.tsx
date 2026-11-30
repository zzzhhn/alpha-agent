"use client";

/**
 * First-visit onboarding banner (P2-3). A dismissable, non-blocking strip
 * shown on the default landing page that orients a new user to the core
 * loop and flags that LLM features need a key. Dismissal persists in
 * localStorage so it shows once.
 *
 * Deliberately NOT a multi-step modal wizard — for a single-operator tool
 * a one-glance banner beats an interruptive flow.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { X, Compass } from "lucide-react";

import { useLocale } from "@/components/layout/LocaleProvider";
import { useHasByok } from "@/hooks/useHasByok";
import { TmIconButton } from "@/components/tm/TmButton";

const DISMISS_KEY = "alphacore.onboarding.dismissed.v1";

export default function OnboardingBanner() {
  const { locale } = useLocale();
  // useHasByok calls getByok only for an authenticated session. An error
  // resolves to no key, preserving the existing onboarding fallback.
  const { hasKey, loading: keyLoading } = useHasByok();
  const configured = hasKey && !keyLoading;
  // Start hidden; reveal only after the post-mount localStorage check, so
  // a returning user never sees a flash of the banner.
  const [show, setShow] = useState(false);

  useEffect(() => {
    try {
      if (!window.localStorage.getItem(DISMISS_KEY)) setShow(true);
    } catch {
      // storage disabled — just don't show (no nag without a way to dismiss)
    }
  }, []);

  function dismiss() {
    setShow(false);
    try {
      window.localStorage.setItem(DISMISS_KEY, new Date().toISOString());
    } catch {
      // ignore — banner stays dismissed for this session regardless
    }
  }

  if (!show || keyLoading || configured) return null;

  const copy =
    locale === "zh"
      ? {
          title: "欢迎使用 AlphaCore",
          detail: "查看推荐后可在模拟仓验证。需要生成个股解读时，再连接模型。",
          settings: "连接模型",
          dismiss: "知道了",
        }
      : {
          title: "Welcome to AlphaCore",
          detail: "Explore the picks, then test them in paper trading. Connect a model when you want a stock brief.",
          settings: "Connect a model",
          dismiss: "Got it",
        };

  return (
    <div className="mx-4 mt-3 rounded border border-tm-accent/40 bg-tm-accent/5 px-4 py-3">
      <div className="flex items-start gap-3">
        <Compass
          aria-hidden
          className="mt-0.5 h-4 w-4 shrink-0 text-tm-accent"
          strokeWidth={1.75}
        />
        <div className="flex-1 space-y-1.5">
          <div className="text-sm font-semibold text-tm-fg">{copy.title}</div>
          <p className="text-xs leading-5 text-tm-fg-2">{copy.detail}</p>
          <Link
            href="/settings"
            className="inline-block text-xs text-tm-accent hover:underline"
          >
            {copy.settings}
          </Link>
        </div>
        <TmIconButton
          label={copy.dismiss}
          title={copy.dismiss}
          onClick={dismiss}
          className="shrink-0"
          icon={<X className="h-4 w-4" strokeWidth={1.75} />}
        />
      </div>
    </div>
  );
}
