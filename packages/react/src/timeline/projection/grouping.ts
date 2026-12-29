import type { OpenGeniText } from "../../messages/runtime";
import { isAgentWorkHumanInput } from "../agent-work-human-input";
import type {
  ActivityItem,
  AgentMessageItem,
  ContextCompactionItem,
  MachineInputMember,
  NoticeItem,
  TimelineGroup,
  TimelineItem,
  TurnEndItem,
} from "../types";
import {
  answersPersonAt,
  isActivityItem,
  isBlankAgentMessage,
  isFinishedWait,
  isQuietWork,
  isRoutineInput,
} from "./activity";
import { type TimelinePauseSpan, unionLength } from "./pauses";
import { foldSettledTurn, stampTurnOutcome, turnEndEventId, turnEndNotice } from "./settled-turns";

export type GroupTimelineOptions = {
  /** Readable assistant prose with an independent work summary for each turn. */
  readableTurns?: boolean;
  /** @deprecated Use readableTurns. Cross-turn exchange folding has been removed. */
  foldExchanges?: boolean;
  /**
   * When the session was paused ({@link timelinePauseSpans}). A readable
   * turn still open under a pause in force reads as paused, and paused time
   * is not counted as work.
   */
  pauses?: readonly TimelinePauseSpan[];
  /**
   * Session-failure event ids the host already presents itself, together
   * with what can be done about them (for example a failed-session banner
   * with Retry). A failure is shown once: for these the timeline keeps only a
   * quiet "Failed" on the turn's work row and never repeats their text. The
   * failure's own notice is left out, and its turn end keeps the outcome
   * without the text. Other failures keep their text in the timeline.
   */
  presentedFailureEventIds?: readonly string[] | undefined;
};

export function groupTimeline(
  t: OpenGeniText,
  items: TimelineItem[],
  options: GroupTimelineOptions = {},
): TimelineGroup[] {
  if (options.presentedFailureEventIds?.length)
    items = withoutPresentedFailureText(items, options.presentedFailureEventIds);
  if (options.readableTurns || options.foldExchanges)
    return groupReadableTurns(t, items, options.pauses ?? []);
  const groups: TimelineGroup[] = [];
  // Notices that say how a turn ended, by the event that ended it.
  const endNotices = new Set(items.flatMap((item) => (onlyTellsTurnEnd(item) ? [item.id] : [])));
  const presented = new Set(options.presentedFailureEventIds);
  // Stopped turns whose header says so.
  const headed = new Set<string>();
  const replaced = replacedAttemptEnds(items);
  for (const item of items) {
    // A recovered capacity wait is over; it leaves no warning behind.
    if (item.kind === "notice" && item.capacityWait && item.resolvedAt) continue;
    if (isActivityItem(item)) {
      const open = groups[groups.length - 1];
      if (open?.kind === "activity" && open.outcome === undefined) {
        open.items.push(item);
      } else {
        groups.push({
          kind: "activity",
          id: `activity-${item.id}`,
          items: [item],
        });
      }
      continue;
    }
    if (item.kind === "turn-end") {
      // An attempt a Retry replaced is one quiet step; the turn's final
      // settlement folds both attempts together. Its own steps keep its own
      // outcome, and a failure with its own row needs no second step.
      if (replaced.has(item.id)) {
        stampTurnOutcome(groups, item);
        if (!item.ownRow) groups.push({ kind: "item", item: retriedAttemptNotice(t, item) });
        continue;
      }
      const id = turnEndEventId(item);
      // A failure's own notice carries its text; the header keeps the outcome.
      const settled =
        item.outcome === "failed" && endNotices.has(id) ? withoutFailureText(item) : item;
      stampTurnOutcome(groups, settled);
      if (foldSettledTurn(groups, settled)) {
        if (item.outcome === "cancelled") headed.add(id);
      } else if (
        // Nothing to fold, such as when it ended right after a new message: it
        // still says how it ended, unless its own row or the host does.
        item.outcome !== "complete" &&
        !item.ownRow &&
        !endNotices.has(id) &&
        !(item.outcome === "failed" && presented.has(id))
      ) {
        groups.push({ kind: "item", item: turnEndNotice(t, item) });
      }
      continue;
    }
    if (headed.has(item.id) && onlyTellsTurnEnd(item)) continue;
    if (isBlankAgentMessage(item)) continue;
    groups.push({ kind: "item", item });
  }
  return groups;
}

/** See `GroupTimelineOptions.presentedFailureEventIds`. Matches by item identity, never wording. */
function withoutPresentedFailureText(
  items: TimelineItem[],
  eventIds: readonly string[],
): TimelineItem[] {
  const ids = new Set(eventIds);
  const turnEnds = new Set(eventIds.map((id) => `${id}-turn-end`));
  // An attempt a Retry really replaced keeps its own text on its quiet step.
  const replaced = replacedAttemptEnds(items);
  return items.flatMap((item): TimelineItem[] => {
    if (
      item.kind === "notice" &&
      item.tone === "failed" &&
      ids.has(item.id) &&
      !(item.retriedAttempt && replaced.has(`${item.id}-turn-end`)) &&
      !item.allowance &&
      !item.sessionUsageLimit &&
      !item.learningRefusal &&
      !item.cardRequired
    )
      return [];
    if (item.kind === "turn-end" && item.outcome === "failed" && turnEnds.has(item.id)) {
      if (replaced.has(item.id)) return [item];
      return [withoutFailureText(item)];
    }
    return [item];
  });
}

/**
 * Failed settlements of attempts a Retry replaced (`resumedAt`). A Retry
 * refused before it started records its own failure, so it reads as one more
 * failed attempt.
 */
function replacedAttemptEnds(items: readonly TimelineItem[]): Set<string> {
  const replaced = new Set<string>();
  for (const item of items)
    if (item.kind === "turn-end" && item.outcome === "failed" && item.resumedAt)
      replaced.add(item.id);
  return replaced;
}

/** A failed settlement that keeps its outcome but leaves its text to another row. */
function withoutFailureText(item: TurnEndItem): TurnEndItem {
  const { failureDetail: _detail, ...rest } = item;
  return { ...rest, failureText: null };
}

/** The quiet "Attempt failed · retried" step for an attempt a Retry replaced. */
function retriedAttemptNotice(t: OpenGeniText, item: TurnEndItem): NoticeItem {
  return {
    kind: "notice",
    id: item.id,
    tone: "failed",
    text: item.failureText ?? t("timeline.projection.theTurnFailedBeforeRetrying"),
    retriedAttempt: true,
    ...(item.failureDetail
      ? { details: { label: t("timeline.projection.details"), value: item.failureDetail } }
      : {}),
    occurredAt: item.occurredAt,
  };
}

/** A notice with nothing but how its turn ended: no reset time, button or next step of its own. */
function onlyTellsTurnEnd(item: TimelineItem): item is NoticeItem {
  return (
    item.kind === "notice" &&
    (item.tone === "failed" || item.tone === "cancelled") &&
    !item.action &&
    !item.allowance &&
    !item.sessionUsageLimit &&
    !item.learningRefusal &&
    !item.cardRequired
  );
}

/** Live prose stays primary; settled progress joins its own turn's work history. */
function groupReadableTurns(
  t: OpenGeniText,
  items: TimelineItem[],
  pauses: readonly TimelinePauseSpan[],
): TimelineGroup[] {
  type Work = Extract<TimelineGroup, { kind: "activity" }>;
  let groups: TimelineGroup[] = [];
  const turns = new Map<string, Work>();
  // Attempts a Retry replaced; a Retry that never ran leaves the turn's outcome.
  const replaced = replacedAttemptEnds(items);
  // Turn identity and settlement exist even when a final-only turn has no
  // disclosure. A late receipt must not become a new turn or revive its clock.
  const seenTurns = new Set<string>();
  const settlements = new Map<
    string,
    {
      endedAt: string;
      outcome?: Work["outcome"];
      stopped?: true;
      failureText?: string;
      failureDetail?: string;
    }
  >();
  const compactionTurns = new Map<ContextCompactionItem, string>();
  // Turns that handed over to a Steer instead of finishing.
  const handedOverTurns = new Set<string>();
  const messages = new Map<string, AgentMessageItem[]>();
  // Spans per turn in which the agent was not working: capacity waits (a live
  // one is carried by the turn's work row instead of a separate warning) and
  // the time between a failed attempt and the Retry that reopened the turn.
  const idleSpans = new Map<string, Array<{ startedAt: string; endedAt?: string }>>();
  const liveCapacityWaits = new Map<string, NoticeItem>();
  // The turn each final failure or stop ended, by its event.
  const endedTurns = new Map<string, string>();
  const inputs = new Map<string, Extract<TimelineItem, { kind: "machine-input-batch" }>>();
  const itemOrder = new Map(items.map((item, index) => [item.id, index]));
  // Turns that answer a person's message: the first turn after it, and a live
  // turn it steered. Their replies are never folded as mere progress.
  const answersPerson = new Set<string>();
  let personAwaitingTurn = false;
  // A live turn a person's message may have steered. If it keeps working after
  // the message, the steer was absorbed and no later turn inherits it; if it is
  // superseded instead, the next turn answers the person.
  let steeredTurn: string | undefined;
  let legacyTurn = "start";
  let currentTurn = legacyTurn;
  for (const item of items) {
    if (item.kind === "user-message") {
      legacyTurn = item.id;
      personAwaitingTurn = true;
      steeredTurn = undefined;
      if (seenTurns.has(currentTurn) && !settlements.has(currentTurn)) {
        answersPerson.add(currentTurn);
        steeredTurn = currentTurn;
      }
    }
    // A capacity or approval wait belongs to the turn it blocks, even before
    // that turn's first step.
    const itemTurnId =
      item.kind === "notice" && item.capacityWait
        ? item.capacityWait.turnId
        : item.kind === "notice" && item.approvalTurnId
          ? item.approvalTurnId
          : "turnId" in item
            ? item.turnId
            : null;
    const key = itemTurnId || legacyTurn;
    if (
      steeredTurn !== undefined &&
      key === steeredTurn &&
      (isActivityItem(item) || (item.kind === "agent-message" && item.text.trim()))
    ) {
      personAwaitingTurn = false;
      steeredTurn = undefined;
    }
    // Legacy work still establishes a boundary using its prompt key.
    // A human message alone does not: it may be steering the existing turn.
    if (itemTurnId || isActivityItem(item) || (item.kind === "agent-message" && item.text.trim())) {
      if (key !== currentTurn && !seenTurns.has(key)) {
        const previous = turns.get(currentTurn);
        if (!settlements.has(currentTurn)) {
          settlements.set(currentTurn, { endedAt: item.occurredAt });
        }
        if (previous?.work && !previous.work.endedAt) previous.work.endedAt = item.occurredAt;
        currentTurn = key;
        if (personAwaitingTurn) answersPerson.add(key);
        personAwaitingTurn = false;
        steeredTurn = undefined;
      }
      seenTurns.add(key);
    }
    const workForTurn = () => {
      let group = turns.get(key);
      const firstMessage = messages.get(key)?.[0];
      const messageStart = firstMessage?.startedAt ?? firstMessage?.occurredAt;
      const activityStart =
        item.kind === "startup-phase"
          ? (item.loadingStartedAt ?? item.occurredAt)
          : item.occurredAt;
      const startedAt =
        messageStart && Date.parse(messageStart) < Date.parse(activityStart)
          ? messageStart
          : activityStart;
      if (!group) {
        const settlement = settlements.get(key);
        group = {
          kind: "activity",
          id: `work-${key}`,
          items: [],
          work: { startedAt, details: [] },
        };
        if (settlement) {
          group.work!.endedAt = settlement.endedAt;
          if (settlement.outcome) group.outcome = settlement.outcome;
          if (settlement.stopped) group.stopped = true;
          if (settlement.failureText) group.failureText = settlement.failureText;
          if (settlement.failureDetail) group.failureDetail = settlement.failureDetail;
        }
        turns.set(key, group);
        const firstMessageIndex =
          settlement && firstMessage
            ? groups.findIndex((entry) => entry.kind === "item" && entry.item === firstMessage)
            : -1;
        if (firstMessageIndex >= 0) groups.splice(firstMessageIndex, 0, group);
        else groups.push(group);
      } else if (Date.parse(startedAt) < Date.parse(group.work!.startedAt)) {
        // Completion-only startup receipts can reveal an earlier phase start
        // after another activity has already established the work row.
        group.work!.startedAt = startedAt;
      }
      return group;
    };
    if (item.kind === "turn-steps") {
      // Not a step: it gives the turn its work row (a turn whose steps are all
      // unloaded has nothing else) and is rendered by that row.
      workForTurn().work!.steps = item;
    } else if (isActivityItem(item)) {
      const group = workForTurn();
      group.items.push(item);
      const previous = group.work!.details.at(-1);
      const preparing = (entry: ActivityItem) =>
        entry.kind === "startup-phase" || (entry.kind === "reasoning" && !entry.text.trim());
      if (
        preparing(item) &&
        previous?.kind === "activity" &&
        previous.items.every(preparing) &&
        previous.items.at(-1) === items[(itemOrder.get(item.id) ?? 0) - 1]
      )
        previous.items.push(item);
      else
        group.work!.details.push({ kind: "activity", id: `work-item-${item.id}`, items: [item] });
      delete group.work!.waiting;
    } else if (item.kind === "notice" && item.capacityWait) {
      const idle = idleSpans.get(key) ?? [];
      idle.push({
        startedAt: item.occurredAt,
        ...(item.resolvedAt ? { endedAt: item.resolvedAt } : {}),
      });
      idleSpans.set(key, idle);
      if (!item.resolvedAt) {
        if (settlements.has(key)) groups.push({ kind: "item", item });
        else {
          workForTurn();
          liveCapacityWaits.set(key, item);
        }
      }
    } else if (item.kind === "turn-end") {
      if (item.handedOver) handedOverTurns.add(key);
      const retried = Boolean(item.resumedAt) && replaced.has(item.id);
      if (retried) {
        idleSpans.set(key, [
          ...(idleSpans.get(key) ?? []),
          { startedAt: item.occurredAt, endedAt: item.resumedAt! },
        ]);
      } else {
        endedTurns.set(turnEndEventId(item), key);
        settlements.set(key, {
          endedAt: item.occurredAt,
          outcome: item.outcome,
          ...(item.stopped ? { stopped: true as const } : {}),
          ...(item.failureText ? { failureText: item.failureText } : {}),
          ...(item.failureDetail ? { failureDetail: item.failureDetail } : {}),
        });
      }
      const group = turns.get(key);
      if (group?.work) {
        if (retried) {
          // A failure with its own row (a compaction landmark or usage-limit
          // row) already stands for the attempt.
          if (!item.ownRow)
            group.work.details.push({ kind: "item", item: retriedAttemptNotice(t, item) });
          continue;
        }
        group.outcome = item.outcome;
        if (item.stopped) group.stopped = true;
        if (item.failureText) group.failureText = item.failureText;
        if (item.failureDetail) group.failureDetail = item.failureDetail;
        group.work.endedAt = item.occurredAt;
      }
    } else if (item.kind === "context-compaction" && item.phase === "compacted") {
      // A maintenance checkpoint alone is not conversational work. Resolve its
      // attachment after real activity has established this turn's work row.
      compactionTurns.set(item, key);
      groups.push({ kind: "item", item });
    } else if (
      item.kind === "machine-input-batch" &&
      item.members.every((member) => ROUTINE_MACHINE_INPUT_KINDS.has(member.kind))
    ) {
      const previous = inputs.get(key);
      if (previous) {
        previous.members.push(
          ...item.members.filter((member) => !previous.members.some((old) => old.id === member.id)),
        );
        previous.sourceEvents = [...(previous.sourceEvents ?? []), ...(item.sourceEvents ?? [])];
      } else {
        const batch = { ...item, compact: true, members: [...item.members] };
        inputs.set(key, batch);
        groups.push({ kind: "item", item: batch });
      }
    } else if (
      item.kind === "worker-completion" ||
      (item.kind === "goal" && item.action === "continuation")
    ) {
      const group = turns.get(currentTurn);
      if (group?.work) group.work.details.push({ kind: "item", item });
      else groups.push({ kind: "item", item });
    } else if (isAgentWorkHumanInput(item)) {
      // A question an agent answered or skipped is agent work, like a tool
      // call: it folds into its turn's work details, never the person's side.
      workForTurn().work!.details.push({ kind: "item", item });
    } else {
      // A live approval wait is carried by the turn header ("Waiting for you")
      // and decided in the host's approval surface; a second in-timeline banner
      // only repeats it. Once resolved it returns as the quiet recorded marker.
      const openApproval =
        item.kind === "notice" &&
        item.tone === "waiting" &&
        !item.recordedOutcome &&
        !item.resolvedAt &&
        item.approval === true;
      // A turn can pause for approval before its first step (no tool call or
      // text yet). It still gets its work row, so the wait is carried in the
      // same place as any other turn's instead of falling back to the banner.
      if (openApproval && key === currentTurn && !settlements.has(key)) workForTurn();
      const current = turns.get(currentTurn)?.work;
      const liveApprovalWait = openApproval && current !== undefined && !current.endedAt;
      // Likewise the live "waiting on you" divider: the open turn's header
      // already reads "Waiting for you · <elapsed>". It returns, resolved, as
      // the "work resumed" divider once the session runs again.
      const liveStatusWait =
        item.kind === "session-status" &&
        item.status === "requires_action" &&
        !item.blocked &&
        !item.resolvedAt &&
        current !== undefined &&
        !current.endedAt;
      if (!liveApprovalWait && !liveStatusWait && !isBlankAgentMessage(item))
        groups.push({ kind: "item", item });
      if (current && !current.endedAt) {
        if (
          item.kind === "notice" &&
          item.tone === "waiting" &&
          !item.recordedOutcome &&
          !item.resolvedAt
        ) {
          current.waiting = {
            label:
              item.approval === true
                ? t("timeline.projection.waitingForYou")
                : t("timeline.projection.waiting"),
            since: item.occurredAt,
            ...(item.approval === true ? { waitingOn: "you" as const } : {}),
          };
        } else if (
          item.kind === "session-status" &&
          item.status === "requires_action" &&
          !item.blocked &&
          !item.resolvedAt
        ) {
          current.waiting = {
            label: t("timeline.projection.waitingForYou"),
            since: item.occurredAt,
            waitingOn: "you",
          };
        } else if (
          item.kind === "session-status" &&
          ["paused", "cancelled", "failed"].includes(item.status) &&
          !item.resolvedAt
        ) {
          current.endedAt = item.occurredAt;
          delete current.waiting;
        }
      }
      if (item.kind === "agent-message" && item.text.trim()) {
        const prose = messages.get(key) ?? [];
        prose.push(item);
        messages.set(key, prose);
        // A text-only turn still has one overall activity surface. An explicit
        // final-only response does not manufacture an empty work disclosure.
        if (
          (item.phase !== "final_answer" || prose.length > 1) &&
          (turns.has(key) || !settlements.has(key))
        )
          workForTurn();
      }
    }
  }
  for (const [key, group] of turns) {
    const work = group.work!;
    const live = liveCapacityWaits.get(key);
    // Re-assert after the loop: a late receipt for the blocked turn must not
    // turn "Limit reached" back into "Working" while the wait is still open.
    if (live?.capacityWait && !work.endedAt) {
      work.waiting = {
        label: live.capacityWait.label,
        since: live.occurredAt,
        detail: live.capacityWait.detail,
        // Its span is not work and may last until a quota resets: no clock.
        untimed: true,
      };
    }
    const workStart = Date.parse(work.startedAt);
    const workEnd = work.endedAt ? Date.parse(work.endedAt) : Number.POSITIVE_INFINITY;
    // A pause still in force over this open turn: the turn is parked for
    // Resume, so it reads as paused and its clock stops when the pause began.
    // A wait on the person (an approval, a question) keeps saying so.
    const openPause =
      work.endedAt || work.waiting?.waitingOn === "you"
        ? undefined
        : pauses.find((pause) => !pause.endedAt && Date.parse(pause.startedAt) < workEnd);
    const pausedAt = openPause
      ? Math.max(workStart, Date.parse(openPause.startedAt))
      : Number.POSITIVE_INFINITY;
    if (openPause && Number.isFinite(pausedAt)) {
      work.pausedAt = new Date(pausedAt).toISOString();
      delete work.waiting;
    }
    // Capacity waits, failed-attempt gaps and pauses can overlap; their union
    // is time the agent was not working. A span still open runs to the end of
    // the work (a turn cancelled while paused) or to the pause that stopped
    // its clock; on a turn still running it has no end yet and counts later.
    const until = Math.min(workEnd, pausedAt);
    const pausedMs = unionLength(
      [...(idleSpans.get(key) ?? []), ...pauses].flatMap((span) =>
        span.endedAt
          ? [[Date.parse(span.startedAt), Date.parse(span.endedAt)] as const]
          : Number.isFinite(until)
            ? [[Date.parse(span.startedAt), until] as const]
            : [],
      ),
      workStart,
      until,
    );
    if (pausedMs > 0) work.pausedMs = pausedMs;
  }
  groups = groups.filter((entry) => {
    if (entry.kind !== "item" || entry.item.kind !== "context-compaction") return true;
    const key = compactionTurns.get(entry.item);
    const work = key === undefined ? undefined : turns.get(key)?.work;
    if (!work) return true;
    work.details.push(entry);
    return false;
  });
  // A turn that handed over to the next Steer before doing anything but start
  // up did no work of its own: the steered message carries on in the next
  // turn. Quickly steering several queued messages in a row would otherwise
  // leave a stack of empty "Worked for" rows between the messages.
  for (const key of handedOverTurns) {
    const group = turns.get(key);
    if (
      !group ||
      (messages.get(key)?.length ?? 0) > 0 ||
      !group.items.every((item) => item.kind === "startup-phase") ||
      !group.work!.details.every(
        (detail) =>
          detail.kind === "activity" && detail.items.every((item) => item.kind === "startup-phase"),
      )
    )
      continue;
    turns.delete(key);
    groups = groups.filter((entry) => entry !== group);
  }
  // A turn with a row says there why it ended; its notice would only repeat it.
  groups = groups.filter((entry) => {
    if (entry.kind !== "item" || !onlyTellsTurnEnd(entry.item)) return true;
    const key = endedTurns.get(entry.item.id);
    return key === undefined || turns.get(key)?.outcome !== entry.item.tone;
  });
  // A declared answer starts the response clock immediately. Without a phase,
  // only settlement identifies the last response; text length never does.
  const beforeRows = new Map<TimelineGroup, Work>();
  const afterRows = new Map<TimelineGroup, Work>();
  const movedRows = new Set<Work>();
  const foldedProse = new Set<AgentMessageItem>();
  const positions = new Map<TimelineGroup | TimelineItem, number>();
  const nextBoundary = new Map<Work, number>();
  let boundary = groups.length;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const entry = groups[index]!;
    positions.set(entry.kind === "item" ? entry.item : entry, index);
    if (entry.kind === "activity" && entry.work) {
      nextBoundary.set(entry, boundary);
      boundary = index;
    } else if (
      entry.kind === "item" &&
      (entry.item.kind === "user-message" || entry.item.kind === "machine-input-batch")
    ) {
      boundary = index;
    }
  }
  for (const [key, group] of turns) {
    const prose = messages.get(key) ?? [];
    const settledAt = group.work!.endedAt;
    const responseCandidates = settledAt
      ? prose.filter(
          (message) => Date.parse(message.startedAt ?? message.occurredAt) <= Date.parse(settledAt),
        )
      : prose;
    const response =
      responseCandidates.filter((message) => message.phase === "final_answer").at(-1) ??
      (settledAt
        ? (responseCandidates.at(-1) ??
          prose.filter((message) => message.phase === "final_answer").at(-1))
        : undefined);
    const responses = new Set<AgentMessageItem>(response ? [response] : []);
    // A turn that answers a person but ends with only commentary (typically by
    // yielding to a wait) has no single authoritative reply. Its first message
    // is the immediate answer and its last is the latest word; only the
    // progress narration between them folds.
    const firstCandidate = responseCandidates[0];
    if (
      settledAt &&
      firstCandidate &&
      answersPerson.has(key) &&
      responseCandidates.every((message) => message.phase === "commentary")
    ) {
      responses.add(firstCandidate);
    }
    if (settledAt) {
      for (const message of responseCandidates) {
        // Markdown image syntax also carries retained video/audio previews.
        // Keep potential primary media visible rather than guessing whether a
        // partial/reference-style embed can safely disappear into history.
        if (responses.has(message) || message.text.includes("![")) continue;
        foldedProse.add(message);
        group.work!.details.push({ kind: "item", item: message });
      }
    } else {
      // Live progress stays primary above the work row, and is also listed in
      // the work history so an expanded disclosure reads like the settled one.
      // The timeline folds the outside copies only while that disclosure is open.
      for (const message of prose) {
        if (message.phase === "final_answer" || message.text.includes("![")) continue;
        group.work!.details.push({ kind: "item", item: message });
        (group.work!.liveNoteIds ??= []).push(message.id);
      }
    }
    // Preserve event chronology, not completion timestamps or activity kinds.
    group.work!.details.sort((a, b) => {
      const first = (entry: TimelineGroup) =>
        entry.kind === "item"
          ? entry.item.id
          : entry.kind === "activity"
            ? entry.items[0]?.id
            : undefined;
      return (itemOrder.get(first(a) ?? "") ?? 0) - (itemOrder.get(first(b) ?? "") ?? 0);
    });
    if (response) {
      const responseAt = response.startedAt ?? response.occurredAt;
      // A delayed completion-only receipt cannot extend a settled work clock.
      group.work!.responseStartedAt =
        settledAt && Date.parse(responseAt) > Date.parse(settledAt) ? settledAt : responseAt;
      // A late completion may belong to an older turn. Keep its work at its
      // original boundary rather than moving it across a newer turn's input.
      // The work row leads the first visible reply of the turn. A live turn
      // whose answer is already declared puts the row there too, so the answer
      // being read stays put when the turn settles instead of hopping past it.
      const anchor = Math.min(
        ...[...responses].map((message) => positions.get(message) ?? groups.length),
      );
      if (anchor < (nextBoundary.get(group) ?? groups.length)) {
        beforeRows.set(groups[anchor]!, group);
        movedRows.add(group);
        continue;
      }
    }
    if (!settledAt) {
      // Keep the same row at the tail of this turn, after every live progress
      // message and attention surface, without crossing a newer input/turn.
      // A visible steer is not a turn boundary when later prose still belongs
      // to this turn. New input without that evidence remains a hard boundary.
      const lastProseIndex = Math.max(...prose.map((message) => positions.get(message) ?? -1));
      let tailIndex = groups.length - 1;
      for (let index = (positions.get(group) ?? 0) + 1; index <= tailIndex; index += 1) {
        const entry = groups[index]!;
        if (
          (entry.kind === "activity" && entry.work) ||
          (entry.kind === "item" &&
            (("turnId" in entry.item && entry.item.turnId && entry.item.turnId !== key) ||
              (index > lastProseIndex &&
                (entry.item.kind === "user-message" || entry.item.kind === "machine-input-batch"))))
        ) {
          tailIndex = index - 1;
          break;
        }
      }
      const tail = groups[tailIndex];
      if (tail && tail !== group) {
        afterRows.set(tail, group);
        movedRows.add(group);
      }
    }
  }
  // The work of every turn that answers a person stays visible even when it
  // said nothing; quiet-cycle folding must never take it.
  const personWork = new Set<TimelineGroup>(
    [...answersPerson].flatMap((key) => {
      const work = turns.get(key);
      return work ? [work] : [];
    }),
  );
  return compactQuietCycles(
    groups.flatMap((group) => {
      if (group.kind === "activity" && movedRows.has(group)) return [];
      const hidden =
        group.kind === "item" && group.item.kind === "agent-message" && foldedProse.has(group.item);
      const before = beforeRows.get(group);
      const after = afterRows.get(group);
      return [...(before ? [before] : []), ...(hidden ? [] : [group]), ...(after ? [after] : [])];
    }),
    personWork,
  );
}

export type WorkGroup = Extract<TimelineGroup, { kind: "activity" }> & {
  work: NonNullable<Extract<TimelineGroup, { kind: "activity" }>["work"]>;
};

/**
 * Long orchestration runs repeat "agent update / worked / waited" many times
 * without saying anything. Fold two or more such consecutive quiet cycles into
 * one work row: "7 updates over 6h 12m", with the latest wait reason under it.
 * Expanding it shows the original rows unchanged. Visible replies, people's
 * messages, failures, approvals, live work and the current wait are never folded
 * and end a run.
 */
function compactQuietCycles(
  groups: TimelineGroup[],
  personWork: ReadonlySet<TimelineGroup>,
): TimelineGroup[] {
  const result: TimelineGroup[] = [];
  let index = 0;
  while (index < groups.length) {
    // A run starts at routine input, never at a leading wait (it belongs to
    // the reply before it) or at bare work (it belongs to the visible row
    // before it, such as an agent's failure). Later cycles may lack input,
    // for example after a wait timeout.
    let end = index;
    let lastCycleEnd = index;
    let cycles = 0;
    while (end < groups.length) {
      const input = isRoutineInput(groups[end]!) ? end : -1;
      if (input < 0 && cycles === 0) break;
      const workIndex = input >= 0 ? end + 1 : end;
      const work = groups[workIndex];
      if (!work || !isQuietWork(work)) break;
      // Work that follows a person's message is that message's turn, even
      // when it said nothing; it stays visible.
      if (personWork.has(work) || answersPersonAt(groups, workIndex)) break;
      const next = groups[workIndex + 1];
      // Work directly followed by its reply is not quiet.
      if (next?.kind === "item" && next.item.kind === "agent-message") break;
      if (!next || !isFinishedWait(next)) break;
      cycles += 1;
      end = workIndex + 2;
      lastCycleEnd = end;
    }
    if (cycles < 2) {
      result.push(groups[index]!);
      index += 1;
      continue;
    }
    const run = groups.slice(index, lastCycleEnd);
    const works = run.filter((group): group is WorkGroup => isQuietWork(group));
    const waits = run.filter(isFinishedWait);
    const first = works[0]!;
    const lastWait = waits.at(-1)!;
    result.push({
      kind: "activity",
      id: `cycles-${first.id}`,
      items: works.flatMap((group) => group.items),
      outcome: "complete",
      work: {
        startedAt: first.work.startedAt,
        endedAt: lastWait.item.waitEndedAt!,
        details: run,
        cycles: {
          count: cycles,
          ...(lastWait.item.text.trim() ? { summary: lastWait.item.text.trim() } : {}),
        },
      },
    });
    index = lastCycleEnd;
  }
  return result;
}

/** Machine inputs that continue the current exchange rather than start one. */
const ROUTINE_MACHINE_INPUT_KINDS: ReadonlySet<MachineInputMember["kind"]> = new Set([
  "goal_continuation",
  "background_command_result",
  "session_wait_timeout",
  "agent_message",
  "agent_steer_instruction",
  "child_terminal_result",
  "child_requires_action_resolved",
  "secret_use_approval_decided",
  "child_paused",
  "child_waiting_capacity",
  "child_progress",
  "capability_setup_completed",
]);
