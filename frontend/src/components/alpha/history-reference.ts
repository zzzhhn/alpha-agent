import type { InputCardHistoryEntry } from "./HypothesisInputCard";

export function historyReferenceAt(draft: string, start: number, end: number) {
  if (start !== end) return null;
  const match = /(?:^|[\s([{:;,\uFF0C\u3002\uFF1B\uFF1A\u3001\uFF08\u3010])@([^@\s,;\uFF0C\u3002\uFF1B\u3001]*)$/u.exec(draft.slice(0, start));
  return match ? { from: start - match[1].length - 1, to: start, query: match[1] } : null;
}

export function insertHistoryReference(draft: string, range: { from: number; to: number }, text: string) {
  return {
    draft: draft.slice(0, range.from) + text + draft.slice(range.to),
    caret: range.from + text.length,
  };
}

export function searchLocalHistory(history: readonly InputCardHistoryEntry[], query: string) {
  const needle = query.normalize("NFKC").toLowerCase();
  return history.filter(entry => entry.request.text.trim() && (
    !needle || [entry.request.text, entry.result?.spec?.expression].some(
      value => value?.normalize("NFKC").toLowerCase().includes(needle),
    )
  ));
}
