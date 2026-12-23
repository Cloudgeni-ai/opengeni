import type { Database } from "./database";
import * as schema from "./schema";
import { sendTargetAncestryRows } from "./session-control/ancestry";
import {
  lockSessionEventWriteRows,
  sendSessionEventWriteLocks,
  type SequencedSessionRow,
  type SessionEventWriteAdmissionLocks,
  type SessionEventWriteFenceLocks,
} from "./session-control/write-lock";
import { evaluateSessionWriteAdmissionControl } from "./session-control/write-admission";
import {
  assertSessionAuthoritySnapshot,
  sessionAuthoritySnapshotMatchesSession,
} from "./session-control/attempts";
import { sent } from "./sent-together";
import { insideSiteRuntimeAdmission } from "./site-runtime-admission";

export type TurnAttemptFenceRejectReason =
  | "workspace_paused"
  | "session_paused"
  | "pending_control"
  | "active_turn_changed"
  | "generation_changed"
  | "attempt_changed"
  | "turn_terminal"
  | "not_found";

type FenceRows = {
  workspace: NonNullable<SessionEventWriteFenceLocks["workspace"]>;
  session: SessionEventWriteFenceLocks["sessions"][number];
  turn: SessionEventWriteFenceLocks["turns"][number];
  attempt: SessionEventWriteFenceLocks["attempts"][number];
};
type FenceResult<Rows extends { [Key in keyof FenceRows]: unknown }> =
  | ({ allowed: true } & Rows)
  | ({ allowed: false; reason: TurnAttemptFenceRejectReason } & {
      [Key in keyof Rows]: Rows[Key] | null;
    });

export type TurnAttemptEventFenceResult = FenceResult<FenceRows>;
export type TurnAttemptFenceResult = FenceResult<{
  workspace: typeof schema.workspaces.$inferSelect;
  session: SequencedSessionRow;
  turn: typeof schema.sessionTurns.$inferSelect;
  attempt: typeof schema.sessionTurnAttempts.$inferSelect;
}>;
/** The read-only admission fence reads no event cursor: its session carries no sequence. */
export type TurnAttemptAdmissionFenceResult = FenceResult<
  Omit<FenceRows, "session"> & { session: SessionEventWriteAdmissionLocks["sessions"][number] }
>;

type TurnAttemptWriteFenceInput = {
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  /**
   * `share` is the read-only admission form; use it through
   * `lockTurnAttemptAdmissionFenceTx`, never on a path that writes a session
   * event or the session, cursor, turn or attempt rows.
   */
  sessionLock?: "no_key_update" | "key_share" | "share";
  rowProjection?: "full" | "event";
  /** See `lockSessionEventWriteRows`. */
  behindLocks?: () => void;
};

/** The statements of an attempt fence, sent before anything was awaited. */
export type SentTurnAttemptWriteFence = {
  locks: ReturnType<typeof sendSessionEventWriteLocks>;
  ancestry: ReturnType<typeof sendTargetAncestryRows> | undefined;
};

/**
 * Send the statements of an attempt fence, for example together with their
 * transaction's BEGIN, and judge the answers with `lockTurnAttemptWriteFenceTx`
 * for the same input. Nothing is sent for a Site request: the lock of its
 * conversation comes before all of these, and is awaited there.
 */
export function sendTurnAttemptWriteFence(
  tx: Database,
  input: TurnAttemptWriteFenceInput,
): SentTurnAttemptWriteFence | undefined {
  if (insideSiteRuntimeAdmission()) return undefined;
  return {
    locks: sent(sendSessionEventWriteLocks(tx, { controlLock: "share", ...fenceRows(input) })),
    // A session row held FOR KEY SHARE does not pin its control state, so the
    // fence always reads that with the ancestry, after every lock above.
    ancestry:
      input.sessionLock === "key_share"
        ? sendTargetAncestryRows(tx, input.workspaceId, [input.sessionId])
        : undefined,
  };
}

function fenceRows(input: TurnAttemptWriteFenceInput) {
  return {
    workspaceId: input.workspaceId,
    rowProjection: input.rowProjection ?? ("full" as const),
    sessionLock: input.sessionLock ?? ("no_key_update" as const),
    sessionIds: [input.sessionId],
    turnIds: [input.turnId],
    attemptIds: [input.attemptId],
    // The probe is sent together with the row locks, and the transaction
    // runs it after every lock above is held, with its own READ COMMITTED
    // snapshot, as when it was awaited separately afterwards.
    pendingInterruptionProbe: { sessionId: input.sessionId, attemptId: input.attemptId },
    ...(input.behindLocks ? { behindLocks: input.behindLocks } : {}),
  };
}

/**
 * Lock order for every activity write fence: workspace control -> actual
 * workspace -> session -> exact turn -> exact attempt.
 *
 * Activity writes only need a shared workspace admission lock: concurrent
 * sessions may write independently, while an exclusive workspace Pause/Resume
 * still waits for every admitted write and prevents later writes from crossing
 * the control boundary. Using FOR UPDATE here serialized every active session in
 * one workspace behind a single row and turned streaming into a workspace-wide
 * lock queue.
 */
export function lockTurnAttemptWriteFenceTx(
  tx: Database,
  input: TurnAttemptWriteFenceInput & { sessionLock: "share"; rowProjection: "event" },
  alreadySent?: SentTurnAttemptWriteFence,
): Promise<TurnAttemptAdmissionFenceResult>;
export function lockTurnAttemptWriteFenceTx(
  tx: Database,
  input: TurnAttemptWriteFenceInput & { rowProjection: "event" },
  alreadySent?: SentTurnAttemptWriteFence,
): Promise<TurnAttemptEventFenceResult>;
export function lockTurnAttemptWriteFenceTx(
  tx: Database,
  input: TurnAttemptWriteFenceInput & { rowProjection?: "full" },
  alreadySent?: SentTurnAttemptWriteFence,
): Promise<TurnAttemptFenceResult>;
export async function lockTurnAttemptWriteFenceTx(
  tx: Database,
  input: TurnAttemptWriteFenceInput,
  alreadySent = sendTurnAttemptWriteFence(tx, input),
): Promise<TurnAttemptEventFenceResult | TurnAttemptAdmissionFenceResult> {
  const sessionLock = input.sessionLock ?? "no_key_update";
  const locks = await (alreadySent?.locks ??
    lockSessionEventWriteRows(tx, { controlLock: "share", ...fenceRows(input) }));
  const workspace = locks.workspace;
  const session = locks.sessions.find((row) => row.id === input.sessionId) ?? null;
  const turn = locks.turns.find((row) => row.id === input.turnId) ?? null;
  const attempt = locks.attempts.find((row) => row.id === input.attemptId) ?? null;
  const base = { workspace, session, turn, attempt };
  if (!workspace || !session || !turn || !attempt) {
    return { allowed: false, reason: "not_found", ...base };
  }
  const effectiveControl = await evaluateSessionWriteAdmissionControl(
    tx,
    input.workspaceId,
    input.sessionId,
    {
      workspaceControl: locks.control ?? undefined,
      // FOR SHARE pins the row as firmly as NO KEY UPDATE for this check.
      ...(sessionLock !== "key_share" ? { lockedSession: session } : {}),
      ancestry: alreadySent?.ancestry,
    },
  );
  if (effectiveControl.state === "paused") {
    return {
      allowed: false,
      reason:
        effectiveControl.primaryBlockerKind === "workspace" ? "workspace_paused" : "session_paused",
      ...base,
    };
  }
  if (session.activeTurnId !== input.turnId) {
    return { allowed: false, reason: "active_turn_changed", ...base };
  }
  if (turn.executionGeneration !== input.executionGeneration) {
    return { allowed: false, reason: "generation_changed", ...base };
  }
  if (turn.activeAttemptId !== input.attemptId) {
    return { allowed: false, reason: "attempt_changed", ...base };
  }
  if (
    turn.accountId !== session.accountId ||
    turn.sessionId !== input.sessionId ||
    attempt.accountId !== session.accountId ||
    attempt.sessionId !== input.sessionId ||
    attempt.turnId !== input.turnId ||
    attempt.executionGeneration !== input.executionGeneration ||
    !["claimed", "running"].includes(attempt.state)
  ) {
    return { allowed: false, reason: "attempt_changed", ...base };
  }
  let authoritySnapshot;
  try {
    authoritySnapshot = assertSessionAuthoritySnapshot({
      attemptId: input.attemptId,
      authorityEpoch: attempt.authorityEpoch,
      authorityVisibility: attempt.authorityVisibility,
      authorityOwnerOrganizationMembershipId: attempt.authorityOwnerOrganizationMembershipId,
    });
  } catch {
    // The 0222 insert trigger keeps old writers rolling-safe, but no missing
    // or partial tuple may cross an accepted-attempt write fence.
    return { allowed: false, reason: "attempt_changed", ...base };
  }
  if (!sessionAuthoritySnapshotMatchesSession(authoritySnapshot, session)) {
    return { allowed: false, reason: "attempt_changed", ...base };
  }
  if (locks.pendingInterruptionId) {
    return { allowed: false, reason: "pending_control", ...base };
  }
  if (!["running", "requires_action"].includes(turn.status)) {
    return { allowed: false, reason: "turn_terminal", ...base };
  }
  return { allowed: true, workspace, session, turn, attempt };
}

/**
 * The read-only admission form of the turn-attempt fence, for transactions
 * that write neither a session event nor the session, cursor, turn or attempt
 * rows (Codemode submit, claim and execution start). It applies the same
 * checks under FOR SHARE on the session, turn and attempt rows and takes no
 * event-cursor lock. Every writer that could change what the checks read
 * (pause, turn end, attempt change, authority change) still waits for it, but
 * concurrent admissions of one session run in parallel instead of queueing on
 * the session row and cursor, which also kept event appends of that session
 * waiting behind the whole queue.
 */
export async function lockTurnAttemptAdmissionFenceTx(
  tx: Database,
  input: Omit<TurnAttemptWriteFenceInput, "sessionLock" | "rowProjection">,
): Promise<TurnAttemptAdmissionFenceResult> {
  return await lockTurnAttemptWriteFenceTx(tx, {
    ...input,
    sessionLock: "share",
    rowProjection: "event",
  });
}
