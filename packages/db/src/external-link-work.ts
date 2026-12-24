import { permissionSetCovers } from "@opengeni/contracts/personal-integration-setup";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { type ScheduledTask } from "@opengeni/contracts";
import { ExternalLinkWorkSnapshot } from "@opengeni/contracts/external-identities";
import {
  rawRows,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
  readInWorkspace,
} from "./database";
import { readLiveExternalIdentity, type MembershipFenceMode } from "./external-identities";
import { resolveExternalIdentityLink } from "./external-identity-links";
import { nestedPostgresSqlState } from "./persistence-errors";
import { stableJson } from "@opengeni/contracts/values";

type Scope = { accountId: string; workspaceId: string };
type Source =
  | { kind: "direct" }
  | { kind: "causal" | "child" | "agent"; turnId: string }
  | { kind: "scheduled"; taskId: string; taskRevision: number };

/** Does not consult or resurrect the key used at creation. Its immutable
 * permission ceiling is already captured; membership/link revocation is live.
 * `membershipFence` defaults to exclusive; see MembershipFenceMode. */
export async function externalLinkWorkSnapshotIsLive(
  db: Database,
  raw: unknown,
  options: { membershipFence?: MembershipFenceMode } = {},
): Promise<boolean> {
  const snapshot = ExternalLinkWorkSnapshot.parse(raw);
  const membershipFence = options.membershipFence ?? "exclusive";
  try {
    const identity = await readLiveExternalIdentity(
      db,
      { accountId: snapshot.actor.accountId, ...snapshot.identity },
      membershipFence,
    );
    if (
      !identity ||
      identity.id !== snapshot.actor.externalIdentityId ||
      identity.subjectId !== snapshot.actor.externalSubjectId ||
      identity.authorizationRevision !== snapshot.actor.externalAuthorizationRevision
    )
      return false;
    const resolved = await resolveExternalIdentityLink(
      db,
      {
        identity,
        linkId: snapshot.actor.linkId!,
        expectedRevision: snapshot.actor.linkRevision!,
      },
      { membershipFence },
    );
    return (
      resolved !== null &&
      resolved.link.nativeSubjectId === snapshot.actor.effectiveSubjectId &&
      snapshot.permissions.every(
        (permission) =>
          permissionSetCovers(resolved.link.permissions, permission) ||
          (permission !== "secrets:read" && resolved.link.permissions.includes("workspace:admin")),
      )
    );
  } catch (error) {
    if (nestedPostgresSqlState(error) === "42501") return false;
    throw error;
  }
}

export async function getExternalLinkTurnSnapshot(
  db: Database,
  scope: Scope,
  turnId: string,
): Promise<ExternalLinkWorkSnapshot | null> {
  return readInWorkspace(db, scope.workspaceId, (tx) =>
    getExternalLinkTurnSnapshotInTransaction(tx, scope, turnId),
  );
}

async function getExternalLinkTurnSnapshotInTransaction(
  tx: Database,
  scope: Scope,
  turnId: string,
): Promise<ExternalLinkWorkSnapshot | null> {
  const [row] = await rawRows<{ canonical_snapshot: unknown }>(
    tx,
    sql`select canonical_snapshot
      from external_link_turn_authorities where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid and turn_id = ${turnId}::uuid`,
  );
  return row ? ExternalLinkWorkSnapshot.parse(row.canonical_snapshot) : null;
}

/** null is an ordinary native/external turn; a revoked linked turn is false,
 * never null. Callers must not fall back to unlinked authority after denial. */
export async function getExternalLinkTurnAuthorization(db: Database, scope: Scope, turnId: string) {
  const snapshot = await getExternalLinkTurnSnapshot(db, scope, turnId);
  return authorizeExternalLinkTurnSnapshot(db, snapshot);
}

/** Caller already owns this exact tenant's RLS transaction. Only the snapshot
 * read reuses that scope; identity, membership and link revocation stay live. */
export async function getExternalLinkTurnAuthorizationInTransaction(
  tx: Database,
  scope: Scope,
  turnId: string,
) {
  const snapshot = await getExternalLinkTurnSnapshotInTransaction(tx, scope, turnId);
  return authorizeExternalLinkTurnSnapshot(tx, snapshot);
}

/** A turn's frozen link snapshot as a column of a query that reads the turn, for
 * `authorizeSelectedExternalLinkTurn`. Null for an ordinary turn. */
export function externalLinkTurnSnapshotColumn(turn: {
  accountId: SQLWrapper;
  workspaceId: SQLWrapper;
  id: SQLWrapper;
}): SQL<unknown> {
  return sql<unknown>`(select link.canonical_snapshot from external_link_turn_authorities link
    where link.account_id = ${turn.accountId} and link.workspace_id = ${turn.workspaceId}
      and link.turn_id = ${turn.id})`;
}

/** The live recheck of a snapshot read with `externalLinkTurnSnapshotColumn`. */
export async function authorizeSelectedExternalLinkTurn(tx: Database, snapshot: unknown) {
  return await authorizeExternalLinkTurnSnapshot(
    tx,
    snapshot === null ? null : ExternalLinkWorkSnapshot.parse(snapshot),
  );
}

/** Whether a turn's frozen link snapshot is still live, read now. For a caller
 * that already has the snapshot, which never changes once the turn exists. */
export async function authorizeExternalLinkTurnSnapshot(
  db: Database,
  snapshot: ExternalLinkWorkSnapshot | null,
) {
  if (!snapshot) return null;
  return {
    authorized: await externalLinkWorkSnapshotIsLive(db, snapshot),
    permissions: snapshot.permissions,
    ...(snapshot.permissionMode ? { permissionMode: snapshot.permissionMode } : {}),
  };
}

export async function captureExternalLinkTurnAuthority(
  db: Database,
  input: Scope & {
    sessionId: string;
    turnId: string;
    snapshot: ExternalLinkWorkSnapshot;
    source?: Source;
    /** How the live recheck holds the membership fence (default exclusive). */
    membershipFence?: MembershipFenceMode;
  },
): Promise<void> {
  const snapshot = ExternalLinkWorkSnapshot.parse(input.snapshot);
  const source = input.source ?? { kind: "direct" };
  if (snapshot.actor.accountId !== input.accountId)
    throw new Error("Linked turn organization mismatch");
  if (
    source.kind === "direct" &&
    !(await externalLinkWorkSnapshotIsLive(db, snapshot, {
      membershipFence: input.membershipFence ?? "exclusive",
    }))
  )
    throw new Error("Linked turn authority revoked");
  await withWorkspaceSubjectRls(
    db,
    input.workspaceId,
    snapshot.actor.effectiveSubjectId,
    async (tx) => {
      const existing = await getExternalLinkTurnSnapshot(tx, input, input.turnId);
      if (existing) {
        if (stableJson(existing) !== stableJson(snapshot))
          throw new Error("Linked turn replay changed authority");
        return;
      }
      await tx.execute(sql`insert into external_link_turn_authorities
      (turn_id, account_id, workspace_id, session_id, link_id, link_revision, canonical_snapshot,
        source_kind, source_turn_id, source_task_id, source_task_revision)
      values (${input.turnId}::uuid, ${input.accountId}::uuid, ${input.workspaceId}::uuid, ${input.sessionId}::uuid,
        ${snapshot.actor.linkId}::uuid, ${snapshot.actor.linkRevision}, ${JSON.stringify(snapshot)}::jsonb, ${source.kind},
        ${"turnId" in source ? source.turnId : null}::uuid,
        ${source.kind === "scheduled" ? source.taskId : null}::uuid,
        ${source.kind === "scheduled" ? source.taskRevision : null})`);
    },
  );
}

export async function inheritExternalLinkTurnAuthority(
  db: Database,
  input: Scope & {
    sessionId: string;
    turnId: string;
    sourceTurnId: string;
    kind: "causal" | "child" | "agent";
  },
): Promise<void> {
  const snapshot = await getExternalLinkTurnSnapshot(db, input, input.sourceTurnId);
  if (!snapshot) return;
  // Copy even after revocation. The worker denies the copied lane; dropping it
  // would let an old linked continuation execute as an unrestricted native user.
  await captureExternalLinkTurnAuthority(db, {
    ...input,
    snapshot,
    source: { kind: input.kind, turnId: input.sourceTurnId },
  });
}

export async function getExternalLinkTaskSnapshot(
  db: Database,
  input: Scope & {
    taskId: string;
    taskRevision: number;
  },
): Promise<ExternalLinkWorkSnapshot | null> {
  return withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [row] = await rawRows<{ canonical_snapshot: unknown }>(
      tx,
      sql`select canonical_snapshot
      from external_link_task_authorities where account_id = ${input.accountId}::uuid
        and workspace_id = ${input.workspaceId}::uuid and task_id = ${input.taskId}::uuid and task_revision = ${input.taskRevision}`,
    );
    return row ? ExternalLinkWorkSnapshot.parse(row.canonical_snapshot) : null;
  });
}

export async function captureExternalLinkTaskAuthority(
  db: Database,
  task: ScheduledTask,
  raw: ExternalLinkWorkSnapshot,
): Promise<void> {
  const snapshot = ExternalLinkWorkSnapshot.parse(raw);
  if (task.accountId !== snapshot.actor.accountId)
    throw new Error("Linked task organization mismatch");
  await withWorkspaceSubjectRls(
    db,
    task.workspaceId,
    snapshot.actor.effectiveSubjectId,
    async (tx) => {
      const existing = await getExternalLinkTaskSnapshot(tx, {
        ...task,
        taskId: task.id,
        taskRevision: task.authorityRevision,
      });
      if (existing) {
        if (stableJson(existing) !== stableJson(snapshot))
          throw new Error("Linked task replay changed authority");
        return;
      }
      await tx.execute(sql`insert into external_link_task_authorities
      (task_id, task_revision, account_id, workspace_id, link_id, link_revision, canonical_snapshot)
      values (${task.id}::uuid, ${task.authorityRevision}, ${task.accountId}::uuid, ${task.workspaceId}::uuid,
        ${snapshot.actor.linkId}::uuid, ${snapshot.actor.linkRevision}, ${JSON.stringify(snapshot)}::jsonb)`);
    },
  );
}

export async function cloneExternalLinkTaskAuthority(
  db: Database,
  task: ScheduledTask,
  sourceRevision: number,
): Promise<void> {
  if (task.authorityRevision === sourceRevision) return;
  const snapshot = await getExternalLinkTaskSnapshot(db, {
    ...task,
    taskId: task.id,
    taskRevision: sourceRevision,
  });
  if (snapshot) await captureExternalLinkTaskAuthority(db, task, snapshot);
}

export async function captureScheduledExternalLinkTurnAuthority(
  db: Database,
  input: Scope & {
    sessionId: string;
    turnId: string;
    runId: string;
  },
): Promise<void> {
  const run = await withWorkspaceRls(db, input.workspaceId, async (tx) => {
    const [row] = await rawRows<{ task_id: string; task_authority_revision: number | string }>(
      tx,
      sql`select task_id, task_authority_revision from scheduled_task_runs
        where account_id = ${input.accountId}::uuid and workspace_id = ${input.workspaceId}::uuid
          and session_id = ${input.sessionId}::uuid and id = ${input.runId}::uuid`,
    );
    return row;
  });
  if (!run) throw new Error("Linked schedule run unavailable");
  const taskRevision = Number(run.task_authority_revision);
  const snapshot = await getExternalLinkTaskSnapshot(db, {
    ...input,
    taskId: run.task_id,
    taskRevision,
  });
  if (snapshot)
    await captureExternalLinkTurnAuthority(db, {
      ...input,
      snapshot,
      source: { kind: "scheduled", taskId: run.task_id, taskRevision },
    });
}
