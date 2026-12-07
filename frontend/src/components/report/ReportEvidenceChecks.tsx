import { useLocale } from "@/components/layout/LocaleProvider";
import { TmPane } from "@/components/tm/TmPane";
import styles from "./evidence-checks.module.css";

const checks = {
  backtest: ["样本外回测", "Out-of-sample backtest"],
  today: ["当日信号", "Current signals"],
  exposure: ["市场暴露", "Market exposure"],
  ic: ["IC 时间序列", "IC time series"],
} as const;
export type EvidenceKey = keyof typeof checks;
type State = "waiting" | "running" | "received" | "failed";
export interface EvidenceRun {
  id: number;
  name: string;
  slot: "primary" | "compare";
  states: Record<EvidenceKey, State>;
}
const labels = {
  waiting: ["待运行", "Not started"], running: ["计算中", "Running"],
  received: ["已返回", "Received"], failed: ["请求失败", "Failed"],
} as const;

export function ReportEvidenceChecks({ run }: { run?: EvidenceRun | null }) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const lang = zh ? 0 : 1;
  const keys = Object.keys(checks) as EvidenceKey[];
  const received = keys.filter(key => run?.states[key] === "received").length;
  const title = zh ? "证据检查" : "Evidence checks";
  const slot = run?.slot === "compare" ? (zh ? "对比" : "Comparison") : (zh ? "主报告" : "Primary");
  return <TmPane title={title} meta={run ? `${slot} · ${run.name} · ${received}/4` : undefined}>
    <dl aria-label={title} aria-live="polite" aria-relevant="text" className="px-4 py-2 font-tm-mono text-xs">
      {keys.map(key => {
        const state = run?.states[key] ?? "waiting";
        return <div key={key} data-evidence-key={key} data-state={state} className={styles.row}>
          <dt className="flex items-center gap-2 text-tm-fg-2">
            <svg aria-hidden="true" viewBox="0 0 20 20" className={styles.mark}>
              <circle className={styles.ring} cx="10" cy="10" r="7.5" />
              {state === "received" && <path d="m6.6 10 2.2 2.2 4.6-4.7" />}
              {state === "failed" && <path d="m7.6 7.6 4.8 4.8m0-4.8-4.8 4.8" />}
            </svg>{checks[key][lang]}
          </dt>
          <dd>{labels[state][lang]}</dd>
        </div>;
      })}
    </dl>
  </TmPane>;
}
