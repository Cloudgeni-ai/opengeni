import {
  type SessionEvent,
  isConnectedMachineOutcomeUnknownOutput,
  normalizeMcpOutput,
  parseToolDisplayMetadata,
} from "@opengeni/sdk";
import { learningRefusalFromToolOutput } from "@opengeni/sdk/learning-refusal";
import { toolOutputPreviewFact } from "../../hooks/tool-output-reads";
import { cardRequiredFromToolOutput } from "../card-required";
import { invokedTool } from "../invoked-tool";
import { isShownLearningRefusal, learningRefusalText } from "../learning-refusal-copy";
import { mcpToolLeaf, toolMatchesLeaf } from "../tool-display-name";
import type {
  TimelineItem,
  ToolCallItem,
  ToolCallTruncation,
  ToolOutputPreview,
  WorkerItem,
} from "../types";
import { type TimelineBuild, closeStreamingTail, resolvePresentationWait } from "./build-state";
import { asRecord, numberOrNull, stringValue } from "./values";
import {
  RETIRED_WORKER_MESSAGE_TOOL,
  WORKER_MESSAGE_TOOL,
  WORKER_SPAWN_TOOL,
  extractSessionRef,
  workerFailure,
  workerPrompt,
  workerTitle,
} from "./workers";

/**
 * Tools whose durable side-effect events already own the timeline (MemoryRow).
 * Emitting a generic tool-call too is double chrome — skip the call.
 *
 * Goal tools are intentionally NOT landmark-only: an agent `goal_set` /
 * `goal_update` / `goal_complete` / `goal_pause` stays an in-cluster tool row,
 * and the matching `goal.*` session event is suppressed below when `actor` is
 * `"agent"`. That keeps mid-turn goal tools from splitting the step rail with
 * a breakaway GoalRow pill. Non-agent goal events (API, create-session,
 * system auto-pause, continuations) still render as landmarks.
 *
 * Solo `goal_continuation` machine-input batches are also suppressed: the
 * paired `goal.continuation` GoalRow already marks the tick; rendering both
 * restates the goal text. Mixed batches (continuation + other kinds) still
 * render as machine-input rows.
 */
const LANDMARK_ONLY_TOOL_LEAVES = new Set(["memory_save", "memory_correct"]);

const TIMELINE_ANNOTATION_ANSI_SEQUENCE = new RegExp("\\u001B\\[[0-?]*[ -/]*[@-~]", "g");

function safeTimelineAnnotationJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value ?? "");
  }
}

function timelineAnnotationToolOutputValue(value: unknown, depth = 0): string {
  if (depth > 8 || value === null || value === undefined) {
    return value == null ? "" : safeTimelineAnnotationJson(value);
  }
  if (typeof value === "string") return value;
  if (typeof value !== "object" || Array.isArray(value)) {
    return safeTimelineAnnotationJson(value);
  }
  const record = value as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") return record.text;
  if (Array.isArray(record.content)) {
    const text = record.content.find(
      (part) =>
        part !== null &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    ) as { text: string } | undefined;
    if (text) return text.text;
  }
  if ("structuredContent" in record) {
    return timelineAnnotationToolOutputValue(record.structuredContent, depth + 1);
  }
  if ("result" in record) return timelineAnnotationToolOutputValue(record.result, depth + 1);
  return safeTimelineAnnotationJson(value);
}

/** Browser mirror of the server's canonical annotation source projection. */
function timelineAnnotationToolOutputText(output: unknown): string | null {
  const raw = timelineAnnotationToolOutputValue(output);
  const marker = raw.indexOf("\nOutput:\n");
  const text = (
    marker >= 0
      ? raw.slice(marker + "\nOutput:\n".length)
      : raw.startsWith("Output:\n")
        ? raw.slice("Output:\n".length)
        : raw
  ).replace(TIMELINE_ANNOTATION_ANSI_SEQUENCE, "");
  return text.length > 0 ? text : null;
}

/** A tool call the agent made. */
export function onToolCallCreated(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const name = typeof payload.name === "string" ? payload.name : "tool";
  const display = parseToolDisplayMetadata(payload.display);
  const callId = typeof payload.id === "string" ? payload.id : null;
  const args = payload.arguments ?? null;
  closeStreamingTail(timeline);
  if (callId && timeline.humanInputToolCallIds.has(callId)) {
    // The matching session.humanInput.requested / response lifecycle owns
    // the visible chat card. Rendering the raw tool too would hide the
    // decision behind a duplicate generic "Ask" step.
    return;
  }
  // A worker started or messaged through tool_invoke is the same worker.
  const invoked = invokedTool(name, args);
  const workerName = invoked?.name ?? name;
  const workerArgs = invoked ? invoked.arguments : args;
  if (
    toolMatchesLeaf(workerName, WORKER_SPAWN_TOOL) ||
    toolMatchesLeaf(workerName, WORKER_MESSAGE_TOOL) ||
    toolMatchesLeaf(workerName, RETIRED_WORKER_MESSAGE_TOOL)
  ) {
    const spawn = toolMatchesLeaf(workerName, WORKER_SPAWN_TOOL);
    const title = spawn ? workerTitle(workerArgs) : null;
    const item: WorkerItem = {
      kind: "worker",
      id: event.id,
      turnId,
      callId,
      action: spawn ? "spawn" : "message",
      prompt: workerPrompt(workerArgs),
      ...(title ? { title } : {}),
      workerSessionId: extractSessionRef(workerArgs),
      failure: null,
      status: "running",
      occurredAt: event.occurredAt,
    };
    timeline.items.push(item);
    if (callId) timeline.callsById.set(callId, item);
    return;
  }
  if (LANDMARK_ONLY_TOOL_LEAVES.has(mcpToolLeaf(name))) {
    // Goal/memory landmarks arrive as goal.* / memory.* events.
    return;
  }
  // Live Responses `web_search_call` events and the later SDK
  // `RunToolCallItem` share the same item id. Merge so mid-stream cards
  // do not duplicate when the step finally materializes.
  if (callId) {
    const existing = timeline.toolCallsById.get(callId);
    if (existing) {
      if (display) existing.display = display;
      if (args != null) {
        existing.arguments = args;
      }
      if (payload.raw !== undefined) {
        existing.raw = mergeToolCallRaw(existing.raw, payload.raw);
      }
      existing.status = providerNativeToolStatus(existing.raw);
      return;
    }
  }
  const item: ToolCallItem = {
    kind: "tool-call",
    id: event.id,
    turnId,
    callId,
    name,
    ...(display ? { display } : {}),
    arguments: args,
    output: undefined,
    truncation: null,
    // The provider-native item drives the per-tool renderers (apply_patch
    // operation, computer_call action, web_search providerData, …).
    raw: payload.raw,
    status: providerNativeToolStatus(payload.raw),
    occurredAt: event.occurredAt,
  };
  timeline.items.push(item);
  if (callId) {
    timeline.toolCallsById.set(callId, item);
    timeline.callsById.set(callId, item);
  }
}

/** The result of a tool call. */
export function onToolCallOutput(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const callId = typeof payload.id === "string" ? payload.id : null;
  const target = findOpenCall(timeline.items, callId, timeline.callsById);
  if (!target) {
    return;
  }
  resolvePresentationWait(timeline, event, turnId ?? target.turnId);
  if (target.kind === "worker") {
    // A worker spawn/message that returns an error flag (or an MCP
    // isError result) settles to "failed" too, so WorkerRow surfaces it.
    target.status = isErrorOutput(payload) ? "failed" : "complete";
    target.workerSessionId = target.workerSessionId ?? extractSessionRef(payload.output);
    target.failure = target.status === "failed" ? workerFailure(payload.output) : null;
    // A spawned or re-messaged worker owes this session a result.
    if (target.status === "complete" && target.workerSessionId) {
      if (target.action === "spawn") timeline.workerSessions.add(target.workerSessionId);
      if (timeline.workerSessions.has(target.workerSessionId)) {
        timeline.pendingWorkerSessions.add(target.workerSessionId);
      }
    }
    return;
  }
  // An output carrying an explicit error flag (or an MCP isError result)
  // settles the tool to "failed" so the renderer can surface it loudly.
  const truncation = toolCallTruncation(payload);
  const previewFact = toolOutputPreviewFact(payload);
  const previewRead = previewFact
    ? timeline.options.toolOutputs?.(event.id, event.sequence, event.turnId ?? null)
    : undefined;
  // An exact read that landed replaced this event; a forged fact on an
  // exact output must not ask again.
  const outputPreview: ToolOutputPreview | null =
    previewFact && previewRead?.state !== "loaded"
      ? {
          shape: previewFact.shape,
          originalBytes: previewFact.originalBytes,
          previewBytes: previewFact.previewBytes,
          state: previewRead?.state ?? "preview",
          ...(previewRead ? { load: previewRead.load } : {}),
        }
      : null;
  target.status = isErrorOutput(payload) ? "failed" : "complete";
  delete target.awaitingApproval;
  target.output = Object.prototype.hasOwnProperty.call(payload, "output")
    ? payload.output
    : truncation && typeof payload.preview === "string"
      ? payload.preview
      : payload.output;
  target.truncation = truncation;
  target.outputPreview = outputPreview;
  const sourceText = timelineAnnotationToolOutputText(
    Object.prototype.hasOwnProperty.call(payload, "output") ? payload.output : payload.preview,
  );
  // Annotations anchor in the exact text, which a preview is not.
  if (sourceText !== null && !outputPreview) {
    target.annotationSource = {
      kind: "tool_output",
      eventId: event.id,
      eventType: "agent.toolCall.output",
      sequence: event.sequence,
      turnId,
      text: sourceText,
      label: target.name,
    };
  }
  // A Skill, instruction, or Knowledge change refused because Agent learning
  // is Off is told to the person outside the folded work row, whatever the
  // agent then says.
  const learningRefusal = learningRefusalFromToolOutput(payload.output);
  if (learningRefusal && isShownLearningRefusal(learningRefusal)) {
    const key = JSON.stringify([
      turnId ?? target.turnId,
      learningRefusal.destination,
      learningRefusal.reason,
      learningRefusal.skillId ?? null,
    ]);
    if (!timeline.learningRefusalNotices.has(key)) {
      timeline.learningRefusalNotices.add(key);
      closeStreamingTail(timeline);
      timeline.items.push({
        kind: "notice",
        id: `${event.id}-learning-refusal`,
        tone: "failed",
        text: learningRefusalText(timeline.t, learningRefusal),
        learningRefusal,
        occurredAt: event.occurredAt,
      });
    }
  }
  // A tool refused for a missing verified card is told to the person at
  // that step, once per turn, with the way to continue.
  if (cardRequiredFromToolOutput(payload.output)) {
    const key = turnId ?? target.turnId ?? event.id;
    if (!timeline.cardRequiredNotices.has(key)) {
      timeline.cardRequiredNotices.add(key);
      closeStreamingTail(timeline);
      timeline.items.push({
        kind: "notice",
        id: `${event.id}-card-required`,
        tone: "failed",
        text: timeline.t("lib.format.sandboxUnavailableInApp"),
        cardRequired: true,
        occurredAt: event.occurredAt,
      });
    }
  }
}

function providerNativeToolStatus(rawValue: unknown): ToolCallItem["status"] {
  const raw = asRecord(rawValue);
  if (raw.type !== "hosted_tool_call") {
    return "running";
  }
  switch (raw.status) {
    case "completed":
      return "complete";
    case "failed":
    case "incomplete":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      return "running";
  }
}

/**
 * Prefer newer status/fields, but keep earlier providerData.action when a
 * progress-only Responses event arrives without the search query payload.
 */
function mergeToolCallRaw(existingValue: unknown, nextValue: unknown): unknown {
  const existing = asRecord(existingValue);
  const next = asRecord(nextValue);
  if (Object.keys(next).length === 0) {
    return existingValue;
  }
  const existingProvider = asRecord(existing.providerData);
  const nextProvider = asRecord(next.providerData);
  const providerData = {
    ...existingProvider,
    ...nextProvider,
  };
  if (
    existingProvider.action != null &&
    (nextProvider.action == null ||
      (typeof nextProvider.action === "object" &&
        nextProvider.action !== null &&
        Object.keys(nextProvider.action as object).length === 0))
  ) {
    providerData.action = existingProvider.action;
  }
  return {
    ...existing,
    ...next,
    ...(Object.keys(providerData).length > 0 ? { providerData } : {}),
  };
}

/** Does this tool output represent an error (explicit flag or MCP `isError`)? */
function isErrorOutput(payload: Record<string, unknown>): boolean {
  if (payload.error === true || payload.failed === true) {
    return true;
  }
  const output = payload.output;
  // Older receipts predate the explicit event error flag.
  if (isConnectedMachineOutcomeUnknownOutput(output)) return true;
  const record = asRecord(output);
  // An older result recovered from history is its history item's text block,
  // which holds a failed MCP result as JSON. Other tools answer in plain
  // strings, where the same JSON is only something they printed.
  if (record.type === "text") return normalizeMcpOutput(record).isError;
  return record.isError === true;
}

function toolCallTruncation(payload: Record<string, unknown>): ToolCallTruncation | null {
  const truncation = asRecord(payload.truncation);
  const fullEvidence = asRecord(truncation.fullEvidence);
  const surface = stringValue(truncation.surface);
  const reason = stringValue(truncation.reason);
  if (
    truncation.truncated !== true ||
    !surface ||
    !reason ||
    typeof fullEvidence.available !== "boolean"
  ) {
    return null;
  }
  return {
    truncated: true,
    surface,
    reason,
    omittedBytes: numberOrNull(truncation.omittedBytes),
    fullEvidence: {
      available: fullEvidence.available,
      reason: stringValue(fullEvidence.reason) || null,
    },
  };
}

function findOpenCall(
  items: TimelineItem[],
  callId: string | null,
  callsById: ReadonlyMap<string, ToolCallItem | WorkerItem>,
): ToolCallItem | WorkerItem | undefined {
  if (callId) {
    // An explicit provider correlation id is authoritative. Falling back to
    // an unrelated running call corrupts its status/output when compact pages
    // or interleaved providers deliver an unmatched historical result.
    return callsById.get(callId);
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if ((item.kind === "tool-call" || item.kind === "worker") && item.status === "running") {
      return item;
    }
  }
  return undefined;
}
