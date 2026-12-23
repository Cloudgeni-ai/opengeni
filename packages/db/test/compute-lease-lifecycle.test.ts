import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  accrueWarmSeconds,
  acquireLease,
  bootstrapWorkspace,
  commitWarmingToWarm,
  computeSandboxNamed,
  computeSandboxesInUse,
  computeSandboxOfEnrollment,
  createDb,
  createSandboxEnrollment,
  createSession,
  deleteSessionTreeIfQuiescent,
  endComputeGroupOfArchivedChats,
  forgetColdSandboxOfArchivedChats,
  forceDrainOverLimitViewerOnlyBoxes,
  listColdSandboxesOfArchivedChats,
  MANAGED_BROWSER_SESSION_CAPABILITIES,
  openSandboxAgentLink,
  releaseLeaseHolder,
  reapStaleLeaseHolders,
  reapStaleLeaseHoldersGlobal,
  recordAbandonedDirectConnectedMachineCommand,
  recordComputeSandboxPower,
  readLease,
  computeHostHandingOff,
  COMPUTE_HAND_OFF_UNWAKEABLE_MS,
  revokeSandboxEnrollment,
  type Database,
  type DbClient,
} from "../src/index";

// 0859: Opengeni compute sleeps an idle sandbox itself and keeps its
// memory and disk, so a compute lease is never drained for being idle. It
// stays warm without holders until its group ends (session or workspace
// deletion asks for the teardown) or it rotates. Other backends drain exactly
// as before. Runs as opengeni_app so FORCE RLS applies.

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("compute-lease-lifecycle");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[compute-lease-lifecycle] postgres unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

async function fixture(backend: "compute" | "modal") {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "compute-lease-test",
    accountExternalId: id,
    accountName: "Compute lease test",
    workspaceExternalSource: "compute-lease-test",
    workspaceExternalId: id,
    workspaceName: "Compute lease test",
    subjectId: `subject-${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: backend,
  });
  const ids = {
    accountId: grant.accountId,
    workspaceId,
    sandboxGroupId: session.sandboxGroupId,
  };
  await acquireLease(db, {
    computePolicy: "unbounded_test_fixture",
    ...ids,
    kind: "turn",
    holderId: "turn-1",
    backend,
    leaseTtlMs: 45_000,
  });
  await commitWarmingToWarm(db, {
    ...ids,
    expectedEpoch: 0,
    instanceId: `${backend}-box`,
    leaseTtlMs: 45_000,
  });
  return { grant, session, ids };
}

async function readRow(workspaceId: string, groupId: string) {
  const [row] = await admin<{ liveness: string; expires_at: Date; refcount: number }[]>`
    select liveness, expires_at, refcount from sandbox_leases
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return row;
}

async function releaseLastHolder(ids: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
}) {
  return await releaseLeaseHolder(db, {
    ...ids,
    kind: "turn",
    holderId: "turn-1",
    idleGraceMs: 0,
  });
}

describe("compute leases and idle drain", () => {
  test("a compute lease stays warm when its last holder leaves; Modal still drains", async () => {
    if (!available) return;
    const compute = await fixture("compute");
    const modal = await fixture("modal");
    expect((await releaseLastHolder(compute.ids))?.liveness).toBe("warm");
    expect((await releaseLastHolder(modal.ids))?.liveness).toBe("draining");
  }, 60_000);

  test("neither the workspace sweep nor the global reaper idles a compute lease out", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    await releaseLastHolder(ids);
    const sweep = await reapStaleLeaseHolders(db, {
      workspaceId: ids.workspaceId,
      viewerHolderTtlMs: 90_000,
      idleGraceMs: 0,
    });
    expect(sweep.drained.some((row) => row.sandboxGroupId === ids.sandboxGroupId)).toBe(false);
    const global = await reapStaleLeaseHoldersGlobal(db, {
      viewerHolderTtlMs: 90_000,
      turnHolderTtlMs: 90_000,
      idleGraceMs: 0,
    });
    expect(global.some((row) => row.sandboxGroupId === ids.sandboxGroupId)).toBe(false);
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
  }, 60_000);

  test("the global reaper still drains a compute lease that must rotate", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    await releaseLastHolder(ids);
    // The holder recount happens in the reaper itself: restore a stale count so
    // its idle transition is what decides.
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'operator', refcount = 1
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    await reapStaleLeaseHoldersGlobal(db, {
      viewerHolderTtlMs: 90_000,
      turnHolderTtlMs: 90_000,
      idleGraceMs: 0,
    });
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("draining");
  }, 60_000);

  test("the warm-seconds cap never force-drains a compute lease", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    await releaseLastHolder(ids);
    const forced = await forceDrainOverLimitViewerOnlyBoxes(db, {
      workspaceId: ids.workspaceId,
      enforceBalance: false,
      maxWarmSecondsPerWorkspace: 0,
      idleGraceMs: 0,
    });
    expect(forced.drained.some((row) => row.sandboxGroupId === ids.sandboxGroupId)).toBe(false);
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
  }, 60_000);

  test("deleting the chat ends the compute group: its lease drains now", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    const first = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(first.status).toBe("live_sandboxes");
    const row = await readRow(ids.workspaceId, ids.sandboxGroupId);
    expect(row?.liveness).toBe("draining");
    expect(row!.expires_at.getTime()).toBeLessThan(Date.now());
    // The drain is marked as a group end, so the reaper deletes without capture.
    expect(await groupEndRequestedAt(ids)).not.toBeNull();
    // The reaper's teardown deletes the sandbox and settles the lease cold.
    await admin`
      update sandbox_leases set liveness = 'cold', instance_id = null
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    const second = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(second.status).toBe("deleted");
  }, 60_000);

  test("a command abandoned on the chat's own sandbox does not hold its deletion; a running one does", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    const enrollmentId = crypto.randomUUID();
    await createSandboxEnrollment(db, {
      ...ids,
      enrollmentId,
      hasDisplay: false,
      workspaceRoot: "/workspace",
    });
    // A direct terminal request lost its command to an agent restart and
    // handed it to the ledger with a stop request.
    const command = await recordAbandonedDirectConnectedMachineCommand(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      commandId: crypto.randomUUID(),
      controlWorkspaceId: ids.workspaceId,
      enrollmentId,
      connectionInstanceId: "launch",
      opId: "op-1",
      command: "sleep 600",
    });
    expect(command.state).toBe("stopping");
    await releaseLastHolder(ids);
    const remove = () =>
      deleteSessionTreeIfQuiescent(db, {
        workspaceId: ids.workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
      });
    // A command the user still runs keeps the chat, as on any machine.
    await admin`update session_background_commands
      set state = 'running', cancel_requested_at = null, cancel_requested_by = null
      where id = ${command.id}`;
    expect((await remove()).status).toBe("active_background_commands");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    // Once it is only waiting to be stopped, the group ends: deleting the
    // sandbox stops it, and the tree waits for that as for any live sandbox.
    await admin`update session_background_commands
      set state = 'stopping', cancel_requested_at = now(), cancel_requested_by = 'test'
      where id = ${command.id}`;
    expect((await remove()).status).toBe("live_sandboxes");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("draining");
    await admin`
      update sandbox_leases set liveness = 'cold', instance_id = null
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    expect((await remove()).status).toBe("deleted");
    const [left] = await admin<{ count: number }[]>`
      select count(*)::int as count from session_background_commands where id = ${command.id}`;
    expect(left?.count).toBe(0);
  }, 60_000);

  test("a command abandoned on another machine still holds the deletion until it settles", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    await recordAbandonedDirectConnectedMachineCommand(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      commandId: crypto.randomUUID(),
      controlWorkspaceId: ids.workspaceId,
      enrollmentId: crypto.randomUUID(),
      connectionInstanceId: "launch",
      opId: "op-1",
      command: "sleep 600",
    });
    await releaseLastHolder(ids);
    const result = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(result.status).toBe("active_background_commands");
  }, 60_000);

  test("deleting the chat ends the browser and desktop an agent left open on its sandbox", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    const opened = await openInteractions(ids);
    const first = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(first.status).toBe("live_sandboxes");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("draining");
    expect(await groupEndRequestedAt(ids)).not.toBeNull();
    const [browser] = await admin<
      { lifecycle: string; failure_code: string; controller_id: string | null }[]
    >`
      select lifecycle, failure_code, controller_id from browser_sessions where id = ${opened.browserId}`;
    expect(browser).toEqual({
      lifecycle: "lost",
      failure_code: "sandbox_deleted",
      controller_id: null,
    });
    const [computer] = await admin<{ lifecycle: string; failure_code: string }[]>`
      select lifecycle, failure_code from computer_sessions where id = ${opened.computerId}`;
    expect(computer).toEqual({ lifecycle: "lost", failure_code: "sandbox_deleted" });
    const [holders] = await admin<{ n: number }[]>`
      select count(*)::int as n from sandbox_lease_holders where lease_id = ${opened.leaseId}`;
    expect(holders!.n).toBe(0);
    await admin`
      update sandbox_leases set liveness = 'cold', instance_id = null
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    const second = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(second.status).toBe("deleted");
  }, 60_000);

  test("a browser mid-operation, or another holder, keeps the group until it settles", async () => {
    if (!available) return;
    for (const blocker of ["operation", "viewer"] as const) {
      const { grant, session, ids } = await fixture("compute");
      await releaseLastHolder(ids);
      const opened = await openInteractions(ids);
      if (blocker === "operation") {
        await admin`insert into interaction_operations (operation_id, account_id, workspace_id,
            resource_kind, resource_id, kind, request_digest, state, controller_generation,
            actor_subject_id, dispatched_at)
          values (${crypto.randomUUID()}, ${ids.accountId}, ${ids.workspaceId}, 'browser_session',
            ${opened.browserId}, 'suspend', ${"b".repeat(64)}, 'dispatched',
            ${opened.browserGeneration}, 'fixture-human', now())`;
      } else {
        await admin`insert into sandbox_lease_holders (account_id, workspace_id, lease_id, kind,
            holder_id, last_heartbeat_at)
          values (${ids.accountId}, ${ids.workspaceId}, ${opened.leaseId}, 'direct',
            ${`direct:${crypto.randomUUID()}`}, now())`;
        await admin`update sandbox_leases set refcount = 3 where id = ${opened.leaseId}`;
      }
      const result = await deleteSessionTreeIfQuiescent(db, {
        workspaceId: ids.workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
      });
      expect(result.status).toBe("live_sandboxes");
      expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
      expect(await groupEndRequestedAt(ids)).toBeNull();
      const [browser] = await admin<{ lifecycle: string }[]>`
        select lifecycle from browser_sessions where id = ${opened.browserId}`;
      expect(browser!.lifecycle).toBe("active");
    }
  }, 60_000);

  test("a browser that starts suspending while the deletion waits for it keeps the group", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    const opened = await openInteractions(ids);
    // A suspend prepares as the browser code does: it locks the browser, records
    // its operation and moves it to suspending, and commits only once the
    // deletion is waiting for that browser.
    let commitPreparation!: () => void;
    const preparationMayCommit = new Promise<void>((resolve) => {
      commitPreparation = resolve;
    });
    let preparationLocked!: () => void;
    const locked = new Promise<void>((resolve) => {
      preparationLocked = resolve;
    });
    const preparation = admin.begin(async (tx) => {
      await tx`select id from browser_sessions where id = ${opened.browserId} for update`;
      await tx`insert into interaction_operations (operation_id, account_id, workspace_id,
          resource_kind, resource_id, kind, request_digest, state, controller_generation,
          actor_subject_id)
        values (${crypto.randomUUID()}, ${ids.accountId}, ${ids.workspaceId}, 'browser_session',
          ${opened.browserId}, 'suspend', ${"c".repeat(64)}, 'prepared',
          ${opened.browserGeneration}, 'fixture-human')`;
      await tx`update browser_sessions set lifecycle = 'suspending' where id = ${opened.browserId}`;
      preparationLocked();
      await preparationMayCommit;
    });
    await locked;
    const deletion = deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    const waitingStartedAt = Date.now();
    for (;;) {
      const [waiting] = await admin<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query like '%browser_sessions%'`;
      if (waiting!.n > 0) break;
      if (Date.now() - waitingStartedAt > 10_000) throw new Error("the deletion never waited");
      await Bun.sleep(20);
    }
    commitPreparation();
    await preparation;
    const result = await deletion;
    expect(result.status).toBe("live_sandboxes");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    expect(await groupEndRequestedAt(ids)).toBeNull();
    const [browser] = await admin<{ lifecycle: string }[]>`
      select lifecycle from browser_sessions where id = ${opened.browserId}`;
    expect(browser!.lifecycle).toBe("suspending");
    const [computer] = await admin<{ lifecycle: string }[]>`
      select lifecycle from computer_sessions where id = ${opened.computerId}`;
    expect(computer!.lifecycle).toBe("active");
    const [holders] = await admin<{ n: number }[]>`
      select count(*)::int as n from sandbox_lease_holders where lease_id = ${opened.leaseId}`;
    expect(holders!.n).toBe(2);
  }, 60_000);

  test("a compute lease with a live holder is not ended by a deletion attempt", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    const result = await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(result.status).not.toBe("deleted");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
  }, 60_000);

  test("a lease re-armed after a deletion attempt forgets the group end", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    await deleteSessionTreeIfQuiescent(db, {
      workspaceId: ids.workspaceId,
      sessionId: session.id,
      subjectId: grant.subjectId,
    });
    expect(await groupEndRequestedAt(ids)).not.toBeNull();
    // A verified live box (as the turn that warmed it records).
    await admin`
      update sandbox_leases set resume_state = jsonb_set(
        jsonb_set(resume_state, '{opengeniRecovery,workspace,status}', '"ready"'),
        '{opengeniRecovery,provider}',
        jsonb_build_object('status', 'exists', 'instanceId', instance_id, 'observedAt', now()::text))
        || jsonb_build_object('opengeniProviderInstanceId', instance_id)
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    const arrival = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...ids,
      kind: "turn",
      holderId: "turn-2",
      backend: "compute",
      leaseTtlMs: 45_000,
    });
    expect(arrival.role).toBe("rearmed");
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    expect(await groupEndRequestedAt(ids)).toBeNull();
  }, 60_000);
});

// A compute sandbox is kept for the chats that work in it. Once every one of
// them is archived, its group ends as it does when they are deleted; a chat
// restored later starts on a new sandbox.
describe("the compute sandbox of archived chats", () => {
  /** A second chat working in the first one's sandbox. */
  async function sharing(
    grant: { accountId: string; subjectId: string },
    ids: { workspaceId: string; sandboxGroupId: string },
    parent?: { id: string },
  ) {
    return await createSession(db, {
      accountId: grant.accountId,
      workspaceId: ids.workspaceId,
      initialMessage: "",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "compute",
      sandboxGroupId: ids.sandboxGroupId,
      ...(parent ? { parentSessionId: parent.id } : {}),
    });
  }

  /** Archived 25 hours ago: past the day its sandbox is kept for. */
  async function archive(workspaceId: string, sessionId: string) {
    await admin`update sessions set archived_at = now() - interval '25 hours'
      where workspace_id = ${workspaceId} and id = ${sessionId}`;
  }

  test("a chat archived less than a day ago keeps its sandbox", async () => {
    if (!available) return;
    const { session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    // Within Undo, just past it, and an hour short of a day.
    for (const ago of ["0 seconds", "14 seconds", "23 hours"]) {
      await admin`update sessions set archived_at = now() - ${ago}::interval
        where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
      expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(false);
      expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    }
    await admin`update sessions set archived_at = now() - interval '24 hours 1 minute'
      where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
  }, 60_000);

  test("ends once its only chat is archived, and not before", async () => {
    if (!available) return;
    const { session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(false);
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    await archive(ids.workspaceId, session.id);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
    const row = await readRow(ids.workspaceId, ids.sandboxGroupId);
    expect(row?.liveness).toBe("draining");
    expect(row!.expires_at.getTime()).toBeLessThan(Date.now());
    // Marked as a group end, so the reaper deletes without a capture.
    expect(await groupEndRequestedAt(ids)).not.toBeNull();
    // Asked once: the drain owns it from here.
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(false);
  }, 60_000);

  test("a chat stored by the idle archiver counts as archived", async () => {
    if (!available) return;
    const { session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    await admin`update sessions
      set content_archive_state = 'archiving', content_archive_started_at = now()
      where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
  }, 60_000);

  test("a shared sandbox stays while any chat that works in it is live", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    const other = await sharing(grant, ids);
    await releaseLastHolder(ids);
    await archive(ids.workspaceId, session.id);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(false);
    expect((await readRow(ids.workspaceId, ids.sandboxGroupId))?.liveness).toBe("warm");
    await archive(ids.workspaceId, other.id);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
  }, 60_000);

  test("a sub-chat is archived with its root chat", async () => {
    if (!available) return;
    const { grant, session, ids } = await fixture("compute");
    // The sub-chat carries no archive mark of its own.
    await sharing(grant, ids, session);
    await releaseLastHolder(ids);
    await archive(ids.workspaceId, session.id);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
  }, 60_000);

  test("an archived chat with work under way, or a held lease, keeps its sandbox", async () => {
    if (!available) return;
    const held = await fixture("compute");
    await archive(held.ids.workspaceId, held.session.id);
    // Its turn still holds the lease.
    expect(await endComputeGroupOfArchivedChats(db, held.ids)).toBe(false);
    expect((await readRow(held.ids.workspaceId, held.ids.sandboxGroupId))?.liveness).toBe("warm");

    const working = await fixture("compute");
    await releaseLastHolder(working.ids);
    await admin`update sessions set archived_at = now() - interval '25 hours', status = 'queued'
      where workspace_id = ${working.ids.workspaceId} and id = ${working.session.id}`;
    expect(await endComputeGroupOfArchivedChats(db, working.ids)).toBe(false);
  }, 60_000);

  test("a sandbox no chat names, or of another backend, is left alone", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    await releaseLastHolder(ids);
    expect(
      await endComputeGroupOfArchivedChats(db, {
        workspaceId: ids.workspaceId,
        sandboxGroupId: crypto.randomUUID(),
      }),
    ).toBe(false);
    const modal = await fixture("modal");
    await archive(modal.ids.workspaceId, modal.session.id);
    expect(await endComputeGroupOfArchivedChats(db, modal.ids)).toBe(false);
  }, 60_000);

  test("a chat restored before the sandbox is deleted keeps it", async () => {
    if (!available) return;
    const { session, ids } = await fixture("compute");
    await releaseLastHolder(ids);
    await archive(ids.workspaceId, session.id);
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(true);
    await admin`update sessions set archived_at = null
      where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
    // A verified live box (as the turn that warmed it records).
    await admin`
      update sandbox_leases set resume_state = jsonb_set(
        jsonb_set(resume_state, '{opengeniRecovery,workspace,status}', '"ready"'),
        '{opengeniRecovery,provider}',
        jsonb_build_object('status', 'exists', 'instanceId', instance_id, 'observedAt', now()::text))
        || jsonb_build_object('opengeniProviderInstanceId', instance_id)
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    const arrival = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...ids,
      kind: "turn",
      holderId: "turn-2",
      backend: "compute",
      leaseTtlMs: 45_000,
    });
    expect(arrival.role).toBe("rearmed");
    expect(await groupEndRequestedAt(ids)).toBeNull();
    expect(await endComputeGroupOfArchivedChats(db, ids)).toBe(false);
  }, 60_000);
});

async function groupEndRequestedAt(ids: { workspaceId: string; sandboxGroupId: string }) {
  const [row] = await admin<{ group_end_requested_at: Date | null }[]>`
    select group_end_requested_at from sandbox_leases
    where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
  return row?.group_end_requested_at ?? null;
}

// 1404: a stopped sandbox of another backend (a Modal box kept as its saved
// workspace) is forgotten under the same rule, as deleting its chats does, so
// the checkpoint ledger deletes the snapshot it named.
describe("the stopped sandbox of archived chats on other backends", () => {
  beforeAll(async () => {
    if (available) await grantDeferredRuntimeAccess(admin);
  });

  type Ids = { accountId: string; workspaceId: string; sandboxGroupId: string };

  /** A Modal sandbox stopped after its turn, saved as a current snapshot. */
  async function stopped() {
    const made = await fixture("modal");
    await releaseLastHolder(made.ids);
    const artifactId = crypto.randomUUID();
    const objectId = `im-${artifactId}`;
    const bytes = Buffer.from(
      `MODAL_SANDBOX_FS_SNAPSHOT_V1\n${JSON.stringify({ snapshot_id: objectId, workspace_persistence: "snapshot_filesystem" })}`,
    );
    const hash = createHash("sha256").update(bytes).digest("hex");
    const descriptor = {
      version: 2,
      kind: "provider_snapshot",
      revision: `wa2:1:${hash}`,
      archiveSha256: hash,
      archiveBytes: bytes.length,
      snapshotId: objectId,
      provider: "modal_snapshot_filesystem",
      workspacePersistence: "snapshot_filesystem",
    };
    const binding =
      '{"version":1,"serverUrl":"https://api.modal.com","workspaceName":"fixture","environment":"test"}';
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`;
      const [lease] = await tx<{ id: string; lease_epoch: number }[]>`
        select id, lease_epoch from sandbox_leases
        where workspace_id = ${made.ids.workspaceId}
          and sandbox_group_id = ${made.ids.sandboxGroupId}`;
      await tx`insert into sandbox_checkpoint_artifacts
        (account_id, workspace_id, sandbox_group_id, id, source_lease_id, source_lease_epoch,
         provenance, provider_backend, provider_binding_key, provider_binding, object_kind,
         object_id, archive_base64, archive_sha256, archive_bytes, descriptor,
         descriptor_revision, state, created_at)
        values (${made.ids.accountId}, ${made.ids.workspaceId}, ${made.ids.sandboxGroupId},
          ${artifactId}, ${lease!.id}, ${lease!.lease_epoch}, 'legacy_provider_adopted', 'modal',
          ${binding}, ${binding}::text::jsonb, 'modal_filesystem_snapshot', ${objectId},
          ${bytes.toString("base64")}, ${hash}, ${bytes.length},
          ${JSON.stringify(descriptor)}::text::jsonb, ${descriptor.revision}, 'current',
          now() - interval '2 days')`;
      // The lease names the snapshot as its saved workspace, as a drain's save does.
      await tx`update sandbox_leases set liveness = 'cold', instance_id = null,
          workspace_generation = greatest(workspace_generation, 1),
          archive_generation = coalesce(archive_generation, greatest(workspace_generation, 1)),
          resume_state = coalesce(resume_state, '{}'::jsonb) || jsonb_build_object(
            'sessionState', coalesce(resume_state -> 'sessionState', '{}'::jsonb)
              || jsonb_build_object(
                'workspaceArchive', ${bytes.toString("base64")}::text,
                'workspaceArchiveMeta', ${JSON.stringify(descriptor)}::text::jsonb)),
          current_checkpoint_artifact_id = ${artifactId}
        where id = ${lease!.id}`;
    });
    return { ...made, artifactId };
  }

  async function archive(workspaceId: string, sessionId: string, ago = "25 hours") {
    await admin`update sessions set archived_at = now() - ${ago}::interval
      where workspace_id = ${workspaceId} and id = ${sessionId}`;
  }

  async function listed(ids: Ids) {
    // Start just before this group, so other tests' candidates don't page it out.
    const page = await listColdSandboxesOfArchivedChats(db, {
      after: {
        workspaceId: ids.workspaceId,
        sandboxGroupId: "00000000-0000-0000-0000-000000000000",
      },
      limit: 1000,
    });
    return page.some(
      (entry) =>
        entry.workspaceId === ids.workspaceId && entry.sandboxGroupId === ids.sandboxGroupId,
    );
  }

  async function leaseCount(ids: Ids) {
    const [row] = await admin<{ count: number }[]>`
      select count(*)::int as count from sandbox_leases
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    return row!.count;
  }

  /** The checkpoint GC's claim, as the runtime role runs it. */
  async function collectable(artifactId: string) {
    const rows = await admin.begin(async (tx) => {
      await tx.unsafe("SET LOCAL ROLE opengeni_app");
      return await tx<{ id: string }[]>`
        select id from opengeni_private.claim_sandbox_checkpoint_artifacts(
          ${crypto.randomUUID()}::uuid, 500, 60000)`;
    });
    return rows.some((row) => row.id === artifactId);
  }

  test("is forgotten a day after its only chat is archived, and its snapshot collected", async () => {
    if (!available) return;
    const { session, ids, artifactId } = await stopped();
    expect(await listed(ids)).toBe(false);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(false);
    await archive(ids.workspaceId, session.id, "23 hours");
    expect(await listed(ids)).toBe(false);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(false);
    expect(await collectable(artifactId)).toBe(false);

    await archive(ids.workspaceId, session.id);
    expect(await listed(ids)).toBe(true);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(true);
    expect(await leaseCount(ids)).toBe(0);
    expect(await listed(ids)).toBe(false);
    expect(await collectable(artifactId)).toBe(true);

    // Restored later, the chat starts on a new sandbox.
    await admin`update sessions set archived_at = null
      where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
    const arrival = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...ids,
      kind: "turn",
      holderId: "turn-2",
      backend: "modal",
      leaseTtlMs: 45_000,
    });
    expect(arrival.role).toBe("spawner");
    expect(arrival.lease.currentCheckpointArtifactId).toBeNull();
  }, 60_000);

  test("a chat stored by the idle archiver counts as archived", async () => {
    if (!available) return;
    const { session, ids } = await stopped();
    await admin`update sessions
      set content_archive_state = 'archiving', content_archive_started_at = now()
      where workspace_id = ${ids.workspaceId} and id = ${session.id}`;
    expect(await listed(ids)).toBe(true);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(true);
  }, 60_000);

  test("stays while any chat that works in it is live, or while it runs", async () => {
    if (!available) return;
    const { grant, session, ids } = await stopped();
    const other = await createSession(db, {
      accountId: grant.accountId,
      workspaceId: ids.workspaceId,
      initialMessage: "",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "modal",
      sandboxGroupId: ids.sandboxGroupId,
    });
    await archive(ids.workspaceId, session.id);
    expect(await listed(ids)).toBe(false);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(false);
    await admin`update sessions set archived_at = now() - interval '25 hours', status = 'queued'
      where workspace_id = ${ids.workspaceId} and id = ${other.id}`;
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(false);
    expect(await leaseCount(ids)).toBe(1);

    // A box that is up (not cold) is the drain's to stop first.
    const warm = await fixture("modal");
    await archive(warm.ids.workspaceId, warm.session.id);
    expect(await listed(warm.ids)).toBe(false);
    expect(await forgetColdSandboxOfArchivedChats(db, warm.ids)).toBe(false);
    expect(await leaseCount(warm.ids)).toBe(1);
  }, 60_000);

  test("the inventory pages in key order after the given group", async () => {
    if (!available) return;
    const { session, ids } = await stopped();
    await archive(ids.workspaceId, session.id);
    expect(await listed(ids)).toBe(true);
    const after = await listColdSandboxesOfArchivedChats(db, { after: ids, limit: 1000 });
    expect(after.some((entry) => entry.sandboxGroupId === ids.sandboxGroupId)).toBe(false);
  }, 60_000);

  /**
   * A background command the chat ran in the sandbox: the workspace write that
   * started it, its retained process and its command record, in `state`.
   */
  async function ranCommand(ids: Ids, sessionId: string, state: "active" | "lost") {
    const processId = crypto.randomUUID();
    const admissionId = crypto.randomUUID();
    const actorId = crypto.randomUUID();
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.sandbox_recovery_protocol_v2', '1', true)`;
      const [lease] = await tx<{ id: string; lease_epoch: number }[]>`
        select id, lease_epoch from sandbox_leases
        where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
      const route = {
        account_id: ids.accountId,
        workspace_id: ids.workspaceId,
        session_id: sessionId,
        lease_id: lease!.id,
        sandbox_group_id: ids.sandboxGroupId,
        lease_epoch: lease!.lease_epoch,
        provider_backend: "modal",
        provider_instance_id: "sb-old",
        route_kind: "active",
        route_epoch: 0,
      };
      await tx`insert into sandbox_workspace_mutation_admissions ${tx({
        ...route,
        id: admissionId,
        actor_kind: "direct",
        actor_id: actorId,
        holder_kind: "direct",
        holder_id: `direct:${actorId}`,
        workspace_generation: 1,
        operation: "terminalExec",
        // A process that ended without settling its write leaves it rejected.
        provider_outcome: state === "active" ? "retained" : "rejected",
        settled_at: state === "active" ? null : new Date(),
      })}`;
      if (state === "active") {
        await tx`insert into sandbox_lease_holders ${tx({
          account_id: ids.accountId,
          workspace_id: ids.workspaceId,
          lease_id: lease!.id,
          kind: "process",
          holder_id: `process:${processId}`,
          subject_id: sessionId,
        })}`;
      }
      await tx`insert into sandbox_retained_processes ${tx({
        ...route,
        id: processId,
        parent_admission_id: admissionId,
        holder_id: `process:${processId}`,
        owner_actor_kind: "direct",
        owner_actor_id: actorId,
        provider_session_id: 1,
        state,
        settled_at: state === "active" ? null : new Date(),
        ...(state === "active" ? {} : { settlement_reason: "provider_instance_lost" }),
      })}`;
      await tx`insert into session_background_commands ${tx({
        id: processId,
        account_id: ids.accountId,
        workspace_id: ids.workspaceId,
        session_id: sessionId,
        provider: "managed",
        retained_process_id: processId,
        ...(state === "active"
          ? { state: "running" }
          : { state: "lost", settled_at: new Date(), settlement_reason: "provider_instance_lost" }),
      })}`;
    });
    return processId;
  }

  test("is forgotten with the records of commands that finished in it", async () => {
    if (!available) return;
    const { session, ids } = await stopped();
    const processId = await ranCommand(ids, session.id, "lost");
    await archive(ids.workspaceId, session.id);
    expect(await listed(ids)).toBe(true);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(true);
    expect(await leaseCount(ids)).toBe(0);
    const [left] = await admin<{ processes: number; commands: number }[]>`
      select
        (select count(*)::int from sandbox_retained_processes where id = ${processId}) as processes,
        (select count(*)::int from session_background_commands where id = ${processId}) as commands`;
    expect(left).toEqual({ processes: 0, commands: 0 });
  }, 60_000);

  test("stays while a command still runs in it", async () => {
    if (!available) return;
    const { session, ids } = await stopped();
    await ranCommand(ids, session.id, "active");
    await archive(ids.workspaceId, session.id);
    expect(await forgetColdSandboxOfArchivedChats(db, ids)).toBe(false);
    expect(await leaseCount(ids)).toBe(1);
  }, 60_000);

  test("deleting the chat takes the records of commands that finished in it", async () => {
    if (!available) return;
    const { grant, session, ids } = await stopped();
    const processId = await ranCommand(ids, session.id, "lost");
    expect(
      await deleteSessionTreeIfQuiescent(db, {
        workspaceId: ids.workspaceId,
        subjectId: grant.subjectId,
        sessionId: session.id,
      }),
    ).toMatchObject({ status: "deleted" });
    expect(await leaseCount(ids)).toBe(0);
    const [left] = await admin<{ count: number }[]>`
      select count(*)::int as count from sandbox_retained_processes where id = ${processId}`;
    expect(left!.count).toBe(0);
  }, 60_000);
});

describe("compute warm time follows the sandbox's sleep", () => {
  async function sleepingFixture() {
    const { ids, session } = await fixture("compute");
    const agentId = crypto.randomUUID();
    await createSandboxEnrollment(db, {
      ...ids,
      enrollmentId: agentId,
      hasDisplay: false,
      workspaceRoot: "/workspace",
    });
    // Warm since 300 s ago, never metered.
    await admin`
      update sandbox_leases set
        last_meter_at = null,
        resume_state = jsonb_set(resume_state, '{opengeniRecovery,restore,completedAt}',
          to_jsonb(${new Date(Date.now() - 300_000).toISOString()}::text))
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    const [lease] = await admin<{ lease_epoch: string }[]>`
      select lease_epoch from sandbox_leases
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    // The host's link session holds the agent under owner epoch 1.
    const claim = {
      workspaceId: ids.workspaceId,
      agentId,
      epoch: 1,
      connectionInstanceId: crypto.randomUUID(),
    };
    expect(await openSandboxAgentLink(db, { ...claim, leaseMs: 20_000 })).toMatchObject({
      opened: true,
    });
    const power = (asleep: boolean, sandboxId = "compute-box", from: typeof claim = claim) =>
      recordComputeSandboxPower(db, { ...from, sandboxId, asleep });
    const accrue = () =>
      accrueWarmSeconds(db, {
        ...ids,
        expectedEpoch: Number(lease!.lease_epoch),
        warmRateMicrosPerSecond: 0,
        billingMode: "usage_only",
      });
    /** Pretend the sandbox fell asleep this many seconds ago. */
    const backdateSleep = (seconds: number) => admin`
      update sandbox_leases set compute_asleep_since = now() - make_interval(secs => ${seconds})
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    return { ids, session, agentId, claim, power, accrue, backdateSleep };
  }

  test("no warm time accrues while asleep; the awake time before it still does", async () => {
    if (!available) return;
    const { power, accrue, backdateSleep } = await sleepingFixture();
    expect(await power(true)).toEqual({ accepted: true, changed: true });
    expect(await power(true)).toEqual({ accepted: true, changed: false });
    await backdateSleep(200);
    // Awake 100 s, then asleep 200 s: only the 100 s accrue.
    const first = await accrue();
    expect(first.seconds).toBeGreaterThanOrEqual(99);
    expect(first.seconds).toBeLessThanOrEqual(101);
    expect((await accrue()).accrued).toBe(false);
    expect(await power(false)).toEqual({ accepted: true, changed: true });
    expect((await accrue()).seconds).toBeLessThanOrEqual(1);
  }, 60_000);

  test("waking moves the cursor past the sleep, keeping unbilled awake time", async () => {
    if (!available) return;
    const { power, accrue, backdateSleep } = await sleepingFixture();
    await power(true);
    await backdateSleep(200);
    await power(false);
    const tick = await accrue();
    expect(tick.seconds).toBeGreaterThanOrEqual(99);
    expect(tick.seconds).toBeLessThanOrEqual(101);
  }, 60_000);

  test("waking makes the stops pending on its agent connection due, and nothing else", async () => {
    if (!available) return;
    const { ids, session, agentId, claim, power } = await sleepingFixture();
    const stop = async (connectionInstanceId: string) => {
      const commandId = crypto.randomUUID();
      await recordAbandonedDirectConnectedMachineCommand(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sessionId: session.id,
        commandId,
        controlWorkspaceId: ids.workspaceId,
        enrollmentId: agentId,
        connectionInstanceId,
        opId: `op-${commandId}`,
        command: "sleep 900",
      });
      return commandId;
    };
    const pending = await stop(claim.connectionInstanceId);
    const claimed = await stop(claim.connectionInstanceId);
    const otherConnection = await stop(crypto.randomUUID());
    // All backed off; one is under a live reconciler claim.
    await admin`
      update session_background_commands set reconcile_after = now() + interval '5 minutes'
      where session_id = ${session.id}`;
    await admin`
      update session_background_commands set reconcile_claim_id = gen_random_uuid(),
        reconcile_claimed_at = now()
      where id = ${claimed}`;
    const due = async () =>
      Object.fromEntries(
        (
          await admin<{ id: string; due: boolean }[]>`
            select id, reconcile_after <= now() as due from session_background_commands
            where session_id = ${session.id}`
        ).map((row) => [row.id, row.due]),
      );
    // Falling asleep changes nothing.
    expect(await power(true)).toEqual({ accepted: true, changed: true });
    expect(await due()).toEqual({ [pending]: false, [claimed]: false, [otherConnection]: false });
    // Waking makes only this connection's unclaimed stop due.
    expect(await power(false)).toEqual({ accepted: true, changed: true });
    expect(await due()).toEqual({ [pending]: true, [claimed]: false, [otherConnection]: false });
  }, 60_000);

  test("a host handing the sandbox off is recorded on its lease until it says it no longer is", async () => {
    if (!available) return;
    const { ids, claim } = await sleepingFixture();
    const report = (asleep: boolean, handingOff: boolean) =>
      recordComputeSandboxPower(db, { ...claim, sandboxId: "compute-box", asleep, handingOff });
    const lease = () => readLease(db, ids.workspaceId, ids.sandboxGroupId);
    expect(await report(true, false)).toEqual({ accepted: true, changed: true });
    expect(computeHostHandingOff(await lease())).toBe(false);
    expect(await report(true, true)).toEqual({ accepted: true, changed: true });
    const handingOff = await lease();
    expect(handingOff?.computeHandingOffSince).toBeInstanceOf(Date);
    expect(computeHostHandingOff(handingOff)).toBe(true);
    expect(await report(true, true)).toEqual({ accepted: true, changed: false });
    // A report older than any hand-off may refuse wakes counts for nothing.
    expect(
      computeHostHandingOff(
        handingOff,
        handingOff!.computeHandingOffSince!.getTime() + COMPUTE_HAND_OFF_UNWAKEABLE_MS,
      ),
    ).toBe(false);
    // Waking, or a state without it, clears it.
    expect(await report(false, false)).toEqual({ accepted: true, changed: true });
    expect((await lease())?.computeHandingOffSince).toBeNull();
    expect(computeHostHandingOff(await lease())).toBe(false);
  }, 60_000);

  test("only the lease's current sandbox reports for it", async () => {
    if (!available) return;
    const { power } = await sleepingFixture();
    expect(await power(true, "another-box")).toEqual({ accepted: true, changed: false });
  }, 60_000);

  test("only the agent's exact current claim reports: not an older epoch, not after revocation", async () => {
    if (!available) return;
    const { ids, agentId, claim, power } = await sleepingFixture();
    const asleepSince = async () => {
      const [row] = await admin<{ compute_asleep_since: Date | null }[]>`
        select compute_asleep_since from sandbox_leases
        where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
      return row?.compute_asleep_since ?? null;
    };
    // A later owner epoch opens the agent, then its sandbox reports awake.
    const newer = { ...claim, epoch: 2, connectionInstanceId: crypto.randomUUID() };
    expect(await openSandboxAgentLink(db, { ...newer, leaseMs: 20_000 })).toMatchObject({
      opened: true,
    });
    // The older session's delayed `asleep` lands after: refused, nothing changes.
    expect(await power(true)).toEqual({ accepted: false, changed: false });
    expect(await asleepSince()).toBeNull();
    expect(await power(true, "compute-box", newer)).toEqual({ accepted: true, changed: true });
    // A claim whose lease ran out no longer reports.
    await admin`update enrollments set connection_lease_expires_at = now() - interval '1 second'
      where id = ${agentId}`;
    expect(await power(false, "compute-box", newer)).toEqual({ accepted: false, changed: false });
    await admin`update enrollments set connection_lease_expires_at = now() + interval '20 seconds'
      where id = ${agentId}`;
    expect(
      await revokeSandboxEnrollment(db, { workspaceId: ids.workspaceId, enrollmentId: agentId }),
    ).toEqual({ revoked: true });
    expect(await power(false, "compute-box", newer)).toEqual({ accepted: false, changed: false });
    expect(await asleepSince()).not.toBeNull();
  }, 60_000);
});

describe("the compute orphan sweep's record check", () => {
  test("names the lease's box, and a group a creator is warming; nothing else", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    const enroll = async () => {
      const enrollmentId = crypto.randomUUID();
      await createSandboxEnrollment(db, {
        ...ids,
        enrollmentId,
        hasDisplay: false,
        workspaceRoot: "/workspace",
      });
      return enrollmentId;
    };
    const live = await enroll();
    const stray = await enroll();
    const named = (enrollmentId: string, sandboxId: string, workspaceId = ids.workspaceId) =>
      computeSandboxNamed(db, {
        workspaceId,
        sandboxGroupId: ids.sandboxGroupId,
        enrollmentId,
        sandboxId,
      });
    // The warm lease's box is "compute-box".
    expect(await named(live, "compute-box")).toBe(true);
    // A box the lease does not hold, under an active enrollment of the group.
    expect(await named(stray, "lost-box")).toBe(false);
    // The lease names its box by enrollment or sandbox id in its envelope too,
    // where the worker writes the provider state.
    await admin`update sandbox_leases
      set resume_state = jsonb_build_object('backendId', 'compute', 'sessionState',
        jsonb_build_object('providerState', jsonb_build_object(
          'enrollmentId', ${stray}::text, 'sandboxId', 'parked-box')))
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    expect(await named(stray, "lost-box")).toBe(true);
    expect(await named(live, "parked-box")).toBe(true);
    // While a creator warms the group, its new box is not yet on the lease.
    await admin`update sandbox_leases set liveness = 'warming', resume_state = null
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    expect(await named(stray, "new-box")).toBe(true);
    // A revoked enrollment and a workspace that no longer has it name nothing.
    await revokeSandboxEnrollment(db, { workspaceId: ids.workspaceId, enrollmentId: stray });
    expect(await named(stray, "new-box")).toBe(false);
    expect(await named(live, "compute-box", crypto.randomUUID())).toBe(false);
  }, 60_000);
});

describe("the compute orphan sweep's batch read", () => {
  test("vouches for exactly the sandboxes the two exact checks would leave alone", async () => {
    if (!available) return;
    const { grant, ids } = await fixture("compute");
    type Box = { sandboxId: string; sandboxGroupId: string; enrollmentId: string };
    const boxes = new Map<string, Box>();
    const box = async (
      label: string,
      change?: (box: Box, sessionId: string) => Promise<unknown>,
    ) => {
      const session = await createSession(db, {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        initialMessage: "",
        createdBy: { kind: "subject", subjectId: grant.subjectId },
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "compute",
      });
      const group = { ...ids, sandboxGroupId: session.sandboxGroupId };
      await acquireLease(db, {
        computePolicy: "unbounded_test_fixture",
        ...group,
        kind: "turn",
        holderId: "turn-1",
        backend: "compute",
        leaseTtlMs: 45_000,
      });
      const made = {
        sandboxId: `sbx-${label}`,
        sandboxGroupId: session.sandboxGroupId,
        enrollmentId: crypto.randomUUID(),
      };
      await commitWarmingToWarm(db, {
        ...group,
        expectedEpoch: 0,
        instanceId: made.sandboxId,
        leaseTtlMs: 45_000,
      });
      await releaseLastHolder(group);
      await createSandboxEnrollment(db, {
        ...group,
        enrollmentId: made.enrollmentId,
        hasDisplay: false,
        workspaceRoot: "/workspace",
      });
      boxes.set(label, made);
      await change?.(made, session.id);
    };
    const lease = (of: Box, change: Record<string, unknown>) =>
      admin`update sandbox_leases set ${admin(change)}
        where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${of.sandboxGroupId}`;
    const chat = (id: string, change: Record<string, unknown>) =>
      admin`update sessions set ${admin(change)}
        where workspace_id = ${ids.workspaceId} and id = ${id}`;
    const dayOld = new Date(Date.now() - 25 * 3_600_000);
    await box("live");
    await box("warming", (of) => lease(of, { liveness: "warming", instance_id: null }));
    await box("moved-on", (of) => lease(of, { instance_id: "another-box" }));
    await box("by-enrollment", (of) =>
      lease(of, {
        instance_id: "another-box",
        resume_state: admin.json({
          sessionState: { providerState: { enrollmentId: of.enrollmentId } },
        }),
      }),
    );
    await box("by-sandbox-id", (of) =>
      lease(of, {
        instance_id: "another-box",
        resume_state: admin.json({ sessionState: { providerState: { sandboxId: of.sandboxId } } }),
      }),
    );
    await box("revoked", (of) =>
      revokeSandboxEnrollment(db, {
        workspaceId: ids.workspaceId,
        enrollmentId: of.enrollmentId,
      }),
    );
    await box("archived", (_, id) => chat(id, { archived_at: dayOld }));
    await box("archived-today", (_, id) => chat(id, { archived_at: new Date() }));
    await box("archived-running", (_, id) =>
      chat(id, { archived_at: dayOld, status: "requires_action" }),
    );
    await box("no-chat", (_, id) => chat(id, { sandbox_group_id: crypto.randomUUID() }));
    // Another live box's enrollment under this group, and a box never recorded.
    boxes.set("wrong-group", {
      ...boxes.get("live")!,
      sandboxId: "sbx-wrong-group",
      sandboxGroupId: boxes.get("archived")!.sandboxGroupId,
    });
    boxes.set("unknown", {
      sandboxId: "sbx-unknown",
      sandboxGroupId: crypto.randomUUID(),
      enrollmentId: crypto.randomUUID(),
    });

    const all = [...boxes.values()];
    const inUse = new Set(
      await computeSandboxesInUse(db, { workspaceId: ids.workspaceId, sandboxes: all }),
    );
    // Asked last: ending a group changes its lease.
    const exact = new Set<string>();
    for (const of of all) {
      const identity = { workspaceId: ids.workspaceId, ...of };
      if (!(await computeSandboxNamed(db, identity))) continue;
      if (!(await endComputeGroupOfArchivedChats(db, identity))) exact.add(of.sandboxId);
    }
    expect([...inUse].sort()).toEqual([...exact].sort());
    expect([...inUse].sort()).toEqual(
      [
        "archived-running",
        "archived-today",
        "by-enrollment",
        "by-sandbox-id",
        "live",
        "no-chat",
        "warming",
      ].map((label) => `sbx-${label}`),
    );
    // Another workspace, a deleted one and an empty page vouch for nothing.
    const other = await fixture("compute");
    for (const workspaceId of [other.ids.workspaceId, crypto.randomUUID()]) {
      expect(await computeSandboxesInUse(db, { workspaceId, sandboxes: all })).toEqual([]);
    }
    expect(
      await computeSandboxesInUse(db, { workspaceId: ids.workspaceId, sandboxes: [] }),
    ).toEqual([]);
    // Past its deadline the read fails; it never answers "none".
    await expect(
      computeSandboxesInUse(
        db,
        { workspaceId: ids.workspaceId, sandboxes: all },
        { deadlineAtMs: Date.now() - 1 },
      ),
    ).rejects.toThrow();
  }, 60_000);

  test("leaves its connection's settings as they were", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    const single = createDb(shared!.appUrl, { max: 1 });
    const settings = async () => [
      ...(await single.db.execute(sql`select pg_backend_pid() as connection,
        current_setting('plan_cache_mode') as plans,
        current_setting('statement_timeout') as statement_timeout`)),
    ];
    try {
      const before = await settings();
      const sandboxes = [
        {
          sandboxId: "sbx-any",
          sandboxGroupId: crypto.randomUUID(),
          enrollmentId: crypto.randomUUID(),
        },
      ];
      for (const bound of [undefined, { deadlineAtMs: Date.now() + 30_000 }]) {
        await computeSandboxesInUse(single.db, { workspaceId: ids.workspaceId, sandboxes }, bound);
        expect(await settings()).toEqual(before);
      }
    } finally {
      await single.close();
    }
  });
});

describe("the sandbox an enrollment runs in", () => {
  test("is the box its group's lease names for it; nothing for anything else", async () => {
    if (!available) return;
    const { ids } = await fixture("compute");
    const enrollmentId = crypto.randomUUID();
    await createSandboxEnrollment(db, {
      ...ids,
      enrollmentId,
      hasDisplay: false,
      workspaceRoot: "/workspace",
    });
    const of = (id: string, workspaceId = ids.workspaceId) =>
      computeSandboxOfEnrollment(db, { workspaceId, enrollmentId: id });
    const envelope = (providerState: Record<string, string>) => admin`update sandbox_leases
      set resume_state = jsonb_build_object('backendId', 'compute', 'sessionState',
        jsonb_build_object('providerState', ${admin.json(providerState)}::jsonb))
      where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
    // The lease names the enrollment and its box.
    await envelope({ enrollmentId, sandboxId: "parked-box" });
    expect(await of(enrollmentId)).toBe("parked-box");
    // Without a box in the envelope, the lease's instance is the box.
    await envelope({ enrollmentId });
    expect(await of(enrollmentId)).toBe("compute-box");
    // The lease runs another enrollment: this one is in no sandbox.
    await envelope({ enrollmentId: crypto.randomUUID(), sandboxId: "other-box" });
    expect(await of(enrollmentId)).toBeNull();
    // Not an enrollment id, another workspace, a revoked enrollment: nothing.
    await envelope({ enrollmentId, sandboxId: "parked-box" });
    expect(await of("not-an-enrollment")).toBeNull();
    expect(await of(enrollmentId, crypto.randomUUID())).toBeNull();
    await revokeSandboxEnrollment(db, { workspaceId: ids.workspaceId, enrollmentId });
    expect(await of(enrollmentId)).toBeNull();
  }, 60_000);
});

/** The browser (shown in a desktop) an agent opened on the chat's sandbox and
 * left open after its turn ended: only their holders keep the lease. */
async function openInteractions(ids: {
  accountId: string;
  workspaceId: string;
  sandboxGroupId: string;
}) {
  const [lease] = await admin<{ id: string; instance_id: string }[]>`
    select id, instance_id from sandbox_leases
    where workspace_id = ${ids.workspaceId} and sandbox_group_id = ${ids.sandboxGroupId}`;
  const computerId = crypto.randomUUID();
  const computerGeneration = crypto.randomUUID();
  const computerOperationId = crypto.randomUUID();
  await admin`insert into interaction_operations (operation_id, account_id, workspace_id,
      resource_kind, resource_id, kind, request_digest, state, controller_generation,
      actor_subject_id, dispatched_at, settled_at)
    values (${computerOperationId}, ${ids.accountId}, ${ids.workspaceId}, 'computer_session',
      ${computerId}, 'create', ${"a".repeat(64)}, 'completed', ${computerGeneration},
      'fixture-human', now(), now())`;
  await admin`insert into computer_sessions (id, account_id, workspace_id, name, lifecycle,
      placement_kind, sandbox_group_id, controller_id, controller_generation,
      placement_instance_id, platform, adapter, seat_id, display_id, capabilities,
      create_operation_id, created_by_subject_id, controller_heartbeat_at)
    values (${computerId}, ${ids.accountId}, ${ids.workspaceId}, 'Browser desktop', 'active',
      'sandbox_group', ${ids.sandboxGroupId}, 'computerd:fixture', ${computerGeneration},
      ${lease!.instance_id}, 'linux', 'native', 'seat-1', 'display-1', '{}'::jsonb,
      ${computerOperationId}, 'fixture-human', now())`;
  const browserId = crypto.randomUUID();
  const browserGeneration = crypto.randomUUID();
  const browserOperationId = crypto.randomUUID();
  await admin`insert into interaction_operations (operation_id, account_id, workspace_id,
      resource_kind, resource_id, kind, request_digest, state, controller_generation,
      actor_subject_id, dispatched_at, settled_at)
    values (${browserOperationId}, ${ids.accountId}, ${ids.workspaceId}, 'browser_session',
      ${browserId}, 'create', ${"a".repeat(64)}, 'completed', ${browserGeneration},
      'fixture-human', now(), now())`;
  await admin`insert into browser_sessions (id, account_id, workspace_id, name, lifecycle,
      placement_kind, sandbox_group_id, controller_host_sandbox_group_id, controller_id,
      controller_generation, placement_instance_id, driver_id, engine, headless, capabilities,
      create_operation_id, created_by_subject_id, controller_heartbeat_at,
      linked_computer_session_id)
    values (${browserId}, ${ids.accountId}, ${ids.workspaceId}, 'Browser', 'active',
      'sandbox_group', ${ids.sandboxGroupId}, ${ids.sandboxGroupId}, 'browserd:fixture',
      ${browserGeneration}, ${lease!.instance_id}, 'opengeni.cdp.v1', 'chromium', false,
      ${JSON.stringify(MANAGED_BROWSER_SESSION_CAPABILITIES)}::text::jsonb,
      ${browserOperationId}, 'fixture-human', now() - interval '1 hour', ${computerId})`;
  for (const holderId of [`browser-session:${browserId}`, `computer-session:${computerId}`]) {
    await admin`insert into sandbox_lease_holders (account_id, workspace_id, lease_id, kind,
        holder_id, last_heartbeat_at)
      values (${ids.accountId}, ${ids.workspaceId}, ${lease!.id}, 'interaction', ${holderId},
        now() - interval '1 hour')`;
  }
  await admin`update sandbox_leases set refcount = 2 where id = ${lease!.id}`;
  return { leaseId: lease!.id, browserId, browserGeneration, computerId };
}
