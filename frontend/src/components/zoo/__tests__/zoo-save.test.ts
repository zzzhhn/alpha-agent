import { afterEach, describe, expect, it, vi } from "vitest";
import { addToZoo, listZoo } from "@/lib/factor-zoo";
import { saveZooEntry } from "../zoo-save";

const factor = { name: "Draft", expression: "rank(close)", hypothesis: "Test" };

function stubStorage(readOnly = false) {
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (readOnly) throw new Error("Storage blocked");
        storage.set(key, value);
      },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Zoo save receipts", () => {
  it("does not offer a delete-as-undo for a saved expression update", () => {
    stubStorage();
    const old = addToZoo(factor);
    const receipt = saveZooEntry({ ...factor, name: "New test" });
    expect(receipt).toEqual({ updated: true, undo: undefined });
    expect(listZoo()).toMatchObject([{ id: old.id, name: "New test" }]);
  });

  it("undoes a new save only while the recorded entry still matches", () => {
    stubStorage();
    const first = saveZooEntry(factor);
    expect(first.undo?.()).toBe(true);
    expect(listZoo()).toEqual([]);

    const second = saveZooEntry(factor);
    addToZoo({ ...factor, name: "Updated elsewhere" });
    expect(second.undo?.()).toBe(false);
    expect(listZoo()).toMatchObject([{ name: "Updated elsewhere" }]);
  });

  it("does not report success when the storage library silently drops a write", () => {
    stubStorage(true);
    expect(() => saveZooEntry(factor)).toThrow("zoo_save_unconfirmed");
  });
});
