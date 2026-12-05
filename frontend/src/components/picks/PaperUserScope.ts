"use client";

import { createContext } from "react";

/** Owner of the mounted paper ticket, captured by its account-scoped parent. */
export const PaperUserScope = createContext<{
  userId: string | null;
  accountId?: number;
  notifyOrder?: (ticker: string) => void;
}>({ userId: null });
