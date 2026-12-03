"use client";

import { createContext, useContext, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { WorkbenchHeader } from "@/components/workbench/WorkbenchHeader";

export const PaperHeaderHost = createContext<HTMLDivElement | null>(null);

/** Keep account-specific actions in their workspace and the shared tabs below the header. */
export function PaperAccountHeader(props: ComponentProps<typeof WorkbenchHeader>) {
  const host = useContext(PaperHeaderHost);
  const header = <WorkbenchHeader {...props} />;
  return host ? createPortal(header, host) : header;
}
