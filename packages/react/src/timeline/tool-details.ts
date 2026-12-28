import { createContext, useContext } from "react";
import type { ToolDetails } from "./tool-presentation/types";
import type { ToolRows } from "./tool-rows";

/* ----------------------------------------------------------------------------
   Tool details

   How much of each tool call the timeline shows. `full` (the default) shows
   commands, arguments, output and diffs. `plain` keeps every step visible with
   its plain name and status, and leaves out raw arguments, output and JSON, for
   products whose people should never see them. Set it once on
   `OpenGeniProvider` (`toolDetails`).
   -------------------------------------------------------------------------- */

const ToolDetailsContext = createContext<ToolDetails>("full");

export const ToolDetailsProvider = ToolDetailsContext.Provider;

export function useToolDetails(): ToolDetails {
  return useContext(ToolDetailsContext);
}

/* ----------------------------------------------------------------------------
   Tool rows

   Whether each tool-call row in the timeline opens. `expandable` (the default)
   lets a row with details open to show them. `static` keeps every tool-call row
   a single line that never opens, except a failed one, whose body is the only
   place its error shows, and one its renderer opens by default because its body
   is the result (a generated image, a published file). Set it once on
   `OpenGeniProvider` (`toolRows`).

   It applies to the rows the timeline renders for tool calls, stock and custom
   renderers alike: the activity rail marks each tool call's subtree and
   `ActivityDisclosure` reads both, then decides with `isStaticToolRow`, the
   rule the native timeline shares. Reasoning, sandbox and other activity rows
   are not tool calls and keep opening.
   -------------------------------------------------------------------------- */

export type { ToolRows };

const ToolRowsContext = createContext<ToolRows>("expandable");

export const ToolRowsProvider = ToolRowsContext.Provider;

const ToolCallRowContext = createContext(false);

/** Marks a subtree as one tool call's row, so `toolRows` applies to it. */
export const ToolCallRowProvider = ToolCallRowContext.Provider;

/** The `toolRows` setting for a row here: the embedder's inside a tool call, else `expandable`. */
export function useToolRowsHere(): ToolRows {
  const rows = useContext(ToolRowsContext);
  const toolCall = useContext(ToolCallRowContext);
  return toolCall ? rows : "expandable";
}
