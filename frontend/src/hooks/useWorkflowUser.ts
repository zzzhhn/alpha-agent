"use client";

import { useSession } from "next-auth/react";

export function useWorkflowUser() {
  const { data, status } = useSession();
  const id = status === "authenticated" ? data?.user?.id : null;
  return { userId: typeof id === "string" && id ? id : null, pending: status === "loading" };
}
