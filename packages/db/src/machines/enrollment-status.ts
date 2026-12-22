import { and, eq, gt, isNotNull, ne, or, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";

// Heartbeat liveness cursor: the agent reports it is alive. last_seen_at is read
// by the online/reconnecting/offline derivation in the Machines surface.
//
// A fresh heartbeat is also the definitive "the machine is alive NOW" signal, so
// it CLEARS any pending clean going-offline marker in the SAME update: a machine
// that said goodbye but is heartbeating again is not offline. went_offline_at /
// went_offline_reason go back to NULL alongside the last_seen bump (unconditional —
// this update always fires on a heartbeat, so a set marker never outlives the next
// heartbeat).
export async function touchEnrollmentLastSeen(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.enrollments)
        .set({
          lastSeenAt: new Date(),
          wentOfflineAt: null,
          wentOfflineReason: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
          ),
        );
    },
  );
}

// Record a CLEAN going-offline: the machine announced a typed GoingOffline
// (user-stop / self-update / host-shutdown). Stamps went_offline_at = now() +
// the typed reason so the liveness derivation reads the machine OFFLINE
// immediately (an un-cleared marker beats last_seen aging), for the dashboard AND
// for anything deciding whether to route work at it. Deliberately does NOT touch
// last_seen — a shutdown must not look "more recently alive". An unknown enrollment
// is a no-op (no row → no write).
export async function setEnrollmentWentOffline(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    reason: string;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.enrollments)
        .set({
          wentOfflineAt: new Date(),
          wentOfflineReason: input.reason,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
          ),
        );
    },
  );
}

/** An authenticated but expired bearer is diagnostic evidence, not live runner
 * authority. Never let an old credential or racing denial mark a healthy/newly
 * enrolled machine offline. Repeated denials do not repeatedly write the row. */
export async function recordEnrollmentExpiredCredentials(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    credentialGeneration: number;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      await scopedDb
        .update(schema.enrollments)
        .set({
          wentOfflineAt: new Date(),
          wentOfflineReason: "credentials_expired",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            eq(schema.enrollments.credentialGeneration, input.credentialGeneration),
            sql`(${schema.enrollments.connectionLeaseExpiresAt} IS NULL OR ${schema.enrollments.connectionLeaseExpiresAt} <= now())`,
            sql`(${schema.enrollments.lastSeenAt} IS NULL OR ${schema.enrollments.lastSeenAt} < now() - interval '20 seconds')`,
            sql`${schema.enrollments.wentOfflineReason} IS DISTINCT FROM 'credentials_expired'`,
          ),
        );
    },
  );
}

// Clear a pending clean going-offline marker: a reconnect Hello re-announced the
// machine, so the goodbye no longer holds. CHANGE-GUARDED (`went_offline_at IS NOT
// NULL`) so a steady-state Hello — the overwhelmingly common case — issues NO
// write and never churns; `cleared` reports whether a marker was actually present,
// which the ingestion path uses to decide whether a link.restored is warranted (a
// restored only pairs a prior lost).
export async function clearEnrollmentWentOffline(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    /** When present, only the exact still-live runner may clear the marker. */
    connectionInstanceId?: string;
  },
): Promise<{ cleared: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          wentOfflineAt: null,
          wentOfflineReason: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            isNotNull(schema.enrollments.wentOfflineAt),
            ...(input.connectionInstanceId
              ? [
                  eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
                  gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
                ]
              : []),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { cleared: rows.length > 0 };
    },
  );
}

// Live display cursor: the agent's connect Hello reports whether a display is
// present RIGHT NOW (a desktop framebuffer probes). Unlike `has_display` set once
// machine's life — a Mac that later grants Screen Recording, or a Linux box whose
// Xvfb starts after enrollment, flips false→true on its next Hello (and a display
// that goes away flips true→false).
//
// `desktopUnavailableReason` rides alongside: a machine can have a display it
// cannot CAPTURE (macOS Screen Recording / TCC not granted). In that case
// has_display is false BUT the reason is a human, actionable string, so the
// Machines dashboard can show "display: capture not granted" instead of a bare
// "headless". null means capture is permitted OR the machine is genuinely headless.
//
// CHANGE-GUARDED at the SQL layer: the write fires only when EITHER field differs
// from what the row already holds (`hasDisplay` via `ne`, the nullable reason via
// `IS DISTINCT FROM`), so a steady-state Hello updates zero rows and never churns.
// Returns whether a row was actually changed. Best-effort — the caller swallows
// failures so a display refresh never breaks the agent's connect.
export async function setEnrollmentDisplayState(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    hasDisplay: boolean;
    desktopUnavailableReason: string | null;
    /** Live snapshots update the desktop bit without rewriting release/update metadata. */
    runtimeDesktop?: boolean;
    /** Live macOS permission snapshot, merged into the runtime capabilities. */
    macPermissions?: EnrollmentMacPermissions;
    /** When present, fence the update to the exact still-live runner. */
    connectionInstanceId?: string;
  },
): Promise<{ updated: boolean }> {
  const runtime: Record<string, boolean> = {
    ...(input.runtimeDesktop !== undefined ? { desktop: input.runtimeDesktop } : {}),
    ...(input.macPermissions ? enrollmentMacPermissionCapabilities(input.macPermissions) : {}),
  };
  const runtimeJson = JSON.stringify(runtime);
  const mergeRuntime = Object.keys(runtime).length > 0;
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          hasDisplay: input.hasDisplay,
          desktopUnavailableReason: input.desktopUnavailableReason,
          ...(mergeRuntime
            ? {
                agentCapabilities: sql`coalesce(${schema.enrollments.agentCapabilities}, '{}'::jsonb)
                  || ${runtimeJson}::jsonb`,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            ...(input.connectionInstanceId
              ? [
                  eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
                  gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
                ]
              : []),
            // Only write on a CHANGE to EITHER field — an unchanged display state must
            // not churn a write on every reconnect Hello. `IS DISTINCT FROM` is the
            // null-safe inequality (a plain `ne` skips NULL rows).
            or(
              ne(schema.enrollments.hasDisplay, input.hasDisplay),
              sql`${schema.enrollments.desktopUnavailableReason} IS DISTINCT FROM ${input.desktopUnavailableReason}`,
              ...(mergeRuntime
                ? [
                    sql`not (coalesce(${schema.enrollments.agentCapabilities}, '{}'::jsonb) @> ${runtimeJson}::jsonb)`,
                  ]
                : []),
            ),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { updated: rows.length > 0 };
    },
  );
}

/** The three macOS desktop permissions a Mac agent reports. */
export type EnrollmentMacPermissions = {
  screenRecording: boolean;
  accessibility: boolean;
  inputMonitoring: boolean;
};

const MAC_PERMISSION_CAPABILITY_KEYS = {
  screenRecording: "macScreenRecording",
  accessibility: "macAccessibility",
  inputMonitoring: "macInputMonitoring",
} as const;

/** Runtime-capability keys under which a Mac's permission snapshot is stored. */
export function enrollmentMacPermissionCapabilities(
  permissions: EnrollmentMacPermissions,
): Record<string, boolean> {
  return {
    [MAC_PERMISSION_CAPABILITY_KEYS.screenRecording]: permissions.screenRecording,
    [MAC_PERMISSION_CAPABILITY_KEYS.accessibility]: permissions.accessibility,
    [MAC_PERMISSION_CAPABILITY_KEYS.inputMonitoring]: permissions.inputMonitoring,
  };
}

/** The stored Mac permission snapshot, or null when the agent never reported one. */
export function enrollmentMacPermissions(
  capabilities: Record<string, boolean> | null | undefined,
): EnrollmentMacPermissions | null {
  const read = (key: string) => capabilities?.[key];
  const screenRecording = read(MAC_PERMISSION_CAPABILITY_KEYS.screenRecording);
  const accessibility = read(MAC_PERMISSION_CAPABILITY_KEYS.accessibility);
  const inputMonitoring = read(MAC_PERMISSION_CAPABILITY_KEYS.inputMonitoring);
  if (
    typeof screenRecording !== "boolean" ||
    typeof accessibility !== "boolean" ||
    typeof inputMonitoring !== "boolean"
  ) {
    return null;
  }
  return { screenRecording, accessibility, inputMonitoring };
}

/**
 * Allow screen control on one active enrollment, in place: same id, scope,
 * owner and credential generation. The machine's next credential renewal (the
 * control plane requests one immediately when it is online) carries the
 * consent. Only the screen-control bit changes, and the change is audited with
 * the actor (a person or an agent attempt acting for one). `active` is false
 * when the enrollment is gone or no longer active.
 */
export async function allowEnrollmentScreenControl(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    subjectId: string | null;
    sessionId?: string | null;
    attemptId?: string | null;
  },
): Promise<{ updated: boolean; active: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const target = and(
        eq(schema.enrollments.workspaceId, input.workspaceId),
        eq(schema.enrollments.id, input.enrollmentId),
        eq(schema.enrollments.status, "active"),
      );
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({ allowScreenControl: true, updatedAt: new Date() })
        .where(and(target, eq(schema.enrollments.allowScreenControl, false)))
        .returning({ id: schema.enrollments.id });
      if (rows.length === 0) {
        const [current] = await scopedDb
          .select({ id: schema.enrollments.id })
          .from(schema.enrollments)
          .where(target)
          .limit(1);
        return { updated: false, active: current !== undefined };
      }
      await scopedDb.insert(schema.auditEvents).values({
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.subjectId,
        action: "connected_machine.screen_control.allowed",
        targetType: "enrollment",
        targetId: input.enrollmentId,
        metadata: {
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        },
      });
      return { updated: true, active: true };
    },
  );
}

// Live op-stream cursor: the agent's connect Hello advertises whether it supports
// the streaming exec transport. This is deliberately persisted separately from the
// server rollout flag so routing can require BOTH server enablement and the live
// runner capability; agents predating the op-stream engine remain false, so exec
// fails closed until they advertise the required transport.
//
// CHANGE-GUARDED at the SQL layer: the write fires only when `op_stream` differs
// from what the row already holds, so a steady-state Hello updates zero rows and
// never churns. Returns whether a row was actually changed. Best-effort — the
// caller swallows failures so capability refresh never breaks the agent's connect.
export async function setEnrollmentOpStreamState(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    enrollmentId: string;
    opStream: boolean;
    /** When present, fence the update to the exact still-live runner. */
    connectionInstanceId?: string;
  },
): Promise<{ updated: boolean }> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const rows = await scopedDb
        .update(schema.enrollments)
        .set({
          opStream: input.opStream,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.enrollments.workspaceId, input.workspaceId),
            eq(schema.enrollments.id, input.enrollmentId),
            eq(schema.enrollments.status, "active"),
            ...(input.connectionInstanceId
              ? [
                  eq(schema.enrollments.connectionInstanceId, input.connectionInstanceId),
                  gt(schema.enrollments.connectionLeaseExpiresAt, sql`clock_timestamp()`),
                ]
              : []),
            ne(schema.enrollments.opStream, input.opStream),
          ),
        )
        .returning({ id: schema.enrollments.id });
      return { updated: rows.length > 0 };
    },
  );
}
