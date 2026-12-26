/**
 * One trial is one chat, started and watched through the public API, the way
 * any API client would. Nothing here knows what the suite is about.
 */
import {
  HttpFailure,
  sleep,
  type OpengeniApi,
  type SessionEvent,
} from "../../integration-eval/api";
import { parseReceipts } from "../../integration-eval/receipts";
import type { Arm, CaseSetup, Transcript, TrialUsage } from "./types";

/** A stopped chat's whole history, read after it stopped, and what it spent. */
export type SettledChat = { events: SessionEvent[]; usage: TrialUsage };

const POLL_MS = 5_000;

export type TrialOptions = {
  model: string | null;
  effort: string | null;
  usageLimitMicros: number | null;
};

/**
 * Who starts the trials. Only a signed-in person may turn a chat's learning
 * off; an API key cannot, so with one the workspace's own Agent learning
 * setting decides whether trials may change instructions or Skills.
 */
export type TrialCaller = { person: boolean };

export type TrialIdentity = { suite: string; caseId: string; arm: string; trial: number };

/**
 * The session-create body of one trial. The chat runs with nobody to answer,
 * sees only its own session, has no Knowledge tools, and (when a person
 * starts it) cannot change instructions or Skills, so trials cannot teach
 * each other.
 */
export function trialRequest(
  setup: CaseSetup,
  arm: Arm,
  identity: TrialIdentity,
  options: TrialOptions,
  marker: string,
  caller: TrialCaller,
): Record<string, unknown> {
  return {
    initialMessage: setup.message,
    idempotencyKey: `eval-${identity.suite}-${marker}`,
    profile: {
      title:
        `eval ${identity.suite} ${identity.caseId} ${arm.name} #${identity.trial} ${marker}`.slice(
          0,
          200,
        ),
    },
    metadata: { eval: { ...identity, marker } },
    ...(setup.resources && setup.resources.length > 0 ? { resources: setup.resources } : {}),
    unattended: true,
    agentAccess: "session",
    memoryScope: "off",
    // memoryScope "off" already removes the Knowledge tools.
    ...(caller.person
      ? { agentLearning: { knowledge: "off", instructions: "off", skills: "off" } }
      : {}),
    ...(arm.kind === "agent" ? { agentId: arm.agentId } : { instructions: arm.instructions }),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { reasoningEffort: options.effort } : {}),
    ...(options.usageLimitMicros === null ? {} : { usageLimitMicros: options.usageLimitMicros }),
  };
}

/** The chat's last agent message. */
export function lastAnswer(events: readonly SessionEvent[]): string {
  let answer = "";
  for (const event of [...events].sort((a, b) => a.sequence - b.sequence)) {
    if (event.type !== "agent.message.completed") continue;
    const text = (event.payload as { text?: unknown } | null)?.text;
    if (typeof text === "string" && text.trim()) answer = text;
  }
  return answer;
}

const TURN_ENDINGS = new Set([
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.interrupted",
]);

/** Whether the chat's last turn ended because the chat reached its usage limit. */
export function stoppedAtUsageLimit(events: readonly SessionEvent[]): boolean {
  const last = [...events]
    .sort((a, b) => a.sequence - b.sequence)
    .filter((event) => TURN_ENDINGS.has(event.type))
    .at(-1);
  const payload = last?.payload as { segmentLimit?: unknown } | null | undefined;
  return payload?.segmentLimit === "session_usage_limit";
}

export function transcriptOf(
  events: readonly SessionEvent[],
  timedOut: boolean,
  complete: boolean,
): Transcript {
  const receipts = parseReceipts(events);
  return {
    finalAnswer: lastAnswer(events),
    tools: receipts.tools,
    turnStatuses: [...receipts.turnStatuses],
    timedOut,
    complete,
    ...(stoppedAtUsageLimit(events) ? { usageLimitReached: true as const } : {}),
  };
}

/**
 * Watches the chat until it rests or the deadline passes. Nothing a trial
 * does may wait for a person: every approval is refused and every question
 * is skipped, so the agent decides alone. At the deadline the chat is
 * cancelled so it stops spending; `settleChat` then waits for it to stop.
 * The deadline aborts the watcher's requests and retry waits, so a slow poll
 * never holds the cancel back.
 */
export async function driveChat(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
  timeoutMs: number,
  pollMs = POLL_MS,
): Promise<{ events: SessionEvent[]; timedOut: boolean; complete: boolean }> {
  const events: SessionEvent[] = [];
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("eval trial deadline")), timeoutMs);
  const state = { complete: true };
  try {
    if (
      await watchChat(
        api.withSignal(deadline.signal),
        workspaceId,
        sessionId,
        pollMs,
        events,
        state,
        deadline.signal,
      )
    ) {
      return { events, timedOut: false, complete: state.complete };
    }
  } catch (error) {
    if (!deadline.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
  }
  // Sent on the unscoped client: the deadline has aborted the watcher's.
  await cancelChat(api, workspaceId, sessionId, "eval trial deadline");
  return { events, timedOut: true, complete: state.complete };
}

/** Polls until the chat rests (true); every wait and request stops when `signal` aborts. */
async function watchChat(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
  pollMs: number,
  events: SessionEvent[],
  state: { complete: boolean },
  signal: AbortSignal,
): Promise<boolean> {
  const decided = new Set<string>();
  let cursor = 0;
  let stablePolls = 0;
  for (;;) {
    await sleep(pollMs, signal);
    const page = await api.events(workspaceId, sessionId, cursor);
    events.push(...page.events);
    cursor = page.cursor;
    state.complete &&= page.complete && page.exact;

    for (const approval of parseReceipts(events).approvals) {
      if (approval.decision !== null || decided.has(approval.approvalId)) continue;
      try {
        await api.decideApproval(workspaceId, sessionId, approval.approvalId, "reject");
        decided.add(approval.approvalId);
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof HttpFailure ? error.status : -1;
        if (status === 409 || status === 403) decided.add(approval.approvalId);
        else console.warn(`approval ${approval.approvalId} failed, will retry: ${String(error)}`);
      }
    }
    const snapshot = await api.session(workspaceId, sessionId);
    if (snapshot.status === "requires_action") {
      try {
        for (const request of await api.pendingHumanInput(workspaceId, sessionId)) {
          if (decided.has(request.id)) continue;
          try {
            await api.skipHumanInput(workspaceId, sessionId, request.id);
            decided.add(request.id);
          } catch (error) {
            if (error instanceof HttpFailure && error.status === 409) decided.add(request.id);
            else throw error;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        console.warn(`human input handling failed: ${String(error)}`);
      }
    }
    const ended = events.some((event) => /^turn\.(completed|failed|cancelled)$/.test(event.type));
    if (ended && isResting(snapshot) && page.events.length === 0) {
      stablePolls += 1;
      if (stablePolls >= 2) return true;
    } else stablePolls = 0;
  }
}

type ChatSnapshot = { status: string; activeTurnId?: string | null; [key: string]: unknown };

/**
 * Nothing will continue the chat on its own, so its answer is final: no turn
 * is running or queued and the agent holds no `wait_for_input`. A background
 * command's result wakes the chat only while such a wait is held.
 */
export function isResting(snapshot: ChatSnapshot): boolean {
  return (
    !snapshot.activeTurnId &&
    !["running", "queued", "requires_action", "recovering"].includes(snapshot.status) &&
    !snapshot.inputWait
  );
}

/**
 * Resting, and no background command is left running or stopping, so the
 * chat spends nothing more and the next trial cannot overlap it. The server
 * reports one activity for all commands, `stopping` even while another still
 * runs, so any activity at all means not settled.
 */
export function isSettled(snapshot: ChatSnapshot): boolean {
  return isResting(snapshot) && !snapshot.backgroundCommandActivity;
}

/**
 * Stops a chat if it is still working, waits until it has stopped, and reads
 * its whole history: a turn's charge is published on its terminal event,
 * which can come after a cancel is accepted. Null when that cannot be
 * confirmed in a few polls (the chat may still be working, or its history
 * could not be read in full) or when the chat is gone, since what it spent
 * can no longer be read. An incomplete read is never taken as the cost.
 */
export async function settleChat(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
  pollMs = POLL_MS,
  polls = 6,
): Promise<SettledChat | null> {
  let cancelled = false;
  for (let poll = 0; poll < polls; poll += 1) {
    if (poll > 0) await sleep(pollMs);
    try {
      const snapshot = await api.session(workspaceId, sessionId);
      if (!isSettled(snapshot)) {
        if (!cancelled && !(await cancelChat(api, workspaceId, sessionId, "eval settle"))) {
          return null;
        }
        cancelled = true;
        continue;
      }
      const { events, complete } = await api.events(workspaceId, sessionId);
      if (complete) return { events, usage: parseReceipts(events).usage };
    } catch (error) {
      if (error instanceof HttpFailure && error.status === 404) return null;
      console.warn(`settling chat ${sessionId}: ${String(error)}`);
    }
  }
  return null;
}

/**
 * Asks the chat to stop. True when it stopped or was not running (cancel
 * accepted, conflict, or gone); false when that could not be confirmed.
 */
export async function cancelChat(
  api: OpengeniApi,
  workspaceId: string,
  sessionId: string,
  reason: string,
): Promise<boolean> {
  try {
    await api.post(`/v1/workspaces/${workspaceId}/sessions/${sessionId}/control`, {
      action: "cancel",
      clientEventId: `eval-cancel-${sessionId}`,
      reason,
    });
    return true;
  } catch (error) {
    if (error instanceof HttpFailure && (error.status === 404 || error.status === 409)) return true;
    console.warn(`cancel ${sessionId} failed: ${String(error)}`);
    return false;
  }
}
