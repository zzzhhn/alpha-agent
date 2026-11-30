"use client";

import { useLayoutEffect, useState, type RefObject } from "react";

/** Keep a closing surface just for its opacity transition. CSS handles a
 * reversal from the current frame; reduced motion resolves immediately. */
export function useTmPresence(open: boolean, ref: RefObject<HTMLElement>) {
  const [retained, setRetained] = useState(false);

  useLayoutEffect(() => {
    const surface = ref.current;
    if (!surface) return;
    surface.inert = !open;
    if (open) {
      setRetained(true);
      return;
    }

    const transitions = surface.getAnimations?.() ?? [];
    if (!transitions.length) {
      setRetained(false);
      return;
    }

    let closing = true;
    Promise.allSettled(transitions.map((transition) => transition.finished)).then(() => {
      if (closing) setRetained(false);
    });
    return () => { closing = false; };
  }, [open, ref]);

  return open || retained;
}
