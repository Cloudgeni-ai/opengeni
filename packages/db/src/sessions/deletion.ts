import { and, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import { AGENT_TASK_CHAT_FACTS } from "../agent-tasks/chat-facts";
import { dropTasksOfDeletedChats } from "../agent-tasks/write";
import * as schema from "../schema";
import {
  type Database,
  rawRows,
  withSessionActivityRlsContext,
  withWorkspaceSubjectRls,
} from "../database";
import { nestedPostgresSqlState } from "../persistence-errors";
import {
  deleteSettledRetainedProcessesOfLeasesTx,
  requestComputeGroupEndTx,
  retainedProcessEvidenceKeptSql,
} from "../sandbox/compute-groups";
import { withCompleteSandboxGroupScope } from "../sandbox/recovery-evidence";
import { lockWorkspaceInferenceControl } from "../session-control/workspace-lock";
import { collectSessionSkillSets } from "../session-skill-sets";
import { inStates } from "../sql-states";

export type DiscardUninitializedSessionShellResult =
  | "discarded"
  | "initialized"
  | "keyed"
  | "not_found"
  | "referenced";

/**
 * Remove a just-created session shell whose start failed before the atomic
 * initializer committed its first event or turn.
 *
 * Session creation commits the shell first and initializes it in a later
 * transaction. When that second step fails for a create without an
 * idempotency key, the caller receives an error and has no way to resume
 * that session, so the bare row must not stay visible as a queued session
 * that nothing will ever run. A keyed shell is kept, because a retry with the
 * same key repairs it with the parameters it was first accepted with, unless
 * `discardKeyed` says the server refused its start: then there is nothing to
 * repair, and 1501's definer deletes it together with the key's guard row, so
 * a retry with that key evaluates the request again. Until that definer is
 * granted a refused keyed shell is kept too. The row lock serializes with the
 * initializer, so a shell that gained any event or turn (including an
 * outcome-unknown initializer commit) is left untouched.
 */
export async function discardUninitializedSessionShell(
  db: Database,
  input: { accountId: string; workspaceId: string; sessionId: string; discardKeyed?: boolean },
): Promise<DiscardUninitializedSessionShellResult> {
  try {
    return await withSessionActivityRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          await lockWorkspaceInferenceControl(tx, input.workspaceId, "share");
          // Read the key without a row lock: a keyed shell is locked only
          // after its key's admission lock, as keyed creates take them.
          const [keyed] = await tx
            .select({ createIdempotencyKey: schema.sessions.createIdempotencyKey })
            .from(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .limit(1);
          if (!keyed) return "not_found" as const;
          if (keyed.createIdempotencyKey !== null) {
            if (input.discardKeyed !== true) return "keyed" as const;
            return await discardRefusedKeyedSessionShell(tx, input);
          }
          const [shell] = await tx
            .select({
              id: schema.sessions.id,
              lastSequence: schema.sessionEventCursors.lastSequence,
            })
            .from(schema.sessions)
            .innerJoin(
              schema.sessionEventCursors,
              and(
                eq(schema.sessionEventCursors.workspaceId, schema.sessions.workspaceId),
                eq(schema.sessionEventCursors.sessionId, schema.sessions.id),
              ),
            )
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .for("update", { of: schema.sessions })
            .limit(1);
          if (!shell) return "not_found" as const;
          if (shell.lastSequence !== 0) return "initialized" as const;
          const [[event], [turn], [child]] = await Promise.all([
            tx
              .select({ id: schema.sessionEvents.id })
              .from(schema.sessionEvents)
              .where(
                and(
                  eq(schema.sessionEvents.workspaceId, input.workspaceId),
                  eq(schema.sessionEvents.sessionId, input.sessionId),
                ),
              )
              .limit(1),
            tx
              .select({ id: schema.sessionTurns.id })
              .from(schema.sessionTurns)
              .where(
                and(
                  eq(schema.sessionTurns.workspaceId, input.workspaceId),
                  eq(schema.sessionTurns.sessionId, input.sessionId),
                ),
              )
              .limit(1),
            tx
              .select({ id: schema.sessions.id })
              .from(schema.sessions)
              .where(
                and(
                  eq(schema.sessions.workspaceId, input.workspaceId),
                  eq(schema.sessions.parentSessionId, input.sessionId),
                ),
              )
              .limit(1),
          ]);
          if (event || turn || child) return "initialized" as const;
          const deleted = await tx
            .delete(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .returning({
              id: schema.sessions.id,
              skillSetDigest: sql<string | null>`${schema.sessionSkillColumns.skillSetDigest}`,
            });
          await collectSessionSkillSets(
            tx,
            input.workspaceId,
            deleted.map((row) => row.skillSetDigest),
          );
          return deleted.length === 1 ? ("discarded" as const) : ("not_found" as const);
        }),
    );
  } catch (error) {
    // A durable reference that deliberately restricts deletion (for example a
    // scheduled run bound to this session) keeps the shell; its owner settles it.
    if (nestedPostgresSqlState(error) === "23503") return "referenced";
    throw error;
  }
}

const DISCARD_REFUSED_SESSION_CREATE_ROUTINE =
  "opengeni_private.discard_refused_session_create_v1(uuid, uuid)";

/**
 * Delete a refused keyed shell and release its key through 1501's definer (the
 * runtime cannot write the key's guard row). While the definer is withheld the
 * shell is kept, as before.
 */
async function discardRefusedKeyedSessionShell(
  tx: Database,
  input: { workspaceId: string; sessionId: string },
): Promise<DiscardUninitializedSessionShellResult> {
  const [privilege] = await rawRows<{ granted: boolean | null }>(
    tx,
    sql`select has_function_privilege(
      to_regprocedure(${DISCARD_REFUSED_SESSION_CREATE_ROUTINE})::oid, 'EXECUTE') as granted`,
  );
  if (privilege?.granted !== true) return "keyed";
  const [named] = await tx
    .select({ digest: schema.sessionSkillColumns.skillSetDigest })
    .from(schema.sessionSkillColumns)
    .where(
      and(
        eq(schema.sessionSkillColumns.workspaceId, input.workspaceId),
        eq(schema.sessionSkillColumns.id, input.sessionId),
      ),
    );
  const [row] = await rawRows<{ result: string }>(
    tx,
    sql`select opengeni_private.discard_refused_session_create_v1(
      ${input.workspaceId}::uuid, ${input.sessionId}::uuid) as result`,
  );
  switch (row?.result) {
    case "discarded":
      await collectSessionSkillSets(tx, input.workspaceId, [named?.digest ?? null]);
      return row.result;
    case "initialized":
    case "not_found":
      return row.result;
    default:
      throw new Error(`unexpected refused session create discard result: ${row?.result}`);
  }
}

export type DeleteSessionTreeIfQuiescentResult =
  | { status: "deleted"; deletedSessionCount: number }
  | {
      status:
        | "not_found"
        | "not_root"
        | "active_sessions"
        | "unfinished_automation_run"
        | "active_video_generations"
        | "active_background_commands"
        | "live_sandboxes"
        | "externally_referenced";
    };

/**
 * Permanently delete one complete root session tree after proving that no
 * runtime or provider-side owner can still act on it.
 *
 * The workspace lifecycle prefix stays shared. Row and sandbox-group fences
 * exclude admissions only to the affected tree. Session-owned evidence follows
 * the atomic cascade; immutable workspace provenance and independent forks
 * deliberately retain RESTRICT instead of being orphaned.
 */
export async function deleteSessionTreeIfQuiescent(
  db: Database,
  input: {
    workspaceId: string;
    subjectId: string;
    sessionId: string;
    /**
     * Bound the workspace control prefix wait (request-scoped API callers pass
     * `workspaceControlRequestLockTimeoutMs()`); omit for lifecycle callers.
     * Exceeding it throws `WorkspaceControlBusyError` before any row is read.
     */
    controlLockTimeoutMs?: number;
  },
): Promise<DeleteSessionTreeIfQuiescentResult> {
  try {
    return await withWorkspaceSubjectRls(
      db,
      input.workspaceId,
      input.subjectId,
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          // Unrelated Send/create can share this prefix through the cascade.
          await lockWorkspaceInferenceControl(tx, input.workspaceId, "share", {
            ...(input.controlLockTimeoutMs !== undefined
              ? { lockTimeoutMs: input.controlLockTimeoutMs }
              : {}),
          });
          // A nested caller cannot change an already-established snapshot.
          // Never prove absence of concurrently committed members from one.
          const [isolation] = await rawRows<{ read_committed: boolean }>(
            tx,
            sql`select current_setting('transaction_isolation') = 'read committed' as read_committed`,
          );
          if (!isolation?.read_committed) {
            throw new Error("Session tree deletion requires READ COMMITTED isolation");
          }
          const [root] = await tx
            .select({
              id: schema.sessions.id,
              accountId: schema.sessions.accountId,
              parentSessionId: schema.sessions.parentSessionId,
            })
            .from(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .for("update", { noWait: true })
            .limit(1);
          if (!root) return { status: "not_found" as const };
          if (root.parentSessionId !== null) return { status: "not_root" as const };

          const tree = await tx
            .select({
              id: schema.sessions.id,
              status: schema.sessions.status,
              sandboxGroupId: schema.sessions.sandboxGroupId,
            })
            .from(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.rootSessionId, input.sessionId),
              ),
            )
            .for("update", { noWait: true });
          const sessionIds = tree.map((session) => session.id);
          const groupIds = [...new Set(tree.map((session) => session.sandboxGroupId))];
          // Collides with joining a group or creating its first lease, not
          // other groups. Do not wait with tree rows already locked: session
          // admission and sandbox work can already hold one of these keys.
          const [groupFence] = await rawRows<{ locked: boolean }>(
            tx,
            sql`
            select bool_and(pg_try_advisory_xact_lock(hashtextextended(
              'sandbox-lease-admission:' || ${input.workspaceId}::uuid::text || ':' || group_id::text,
              0))) as locked
            from unnest(array[${sql.join(
              groupIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )}]::uuid[]) groups(group_id)
          `,
          );
          if (!groupFence?.locked) return { status: "live_sandboxes" as const };

          // A grandchild can commit against its parent after the locking
          // SELECT's snapshot but before that parent was locked. Re-read at
          // READ COMMITTED after all known parents and groups are fenced. A
          // hidden session must also never disappear through an FK cascade.
          const sessionIdList = sql.join(
            sessionIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          );
          const groupIdList = sql.join(
            groupIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          );
          const [references] = await withCompleteSandboxGroupScope(tx, () =>
            rawRows<{ tree_changed: boolean; external_peer: boolean }>(
              tx,
              sql`
              with outside_tree as not materialized (
                select root_session_id, sandbox_group_id from sessions
                where workspace_id = ${input.workspaceId}
                  and id not in (${sessionIdList})
              )
              select exists (
                select 1 from outside_tree where root_session_id = ${input.sessionId}
              ) as tree_changed, exists (
                select 1 from outside_tree
                where sandbox_group_id in (${groupIdList})
              ) as external_peer
            `,
            ),
          );
          if (references?.tree_changed) return { status: "live_sandboxes" as const };

          if (
            tree.some((session) =>
              ["queued", "running", "requires_action", "recovering", "waiting_capacity"].includes(
                session.status,
              ),
            )
          ) {
            return { status: "active_sessions" as const };
          }

          const [liveAttempts, activeVideoGenerations, externalForks, unfinishedRuns] =
            await Promise.all([
              tx
                .select({ id: schema.sessionTurnAttempts.id })
                .from(schema.sessionTurnAttempts)
                .where(
                  and(
                    eq(schema.sessionTurnAttempts.workspaceId, input.workspaceId),
                    inArray(schema.sessionTurnAttempts.sessionId, sessionIds),
                    inStates(schema.sessionTurnAttempts.state, ["claimed", "running"]),
                  ),
                )
                .for("update", { noWait: true }),
              tx
                .select({ id: schema.videoGenerationOperations.id })
                .from(schema.videoGenerationOperations)
                .where(
                  and(
                    eq(schema.videoGenerationOperations.workspaceId, input.workspaceId),
                    inArray(schema.videoGenerationOperations.sessionId, sessionIds),
                    inArray(schema.videoGenerationOperations.status, [
                      "preparing",
                      "prepared",
                      "accepted",
                      "submission_uncertain",
                      "provider_started",
                      "retaining",
                    ]),
                  ),
                )
                .for("update", { noWait: true }),
              tx
                .select({ id: schema.sessions.id })
                .from(schema.sessions)
                .where(
                  and(
                    eq(schema.sessions.workspaceId, input.workspaceId),
                    inArray(schema.sessions.forkedFromSessionId, sessionIds),
                    notInArray(schema.sessions.id, sessionIds),
                  ),
                )
                .limit(1),
              // Deleting a chat detaches its finished automation runs (1994)
              // and takes the updates and turns that name them (2173). A run
              // still queued or dispatched is about to work in it.
              tx
                .select({ id: schema.scheduledTaskRuns.id })
                .from(schema.scheduledTaskRuns)
                .where(
                  and(
                    eq(schema.scheduledTaskRuns.workspaceId, input.workspaceId),
                    inArray(schema.scheduledTaskRuns.sessionId, sessionIds),
                    notInArray(schema.scheduledTaskRuns.status, ["succeeded", "failed", "skipped"]),
                  ),
                )
                .limit(1),
            ]);
          if (liveAttempts.length > 0) {
            return { status: "active_sessions" as const };
          }
          if (unfinishedRuns.length > 0) {
            return { status: "unfinished_automation_run" as const };
          }
          if (activeVideoGenerations.length > 0) {
            return { status: "active_video_generations" as const };
          }
          if (externalForks.length > 0 || references?.external_peer) {
            return { status: "externally_referenced" as const };
          }
          // A command already asked to stop on one of this tree's own compute
          // sandboxes does not hold the deletion: ending the group deletes
          // that sandbox, which ends the command physically, and the lease
          // checks below keep the tree until the sandbox is gone.
          const ownComputeEnrollments = tx
            .select({ id: schema.enrollments.id })
            .from(schema.enrollments)
            .where(
              and(
                eq(schema.enrollments.kind, "sandbox"),
                inArray(schema.enrollments.sandboxGroupId, groupIds),
              ),
            );
          const activeBackgroundCommands = await tx
            .select({ id: schema.sessionBackgroundCommands.id })
            .from(schema.sessionBackgroundCommands)
            .where(
              and(
                eq(schema.sessionBackgroundCommands.workspaceId, input.workspaceId),
                inArray(schema.sessionBackgroundCommands.sessionId, sessionIds),
                or(
                  inStates(schema.sessionBackgroundCommands.state, ["running"]),
                  and(
                    inStates(schema.sessionBackgroundCommands.state, ["stopping"]),
                    or(
                      isNull(schema.sessionBackgroundCommands.enrollmentId),
                      notInArray(
                        schema.sessionBackgroundCommands.enrollmentId,
                        ownComputeEnrollments,
                      ),
                    ),
                  ),
                ),
              ),
            )
            .for("update", { noWait: true });
          if (activeBackgroundCommands.length > 0) {
            return { status: "active_background_commands" as const };
          }

          const leases = await tx
            .select({
              id: schema.sandboxLeases.id,
              liveness: schema.sandboxLeases.liveness,
              refcount: schema.sandboxLeases.refcount,
              turnHolders: schema.sandboxLeases.turnHolders,
              viewerHolders: schema.sandboxLeases.viewerHolders,
              instanceId: schema.sandboxLeases.instanceId,
              archiveCaptureId: schema.sandboxLeases.archiveCaptureId,
              reaperHoldId: schema.sandboxLeases.reaperHoldId,
              rotationRequestedAt: schema.sandboxLeases.rotationRequestedAt,
              providerDeadlineAt: schema.sandboxLeases.providerDeadlineAt,
            })
            .from(schema.sandboxLeases)
            .where(
              and(
                eq(schema.sandboxLeases.workspaceId, input.workspaceId),
                inArray(schema.sandboxLeases.sandboxGroupId, groupIds),
              ),
            )
            .for("update", { noWait: true });
          // A compute sandbox stays warm while idle; deleting the chat ends its
          // group, so ask the reaper to tear it down now. The caller retries
          // while it shuts down, as for any live sandbox.
          await requestComputeGroupEndTx(tx, {
            workspaceId: input.workspaceId,
            sandboxGroupIds: groupIds,
          });
          if (
            leases.some(
              (lease) =>
                lease.liveness !== "cold" ||
                lease.refcount !== 0 ||
                lease.turnHolders !== 0 ||
                lease.viewerHolders !== 0 ||
                lease.instanceId !== null ||
                lease.archiveCaptureId !== null ||
                lease.reaperHoldId !== null ||
                lease.rotationRequestedAt !== null ||
                lease.providerDeadlineAt !== null,
            )
          ) {
            return { status: "live_sandboxes" as const };
          }

          const leaseIds = leases.map((lease) => lease.id);
          if (leaseIds.length > 0) {
            const [holders, unsettledAdmissions, activeProcesses, openPtys] = await Promise.all([
              tx
                .select({ id: schema.sandboxLeaseHolders.id })
                .from(schema.sandboxLeaseHolders)
                .where(inArray(schema.sandboxLeaseHolders.leaseId, leaseIds))
                .for("update", { noWait: true }),
              tx
                .select({ id: schema.sandboxWorkspaceMutationAdmissions.id })
                .from(schema.sandboxWorkspaceMutationAdmissions)
                .where(
                  and(
                    inArray(schema.sandboxWorkspaceMutationAdmissions.leaseId, leaseIds),
                    isNull(schema.sandboxWorkspaceMutationAdmissions.settledAt),
                  ),
                )
                .for("update", { noWait: true }),
              tx
                .select({ id: schema.sandboxRetainedProcesses.id })
                .from(schema.sandboxRetainedProcesses)
                .where(
                  and(
                    inArray(schema.sandboxRetainedProcesses.leaseId, leaseIds),
                    retainedProcessEvidenceKeptSql(sql`sandbox_retained_processes`),
                  ),
                )
                .for("update", { noWait: true }),
              tx
                .select({ id: schema.sandboxPtySessions.id })
                .from(schema.sandboxPtySessions)
                .where(
                  and(
                    inArray(schema.sandboxPtySessions.sessionId, sessionIds),
                    inStates(schema.sandboxPtySessions.status, ["open"]),
                  ),
                )
                .for("update", { noWait: true }),
            ]);
            if (
              holders.length > 0 ||
              unsettledAdmissions.length > 0 ||
              activeProcesses.length > 0 ||
              openPtys.length > 0
            ) {
              return { status: "live_sandboxes" as const };
            }
            await deleteSettledRetainedProcessesOfLeasesTx(
              tx,
              sql`(${sql.join(
                leaseIds.map((id) => sql`${id}::uuid`),
                sql`, `,
              )})`,
            );
            await tx.delete(schema.sandboxLeases).where(inArray(schema.sandboxLeases.id, leaseIds));
          }

          // Agent tasks lose these chats by the rules, also tasks this person can't see.
          // A write of tasks that takes long surfaces as `WorkspaceControlBusyError` too.
          await withCompleteSandboxGroupScope(tx, () =>
            dropTasksOfDeletedChats(
              tx,
              { accountId: root.accountId, workspaceId: input.workspaceId },
              AGENT_TASK_CHAT_FACTS,
              sessionIds,
            ),
          );

          // The Skill sets the tree names leave with it unless another chat
          // still names them.
          const skillSets = await tx
            .selectDistinct({ digest: schema.sessionSkillColumns.skillSetDigest })
            .from(schema.sessionSkillColumns)
            .where(
              and(
                eq(schema.sessionSkillColumns.workspaceId, input.workspaceId),
                inArray(schema.sessionSkillColumns.id, sessionIds),
              ),
            );
          // Record which sessions leave, with their audience, and their turns,
          // with the origin and person each was admitted for. A model call of
          // this tree that is still finishing (a fenced attempt, or one that
          // outlived its stopped turn) settles after this commit; its usage
          // and charge still name these sessions, the usage ledger admits
          // them only through this record (1871, 1872), and the charge is
          // billed by the recorded turn. Deleted ids are never reused, so a
          // record never exists yet.
          await tx.execute(sql`
            insert into deleted_sessions (account_id, workspace_id, session_id, root_session_id,
              visibility, owner_organization_membership_id, owner_subject_id, site_id,
              site_access_root_id, site_viewer_principal, site_owner_subject_id)
            select s.account_id, s.workspace_id, s.id, s.root_session_id,
              s.visibility, s.owner_organization_membership_id, s.owner_subject_id, s.site_id,
              s.site_access_root_id, s.site_viewer_principal, s.site_owner_subject_id
            from sessions s
            where s.workspace_id = ${input.workspaceId}
              and s.root_session_id = ${input.sessionId}
          `);
          await tx.execute(sql`
            insert into deleted_session_turns (account_id, workspace_id, session_id, turn_id,
              billing_origin, initiating_human_subject_id)
            select t.account_id, t.workspace_id, t.session_id, t.id,
              t.billing_origin, t.initiating_human_subject_id
            from session_turns t
            where t.workspace_id = ${input.workspaceId}
              and t.session_id in (${sessionIdList})
          `);
          await tx.execute(sql`
            insert into retired_session_sandbox_groups (account_id, workspace_id, sandbox_group_id)
            select distinct s.account_id, s.workspace_id, s.sandbox_group_id from sessions s
            where s.workspace_id = ${input.workspaceId} and s.root_session_id = ${input.sessionId}
          `);
          const deleted = await tx
            .delete(schema.sessions)
            .where(
              and(
                eq(schema.sessions.workspaceId, input.workspaceId),
                eq(schema.sessions.id, input.sessionId),
              ),
            )
            .returning({ id: schema.sessions.id });
          if (deleted.length !== 1) return { status: "not_found" as const };
          await collectSessionSkillSets(
            tx,
            input.workspaceId,
            skillSets.map((row) => row.digest),
          );
          return {
            status: "deleted" as const,
            deletedSessionCount: sessionIds.length,
          };
        }),
      { isolationLevel: "read committed" },
    );
  } catch (error) {
    let current: unknown = error;
    const visited = new Set<unknown>();
    for (let depth = 0; depth < 8 && current && !visited.has(current); depth += 1) {
      visited.add(current);
      const code =
        typeof current === "object" && "code" in current
          ? (current as { code?: unknown }).code
          : undefined;
      // A bounded control-prefix wait surfaces as `WorkspaceControlBusyError`
      // (code WORKSPACE_CONTROL_BUSY) with no `cause`, so the only 55P03 that
      // reaches this chain is the NOWAIT tree lock below: live sandbox activity.
      if (code === "55P03") return { status: "live_sandboxes" };
      if (code === "23503" || code === "42501" || code === "55000") {
        return { status: "externally_referenced" };
      }
      current =
        typeof current === "object" && "cause" in current
          ? (current as { cause?: unknown }).cause
          : undefined;
    }
    throw error;
  }
}
