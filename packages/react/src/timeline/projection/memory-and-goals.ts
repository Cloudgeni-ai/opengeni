import type { SessionEvent } from "@opengeni/sdk";
import type { GoalItem, MemoryItem } from "../types";
import { type TimelineBuild, closeStreamingTail } from "./build-state";
import { rememberPendingWaitOutcome, shouldSuppressAgentGoalLandmark } from "./turn-progress";
import { asRecord } from "./values";
import { stringOrEmpty } from "@opengeni/contracts/values";

/** A confirmed instruction change found again after a restart. */
export function onInstructionRecovered(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
): void {
  const receipt = asRecord(payload.receipt);
  if (receipt.outcome !== "published") return;
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "notice",
    id: event.id,
    tone: "input",
    text: timeline.t("timeline.projection.yourPreviouslyApprovedWorkspaceInstruction"),
    occurredAt: event.occurredAt,
  });
}

/** Saved knowledge and its sources. */
export function onKnowledgeEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  const receipt = asRecord(payload.receipt);
  const outcome = event.type === "knowledge.source.failed" ? "failed" : receipt.outcome;
  if (
    (event.type !== "knowledge.confirmation.recovered" && typeof payload.fileId !== "string") ||
    !["published", "pending", "rejected", "archived", "failed"].includes(String(outcome))
  )
    return;
  closeStreamingTail(timeline);
  timeline.items.push({
    kind: "knowledge",
    id: event.id,
    turnId,
    fileId: typeof payload.fileId === "string" ? payload.fileId : undefined,
    filename: typeof payload.filename === "string" ? payload.filename : undefined,
    entryId: typeof receipt.entryId === "string" ? receipt.entryId : undefined,
    status: outcome === "failed" ? "failed" : "complete",
    outcome: outcome as "published" | "pending" | "rejected" | "archived" | "failed",
    occurredAt: event.occurredAt,
  });
}

/** A saved or corrected memory. */
export function onMemoryEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  // A first-party memory write is a discrete step, not streamed text, so it
  // ends whatever was streaming (mirrors tool/sandbox pushes). A payload
  // missing the memory id is malformed and dropped rather than shown blank.
  const memory = memoryItem(event.id, event.type, turnId, payload, event.occurredAt);
  if (memory) {
    closeStreamingTail(timeline);
    timeline.items.push(memory);
  }
}

/** A change to the chat's goal. */
export function onGoalEvent(
  timeline: TimelineBuild,
  event: SessionEvent,
  payload: Record<string, unknown>,
  turnId: string | null,
): void {
  if (event.type === "goal.held" && payload.actor === "agent") {
    rememberPendingWaitOutcome(timeline.pendingWaitOutcomeByTurn, event, payload, turnId);
  }
  // Agent tool mutations already appear as tool-call rows in the activity
  // cluster. Re-emitting them as GoalRow landmarks splits "N steps" mid-turn.
  if (shouldSuppressAgentGoalLandmark(event.type, payload)) {
    return;
  }
  timeline.items.push({
    kind: "goal",
    id: event.id,
    action: event.type.slice("goal.".length) as GoalItem["action"],
    text:
      event.type === "goal.held" && typeof payload.reason === "string" && payload.reason
        ? payload.reason
        : goalText(payload),
    occurredAt: event.occurredAt,
  });
}

function goalText(payload: Record<string, unknown>): string | null {
  if (typeof payload.text === "string" && payload.text) {
    return payload.text;
  }
  const goal = asRecord(payload.goal);
  if (typeof goal.text === "string" && goal.text) {
    return goal.text;
  }
  if (typeof payload.prompt === "string" && payload.prompt) {
    return payload.prompt;
  }
  return null;
}

/**
 * Fold a `memory.saved` / `memory.corrected` event into a {@link MemoryItem}.
 * Reads DEFENSIVELY (the payload is untyped `unknown`, no Zod schema): a missing
 * memory id means a malformed event, so we return null and the case drops it.
 */
function memoryItem(
  id: string,
  type: string,
  turnId: string | null,
  payload: Record<string, unknown>,
  occurredAt: string,
): MemoryItem | null {
  const memoryId =
    typeof payload.memoryId === "string" && payload.memoryId ? payload.memoryId : null;
  if (!memoryId) {
    return null;
  }
  const replacementPreview =
    typeof payload.replacementPreview === "string" ? payload.replacementPreview : undefined;
  const replacementMemoryId =
    typeof payload.replacementMemoryId === "string" ? payload.replacementMemoryId : undefined;
  const action = typeof payload.action === "string" ? payload.action : undefined;
  return {
    kind: "memory",
    id,
    turnId,
    variant: type === "memory.corrected" ? "corrected" : "saved",
    memoryKind: stringOrEmpty(payload.kind),
    preview: stringOrEmpty(payload.preview),
    ...(payload.deduped === true ? { deduped: true } : {}),
    ...(replacementPreview ? { replacementPreview } : {}),
    ...(action ? { action } : {}),
    memoryId,
    ...(replacementMemoryId ? { replacementMemoryId } : {}),
    occurredAt,
  };
}
