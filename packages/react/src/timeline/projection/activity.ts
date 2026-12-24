import { mcpToolLeaf } from "../tool-display-name";
import type {
  ActivityItem,
  AgentMessageItem,
  NoticeItem,
  TimelineGroup,
  TimelineItem,
} from "../types";
import type { WorkGroup } from "./grouping";

/* ----------------------------------------------------------------------------
   Visual grouping: consecutive activity items (reasoning / tools / workers /
   sandbox) cluster into collapsible blocks. Once a turn settles, the full
   non-user span folds behind a turn group, with activity blocks nested inside.
   -------------------------------------------------------------------------- */

/** Work items: every activity kind except assistant commentary. */
type WorkActivityItem = Exclude<ActivityItem, AgentMessageItem>;

export function isActivityItem(item: TimelineItem): item is WorkActivityItem {
  switch (item.kind) {
    case "reasoning":
    case "tool-call":
    case "worker":
    case "sandbox":
    case "startup-phase":
    case "memory":
    case "knowledge":
    case "fleet-decision":
      return true;
    default:
      return false;
  }
}

/**
 * Some models emit a whitespace-only assistant message (often just "\n\n")
 * around every tool call. It has nothing to read, so it never becomes a
 * timeline row: an empty row still takes the list's row gap, and dozens of
 * them open a blank band in a long turn. It shows up once it has text.
 */
export function isBlankAgentMessage(item: TimelineItem): boolean {
  return item.kind === "agent-message" && !item.text.trim();
}

/**
 * Settled, successful work whose turn left no visible reply, image or blocker.
 * A failure it recovered from, a failed startup phase or a context compaction
 * is something to see, so that work is not quiet either.
 */
export function isQuietWork(group: TimelineGroup): group is WorkGroup {
  if (group.kind !== "activity" || !group.work?.endedAt || group.work.waiting) return false;
  if (group.work.cycles || (group.outcome && group.outcome !== "complete")) return false;
  if (
    group.items.some(
      (item) =>
        item.kind === "startup-phase" && (item.status === "failed" || item.status === "cancelled"),
    )
  ) {
    return false;
  }
  const quiet = (entry: TimelineGroup): boolean =>
    entry.kind === "item"
      ? entry.item.kind !== "auth-needed" &&
        entry.item.kind !== "context-compaction" &&
        entry.item.kind !== "human-input" &&
        !(entry.item.kind === "notice" && entry.item.tone !== "waiting") &&
        !(entry.item.kind === "agent-message" && entry.item.text.includes("!["))
      : entry.kind === "activity"
        ? isQuietDetail(entry, quiet)
        : false;
  return !publishesOutput(group) && group.work.details.every(quiet);
}

function isQuietDetail(
  group: Extract<TimelineGroup, { kind: "activity" }>,
  quiet: (entry: TimelineGroup) => boolean,
): boolean {
  return (
    (!group.outcome || group.outcome === "complete") && (group.work?.details ?? []).every(quiet)
  );
}

/**
 * Work that generated an image or published a file produced output worth
 * seeing. Checked by tool name only, so the projection stays free of the
 * renderer's image presentation rules.
 */
function publishesOutput(group: TimelineGroup): boolean {
  if (group.kind !== "activity") return false;
  return (
    group.items.some((item) => {
      if (item.kind !== "tool-call") return false;
      const name = mcpToolLeaf(item.name);
      return (
        name === "generate_image" ||
        name === "image_generation_call" ||
        name === "sandbox_file_publish"
      );
    }) || (group.work?.details ?? []).some(publishesOutput)
  );
}

/**
 * Whether the work at `index` follows a person's message or answer with only
 * routine input in between. Complements the turn bookkeeping for legacy rows.
 */
export function answersPersonAt(groups: TimelineGroup[], index: number): boolean {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const group = groups[cursor]!;
    if (
      group.kind === "item" &&
      (group.item.kind === "user-message" || group.item.kind === "human-input")
    ) {
      return true;
    }
    if (!isRoutineInput(group)) return false;
  }
  return false;
}

/**
 * A routine machine input (agent update, child result, wait timeout, ...). An
 * agent that failed, paused or needs action is news, not routine.
 */
export function isRoutineInput(group: TimelineGroup): boolean {
  return (
    group.kind === "item" &&
    group.item.kind === "machine-input-batch" &&
    !!group.item.compact &&
    group.item.members.every(
      (member) =>
        member.kind !== "child_paused" &&
        member.classification !== "failure" &&
        // A parent's direction is always recorded as action_required for the
        // agent; it is routine orchestration, not something a person must do.
        (member.classification !== "action_required" || member.kind === "agent_steer_instruction"),
    )
  );
}

/** A recorded wait that later input already ended. */
export function isFinishedWait(group: TimelineGroup): group is Extract<
  TimelineGroup,
  { kind: "item" }
> & {
  item: NoticeItem;
} {
  return (
    group.kind === "item" &&
    group.item.kind === "notice" &&
    group.item.tone === "waiting" &&
    !!group.item.recordedOutcome &&
    !!group.item.waitEndedAt
  );
}

export function isTurnBoundary(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "turn" ||
    (group?.kind === "item" &&
      (group.item.kind === "user-message" ||
        group.item.kind === "human-input" ||
        group.item.kind === "context-compaction" ||
        group.item.kind === "machine-input-batch" ||
        (group.item.kind === "notice" && group.item.tone === "input")))
  );
}

export function belongsToDifferentTurn(
  group: TimelineGroup | undefined,
  turnId: string | null,
): boolean {
  if (!group || !turnId) {
    return false;
  }
  if (group.kind === "activity") {
    return (
      group.items.length > 0 &&
      group.items.every((item) => item.turnId !== null && item.turnId !== turnId)
    );
  }
  return (
    group.kind === "item" &&
    group.item.kind === "agent-message" &&
    group.item.turnId !== null &&
    group.item.turnId !== turnId
  );
}

export function isBetweenTurnDivider(group: TimelineGroup | undefined): boolean {
  return (
    group?.kind === "item" &&
    group.item.kind === "session-status" &&
    group.item.status !== "running"
  );
}
