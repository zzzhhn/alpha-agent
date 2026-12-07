"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { RotateCcw } from "lucide-react";
import { getWatchlist, addToWatchlist, removeFromWatchlist } from "@/lib/watchlist";
import { TmButton } from "@/components/tm/TmButton";
import { TmInput } from "@/components/tm/TmField";
import { TmPagination } from "@/components/tm/TmPagination";
import { usePausableCountdown } from "@/components/tm/usePausableCountdown";
import { useLocale } from "@/components/layout/LocaleProvider";
import { t } from "@/lib/i18n";
import styles from "./watchlist-fuse.module.css";

const PAGE_SIZE = 8;
const UNDO_MS = 5000;

function removalError(ticker: string, zh: boolean) {
  return zh ? `未能保存移除 ${ticker} 的操作。标的仍在列表中，可重试。` : `Could not save the removal of ${ticker}. It is still on the list; try again.`;
}

function WatchlistRow({ ticker, zh, visible, pending, failed, onToggle, onUndo, onExpire }: {
  ticker: string;
  zh: boolean;
  visible: boolean;
  pending: boolean;
  failed: boolean;
  onToggle: () => void;
  onUndo: () => void;
  onExpire: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const { remaining, paused } = usePausableCountdown(pending ? UNDO_MS : null, visible && (hovered || focused), onExpire);

  useLayoutEffect(() => {
    const node = button.current;
    setHovered(visible && window.matchMedia("(any-hover: hover)").matches && Boolean(node?.matches(":hover")));
    setFocused(visible && document.activeElement === node);
  }, [visible, pending]);

  return (
    <li hidden={!visible} className="px-3 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className={`font-tm-mono text-xs ${pending ? "text-tm-muted" : "text-tm-fg"}`}>{ticker}</span>
        <TmButton
          ref={button}
          variant={pending ? "secondary" : "ghost"}
          size="xs"
          className={pending ? styles.fuse : "text-tm-neg hover:text-tm-neg"}
          style={pending ? { "--fuse-left": remaining / UNDO_MS } as CSSProperties : undefined}
          aria-label={pending ? (zh ? `撤销移除 ${ticker}` : `Undo removal of ${ticker}`) : (zh ? `移除 ${ticker}` : `Remove ${ticker}`)}
          onPointerEnter={(event) => { if (event.pointerType === "mouse" || event.pointerType === "pen") setHovered(true); }}
          onPointerLeave={() => setHovered(false)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(event) => {
            if (pending && event.key === "Escape") {
              event.preventDefault();
              onUndo();
            }
          }}
          onClick={(event) => {
            // Pointer activation should not hold the fuse indefinitely after the pointer leaves.
            if (!pending && event.detail > 0) event.currentTarget.blur();
            onToggle();
          }}
        >
          {pending ? (
            <>
              <RotateCcw className="h-3 w-3" aria-hidden="true" /> {zh ? "撤销" : "Undo"}
              <span aria-hidden="true" className="text-tm-warn tabular-nums">
                {paused ? (zh ? "暂停" : "Paused") : `${Math.ceil(remaining / 1000)}s`}
              </span>
            </>
          ) : zh ? "移除" : "Remove"}
        </TmButton>
      </div>
      {failed && (
        <p role="alert" className="pt-1 text-xs text-tm-neg">{removalError(ticker, zh)}</p>
      )}
    </li>
  );
}

export default function WatchlistEditor() {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [list, setList] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [receipt, setReceipt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const pendingRemovals = useRef(new Set<string>());
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  const input = useRef<HTMLInputElement>(null);
  const pagination = useRef<HTMLDivElement>(null);
  const activePage = Math.min(page, Math.max(1, Math.ceil(list.length / PAGE_SIZE)));
  const firstIndex = (activePage - 1) * PAGE_SIZE;

  useEffect(() => {
    const initial = getWatchlist();
    setList(initial);
    // Opening Settings must be read-only. A stale or empty local list must
    // not replace the server mirror; explicit add/remove still dual-write.
  }, []);

  useLayoutEffect(() => {
    const cancelPending = () => {
      pendingRemovals.current.clear();
      setPending(new Set());
      setReceipt(null);
    };
    window.addEventListener("pagehide", cancelPending);
    return () => {
      window.removeEventListener("pagehide", cancelPending);
      pendingRemovals.current.clear();
    };
  }, []);

  function handleAdd() {
    const ticker = draft.trim().toUpperCase();
    if (!ticker) return;
    if (!/^[A-Z]{1,5}$/.test(ticker)) {
      setReceipt(null);
      setError(t(locale, "watchlist.invalid_ticker").replace("{ticker}", ticker));
      return;
    }
    try {
      const next = pendingRemovals.current.has(ticker) ? list : addToWatchlist(ticker);
      clearPending(ticker);
      setList([...next]);
      setPage(Math.floor(next.indexOf(ticker) / PAGE_SIZE) + 1);
      setDraft("");
      setError(null);
      setReceipt(zh ? `本浏览器已关注 ${ticker}。` : `${ticker} is on this browser's watchlist.`);
    } catch {
      saveFailed();
    }
  }

  function clearPending(ticker: string) {
    if (!pendingRemovals.current.delete(ticker)) return false;
    setPending(new Set(pendingRemovals.current));
    return true;
  }

  function undoRemoval(ticker: string) {
    if (!clearPending(ticker)) return;
    setReceipt(zh ? `已撤销，${ticker} 保留在原位。` : `Undone. ${ticker} is still in its original position.`);
  }

  function toggleRemoval(ticker: string) {
    if (pendingRemovals.current.has(ticker)) {
      undoRemoval(ticker);
      return;
    }
    pendingRemovals.current.add(ticker);
    setPending(new Set(pendingRemovals.current));
    setFailed((previous) => {
      const next = new Set(previous);
      next.delete(ticker);
      return next;
    });
    setReceipt(zh ? `${ticker} 将在倒计时结束后移除，可撤销。` : `${ticker} will be removed when the timer ends. You can undo it.`);
  }

  function commitRemoval(ticker: string) {
    if (!clearPending(ticker)) return;
    try {
      const next = removeFromWatchlist(ticker);
      if (next.length <= PAGE_SIZE && pagination.current?.contains(document.activeElement)) {
        input.current?.focus({ preventScroll: true });
      }
      setList(next);
      setPage((current) => Math.min(current, Math.max(1, Math.ceil(next.length / PAGE_SIZE))));
      setReceipt(zh ? `已从本浏览器的关注列表移除 ${ticker}。` : `Removed ${ticker} from this browser's watchlist.`);
    } catch {
      setFailed((previous) => new Set(previous).add(ticker));
      setReceipt(null);
    }
  }

  function saveFailed() {
    setReceipt(null);
    setError(zh ? "浏览器未能保存关注列表，请重试。" : "Could not save this browser's watchlist. Try again.");
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) handleAdd();
  }

  return (
    <div className="flex flex-col gap-3 px-3 py-3">
      <div className="flex items-start gap-2">
        <TmInput
          ref={input}
          fieldSize="sm"
          label={zh ? "股票代码" : "Ticker symbol"}
          error={error ?? undefined}
          placeholder={t(locale, "watchlist.input_placeholder")}
          value={draft}
          onChange={(next) => {
            setDraft(next);
            setError(null);
          }}
          onKeyDown={handleKeyDown}
          className="min-w-0 flex-1"
        />
        <TmButton variant="primary" className="mt-5" onClick={handleAdd} disabled={!draft.trim()}>
          {zh ? "添加" : "Add"}
        </TmButton>
      </div>
      {list.length === 0 ? (
        <div className="font-tm-mono text-xs text-tm-muted py-2">
          {t(locale, "watchlist.empty")}
        </div>
      ) : (
        <ul className="flex flex-col divide-y divide-tm-rule border border-tm-rule">
          {list.map((ticker, index) => {
            const visible = index >= firstIndex && index < firstIndex + PAGE_SIZE;
            // Keep pending rows mounted off-page so flipping pages does not restart their timers.
            if (!visible && !pending.has(ticker)) return null;
            return <WatchlistRow key={ticker} ticker={ticker} zh={zh} visible={visible}
              pending={pending.has(ticker)} failed={failed.has(ticker)}
              onToggle={() => toggleRemoval(ticker)} onUndo={() => undoRemoval(ticker)} onExpire={() => commitRemoval(ticker)} />;
          })}
        </ul>
      )}
      {list.length > PAGE_SIZE && <div ref={pagination}><TmPagination page={activePage} pageSize={PAGE_SIZE} totalItems={list.length}
        onPageChange={setPage} onPageSizeChange={()=>{}} pageSizeOptions={[PAGE_SIZE]}
        labels={{navigation:zh ? "关注列表分页" : "Watchlist pagination",previous:zh ? "上一页" : "Prev",next:zh ? "下一页" : "Next",previousAriaLabel:zh ? "上一页" : "Previous page",nextAriaLabel:zh ? "下一页" : "Next page",pageSize:zh ? "每页" : "Per page",page:(current,total)=>`${current} / ${total}`,total:total=>zh ? `${total} 只` : `${total} tickers`}}/></div>}
      {Array.from(failed, (ticker) => {
        const index = list.indexOf(ticker);
        if (index < 0 || (index >= firstIndex && index < firstIndex + PAGE_SIZE)) return null;
        const targetPage = Math.floor(index / PAGE_SIZE) + 1;
        return <p key={ticker} role="alert" className="text-xs text-tm-neg">
          {removalError(ticker, zh)} {zh ? `位于第 ${targetPage} 页。` : `On page ${targetPage}.`}
        </p>;
      })}
      <p role="status" className={receipt ? "text-xs text-tm-fg-2" : "sr-only"}>{receipt}</p>
    </div>
  );
}
