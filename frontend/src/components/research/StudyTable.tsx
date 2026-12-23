"use client";

import { useState, type ReactNode } from "react";
import { TmPagination } from "@/components/tm/TmPagination";
import {
  TmTable, TmTableBody, TmTableCell, TmTableFrame, TmTableHead,
  TmTableHeaderCell, TmTableRow, TmTableRowHeader,
} from "@/components/tm/TmTable";

export type Nullable = number | null | undefined;
export function percent(n: Nullable, unit: "%" | " pp" = "%", signed = true) {
  if (n == null || !Number.isFinite(n)) return "—";
  const value = Math.abs(n) < .005 ? 0 : n;
  return (value < 0 ? "−" : signed && value > 0 ? "+" : "") + Math.abs(value).toFixed(2) + unit;
}
export function dollars(n: Nullable, signed = false) {
  if (n == null || !Number.isFinite(n)) return "—";
  return (n < -.00499 ? "−" : signed && n >= .005 ? "+" : "") + "$" +
    Math.abs(n).toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 2});
}
export const tone = (n: Nullable) => n == null || Math.abs(n) < .005 ? "text-tm-fg" : n > 0 ? "text-tm-pos" : "text-tm-neg";
export const gap = (a: Nullable, b: Nullable) => a == null || b == null ? null : a - b;

/** Same scale for every row. The signed text carries the entire value without color. */
export function Delta({ n, scale, pp = true }: { n: Nullable; scale?: number; pp?: boolean }) {
  return <span className={"inline-flex items-center gap-2 whitespace-nowrap font-tm-mono tabular-nums " + tone(n)}>
    {scale != null && n != null && <span aria-hidden className="relative hidden h-4 w-24 bg-tm-bg-2 sm:inline-block">
      <span className="absolute inset-y-0 left-1/2 w-px bg-tm-rule-2" />
      <span className="absolute inset-y-1 bg-current" style={{
        width: (scale > 0 ? Math.min(50, 50 * Math.abs(n) / scale) : 0) + "%",
        [n < 0 ? "right" : "left"]: "50%",
      }} />
    </span>}
    <span className={scale == null ? "" : "min-w-[9ch] text-right"}>{percent(n, pp ? " pp" : "%")}</span>
  </span>;
}

export function StudyTable({ zh, title, headers, rows, numericFrom = 1, paginate = false }: {
  zh: boolean; title: string; headers: string[]; rows: ReactNode[][]; numericFrom?: number; paginate?: boolean;
}) {
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(5);
  const pg = Math.min(page, Math.max(1, Math.ceil(rows.length / size)));
  const visible = paginate ? rows.slice((pg - 1) * size, pg * size) : rows;
  return <div className="min-w-0 space-y-1">
    <TmTableFrame role="region" aria-label={title} tabIndex={0}
      className="overscroll-x-contain focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-tm-accent">
      <TmTable density="compact" caption={title} className="whitespace-nowrap">
      <TmTableHead><TmTableRow>{headers.map((heading, i) =>
        <TmTableHeaderCell key={i} className={i === 0 ? "sticky left-0 z-10 bg-tm-bg-2" : undefined}
          textAlign={i < numericFrom ? "left" : "right"}>{heading}</TmTableHeaderCell>
      )}</TmTableRow></TmTableHead>
      <TmTableBody>{visible.map(([label, ...cells], i) => <TmTableRow key={i}>
        <TmTableRowHeader className="sticky left-0 z-10 bg-inherit">{label}</TmTableRowHeader>
        {cells.map((cell, j) => <TmTableCell key={j} numeric={j + 1 >= numericFrom}
          textAlign={j + 1 < numericFrom ? "left" : "right"}>{cell}</TmTableCell>)}
      </TmTableRow>)}</TmTableBody>
    </TmTable></TmTableFrame>
    {paginate && rows.length > 5 && <TmPagination page={pg} pageSize={size} totalItems={rows.length}
      pageSizeOptions={[5, 10, 20]} onPageChange={setPage} onPageSizeChange={n => { setSize(n); setPage(1); }}
      labels={{navigation: title, previous: zh ? "上一页" : "Prev", next: zh ? "下一页" : "Next",
        previousAriaLabel: zh ? "上一页" : "Previous page", nextAriaLabel: zh ? "下一页" : "Next page",
        page: (p, total) => p + " / " + total, total: n => zh ? n + " 条" : n + " rows", pageSize: zh ? "每页" : "Per page"}} />}
  </div>;
}
