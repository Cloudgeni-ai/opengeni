import type { SessionMcpApprovalPolicy } from "@opengeni/contracts";
import type { ProviderRefusal } from "@opengeni/contracts/provider-refusal";
import { and, eq, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import * as schema from "../schema";
import type { Database } from "../database";
import type { SessionTurnAttemptOutcome } from "./command-receipts";
import { SessionControlInvariantError } from "./errors";

export async function registerSessionTurnAttemptClaim(
  db: Database,
  input: {
    id: string;
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    temporalWorkflowId: string;
    temporalWorkflowRunId: string;
    temporalActivityId: string;
    verifiedControlRevision: number;
    authorityEpoch: number;
    authorityVisibility: "user_private" | "workspace_shared";
    authorityOwnerOrganizationMembershipId: string | null;
    personalResourceProtocolVersion: number;
    mcpApprovalPolicies: Record<string, SessionMcpApprovalPolicy>;
    connectorActionPolicies: schema.ConnectorActionPolicySnapshotEntry[];
  },
): Promise<typeof schema.sessionTurnAttempts.$inferSelect> {
  const authoritySnapshot = assertSessionAuthoritySnapshot({
    attemptId: input.id,
    authorityEpoch: input.authorityEpoch,
    authorityVisibility: input.authorityVisibility,
    authorityOwnerOrganizationMembershipId: input.authorityOwnerOrganizationMembershipId,
  });
  const [inserted] = await db
    .insert(schema.sessionTurnAttempts)
    .values({
      ...input,
      ...authoritySnapshot,
      state: "claimed",
    })
    // Only an idempotent replay of this exact preallocated attempt ID may
    // enter the comparison path below. A collision on live-session, live-turn,
    // or Temporal dispatch ownership is a distinct invariant violation and
    // must not be disguised as an attempt-ID conflict.
    .onConflictDoNothing({ target: schema.sessionTurnAttempts.id })
    .returning();
  if (inserted) return inserted;
  const [existing] = await db
    .select()
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
        eq(schema.sessionTurnAttempts.id, input.id),
      ),
    )
    .for("update")
    .limit(1);
  const existingAuthoritySnapshot = existing
    ? assertSessionAuthoritySnapshot({
        attemptId: existing.id,
        authorityEpoch: existing.authorityEpoch,
        authorityVisibility: existing.authorityVisibility,
        authorityOwnerOrganizationMembershipId: existing.authorityOwnerOrganizationMembershipId,
      })
    : null;
  if (
    !existing ||
    existing.accountId !== input.accountId ||
    existing.sessionId !== input.sessionId ||
    existing.turnId !== input.turnId ||
    existing.executionGeneration !== input.executionGeneration ||
    !existingAuthoritySnapshot ||
    !sessionAuthoritySnapshotsEqual(existingAuthoritySnapshot, authoritySnapshot) ||
    existing.temporalWorkflowId !== input.temporalWorkflowId ||
    existing.temporalWorkflowRunId !== input.temporalWorkflowRunId ||
    existing.temporalActivityId !== input.temporalActivityId ||
    existing.personalResourceProtocolVersion !== input.personalResourceProtocolVersion ||
    // JSONB changes object key order; compare the immutable snapshot by value
    // so exact-attempt reentry remains idempotent after a database round trip.
    !isDeepStrictEqual(existing.connectorActionPolicies, input.connectorActionPolicies) ||
    existing.state === "closed"
  ) {
    throw new SessionControlInvariantError(
      `Attempt ${input.id} conflicts with a different or closed ownership chain`,
    );
  }
  return existing;
}

export type SessionAuthoritySnapshot = {
  authorityEpoch: number;
  authorityVisibility: "user_private" | "workspace_shared";
  authorityOwnerOrganizationMembershipId: string | null;
};

/**
 * Validate the complete accepted-attempt authority tuple. Missing or partial
 * values are not legacy defaults: current claim writers must provide the
 * exact locked session authority explicitly.
 */
export function assertSessionAuthoritySnapshot(input: {
  attemptId?: string;
  authorityEpoch: unknown;
  authorityVisibility: unknown;
  authorityOwnerOrganizationMembershipId: unknown;
}): SessionAuthoritySnapshot {
  const valid =
    Number.isSafeInteger(input.authorityEpoch) &&
    (input.authorityEpoch as number) > 0 &&
    (input.authorityVisibility === "user_private" ||
      input.authorityVisibility === "workspace_shared") &&
    ((input.authorityVisibility === "user_private" &&
      typeof input.authorityOwnerOrganizationMembershipId === "string") ||
      (input.authorityVisibility === "workspace_shared" &&
        (input.authorityOwnerOrganizationMembershipId === null ||
          typeof input.authorityOwnerOrganizationMembershipId === "string")));
  if (!valid) {
    throw new SessionControlInvariantError(
      `Attempt ${input.attemptId ?? "unknown"} has an invalid session authority snapshot`,
    );
  }
  return {
    authorityEpoch: input.authorityEpoch as number,
    authorityVisibility:
      input.authorityVisibility as SessionAuthoritySnapshot["authorityVisibility"],
    authorityOwnerOrganizationMembershipId: input.authorityOwnerOrganizationMembershipId as
      | string
      | null,
  };
}

export function sessionAuthoritySnapshotMatchesSession(
  snapshot: SessionAuthoritySnapshot,
  session: Pick<
    typeof schema.sessions.$inferSelect,
    "authorityEpoch" | "visibility" | "ownerOrganizationMembershipId"
  > & { executionAuthorityEpoch?: number },
): boolean {
  return (
    snapshot.authorityEpoch >= (session.executionAuthorityEpoch ?? session.authorityEpoch) &&
    snapshot.authorityEpoch <= session.authorityEpoch &&
    (snapshot.authorityVisibility === session.visibility ||
      (snapshot.authorityVisibility === "user_private" &&
        session.visibility === "workspace_shared" &&
        snapshot.authorityEpoch < session.authorityEpoch)) &&
    snapshot.authorityOwnerOrganizationMembershipId ===
      (session.ownerOrganizationMembershipId ?? null)
  );
}

export function sessionAuthoritySnapshotsEqual(
  left: Pick<
    SessionAuthoritySnapshot,
    "authorityEpoch" | "authorityVisibility" | "authorityOwnerOrganizationMembershipId"
  >,
  right: Pick<
    SessionAuthoritySnapshot,
    "authorityEpoch" | "authorityVisibility" | "authorityOwnerOrganizationMembershipId"
  >,
): boolean {
  return (
    left.authorityEpoch === right.authorityEpoch &&
    left.authorityVisibility === right.authorityVisibility &&
    left.authorityOwnerOrganizationMembershipId === right.authorityOwnerOrganizationMembershipId
  );
}

/**
 * Close the exact first-class owner while the caller still holds the owning
 * session/turn locks. Every path that clears `session_turns.active_attempt_id`
 * must call this in the same transaction; otherwise a later claim would either
 * collide with a zombie live owner or have to weaken the ownership fence.
 */
export async function closeSessionTurnAttemptInTransaction(
  db: Database,
  input: {
    id: string;
    accountId: string;
    workspaceId: string;
    sessionId: string;
    turnId: string;
    executionGeneration: number;
    outcome: SessionTurnAttemptOutcome;
    closedAt?: Date;
    providerRefusal?: ProviderRefusal;
  },
): Promise<{ action: "closed" | "already_closed" }> {
  const [attempt] = await db
    .select()
    .from(schema.sessionTurnAttempts)
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
        eq(schema.sessionTurnAttempts.id, input.id),
      ),
    )
    .for("update")
    .limit(1);
  if (
    !attempt ||
    attempt.accountId !== input.accountId ||
    attempt.sessionId !== input.sessionId ||
    attempt.turnId !== input.turnId ||
    attempt.executionGeneration !== input.executionGeneration
  ) {
    throw new SessionControlInvariantError(
      `Attempt ${input.id} does not own the expected session turn generation`,
    );
  }
  if (attempt.state === "closed") {
    if (attempt.outcome !== input.outcome) {
      throw new SessionControlInvariantError(
        `Attempt ${input.id} is already closed as ${attempt.outcome ?? "unknown"}`,
      );
    }
    return { action: "already_closed" };
  }
  if (attempt.state !== "claimed" && attempt.state !== "running") {
    throw new SessionControlInvariantError(
      `Attempt ${input.id} has invalid live state ${attempt.state}`,
    );
  }
  const now = input.closedAt ?? new Date();
  const [closed] = await db
    .update(schema.sessionTurnAttempts)
    .set({
      state: "closed",
      outcome: input.outcome,
      workerId: null,
      leaseId: null,
      leaseExpiresAt: null,
      closedAt: now,
      updatedAt: now,
      ...(input.providerRefusal ? { providerRefusal: input.providerRefusal } : {}),
    })
    .where(
      and(
        eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
        eq(schema.sessionTurnAttempts.id, input.id),
        sql`${schema.sessionTurnAttempts.state} in ('claimed', 'running')`,
      ),
    )
    .returning({ id: schema.sessionTurnAttempts.id });
  if (!closed) {
    throw new SessionControlInvariantError(`Attempt ${input.id} changed while locked`);
  }
  return { action: "closed" };
}
