// The session panel's tools by number: ⌥⌘1 – ⌥⌘9 (Ctrl+Alt+1 – Ctrl+Alt+9).
// Each tool keeps its number whichever tools a chat has, so a number never
// moves as tools appear. The panel belongs to the page's chat, so with two
// chats side by side the request goes to the main pane even while the chat
// beside it is focused (a side chat has no panel).
import { useEffect, useState } from "react";

import { chordLabel, currentPlatform, type Chord } from "./actions/chords";
import { markPaneRequest } from "./pane-targets";
import { useUiEventTarget } from "./ui-events";

export const OPEN_PANEL_TOOL_EVENT = "opengeni:open-panel-tool";

/** The tools with a number, in number order. */
export const PANEL_TOOL_ORDER = [
  "changes",
  "files",
  "terminal",
  "browser",
  "desktop",
  "artifacts",
  "details",
  "agent",
  "debug",
] as const;

export const PANEL_TOOL_CHORDS: Chord[] = Array.from({ length: 9 }, (_, index) => ({
  code: `Digit${index + 1}`,
  mod: true,
  alt: true,
}));

/** Asks the page's chat to open its panel's tool number `index + 1`. */
export function requestPanelTool(target: EventTarget, index: number): void {
  target.dispatchEvent(
    markPaneRequest(new CustomEvent(OPEN_PANEL_TOOL_EVENT, { detail: { index } }), "main"),
  );
}

/** The shortcut label for a panel tool, for the tools with a number. */
export function panelToolShortcut(toolId: string): string | undefined {
  const chord = PANEL_TOOL_CHORDS[(PANEL_TOOL_ORDER as readonly string[]).indexOf(toolId)];
  return chord ? chordLabel(chord, currentPlatform()) : undefined;
}

/** The newest panel tool request this chat heard, while `enabled`. */
export function usePanelToolRequest(
  enabled: boolean,
): { toolId: string; requestId: number } | null {
  const target = useUiEventTarget("document");
  const [request, setRequest] = useState<{ toolId: string; requestId: number } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const onRequest = (event: Event) => {
      const index = (event as CustomEvent<{ index?: unknown }>).detail?.index;
      if (typeof index !== "number") return;
      const toolId = PANEL_TOOL_ORDER[index];
      if (!toolId) return;
      setRequest((previous) => ({ toolId, requestId: (previous?.requestId ?? 0) + 1 }));
    };
    target.addEventListener(OPEN_PANEL_TOOL_EVENT, onRequest);
    return () => target.removeEventListener(OPEN_PANEL_TOOL_EVENT, onRequest);
  }, [enabled, target]);
  return enabled ? request : null;
}
