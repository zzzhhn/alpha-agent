import type { ReactNode } from "react";
import { t, type Locale } from "@/lib/i18n";
import { TmCols2, TmPane } from "@/components/tm/TmPane";

const COLORS = [
  ["背景", "Background", "bg-tm-bg", "--tm-bg"],
  ["抬升表面", "Raised surface", "bg-tm-bg-2", "--tm-bg-2"],
  ["悬停表面", "Hover surface", "bg-tm-bg-3", "--tm-bg-3"],
  ["主要文字", "Foreground", "bg-tm-fg", "--tm-fg"],
  ["次要文字", "Secondary text", "bg-tm-fg-2", "--tm-fg-2"],
  ["弱化文字", "Muted text", "bg-tm-muted", "--tm-muted"],
  ["分隔线", "Rule", "bg-tm-rule", "--tm-rule"],
  ["强调分隔线", "Strong rule", "bg-tm-rule-2", "--tm-rule-2"],
  ["交互强调", "Accent", "bg-tm-accent", "--tm-accent"],
  ["交互强调背景", "Accent soft", "bg-tm-accent-soft", "--tm-accent-soft"],
  ["正向结果", "Positive", "bg-tm-pos", "--tm-pos"],
  ["正向结果背景", "Positive soft", "bg-tm-pos-soft", "--tm-pos-soft"],
  ["警告", "Warning", "bg-tm-warn", "--tm-warn"],
  ["警告背景", "Warning soft", "bg-tm-warn-soft", "--tm-warn-soft"],
  ["负向结果", "Negative", "bg-tm-neg", "--tm-neg"],
  ["负向结果背景", "Negative soft", "bg-tm-neg-soft", "--tm-neg-soft"],
  ["信息", "Information", "bg-tm-info", "--tm-info"],
  ["浮层遮罩", "Modal scrim", "bg-[var(--tm-scrim)]", "--tm-scrim"],
] as const;

const SPACING = [4, 8, 12, 16, 24, 32] as const;

export function ReferenceFoundations({ locale }: { readonly locale: Locale }) {
  const zh = locale === "zh";
  return (
    <div>
      <TmPane
        title={t(locale, "reference.pane.foundationColor")}
        meta={zh ? "语义色，不直接写 hex" : "semantic tokens, no component hex"}
        bodyClassName="grid grid-cols-2 gap-px bg-tm-rule p-px sm:grid-cols-3 xl:grid-cols-6"
      >
        {COLORS.map(([zhLabel, enLabel, colorClass, token]) => (
          <div key={token} className="min-w-0 bg-tm-bg px-3 py-3">
            <div className={`h-10 w-full border border-tm-rule ${colorClass}`} />
            <p className="mt-2 text-xs font-semibold text-tm-fg">{zh ? zhLabel : enLabel}</p>
            <code className="font-tm-mono text-xs text-tm-muted">{token}</code>
          </div>
        ))}
      </TmPane>

      <TmCols2>
        <TmPane title={t(locale, "reference.pane.foundationType")} bodyClassName="divide-y divide-tm-rule">
          <TypeRow label={zh ? "页面标题" : "Page title"}>
            <span className="font-tm-serif text-[28px] font-semibold text-tm-fg">
              {zh ? "研究工作台" : "Research Workstation"}
            </span>
          </TypeRow>
          <TypeRow label={zh ? "区域标题" : "Section title"}>
            <span className="text-[18px] font-semibold text-tm-fg">
              {zh ? "证据与决策" : "Evidence and decision"}
            </span>
          </TypeRow>
          <TypeRow label={zh ? "正文" : "Body"}>
            <span className="font-sans text-[12px] text-tm-fg-2">
              {zh ? "解释状态、证据与下一步。" : "Explain status, evidence, and the next step."}
            </span>
          </TypeRow>
          <TypeRow label={zh ? "控件与数据" : "Control and data"}>
            <span className="font-tm-mono text-xs tabular-nums text-tm-fg">
              SP500_subset · SHARPE 1.84
            </span>
          </TypeRow>
          <TypeRow label={zh ? "标签与说明" : "Label and caption"}>
            <span className="font-tm-mono text-xs font-semibold uppercase tracking-[0.06em] text-tm-muted">
              STATUS · UPDATED 08:32 UTC
            </span>
          </TypeRow>
          <TypeRow label={zh ? "强调正文 / 数据" : "Emphasized body / data"}>
            <span className="text-sm text-tm-fg">{zh ? "需要优先阅读的结论与数值" : "Priority evidence and values"} · 14px</span>
          </TypeRow>
          <TypeRow label={zh ? "紧凑标题" : "Compact heading"}>
            <span className="text-base font-semibold text-tm-fg">{zh ? "持仓上下文" : "Position context"} · 16px</span>
          </TypeRow>
          <TypeRow label={zh ? "关键指标" : "KPI value"}>
            <span className="font-tm-mono text-lg text-tm-fg">1.84 · 18px</span>
          </TypeRow>
          <TypeRow label={zh ? "重点对象 / 数值" : "Featured entity / value"}>
            <span className="font-tm-mono text-2xl text-tm-fg">NVDA · 24px</span>
          </TypeRow>
        </TmPane>

        <TmPane title={t(locale, "reference.pane.foundationGeometry")} bodyClassName="p-4">
          <p className="mb-4 max-w-prose text-xs leading-5 text-tm-fg-2">
            {zh
              ? "仅使用固定密度、间距与 0 至 2px 圆角。键盘焦点为 2px 语义绿色轮廓，不改变布局。"
              : "Use the fixed density and spacing scale with 0 to 2px radius. Keyboard focus is a 2px semantic outline that never changes layout."}
          </p>
          <div className="space-y-2">
            {SPACING.map((space) => (
              <div key={space} className="flex items-center gap-3 font-tm-mono text-xs text-tm-muted">
                <span className="w-8 tabular-nums">{space}px</span>
                <span className="h-2 bg-tm-accent" style={{ width: `${space * 3}px` }} />
              </div>
            ))}
          </div>
          <div className="mt-5 grid grid-cols-3 gap-2 font-tm-mono text-xs text-tm-fg-2">
            {["24px · XS", "28px · SM", "32px · MD"].map((height) => (
              <div key={height} className="border border-tm-rule bg-tm-bg-2 px-2 py-2 text-center">
                {height}
              </div>
            ))}
          </div>
          <div className="mt-6 grid grid-cols-2 gap-4 text-xs text-tm-fg-2">
            <div className="border border-tm-rule bg-tm-bg-2 p-3 shadow-[var(--tm-shadow-floating)]">
              {zh ? "提示与通知阴影" : "Floating shadow"}<code className="block break-all">--tm-shadow-floating</code>
            </div>
            <div className="border border-tm-rule bg-tm-bg-2 p-3 shadow-[var(--tm-shadow-modal)]">
              {zh ? "对话框与抽屉阴影" : "Modal shadow"}<code className="block break-all">--tm-shadow-modal</code>
            </div>
          </div>
        </TmPane>
      </TmCols2>
      <TmPane title={zh ? "状态与动效" : "Interaction timing"} bodyClassName="divide-y divide-tm-rule">
        <TypeRow label={zh ? "按下与收起" : "Press and dismiss"}><code>--tm-motion-press · 90ms</code></TypeRow>
        <TypeRow label={zh ? "菜单与证据展开" : "Menus and evidence disclosures"}><code>--tm-motion-surface · 150ms</code></TypeRow>
        <TypeRow label={zh ? "移动选中位置" : "Move the selection"}><code>--tm-motion-travel · 260ms</code></TypeRow>
        <TypeRow label={zh ? "手动研究完成" : "Completed research run"}>{zh ? "结果标题细线 · 650ms" : "Result heading marker · 650ms"}</TypeRow>
        <TypeRow label={zh ? "减速曲线" : "Easing"}><code>--tm-motion-ease</code></TypeRow>
      </TmPane>
    </div>
  );
}

function TypeRow({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid min-h-16 grid-cols-[120px_1fr] items-center gap-4 px-4 py-3">
      <span className="font-tm-mono text-xs tracking-[0.06em] text-tm-muted">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
