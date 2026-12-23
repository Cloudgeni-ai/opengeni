import { and, asc, eq, or, sql } from "drizzle-orm";
import { createHash, randomUUID } from "node:crypto";
import * as schema from "../schema";
import { type Database, rawRows, withRlsContext, withSessionActivityRlsContext } from "../database";
import { othersPrivateSlackChatSql } from "../sessions/private-slack";
import { anyOf } from "../sql-arrays";

export type MachineRemovalOutcome = (typeof schema.machineRemovalOperationOutcomeValues)[number];

export type MachineRemovalBlockCode =
  | "active_route"
  | "active_commands"
  | "machine_home"
  | "active_lease"
  | "recovery_pending"
  | "not_selfhosted";

export type MachineRemovalResult = {
  enrollmentId: string;
  outcome: MachineRemovalOutcome;
  removed: boolean;
  machineName: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  code: MachineRemovalBlockCode | null;
  message: string;
  action: string;
  dependentSessions: Array<{ id: string; title: string | null }>;
};

export class MachineRemovalIdempotencyError extends Error {
  override readonly name = "MachineRemovalIdempotencyError";
}

export class MachineRemovalRevisionConflictError extends Error {
  override readonly name = "MachineRemovalRevisionConflictError";

  constructor(
    message: string,
    readonly currentUpdatedAt: string,
  ) {
    super(message);
  }
}

function machineRemovalFingerprint(enrollmentId: string, expectedUpdatedAt?: string): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        enrollmentId,
        expectedUpdatedAt: expectedUpdatedAt ?? null,
      }),
    )
    .digest("hex");
}

function machineRemovalResultFromStored(value: unknown): MachineRemovalResult {
  if (!value || typeof value !== "object") {
    throw new Error("Invalid stored machine removal result");
  }
  const result = value as Partial<MachineRemovalResult>;
  const dependentSessions = result.dependentSessions ?? [];
  if (
    typeof result.enrollmentId !== "string" ||
    (result.outcome !== "removed" &&
      result.outcome !== "already_removed" &&
      result.outcome !== "blocked") ||
    typeof result.removed !== "boolean" ||
    (result.machineName !== null && typeof result.machineName !== "string") ||
    (result.lastSeenAt !== null && typeof result.lastSeenAt !== "string") ||
    (result.revokedAt !== null && typeof result.revokedAt !== "string") ||
    (result.code !== null &&
      result.code !== "active_route" &&
      result.code !== "active_commands" &&
      result.code !== "machine_home" &&
      result.code !== "active_lease" &&
      result.code !== "recovery_pending" &&
      result.code !== "not_selfhosted") ||
    typeof result.message !== "string" ||
    typeof result.action !== "string" ||
    !Array.isArray(dependentSessions) ||
    dependentSessions.some(
      (session) =>
        !session ||
        typeof session !== "object" ||
        typeof session.id !== "string" ||
        (session.title !== null && typeof session.title !== "string"),
    )
  ) {
    throw new Error("Invalid stored machine removal result");
  }
  return { ...(result as MachineRemovalResult), dependentSessions };
}

/** Every conversation using the machine, locked, in whichever workspace it is. */
async function lockMachineDependentSessions(
  db: Database,
  scope: { accountId: string; workspaceId: string },
  machineId: string,
) {
  return await rawRows<{
    sessionId: string;
    title: string | null;
    activeTurnId: string | null;
    sandboxBackend: string;
  }>(
    db,
    sql`
      select session_id as "sessionId", title,
        active_turn_id as "activeTurnId", sandbox_backend as "sandboxBackend"
      from list_scoped_machine_dependent_sessions(
        ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${machineId}::uuid
      )
    `,
  );
}

/**
 * Remove one connected-machine enrollment without deleting durable identity,
 * conversation, or audit evidence. Idle sessions using the machine are detached
 * to `none`; active work and recovery fences still block removal. The enrollment
 * row is the lifecycle truth: status -> revoked rejects future auth-callout/
 * heartbeat/reconnect attempts, while a fresh device-flow re-enrollment can
 * reactivate the same public-key identity with a new credential family.
 *
 * The operation key is scoped to the workspace and is receipt-backed. A retry
 * with the same key and request fingerprint replays the exact committed result;
 * a different fingerprint is rejected rather than risking an accidental replay
 * against a changed control-plane revision.
 */
export async function removeEnrollment(
  db: Database,
  input: MachineRemovalInput & {
    /** Where the caller asks from: an organization machine's workspace can be another one. */
    callerWorkspaceId?: string;
  },
): Promise<MachineRemovalResult | null> {
  const result = await removeEnrollmentWithReceipt(db, input);
  if (!result || result.dependentSessions.every((session) => session.title === null)) return result;
  const readable = await readableSessionIds(db, {
    accountId: input.accountId,
    workspaceId: input.callerWorkspaceId ?? input.workspaceId,
    subjectId: input.subjectId ?? null,
    sessionIds: result.dependentSessions.map((session) => session.id),
  });
  return {
    ...result,
    dependentSessions: result.dependentSessions.map((session) =>
      readable.has(session.id) ? session : { ...session, title: null },
    ),
  };
}

type MachineRemovalInput = {
  accountId: string;
  workspaceId: string;
  enrollmentId: string;
  operationKey: string;
  expectedUpdatedAt?: string;
  subjectId?: string | null;
  /** Who asked, when it isn't a person: "machine" for an uninstalling agent. */
  actor?: "machine";
};

/**
 * Removal detaches every chat that uses the machine, including other people's
 * private ones; the caller sees the titles of only the chats they can open.
 */
async function readableSessionIds(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    sessionIds: string[];
  },
): Promise<Set<string>> {
  const { accountId, workspaceId, subjectId } = input;
  return await withRlsContext(db, { accountId, workspaceId }, async (scopedDb) => {
    const rows = await scopedDb
      .select({ id: schema.sessions.id })
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.workspaceId, workspaceId),
          anyOf(schema.sessions.id, input.sessionIds),
          or(
            eq(schema.sessions.visibility, "workspace_shared"),
            subjectId === null ? undefined : eq(schema.sessions.ownerSubjectId, subjectId),
          ),
          sql`not ${othersPrivateSlackChatSql(
            {
              workspaceId: sql`${schema.sessions.workspaceId}`,
              rootSessionId: sql`${schema.sessions.rootSessionId}`,
            },
            { subjectId },
          )}`,
        ),
      );
    return new Set(rows.map((row) => row.id));
  });
}

async function removeEnrollmentWithReceipt(
  db: Database,
  input: MachineRemovalInput,
): Promise<MachineRemovalResult | null> {
  const operationKey = input.operationKey.trim();
  if (operationKey.length === 0 || operationKey.length > 200) {
    throw new Error("machine removal operation key must be 1-200 characters");
  }
  const actorMetadata = input.actor ? { actor: input.actor } : {};
  const requestFingerprint = machineRemovalFingerprint(input.enrollmentId, input.expectedUpdatedAt);
  return await withSessionActivityRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      // Serialize retries for one workspace/key before inspecting or inserting
      // the receipt. The enrollment lock below independently serializes removal
      // against re-enrollment, heartbeat auth, and route admission.
      await scopedDb.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`machine-removal:${input.workspaceId}:${operationKey}`}, 0))`,
      );
      const [existingOperation] = await scopedDb
        .select({
          fingerprint: schema.machineRemovalOperations.requestFingerprint,
          result: schema.machineRemovalOperations.result,
        })
        .from(schema.machineRemovalOperations)
        .where(
          and(
            eq(schema.machineRemovalOperations.workspaceId, input.workspaceId),
            eq(schema.machineRemovalOperations.operationKey, operationKey),
          ),
        )
        .for("update")
        .limit(1);
      if (existingOperation) {
        if (existingOperation.fingerprint !== requestFingerprint) {
          throw new MachineRemovalIdempotencyError(
            "machine removal idempotency key was already used with a different request",
          );
        }
        return machineRemovalResultFromStored(existingOperation.result);
      }

      // The conversations using the machine before the machine itself, in the
      // order setActiveSandbox and attempt claim take them. Nothing here is
      // decided on this read: they are read again under the enrollment lock.
      const [machineBeforeLock] = await scopedDb
        .select({ id: schema.sandboxes.id })
        .from(schema.sandboxes)
        .where(
          and(
            eq(schema.sandboxes.workspaceId, input.workspaceId),
            eq(schema.sandboxes.enrollmentId, input.enrollmentId),
            eq(schema.sandboxes.kind, "selfhosted"),
          ),
        )
        .orderBy(asc(schema.sandboxes.createdAt))
        .limit(1);
      if (machineBeforeLock) {
        await lockMachineDependentSessions(scopedDb, input, machineBeforeLock.id);
      }

      const [enrollment] = await scopedDb
        .select()
        .from(schema.enrollments)
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
          ),
        )
        .for("update")
        .limit(1);
      if (!enrollment) {
        return null;
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        !Number.isFinite(Date.parse(input.expectedUpdatedAt))
      ) {
        throw new Error("expectedUpdatedAt must be a valid timestamp");
      }
      if (
        input.expectedUpdatedAt !== undefined &&
        Date.parse(input.expectedUpdatedAt) !== enrollment.updatedAt.getTime()
      ) {
        throw new MachineRemovalRevisionConflictError(
          "machine changed since it was loaded; refresh the machine and retry",
          enrollment.updatedAt.toISOString(),
        );
      }

      const sandboxes = await scopedDb
        .select({
          id: schema.sandboxes.id,
          kind: schema.sandboxes.kind,
          name: schema.sandboxes.name,
        })
        .from(schema.sandboxes)
        .where(
          and(
            eq(schema.sandboxes.workspaceId, input.workspaceId),
            eq(schema.sandboxes.enrollmentId, input.enrollmentId),
          ),
        )
        .orderBy(asc(schema.sandboxes.createdAt))
        .for("share");
      const nonSelfhosted = sandboxes.find((sandbox) => sandbox.kind !== "selfhosted");
      const machine = sandboxes.find((sandbox) => sandbox.kind === "selfhosted") ?? null;
      const dependentSessions: Array<{ id: string; title: string | null }> = [];
      const baseResult = {
        enrollmentId: enrollment.id,
        machineName: machine?.name ?? null,
        lastSeenAt: enrollment.lastSeenAt?.toISOString() ?? null,
        revokedAt: enrollment.revokedAt?.toISOString() ?? null,
        dependentSessions,
      };

      if (nonSelfhosted) {
        const result: MachineRemovalResult = {
          ...baseResult,
          outcome: "blocked",
          removed: false,
          code: "not_selfhosted",
          message: "This enrollment is not a self-hosted machine and cannot be removed here.",
          action: "Use the sandbox's own lifecycle controls instead.",
        };
        await scopedDb.insert(schema.machineRemovalOperations).values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          enrollmentId: enrollment.id,
          operationKey,
          requestFingerprint,
          outcome: result.outcome,
          result,
        });
        await scopedDb.insert(schema.auditEvents).values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId ?? null,
          action: "connected_machine.removal_blocked",
          targetType: "enrollment",
          targetId: enrollment.id,
          metadata: { ...actorMetadata, code: result.code, message: result.message },
        });
        return result;
      }

      if (enrollment.status === "revoked") {
        const result: MachineRemovalResult = {
          ...baseResult,
          outcome: "already_removed",
          removed: false,
          code: null,
          message: "This machine was already removed. Its history remains available for audit.",
          action:
            "Enroll it again through a fresh human-approved device flow if it should reconnect.",
        };
        await scopedDb.insert(schema.machineRemovalOperations).values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          enrollmentId: enrollment.id,
          operationKey,
          requestFingerprint,
          outcome: result.outcome,
          result,
        });
        await scopedDb.insert(schema.auditEvents).values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId ?? null,
          action: "connected_machine.removal_replayed",
          targetType: "enrollment",
          targetId: enrollment.id,
          metadata: { ...actorMetadata, outcome: result.outcome },
        });
        return result;
      }

      if (machine) {
        const activePointers = await lockMachineDependentSessions(scopedDb, input, machine.id);
        dependentSessions.push(
          ...activePointers.map((pointer) => ({
            id: pointer.sessionId,
            title: pointer.title?.trim() || null,
          })),
        );

        // A conversation with a queued, paused or recovering turn is not work
        // running on the machine; only the machine's lease below proves that.
        // Such conversations are detached like idle ones: their next attempt
        // finds no machine route and uses their managed sandbox instead.
        // ("active_commands" remains a valid code in stored older results.)
        const waitingTurns = activePointers.filter((pointer) => pointer.activeTurnId !== null);

        const [lease] = await scopedDb
          .select({
            liveness: schema.sandboxLeases.liveness,
            refcount: schema.sandboxLeases.refcount,
            turnHolders: schema.sandboxLeases.turnHolders,
            viewerHolders: schema.sandboxLeases.viewerHolders,
            archiveCaptureId: schema.sandboxLeases.archiveCaptureId,
            rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
          })
          .from(schema.sandboxLeases)
          .where(
            and(
              eq(schema.sandboxLeases.workspaceId, input.workspaceId),
              eq(schema.sandboxLeases.sandboxGroupId, machine.id),
            ),
          )
          .for("update")
          .limit(1);
        if (
          lease &&
          (lease.liveness !== "cold" ||
            lease.refcount > 0 ||
            lease.turnHolders > 0 ||
            lease.viewerHolders > 0 ||
            lease.archiveCaptureId !== null ||
            lease.rotationRequestedAt !== null)
        ) {
          const code: MachineRemovalBlockCode =
            lease.turnHolders > 0 || lease.refcount > 0 || lease.viewerHolders > 0
              ? "active_lease"
              : lease.liveness === "warming" ||
                  lease.liveness === "draining" ||
                  lease.archiveCaptureId !== null ||
                  lease.rotationRequestedAt !== null
                ? "recovery_pending"
                : "active_lease";
          const result: MachineRemovalResult = {
            ...baseResult,
            outcome: "blocked",
            removed: false,
            code,
            message:
              code === "recovery_pending"
                ? "Machine has unreconciled recovery or archive work in progress."
                : "Machine still owns a live lease or active holder.",
            action:
              code === "recovery_pending"
                ? "Wait for recovery to settle, then refresh and retry."
                : "Stop or detach the active work, then retry removal.",
          };
          await scopedDb.insert(schema.machineRemovalOperations).values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            enrollmentId: enrollment.id,
            operationKey,
            requestFingerprint,
            outcome: result.outcome,
            result,
          });
          await scopedDb.insert(schema.auditEvents).values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId ?? null,
            action: "connected_machine.removal_blocked",
            targetType: "enrollment",
            targetId: enrollment.id,
            metadata: { ...actorMetadata, code: result.code, message: result.message },
          });
          return result;
        }

        // An idle conversation is not data living on the machine. Detach it
        // atomically and make a machine-primary session explicitly compute-less;
        // its durable messages/history remain intact. A managed sandbox can be
        // selected later without inventing a fake migration of machine files.
        const detached = await rawRows<{
          sessionId: string;
          title: string | null;
        }>(
          scopedDb,
          sql`
          select session_id as "sessionId", title
          from detach_scoped_machine_dependent_sessions(
            ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${machine.id}::uuid
          )
        `,
        );
        const dependentIds = new Set(dependentSessions.map((session) => session.id));
        for (const session of detached) {
          if (dependentIds.has(session.sessionId)) continue;
          dependentIds.add(session.sessionId);
          dependentSessions.push({
            id: session.sessionId,
            title: session.title?.trim() || null,
          });
        }
        if (detached.length > 0) {
          await scopedDb.insert(schema.auditEvents).values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId ?? null,
            action: "connected_machine.sessions_detached",
            targetType: "enrollment",
            targetId: enrollment.id,
            metadata: {
              ...actorMetadata,
              sessionIds: detached.map((session) => session.sessionId),
              // Turns that were waiting (queued, paused or recovering) when
              // the machine was detached from their conversations.
              waitingTurnIds: waitingTurns.map((pointer) => pointer.activeTurnId),
              replacementBackend: "none",
            },
          });
        }
      }

      const now = new Date();
      const [updated] = await scopedDb
        .update(schema.enrollments)
        .set({
          status: "revoked",
          revokedAt: now,
          generation: sql`${schema.enrollments.generation} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, enrollment.id),
            eq(schema.enrollments.status, "active"),
          ),
        )
        .returning();
      if (!updated) {
        throw new Error("machine enrollment changed while removal lock was held");
      }
      const result: MachineRemovalResult = {
        ...baseResult,
        outcome: "removed",
        removed: true,
        revokedAt: now.toISOString(),
        code: null,
        message: "Machine access was revoked. History was retained for audit.",
        action: "A fresh human-approved device-flow enrollment is required to reconnect.",
      };
      await scopedDb.insert(schema.machineRemovalOperations).values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        enrollmentId: enrollment.id,
        operationKey,
        requestFingerprint,
        outcome: result.outcome,
        result,
      });
      await scopedDb.insert(schema.auditEvents).values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId ?? null,
        action: "connected_machine.removed",
        targetType: "enrollment",
        targetId: enrollment.id,
        metadata: {
          ...actorMetadata,
          machineName: result.machineName,
          lastSeenAt: result.lastSeenAt,
          credentialGeneration: Number(updated.credentialGeneration),
        },
      });
      return result;
    },
  );
}

// Legacy revoke wrapper retained for uninstall callers and older API clients.
// The new admin/API surface calls removeEnrollment directly so it can expose
// blockers, idempotent receipts, and stale-revision diagnostics.
export async function revokeEnrollment(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
  },
): Promise<{ revoked: boolean }> {
  const result = await removeEnrollment(db, {
    ...input,
    operationKey: `legacy-revoke:${randomUUID()}`,
  });
  return { revoked: result?.removed === true };
}
