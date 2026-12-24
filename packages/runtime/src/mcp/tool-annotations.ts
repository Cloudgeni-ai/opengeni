import { DISPLAY_TITLE_META_KEY } from "@opengeni/capabilities";
import {
  FIRST_PARTY_TOOL_UNLISTED_META_KEY,
  type ToolGatewayCatalogEntry,
} from "@opengeni/contracts";
import {
  TOOL_REVIEW_CURRENT_VALUE_READ_META_KEY,
  type ToolReviewCurrentValueRead,
  parseToolReviewCurrentValueRead,
} from "@opengeni/contracts/tool-review-current-values";

/** A listed tool's person-facing title from `_meta` (API integrations set one), bounded. */
export function displayTitleFromMeta(tool: object): string | undefined {
  const meta = (tool as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const title = (meta as Record<string, unknown>)[DISPLAY_TITLE_META_KEY];
  return typeof title === "string" && title.trim() ? title.trim().slice(0, 256) : undefined;
}

/** An update tool's paired read, declared in its `_meta` as plain data. */
export function currentValueReadFromMeta(tool: object): ToolReviewCurrentValueRead | undefined {
  const meta = (tool as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  return parseToolReviewCurrentValueRead(
    (meta as Record<string, unknown>)[TOOL_REVIEW_CURRENT_VALUE_READ_META_KEY],
  );
}

/** Whether one of Opengeni's own tools says another took its place in this chat. */
export function unlistedFromMeta(tool: object): boolean {
  const meta = (tool as { _meta?: Record<string, unknown> | null })._meta;
  return meta?.[FIRST_PARTY_TOOL_UNLISTED_META_KEY] === true;
}

/** Whether a listed tool says it only reads: read-only and not destructive. */
export function onlyReadsFromAnnotations(tool: object): boolean {
  const annotations = (tool as { annotations?: unknown }).annotations;
  if (!annotations || typeof annotations !== "object" || Array.isArray(annotations)) return false;
  const hints = annotations as Record<string, unknown>;
  return hints.readOnlyHint === true && hints.destructiveHint !== true;
}

/** True for an API integration operation, whose arguments are one HTTP request. */
export function apiOperationFromMeta(tool: object): boolean {
  const meta = (tool as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const key = (meta as Record<string, unknown>)["opengeni/operationKey"];
  return typeof key === "string" && key.trim() !== "";
}

/** Catalog identity and source of one tool, as the analytics classifier reads it. */
export type ToolCallCatalogIdentity = Pick<ToolGatewayCatalogEntry, "identity" | "source">;
