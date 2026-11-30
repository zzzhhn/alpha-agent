"use client";

import { useEffect, useState } from "react";
import { TmButton } from "@/components/tm/TmButton";
import { TmTextarea } from "@/components/tm/TmField";
import { useLocale } from "@/components/layout/LocaleProvider";
import { DEFAULT_WEIGHTS, WEIGHTS_KEY } from "@/lib/weights-override";

// Single source of truth: the canonical default + storage key live in
// weights-override.ts so the editor and the client reweight engine never
// drift. Includes supply_chain (serenity seam #2) + the display-only signals.
const KEY = WEIGHTS_KEY;

const DEFAULT_JSON = JSON.stringify(DEFAULT_WEIGHTS, null, 2);

export default function WeightsEditor() {
  const { locale } = useLocale();
  const zh = locale === "zh";
  const [text, setText] = useState(DEFAULT_JSON);
  const [readFailed, setReadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const stored = localStorage.getItem(KEY);
      if (stored) setText(stored);
    } catch {
      setReadFailed(true);
    }
  }, []);

  function handleSave() {
    setReceipt(null);
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError(zh ? "请输入由信号名和权重组成的 JSON 对象。" : "Enter a JSON object mapping signals to weights.");
        return;
      }
      const known = new Set(Object.keys(DEFAULT_WEIGHTS));
      const unknown = Object.keys(parsed).filter((name) => !known.has(name));
      if (unknown.length) {
        setError(zh ? `未知信号：${unknown.join(", ")}。可用信号见“恢复默认”后的列表。` : `Unknown signals: ${unknown.join(", ")}. Restore defaults to see valid names.`);
        return;
      }
      const values = Object.values(parsed);
      if (
        values.length === 0 ||
        !values.every((v) => typeof v === "number" && Number.isFinite(v))
      ) {
        setError(zh ? "请填写权重，所有权重都必须是有限数值。" : "Enter weights; all values must be finite numbers.");
        return;
      }
      if ((values as number[]).some((v) => v < 0)) {
        setError(zh ? "权重不能为负数。" : "Weights cannot be negative.");
        return;
      }
      // The composite renormalizes weights across surviving signals, so the
      // absolute sum is irrelevant — only the relative values matter. We just
      // need at least one positive weight so the normalizer has a denominator.
      const sum = (values as number[]).reduce((a, b) => a + b, 0);
      if (sum <= 0) {
        setError(zh ? "至少一个权重必须大于 0。" : "At least one weight must be greater than 0.");
        return;
      }
      const prev = localStorage.getItem(KEY);
      localStorage.setItem(KEY, text);
      // The native storage event only fires in OTHER tabs; dispatch a synthetic
      // one so card components in THIS tab reweight live (mirrors useFactorMode).
      window.dispatchEvent(
        new StorageEvent("storage", { key: KEY, oldValue: prev, newValue: text }),
      );
      setError(null);
      setReadFailed(false);
      setReceipt(zh ? "权重已保存在本浏览器。" : "Weights saved in this browser.");
    } catch (e) {
      setError(e instanceof SyntaxError
        ? (zh ? "JSON 格式有误，请检查引号、逗号和括号。" : "Invalid JSON. Check quotes, commas, and braces.")
        : (zh ? "未能保存本地权重。" : "Could not save local weights."));
    }
  }

  function handleReset() {
    try {
      const prev = localStorage.getItem(KEY);
      if (prev !== null) {
        localStorage.removeItem(KEY);
        window.dispatchEvent(
          new StorageEvent("storage", { key: KEY, oldValue: prev, newValue: null }),
        );
      }
      setText(DEFAULT_JSON);
      setError(null);
      setReadFailed(false);
      setReceipt(zh ? "已恢复默认权重。" : "Default weights restored.");
    } catch {
      setReceipt(null);
      setError(zh ? "未能恢复默认权重。当前输入已保留。" : "Could not restore defaults. Your draft is still available.");
    }
  }

  return (
    <div className="flex flex-col gap-3 px-3 py-3">
      <TmTextarea
        label={zh ? "信号权重（JSON）" : "Signal weights (JSON)"}
        hint={zh ? "仅本机预览：只改变本浏览器里卡片的显示排序，不影响线上权重、推荐快照、机器人或回测。系统自动归一化，只比较相对大小。" : "Local preview only: changes how cards are ordered in this browser; live weights, recommendation snapshots, the bot and backtests are unaffected. Weights are normalized, so only relative values matter."}
        error={error ?? (readFailed ? (zh ? "无法读取本地权重。" : "Could not load local weights.") : undefined)}
        id="settings-weight-json"
        value={text}
        onChange={(next) => {
          setText(next);
          setError(null);
          setReceipt(null);
        }}
        spellCheck={false}
        textareaClassName="h-52 min-h-0 resize-none p-2 text-xs"
      />
      <div className="flex flex-wrap items-center gap-2 border-t border-tm-rule pt-2">
        <TmButton variant="primary" onClick={handleSave}>{zh ? "保存权重" : "Save weights"}</TmButton>
        <TmButton variant="ghost" onClick={handleReset}>{zh ? "恢复默认" : "Restore defaults"}</TmButton>
        {receipt ? (
          <span role="status" className="font-tm-mono text-xs text-tm-pos">{receipt}</span>
        ) : null}
      </div>
    </div>
  );
}
