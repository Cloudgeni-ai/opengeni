import { tryParseJson } from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import { redactSignedUrls } from "../credential-redaction";
import { parseToolArgs, unwrapMcpOutput } from "../parsers";
import { mcpToolLeaf } from "../tool-display-name";
import type { ToolCallItem } from "../types";
import { mcpRowPresentation } from "./mcp-rows";
import { truncatePreview } from "./text";
import type { ToolRowPresentation } from "./types";

/* ---- MCP-shaped tools: ask, run_on, generic -------------------------------- */

export function askToolPreview(args: unknown): string | null {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : null;
  const questions = Array.isArray(record?.questions) ? record.questions : null;
  if (!questions || questions.length === 0) {
    return null;
  }
  const first = questions[0];
  if (!first || typeof first !== "object") {
    return null;
  }
  const q = first as Record<string, unknown>;
  const text =
    typeof q.label === "string" && q.label.trim()
      ? q.label.trim()
      : typeof q.prompt === "string" && q.prompt.trim()
        ? q.prompt.trim()
        : null;
  if (!text) {
    return null;
  }
  const preview = truncatePreview(text, 90);
  return questions.length > 1 ? `${preview} · ${questions.length} questions` : preview;
}

export function runOnTargetName(output: unknown): string | null {
  const { text } = unwrapMcpOutput(output);
  const parsed = tryParseJson(text);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const name = (parsed as { targetName?: unknown }).targetName;
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
  }
  return null;
}

export function runOnOpPreview(args: Record<string, unknown>): string | null {
  const op = args.op;
  if (!op || typeof op !== "object" || Array.isArray(op)) {
    return null;
  }
  const record = op as Record<string, unknown>;
  if (record.kind === "exec" && typeof record.cmd === "string" && record.cmd.trim()) {
    return `$ ${redactSignedUrls(record.cmd.trim())}`;
  }
  if (
    (record.kind === "read" || record.kind === "write") &&
    typeof record.path === "string" &&
    record.path.trim()
  ) {
    return truncatePreview(record.path.trim(), 72);
  }
  return null;
}

export function goalToolPreview(name: string, args: unknown): string | null {
  const leaf = mcpToolLeaf(name);
  if (
    leaf !== "goal_set" &&
    leaf !== "goal_update" &&
    leaf !== "goal_complete" &&
    leaf !== "goal_pause" &&
    leaf !== "wait_for_input"
  ) {
    return null;
  }
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : null;
  if (!record) {
    return null;
  }
  const text =
    typeof record.text === "string"
      ? record.text
      : typeof record.evidence === "string"
        ? record.evidence
        : typeof record.rationale === "string"
          ? record.rationale
          : typeof record.reason === "string"
            ? record.reason
            : typeof record.progressNote === "string"
              ? record.progressNote
              : null;
  return text ? truncatePreview(text, 90) : null;
}

export function askPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const preview = askToolPreview(parseToolArgs(item.arguments));
  return mcpRowPresentation(t, item, {
    tool: "ask",
    icon: "question",
    title: t("timeline.toolPresentation.ask"),
    runningPreview: preview,
    runningFallback: t("timeline.toolPresentation.waiting"),
    settledPreview: preview,
    omitEmptyResult: true,
  });
}

export function runOnPresentation(t: OpenGeniText, item: ToolCallItem): ToolRowPresentation {
  const targetName = runOnTargetName(item.output);
  const opPreview = runOnOpPreview(parseToolArgs(item.arguments));
  return mcpRowPresentation(t, item, {
    tool: "run_on",
    icon: "server",
    title: targetName
      ? t("timeline.toolPresentation.runOnTargetname", { targetName })
      : t("timeline.toolPresentation.runOn"),
    runningPreview: opPreview,
    runningFallback: t("timeline.toolPresentation.running"),
    settledPreview: opPreview,
    omitEmptyResult: true,
  });
}
