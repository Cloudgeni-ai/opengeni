import type { Tool } from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import { splitNameAndArgumentText } from "../tool-call-markup";
import { ToolSearchIndex } from "../tool-discovery-ranking";
import { isFunctionTool } from "./markers";

export function modelVisibleToolDefinition(tool: Tool): Record<string, unknown> | null {
  if (!isFunctionTool(tool)) return null;
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: tool.strict,
  };
}

export function unavailableToolResult(
  input: unknown,
  currentName?: (name: string) => string | undefined,
  dispatchable?: (name: string) => boolean,
): string {
  const requested = isRecord(input) && typeof input.name === "string" ? input.name : null;
  // A name that carries its arguments is answered for the tool it names.
  const name = requested ? (splitNameAndArgumentText(requested)?.base ?? requested) || null : null;
  if (name && dispatchable?.(name)) {
    return JSON.stringify({
      ok: false,
      error: {
        code: "invalid_tool_invoke",
        message: "tool_invoke requires an exact tool name and a nested arguments object.",
      },
    });
  }
  const renamed = name ? currentName?.(name) : undefined;
  return JSON.stringify({
    ok: false,
    error: {
      code: renamed ? "tool_renamed" : name ? "tool_unavailable" : "invalid_tool_invoke",
      message: renamed
        ? `Nothing ran: ${JSON.stringify(name)} is this tool's former name. Call it as ${JSON.stringify(renamed)}.`
        : name
          ? `Tool ${JSON.stringify(name)} is not currently authorized or available. Search again before retrying.`
          : "tool_invoke requires an exact tool name and a nested arguments object.",
    },
  });
}

/**
 * One authorized tool set as {@link LazyToolRuntime.refresh} classified it.
 * Never changed after it is built: a refresh replaces it whole, so a search
 * that started on it keeps one consistent pool and index across its awaits
 * (the meaning ranking, the decision model, the catalog lookup) while MCP
 * servers finishing preparation replace the tool set underneath it.
 */
export class ToolCatalog {
  private searchIndex: ToolSearchIndex | undefined;
  /** Ranks the tools every request already carries, for alreadyAvailableNotice. */
  private visibleIndex: ToolSearchIndex | undefined;

  constructor(
    readonly tools: readonly Tool[],
    readonly functionTools: ReadonlyMap<string, Tool>,
    readonly searchableToolNames: ReadonlySet<string>,
    /** The searchable tools another took the place of: only their exact name reaches them. */
    readonly replacedToolNames: ReadonlySet<string> = new Set(),
  ) {}

  /** This catalog's searchable pool's index, built on first use. */
  searchIndexFor(pool: readonly Tool[]): ToolSearchIndex {
    return (this.searchIndex ??= new ToolSearchIndex(pool));
  }

  visibleIndexFor(visible: readonly Tool[]): ToolSearchIndex {
    return (this.visibleIndex ??= new ToolSearchIndex(visible));
  }
}
