import { secretAnswerLabel } from "../../human-input-model";
import type { OpenGeniText } from "../../messages/runtime";
import type { HumanInputItem, TimelineGroup } from "../../timeline";
import { clusterIsSettled } from "../../timeline/work-presentation";

/** The agent has moved PAST a cluster only when what follows is more agent
    progress — new activity, a settled turn, or narration. A waiting notice
    (approval pause), a pending queued message, a goal pill, or nothing at all
    do NOT advance the story, and folding on them would hide exactly the work
    the reader needs in view. */
export function isAgentProgress(next: TimelineGroup | undefined): boolean {
  if (!next) {
    return false;
  }
  return (
    next.kind === "activity" ||
    next.kind === "turn" ||
    (next.kind === "item" && next.item.kind === "agent-message" && next.item.text.trim().length > 0)
  );
}

/** No item still running or streaming — the only state safe to fold live.
    Position alone is a broken proxy: a pending queued message (or any trailing
    item) can sit after the ACTIVE cluster, which must never fold mid-work. */

/** Settled activity clusters that could become nested chips under a turn. */
export function foldableActivityClusterCount(groups: readonly TimelineGroup[]): number {
  let count = 0;
  for (const child of groups) {
    if (child.kind === "activity" && (child.outcome || clusterIsSettled(child))) {
      count += 1;
    }
  }
  return count;
}

/** Assistant prose inside a turn fold (mid-turn narration), joined for copy. */
function collectAgentMessageText(groups: readonly TimelineGroup[]): string {
  const parts: string[] = [];
  for (const group of groups) {
    if (group.kind === "item" && group.item.kind === "agent-message") {
      const text = group.item.text.trim();
      if (text.length > 0) {
        parts.push(text);
      }
    } else if (group.kind === "activity") {
      // Commentary folded into clusters is still the assistant's own prose.
      const nested = collectAgentMessageText(group.work?.details ?? []);
      if (nested.length > 0) {
        parts.push(nested);
      }
      for (const item of group.items) {
        const text = item.kind === "agent-message" ? item.text.trim() : "";
        if (text.length > 0) {
          parts.push(text);
        }
      }
    } else if (group.kind === "turn") {
      const nested = collectAgentMessageText(group.groups);
      if (nested.length > 0) {
        parts.push(nested);
      }
    }
  }
  return parts.join("\n\n");
}

/** Non-null turnIds projected into a turn body (activity + nested messages). */
function collectTurnIdsFromGroups(groups: readonly TimelineGroup[]): Set<string> {
  const ids = new Set<string>();
  for (const group of groups) {
    if (group.kind === "item") {
      const turnId = "turnId" in group.item ? group.item.turnId : null;
      if (typeof turnId === "string" && turnId.length > 0) {
        ids.add(turnId);
      }
    } else if (group.kind === "activity") {
      for (const nested of collectTurnIdsFromGroups(group.work?.details ?? [])) {
        ids.add(nested);
      }
      for (const item of group.items) {
        if (item.turnId) {
          ids.add(item.turnId);
        }
      }
    } else if (group.kind === "turn") {
      for (const nested of collectTurnIdsFromGroups(group.groups)) {
        ids.add(nested);
      }
    }
  }
  return ids;
}

/**
 * Settled turns lift the final agent answer out as a sibling group. Include it
 * in "Copy turn" when present so the chip copies the full assistant reply.
 * Fenced by turnId so the next turn's answer is never stolen.
 */
export function trailingAgentTextAfterTurn(
  group: TimelineGroup,
  next: TimelineGroup | undefined,
): string | undefined {
  if (group.kind !== "turn") {
    return undefined;
  }
  if (next?.kind === "item" && next.item.kind === "agent-message") {
    const turnIds = collectTurnIdsFromGroups(group.groups);
    // Degenerate body with no turnIds: do not guess — safer than lifting wrong.
    if (!turnIds.size) {
      return undefined;
    }
    if (!next.item.turnId || !turnIds.has(next.item.turnId)) {
      return undefined;
    }
    const text = next.item.text.trim();
    return text.length > 0 ? text : undefined;
  }
  return undefined;
}

export function collectTurnCopyText(
  groups: readonly TimelineGroup[],
  trailingAgentText: string | undefined,
): string | undefined {
  const parts = [collectAgentMessageText(groups), trailingAgentText?.trim() ?? ""].filter(
    (part) => part.length > 0,
  );
  if (!parts.length) {
    return undefined;
  }
  return parts.join("\n\n");
}

export function humanInputConversationCopyText(
  t: OpenGeniText,
  item: HumanInputItem,
  settledLabel: string,
): string {
  const questions = item.questions
    .map(
      (question, index) =>
        `${item.questions.length > 1 ? `${index + 1}. ` : ""}${question.label || t("messageTimeline.question")}: ${question.prompt}`,
    )
    .join("\n\n");
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  const answers = item.answers
    .map(
      (answer, index) =>
        `${
          item.questions.length > 1
            ? `${questionNumberById.get(answer.questionId) ?? index + 1}. `
            : ""
        }${answer.label}: ${
          answer.secret
            ? `${secretAnswerLabel(t, answer.secret)} (${answer.secret.reference})`
            : answer.values.join(", ") || t("messageTimeline.answered")
        }`,
    )
    .join("\n\n");
  return [questions, `${settledLabel}${answers ? `\n\n${answers}` : ""}`]
    .filter(Boolean)
    .join("\n\n");
}
