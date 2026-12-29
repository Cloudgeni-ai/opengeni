import { and, desc, eq, getTableColumns, gt, isNotNull, sql } from "drizzle-orm";
import * as schema from "../schema";
import { UUID_PATTERN } from "../column-values";
import {
  type Database,
  WorkspaceNotFoundError,
  rawRows,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import {
  type OrganizationComputeReachInput,
  type OrganizationComputeReachUpdate,
  normalizeOrganizationComputeReach,
} from "../rigs/rigs";
import {
  type EnrollmentExposure,
  type EnrollmentOs,
  type EnrollmentRecord,
  type EnrollmentStatus,
  mapEnrollment,
} from "./enrollment-rows";

// ---- enrollments ----------------------------------------------------------

// Register (or idempotently re-register) a machine. A re-enroll of the SAME
// (workspace, pubkey) is an UPSERT — it refreshes the consent/OS fields and, if
// the machine was previously revoked, re-activates it (status->active, revoked_at
// cleared) — never a duplicate machine row. Every conflict is a fresh
// re-enrollment and atomically advances credential_generation, invalidating every
// older bearer. The agent's ed25519 pubkey is the machine identity; the unique
// (workspace, pubkey) index is the conflict target.
export async function createEnrollment(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    pubkey: string;
    exposure?: EnrollmentExposure;
    hasDisplay?: boolean;
    allowScreenControl?: boolean;
    os?: EnrollmentOs;
    arch?: string;
  },
): Promise<EnrollmentRecord> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.enrollments)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          pubkey: input.pubkey,
          exposure: input.exposure ?? "whole-machine",
          hasDisplay: input.hasDisplay ?? false,
          allowScreenControl: input.allowScreenControl ?? false,
          os: input.os ?? "linux",
          arch: input.arch ?? "x86_64",
          status: "active",
        })
        .onConflictDoUpdate({
          target: [schema.enrollments.workspaceId, schema.enrollments.pubkey],
          targetWhere: sql`authority_scope = 'workspace'`,
          set: {
            exposure: input.exposure ?? "whole-machine",
            hasDisplay: input.hasDisplay ?? false,
            allowScreenControl: input.allowScreenControl ?? false,
            os: input.os ?? "linux",
            arch: input.arch ?? "x86_64",
            // A re-enroll re-activates a previously revoked machine.
            status: "active",
            revokedAt: null,
            credentialGeneration: sql`${schema.enrollments.credentialGeneration} + 1`,
            // A fresh enrollment credential is a new authority family. The old
            // process must not retain its live data-plane address.
            connectionInstanceId: null,
            connectionLeaseExpiresAt: null,
            updatedAt: new Date(),
          },
        })
        .returning();
      if (!row) {
        throw new Error("Failed to create enrollment");
      }
      return mapEnrollment(row);
    },
  );
}

/** One active machine as a member may see it, as the row source `value`. The
 * listing would return every machine this person can reach when the id is null,
 * so callers check the id first. */
function scopedEnrollment(
  access: { accountId: string; workspaceId: string },
  enrollmentId: string,
) {
  return sql`list_scoped_enrollments(
    ${access.accountId}::uuid, ${access.workspaceId}::uuid, ${enrollmentId}::uuid, 'active'
  ) value`;
}

export async function getEnrollment(
  db: Database,
  access: string | { accountId: string; workspaceId: string; subjectId: string },
  enrollmentId: string,
): Promise<EnrollmentRecord | null> {
  if (typeof access !== "string") {
    if (!UUID_PATTERN.test(enrollmentId)) return null;
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ value: EnrollmentRecord }>(
        scopedDb,
        sql`select value from ${scopedEnrollment(access, enrollmentId)}`,
      );
      return row?.value ?? null;
    });
  }
  const workspaceId = access;
  try {
    return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
      const [row] = await scopedDb
        .select()
        .from(schema.enrollments)
        .where(
          and(
            eq(schema.enrollments.workspaceId, workspaceId),
            eq(schema.enrollments.id, enrollmentId),
          ),
        )
        .limit(1);
      return row ? mapEnrollment(row) : null;
    });
  } catch (error) {
    // A signed credential can outlive its workspace. Treat that as an absent
    // enrollment, not an outage, without swallowing database/RLS failures.
    if (error instanceof WorkspaceNotFoundError && error.workspaceId === workspaceId) return null;
    throw error;
  }
}

function liveEnrollment(workspaceId: string, enrollmentId: string) {
  return and(
    eq(schema.enrollments.workspaceId, workspaceId),
    eq(schema.enrollments.id, enrollmentId),
    eq(schema.enrollments.status, "active"),
    isNotNull(schema.enrollments.connectionInstanceId),
    isNotNull(schema.enrollments.connectionLeaseExpiresAt),
    gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
  );
}

/** Read an enrollment only while its exact runner claim is live according to
 * PostgreSQL's clock. Callers receive capability + process identity from one
 * snapshot and never reinterpret lease time using an API host's wall clock. */
export async function getLiveEnrollmentConnection(
  db: Database,
  access: string | { accountId: string; workspaceId: string; subjectId: string },
  enrollmentId: string,
): Promise<EnrollmentRecord | null> {
  if (typeof access !== "string") {
    if (!UUID_PATTERN.test(enrollmentId)) return null;
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const [row] = await rawRows<{ value: EnrollmentRecord }>(
        scopedDb,
        sql`select value from ${scopedEnrollment(access, enrollmentId)}
        where nullif(value->>'connectionInstanceId', '') is not null
          and nullif(value->>'connectionLeaseExpiresAt', '')::timestamptz
            > clock_timestamp()`,
      );
      return row?.value ?? null;
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.enrollments)
      .where(liveEnrollment(workspaceId, enrollmentId))
      .limit(1);
    return row ? mapEnrollment(row) : null;
  });
}

/** The connection instance that holds a machine's live runner claim, or null when
 * none does; the liveness rule of {@link getLiveEnrollmentConnection}. */
export async function getLiveConnectionInstance(
  db: Database,
  workspaceId: string,
  enrollmentId: string,
): Promise<string | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select({ connectionInstanceId: schema.enrollments.connectionInstanceId })
      .from(schema.enrollments)
      .where(liveEnrollment(workspaceId, enrollmentId))
      .limit(1);
    return row?.connectionInstanceId ?? null;
  });
}

/** Revision-fenced workspace-operator update of one Connected Machine's optional
 * command resource policy. NULL remains unrestricted. The active-enrollment check,
 * CAS, mutation, and audit receipt share one RLS transaction. */
export async function updateEnrollmentOperationPolicy(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    subjectId?: string;
    expectedRevision: number;
    memoryMaxBytes: number | null;
    memoryHighBytes: number | null;
    cpuMaxMillicores?: number | null;
  },
): Promise<EnrollmentRecord | null> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = new Date();
      const [row] = await scopedDb
        .update(schema.enrollments)
        .set({
          operationMemoryMaxBytes: input.memoryMaxBytes,
          operationMemoryHighBytes: input.memoryHighBytes,
          ...(input.cpuMaxMillicores !== undefined
            ? { operationCpuMaxMillicores: input.cpuMaxMillicores }
            : {}),
          operationPolicyRevision: sql`${schema.enrollments.operationPolicyRevision} + 1`,
          operationPolicyUpdatedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.operationPolicyRevision, input.expectedRevision),
          ),
        )
        .returning();
      if (!row) return null;
      await scopedDb.insert(schema.auditEvents).values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId ?? null,
        action: "connected_machine.operation_policy.updated",
        targetType: "enrollment",
        targetId: input.enrollmentId,
        metadata: {
          revision: Number(row.operationPolicyRevision),
          memoryMaxBytes: row.operationMemoryMaxBytes,
          memoryHighBytes: row.operationMemoryHighBytes,
          cpuMaxMillicores: row.operationCpuMaxMillicores,
        },
      });
      return mapEnrollment(row);
    },
  );
}

/** Change where an organization machine works. The workspace it was connected
 * from always has it; chats and schedules in a workspace it no longer works
 * in fail at their next attach or attempt instead of using it. */
export async function updateOrganizationMachineReach(
  db: Database,
  enrollmentId: string,
  input: OrganizationComputeReachInput,
): Promise<OrganizationComputeReachUpdate> {
  const normalized = await normalizeOrganizationComputeReach(db, input);
  if (!normalized.ok)
    return { status: "unknown_workspaces", workspaceIds: normalized.workspaceIds };
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.homeWorkspaceId },
    async (scopedDb) => {
      const where = and(
        eq(schema.enrollments.accountId, input.accountId),
        eq(schema.enrollments.workspaceId, input.homeWorkspaceId),
        eq(schema.enrollments.id, enrollmentId),
        eq(schema.enrollments.kind, "machine"),
        eq(schema.enrollments.authorityScope, "organization"),
        eq(schema.enrollments.status, "active"),
      );
      const [before] = await scopedDb
        .select({
          allowedWorkspaceIds: schema.enrollments.allowedWorkspaceIds,
          allowPersonalWorkspaces: schema.enrollments.allowPersonalWorkspaces,
          allowManagedWorkspaces: schema.enrollments.allowManagedWorkspaces,
        })
        .from(schema.enrollments)
        .where(where)
        .for("update")
        .limit(1);
      if (!before) return { status: "not_found" };
      const [row] = await scopedDb
        .update(schema.enrollments)
        .set({
          allowedWorkspaceIds: normalized.allowedWorkspaceIds,
          allowPersonalWorkspaces: input.allowPersonalWorkspaces,
          ...(input.allowManagedWorkspaces !== undefined
            ? { allowManagedWorkspaces: input.allowManagedWorkspaces }
            : {}),
          updatedAt: new Date(),
        })
        .where(where)
        .returning();
      if (!row) return { status: "not_found" };
      await scopedDb.insert(schema.auditEvents).values({
        accountId: input.accountId,
        workspaceId: input.homeWorkspaceId,
        subjectId: input.subjectId,
        action: "connected_machine.reach.changed",
        targetType: "enrollment",
        targetId: enrollmentId,
        metadata: {
          from: before,
          to: {
            allowedWorkspaceIds: row.allowedWorkspaceIds,
            allowPersonalWorkspaces: row.allowPersonalWorkspaces,
            allowManagedWorkspaces: row.allowManagedWorkspaces,
          },
        },
      });
      return {
        status: "updated",
        reach: {
          homeWorkspaceId: row.workspaceId,
          allowedWorkspaceIds: row.allowedWorkspaceIds ?? null,
          allowPersonalWorkspaces: row.allowPersonalWorkspaces,
          allowManagedWorkspaces: row.allowManagedWorkspaces,
        },
      };
    },
  );
}

export type EnrollmentConnectionClaim = {
  claimed: boolean;
  connectionInstanceId: string | null;
  connectionGeneration: number;
  connectionLeaseExpiresAt: string | null;
};

export async function enrollmentConnectionClock(scopedDb: Database): Promise<Date> {
  const [row] = await rawRows<{ now: Date | string }>(
    scopedDb,
    sql`select clock_timestamp() as now`,
  );
  const now = row?.now instanceof Date ? row.now : row?.now ? new Date(row.now) : null;
  if (!now || !Number.isFinite(now.getTime())) {
    throw new Error("Failed to read the database clock for enrollment connection authority");
  }
  return now;
}

/**
 * Claims or renews one enrollment's exact live runner instance under the
 * enrollment-row lock. A second process holding the same valid bearer is denied
 * while the current runner heartbeats. Once the lease expires, a successor
 * advances the generation and receives a different NATS address; the old socket
 * can no longer receive operations even if its short-lived user JWT has not yet
 * expired.
 */
export async function claimEnrollmentConnection(
  db: Database,
  input: {
    workspaceId: string;
    enrollmentId: string;
    credentialGeneration: number;
    connectionInstanceId: string;
    leaseMs: number;
  },
): Promise<EnrollmentConnectionClaim> {
  if (!input.connectionInstanceId || input.connectionInstanceId.length > 128) {
    throw new Error("connection instance id must be 1-128 characters");
  }
  if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs < 1_000) {
    throw new Error("connection lease must be at least one second");
  }
  return await withWorkspaceRls(db, input.workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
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
    if (
      !row ||
      row.status !== "active" ||
      Number(row.credentialGeneration) !== input.credentialGeneration
    ) {
      return {
        claimed: false,
        connectionInstanceId: row?.connectionInstanceId ?? null,
        connectionGeneration: Number(row?.connectionGeneration ?? 0),
        connectionLeaseExpiresAt: row?.connectionLeaseExpiresAt?.toISOString() ?? null,
      };
    }

    // The database clock is the sole authority for connection leases. Different
    // API replicas may have slightly different wall clocks, but they all claim
    // and expire the enrollment row under this transaction's database time.
    const now = await enrollmentConnectionClock(scopedDb);
    const sameInstance = row.connectionInstanceId === input.connectionInstanceId;
    const existingLease = row.connectionLeaseExpiresAt;
    const claimAvailable =
      sameInstance ||
      row.connectionInstanceId === null ||
      existingLease === null ||
      existingLease.getTime() <= now.getTime();
    if (!claimAvailable) {
      const incumbentInstanceId = row.connectionInstanceId;
      if (!incumbentInstanceId) {
        throw new Error("Unavailable connection claim had no incumbent runner");
      }
      await scopedDb
        .update(schema.enrollments)
        .set({
          connectionDuplicateDeniedCount: sql`${schema.enrollments.connectionDuplicateDeniedCount} + 1`,
          connectionDuplicateDeniedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.credentialGeneration, input.credentialGeneration),
            eq(schema.enrollments.connectionInstanceId, incumbentInstanceId),
          ),
        );
      return {
        claimed: false,
        connectionInstanceId: row.connectionInstanceId,
        connectionGeneration: Number(row.connectionGeneration),
        connectionLeaseExpiresAt: existingLease?.toISOString() ?? null,
      };
    }

    const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
    const connectionGeneration = Number(row.connectionGeneration) + (sameInstance ? 0 : 1);
    const [updated] = await scopedDb
      .update(schema.enrollments)
      .set({
        connectionInstanceId: input.connectionInstanceId,
        connectionGeneration,
        connectionLeaseExpiresAt: leaseExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.enrollments.workspaceId, input.workspaceId),
          eq(schema.enrollments.id, input.enrollmentId),
          eq(schema.enrollments.status, "active"),
          eq(schema.enrollments.credentialGeneration, input.credentialGeneration),
        ),
      )
      .returning({ id: schema.enrollments.id });
    if (updated?.id !== input.enrollmentId) {
      throw new Error("Enrollment authority changed while row lock was held");
    }
    return {
      claimed: true,
      connectionInstanceId: input.connectionInstanceId,
      connectionGeneration,
      connectionLeaseExpiresAt: leaseExpiresAt.toISOString(),
    };
  });
}

/** The renewal itself, for a statement of its own or as part of a larger one
 * (`recordQuietMachineReport`). It resolves the database clock once in the
 * UPDATE, rather than a separate network exchange, and returns the exact runner's
 * accepted metadata so the heartbeat does not need an enrollment read before or
 * after it. */
export function enrollmentRenewal(
  scopedDb: Database,
  input: {
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    leaseMs: number;
  },
) {
  const heartbeatClock = scopedDb
    .$with("heartbeat_clock", { now: sql<Date>`clock_timestamp()`.as("now") })
    .as(sql`select clock_timestamp() as now`);
  const heartbeatNow = sql`${heartbeatClock.now}`;
  const renewal = (statement: Pick<Database, "update">) =>
    statement
      .update(schema.enrollments)
      .set({
        connectionLeaseExpiresAt: sql`${heartbeatNow} + ${input.leaseMs} * interval '1 millisecond'`,
        lastSeenAt: heartbeatNow,
        wentOfflineAt: null,
        wentOfflineReason: null,
        updatedAt: heartbeatNow,
      })
      .from(heartbeatClock)
      .where(
        and(
          eq(schema.enrollments.workspaceId, input.workspaceId),
          eq(schema.enrollments.id, input.enrollmentId),
          eq(schema.enrollments.status, "active"),
          eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
        ),
      )
      .returning(getTableColumns(schema.enrollments));
  return { heartbeatClock, renewal };
}

/** Renew only the exact active runner. Stale heartbeats never extend or steal a
 * successor's lease. */
export async function renewEnrollmentConnection(
  db: Database,
  input: {
    accountId?: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    leaseMs: number;
  },
): Promise<{ renewed: boolean; enrollment: EnrollmentRecord | null }> {
  const renew = async (scopedDb: Database) => {
    const { heartbeatClock, renewal } = enrollmentRenewal(scopedDb, input);
    const [row] = await renewal(scopedDb.with(heartbeatClock));
    return { renewed: row !== undefined, enrollment: row ? mapEnrollment(row) : null };
  };
  return input.accountId !== undefined
    ? await withRlsContext(
        db,
        { accountId: input.accountId, workspaceId: input.workspaceId },
        renew,
      )
    : await withWorkspaceRls(db, input.workspaceId, renew);
}

/** Release only the exact active runner. A late goodbye from a fenced process is
 * ignored and cannot mark its successor offline. */
export async function releaseEnrollmentConnection(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    connectionInstanceId: string;
    reason: string;
  },
): Promise<{ released: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const now = await enrollmentConnectionClock(scopedDb);
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          connectionInstanceId: null,
          connectionLeaseExpiresAt: null,
          wentOfflineAt: now,
          wentOfflineReason: input.reason,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { released: rows.length === 1 };
    },
  );
}

// List a workspace's enrollments, newest first. `status` filters the lifecycle
// (omit for all; 'active' for the Machines dashboard's live list).
export async function listEnrollments(
  db: Database,
  access: string | { accountId: string; workspaceId: string; subjectId: string },
  options: { status?: EnrollmentStatus } = {},
): Promise<EnrollmentRecord[]> {
  if (typeof access !== "string") {
    return await withRlsContext(db, access, async (scopedDb) => {
      await setSubjectRlsContext(scopedDb, access.subjectId);
      const rows = await rawRows<{ value: EnrollmentRecord }>(
        scopedDb,
        sql`select value from list_scoped_enrollments(
          ${access.accountId}::uuid, ${access.workspaceId}::uuid, null,
          ${options.status ?? "active"}
        ) value`,
      );
      return rows.map((row) => row.value);
    });
  }
  const workspaceId = access;
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    // Machines only: a compute sandbox's enrollment is never a machine.
    const where = and(
      eq(schema.enrollments.workspaceId, workspaceId),
      eq(schema.enrollments.kind, "machine"),
      ...(options.status ? [eq(schema.enrollments.status, options.status)] : []),
    );
    const rows = await scopedDb
      .select()
      .from(schema.enrollments)
      .where(where)
      .orderBy(desc(schema.enrollments.createdAt));
    return rows.map(mapEnrollment);
  });
}
