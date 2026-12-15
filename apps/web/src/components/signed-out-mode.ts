import { createContext, useContext, useLayoutEffect } from "react";

import type { ManagedAuthMode } from "@opengeni/react/app/lib/managed-auth-transition";

/** Lets the sign-in form tell the page around it which tab it shows: Sign in or Sign up. */
export const SignedOutModeContext = createContext<((mode: ManagedAuthMode) => void) | null>(null);

/** Reports the form's tab before paint, so the words beside it never show the other tab's. */
export function useReportSignedOutMode(mode: ManagedAuthMode): void {
  const report = useContext(SignedOutModeContext);
  useLayoutEffect(() => {
    report?.(mode);
  }, [mode, report]);
}
