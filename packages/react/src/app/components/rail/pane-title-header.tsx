import type { ReactNode } from "react";

import { paneDragProps, usePaneChrome } from "../../lib/workbench-pane";
import { PaneCloseButton } from "./pane-close-button";

/** A pane's title, as every pane's header shows it; quieter while another pane has focus. */
export const PANE_TITLE_CLASS =
  "min-w-0 truncate text-[15px] leading-6 font-semibold tracking-[-0.01em] text-og-fg transition-opacity group-data-[pane-unfocused]/pane:opacity-55";

/**
 * The header of a pane whose page has no header of its own (a chat still
 * loading, the new-session page): its title and close, the same shape as a
 * chat's or an app's pane header, and the handle that moves the pane.
 * Nothing outside a split.
 */
export function PaneTitleHeader({ children }: { children: ReactNode }) {
  const chrome = usePaneChrome();
  if (!chrome) return null;
  return (
    <header
      {...paneDragProps(chrome)}
      data-pane-title-header=""
      className="flex min-h-14 shrink-0 items-center gap-1 border-b border-og-border bg-og-canvas/80 px-[clamp(0.5rem,2.5vw,1.25rem)] pt-1.5 pb-1"
    >
      <h2 className="flex min-w-0 flex-1 items-center">{children}</h2>
      <PaneCloseButton onClose={chrome.close} />
    </header>
  );
}
