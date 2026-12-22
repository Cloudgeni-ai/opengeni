import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withSessionActivityRlsContext } from "../database";
import type { ConnectedMachineBackgroundCommandClaimRow } from "./connected-claims";
import type { SessionCommandIdentity } from "./identity";

export type ConnectedCommandOutputReceipt = { exitSeq: string; attachGeneration: string };

export type ConnectedCommandOutputIdentity = SessionCommandIdentity & {
  controlWorkspaceId: string;
  enrollmentId: string;
  connectionInstanceId: string;
  opId: string;
};

export type ConnectedCommandOutputClaim = ConnectedCommandOutputIdentity & {
  claimId: string;
  reconcileAttempts: number;
  receipt: ConnectedCommandOutputReceipt | null;
};

function connectedOutputIdentityWhere(input: ConnectedCommandOutputIdentity) {
  const command = schema.sessionBackgroundCommands;
  return and(
    eq(command.id, input.commandId),
    eq(command.accountId, input.accountId),
    eq(command.workspaceId, input.workspaceId),
    eq(command.sessionId, input.sessionId),
    eq(command.provider, "connected_machine"),
    eq(command.state, "exited"),
    eq(command.controlWorkspaceId, input.controlWorkspaceId),
    eq(command.enrollmentId, input.enrollmentId),
    eq(command.connectionInstanceId, input.connectionInstanceId),
    eq(command.opId, input.opId),
  );
}

/** How long a claim on a command's reconciliation lasts before another owner
 * may take it over: the reconciler's, and the collection claim of an
 * inventory answer that stores a command's output. */
export const CONNECTED_COMMAND_CLAIM_TTL_MS = 5 * 60_000;

/*
 * Output custody bookkeeping (consumption receipt, collection claim, release
 * and retry settlement) changes only the exact exited command row. It appends
 * no event, reads no session or control state, and never runs on a `running`
 * row, which is the only state Pause/Stop cancellation touches. So it locks
 * just that row, like the reconciliation proof and defer writers below, and
 * does not take the session event-write prefix (workspace-control share,
 * session NO KEY UPDATE, cursor FOR UPDATE). A transaction that holds one row
 * lock and requests no other cannot close a deadlock cycle; every prefix
 * holder that touches the same row locks it FOR UPDATE after its prefix. The
 * sweep retries this bookkeeping for every unreleased output, so the prefix
 * made it queue behind, and block, the session's own event appends.
 */

/** Record full output custody only after the caller's verified, awaited capture.
 * Terminal observation is insufficient. The persisted receipt is the retry
 * obligation even when the capturing worker disappears before publishing ACK. */
export async function recordConnectedCommandOutputConsumption(
  db: Database,
  input: ConnectedCommandOutputIdentity & {
    receipt: ConnectedCommandOutputReceipt;
    exitCode: number;
  },
): Promise<void> {
  for (const value of [input.receipt.exitSeq, input.receipt.attachGeneration]) {
    if (!/^[1-9][0-9]{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n)
      throw new Error("Connected command output receipt has an invalid frontier");
  }
  await withSessionActivityRlsContext(db, input, async (tx) => {
    const command = schema.sessionBackgroundCommands;
    const [current] = await tx
      .select()
      .from(command)
      .where(connectedOutputIdentityWhere(input))
      .for("update")
      .limit(1);
    if (!current || current.exitCode !== input.exitCode || current.outputUnavailableAt !== null)
      throw new Error("Connected command output receipt disagrees with its exact terminal owner");
    if (current.outputExitSeq !== null) {
      if (current.outputExitSeq !== input.receipt.exitSeq)
        throw new Error("Connected command output retry changed its durable exit frontier");
      return;
    }
    await tx
      .update(command)
      .set({
        outputExitSeq: input.receipt.exitSeq,
        outputAttachGeneration: input.receipt.attachGeneration,
        outputConsumedAt: new Date(),
        reconcileAfter: new Date(),
        updatedAt: new Date(),
      })
      .where(connectedOutputIdentityWhere(input));
  });
}

/** A separate terminal-only inventory keeps rolling old workers from receiving
 * unfamiliar states and never borrows the mutable enrollment's current route. */
export async function claimConnectedCommandOutputReleases(
  db: Database,
  input: { claimId: string; limit: number; claimTtlMs: number; dueBefore?: Date },
): Promise<ConnectedCommandOutputClaim[]> {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100 ||
    !Number.isSafeInteger(input.claimTtlMs) ||
    input.claimTtlMs < 0 ||
    input.claimTtlMs > 3_600_000
  )
    throw new Error("Connected command output claim bounds are invalid");
  const rows = await db.execute<
    ConnectedMachineBackgroundCommandClaimRow & {
      outputExitSeq: string | null;
      outputAttachGeneration: string | null;
    }
  >(sql`
    select account_id as "accountId", workspace_id as "workspaceId", session_id as "sessionId",
      command_id as "commandId", claim_id as "claimId", command_state as "commandState",
      control_workspace_id as "controlWorkspaceId", enrollment_id as "enrollmentId",
      connection_instance_id as "connectionInstanceId", op_id as "opId",
      reconcile_attempts as "reconcileAttempts", output_exit_seq as "outputExitSeq",
      output_attach_generation as "outputAttachGeneration"
    from opengeni_private.claim_connected_command_output_releases(
      ${input.claimId}::uuid, ${input.limit}::integer, ${input.claimTtlMs}::bigint,
      ${(input.dueBefore ?? new Date()).toISOString()}::timestamptz
    )
  `);
  return rows.map(
    (
      row: ConnectedMachineBackgroundCommandClaimRow & {
        outputExitSeq: string | null;
        outputAttachGeneration: string | null;
      },
    ) => {
      if (row.commandState !== "exited") throw new Error("Output release claim is not terminal");
      return {
        commandId: row.commandId,
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sessionId: row.sessionId,
        claimId: row.claimId,
        controlWorkspaceId: row.controlWorkspaceId,
        enrollmentId: row.enrollmentId,
        connectionInstanceId: row.connectionInstanceId,
        opId: row.opId,
        reconcileAttempts: Number(row.reconcileAttempts),
        receipt:
          row.outputExitSeq !== null && row.outputAttachGeneration !== null
            ? { exitSeq: row.outputExitSeq, attachGeneration: row.outputAttachGeneration }
            : null,
      };
    },
  );
}

/** Claim an exited command's output that was never stored, so exactly one
 * owner collects it: the answer to its runner's operation inventory, which
 * collects it while the runner is talking. Only an open, unconsumed output
 * nobody holds (or whose claim expired) is taken. Returns whether this caller
 * now holds it. */
export async function claimConnectedCommandOutputCollection(
  db: Database,
  input: ConnectedCommandOutputIdentity & { claimId: string },
): Promise<boolean> {
  return await withSessionActivityRlsContext(db, input, async (tx) => {
    const command = schema.sessionBackgroundCommands;
    const rows = await tx
      .update(command)
      .set({
        reconcileClaimId: input.claimId,
        reconcileClaimedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          connectedOutputIdentityWhere(input),
          sql`${command.outputConsumedAt} is null and ${command.outputExitSeq} is null`,
          sql`${command.outputReleaseObservedAt} is null and ${command.outputUnavailableAt} is null`,
          sql`(${command.reconcileClaimId} is null or ${command.reconcileClaimedAt} <= now() - make_interval(secs => ${CONNECTED_COMMAND_CLAIM_TTL_MS / 1000}))`,
        ),
      )
      .returning({ id: command.id });
    return rows.length === 1;
  });
}

/** Give up a collection claim that did not finish: the output stays open for
 * the runner's next inventory. */
export async function returnConnectedCommandOutputCollection(
  db: Database,
  input: ConnectedCommandOutputIdentity & { claimId: string },
): Promise<void> {
  await withSessionActivityRlsContext(db, input, async (tx) => {
    const command = schema.sessionBackgroundCommands;
    await tx
      .update(command)
      .set({ reconcileClaimId: null, reconcileClaimedAt: null, updatedAt: new Date() })
      .where(and(connectedOutputIdentityWhere(input), eq(command.reconcileClaimId, input.claimId)));
  });
}

/** Record a release of exactly the stored exit frontier: one the runner
 * confirmed in its answer (`OpRelease`), or one its operation inventory
 * answer told it to make. It settles the release obligation, whoever holds
 * its claim, and drops that claim. Returns whether this call recorded it;
 * false when it was already recorded, or the row is not that exact consumed
 * output. */
export async function recordConnectedCommandOutputRelease(
  db: Database,
  input: ConnectedCommandOutputIdentity & { exitSeq: string },
): Promise<boolean> {
  return await withSessionActivityRlsContext(db, input, async (tx) => {
    const command = schema.sessionBackgroundCommands;
    const rows = await tx
      .update(command)
      .set({
        outputReleaseObservedAt: new Date(),
        lastReconcileOutcome: "output_released",
        reconcileClaimId: null,
        reconcileClaimedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          connectedOutputIdentityWhere(input),
          eq(command.outputExitSeq, input.exitSeq),
          sql`${command.outputConsumedAt} is not null`,
          sql`${command.outputReleaseObservedAt} is null and ${command.outputUnavailableAt} is null`,
        ),
      )
      .returning({ id: command.id });
    return rows.length === 1;
  });
}

/** When output that was never captured stops being retried: see
 * `settleConnectedCommandOutputRetry`. */
export type ConnectedCommandOutputExpiry = {
  afterRunnerSeenMs: number;
  runnerSeenMarginMs: number;
  abandonAfterMs: number;
};

/** Publish success is only a retry milestone. Stop retrying only after an exact
 * native absence observation, or record pre-capture loss explicitly as missing
 * output. Neither outcome is a model-completion acknowledgement.
 *
 * A retry may carry an `uncapturedOutputExpiry`. Output that was never
 * captured is then recorded unavailable, in the same update, instead of being
 * retried again when either:
 * - its command settled exited at least `afterRunnerSeenMs` ago, and its
 *   runner's enrollment was seen alive at least `runnerSeenMarginMs` after
 *   that. A live runner reports the completed operations it still retains,
 *   and that report collects them, so this one is no longer retained; or
 * - its command settled exited at least `abandonAfterMs` ago, whether or not
 *   the runner was seen since.
 * Such an obligation can no longer be met and would otherwise be swept
 * forever. Returns the recorded outcome, or null when this claim no longer
 * owns the row. */
export async function settleConnectedCommandOutputRetry(
  db: Database,
  input: {
    claim: ConnectedCommandOutputClaim;
    retryAfterMs: number;
    uncapturedOutputExpiry?: ConnectedCommandOutputExpiry;
  },
): Promise<"retry" | "unavailable" | null> {
  const expiry = input.uncapturedOutputExpiry;
  if (
    expiry &&
    [expiry.afterRunnerSeenMs, expiry.runnerSeenMarginMs, expiry.abandonAfterMs].some(
      (value) => !Number.isSafeInteger(value) || value < 0,
    )
  )
    throw new Error("Connected command output expiry is invalid");
  const outcome = await settleConnectedCommandOutputClaim(db, {
    claim: input.claim,
    outcome: "retry",
    retryAfterMs: input.retryAfterMs,
    ...(expiry ? { uncapturedOutputExpiry: expiry } : {}),
  });
  return outcome === null ? null : outcome === "unavailable" ? "unavailable" : "retry";
}

export async function settleConnectedCommandOutputReleaseClaim(
  db: Database,
  input: {
    claim: ConnectedCommandOutputClaim;
    outcome: "published" | "not_retained" | "unavailable" | "retry";
    retryAfterMs: number;
  },
): Promise<boolean> {
  return (await settleConnectedCommandOutputClaim(db, input)) !== null;
}

async function settleConnectedCommandOutputClaim(
  db: Database,
  input: {
    claim: ConnectedCommandOutputClaim;
    outcome: "published" | "not_retained" | "unavailable" | "retry";
    retryAfterMs: number;
    uncapturedOutputExpiry?: ConnectedCommandOutputExpiry;
  },
): Promise<"published" | "not_retained" | "unavailable" | "retry" | null> {
  if (!Number.isSafeInteger(input.retryAfterMs) || input.retryAfterMs < 0)
    throw new Error("Connected command output retry delay is invalid");
  const released = input.outcome === "not_retained";
  return await withSessionActivityRlsContext(db, input.claim, async (tx) => {
    const command = schema.sessionBackgroundCommands;
    const retryAt = new Date(Date.now() + input.retryAfterMs);
    // Evaluated on the row being updated, against the database clock. The
    // runner's enrollment is read without a lock; one this context cannot
    // see only leaves the longer abandonment bound.
    const expiry = input.outcome === "retry" ? input.uncapturedOutputExpiry : undefined;
    const enrollment = schema.enrollments;
    const expired = expiry
      ? sql`(${command.outputConsumedAt} is null and ${command.settledAt} is not null and (
          ${command.settledAt} <= now() - make_interval(secs => ${expiry.abandonAfterMs / 1000})
          or (${command.settledAt} <= now() - make_interval(secs => ${expiry.afterRunnerSeenMs / 1000})
            and exists (
              select 1 from ${enrollment}
              where ${enrollment.workspaceId} = ${command.controlWorkspaceId}
                and ${enrollment.id} = ${command.enrollmentId}
                and ${enrollment.lastSeenAt} >= ${command.settledAt}
                  + make_interval(secs => ${expiry.runnerSeenMarginMs / 1000})))))`
      : null;
    const rows = await tx
      .update(command)
      .set({
        ...(released ? { outputReleaseObservedAt: new Date() } : {}),
        ...(input.outcome === "unavailable" ? { outputUnavailableAt: new Date() } : {}),
        ...(expired ? { outputUnavailableAt: sql`case when ${expired} then now() end` } : {}),
        reconcileAfter: expired
          ? sql`case when ${expired} then now() else ${retryAt.toISOString()}::timestamptz end`
          : retryAt,
        reconcileClaimId: null,
        reconcileClaimedAt: null,
        lastReconcileOutcome: expired
          ? sql`case when ${expired} then 'output_unavailable' else 'output_retry' end`
          : released
            ? "output_released"
            : input.outcome === "published"
              ? "output_ack_published"
              : input.outcome === "unavailable"
                ? "output_unavailable"
                : "output_retry",
        updatedAt: new Date(),
      })
      .where(
        and(
          connectedOutputIdentityWhere(input.claim),
          eq(command.reconcileClaimId, input.claim.claimId),
          sql`${command.outputReleaseObservedAt} is null and ${command.outputUnavailableAt} is null`,
          ...(input.outcome === "unavailable"
            ? [sql`${command.outputConsumedAt} is null`]
            : input.outcome !== "retry"
              ? [sql`${command.outputConsumedAt} is not null`]
              : []),
        ),
      )
      .returning({
        id: command.id,
        unavailable: sql<boolean>`${command.outputUnavailableAt} is not null`,
      });
    if (rows.length !== 1) return null;
    return input.outcome === "retry" && rows[0]!.unavailable ? "unavailable" : input.outcome;
  });
}

export function commandPreview(value: string): string {
  if (value.length <= 512) return value;
  let preview = value.slice(0, 511);
  // Do not split a UTF-16 surrogate pair at the preview boundary.
  if (/[\uD800-\uDBFF]$/.test(preview)) preview = preview.slice(0, -1);
  return `${preview}…`;
}

/** Reconciliation outcomes under which the retained process cannot currently be
 * observed. This is a read projection and a probe-backoff hint only; it is never
 * containment policy or exit proof. */
export const UNOBSERVABLE_RETAINED_PROCESS_OUTCOMES = [
  "process_observation_unavailable",
  "quarantined_process_observation_unavailable",
  "provider_binding_missing",
  "quarantined_provider_binding_missing",
  "provider_binding_mismatch",
  "quarantined_provider_binding_mismatch",
] as const;
