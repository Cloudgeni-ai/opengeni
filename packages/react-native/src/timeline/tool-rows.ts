import type { ToolRows } from "@opengeni/react/timeline-model";
import { createContext, useContext } from "react";

/* ----------------------------------------------------------------------------
   Tool rows, as on the web: `OpenGeniReactNativeProvider` `toolRows` says
   whether tool-call rows open, the timeline marks each tool call's subtree, and
   `ActivityDisclosure` applies the shared `isStaticToolRow` rule (failed rows
   and rows that open on their result still open; other rows never do).
   -------------------------------------------------------------------------- */

const NativeToolRowsContext = createContext<ToolRows>("expandable");

export const NativeToolRowsProvider = NativeToolRowsContext.Provider;

const NativeToolCallRowContext = createContext(false);

/** Marks a subtree as one tool call's row, so `toolRows` applies to it. */
export const NativeToolCallRowProvider = NativeToolCallRowContext.Provider;

/** The `toolRows` setting for a row here: the host's inside a tool call, else `expandable`. */
export function useNativeToolRowsHere(): ToolRows {
  const rows = useContext(NativeToolRowsContext);
  const toolCall = useContext(NativeToolCallRowContext);
  return toolCall ? rows : "expandable";
}
