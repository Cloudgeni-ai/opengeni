import { tryParseJson } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import { toolDisplayName } from "../tool-display-name";
import type { ToolCallItem } from "../types";
import { callStepPhase } from "./generic";
import { genericToolIconKind } from "./step-icons";
import { textPreview, truncatePreview } from "./text";
import type { ToolRowPresentation } from "./types";

/* ---- set_session_title / set_other_session_title --------------------------- */

export function sessionTitlePresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const args = parseToolArgs(item.arguments);
  const titleArg = typeof args.title === "string" ? args.title.trim() : "";
  const previewTitle = titleArg ? truncatePreview(titleArg, 72) : "";
  const base = {
    tool: "session_title" as const,
    icon: genericToolIconKind(item.name),
    title: toolDisplayName(t, item.name, item.display, callStepPhase(item)),
  };
  if (item.status === "running") {
    return {
      ...base,
      iconTone: "running",
      running: true,
      preview: textPreview(previewTitle || t("timeline.toolPresentation.settingTitle"), true),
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
        truncatePreview(outText, 80) || t("timeline.toolPresentation.renameFailed"),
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
  // Prefer the submitted title; fall back to a title field in the tool result.
  let settledTitle = previewTitle;
  if (!settledTitle) {
    const parsed = tryParseJson(outText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const fromResult = (parsed as { title?: unknown }).title;
      if (typeof fromResult === "string" && fromResult.trim()) {
        settledTitle = truncatePreview(fromResult.trim(), 72);
      }
    }
  }
  return {
    ...base,
    iconTone: "muted",
    cancelled: item.status === "cancelled",
    ...(item.status !== "cancelled" && settledTitle ? { preview: textPreview(settledTitle) } : {}),
    body: {
      kind: "payloads",
      blocks: outText
        ? [
            { label: t("timeline.toolPresentation.arguments"), value: args },
            { label: t("timeline.toolPresentation.result"), value: outText },
          ]
        : [{ label: t("timeline.toolPresentation.arguments"), value: args }],
    },
  };
}
