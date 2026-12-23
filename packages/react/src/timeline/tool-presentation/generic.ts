import { tryParseJson } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import { mcpToolLeaf, toolDisplayName } from "../tool-display-name";
import { type ToolStepPhase, toolStepPhase } from "../tool-steps";
import type { ToolCallItem } from "../types";
import { goalToolPreview } from "./coordination";
import { mcpRowPresentation } from "./mcp-rows";
import { skillToolPreview } from "./skills";
import { genericToolIconKind } from "./step-icons";
import { textPreview, truncatePreview } from "./text";
import type { ToolPresentationContext, ToolRowPresentation } from "./types";

/**
 * Baseline craft for unmatched tools: family icon + title-cased leaf + honest
 * status preview (Running… / Done / error snippet).
 */
export function genericToolPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  return genericToolRow(t, item, {});
}

export function genericToolRow(
  t: OpenGeniText,
  item: ToolCallItem,
  context: ToolPresentationContext,
): ToolRowPresentation {
  const goalPreview =
    goalToolPreview(item.name, parseToolArgs(item.arguments)) ??
    skillToolPreview(item, context.skillTitles) ??
    callUserPreview(t, item);
  const title = toolDisplayName(t, item.name, item.display, callStepPhase(item));
  if (item.status !== "running") {
    const { text: outText, isError } = unwrapMcpOutput(item.output);
    const base = {
      tool: "generic" as const,
      icon: genericToolIconKind(item.name),
      title,
    };
    const args = parseToolArgs(item.arguments);
    // A permission Block is a decision, not a tool failure: say so plainly instead
    // of the generic "error occurred, please try again" wrapper.
    if (isError && BLOCKED_OUTPUT.test(outText)) {
      return {
        ...base,
        iconTone: "muted",
        chip: { tone: "interrupted", text: t("timeline.chip.blocked") },
        preview: textPreview(t("timeline.toolPresentation.blockedByYourPermissionSettings")),
        body: {
          kind: "payloads",
          note: t("timeline.toolPresentation.yourPermissionSettingsBlockThis"),
          blocks: [{ label: t("timeline.toolPresentation.arguments"), value: args }],
        },
      };
    }
    // An interrupted approved action may have run. Never invite a blind retry.
    if ((isError || item.status !== "complete") && UNCERTAIN_OUTPUT.test(outText)) {
      return {
        ...base,
        iconTone: "failed",
        chip: { tone: "bad", text: t("timeline.toolPresentation.outcomeUnknown") },
        preview: textPreview(t("timeline.toolPresentation.itMayHaveRun")),
        body: {
          kind: "payloads",
          note: t("timeline.toolPresentation.thisActionMayHaveRun"),
          blocks: [{ label: t("timeline.toolPresentation.arguments"), value: args }],
        },
      };
    }
  }
  return mcpRowPresentation(t, item, {
    tool: "generic",
    icon: genericToolIconKind(item.name),
    title,
    runningPreview: goalPreview,
    runningFallback: t("timeline.toolPresentation.running"),
    settledPreview: goalPreview,
    settledFallback: t("timeline.toolPresentation.done"),
    plainRunningPreview: true,
  });
}

/** The runtime's exact refusal for a tool whose effective permission is Block. */
const BLOCKED_OUTPUT = /Connector action was not executed: blocked\b/;

/**
 * An agent calling the person: why while it rings, then how it ended
 * ("No answer · Production is down").
 */
export function callUserPreview(t: OpenGeniText, item: ToolCallItem): string | null {
  if (mcpToolLeaf(item.name) !== "call_user") return null;
  const args = parseToolArgs(item.arguments);
  const reason =
    args && typeof args === "object" && typeof (args as { reason?: unknown }).reason === "string"
      ? truncatePreview((args as { reason: string }).reason, 80)
      : null;
  if (item.status === "running") return reason;
  const result = tryParseJson(unwrapMcpOutput(item.output).text);
  const record = result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  const outcome =
    record?.placed === false
      ? t("timeline.toolPresentation.callUser.notPlaced")
      : record?.outcome === "answered"
        ? t("timeline.toolPresentation.callUser.answered")
        : record?.outcome === "declined"
          ? t("timeline.toolPresentation.callUser.declined")
          : record?.outcome === "missed"
            ? t("timeline.toolPresentation.callUser.missed")
            : record?.outcome === "cancelled"
              ? t("timeline.toolPresentation.callUser.cancelled")
              : null;
  if (outcome && reason) return `${outcome} · ${reason}`;
  return outcome ?? reason;
}

/**
 * The runtime's refusal to guess whether an approved action ran, and its
 * record of a call it lost track of mid-run (a restart or cancelled turn).
 */
const UNCERTAIN_OUTPUT =
  /Connector action outcome is uncertain\b|\bTool execution was interrupted by\b/;

/**
 * The phase a call's step name reads in. A call that finished with an error
 * result keeps the ongoing form ("Sending a message" · Error), like a failed one.
 */
export function callStepPhase(item: ToolCallItem): ToolStepPhase {
  if (item.status === "complete" && unwrapMcpOutput(item.output).isError) return "running";
  return toolStepPhase(item.status);
}
