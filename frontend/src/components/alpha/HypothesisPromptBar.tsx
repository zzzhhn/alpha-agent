"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { TmButton } from "@/components/tm/TmButton";
import { TmTextarea } from "@/components/tm/TmField";
import type { InputCardHistoryEntry } from "./HypothesisInputCard";
import { historyReferenceAt, insertHistoryReference, searchLocalHistory } from "./history-reference";

type Reference = NonNullable<ReturnType<typeof historyReferenceAt>> & { draft: string };

export function HypothesisPromptBar({ value, onChange, history, label, placeholder, disabled, zh }: {
  value: string;
  onChange: (value: string) => void;
  history: readonly InputCardHistoryEntry[];
  label: string;
  placeholder: string;
  disabled: boolean;
  zh: boolean;
}) {
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const composing = useRef(false);
  const pendingSelection = useRef<{ draft: string; caret: number } | null>(null);
  const dismissed = useRef<{ draft: string; caret: number } | null>(null);
  const [reference, setReference] = useState<Reference | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const open = !disabled && reference !== null && reference.draft === value;
  const query = open ? reference.query : null;
  const matches = useMemo(() => query === null ? [] : searchLocalHistory(history, query), [history, query]);
  const index = Math.max(0, matches.findIndex(entry => entry.id === activeId));
  const active = matches[index];

  function inspect(node: HTMLTextAreaElement, draft = node.value) {
    if (composing.current || pendingSelection.current || disabled || document.activeElement !== node) return;
    const { selectionStart, selectionEnd } = node;
    if (dismissed.current?.draft === draft && dismissed.current.caret === selectionStart && selectionStart === selectionEnd) return;
    dismissed.current = null;
    const range = historyReferenceAt(draft, selectionStart, selectionEnd);
    setReference(previous => {
      if (!range) return null;
      if (previous?.draft === draft && previous.from === range.from && previous.to === range.to) return previous;
      return { ...range, draft };
    });
  }

  function dismiss() {
    if (editor.current) dismissed.current = { draft: editor.current.value, caret: editor.current.selectionStart };
    setReference(null);
    setActiveId(null);
  }

  useEffect(() => {
    setActiveId(null);
  }, [reference]);

  useLayoutEffect(() => {
    const next = pendingSelection.current;
    const node = editor.current;
    if (!next || !node || node.value !== next.draft) return;
    node.setSelectionRange(next.caret, next.caret);
    node.focus({ preventScroll: true });
    pendingSelection.current = null;
  }, [value]);

  useLayoutEffect(() => {
    const viewport = list.current;
    const row = viewport?.children.item(index) as HTMLElement | null | undefined;
    if (!viewport || !row) return;
    const rowBox = row.getBoundingClientRect();
    const viewBox = viewport.getBoundingClientRect();
    if (rowBox.bottom > viewBox.bottom) viewport.scrollTop += rowBox.bottom - viewBox.bottom;
    else if (rowBox.top < viewBox.top) viewport.scrollTop -= viewBox.top - rowBox.top;
  }, [index, matches]);

  function edit(draft: string, caret: number, reopen: boolean) {
    dismissed.current = reopen ? null : { draft, caret };
    if (draft === value && editor.current) {
      editor.current.setSelectionRange(caret, caret);
      editor.current.focus({ preventScroll: true });
    } else {
      pendingSelection.current = { draft, caret };
      onChange(draft);
    }
    const range = reopen ? historyReferenceAt(draft, caret, caret) : null;
    setReference(range ? { ...range, draft } : null);
    setActiveId(null);
  }

  function choose(entry: InputCardHistoryEntry) {
    const node = editor.current;
    if (!open || composing.current || !node || node.value !== reference.draft ||
      node.selectionStart !== reference.to || node.selectionEnd !== reference.to) return;
    const next = insertHistoryReference(value, reference, entry.request.text);
    edit(next.draft, next.caret, false);
  }

  function startReference() {
    const node = editor.current;
    if (!node || disabled || composing.current) return;
    const { selectionStart, selectionEnd } = node;
    const existing = historyReferenceAt(value, selectionStart, selectionEnd);
    if (existing) {
      dismissed.current = null;
      node.focus({ preventScroll: true });
      setReference({ ...existing, draft: value });
      setActiveId(null);
      return;
    }
    const prefix = value.slice(0, selectionEnd);
    const marker = prefix && !/\s$/u.test(prefix) ? " @" : "@";
    edit(prefix + marker + value.slice(selectionEnd), selectionEnd + marker.length, true);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!open || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (active && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActiveId(matches[(index + step + matches.length) % matches.length].id);
      } else if (event.key === "Enter") {
        if (active) {
          event.preventDefault();
          choose(active);
        } else dismiss();
      }
    }
  }

  const title = zh ? "引用历史假设" : "Reference hypothesis history";
  return (
    <div className="alpha-prompt-bar" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dismiss();
    }}>
      <TmTextarea
        ref={editor}
        value={value}
        onChange={draft => {
          onChange(draft);
          if (editor.current) inspect(editor.current, draft);
        }}
        placeholder={placeholder}
        aria-label={label}
        aria-describedby={`${id}-hint`}
        aria-autocomplete="list"
        aria-controls={open ? `${id}-results` : undefined}
        aria-activedescendant={open && active ? `${id}-option-${index}` : undefined}
        onSelect={event => inspect(event.currentTarget)}
        onFocus={event => inspect(event.currentTarget)}
        onKeyDown={onKeyDown}
        onCompositionStart={() => { composing.current = true; setReference(null); }}
        onCompositionEnd={event => { composing.current = false; inspect(event.currentTarget); }}
        rows={3}
        textareaClassName="min-h-[116px] resize-y bg-tm-bg-2 px-4 py-3 text-sm leading-6"
        disabled={disabled}
      />
      <span className="sr-only" id={`${id}-hint`}>
        {zh ? "输入 @ 搜索本地历史。用上下键选择，回车插入，Esc 关闭。" : "Type @ to search local history. Use arrow keys to choose, Enter to insert, and Escape to close."}
      </span>
      <div className="alpha-prompt-tools">
        <TmButton variant="ghost" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${id}-results` : undefined}
          onMouseDown={event => event.preventDefault()} onClick={startReference}
          onKeyDown={event => {
            if (open && event.key === "Escape") { event.stopPropagation(); dismiss(); }
          }}>
          <span aria-hidden="true">@</span> {title}
        </TmButton>
      </div>
      <div role="status" className="sr-only">
        {open && (zh ? `${matches.length} 条匹配历史` : `${matches.length} matching history entries`)}
      </div>
      {open && (
        <div className="alpha-prompt-results">
          <p className="px-3 py-1.5 text-xs text-tm-muted">{zh ? "本地假设历史" : "Local hypothesis history"}</p>
          <ul ref={list} id={`${id}-results`} role="listbox" aria-label={title}>
            {matches.map((entry, i) => (
              <li key={entry.id} id={`${id}-option-${i}`} role="option" aria-selected={i === index}
                onMouseDown={event => event.preventDefault()} onClick={() => choose(entry)}>
                <span className="line-clamp-2 text-tm-fg">{entry.request.text}</span>
                {entry.result?.spec?.expression && <code className="block truncate text-tm-muted">{entry.result.spec.expression}</code>}
                <span className="block text-tm-muted">{entry.timestamp}{entry.isFavorite ? " \u2605" : ""}</span>
              </li>
            ))}
          </ul>
          {matches.length === 0 && <p className="px-3 pb-2 text-xs text-tm-muted">{zh ? "没有匹配的历史假设" : "No matching hypotheses"}</p>}
        </div>
      )}
    </div>
  );
}
