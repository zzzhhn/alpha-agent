import { addToZoo, listZoo, removeFromZoo } from "@/lib/factor-zoo";

export function saveZooEntry(entry: Parameters<typeof addToZoo>[0]) {
  const before = listZoo();
  const saved = addToZoo(entry);
  const after = listZoo();
  const snapshot = JSON.stringify(saved);
  if (!after.some((item) => JSON.stringify(item) === snapshot)) {
    throw new Error("zoo_save_unconfirmed");
  }

  // addToZoo upserts by expression. Deleting an upsert would delete the
  // previous entry too. Also keep a newer edit made after this save.
  const canUndo = after.length === before.length + 1;
  return {
    updated: before.some((item) => item.id === saved.id),
    undo: canUndo ? (): boolean => {
      if (!listZoo().some((item) => JSON.stringify(item) === snapshot)) return false;
      removeFromZoo(saved.id);
      return !listZoo().some((item) => item.id === saved.id);
    } : undefined,
  };
}
