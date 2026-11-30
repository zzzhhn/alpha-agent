"use client";

import { useContext, type ReactNode } from "react";
import { ToastContext } from "./ToastProvider";
import { Toast } from "./Toast";

export function ToastViewport({ children }: { readonly children?: ReactNode }) {
  const ctx = useContext(ToastContext);
  if (!ctx) return null;
  return (
    <div
      className="pointer-events-none fixed inset-x-3 bottom-3 z-50 ml-auto flex max-h-[38dvh] w-fit max-w-[calc(100%-1.5rem)] flex-col gap-2 overflow-y-auto overscroll-contain sm:inset-x-auto sm:right-4 sm:max-w-[calc(100%-2rem)] max-md:has-[[data-version-notice]]:max-h-[70dvh] [&>*]:shrink-0"
    >
      {children}
      {ctx.items.map((item) => (
        <div key={item.id} className="tm-notice pointer-events-auto">
          <Toast item={item} />
        </div>
      ))}
    </div>
  );
}
