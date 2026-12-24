import { tryParseJson } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import { toolDisplayName } from "../tool-display-name";
import type { ToolCallItem } from "../types";
import { callStepPhase } from "./generic";
import { textPreview, truncatePreview } from "./text";
import type { ToolRowPresentation } from "./types";

/* ---- docs / knowledge search ----------------------------------------------- */

export type SearchHit = { title: string; snippet: string };

export function parseSearchHits(t: OpenGeniText, outText: string): SearchHit[] | null {
  const parsed = tryParseJson(outText);
  if (parsed == null) {
    return null;
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { results?: unknown }).results)
      ? (parsed as { results: unknown[] }).results
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { hits?: unknown }).hits)
        ? (parsed as { hits: unknown[] }).hits
        : null;
  if (!list) {
    return null;
  }
  return list.map((row) => {
    const r = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const title =
      (typeof r.title === "string" && r.title) ||
      (typeof r.name === "string" && r.name) ||
      (typeof r.documentTitle === "string" && r.documentTitle) ||
      (typeof r.path === "string" && r.path) ||
      (typeof r.id === "string" && r.id) ||
      t("timeline.toolPresentation.result");
    const snippet =
      (typeof r.snippet === "string" && r.snippet) ||
      (typeof r.text === "string" && r.text) ||
      (typeof r.content === "string" && r.content) ||
      "";
    return { title, snippet: truncatePreview(snippet, 160) };
  });
}

export function docsSearchPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const args = parseToolArgs(item.arguments);
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const base = {
    tool: "docs_search" as const,
    icon: "file-search" as const,
    title: query
      ? t("timeline.toolPresentation.searchTruncatepreview", {
          truncatePreview: truncatePreview(query, 48),
        })
      : toolDisplayName(t, item.name, item.display, callStepPhase(item)),
  };
  if (item.status === "running") {
    return {
      ...base,
      iconTone: "running",
      running: true,
      preview: textPreview(t("timeline.toolPresentation.searching"), true),
      body: {
        kind: "payloads",
        blocks: [{ label: t("timeline.toolPresentation.arguments"), value: args }],
      },
    };
  }
  const { text: outText, isError } = unwrapMcpOutput(item.output);
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    return {
      ...base,
      iconTone: "failed",
      failed: true,
      preview: textPreview(
        truncatePreview(outText, 80) || t("timeline.toolPresentation.searchFailed"),
      ),
      body: {
        kind: "payloads",
        blocks: [
          { label: t("timeline.toolPresentation.arguments"), value: args },
          { label: t("timeline.toolPresentation.error"), value: outText, failed: true },
        ],
      },
    };
  }
  const hits = parseSearchHits(t, outText);
  const preview =
    item.status === "cancelled"
      ? undefined
      : hits
        ? hits.length === 0
          ? t("timeline.toolPresentation.noHits")
          : t("counts.hits", { count: hits.length })
        : t("timeline.toolPresentation.done");
  return {
    ...base,
    iconTone: "muted",
    cancelled: item.status === "cancelled",
    ...(preview ? { preview: textPreview(preview) } : {}),
    body: {
      kind: "listing",
      entries: (hits ?? []).slice(0, 8).map((hit) => ({
        key: `${hit.title}\u0000${hit.snippet}`,
        title: hit.title,
        snippet: hit.snippet || undefined,
      })),
      blocks: [
        { label: t("timeline.toolPresentation.arguments"), value: args },
        { label: t("timeline.toolPresentation.result"), value: outText },
      ],
    },
  };
}
