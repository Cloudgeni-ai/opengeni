import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import {
  acquireLease,
  clearWorkspaceCaptureLegacyKeys,
  commitWarmingToWarm,
  createDb,
  createSession,
  insertFailedWorkspaceCapture,
  insertWorkspaceCapture,
  listSessionEvents,
  latestWorkspaceCapture,
  listWorkspaceCaptureStorageRefs,
  sessionLatestWorkspaceCapture,
  type Database,
  type DbClient,
} from "../src/index";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-captures");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[workspace-captures] OPENGENI_REQUIRE_REAL_DB=1 but the real PostgreSQL harness is unavailable",
      );
    }
    available = false;
    console.warn("[workspace-captures] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
}> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('workspace-capture-account') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'workspace-capture-workspace') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

describe("workspace capture revisions (real PostgreSQL + FORCE RLS)", () => {
  test("capture rows and announcements commit together behind the lease epoch fence", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const session = await createSession(db, {
      ...workspace,
      initialMessage: "capture repositories",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const sandboxGroupId = session.sandboxGroupId;
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      ...workspace,
      sandboxGroupId,
      kind: "turn",
      holderId: "turn-capture",
      backend: "none",
      leaseTtlMs: 45_000,
    });
    expect(acquired.role).toBe("spawner");
    const committed = await commitWarmingToWarm(db, {
      ...workspace,
      sandboxGroupId,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "box-capture",
      leaseTtlMs: 45_000,
    });
    expect(committed.committed).toBe(true);
    const liveEpoch = committed.lease!.leaseEpoch;

    const [trigger] = await admin<{ id: string }[]>`
      insert into session_events
        (account_id, workspace_id, session_id, sequence, type, payload)
      values
        (${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, 1,
         'user.message', ${JSON.stringify({ text: "capture repositories" })}::jsonb)
      returning id`;
    expect(trigger).toBeDefined();
    const [turn] = await admin<{ id: string; execution_generation: number }[]>`
      insert into session_turns
        (account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
         status, source, position, prompt, resources, tools, model, reasoning_effort,
         sandbox_backend, metadata, lineage, execution_generation)
      values
        (${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, ${trigger!.id},
         ${`session-${session.id}`}, 'completed', 'user', 0, 'capture repositories',
         '[]'::jsonb, '[]'::jsonb, 'test-model', 'medium', 'none', '{}'::jsonb, '{}'::jsonb, 1)
      returning id, execution_generation`;
    expect(turn).toBeDefined();
    const attemptId = randomUUID();
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.session_inference_claim', '1', true)`;
      await tx`
        update sessions set active_turn_id = ${turn!.id}, status = 'running'
        where id = ${session.id}`;
      await tx`
        update session_turns set active_attempt_id = ${attemptId}, status = 'running'
        where id = ${turn!.id}`;
      await tx`
        insert into session_turn_attempts
          (id, account_id, workspace_id, session_id, turn_id, execution_generation,
           state, temporal_workflow_id, temporal_workflow_run_id,
           temporal_activity_id, verified_control_revision, mcp_approval_policies)
        values
          (${attemptId}, ${workspace.accountId}, ${workspace.workspaceId}, ${session.id},
           ${turn!.id}, ${turn!.execution_generation}, 'running',
           ${`session-${session.id}`}, 'capture-test-run', 'capture-test-activity', 0,
           '{}'::jsonb)`;
      await tx`
        update session_turn_attempts
        set state = 'closed', outcome = 'completed', closed_at = now()
        where id = ${attemptId}`;
      await tx`
        update session_turns set active_attempt_id = null, status = 'completed'
        where id = ${turn!.id}`;
      await tx`
        update sessions set active_turn_id = null
        where id = ${session.id}`;
    });

    const input = {
      ...workspace,
      sessionId: session.id,
      turnId: turn!.id,
      attemptId,
      sandboxGroupId,
      revision: 0,
      stats: {
        degradedReason: "repository_discovery_timed_out",
        discoveredRepoCount: 0,
        durationMs: 15_000,
      },
    };
    expect(
      await insertFailedWorkspaceCapture(db, {
        ...input,
        expectedEpoch: liveEpoch + 1,
      }),
    ).toBeNull();
    const captureCommit = await insertFailedWorkspaceCapture(db, {
      ...input,
      expectedEpoch: liveEpoch,
    });
    expect(captureCommit).not.toBeNull();
    expect(captureCommit!.revision).toBe(0);
    expect(captureCommit!.events).toEqual([
      expect.objectContaining({
        type: "workspace.revision.degraded",
        turnId: turn!.id,
        turnGeneration: turn!.execution_generation,
        turnAttemptId: attemptId,
        turnAssociation: null,
        clientEventId: "opengeni:workspace-capture:0",
        payload: expect.objectContaining({
          revision: 0,
          leaseEpoch: liveEpoch,
          reason: "repository_discovery_timed_out",
        }),
      }),
    ]);

    const latest = await latestWorkspaceCapture(db, workspace.workspaceId, session.id);
    expect(latest).toMatchObject({
      revision: 0,
      leaseEpoch: liveEpoch,
      state: "failed",
      manifestKey: null,
      treeIndexKey: null,
      blobKeys: [],
      sizeBytes: 0,
      stats: input.stats,
    });
    expect(
      await sessionLatestWorkspaceCapture(db, workspace.workspaceId, session.id),
    ).toMatchObject({
      sessionExists: true,
      capture: {
        revision: 0,
        state: "failed",
        stats: input.stats,
      },
    });
    expect(await sessionLatestWorkspaceCapture(db, workspace.workspaceId, randomUUID())).toEqual({
      sessionExists: false,
      capture: null,
    });
    const [count] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_captures where session_id = ${session.id}`;
    expect(count?.count).toBe(1);
    const events = await listSessionEvents(db, workspace.workspaceId, session.id);
    expect(events.filter((event) => event.type === "workspace.revision.degraded")).toEqual(
      captureCommit!.events,
    );

    const capturedAt = new Date("2026-07-15T16:40:22.580Z");
    const availableCommit = await insertWorkspaceCapture(db, {
      ...workspace,
      sessionId: session.id,
      turnId: turn!.id,
      attemptId,
      sandboxGroupId,
      expectedEpoch: liveEpoch,
      revision: 1,
      manifestKey: "workspace/manifests/1.json",
      blobKeys: ["workspace/blobs/sha256/content"],
      sizeBytes: 123,
      stats: {
        fingerprint: "capture-1",
        discoveredRepoCount: 1,
        changedFileCount: 1,
        durationMs: 850,
      },
      capturedAt,
    });
    expect(availableCommit).not.toBeNull();
    expect(availableCommit!.events).toEqual([
      expect.objectContaining({
        sequence: captureCommit!.events[0]!.sequence + 1,
        type: "workspace.revision.captured",
        turnId: turn!.id,
        turnGeneration: turn!.execution_generation,
        turnAttemptId: attemptId,
        turnAssociation: null,
        clientEventId: "opengeni:workspace-capture:1",
        payload: expect.objectContaining({
          revision: 1,
          capturedAt: capturedAt.toISOString(),
          leaseEpoch: liveEpoch,
          stats: expect.objectContaining({ fingerprint: "capture-1" }),
        }),
      }),
    ]);
    expect(await latestWorkspaceCapture(db, workspace.workspaceId, session.id)).toMatchObject({
      revision: 1,
      state: "available",
      manifestKey: "workspace/manifests/1.json",
      treeIndexKey: null,
      blobKeys: ["workspace/blobs/sha256/content"],
      sizeBytes: 123,
      capturedAt: capturedAt.toISOString(),
    });
    expect(
      (await listSessionEvents(db, workspace.workspaceId, session.id)).filter((event) =>
        event.type.startsWith("workspace.revision."),
      ),
    ).toEqual([...captureCommit!.events, ...availableCommit!.events]);

    // A queued successor can have a LOWER position (priority queue). It must
    // fence both successful and degraded late commits from the previous turn.
    const [nextTrigger] = await admin<{ id: string }[]>`
      insert into session_events
        (account_id, workspace_id, session_id, sequence, type, payload)
      select ${workspace.accountId}, ${workspace.workspaceId}, ${session.id},
        coalesce(max(sequence), 0) + 1, 'user.message', '{"text":"next message"}'::jsonb
      from session_events where session_id = ${session.id}
      returning id`;
    const [successor] = await admin<{ id: string }[]>`
      insert into session_turns
        (account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
         status, source, position, prompt, resources, tools, model, reasoning_effort,
         sandbox_backend, metadata, lineage)
      values
        (${workspace.accountId}, ${workspace.workspaceId}, ${session.id},
         ${nextTrigger!.id}, ${`session-${session.id}`}, 'queued', 'user', -1, 'next message',
         '[]'::jsonb, '[]'::jsonb, 'test-model', 'medium', 'none', '{}'::jsonb, '{}'::jsonb)
      returning id`;
    expect(
      await insertFailedWorkspaceCapture(db, {
        ...input,
        revision: 2,
        expectedEpoch: liveEpoch,
      }),
    ).toBeNull();
    expect(
      await insertWorkspaceCapture(db, {
        ...input,
        revision: 2,
        expectedEpoch: liveEpoch,
        manifestKey: "late/manifest",
        blobKeys: [],
        sizeBytes: 1,
      }),
    ).toBeNull();
    await admin`delete from session_turns where id = ${successor!.id}`;

    await admin`
      update session_turn_attempts
      set outcome = 'lease_lost_recoverable'
      where id = ${attemptId}`;
    await admin`
      update session_turns
      set status = 'recovering'
      where id = ${turn!.id}`;
    expect(
      await insertWorkspaceCapture(db, {
        ...workspace,
        sessionId: session.id,
        turnId: turn!.id,
        attemptId,
        sandboxGroupId,
        expectedEpoch: liveEpoch,
        revision: 2,
        manifestKey: "workspace/manifests/recovery.json",
        blobKeys: [],
        sizeBytes: 1,
        stats: { fingerprint: "recovery-must-not-commit" },
      }),
    ).toBeNull();
    await admin`
      update session_turn_attempts
      set outcome = 'completed'
      where id = ${attemptId}`;
    await admin`
      update session_turns
      set status = 'completed'
      where id = ${turn!.id}`;

    const [receipt] = await admin<{ id: string }[]>`
      insert into session_command_receipts
        (account_id, workspace_id, actor_type, actor_subject_id, action,
         target_session_id, target_turn_id, operation_key, canonical_request_hash)
      values
        (${workspace.accountId}, ${workspace.workspaceId}, 'human', 'capture-fence-test',
         'session.queue.steer', ${session.id}, ${turn!.id}, ${randomUUID()}, 'capture-fence')
      returning id`;
    let markControlLocked: (() => void) | undefined;
    const controlLocked = new Promise<void>((resolve) => {
      markControlLocked = resolve;
    });
    let allowControlCommit: (() => void) | undefined;
    const controlMayCommit = new Promise<void>((resolve) => {
      allowControlCommit = resolve;
    });
    const controlTransaction = admin.begin(async (controlDb) => {
      await controlDb`
        select workspace_id from workspace_inference_controls
        where workspace_id = ${workspace.workspaceId}
        for update`;
      markControlLocked?.();
      await controlMayCommit;
      await controlDb`
        insert into session_attempt_interruptions
          (account_id, workspace_id, session_id, operation_id, attempt_id,
           kind, control_revision)
        values
          (${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, ${receipt!.id},
           ${attemptId}, 'steer', 1)`;
    });
    await controlLocked;
    let captureSettled = false;
    const captureBehindControl = insertWorkspaceCapture(db, {
      ...workspace,
      sessionId: session.id,
      turnId: turn!.id,
      attemptId,
      sandboxGroupId,
      expectedEpoch: liveEpoch,
      revision: 2,
      manifestKey: "workspace/manifests/2.json",
      blobKeys: [],
      sizeBytes: 1,
      stats: { fingerprint: "must-not-commit" },
    }).finally(() => {
      captureSettled = true;
    });
    await Bun.sleep(25);
    expect(captureSettled).toBe(false);
    allowControlCommit?.();
    await controlTransaction;
    expect(await captureBehindControl).toBeNull();
    expect(
      await insertWorkspaceCapture(db, {
        ...workspace,
        sessionId: session.id,
        turnId: turn!.id,
        attemptId,
        sandboxGroupId,
        expectedEpoch: liveEpoch,
        revision: 2,
        manifestKey: "workspace/manifests/2.json",
        blobKeys: [],
        sizeBytes: 1,
        stats: { fingerprint: "must-not-commit" },
      }),
    ).toBeNull();
    const [afterInterruption] = await admin<{ count: number }[]>`
      select count(*)::int as count from workspace_captures where session_id = ${session.id}`;
    expect(afterInterruption?.count).toBe(2);
  }, 60_000);

  test("legacy capture keys are listed and cleared only while they still match, under RLS", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const session = await createSession(db, {
      ...workspace,
      initialMessage: "legacy capture storage",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const insert = async (
      revision: number,
      state: "available" | "failed",
      keys: { manifest: string | null; tree: string | null; blobs: string[] },
    ) => {
      const [row] = await admin<{ id: string }[]>`
        insert into workspace_captures
          (account_id, workspace_id, session_id, revision, lease_epoch, state,
           manifest_key, tree_index_key, blob_keys)
        values
          (${workspace.accountId}, ${workspace.workspaceId}, ${session.id}, ${revision}, 0,
           ${state}, ${keys.manifest}, ${keys.tree}, ${JSON.stringify(keys.blobs)}::jsonb)
        returning id`;
      return row!.id;
    };
    const failedId = await insert(1, "failed", {
      manifest: "m1",
      tree: "t1",
      blobs: ["b1"],
    });
    const availableId = await insert(2, "available", {
      manifest: "m2",
      tree: "t2",
      blobs: ["b2"],
    });

    const rows = await listWorkspaceCaptureStorageRefs(db, {
      workspaceId: workspace.workspaceId,
      sessionId: session.id,
    });
    expect(rows).toEqual([
      {
        id: availableId,
        revision: 2,
        state: "available",
        manifestKey: "m2",
        treeIndexKey: "t2",
        blobKeys: ["b2"],
      },
      {
        id: failedId,
        revision: 1,
        state: "failed",
        manifestKey: "m1",
        treeIndexKey: "t1",
        blobKeys: ["b1"],
      },
    ]);
    // Another workspace sees nothing of it.
    const other = await freshWorkspace();
    expect(
      await listWorkspaceCaptureStorageRefs(db, {
        workspaceId: other.workspaceId,
        sessionId: session.id,
      }),
    ).toEqual([]);

    const clear = (
      id: string,
      flags: { tree: boolean; manifest: boolean; blobs: boolean },
      expected: {
        manifestKey: string | null;
        treeIndexKey: string | null;
        blobKeys: string[];
      },
    ) =>
      clearWorkspaceCaptureLegacyKeys(db, {
        workspaceId: workspace.workspaceId,
        id,
        clearTree: flags.tree,
        clearManifest: flags.manifest,
        clearBlobs: flags.blobs,
        expected,
      });
    // An available row's manifest or blobs are never cleared.
    expect(
      await clear(
        availableId,
        { tree: true, manifest: true, blobs: false },
        {
          manifestKey: "m2",
          treeIndexKey: "t2",
          blobKeys: ["b2"],
        },
      ),
    ).toBe(false);
    // Stale expectations change nothing.
    expect(
      await clear(
        failedId,
        { tree: true, manifest: true, blobs: true },
        {
          manifestKey: "m1",
          treeIndexKey: "t1",
          blobKeys: ["b1", "other"],
        },
      ),
    ).toBe(false);
    expect(
      await clear(
        availableId,
        { tree: true, manifest: false, blobs: false },
        {
          manifestKey: "m2",
          treeIndexKey: "t2",
          blobKeys: ["b2"],
        },
      ),
    ).toBe(true);
    expect(
      await clear(
        failedId,
        { tree: true, manifest: true, blobs: true },
        {
          manifestKey: "m1",
          treeIndexKey: "t1",
          blobKeys: ["b1"],
        },
      ),
    ).toBe(true);
    const after = await admin<
      {
        revision: string;
        manifest_key: string | null;
        tree_index_key: string | null;
        blob_keys: string[];
      }[]
    >`
      select revision::text, manifest_key, tree_index_key, blob_keys
      from workspace_captures where session_id = ${session.id} order by revision`;
    expect(after).toEqual([
      {
        revision: "1",
        manifest_key: null,
        tree_index_key: null,
        blob_keys: [],
      },
      {
        revision: "2",
        manifest_key: "m2",
        tree_index_key: null,
        blob_keys: ["b2"],
      },
    ]);
  }, 60_000);
});
