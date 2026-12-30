import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { useOpenGeniText } from "../../../messages/runtime";
import { ConfirmDialog } from "../../../ui/confirm-dialog";

/**
 * Shows where a new connection signs the person in before the page goes there.
 * Render `signInSiteDialog` where `confirmSignIn` is used; it answers false
 * when the person cancels or leaves.
 */
export function useSignInSiteConfirm(): {
  confirmSignIn: (host: string) => Promise<boolean>;
  signInSiteDialog: ReactNode;
} {
  const t = useOpenGeniText();
  const [host, setHost] = useState<string | null>(null);
  const answer = useRef<((confirmed: boolean) => void) | null>(null);
  const settle = useCallback((confirmed: boolean) => {
    answer.current?.(confirmed);
    answer.current = null;
  }, []);
  useEffect(() => () => settle(false), [settle]);
  const confirmSignIn = useCallback(
    (next: string) => {
      settle(false);
      return new Promise<boolean>((resolve) => {
        answer.current = resolve;
        setHost(next);
      });
    },
    [settle],
  );
  return {
    confirmSignIn,
    signInSiteDialog: host ? (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (open) return;
          settle(false);
          setHost(null);
        }}
        title={<span className="wrap-anywhere">{t("connectSetup.signInAtHost", { host })}</span>}
        confirmLabel={t("connectSetup.continue")}
        destructive={false}
        onConfirm={() => settle(true)}
      />
    ) : null,
  };
}
