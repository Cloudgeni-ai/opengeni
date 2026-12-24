import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import type { ToolCallItem } from "../types";
import { readableToolError, textPreview, truncatePreview } from "./text";
import type { PresentedToolKind, ToolIconKind, ToolRowPresentation } from "./types";

type McpRowOptions = {
  tool: PresentedToolKind;
  icon: ToolIconKind;
  title: string;
  /** Preview while running (falls back to `runningFallback`). */
  runningPreview: string | null;
  runningFallback: string;
  /** Settled preview (null → none); ask/run_on also use it as the error fallback. */
  settledPreview: string | null;
  /** Generic shows "Done" when no settled preview exists and skips the error fallback. */
  settledFallback?: string | undefined;
  /** Ask/run_on omit an empty Result block. */
  omitEmptyResult?: boolean | undefined;
  /** Generic shows a goal preview as plain text (no pulse) while running. */
  plainRunningPreview?: boolean | undefined;
  /** Machine steps say they failed in the title, so the preview stays empty. */
  quietError?: boolean | undefined;
};

export function mcpRowPresentation(
  t: OpenGeniText,
  item: ToolCallItem,
  options: McpRowOptions,
): ToolRowPresentation {
  const args = parseToolArgs(item.arguments);
  const base = { tool: options.tool, icon: options.icon, title: options.title };
  if (item.status === "running") {
    return {
      ...base,
      iconTone: "running",
      running: true,
      preview:
        options.runningPreview != null && options.plainRunningPreview
          ? textPreview(options.runningPreview)
          : textPreview(options.runningPreview ?? options.runningFallback, true),
      body: {
        kind: "payloads",
        blocks: [{ label: t("timeline.toolPresentation.arguments"), value: args }],
      },
    };
  }
  const { text: outText, isError } = unwrapMcpOutput(item.output);
  // Cancelled is not an error, even if the payload carries an isError flag.
  if ((isError || item.status === "failed") && item.status !== "cancelled") {
    const errorFallback = options.settledFallback === undefined ? options.settledPreview : null;
    return {
      ...base,
      iconTone: "failed",
      chip: { tone: "bad", text: t("timeline.chip.error") },
      ...(options.quietError
        ? {}
        : {
            detailPreview: true,
            preview: textPreview(
              truncatePreview(readableToolError(outText), 80) ||
                errorFallback ||
                t("timeline.toolPresentation.error"),
            ),
          }),
      body: {
        kind: "payloads",
        blocks: [
          { label: t("timeline.toolPresentation.arguments"), value: args },
          { label: t("timeline.toolPresentation.error"), value: outText, failed: true },
        ],
      },
    };
  }
  const settled =
    item.status === "cancelled"
      ? null
      : (options.settledPreview ?? options.settledFallback ?? null);
  return {
    ...base,
    iconTone: "muted",
    cancelled: item.status === "cancelled",
    ...(settled != null ? { preview: textPreview(settled) } : {}),
    body: {
      kind: "payloads",
      blocks:
        options.omitEmptyResult && !outText
          ? [{ label: t("timeline.toolPresentation.arguments"), value: args }]
          : [
              { label: t("timeline.toolPresentation.arguments"), value: args },
              { label: t("timeline.toolPresentation.result"), value: outText },
            ],
    },
  };
}
