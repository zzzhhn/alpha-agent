"use client";

import { useRef, type ReactNode } from "react";
import { useTmPresence } from "./useTmPresence";
import styles from "./disclosure.module.css";

export function TmDisclosurePanel({ id, open, children }: {
  id: string;
  open: boolean;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const present = useTmPresence(open, panel);

  return (
    <div
      id={id}
      ref={panel}
      className={styles.panel}
      data-closed={open ? undefined : ""}
    >
      {present ? children : null}
    </div>
  );
}
