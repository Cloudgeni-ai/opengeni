import type { SessionEvent } from "@opengeni/sdk";
import type { AgentMessageItem, TimelineGroup, TimelineItem, TurnEndItem } from "../types";
import {
  belongsToDifferentTurn,
  isActivityItem,
  isBetweenTurnDivider,
  isTurnBoundary,
} from "./activity";

export function turnEndItem(
  event: SessionEvent,
  outcome: TurnEndItem["outcome"],
  failureText: string | null,
  failureDetail?: string,
): TurnEndItem {
  return {
    kind: "turn-end",
    id: `${event.id}-turn-end`,
    turnId: event.turnId ?? null,
    outcome,
    failureText,
    ...(failureDetail ? { failureDetail } : {}),
    occurredAt: event.occurredAt,
  };
}

/** Whether this turn's latest settlement in the timeline is its own failure. */
export function turnFailedInTimeline(items: TimelineItem[], turnId: string | null): boolean {
  if (turnId === null) return false;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "turn-end" && item.turnId === turnId)
      return item.outcome === "failed" && !item.resumedAt;
  }
  return false;
}

export function hasTurnActivity(items: TimelineItem[], turnId: string | null): boolean {
  if (turnId) {
    return items.some((item) => isActivityItem(item) && item.turnId === turnId);
  }
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item || item.kind === "turn-end" || item.kind === "user-message") {
      return false;
    }
    if (isActivityItem(item)) {
      return true;
    }
  }
  return false;
}

export function stampTurnOutcome(groups: TimelineGroup[], turnEnd: TurnEndItem): void {
  if (turnEnd.turnId === null) {
    const trailing = groups[groups.length - 1];
    if (trailing?.kind === "activity" && trailing.outcome === undefined) {
      applyTurnOutcome(trailing, turnEnd);
    }
    return;
  }
  for (const group of groups) {
    if (group.kind !== "activity" || group.outcome !== undefined) {
      continue;
    }
    if (group.items.some((activity) => activity.turnId === turnEnd.turnId)) {
      applyTurnOutcome(group, turnEnd);
    }
  }
}

function applyTurnOutcome(
  group: Extract<TimelineGroup, { kind: "activity" }>,
  turnEnd: TurnEndItem,
): void {
  // A sub-cluster reports ITS OWN outcome, not the turn's. When a turn fails
  // at step 7, clusters 1–6 completed — painting them all red says "everything
  // broke" when one thing did. The turn-level fold carries the turn outcome;
  // a cluster goes red only if an item inside it actually failed, and reads
  // "cancelled" (interrupted) only when it holds the items cut off mid-flight.
  if (turnEnd.outcome === "complete") {
    group.outcome = "complete";
    return;
  }
  const hasFailed = group.items.some((item) => "status" in item && item.status === "failed");
  const hasInterrupted = group.items.some(
    (item) => "status" in item && item.status === "cancelled",
  );
  group.outcome = hasFailed ? "failed" : hasInterrupted ? "cancelled" : "complete";
  if (group.outcome === "cancelled" && turnEnd.stopped) group.stopped = true;
  if (turnEnd.failureText && hasFailed) {
    group.failureText = turnEnd.failureText;
    if (turnEnd.failureDetail) group.failureDetail = turnEnd.failureDetail;
  }
}

export function foldSettledTurn(groups: TimelineGroup[], turnEnd: TurnEndItem): void {
  let startIndex = groups.length;
  let stoppedAtForeignTurn = false;
  while (startIndex > 0) {
    const previous = groups[startIndex - 1];
    if (isTurnBoundary(previous)) {
      break;
    }
    if (belongsToDifferentTurn(previous, turnEnd.turnId)) {
      stoppedAtForeignTurn = true;
      break;
    }
    startIndex -= 1;
  }
  if (stoppedAtForeignTurn) {
    while (startIndex < groups.length && isBetweenTurnDivider(groups[startIndex])) {
      startIndex += 1;
    }
  }

  const collected = groups.slice(startIndex);
  if (collected.length === 0) {
    return;
  }
  const collectedLength = collected.length;

  // Resolve only inside this turn's collected suffix. A user/machine-input
  // boundary or an interleaved foreign turn must never donate its answer.
  const waitMessages = turnEnd.preserveWaitResponse
    ? collected.filter(
        (group): group is Extract<TimelineGroup, { kind: "item" }> =>
          group.kind === "item" &&
          group.item.kind === "agent-message" &&
          !group.item.streaming &&
          group.item.text.trim().length > 0 &&
          belongsToTurn(group.item, turnEnd.turnId),
      )
    : [];
  // A completed answer outranks later commentary. Otherwise use the latest
  // visible existing prose, ignoring whitespace and opaque-only stream tails.
  const waitResponse =
    waitMessages
      .slice()
      .reverse()
      .find(
        (group) =>
          group.item.kind === "agent-message" &&
          group.item.phase !== "commentary" &&
          group.item.annotationSource?.eventType === "agent.message.completed",
      ) ?? waitMessages.at(-1);
  const finalMessage = waitResponse ?? extractFinalAgentMessage(collected, turnEnd);
  const fallbackMessage =
    finalMessage || hasOrdinaryFinalAgentMessage(collected, turnEnd)
      ? null
      : extractLatestCompletedCommentary(collected, turnEnd);
  const visibleMessage = finalMessage ?? fallbackMessage;
  const visibleMessages = visibleMessage ? [visibleMessage] : [];
  // A turn that answers a person but declares no final answer (typically one
  // that yields to a wait) keeps its first message visible beside the latest:
  // that is the immediate answer, not progress narration.
  if (
    visibleMessage &&
    !hasOrdinaryFinalAgentMessage(collected, turnEnd) &&
    turnAnswersPerson(groups, startIndex)
  ) {
    const first = collected.find(
      (group): group is Extract<TimelineGroup, { kind: "item" }> =>
        group.kind === "item" &&
        group.item.kind === "agent-message" &&
        !group.item.streaming &&
        group.item.text.trim().length > 0 &&
        belongsToTurn(group.item, turnEnd.turnId),
    );
    if (first && first !== visibleMessage) visibleMessages.unshift(first);
  }
  // A change the person asked to keep that was not saved stays in view beside
  // the answer, whatever the agent said about it. So does a card it asked with.
  const keptNotices = collected.filter(
    (group) =>
      group.kind === "item" &&
      group.item.kind === "notice" &&
      (!!group.item.learningRefusal ||
        !!group.item.cardRequired ||
        !!group.item.refusedUpdate ||
        !!group.item.decisionCard),
  );
  const body = collected.filter(
    (group) => !visibleMessages.includes(group as never) && !keptNotices.includes(group),
  );
  if (body.length === 0) {
    return;
  }

  const firstOccurredAt = groupStartedAt(body[0]) ?? turnEnd.occurredAt;
  const prior = startIndex > 0 ? groups[startIndex - 1] : undefined;
  // The one-time rebuild for a new model has its own note; no facet repeats it.
  const contextCompactionCount =
    prior?.kind === "item" &&
    prior.item.kind === "context-compaction" &&
    prior.item.phase === "compacted" &&
    prior.item.implementation !== "portable_model_switch"
      ? 1
      : 0;
  const turnGroup: TimelineGroup = {
    kind: "turn",
    id: `turn-${turnEnd.turnId ?? turnEnd.id}`,
    outcome: turnEnd.outcome,
    ...(turnEnd.stopped ? { stopped: true as const } : {}),
    startedAt: firstOccurredAt,
    endedAt: turnEnd.occurredAt,
    groups: body,
    ...(contextCompactionCount > 0 ? { contextCompactionCount } : {}),
  };
  if (turnEnd.failureText) {
    turnGroup.failureText = turnEnd.failureText;
    if (turnEnd.failureDetail) turnGroup.failureDetail = turnEnd.failureDetail;
  }

  groups.splice(startIndex, collectedLength, turnGroup, ...keptNotices, ...visibleMessages);
}

/** Whether the input boundary before a turn includes a person's message. */
function turnAnswersPerson(groups: TimelineGroup[], startIndex: number): boolean {
  for (let index = startIndex - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== "item") return false;
    if (group.item.kind === "user-message") return true;
    if (
      group.item.kind !== "machine-input-batch" &&
      group.item.kind !== "session-status" &&
      group.item.kind !== "context-compaction" &&
      !(group.item.kind === "notice" && group.item.tone === "input")
    ) {
      return false;
    }
  }
  return false;
}

function extractFinalAgentMessage(
  groups: TimelineGroup[],
  turnEnd: TurnEndItem,
): Extract<TimelineGroup, { kind: "item" }> | null {
  const tail = groups[groups.length - 1];
  if (tail?.kind !== "item" || tail.item.kind !== "agent-message" || tail.item.streaming) {
    return null;
  }
  if (tail.item.turnId && turnEnd.turnId && tail.item.turnId !== turnEnd.turnId) {
    return null;
  }
  return tail;
}

function hasOrdinaryFinalAgentMessage(groups: TimelineGroup[], turnEnd: TurnEndItem): boolean {
  return groups.some((group) => {
    if (group.kind !== "item" || group.item.kind !== "agent-message") return false;
    const message = group.item;
    return (
      !message.streaming &&
      message.phase !== "commentary" &&
      message.text.trim().length > 0 &&
      belongsToTurn(message, turnEnd.turnId)
    );
  });
}

function extractLatestCompletedCommentary(
  groups: TimelineGroup[],
  turnEnd: TurnEndItem,
): Extract<TimelineGroup, { kind: "item" }> | null {
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== "item" || group.item.kind !== "agent-message") continue;
    const message = group.item;
    if (
      !message.streaming &&
      message.phase === "commentary" &&
      message.text.trim().length > 0 &&
      belongsToTurn(message, turnEnd.turnId)
    ) {
      return group;
    }
  }
  return null;
}

function belongsToTurn(message: AgentMessageItem, turnId: string | null): boolean {
  return !message.turnId || !turnId || message.turnId === turnId;
}

function groupStartedAt(group: TimelineGroup | undefined): string | undefined {
  if (!group) {
    return undefined;
  }
  switch (group.kind) {
    case "item":
      return group.item.occurredAt;
    case "activity":
      return group.items[0]?.occurredAt;
    case "turn":
      return group.startedAt;
  }
}
