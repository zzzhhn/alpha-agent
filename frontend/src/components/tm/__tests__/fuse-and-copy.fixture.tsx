import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import WatchlistEditor from "@/components/settings/WatchlistEditor";
import { HistoryCollapsedSection } from "@/components/factor-lab/HistoryCollapsedSection";
import { BrainCandidateAudit } from "@/components/brain/BrainCandidateAudit";
import { LocaleProvider } from "@/components/layout/LocaleProvider";
import { TmButton } from "@/components/tm/TmButton";
import type { FactorProposal } from "@/lib/api/factor-lab";
import type { Locale } from "@/lib/i18n";
import "@/app/globals.css";

const history: FactorProposal[] = ["rank(close)", "rank(volume)", "ts_mean(close, 5)"].map((expression, id) => ({
  expression, id, status: "rejected", created_at: null, decided_at: null, decided_by: null, new_operators: [],
  evidence: { sharpes: [], ic_oos: 0, deflated_sharpe: 0, baseline_sharpe: 0, n_folds: 0, n_trials: 0, llm_rationale: "", operator_test_results: [] },
  diagnostic: { current_expression: "", weak_signal: null, weak_signal_ic: null, worst_fold_sharpe: null, worst_fold_window: null, symptom_summary: "" },
}));

function Surface({ path }: { path: string }) {
  const [visible, setVisible] = useState(true);
  const [run, setRun] = useState(1);
  return (
    <main className="tm-workspace h-dvh min-w-0 overflow-auto">
      <TmButton onClick={() => setVisible(!visible)}>{visible ? "Leave surface" : "Return to surface"}</TmButton>
      {visible && (path === "/settings" ? <WatchlistEditor /> : path === "/evolution"
        ? <HistoryCollapsedSection history={history} />
        : <><TmButton onClick={() => setRun(run + 1)}>Switch run</TmButton><BrainCandidateAudit runId={run} /></>)}
    </main>
  );
}

export function mount(locale: Locale) {
  localStorage.setItem("alphacore-locale", locale);
  const noop = () => {};
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AppRouterContext.Provider value={{ back: noop, forward: noop, refresh: noop, prefetch: noop, push: noop, replace: noop }}>
        <LocaleProvider initialLocale={locale}><Surface path={location.pathname} /></LocaleProvider>
      </AppRouterContext.Provider>
    </StrictMode>,
  );
}
