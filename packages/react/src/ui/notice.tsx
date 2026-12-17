import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../lib/cn";
import { ErrorText } from "./error-text";

/* ----------------------------------------------------------------------------
   Notice — the one inline panel for states that need a quiet word (doctrine D7).

   Replaces every hand-rolled amber/red/emerald box. Tone budget follows the
   chip doctrine's spirit: color marks the exception, so `muted` is the default
   and tinted tones are reserved for states that genuinely differ (a failure,
   an action waiting on the user, a one-time success confirmation).
   -------------------------------------------------------------------------- */

export type NoticeTone = "muted" | "info" | "success" | "waiting" | "failed";

// Read live icon imports at render time: production chunk cycles can initialize
// this table before the icon modules, so eagerly captured values may be undefined.
const TONE: Record<NoticeTone, { box: string; icon: string; glyph: () => typeof InfoIcon }> = {
  muted: {
    box: "border-og-border bg-og-surface-1/40 text-og-fg-muted",
    icon: "text-og-fg-subtle",
    glyph: () => InfoIcon,
  },
  info: {
    box: "border-og-accent/30 bg-og-accent/[0.06] text-og-fg",
    icon: "text-og-accent",
    glyph: () => InfoIcon,
  },
  success: {
    box: "border-og-status-idle/30 bg-og-status-idle/[0.06] text-og-fg",
    icon: "text-og-status-idle",
    glyph: () => CircleCheckIcon,
  },
  waiting: {
    box: "border-og-status-waiting/30 bg-og-status-waiting/[0.06] text-og-fg",
    icon: "text-og-status-waiting",
    glyph: () => CircleAlertIcon,
  },
  failed: {
    box: "border-og-status-failed/30 bg-og-status-failed/[0.06] text-og-fg",
    icon: "text-og-status-failed",
    glyph: () => TriangleAlertIcon,
  },
};

export function Notice({
  tone = "muted",
  title,
  children,
  action,
  icon,
  onDismiss,
  dismissLabel = "Dismiss",
  layout,
  actionLayout,
  live,
  className,
  "data-testid": testId,
}: {
  tone?: NoticeTone | undefined;
  /** Short bolded lead. Omit for a single-sentence notice. */
  title?: ReactNode | undefined;
  children?: ReactNode | undefined;
  /** Right-aligned action (a small Button or link). */
  action?: ReactNode | undefined;
  /** Override the tone glyph; pass null to render no icon. */
  icon?: ReactNode | null | undefined;
  /** Adds a close button. Only for notices the person may safely hide. */
  onDismiss?: (() => void) | undefined;
  /** Accessible name of the close button. */
  dismissLabel?: string | undefined;
  /**
   * "banner" spans a whole page or workspace: square corners, a bottom rule
   * only, one 32px line that keeps the icon and action on the first line
   * when the text wraps. Omit for the inline panel.
   */
  layout?: "banner" | undefined;
  /**
   * "responsive" moves the action under the text when the notice is
   * narrower than 448px, so phone widths don't squeeze the message.
   */
  actionLayout?: "responsive" | undefined;
  /**
   * Announce it when it appears: "polite" for results of an action,
   * "assertive" only for failures that block what the person is doing.
   */
  live?: "polite" | "assertive" | undefined;
  className?: string | undefined;
  "data-testid"?: string | undefined;
}) {
  const meta = TONE[tone];
  const Glyph = meta.glyph();
  return (
    <div
      data-slot="notice"
      data-tone={tone}
      data-testid={testId}
      role={live === "assertive" ? "alert" : live === "polite" ? "status" : undefined}
      className={cn(
        "flex items-start gap-2.5 rounded-og-lg border p-3 text-sm",
        meta.box,
        layout === "banner" && "rounded-none border-x-0 border-t-0 px-4 py-2",
        actionLayout === "responsive" && "@container/notice flex-wrap",
        className,
      )}
    >
      {icon === null ? null : (
        <span className={cn("mt-0.5 shrink-0", layout === "banner" && "mt-2", meta.icon)}>
          {icon ?? <Glyph className="size-4" />}
        </span>
      )}
      <div className={cn("min-w-0 flex-1", layout === "banner" && "py-1.5")}>
        {/* A title is always full-strength text, whatever the tone; the body
            under it is the muted description. */}
        {title ? (
          <div className="font-medium text-og-fg">
            <ErrorText>{title}</ErrorText>
          </div>
        ) : null}
        {children ? (
          <div
            className={cn("break-words text-sm leading-5", title ? "mt-0.5 text-og-fg-muted" : "")}
          >
            <ErrorText>{children}</ErrorText>
          </div>
        ) : null}
      </div>
      {action ? (
        <div
          className={cn(
            "shrink-0",
            actionLayout === "responsive" &&
              "@max-md/notice:order-last @max-md/notice:basis-full @max-md/notice:pl-6.5",
            actionLayout === "responsive" && icon === null && "@max-md/notice:pl-0",
          )}
        >
          {action}
        </div>
      ) : null}
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className={cn(
            "-mr-1 inline-grid size-7 shrink-0 place-items-center rounded-og-md text-og-fg-subtle transition-colors duration-[120ms] hover:bg-og-surface-2 hover:text-og-fg pointer-coarse:size-11",
            layout === "banner" ? "mt-0.5" : "-my-1",
          )}
        >
          {/* Inline glyph: the icon table above documents why late icon imports are avoided. */}
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.5}
            strokeLinecap="round"
            className="size-4"
          >
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      ) : null}
    </div>
  );
}
