"use client";

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { Database, Sigma } from "lucide-react";
import { useLocale } from "@/components/layout/LocaleProvider";
import { TmInput, TmSelect } from "@/components/tm/TmField";
import { TmDialog } from "@/components/tm/TmDialog";
import { SegmentedTabs } from "@/components/ui/SegmentedTabs";
import type { OperandCatalogResponse } from "@/lib/types";
import styles from "./OperandCatalog.module.css";

type Tab = "operators" | "operands";
type CatalogRow = { rowKey: string; name: string; category: string; tier: string; implemented: boolean };
const TABS = "data-catalog";
const CATEGORIES: Readonly<Record<string, string>> = {
  alt_data: "另类数据", analyst: "分析师", arithmetic: "算术", cross_section: "截面",
  fundamental: "基本面", group: "分组", logical: "逻辑", model: "模型", news: "新闻",
  option: "期权", price_volume: "价量", sentiment: "情绪", social_media: "社交媒体",
  time_series: "时间序列", transformational: "变换", vector: "向量", other: "其他",
};
const labelCategory = (category: string, zh: boolean) => (zh ? CATEGORIES[category] : undefined) ?? category.replaceAll("_", " ");

function CatalogResults({ rows, tab, label, zh, filterKey, selectedKey, onOpen }: {
  rows: readonly CatalogRow[]; tab: Tab; label: string; zh: boolean; filterKey: string;
  selectedKey: string | null; onOpen: (key: string) => void;
}) {
  const id = useId();
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const active = rows.findIndex(row => row.rowKey === cursor);
  const pointer = useRef<{ x: number; y: number }>();
  const entered = useRef(false);
  const optionId = (index: number) => `${id}-${index}`;
  const Glyph = tab === "operators" ? Sigma : Database;

  useEffect(() => {
    setCursor(null);
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [filterKey]);

  useEffect(() => {
    const view = viewport.current;
    const list = track.current;
    if (!view || !list) return;
    const frame = view.parentElement;
    if (!frame) return;
    const updateEdges = () => {
      frame.toggleAttribute("data-top", view.scrollTop > 1);
      frame.toggleAttribute("data-bottom", view.scrollHeight - view.clientHeight - view.scrollTop > 1);
    };
    updateEdges();
    view.addEventListener("scroll", updateEdges, { passive: true });
    const resize = new ResizeObserver(updateEdges);
    resize.observe(view);
    resize.observe(list);

    let stagger = 0;
    const reveal = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const row = entry.target as HTMLElement;
        const visible = entry.intersectionRatio >= 0.5;
        if (visible && !entered.current && stagger < 4) {
          row.style.setProperty("--row-delay", `${stagger++ * 36}ms`);
        } else if (!visible) {
          row.style.removeProperty("--row-delay");
        }
        if (!visible) row.dataset.entrySide = entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0) ? "above" : "below";
        row.toggleAttribute("data-in-view", visible);
      }
      entered.current = true;
    }, { root: view, threshold: 0.5 });
    for (const row of list.querySelectorAll('[role="option"]')) reveal.observe(row);
    return () => {
      view.removeEventListener("scroll", updateEdges);
      resize.disconnect();
      reveal.disconnect();
    };
  }, [rows]);

  function firstVisible() {
    const view = viewport.current;
    const list = track.current;
    if (!view || !list) return 0;
    const items = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]'));
    return Math.max(0, items.findIndex(row => list.offsetTop + row.offsetTop + row.offsetHeight / 2 >= view.scrollTop));
  }

  function revealRow(index: number, smooth: boolean) {
    const view = viewport.current;
    const list = track.current;
    const row = list?.children[index] as HTMLElement | undefined;
    if (!view || !list || !row) return;
    const top = list.offsetTop + row.offsetTop;
    const bottom = top + row.offsetHeight;
    const inset = 16;
    if (top < view.scrollTop + inset || bottom > view.scrollTop + view.clientHeight - inset) {
      const behavior = smooth && !window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto";
      view.scrollTo({ top: top < view.scrollTop + inset ? top - inset : bottom - view.clientHeight + inset, behavior });
    } else if (!smooth) {
      // Stop any in-flight keyboard scroll before opening the dialog.
      view.scrollTop = view.scrollTop;
    }
  }

  function activate(index: number) {
    const row = rows[index];
    if (!row) return;
    setCursor(row.rowKey);
    viewport.current?.focus({ preventScroll: true });
    onOpen(row.rowKey);
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!event.repeat) {
        const index = active < 0 ? firstVisible() : active;
        revealRow(index, false);
        activate(index);
      }
      return;
    }
    const last = rows.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" ? (active < 0 ? firstVisible() : Math.min(last, active + 1))
      : event.key === "ArrowUp" ? (active < 0 ? firstVisible() : Math.max(0, active - 1)) : null;
    if (next === null) return;
    event.preventDefault();
    setCursor(rows[next].rowKey);
    revealRow(next, true);
  }

  return <>
    {rows.length > 0 ? <div className={styles.frame}>
      <div ref={viewport} className={styles.viewport} role="listbox" tabIndex={0} aria-label={label}
        aria-describedby={`${id}-keys`} aria-activedescendant={active < 0 ? undefined : optionId(active)}
        onFocus={() => { if (active < 0) setCursor(rows[firstVisible()]?.rowKey ?? null); }}
        onKeyDown={handleKey}>
        <div ref={track} className={styles.track} role="presentation">
          {rows.map((row, index) => <div key={row.rowKey} id={optionId(index)} role="option" className={styles.item}
            aria-selected={selectedKey === row.rowKey} data-cursor={active === index || undefined}
            onPointerMove={event => {
              if (event.pointerType !== "mouse" || (pointer.current?.x === event.clientX && pointer.current?.y === event.clientY)) return;
              pointer.current = { x: event.clientX, y: event.clientY };
              setCursor(row.rowKey);
            }} onClick={() => activate(index)}>
            <div className={styles.tile}>
              <span className={styles.glyph}><Glyph aria-hidden="true" className="h-4 w-4" /></span>
              <span className="grid min-w-0 flex-1 gap-0.5">
                <code className="truncate font-semibold text-tm-accent">{row.name}</code>
                <span className="truncate text-tm-muted">{labelCategory(row.category, zh)}</span>
              </span>
              <span className="shrink-0 text-right font-tm-mono text-tm-muted">
                {row.tier}{!row.implemented && <span className="block text-tm-warn">{zh ? "未实现" : "Not implemented"}</span>}
              </span>
            </div>
          </div>)}
          {active >= 0 && <span aria-hidden="true" className={styles.indicator} style={{ "--row-index": active } as CSSProperties} />}
        </div>
      </div>
    </div> : <p className="px-3 py-6 text-xs text-tm-muted">{zh ? "没有匹配的条目。试试其他关键词或筛选条件。" : "No matches. Try another query or filter."}</p>}
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 border-t border-tm-rule px-3 py-2 text-xs text-tm-muted">
      <span role="status" className="font-tm-mono">{zh ? `${rows.length} 项结果` : `${rows.length} ${rows.length === 1 ? "result" : "results"}`}</span>
      {rows.length > 0 && <span id={`${id}-keys`}>{zh ? "↑↓ 浏览 · Enter 或空格查看" : "↑↓ Browse · Enter or Space to open"}</span>}
    </div>
  </>;
}

export function OperandCatalog({ catalog }: { catalog: OperandCatalogResponse }) {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [tab, setTab] = useState<Tab>("operators");
  const [tier, setTier] = useState("available");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const operatorsLabel = zh ? "算子" : "Operators";
  const operandsLabel = zh ? "操作数" : "Operands";
  const activeLabel = tab === "operators" ? operatorsLabel : operandsLabel;
  const rows = useMemo(() => (tab === "operators"
    ? catalog.operators.map((item, index) => ({
      ...item,
      rowKey: `operator:${item.name}:${index}`,
      example: item.example ?? item.signature ?? `${item.name}(…)`,
      detail: zh ? item.description_zh || item.function_zh || item.description_en : item.description_en || item.description_zh || item.function_zh,
    }))
    : catalog.operands.map((item, index) => ({
      ...item,
      rowKey: `operand:${item.name}:${index}`,
      category: item.category ?? "other",
      example: zh ? item.usage_zh || item.unit : item.unit || item.usage_zh,
      detail: zh ? item.description_zh || item.description_en : item.description_en || item.description_zh,
    }))).sort((a, b) => a.name.localeCompare(b.name)), [catalog, tab, zh]);
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => rows.filter((row) =>
    (tier === "all" || (tier === "available" ? row.implemented : row.tier === tier)) &&
    (!needle || [row.name, row.category, labelCategory(row.category, zh), row.description_zh, row.description_en, row.example, row.detail]
      .some((value) => value?.toLowerCase().includes(needle))),
  ), [rows, tier, needle, zh]);
  const selected = matches.find((row) => row.rowKey === selectedKey);
  const searchLabel = tab === "operators" ? (zh ? "搜索算子" : "Search operators") : (zh ? "搜索操作数" : "Search operands");

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-tm-rule bg-tm-bg-2">
        <SegmentedTabs idBase={TABS} className="border-b-0" ariaLabel={zh ? "目录类型" : "Catalog type"}
          items={[
            { key: "operators", label: `${operatorsLabel} · ${catalog.tier_summary.operators.total}` },
            { key: "operands", label: `${operandsLabel} · ${catalog.tier_summary.operands.total}` },
          ]}
          active={tab} onChange={(next) => { if (next !== tab) { setSelectedKey(null); setTab(next); setQuery(""); } }} />
        <span className="px-3 pb-1 font-tm-mono text-xs text-tm-muted sm:pb-0">{zh ? "名称升序" : "Name A–Z"}</span>
      </div>
      {(["operators", "operands"] as const).map((kind) => (
        <div key={kind} id={`${TABS}-panel-${kind}`} role="tabpanel" aria-labelledby={`${TABS}-tab-${kind}`} hidden={tab !== kind}>
          {tab === kind && <>
            <div className="flex flex-wrap items-center gap-2 border-b border-tm-rule px-3 py-2">
              <TmInput type="search" value={query} onChange={(value) => { setSelectedKey(null); setQuery(value); }}
                aria-label={searchLabel} placeholder={searchLabel} className="min-w-0 flex-[1_1_12rem] sm:max-w-xs" />
              <TmSelect value={tier} onChange={(value) => { setSelectedKey(null); setTier(value); }}
                aria-label={zh ? "可用性与层级" : "Availability and tier"}
                options={[
                  { value: "all", label: zh ? "全部条目" : "All entries" },
                  { value: "available", label: zh ? "仅已实现" : "Implemented only" },
                  ...(["T1", "T2", "T3"].map((value) => ({ value, label: value }))),
                ]} />
            </div>
            <CatalogResults rows={matches} tab={tab} label={activeLabel} zh={zh} filterKey={`${tier}:${needle}`}
              selectedKey={selectedKey} onOpen={setSelectedKey} />
          </>}
        </div>
      ))}
      <TmDialog open={!!selected} onClose={() => setSelectedKey(null)} title={selected?.name ?? ""}
        eyebrow={selected ? `${activeLabel} · ${labelCategory(selected.category, zh)} · ${selected.tier}` : activeLabel}
        closeLabel={zh ? "关闭目录详情" : "Close catalog detail"} className="!max-w-[720px]">
        {selected && <div className="space-y-4 text-xs leading-relaxed text-tm-fg-2">
          {!selected.implemented && <p className="text-tm-warn">{zh ? "未实现" : "Not implemented"}</p>}
          {selected.example && <p className="border border-tm-rule bg-tm-bg-2 p-3 font-tm-mono [overflow-wrap:anywhere]">{selected.example}</p>}
          {selected.detail && selected.detail !== selected.example && <p className="[overflow-wrap:anywhere]">{selected.detail}</p>}
          {!selected.example && !selected.detail && <p className="text-tm-muted">{zh ? "目录未提供说明。" : "No description in the catalog."}</p>}
        </div>}
      </TmDialog>
    </>
  );
}
