import type { ReactNode } from "react";

export interface WorkbenchStatus {
  readonly label: string;
  readonly value: string;
  readonly tone?: "default" | "positive" | "warning" | "negative";
}

const STATUS_TONE: Record<NonNullable<WorkbenchStatus["tone"]>, string> = {
  default: "text-tm-fg",
  positive: "text-tm-pos",
  warning: "text-tm-warn",
  negative: "text-tm-neg",
};

export function WorkbenchHeader({
  eyebrow,
  title,
  subtitle,
  statuses,
  action,
}: {
  readonly eyebrow?: string;
  readonly title: ReactNode;
  readonly subtitle: string;
  readonly statuses?: readonly WorkbenchStatus[];
  readonly action?: ReactNode;
}) {
  return (
    <header className="flex min-h-[76px] shrink-0 flex-wrap items-center gap-x-5 gap-y-3 border-b border-tm-rule px-4 py-3 sm:px-5">
      <div className="min-w-0 flex-1 basis-48 xl:basis-56">
        {eyebrow ? (
          <p className="mb-1 font-tm-mono text-xs font-medium uppercase tracking-[0.12em] text-tm-accent">
            {eyebrow}
          </p>
        ) : null}
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="font-tm-serif text-2xl font-semibold leading-tight tracking-[-0.025em] text-tm-fg sm:text-[28px]">
            {title}
          </h1>
          <p className="max-w-prose text-sm leading-5 text-tm-fg-2 [text-wrap:pretty]">{subtitle}</p>
        </div>
      </div>

      {statuses && statuses.length > 0 ? (
        <div className="order-last flex w-full flex-wrap items-stretch gap-x-5 gap-y-1 border-t border-tm-rule pt-2 xl:order-none xl:w-auto xl:gap-0 xl:divide-x xl:divide-tm-rule xl:border-t-0 xl:pt-0">
          {statuses.map((status) => (
            <div key={status.label} className="min-w-0 xl:min-w-20 xl:px-4 xl:text-right xl:last:pr-0">
              <p className="font-tm-mono text-xs uppercase tracking-[0.1em] text-tm-muted">
                {status.label}
              </p>
              <p className={`break-words font-tm-mono text-sm font-medium tabular-nums xl:mt-1 ${STATUS_TONE[status.tone ?? "default"]}`}>
                {status.value}
              </p>
            </div>
          ))}
        </div>
      ) : null}

      {action ? <div className="max-w-full">{action}</div> : null}
    </header>
  );
}
