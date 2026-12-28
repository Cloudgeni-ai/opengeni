/**
 * A pinned timeline can still have meaningful pre-existing debt while the
 * tip-follow camera catches up. Surface the existing explicit jump once that
 * debt is large enough to be useful, without flashing the control for ordinary
 * line-sized streaming movement.
 */
export const JUMP_TO_LATEST_CATCHUP_DEBT_PX = 240;

/**
 * Floating timeline navigation: two identical small round arrow buttons at fixed
 * spots, centered on the conversation. Back to your message floats 12px below
 * the top edge, or just below an expanded work-header strip while that strip is
 * pinned (32px, 44px on coarse pointers) so the strip stays a full-width
 * target. Jump to latest floats 12px above the bottom edge. They never dodge
 * the content beneath them (floating over a sliver of text is fine), so they
 * cannot wander as rows stream in or the host resizes. Coarse pointers get a
 * larger invisible hit area instead of a larger button.
 */
export const NAV_BUTTON_CLASS =
  "pointer-events-auto relative inline-flex size-8 items-center justify-center rounded-full border border-og-border bg-og-surface-3/90 text-og-fg-muted shadow-og-md backdrop-blur hover:border-og-border-strong hover:text-og-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-og-accent pointer-coarse:before:absolute pointer-coarse:before:-inset-1.5 pointer-coarse:before:content-['']";

export const NAV_FADE = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: 0.15, ease: "easeOut" },
} as const;

export const MESSAGE_BUBBLE_CLASS =
  "w-fit max-w-full min-w-0 rounded-og-lg rounded-br-og-xs border border-og-border bg-og-surface-2 px-4 py-2.5 text-og-md leading-6 text-og-fg";

export const WAITING_PILL_CLASS =
  "border-og-status-waiting/35 bg-og-status-waiting/10 text-og-status-waiting";

export const LOADING_CHIP_CLASS =
  "pointer-events-none inline-flex items-center rounded-full border border-og-border bg-og-surface-3/90 px-3 py-1 text-og-control font-medium shadow-og-md backdrop-blur";
/** Top controls' distance from the scrollport at scroll position 0 (pt-16 less 2.75rem). */
export const START_CONTROL_TOP_PX = 20;
