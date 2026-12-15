// What a pane in a split gives the header inside it (a chat's or an app's):
// a close button at the header's end, and the header as the handle that
// moves the pane. Absent with one pane, so a chat alone looks as it always has.
import { createContext, useContext, type DragEvent } from "react";

import { PANE_DRAG_TYPE } from "./workbench";

export type PaneChrome = {
  paneId: string;
  /** Closes the pane; its neighbour takes its room. */
  close: () => void;
};

export const PaneChromeContext = createContext<PaneChrome | null>(null);

/** The pane around a header, while the workbench shows more than one. */
export function usePaneChrome(): PaneChrome | null {
  return useContext(PaneChromeContext);
}

/**
 * Makes a pane's header the handle that drags the pane to another place.
 * A drag that starts in a field (renaming the title) stays a text selection.
 */
export function paneDragProps(chrome: PaneChrome | null, enabled = true) {
  if (!chrome || !enabled) return {};
  return {
    draggable: true,
    "data-pane-drag": chrome.paneId,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, [contenteditable=true]")
      ) {
        event.preventDefault();
        return;
      }
      event.dataTransfer.setData(PANE_DRAG_TYPE, chrome.paneId);
      event.dataTransfer.effectAllowed = "move";
    },
  } as const;
}
