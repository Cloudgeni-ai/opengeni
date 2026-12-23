import { withoutProviderTracking } from "@opengeni/contracts/citation-urls";
import type { OpenGeniText } from "../../messages/runtime";
import type { ToolCallItem } from "../types";
import { textPreview } from "./text";
import type { ToolRowPresentation, WebSearchResult } from "./types";

/* ---- web search ------------------------------------------------------------ */

export function webSearchQueryFromArguments(args: unknown): string | null {
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (!trimmed) {
      return null;
    }
    try {
      return webSearchQueryFromArguments(JSON.parse(trimmed));
    } catch {
      return trimmed;
    }
  }
  if (!args || typeof args !== "object") {
    return null;
  }
  const record = args as Record<string, unknown>;
  if (typeof record.query === "string" && record.query.trim().length > 0) {
    return record.query;
  }
  if (Array.isArray(record.queries)) {
    const first = record.queries.find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
    if (first) {
      return first;
    }
  }
  return null;
}

export function webSearchPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const raw = (item.raw ?? {}) as {
    providerData?: {
      action?: {
        type?: string;
        query?: string;
        queries?: string[];
        url?: string;
        pattern?: string;
      };
    };
  };
  const rawAction = raw.providerData?.action ?? {};
  // The page a hosted search opened is shown without the tracking it tagged on.
  const action =
    typeof rawAction.url === "string"
      ? { ...rawAction, url: withoutProviderTracking(rawAction.url) }
      : rawAction;
  const actionType = action.type ?? "search";
  const queries = (action.queries ?? []).filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  const searchQuery =
    (typeof action.query === "string" && action.query.trim().length > 0 ? action.query : null) ??
    queries[0] ??
    webSearchQueryFromArguments(item.arguments);
  const running = item.status === "running";
  const query =
    actionType === "open_page"
      ? (action.url ?? t("timeline.toolPresentation.pageUnavailable"))
      : actionType === "find_in_page"
        ? action.pattern && action.url
          ? `"${action.pattern}" in ${action.url}`
          : (action.pattern ?? action.url ?? t("timeline.toolPresentation.pageUnavailable"))
        : // Codex often emits the live card before action.query/queries land.
          (searchQuery ?? (running ? "…" : t("timeline.toolPresentation.queryUnavailable")));
  const variants = queries.length > 1 ? ` +${queries.length - 1} variants` : "";
  const base = { tool: "web_search" as const, icon: "search" as const };

  if (running) {
    return {
      ...base,
      iconTone: "running",
      title:
        actionType === "open_page"
          ? t("timeline.toolPresentation.openingWebPage")
          : actionType === "find_in_page"
            ? t("timeline.toolPresentation.searchingWithinPage")
            : t("timeline.toolPresentation.searchingTheWeb"),
      running: true,
      preview: textPreview(`${query}${variants}`, true),
      body: {
        kind: "note",
        text: t("timeline.toolPresentation.searchingResultsFoldIntoThe"),
      },
    };
  }

  const rawResults = (item.output as { results?: unknown } | undefined)?.results;
  const results = Array.isArray(rawResults)
    ? (rawResults as unknown[]).filter((r): r is WebSearchResult => !!r && typeof r === "object")
    : null;
  return {
    ...base,
    iconTone: "muted",
    title:
      actionType === "open_page"
        ? t("timeline.toolPresentation.openedWebPage")
        : actionType === "find_in_page"
          ? t("timeline.toolPresentation.searchedWithinPage")
          : t("timeline.toolPresentation.searchedTheWeb"),
    preview: textPreview(`${query}${variants}`),
    failed: item.status === "failed",
    cancelled: item.status === "cancelled",
    body: { kind: "web-results", results },
  };
}
