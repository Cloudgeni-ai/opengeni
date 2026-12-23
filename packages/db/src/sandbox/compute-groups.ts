import { Param, type SQL, sql } from "drizzle-orm";
import {
  type Database,
  keepsPreparedPlans,
  rawRows,
  withRlsContext,
  withWorkspaceRls,
} from "../database";
import {
  computeSandboxNamedSql,
  type DatabaseWorkBound,
  withinWorkBound,
} from "../machines/sandbox-agent-links";
import { ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS } from "../session-archive";
import { sessionArchivedSql } from "../sessions/session-rows";
import type { LeaseRow } from "./lease-types";

// Opengeni compute sleeps an idle sandbox itself and keeps its memory
// and disk, so a compute lease is never drained for being idle (0859): it stays
// warm without holders until its group ends or it rotates. A rotation or an
// archive capture still drains it.
export function computeLeaseStaysWarmWhenIdle(
  row: Pick<LeaseRow, "backend" | "rotation_requested_at" | "archive_capture_id">,
): boolean {
  return (
    row.backend === "compute" &&
    row.rotation_requested_at === null &&
    row.archive_capture_id === null
  );
}

/**
 * End the groups of idle compute leases: a warm compute lease with no holder,
 * hold or capture becomes drainable now, so the reaper deletes its sandbox and
 * revokes its agent's enrollment. Runs inside a deletion transaction that has
 * already locked the leases; a lease with any holder is left alone and the
 * deletion keeps refusing until it drains.
 *
 * A browser or desktop an agent opened on the sandbox ends with it. On a
 * compute sandbox those stay open across idle (the sandbox sleeps with them
 * in memory), so their holders would otherwise keep a deleted chat's group
 * forever. Only a lease held by nothing else qualifies, and only while none of
 * those resources is mid-operation or mid-transition (the deletion retries).
 */
export async function requestComputeGroupEndTx(
  tx: Database,
  input: { workspaceId: string; sandboxGroupIds?: readonly string[] },
): Promise<number> {
  if (input.sandboxGroupIds && input.sandboxGroupIds.length === 0) return 0;
  const groupFilter = input.sandboxGroupIds
    ? sql`and lease.sandbox_group_id in (${sql.join(
        input.sandboxGroupIds.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})`
    : sql``;
  // A lease held only by its browsers and desktops, none of them busy.
  const interactionsOnlyAndSettled = sql`
      and lease.backend = 'compute'
      and lease.liveness = 'warm'
      and lease.turn_holders = 0 and lease.viewer_holders = 0
      and lease.reaper_hold_id is null
      and lease.archive_capture_id is null
      and exists (select 1 from sandbox_lease_holders h
        where h.lease_id = lease.id and h.kind = 'interaction')
      and not exists (select 1 from sandbox_lease_holders h
        where h.lease_id = lease.id and h.kind <> 'interaction')
      and not exists (
        select 1 from sandbox_lease_holders h
        join interaction_operations operation
          on operation.workspace_id = h.workspace_id
          and operation.state in ('prepared', 'dispatched')
          and h.holder_id = (case operation.resource_kind
            when 'browser_session' then 'browser-session:'
            else 'computer-session:' end) || operation.resource_id::text
        where h.lease_id = lease.id and h.kind = 'interaction')
      and not exists (
        select 1 from sandbox_lease_holders h
        join browser_sessions browser
          on h.holder_id = 'browser-session:' || browser.id::text
          and browser.workspace_id = h.workspace_id
        where h.lease_id = lease.id and h.kind = 'interaction'
          and browser.lifecycle in ('starting', 'suspending', 'restoring', 'ending'))
      and not exists (
        select 1 from sandbox_lease_holders h
        join computer_sessions computer
          on h.holder_id = 'computer-session:' || computer.id::text
          and computer.workspace_id = h.workspace_id
        where h.lease_id = lease.id and h.kind = 'interaction'
          and computer.lifecycle in ('starting', 'suspending', 'restoring', 'ending'))
  `;
  const candidates = await rawRows<{ id: string }>(
    tx,
    sql`
    select lease.id from sandbox_leases lease
    where lease.workspace_id = ${input.workspaceId}
      ${groupFilter}
      ${interactionsOnlyAndSettled}
    order by lease.id
    for update of lease
  `,
  );
  let interactionLeases: { id: string }[] = [];
  if (candidates.length > 0) {
    const candidateIds = sql`(${sql.join(
      candidates.map((lease) => sql`${lease.id}::uuid`),
      sql`, `,
    )})`;
    // A suspend, resume or end locks its browser or desktop while it prepares.
    // Lock them all first, then decide again on what is committed now: one
    // that began a transition while this deletion waited keeps its lease, and
    // none can begin one before this deletion commits.
    await tx.execute(sql`
      select browser.id from browser_sessions browser
      join sandbox_lease_holders h
        on h.holder_id = 'browser-session:' || browser.id::text
        and browser.workspace_id = h.workspace_id
      where h.lease_id in ${candidateIds} and h.kind = 'interaction'
      order by browser.id
      for update of browser
    `);
    await tx.execute(sql`
      select computer.id from computer_sessions computer
      join sandbox_lease_holders h
        on h.holder_id = 'computer-session:' || computer.id::text
        and computer.workspace_id = h.workspace_id
      where h.lease_id in ${candidateIds} and h.kind = 'interaction'
      order by computer.id
      for update of computer
    `);
    interactionLeases = await rawRows<{ id: string }>(
      tx,
      sql`
      select lease.id from sandbox_leases lease
      where lease.id in ${candidateIds}
        ${interactionsOnlyAndSettled}
      order by lease.id
    `,
    );
  }
  if (interactionLeases.length > 0) {
    const leaseIds = sql`(${sql.join(
      interactionLeases.map((lease) => sql`${lease.id}::uuid`),
      sql`, `,
    )})`;
    // The controller dies with the sandbox, so its binding is released too.
    const browsers = await rawRows<{ id: string }>(
      tx,
      sql`
      update browser_sessions browser set
        lifecycle = 'lost',
        controller_id = null,
        controller_generation = null,
        placement_instance_id = null,
        controller_heartbeat_at = null,
        failure_code = ${COMPUTE_GROUP_ENDED},
        updated_at = now()
      from sandbox_lease_holders h
      where h.lease_id in ${leaseIds} and h.kind = 'interaction'
        and h.holder_id = 'browser-session:' || browser.id::text
        and browser.workspace_id = h.workspace_id
        and browser.account_id = h.account_id
        and browser.lifecycle = 'active'
      returning browser.id
    `,
    );
    const computers = await rawRows<{ id: string }>(
      tx,
      sql`
      update computer_sessions computer set
        lifecycle = 'lost',
        controller_id = null,
        controller_generation = null,
        placement_instance_id = null,
        controller_heartbeat_at = null,
        failure_code = ${COMPUTE_GROUP_ENDED},
        updated_at = now()
      from sandbox_lease_holders h
      where h.lease_id in ${leaseIds} and h.kind = 'interaction'
        and h.holder_id = 'computer-session:' || computer.id::text
        and computer.workspace_id = h.workspace_id
        and computer.account_id = h.account_id
        and computer.lifecycle = 'active'
      returning computer.id
    `,
    );
    await tx.execute(sql`
      delete from sandbox_lease_holders
      where lease_id in ${leaseIds} and kind = 'interaction'
    `);
    await tx.execute(sql`
      update sandbox_leases set refcount = 0, updated_at = now() where id in ${leaseIds}
    `);
    if (browsers.length + computers.length > 0) {
      await tx.execute(sql`
        update workspace_interaction_revisions set revision = revision + 1, updated_at = now()
        where workspace_id = ${input.workspaceId}
      `);
    }
  }
  const ended = await rawRows<{ id: string }>(
    tx,
    sql`
    update sandbox_leases lease set
      liveness = 'draining',
      group_end_requested_at = now(),
      expires_at = now() - interval '1 millisecond',
      updated_at = now()
    where lease.workspace_id = ${input.workspaceId}
      ${groupFilter}
      and lease.backend = 'compute'
      and lease.liveness = 'warm'
      and lease.refcount = 0 and lease.turn_holders = 0 and lease.viewer_holders = 0
      and lease.reaper_hold_id is null
      and lease.archive_capture_id is null
      and not exists (select 1 from sandbox_lease_holders h where h.lease_id = lease.id)
    returning lease.id
  `,
  );
  return ended.length;
}

/**
 * End the compute group of a sandbox every chat of which is archived, as
 * deleting those chats would: its idle lease drains now, and the reaper
 * deletes the sandbox and revokes its agent's enrollment without a capture.
 * A sandbox is kept for the chats that work in it, and an archived chat does
 * no work. One restored later starts on a new sandbox, as a chat does whose
 * sandbox was never created.
 *
 * A chat is archived with its root (see `sessionArchivedSql`), and one that
 * still has work under way counts as in use whatever its archive state. A
 * group no chat names is left alone: it is not a chat's sandbox. True when the
 * group's end was asked for now; false when a chat still uses the sandbox,
 * its lease is held, or its end was already asked for. A turn that arrives
 * before the reaper claims the sandbox keeps it (the lease is re-armed).
 */
export async function endComputeGroupOfArchivedChats(
  db: Database,
  input: { workspaceId: string; sandboxGroupId: string },
  bound?: DatabaseWorkBound,
): Promise<boolean> {
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, input.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statements below get only the time left.
      await limit(scopedDb);
      const rows = await rawRows<{ unused: boolean }>(
        scopedDb,
        sql`select ${sandboxGroupOnlyOfArchivedChatsSql(input)} as unused`,
      );
      if (rows[0]?.unused !== true) return false;
      const ended = await requestComputeGroupEndTx(scopedDb, {
        workspaceId: input.workspaceId,
        sandboxGroupIds: [input.sandboxGroupId],
      });
      return ended > 0;
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    // A deleted workspace took its chats and leases with it.
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return false;
    }
    throw error;
  }
}

/**
 * Of one workspace's listed compute sandboxes, the ids the orphan sweep can
 * pass over: the records name the sandbox ({@link computeSandboxNamed}) and it
 * is not one whose chats are all archived ({@link endComputeGroupOfArchivedChats}).
 * One read for a page of sandboxes, so the exact checks run only for the rest.
 *
 * A read only, and never evidence of an orphan: a sandbox missing from the
 * answer (unnamed, unused, or in a deleted workspace) is for the exact checks
 * to decide.
 */
export async function computeSandboxesInUse(
  db: Database,
  input: {
    workspaceId: string;
    sandboxes: readonly { sandboxId: string; sandboxGroupId: string; enrollmentId: string }[];
  },
  bound?: DatabaseWorkBound,
): Promise<string[]> {
  if (input.sandboxes.length === 0) return [];
  const candidate = {
    workspaceId: input.workspaceId,
    sandboxGroupId: sql`candidate.sandbox_group_id`,
    enrollmentId: sql`candidate.enrollment_id`,
    sandboxId: sql`candidate.sandbox_id`,
  };
  const scoped = withinWorkBound(db, bound, (boundedDb, limit) =>
    withWorkspaceRls(boundedDb, input.workspaceId, async (scopedDb) => {
      // The tenancy lock is held: the statement below gets only the time left.
      await limit(scopedDb);
      // Index lookups by id whatever the values: keep one plan per connection.
      // Left to choose, PostgreSQL would plan each small page again.
      if (keepsPreparedPlans(db)) {
        await scopedDb.execute(
          sql`select pg_catalog.set_config('plan_cache_mode', 'force_generic_plan', true)`,
        );
      }
      const rows = await rawRows<{ sandbox_id: string }>(
        scopedDb,
        sql`select candidate.sandbox_id
          from unnest(
            ${new Param(input.sandboxes.map((sandbox) => sandbox.sandboxId))}::text[],
            ${new Param(input.sandboxes.map((sandbox) => sandbox.sandboxGroupId))}::uuid[],
            ${new Param(input.sandboxes.map((sandbox) => sandbox.enrollmentId))}::text[]
          ) as candidate(sandbox_id, sandbox_group_id, enrollment_id)
          where ${computeSandboxNamedSql(candidate)}
            and not ${sandboxGroupOnlyOfArchivedChatsSql(candidate)}`,
      );
      return rows.map((row) => row.sandbox_id);
    }),
  );
  try {
    return await scoped;
  } catch (error) {
    // A deleted workspace uses nothing.
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return [];
    }
    throw error;
  }
}

/**
 * Whether a sandbox group is named by chats that are all archived (the rule
 * of {@link endComputeGroupOfArchivedChats}): each archived by the Archive
 * action at least {@link ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS} ago or stored by
 * the idle archiver, a sub-chat with its root, and none with work under way.
 * False for a group no chat names. Migration 1404's inventory repeats it.
 * `offset 0` keeps PostgreSQL from planning each correlated EXISTS a second
 * time as a hashed scan of the whole workspace, which is never used here.
 */
function sandboxGroupOnlyOfArchivedChatsSql(input: {
  workspaceId: string;
  sandboxGroupId: string | SQL;
}): SQL {
  const chat = sql`chat`;
  const root = sql`root`;
  // Archived for a day: a chat restored sooner, by Undo or later, returns
  // with the sandbox it had. One stored by the idle archiver (no archived_at)
  // was unused for weeks already.
  const archived = (alias: SQL) =>
    sql`(${sessionArchivedSql(alias)} and (${alias}.archived_at is null
      or ${alias}.archived_at <= now() - make_interval(secs => ${ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS})))`;
  return sql`(exists (
      select 1 from sessions chat
      where chat.workspace_id = ${input.workspaceId}
        and chat.sandbox_group_id = ${input.sandboxGroupId}
      offset 0
    ) and not exists (
      select 1 from sessions chat
      left join sessions root
        on root.workspace_id = chat.workspace_id
       and root.id = chat.root_session_id
      where chat.workspace_id = ${input.workspaceId}
        and chat.sandbox_group_id = ${input.sandboxGroupId}
        and (
          chat.status in ('queued', 'running', 'requires_action', 'recovering',
            'waiting_capacity')
          or not (
            ${archived(chat)}
            or (root.id is not null and ${archived(root)})
          )
        )
      offset 0
    ))`;
}

export type ColdSandboxOfArchivedChats = {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
};

/**
 * True while a retained process row over alias `process` must stay: it still
 * runs, or it is a supervised command whose output has not been captured yet
 * (the database refuses to delete that evidence).
 */
export function retainedProcessEvidenceKeptSql(process: SQL): SQL {
  return sql`(${process}.state = 'active' or (${process}.provider_command ? 'supervision'
    and ${process}.state <> 'lost'
    and (${process}.supervision_receipt is null or not ${process}.supervision_output_captured)))`;
}

/**
 * Delete the settled command records of sandboxes about to be forgotten, so
 * their lease rows can go. A finished or lost process names the workspace
 * write that started it, which deleting the lease removes; its background
 * command and closed terminal name the process in turn. The caller has
 * already checked that none of them still runs.
 */
export async function deleteSettledRetainedProcessesOfLeasesTx(
  tx: Database,
  leaseIds: SQL,
): Promise<void> {
  const processIds = sql`(select process.id from sandbox_retained_processes process
    where process.lease_id in ${leaseIds})`;
  await tx.execute(
    sql`delete from session_background_commands where retained_process_id in ${processIds}`,
  );
  await tx.execute(
    sql`delete from sandbox_pty_sessions where retained_process_id in ${processIds}`,
  );
  await tx.execute(sql`delete from sandbox_retained_processes where lease_id in ${leaseIds}`);
}

/**
 * Cold sandboxes of a backend other than compute (a stopped Modal or Docker
 * box with its saved workspace) whose chats are all archived, by
 * {@link sandboxGroupOnlyOfArchivedChatsSql}'s rule, in key order after
 * `after`. Routing ids only; {@link forgetColdSandboxOfArchivedChats} checks
 * again before it forgets one.
 */
export async function listColdSandboxesOfArchivedChats(
  db: Database,
  input: { after?: { workspaceId: string; sandboxGroupId: string } | null; limit: number },
): Promise<ColdSandboxOfArchivedChats[]> {
  const rows = await rawRows<{
    account_id: string;
    workspace_id: string;
    sandbox_group_id: string;
  }>(
    db,
    sql`select account_id, workspace_id, sandbox_group_id
      from opengeni_private.cold_sandboxes_of_archived_chats_v1(
        ${ARCHIVED_CHAT_SANDBOX_KEPT_SECONDS}::integer,
        ${input.after?.workspaceId ?? null}::uuid,
        ${input.after?.sandboxGroupId ?? null}::uuid,
        ${input.limit}::integer
      )`,
  );
  return rows.map((row) => ({
    accountId: row.account_id,
    workspaceId: row.workspace_id,
    sandboxGroupId: row.sandbox_group_id,
  }));
}

/**
 * Forget the cold sandbox of chats that are all archived, as deleting those
 * chats does: its lease rows go, with the saved workspace they name. The
 * checkpoint ledger then deletes the provider snapshots nothing names any
 * more (`gcSandboxCheckpointArtifacts`), and a chat restored later starts on
 * a new sandbox, as one does whose sandbox was never created.
 *
 * Only a group whose every lease is cold and unheld, with no unsettled
 * workspace write, running command or open terminal, is forgotten; anything
 * else (a turn that arrived, a lock another writer holds) leaves it for a
 * later pass. True when it was forgotten now.
 */
export async function forgetColdSandboxOfArchivedChats(
  db: Database,
  input: ColdSandboxOfArchivedChats,
): Promise<boolean> {
  try {
    return await withRlsContext(
      db,
      { accountId: input.accountId, workspaceId: input.workspaceId },
      async (scopedDb) =>
        await scopedDb.transaction(async (txRaw) => {
          const tx = txRaw as unknown as Database;
          const leases = await rawRows<{ id: string; forgettable: boolean }>(
            tx,
            sql`
            select lease.id,
              (lease.liveness = 'cold' and lease.backend not in ('compute', 'selfhosted')
                and lease.refcount = 0 and lease.turn_holders = 0 and lease.viewer_holders = 0
                and lease.instance_id is null and lease.archive_capture_id is null
                and lease.reaper_hold_id is null and lease.rotation_requested_at is null
                and lease.provider_deadline_at is null) as forgettable
            from sandbox_leases lease
            where lease.workspace_id = ${input.workspaceId}
              and lease.sandbox_group_id = ${input.sandboxGroupId}
            for update nowait
          `,
          );
          if (leases.length === 0 || leases.some((lease) => !lease.forgettable)) return false;
          const leaseIds = sql`(${sql.join(
            leases.map((lease) => sql`${lease.id}::uuid`),
            sql`, `,
          )})`;
          const [state] = await rawRows<{ unused: boolean; busy: boolean }>(
            tx,
            sql`select ${sandboxGroupOnlyOfArchivedChatsSql(input)} as unused,
              (exists (select 1 from sandbox_lease_holders h where h.lease_id in ${leaseIds})
                or exists (select 1 from sandbox_workspace_mutation_admissions admission
                  where admission.lease_id in ${leaseIds} and admission.settled_at is null)
                or exists (select 1 from sandbox_retained_processes process
                  where process.lease_id in ${leaseIds} and ${retainedProcessEvidenceKeptSql(sql`process`)})
                or exists (select 1 from sandbox_retained_processes process
                  join session_background_commands command
                    on command.retained_process_id = process.id
                  where process.lease_id in ${leaseIds}
                    and command.state in ('running', 'stopping'))
                or exists (select 1 from sandbox_pty_sessions pty
                  where pty.workspace_id = ${input.workspaceId}
                    and pty.sandbox_group_id = ${input.sandboxGroupId}
                    and pty.status = 'open')) as busy`,
          );
          if (state?.unused !== true || state.busy) return false;
          await deleteSettledRetainedProcessesOfLeasesTx(tx, leaseIds);
          await tx.execute(sql`delete from sandbox_leases where id in ${leaseIds}`);
          return true;
        }),
    );
  } catch (error) {
    // Another writer holds the lease (55P03), or a row still names it: leave it
    // for a later pass, as deleting the chats would.
    let current: unknown = error;
    for (let depth = 0; depth < 8 && current; depth += 1) {
      const code =
        typeof current === "object" && "code" in current
          ? (current as { code?: unknown }).code
          : undefined;
      if (code === "55P03" || code === "23503") return false;
      current =
        typeof current === "object" && "cause" in current
          ? (current as { cause?: unknown }).cause
          : undefined;
    }
    if (error instanceof Error && error.message === `Workspace not found: ${input.workspaceId}`) {
      return false;
    }
    throw error;
  }
}

/** A browser or desktop on a compute sandbox whose chat or workspace was deleted. */
export const COMPUTE_GROUP_ENDED = "sandbox_deleted";
