"use client";

import type {
  FactorBacktestResponse,
  HypothesisTranslateResponse,
} from "@/lib/types";
import { BacktestPane } from "./BacktestPane";
import { SmokePane } from "./SmokePane";
import { SpecPane } from "./SpecPane";
import { ResearchDiagram } from "@/components/workbench/ResearchDiagram";
import { useLocale } from "@/components/layout/LocaleProvider";
import type { ChainPaneStates, ChainState } from "./types";

interface Props {
  state: ChainState;
  panes: ChainPaneStates;
  onReTranslate: () => void;
  onRetryBacktest: () => void;
}

function extractTranslate(state: ChainState): HypothesisTranslateResponse | null {
  if (
    state.kind === "backtesting" ||
    state.kind === "backtest_error" ||
    state.kind === "done"
  ) {
    return state.translate;
  }
  return null;
}

function extractBacktest(state: ChainState): FactorBacktestResponse | null {
  return state.kind === "done" ? state.backtest : null;
}

export function EvidencePaneGrid({
  state,
  panes,
  onReTranslate,
  onRetryBacktest,
}: Props) {
  const { locale } = useLocale();
  const translate = extractTranslate(state);
  const backtest = extractBacktest(state);
  const translateError =
    state.kind === "translate_error" ? state.message : null;
  const backtestError =
    state.kind === "backtest_error" ? state.message : null;

  if (state.kind === "idle") {
    return (
      <section role="status" data-state="empty" className="alpha-evidence flex min-h-[160px] items-center gap-8 border border-tm-rule bg-tm-bg-2 px-6 py-5">
        <div className="hidden w-44 shrink-0 sm:block"><ResearchDiagram kind="expression" /></div>
        <div>
          <h3 className="font-tm-serif text-lg font-semibold text-tm-fg">{locale === "zh" ? "尚未运行" : "Not run yet"}</h3>
          <p className="mt-2 text-sm leading-6 text-tm-fg-2">{locale === "zh" ? "输入因子假设，或从示例中选一个起点。运行后在这里核对三项证据。" : "Enter a hypothesis or start with an example. Review three checks here after the run."}</p>
          <ol className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-xs text-tm-fg-2">
            {(locale === "zh" ? ["因子表达式", "冒烟检查", "样本外回测"] : ["Expression", "Smoke check", "Out-of-sample backtest"]).map((step, index) => (
              <li key={step}><span className="mr-2 font-tm-mono text-tm-muted">0{index + 1}</span>{step}</li>
            ))}
          </ol>
        </div>
      </section>
    );
  }

  return (
    <div className="alpha-evidence grid grid-cols-1 gap-3 lg:grid-cols-3">
      <SpecPane
        state={panes.spec}
        data={translate}
        errorMessage={translateError}
        onRetry={onReTranslate}
      />
      <SmokePane
        state={panes.smoke}
        data={translate !== null ? translate.smoke : null}
        backtest={backtest}
        errorMessage={translateError}
      />
      <BacktestPane
        state={panes.backtest}
        data={backtest}
        errorMessage={backtestError}
        onRetry={onRetryBacktest}
      />
    </div>
  );
}
