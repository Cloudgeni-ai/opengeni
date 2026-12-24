import { tryParseJson } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import type { ToolCallItem } from "../types";
import { textPreview, truncatePreview } from "./text";
import type { ToolRowPresentation } from "./types";

/* ---- tool_search (progressive MCP disclosure) ------------------------------ */

export type DisclosedTool = {
  /** Full wire name (`server__leaf` or bare). */
  name: string;
  /** Server / namespace prefix before `__`, when present. */
  source: string | null;
  /** Leaf tool name after `__`. */
  leaf: string;
};

export function splitToolWireName(name: string): DisclosedTool {
  const boundary = name.indexOf("__");
  if (boundary <= 0) {
    return { name, source: null, leaf: name };
  }
  return {
    name,
    source: name.slice(0, boundary),
    leaf: name.slice(boundary + 2),
  };
}

/** Capability query from live tool_search args (object or JSON string). */
export function toolSearchQuery(item: ToolCallItem): string {
  const fromArgs = parseToolArgs(item.arguments);
  if (typeof fromArgs.query === "string" && fromArgs.query.trim()) {
    return fromArgs.query.trim();
  }
  const raw = item.raw;
  if (raw && typeof raw === "object") {
    const rawArgs = (raw as { arguments?: unknown }).arguments;
    if (typeof rawArgs === "string" && rawArgs.trim()) {
      const parsed = tryParseJson(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const query = (parsed as { query?: unknown }).query;
        if (typeof query === "string" && query.trim()) {
          return query.trim();
        }
      }
    } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      const query = (rawArgs as { query?: unknown }).query;
      if (typeof query === "string" && query.trim()) {
        return query.trim();
      }
    }
  }
  return "";
}

/**
 * Parse disclosed tools from the runtime event shape.
 * `normalizeSdkEvent` collapses `tool_search_output.tools[]` into text:
 *   "Disclosed tools: a, b" | "No matching tools found."
 * Also accept a structured `tools` array when a host/enricher preserves it.
 */
export function parseDisclosedTools(output: unknown): DisclosedTool[] | null {
  if (output && typeof output === "object" && !Array.isArray(output)) {
    const tools = (output as { tools?: unknown }).tools;
    if (Array.isArray(tools)) {
      return tools
        .map((tool) => {
          if (typeof tool === "string" && tool.trim()) {
            return splitToolWireName(tool.trim());
          }
          if (
            tool &&
            typeof tool === "object" &&
            typeof (tool as { name?: unknown }).name === "string"
          ) {
            const name = (tool as { name: string }).name.trim();
            return name ? splitToolWireName(name) : null;
          }
          return null;
        })
        .filter((tool): tool is DisclosedTool => tool != null);
    }
  }

  const { text } = unwrapMcpOutput(output);
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  if (/^no matching tools found\.?$/i.test(trimmed)) {
    return [];
  }
  const disclosed = trimmed.match(/^disclosed tools:\s*(.+)$/i);
  if (disclosed?.[1]) {
    return disclosed[1]
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean)
      .map(splitToolWireName);
  }
  const parsed = tryParseJson(trimmed);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parseDisclosedTools(parsed);
  }
  return null;
}

export function toolSearchPreview(
  t: OpenGeniText,
  tools: DisclosedTool[] | null,
  cancelled: boolean,
): string | undefined {
  if (cancelled) {
    return undefined;
  }
  if (!tools) {
    return t("timeline.toolPresentation.done");
  }
  if (tools.length === 0) {
    return t("timeline.toolPresentation.noMatches");
  }
  if (tools.length === 1) {
    return tools[0]!.leaf;
  }
  const head = tools[0]!.leaf;
  return t("timeline.toolPresentation.lengthToolsTruncatepreview", {
    length: tools.length,
    truncatePreview: truncatePreview(head, 28),
  });
}

export function toolSearchPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const query = toolSearchQuery(item);
  const queryPreview = query ? truncatePreview(query, 64) : "";
  const note = query ? `capability query: ${query}` : undefined;
  const args = parseToolArgs(item.arguments);
  const base = { tool: "tool_search" as const, icon: "package-search" as const };
  if (item.status === "running") {
    return {
      ...base,
      iconTone: "running",
      title: t("timeline.toolPresentation.lookingUpTools"),
      running: true,
      preview: textPreview(
        queryPreview || t("timeline.toolPresentation.matchingCapabilities"),
        true,
      ),
      body: {
        kind: "listing",
        note,
        entries: [],
        blocks: [{ label: t("timeline.toolPresentation.arguments"), value: args }],
      },
    };
  }
  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return {
      ...base,
      iconTone: "failed",
      title: t("timeline.toolPresentation.toolLookupFailed"),
      failed: true,
      // The error is the runtime's own words: plain rows keep only the title.
      detailPreview: true,
      preview: textPreview(
        truncatePreview(outText, 80) || queryPreview || t("timeline.toolPresentation.lookupFailed"),
      ),
      body: {
        kind: "listing",
        note,
        entries: [],
        blocks: [
          { label: t("timeline.toolPresentation.arguments"), value: args },
          { label: t("timeline.toolPresentation.error"), value: outText, failed: true },
        ],
      },
    };
  }
  const tools = parseDisclosedTools(item.output);
  const preview = toolSearchPreview(t, tools, item.status === "cancelled");
  return {
    ...base,
    iconTone: "muted",
    title: t("timeline.toolPresentation.lookedUpTools"),
    detailPreview: true,
    cancelled: item.status === "cancelled",
    ...(preview ? { preview: textPreview(preview) } : {}),
    body: {
      kind: "listing",
      note,
      entries: (tools ?? []).slice(0, 12).map((tool) => ({
        key: tool.name,
        title: tool.leaf,
        eyebrow: tool.source,
        mono: true,
      })),
      more: tools && tools.length > 12 ? tools.length - 12 : undefined,
      empty:
        tools && tools.length === 0
          ? t("timeline.toolPresentation.noDeferredToolsMatchedThis")
          : undefined,
      blocks:
        tools == null && outText
          ? [
              { label: t("timeline.toolPresentation.arguments"), value: args },
              { label: t("timeline.toolPresentation.result"), value: outText },
            ]
          : [{ label: t("timeline.toolPresentation.arguments"), value: args }],
    },
  };
}
