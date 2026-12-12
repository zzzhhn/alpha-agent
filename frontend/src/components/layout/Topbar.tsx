"use client";

import { WorkstationMark } from "./WorkstationMark";

import { useCallback, useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { useLocale } from "./LocaleProvider";
import { t, type Locale } from "@/lib/i18n";
import { TmToggleGroup } from "@/components/tm/TmToggleGroup";
import { SystemHealthIndicator } from "./SystemHealth";

type Theme = "dark" | "light";

function getStoredTheme(): Theme {
  if (typeof window === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function applyTheme(theme: Theme): void {
  document.documentElement.setAttribute("data-theme", theme);
}

export function Topbar() {
  const { locale, setLocale } = useLocale();
  const [theme, setTheme] = useState<Theme>("dark");

  // Hydrate stored theme on mount; first render uses "dark" to match
  // the SSR `data-theme="dark"` on <html> from app/layout.tsx, avoiding
  // a flash before the useEffect runs.
  useEffect(() => {
    const initial = getStoredTheme();
    setTheme(initial);
    applyTheme(initial);
  }, []);

  const switchTheme = useCallback((next: Theme) => {
    try { localStorage.setItem("alphacore-theme", next); } catch { /* This tab still applies the preference. */ }
    applyTheme(next);
    setTheme(next);
  }, []);

  const switchLocale = useCallback(
    (next: Locale) => setLocale(next),
    [setLocale],
  );

  return (
    <header
      className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-y-1 border-b border-tm-rule bg-tm-bg-2 px-3 py-2 font-tm-mono text-xs sm:px-5"
      role="banner"
    >
      <div className="flex items-center gap-2 text-tm-fg">
        <WorkstationMark />
        <span className="font-tm-sans text-base font-bold tracking-[0.07em]">ALPHACORE</span>
        <span className="ml-1 hidden border-l border-tm-rule-2 pl-3 text-xs tracking-[0.14em] text-tm-fg-2 sm:inline">
          WORKSTATION
        </span>
        <span className="ml-4 hidden items-center gap-1.5 md:flex">
          <SystemHealthIndicator />
        </span>
      </div>

      <div className="flex min-w-0 flex-wrap gap-2">
        <TmToggleGroup<Locale>
          value={locale}
          onChange={switchLocale}
          ariaLabel="Locale"
          options={[
            { value: "en", label: "EN", ariaLabel: "English" },
            { value: "zh", label: "中", ariaLabel: "中文" },
          ]}
        />

        <TmToggleGroup<Theme>
          value={theme}
          onChange={switchTheme}
          ariaLabel={t(locale, "theme.toggle" as Parameters<typeof t>[1])}
          options={[
            {
              value: "light",
              label: <span className="flex items-center gap-1.5"><Sun aria-hidden className="size-3.5" /><span className="hidden sm:inline">{locale === "zh" ? "浅色" : "Light"}</span></span>,
              ariaLabel: t(locale, "theme.light" as Parameters<typeof t>[1]),
            },
            {
              value: "dark",
              label: <span className="flex items-center gap-1.5"><Moon aria-hidden className="size-3.5" /><span className="hidden sm:inline">{locale === "zh" ? "深色" : "Dark"}</span></span>,
              ariaLabel: t(locale, "theme.dark" as Parameters<typeof t>[1]),
            },
          ]}
        />
      </div>
    </header>
  );
}
