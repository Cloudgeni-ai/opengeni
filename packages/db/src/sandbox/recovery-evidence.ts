import { SandboxFreshWorkspaceReason, type SandboxRecoveryTarget } from "@opengeni/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rawRows, setSubjectRlsContext } from "../database";
import {
  PROVIDER_NOT_FOUND_BEFORE_CAPTURE,
  type ProviderLossRecord,
  REPLACEMENT_FAILED_DIAGNOSTIC,
  pendingFreshWorkspaceRecovery,
  providerLossRecord,
  recoveryStateFromLeaseRow,
} from "./lease-rows";
import type { LeaseRow, SandboxRecoveryState } from "./lease-types";

export class SandboxRecoveryConflictError extends Error {
  readonly code = "SANDBOX_RECOVERY_CONFLICT";
}

export function recoveryTargetForSession(
  row: LeaseRow,
  session: Pick<typeof schema.sessions.$inferSelect, "id" | "activeEpoch" | "authorityEpoch">,
): SandboxRecoveryTarget {
  const recovery = recoveryStateFromLeaseRow(row);
  return {
    sessionId: session.id,
    sandboxGroupId: row.sandbox_group_id,
    leaseId: row.id,
    routeEpoch: session.activeEpoch,
    authorityEpoch: session.authorityEpoch,
    leaseEpoch: Number(row.lease_epoch),
    workspaceGeneration: Number(row.workspace_generation),
    archiveGeneration: row.archive_generation === null ? null : Number(row.archive_generation),
    revision: recovery.archive.current?.revision ?? null,
    restoreStatus: recovery.restore.status,
    restoreCompletedAt: recovery.restore.completedAt,
  };
}

/** System attribution for group-member receipts that no member's own attempt
 * created. Never a human, delegated principal or agent authority. */
export const AUTOMATIC_SANDBOX_RECOVERY_SUBJECT = "opengeni:automatic-sandbox-recovery";

export const FRESH_WORKSPACE_RECOVERY_ACTION = "sandbox.fresh_workspace_recovery.authorized";

type AutomaticCheckpointMarker = {
  operationId: string;
  sessionId: string;
  status: string;
  attempt: number;
};

export function automaticCheckpointMarker(
  resumeState: Record<string, unknown> | null | undefined,
): AutomaticCheckpointMarker | null {
  const value = resumeState?.opengeniAutomaticCheckpointRecovery;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const marker = value as Record<string, unknown>;
  return {
    operationId: typeof marker.operationId === "string" ? marker.operationId : "",
    sessionId: typeof marker.sessionId === "string" ? marker.sessionId : "",
    status: typeof marker.status === "string" ? marker.status : "",
    attempt:
      typeof marker.attempt === "number" &&
      Number.isSafeInteger(marker.attempt) &&
      marker.attempt > 0
        ? marker.attempt
        : 1,
  };
}

/** Clear the RLS actor so a census and its warning receipts cover the complete
 * tenant group, including sessions private to another human. Callers never
 * return member identities to an actor who cannot already see them. */
export async function withCompleteSandboxGroupScope<T>(
  tx: Database,
  fn: () => Promise<T>,
): Promise<T> {
  const [context] = await rawRows<{ subject_id: string }>(
    tx,
    sql`select coalesce(current_setting('opengeni.subject_id', true), '') as subject_id`,
  );
  const restore = async () => {
    const subjectId = context?.subject_id ?? "";
    if (subjectId.trim()) await setSubjectRlsContext(tx, subjectId);
    else await tx.execute(sql`select set_config('opengeni.subject_id', '', true)`);
  };
  await tx.execute(sql`select set_config('opengeni.subject_id', '', true)`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    await restore().catch(() => undefined);
    throw error;
  }
  await restore();
  return result;
}

export type SandboxGroupMember = { id: string; activeEpoch: number; authorityEpoch: number };

export async function sandboxGroupMembersTx(
  tx: Database,
  input: { accountId: string; workspaceId: string; sandboxGroupId: string },
): Promise<SandboxGroupMember[]> {
  return await withCompleteSandboxGroupScope(tx, async () => {
    const rows = await rawRows<{
      id: string;
      active_epoch: number | string;
      authority_epoch: number | string;
    }>(
      tx,
      sql`select id, active_epoch, authority_epoch from sessions
        where account_id = ${input.accountId} and workspace_id = ${input.workspaceId}
          and sandbox_group_id = ${input.sandboxGroupId}
        order by id`,
    );
    return rows.map((row) => ({
      id: row.id,
      activeEpoch: Number(row.active_epoch),
      authorityEpoch: Number(row.authority_epoch),
    }));
  });
}

export async function freshWorkspaceAuthorizationTx(
  tx: Database,
  row: LeaseRow,
): Promise<{
  operationId: string;
  initiatingSessionId: string;
  reason: SandboxFreshWorkspaceReason;
  lostAt: string;
} | null> {
  const marker = pendingFreshWorkspaceRecovery(row.resume_state);
  // Human consent and the empty-workspace decision are mutually exclusive.
  if (!marker || row.public_recovery !== null) return null;
  const [audit] = await tx
    .select({ metadata: schema.auditEvents.metadata })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.id, marker.operationId),
        eq(schema.auditEvents.accountId, row.account_id),
        eq(schema.auditEvents.workspaceId, row.workspace_id),
        eq(schema.auditEvents.targetId, row.sandbox_group_id),
        eq(schema.auditEvents.action, FRESH_WORKSPACE_RECOVERY_ACTION),
      ),
    );
  const metadata = audit?.metadata as Record<string, unknown> | undefined;
  const reason = SandboxFreshWorkspaceReason.safeParse(metadata?.reason);
  return metadata?.version === 1 &&
    metadata.freshWorkspace === true &&
    metadata.leaseId === row.id &&
    metadata.sessionId === marker.sessionId &&
    typeof metadata.lostAt === "string" &&
    reason.success
    ? {
        operationId: marker.operationId,
        initiatingSessionId: marker.sessionId,
        reason: reason.data,
        lostAt: metadata.lostAt,
      }
    : null;
}

/** The durable proof that this lease lineage's provider object was lost.
 * Replacement failures and ambiguous provider states are never proof. Rows
 * committed before this release qualify from their own loss transition's
 * exact shape or from the committed reaper loss audit. */
export async function providerLossEvidenceTx(
  tx: Database,
  row: LeaseRow,
  recovery: SandboxRecoveryState,
): Promise<ProviderLossRecord | null> {
  if (recovery.provider.status !== "missing" && recovery.provider.status !== "not_created")
    return null;
  const recorded = providerLossRecord(row.resume_state);
  if (recorded)
    return recorded.leaseId === row.id &&
      recorded.workspaceGeneration === Number(row.workspace_generation)
      ? recorded
      : null;
  const legacy = (
    source: ProviderLossRecord["source"],
    observedAt: string,
  ): ProviderLossRecord => ({
    version: 1,
    source,
    leaseId: row.id,
    lostEpoch: Math.max(0, Number(row.lease_epoch) - 1),
    instanceId: recovery.provider.instanceId,
    workspaceGeneration: Number(row.workspace_generation),
    observedAt,
    providerDeadlineAt: null,
  });
  if (recovery.provider.status === "missing" && recovery.provider.observedAt) {
    // confirmDrainCold: the reaper's exact missing-before-capture commit.
    if (recovery.provider.diagnostic === PROVIDER_NOT_FOUND_BEFORE_CAPTURE)
      return legacy("drain_probe", recovery.provider.observedAt);
    // markWarmLeaseInstanceLost is the only writer of `missing` that leaves
    // the restore unsettled; replacement failures always stamp completion.
    if (
      recovery.restore.completedAt === null &&
      recovery.restore.rematerializationId === null &&
      recovery.provider.diagnostic !== REPLACEMENT_FAILED_DIAGNOSTIC
    )
      return legacy("warm_resume", recovery.provider.observedAt);
  }
  // A replacement attempt overwrote the provider record: older code wrote
  // `missing`, current code `replacement_failed`. Only those shapes may fall
  // back to the committed reaper audit for this exact lease and unchanged
  // workspace generation; a plain `not_created` (an ordinary drain, operator
  // restore or capture failure) never resurrects an older loss, nor does a
  // lineage a verified automatic restore already ended.
  if (
    recovery.provider.status !== "missing" &&
    recovery.provider.diagnostic !== REPLACEMENT_FAILED_DIAGNOSTIC
  )
    return null;
  if (automaticCheckpointMarker(row.resume_state)?.status === "verified") return null;
  const [audit] = await tx
    .select({ occurredAt: schema.auditEvents.occurredAt })
    .from(schema.auditEvents)
    .where(
      and(
        eq(schema.auditEvents.accountId, row.account_id),
        eq(schema.auditEvents.workspaceId, row.workspace_id),
        eq(schema.auditEvents.targetId, row.sandbox_group_id),
        eq(schema.auditEvents.action, "sandbox.provider_missing_before_capture"),
        sql`${schema.auditEvents.metadata}->>'leaseId' = ${row.id}`,
        sql`(${schema.auditEvents.metadata}->>'workspaceGeneration')::bigint = ${Number(row.workspace_generation)}`,
      ),
    )
    .orderBy(desc(schema.auditEvents.occurredAt))
    .limit(1);
  return audit ? legacy("drain_probe", audit.occurredAt.toISOString()) : null;
}
