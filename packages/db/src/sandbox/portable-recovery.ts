import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import * as schema from "../schema";
import { type Database, withRlsContext } from "../database";
import { withLosslessContentWriteVersion } from "../lossless-json";
import { canonicalSessionCommandHash } from "../session-control/command-receipts";
import { lockSessionEventWriteRows } from "../session-control/write-lock";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { transactionNow } from "../transaction-clock";
import {
  FRESH_WORKSPACE_RECOVERY_KEY,
  type FreshWorkspaceRecoveryMarker,
  lockSandboxLeaseAdmission,
  pendingFreshWorkspaceRecovery,
  providerLossRecord,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type { LeaseRow } from "./lease-types";
import {
  PORTABLE_PREFIX,
  PORTABLE_SELECTION,
  matchesPortableSource,
  portableCommand,
  portableCreateSettled,
  portableScope,
  portableSelectionId,
  requirePortable,
  supersedableFreshWorkspaceRecoveryTx,
  withoutFreshWorkspaceRecovery,
} from "./portable-selection";
import {
  providerLossEvidenceTx,
  recoveryTargetForSession,
  sandboxGroupMembersTx,
  withCompleteSandboxGroupScope,
} from "./recovery-evidence";
import {
  LATE_CAPTURE_DECISION_DELAY_MS,
  hasSandboxGroupAttemptActivityTx,
  recoveryGroupIdle,
} from "./recovery-state";

/** Operator-only preview. No storage or provider access. */
export async function previewPortableWorkspaceRecovery(db: Database, raw: unknown) {
  const input = portableScope.parse(raw);
  return withRlsContext(db, input, async (tx) => {
    const [session] = await tx
      .select()
      .from(schema.sessions)
      .where(
        and(
          eq(schema.sessions.accountId, input.accountId),
          eq(schema.sessions.workspaceId, input.workspaceId),
          eq(schema.sessions.id, input.sessionId),
        ),
      );
    if (!session) return null;
    const [row] = await tx.execute<LeaseRow>(
      sql`select * from sandbox_leases where workspace_id=${input.workspaceId} and sandbox_group_id=${session.sandboxGroupId}`,
    );
    if (!row) return null;
    return {
      target: recoveryTargetForSession(row, session),
      members: await sandboxGroupMembersTx(tx, session),
      loss: providerLossRecord(row.resume_state),
      selectedOperationId: portableSelectionId(row),
      /** A pending empty-workspace decision; only an automatic one can be
       * replaced, by naming it in supersedesFreshWorkspaceOperationId. */
      pendingFreshWorkspace: (() => {
        const marker = pendingFreshWorkspaceRecovery(row.resume_state);
        return marker
          ? { operationId: marker.operationId, source: marker.source ?? "automatic" }
          : null;
      })(),
      liveness: row.liveness,
    };
  });
}

export async function lockPortableGroup(
  tx: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupId: string },
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`organization-membership:${input.accountId}`},0))`,
  );
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`session-tenancy:${input.workspaceId}`},0))`,
  );
  await lockWorkspaceInferenceControl(tx, input.workspaceId, "update");
  const members = await sandboxGroupMembersTx(tx, input);
  const locks = await withCompleteSandboxGroupScope(tx, () =>
    lockSessionEventWriteRows(tx, {
      workspaceId: input.workspaceId,
      controlLock: "none",
      sessionIds: members.map((m) => m.id),
    }),
  );
  requirePortable(
    members.length > 0 &&
      locks.sessions.length === members.length &&
      locks.sessions.every(
        (s) => s.accountId === input.accountId && s.sandboxGroupId === input.sandboxGroupId,
      ),
  );
  await lockSandboxLeaseAdmission(tx, input.workspaceId, input.sandboxGroupId);
  return locks.sessions;
}

/** Direct database access is the operator boundary, not the subject string.
 * Neither action schedules work or changes a managed archive generation. */
export async function decidePortableWorkspaceRecovery(db: Database, raw: unknown) {
  const request = portableCommand.parse(raw);
  const scope = {
    accountId: request.accountId,
    workspaceId: request.workspaceId,
    sandboxGroupId: request.target.sandboxGroupId,
  };
  const requestHash = canonicalSessionCommandHash(request);
  const action =
    request.action === "select" ? PORTABLE_SELECTION : "sandbox.portable_copy.withdrawn";
  return withRlsContext(
    db,
    scope,
    async (tx) => {
      const sessions = await lockPortableGroup(tx, scope);
      const [existing] = await tx
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.id, request.operationId));
      if (existing) {
        requirePortable(
          existing.action === action &&
            existing.subjectId === request.subjectId &&
            existing.metadata.requestHash === requestHash &&
            existing.targetId === scope.sandboxGroupId,
        );
        return { operationId: request.operationId, outcome: "replayed" };
      }
      const session = sessions.find((s) => s.id === request.sessionId);
      const [row] = await tx.execute<LeaseRow>(
        sql`select * from sandbox_leases where workspace_id=${scope.workspaceId} and sandbox_group_id=${scope.sandboxGroupId} for update`,
      );
      requirePortable(
        session &&
          row &&
          row.liveness === "cold" &&
          !row.instance_id &&
          Number(row.refcount) === 0 &&
          row.provider_create_attempt?.instanceId !== null &&
          !row.archive_capture_id &&
          !row.reaper_hold_id &&
          canonicalSessionCommandHash(request.target) ===
            canonicalSessionCommandHash(recoveryTargetForSession(row, session)) &&
          canonicalSessionCommandHash(request.members) ===
            canonicalSessionCommandHash(await sandboxGroupMembersTx(tx, scope)) &&
          sessions.every((s) => !s.activeTurnId) &&
          (await recoveryGroupIdle(tx, row, session.id)) &&
          !(await hasSandboxGroupAttemptActivityTx(tx, { ...scope, idleGraceMs: 0 })),
      );
      const recovery = recoveryStateFromLeaseRow(row);
      const late = recovery.lateArchiveCapture;
      let superseded: FreshWorkspaceRecoveryMarker | null = null;
      if (request.action === "select") {
        // Selecting the copy replaces a pending automatic empty-workspace
        // decision in this transaction, before any empty box was published.
        // It must be named exactly, so a selection prepared before a newer
        // decision can never silently replace it.
        if (
          pendingFreshWorkspaceRecovery(row.resume_state) ||
          request.supersedesFreshWorkspaceOperationId !== undefined
        ) {
          superseded = await supersedableFreshWorkspaceRecoveryTx(tx, row);
          requirePortable(
            superseded && superseded.operationId === request.supersedesFreshWorkspaceOperationId,
          );
        }
        requirePortable(
          !row.resume_state?.opengeniHistoricalArchiveRecoveryId &&
            matchesPortableSource(superseded ? withoutFreshWorkspaceRecovery(row) : row, request) &&
            sessions.every(
              (s) =>
                s.sandboxBackend === "modal" &&
                (!s.activeSandboxId || s.activeSandboxId === scope.sandboxGroupId),
            ) &&
            (recovery.restore.status === "degraded" ||
              recovery.restore.status === "unrecoverable" ||
              recovery.restore.status === "pending") &&
            (await providerLossEvidenceTx(tx, row, recovery)) &&
            portableCreateSettled(row, request),
        );
        const rawRecovery = row.resume_state?.opengeniRecovery as
          | Record<string, unknown>
          | undefined;
        requirePortable(rawRecovery?.lateArchiveCapture == null || late);
        if (late)
          requirePortable(
            z.iso.datetime().safeParse(late.recordedAt).success &&
              z.uuid().safeParse(late.captureId).success &&
              z.uuid().safeParse(late.providerRequestId).success &&
              late.sourceLeaseId === request.source.leaseId &&
              late.sourceLeaseEpoch === request.source.leaseEpoch &&
              late.sourceInstanceId === request.source.instanceId &&
              late.sourceWorkspaceGeneration === request.source.workspaceGeneration &&
              (await transactionNow(tx)).getTime() >=
                Date.parse(late.recordedAt) + LATE_CAPTURE_DECISION_DELAY_MS,
          );
      } else requirePortable(portableSelectionId(row) === request.selectedOperationId);
      await tx.insert(schema.auditEvents).values(
        withLosslessContentWriteVersion(
          {
            id: request.operationId,
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            subjectId: request.subjectId,
            action,
            targetType: "sandbox_group",
            targetId: scope.sandboxGroupId,
            metadata: {
              version: 1,
              requestHash,
              request,
              loss: providerLossRecord(row.resume_state),
              prior: recovery.archive.current,
              ...(late && request.action === "select" ? { retiredLate: late } : {}),
              ...(superseded ? { supersededFreshWorkspaceRecovery: superseded } : {}),
            },
          },
          "metadata",
          "metadataCodecVersion",
        ),
      );
      const base = superseded
        ? sql`(resume_state - ${FRESH_WORKSPACE_RECOVERY_KEY}::text)`
        : sql`resume_state`;
      const next =
        request.action === "select"
          ? sql`jsonb_set(${base} #- '{opengeniRecovery,lateArchiveCapture}','{opengeniHistoricalArchiveRecoveryId}',to_jsonb(${PORTABLE_PREFIX + request.operationId}::text))`
          : sql`resume_state - 'opengeniHistoricalArchiveRecoveryId'`;
      await tx.execute(
        sql`update sandbox_leases set resume_state=${next},updated_at=now() where id=${row.id}`,
      );
      return {
        operationId: request.operationId,
        outcome: request.action === "select" ? "selected" : "withdrawn",
      };
    },
    undefined,
    "none",
  );
}
