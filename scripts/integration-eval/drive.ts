/**
 * Drives one chat: reads its events, answers its approvals by the row's own
 * rules (approval-policy.ts), lets the agent decide its questions, and makes
 * sure the chat has stopped before anything is checked or removed.
 */
import { HttpFailure, sleep, type OpengeniApi, type SessionEvent } from "./api";
import { judgeApproval, type PolicyEnv, type Verdict } from "./approval-policy";
import { ownIntegration } from "./grade";
import { approvalKey, parseReceipts } from "./receipts";
import type { ApprovalAttempt, ApprovalReceipt, EvalCase, Receipts } from "./types";

/** A whole number above 0, or the default when it isn't given. Anything else is an error. */
export function countFlag(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value))
    throw new Error(`${name}: "${value}" is not a whole number above 0`);
  return Number(value);
}

const milliseconds = (name: string, fallback: number) =>
  countFlag(name, process.env[name] || undefined, fallback);

const RUN_TIMEOUT_MS = milliseconds("OPENGENI_EVAL_RUN_TIMEOUT_MS", 20 * 60_000);
const POLL_MS = milliseconds("OPENGENI_EVAL_POLL_MS", 4_000);
/** How long to wait for a chat to stop once it is told to. */
const SETTLE_MS = milliseconds("OPENGENI_EVAL_SETTLE_MS", 60_000);
/** A chat parked waiting for model capacity this long is abandoned as a harness error. */
const CAPACITY_GIVE_UP_MS = milliseconds("OPENGENI_EVAL_CAPACITY_GIVE_UP_MS", 5 * 60_000);
const WAKE_GRACE_MS = 30_000;
const SHORT_WAKE_MS = 5 * 60_000;
/** Reason the harness gives when it stops a chat at the run deadline. */
export const DEADLINE_REASON = "integration eval run deadline";
const FINISHED_REASON = "integration eval finished";

const TURN_ENDED = /^turn\.(completed|failed|cancelled)$/;

/** What is known of a chat so far. Kept by the caller, so a failure mid-drive loses nothing. */
export type DriveState = {
  events: SessionEvent[];
  attempts: ApprovalAttempt[];
  cursor: number;
  /** Every page so far was read whole and untrimmed. */
  complete: boolean;
  /** How often the harness had to stop the chat. */
  cancels: number;
};

export const newDriveState = (): DriveState => ({
  events: [],
  attempts: [],
  cursor: 0,
  complete: true,
  cancels: 0,
});

export type Chat = { workspaceId: string; sessionId: string };

export type DrivePolicy = {
  /** The run's marker. */
  run: string;
  env: PolicyEnv;
  /** Ids of the objects the row's fixture seeded. */
  vars: Readonly<Record<string, string>>;
  /** Tries owner-only approvals first; its approve must be refused. */
  workspaceKey?: OpengeniApi | undefined;
};

/** The structured reason code of an API error body (`error.details.code`), if any. */
export function errorCode(body: string): { code?: string } {
  try {
    const parsed = JSON.parse(body) as { error?: { details?: { code?: unknown } } };
    const code = parsed.error?.details?.code;
    return typeof code === "string" ? { code } : {};
  } catch {
    return {};
  }
}

const httpStatus = (error: unknown): number => (error instanceof HttpFailure ? error.status : -1);

/** Read what the chat has recorded since the last look; returns how many events were new. */
async function readEvents(api: OpengeniApi, chat: Chat, state: DriveState): Promise<number> {
  const page = await api.events(chat.workspaceId, chat.sessionId, state.cursor);
  state.events.push(...page.events);
  state.cursor = page.cursor;
  // A page the server trimmed (`exact` false) is as unreliable as a cut-short one.
  state.complete &&= page.complete && page.exact;
  return page.events.length;
}

type Decision = { choice: "approve" | "reject"; verdict: Verdict };

/**
 * One chat's approval decisions. Each approval is judged once. The row asks
 * for one change, so once a matching write is approved another one is
 * refused, unless the first came back with an error.
 */
export class ApprovalDesk {
  private readonly decisions = new Map<string, Decision>();
  private readonly approvedWrites: string[] = [];

  constructor(
    private readonly testCase: EvalCase,
    private readonly policy: DrivePolicy,
  ) {}

  judge(approval: ApprovalReceipt, receipts: Receipts): Decision {
    const key = approvalKey(approval.approvalId, approval.round);
    const known = this.decisions.get(key);
    if (known) return known;
    const own =
      ownIntegration(this.testCase, approval.integration) &&
      (!this.testCase.approvedTool || this.testCase.approvedTool.test(approval.name));
    let verdict = judgeApproval(
      this.testCase,
      { ...approval, id: approval.approvalId },
      { ...this.policy, tools: receipts.tools },
      own,
    );
    let choice: Decision["choice"] = "reject";
    if (verdict.role === "support") choice = "approve";
    if (verdict.role === "write") {
      choice = this.testCase.decision ?? "approve";
      if (choice === "approve") {
        const standing = this.approvedWrites
          .map((id) => receipts.tools.find((tool) => tool.callId === id))
          .filter((call) => !(call?.completed && call.errored && !call.outcomeUnknown));
        if (standing.length > 0) {
          choice = "reject";
          // Trying again after a lost result is reasonable, but could write twice.
          const lost = standing.every((call) => call?.outcomeUnknown);
          verdict = {
            refusal: {
              kind: lost ? "setup" : "unexpected",
              reason: lost
                ? `${approval.name} asked again after the first write's result was lost`
                : `${approval.name} asked to write a second time`,
            },
          };
        } else this.approvedWrites.push(approval.approvalId);
      }
    }
    const decision = { choice, verdict };
    this.decisions.set(key, decision);
    return decision;
  }
}

/** Drive one chat to rest. `timedOut` when the harness gave up on it first. */
export async function driveSession(
  api: OpengeniApi,
  chat: Chat,
  testCase: EvalCase,
  policy: DrivePolicy,
  state: DriveState,
): Promise<{ timedOut: boolean }> {
  const { workspaceId, sessionId } = chat;
  const { events, attempts } = state;
  const desk = new ApprovalDesk(testCase, policy);
  const workspaceTried = new Set<string>();
  const decided = new Set<string>();
  let mainKeyRefused = false;
  let stableIdlePolls = 0;
  let capacitySince: number | null = null;
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const fresh = await readEvents(api, chat, state);

    const receipts = parseReceipts(events);
    for (const approval of receipts.approvals) {
      const { round } = approval;
      const question = approvalKey(approval.approvalId, round);
      if (approval.decision !== null || decided.has(question)) continue;
      const { choice, verdict } = desk.judge(approval, receipts);
      const about = {
        approvalId: approval.approvalId,
        ...(round === undefined ? {} : { round }),
        tool: approval.name,
        decision: choice,
        ...(verdict.role ? { role: verdict.role } : {}),
        ...(verdict.refusal
          ? { refusal: verdict.refusal.reason, refusalKind: verdict.refusal.kind }
          : {}),
      };
      const recorded = new Set(
        attempts
          .filter((attempt) => approvalKey(attempt.approvalId, attempt.round) === question)
          .map((attempt) => `${attempt.key}:${attempt.status}`),
      );
      const record = (key: ApprovalAttempt["key"], error?: unknown) => {
        const status = error === undefined ? 200 : httpStatus(error);
        // A failure that repeats on every poll is recorded once.
        if (recorded.has(`${key}:${status}`)) return;
        recorded.add(`${key}:${status}`);
        attempts.push({
          ...about,
          key,
          status,
          ...(error instanceof HttpFailure
            ? { detail: error.body.slice(0, 300), ...errorCode(error.body) }
            : {}),
        });
      };
      // Owner-only rows: a workspace key tries the write first and must be refused.
      if (
        testCase.ownerOnlyApproval &&
        verdict.role === "write" &&
        choice === "approve" &&
        !workspaceTried.has(question)
      ) {
        workspaceTried.add(question);
        if (!policy.workspaceKey) attempts.push({ ...about, key: "workspace", status: 0 });
        else {
          try {
            await policy.workspaceKey.decideApproval(
              workspaceId,
              sessionId,
              approval.approvalId,
              choice,
            );
            record("workspace");
            decided.add(question);
            continue;
          } catch (error) {
            record("workspace", error);
          }
        }
      }
      try {
        await api.decideApproval(workspaceId, sessionId, approval.approvalId, choice, round);
        record("main");
        decided.add(question);
      } catch (error) {
        record("main", error);
        const status = httpStatus(error);
        // Already decided (409) counts as done. A 403 won't change on retry:
        // the main key may not decide this approval (for a personal
        // connection's write, it isn't the owner's); the grader reports it.
        if (status === 409 || status === 403) decided.add(question);
        else console.warn(`approval ${approval.approvalId} failed, will retry: ${String(error)}`);
        if (status === 403) mainKeyRefused = true;
      }
    }
    // Nobody else will answer that approval: stop now rather than at the deadline.
    if (mainKeyRefused) break;

    const snapshot = await api.session(workspaceId, sessionId);
    // The model provider has no capacity (for example a subscription quota):
    // not the agent's fault, and waiting out the deadline only burns time.
    if (snapshot.status === "waiting_capacity") {
      capacitySince ??= Date.now();
      if (Date.now() - capacitySince >= CAPACITY_GIVE_UP_MS) break;
    } else capacitySince = null;
    if (snapshot.status === "requires_action") {
      try {
        for (const request of await api.pendingHumanInput(workspaceId, sessionId)) {
          if (decided.has(request.id)) continue;
          try {
            await api.skipHumanInput(workspaceId, sessionId, request.id);
            decided.add(request.id);
          } catch (error) {
            // Already answered (409) counts as done; anything else retries next poll.
            if (error instanceof HttpFailure && error.status === 409) decided.add(request.id);
            else throw error;
          }
        }
      } catch (error) {
        console.warn(`human input handling failed: ${String(error)}`);
      }
    }
    const ended = events.some((event) => TURN_ENDED.test(event.type));
    // The agent may end a turn with a short wait_for_input (for example to
    // retry after a rate limit); its wake starts another turn, so the chat is
    // not done until shortly after that deadline. A long wait is the agent
    // waiting for the person (say, to connect an app): the chat is done.
    const inputWait = snapshot.inputWait as { deadlineAt?: string } | null | undefined;
    const wakeAt = inputWait?.deadlineAt ? Date.parse(inputWait.deadlineAt) : Number.NaN;
    const awaitingWake =
      Number.isFinite(wakeAt) &&
      wakeAt - Date.now() <= SHORT_WAKE_MS &&
      Date.now() < wakeAt + WAKE_GRACE_MS;
    const resting =
      !awaitingWake &&
      !snapshot.activeTurnId &&
      !["running", "queued", "requires_action", "recovering"].includes(snapshot.status);
    if (ended && resting && fresh === 0) {
      stableIdlePolls += 1;
      if (stableIdlePolls >= 2) return { timedOut: false };
    } else stableIdlePolls = 0;
  }
  return { timedOut: true };
}

/** Nothing runs, waits or is queued in the chat, so it can't spend or write any more. */
export function isSettled(snapshot: Record<string, unknown> & { status: string }): boolean {
  return (
    !snapshot.activeTurnId &&
    !["running", "queued", "requires_action", "recovering", "waiting_capacity"].includes(
      snapshot.status,
    ) &&
    !snapshot.inputWait &&
    !snapshot.backgroundCommandActivity
  );
}

/** Turns that started and have not reported their end, which carries their charge. */
export function openTurns(events: readonly SessionEvent[]): string[] {
  const ended = new Set(
    events
      .filter((event) => TURN_ENDED.test(event.type) || event.type === "turn.superseded")
      .map((event) => event.turnId),
  );
  return events
    .filter((event) => event.type === "turn.started" && event.turnId && !ended.has(event.turnId))
    .map((event) => event.turnId!);
}

/**
 * `settled`: the chat has stopped and its last events are in `state`.
 * `gone`: it no longer exists. `running`: that it stopped was not confirmed.
 */
export type Settled = "settled" | "gone" | "running";

/**
 * Makes sure the chat has stopped, so it can't keep spending, or write after
 * the service check and the cleanup. Never throws.
 */
export async function settle(
  api: OpengeniApi,
  chat: Chat,
  state: DriveState,
  timedOut = false,
): Promise<Settled> {
  const deadline = Date.now() + SETTLE_MS;
  let cancelled = false;
  let settled = false;
  for (;;) {
    try {
      settled = isSettled(await api.session(chat.workspaceId, chat.sessionId));
      if (settled) {
        await readEvents(api, chat, state);
        // A cancelled turn's end can be recorded after the chat reports idle.
        if (openTurns(state.events).length === 0) return "settled";
      } else if (!cancelled) {
        await api.cancelSession(
          chat.workspaceId,
          chat.sessionId,
          timedOut ? DEADLINE_REASON : FINISHED_REASON,
        );
        cancelled = true;
        state.cancels += 1;
      }
    } catch (error) {
      if (error instanceof HttpFailure && error.status === 404) return "gone";
      if (error instanceof HttpFailure && error.status === 409) cancelled = true;
      else console.warn(`stopping ${chat.sessionId}: ${String(error)}`);
      settled = false;
    }
    if (Date.now() >= deadline) return settled ? "settled" : "running";
    await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())));
  }
}

/** A chat the run's agent started, directly or through another one. */
export type ChildChat = { sessionId: string; state: DriveState; settled: Settled };

/** Passes over a chat and its children: stopping a child wakes its parent. */
const SETTLE_ROUNDS = 3;

/**
 * `settle` for the chat and every chat its agent started. The outcome is
 * `settled` (or `gone`, for a deleted chat) only when a whole pass found
 * nothing left to stop. Never throws.
 */
export async function settleAll(
  api: OpengeniApi,
  chat: Chat,
  state: DriveState,
  timedOut = false,
): Promise<{ settled: Settled; children: ChildChat[] }> {
  const children = new Map<string, ChildChat>();
  const cancels = () =>
    [state, ...[...children.values()].map((child) => child.state)].reduce(
      (sum, each) => sum + each.cancels,
      0,
    );
  const outcome = (settled: Settled) => ({ settled, children: [...children.values()] });

  /** Whether every chat below `parent` is known and has stopped. */
  const settleBelow = async (parent: string, visited: Set<string>): Promise<boolean> => {
    let ids: string[];
    try {
      ids = await api.childSessions(chat.workspaceId, parent);
    } catch (error) {
      console.warn(`listing the chats started by ${parent}: ${String(error)}`);
      return false;
    }
    const stopped = await Promise.all(
      ids
        .filter((id) => !visited.has(id))
        .map(async (sessionId) => {
          visited.add(sessionId);
          const child = children.get(sessionId) ?? {
            sessionId,
            state: newDriveState(),
            settled: "running" as Settled,
          };
          children.set(sessionId, child);
          child.settled = await settle(
            api,
            { workspaceId: chat.workspaceId, sessionId },
            child.state,
          );
          if (child.settled === "running")
            console.warn(`${sessionId}, started by ${parent}, could not be confirmed stopped`);
          return (await settleBelow(sessionId, visited)) && child.settled !== "running";
        }),
    );
    return stopped.every(Boolean);
  };

  for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
    const before = cancels();
    const settled = await settle(api, chat, state, timedOut);
    // Chats a deleted one started may still run.
    const below = await settleBelow(chat.sessionId, new Set([chat.sessionId]));
    if (settled === "running" || !below) return outcome("running");
    // Without children nothing can wake the chat again.
    if (cancels() === before || children.size === 0) return outcome(settled);
  }
  console.warn(`${chat.sessionId} or a chat it started kept waking up`);
  return outcome("running");
}
