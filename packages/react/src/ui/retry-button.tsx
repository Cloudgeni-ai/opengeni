import { Loader2Icon } from "lucide-react";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

import { cn } from "../lib/cn";
import { RetryResult, useRetry } from "../lib/retry-state";
import { useOpenGeniText } from "../messages/runtime";
import { Button } from "./button";
import { RowButton } from "./page-actions";

type Retry = {
  /** Reads again. Return the read's promise; without one the busy state is only brief. */
  onRetry: () => void | Promise<unknown>;
};

/**
 * "Try again" beside something that failed to load. Hand it the read itself:
 * the button is busy until that settles, then offers another try if the
 * failure is still on screen.
 */
export function RetryButton({
  onRetry,
  icon,
  shape = "row",
  ...props
}: Omit<ComponentPropsWithoutRef<typeof RowButton>, "onClick" | "children" | "disabled"> &
  Retry & {
    /** Shown before the idle label; the spinner takes its place. */
    icon?: ReactNode;
    /** "row" sits in a settings row, "plain" under a page-level message. */
    shape?: "row" | "plain" | undefined;
  }) {
  const t = useOpenGeniText();
  const { busy, failed, retry } = useRetry(onRetry);
  const Shape = shape === "row" ? RowButton : Button;
  return (
    <>
      <Shape
        type="button"
        variant="outline"
        size="sm"
        {...props}
        // aria-disabled, not disabled, so keyboard focus stays on it.
        aria-disabled={busy || undefined}
        onClick={() => void retry()}
      >
        {busy ? (
          <Loader2Icon aria-hidden="true" className="motion-safe:animate-og-tw-spin" />
        ) : (
          icon
        )}
        <span>{busy ? t("retryButton.tryingAgain") : t("retryButton.tryAgain")}</span>
      </Shape>
      <RetryResult failed={failed} />
    </>
  );
}

/** The same retry as a link in a line of text. */
export function RetryLink({
  onRetry,
  children,
  className,
}: {
  /** As in `RetryButton`; a caller that returns nothing still gets the short busy state. */
  onRetry: () => unknown;
  /** The idle label, "Try again" when left out. */
  children?: ReactNode;
  className?: string | undefined;
}) {
  const t = useOpenGeniText();
  const { busy, failed, retry } = useRetry(onRetry);
  return (
    <>
      <button
        type="button"
        aria-disabled={busy || undefined}
        onClick={() => void retry()}
        className={cn("rounded-og-sm og-link", className)}
      >
        {busy ? t("retryButton.tryingAgain") : (children ?? t("retryButton.tryAgain"))}
      </button>
      <RetryResult failed={failed} />
    </>
  );
}
