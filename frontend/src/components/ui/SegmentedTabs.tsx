"use client";

import { useRef, type KeyboardEvent, type ReactNode } from "react";

import { useSelectionIndicator } from "./useSelectionIndicator";
import styles from "./SelectionIndicator.module.css";

export interface SegmentedTabItem<K extends string> {
  readonly key: K;
  readonly label: string;
  readonly icon?: ReactNode;
  /** Optional trailing node, such as a count pill or warning badge. */
  readonly badge?: ReactNode;
}

export function SegmentedTabs<K extends string>({
  items,
  active,
  onChange,
  ariaLabel,
  idBase,
  className = "",
}: {
  readonly items: ReadonlyArray<SegmentedTabItem<K>>;
  readonly active: K;
  readonly onChange: (key: K) => void;
  readonly ariaLabel?: string;
  readonly idBase?: string;
  readonly className?: string;
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);

  const { rootRef, indicatorRef } = useSelectionIndicator(':scope > [aria-selected="true"]');

  function moveFocus(index: number, event: KeyboardEvent<HTMLButtonElement>) {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % items.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    const item = items[next];
    if (!item) return;
    onChange(item.key);
    refs.current[next]?.focus();
  }

  return (
    <div
      ref={rootRef}
      role="tablist"
      aria-label={ariaLabel}
      className={`${styles.root} ${styles.tabs} flex items-stretch overflow-x-auto border-b border-tm-rule bg-tm-bg-2 ${className}`}
    >
      <span ref={indicatorRef} className={styles.indicator} data-selection-indicator="" aria-hidden="true" />
      {items.map((item, index) => {
        const isActive = item.key === active;
        const tabId = idBase ? `${idBase}-tab-${item.key}` : undefined;
        const panelId = idBase ? `${idBase}-panel-${item.key}` : undefined;
        return (
          <button
            key={item.key}
            ref={(node) => { refs.current[index] = node; }}
            id={tabId}
            type="button"
            role="tab"
            aria-selected={isActive}
            aria-controls={panelId}
            tabIndex={isActive ? 0 : -1}
            onClick={() => onChange(item.key)}
            onKeyDown={(event) => moveFocus(index, event)}
            className={[
              "relative flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap px-3 font-tm-mono text-xs uppercase tracking-[0.06em] transition-colors",
              index > 0 ? "border-l border-tm-rule/50" : "",
              isActive
                ? "font-semibold text-tm-accent"
                : "font-medium text-tm-muted hover:bg-tm-bg-3 hover:text-tm-fg",
            ].join(" ")}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.badge}
          </button>
        );
      })}
    </div>
  );
}
