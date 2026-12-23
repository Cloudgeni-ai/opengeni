import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  createSessionWithIdempotencyKeyResult,
  initializeSessionStartAtomically,
  withWorkspaceSessionActivityRls,
  type DbClient,
  type Database,
  type SessionCreateResult,
} from "../src/index";
import { migrate } from "../src/migrate";
import { getSessionSpawnDenialByIdempotencyKey } from "./helpers/session-rows";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

type Workspace = { accountId: string; workspaceId: string };

async function freshWorkspace(name: string): Promise<Workspace> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${name}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, ${name}) returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

function sessionInput(
  workspace: Workspace,
  initialMessage: string,
  extra: Record<string, unknown> = {},
) {
  return {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage,
    resources: [],
    metadata: {},
    model: "depth-policy-test",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    ...extra,
  };
}

function denied(result: SessionCreateResult) {
  if (!result.denied) throw new Error(`expected denial for ${result.session.id}`);
  return result.denial;
}

async function count(table: "sessions" | "session_spawn_denials", workspaceId: string) {
  const [row] = await admin<{ count: number }[]>`
    select count(*)::int as count from ${admin(table)} where workspace_id = ${workspaceId}`;
  return row?.count ?? 0;
}

async function replayWhileWriterHoldsLock<T>(
  writer: Promise<T>,
  locked: ReturnType<typeof Promise.withResolvers<number>>,
  release: () => void,
  workspace: Workspace,
  key: string,
): Promise<[T, SessionCreateResult]> {
  // A slow pool acquisition must not let the application writer win, and a
  // failed setup must not leave the readiness promise or transaction hanging.
  void writer.catch(locked.reject);
  let currentWriter: Promise<SessionCreateResult> | undefined;
  let observingLock = true;
  try {
    const holderPid = await locked.promise;
    currentWriter = createSessionWithIdempotencyKeyResult(db, {
      ...sessionInput(workspace, "current writer"),
      createIdempotencyKey: key,
    });
    await Promise.race([
      (async () => {
        const deadline = Date.now() + 10_000;
        do {
          if (!observingLock) return;
          const [state] = await admin<{ waiting: boolean }[]>`
            select exists (
              select 1 from pg_stat_activity
              where datname = current_database()
                and ${holderPid} = any(pg_blocking_pids(pid))
            ) as waiting`;
          if (state?.waiting) return;
          await Bun.sleep(10);
        } while (Date.now() < deadline);
        throw new Error("application writer did not wait on the source writer's lock");
      })(),
      currentWriter.then(() => {
        throw new Error("application writer completed before the source writer released its lock");
      }),
    ]);
  } finally {
    observingLock = false;
    release();
    await Promise.allSettled(currentWriter ? [writer, currentWriter] : [writer]);
  }
  return [await writer, await currentWriter!];
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-depth-policy-current");
  if (!shared) {
    available = false;
    console.warn("[session-depth-policy-current] PostgreSQL unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

describe("nested-agent depth database admission", () => {
  test("uses the default 3 and persists root-to-depth-three lineage", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth default");
    const root = await createSession(db, sessionInput(workspace, "root"));
    const child = await createSession(
      db,
      sessionInput(workspace, "child", { parentSessionId: root.id }),
    );
    const grandchild = await createSession(
      db,
      sessionInput(workspace, "grandchild", { parentSessionId: child.id }),
    );
    const depth3 = await createSession(
      db,
      sessionInput(workspace, "depth3", { parentSessionId: grandchild.id }),
    );

    expect([root, child, grandchild, depth3].map((session) => session.nestedAgentDepth)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(depth3).toMatchObject({
      rootSessionId: root.id,
      effectiveMaxNestedAgentDepth: 3,
      nestedAgentDepthPolicySource: "default",
      nestedAgentDepthPolicySessionId: null,
    });
  }, 60_000);

  test("serializes parallel agent child creation without a parent lock upgrade deadlock", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db parallel agent child creation");
    const parent = await createSession(db, sessionInput(workspace, "parent"));
    const started = await initializeSessionStartAtomically(db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      sessionId: parent.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!started.turn) throw new Error("missing parent turn");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspace.workspaceId, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("parent turn was not claimed");
    const createdByActor = {
      type: "agent_attempt" as const,
      sessionId: parent.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
    };

    const children = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        createSession(
          db,
          sessionInput(workspace, `child ${index}`, {
            parentSessionId: parent.id,
            createdByActor,
          }),
        ),
      ),
    );

    expect(new Set(children.map((child) => child.id)).size).toBe(12);
    expect(children.every((child) => child.parentSessionId === parent.id)).toBe(true);
    expect(children.every((child) => child.nestedAgentDepth === 1)).toBe(true);
  }, 60_000);

  test("records one keyed denial without creating a session or child artifacts", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth denial");
    const root = await createSession(db, sessionInput(workspace, "root"));
    let parent = root;
    for (let depth = 1; depth <= 3; depth += 1) {
      parent = await createSession(
        db,
        sessionInput(workspace, `depth-${depth}`, { parentSessionId: parent.id }),
      );
    }
    const key = `depth-denial-${crypto.randomUUID()}`;
    const input = sessionInput(workspace, "denied", {
      parentSessionId: parent.id,
      createIdempotencyKey: key,
      subjectId: "subject:denied",
      mcpServers: [{ id: "denied-mcp", url: "https://mcp.example.test", headersEncrypted: {} }],
    });

    const first = await createSessionWithIdempotencyKeyResult(db, {
      ...input,
      createIdempotencyKey: key,
    });
    const retry = await createSessionWithIdempotencyKeyResult(db, {
      ...input,
      initialMessage: "mutated retry",
      createIdempotencyKey: key,
    });
    const firstDenial = denied(first);
    const retryDenial = denied(retry);

    expect(retryDenial.id).toBe(firstDenial.id);
    expect(firstDenial).toMatchObject({
      parentSessionId: parent.id,
      rootSessionId: root.id,
      currentDepth: 3,
      attemptedDepth: 4,
      effectiveMaxNestedAgentDepth: 3,
      policySource: "default",
      subjectId: "subject:denied",
      code: "nested_agent_depth_exceeded",
      idempotencyKey: key,
    });
    expect(await count("sessions", workspace.workspaceId)).toBe(4);
    expect(await count("session_spawn_denials", workspace.workspaceId)).toBe(1);
    expect((await getSessionSpawnDenialByIdempotencyKey(db, workspace.workspaceId, key))?.id).toBe(
      firstDenial.id,
    );
  }, 60_000);

  test("serializes a direct source writer with current admission and replays the success winner", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth success race");
    const key = `success-race-${crypto.randomUUID()}`;
    const lockKey = `session-create:${workspace.workspaceId}:${key}`;

    // This direct transaction takes the same advisory lock as the boundary
    // trigger, reserves the source row, and holds the transaction open while
    // the normal application writer waits. It still uses the commit gate.
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const directWriter = withWorkspaceSessionActivityRls(db, workspace.workspaceId, async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockKey}))`);
      const rows = await tx.execute(sql<{ id: string }>`
        insert into sessions (
          account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode, sandbox_backend,
          sandbox_group_id, create_idempotency_key, tool_policy
        ) values (
          ${workspace.accountId}, ${workspace.workspaceId}, 'old writer',
          'depth-policy-test', 'medium', 'standard', 'none', gen_random_uuid(), ${key},
          jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
        )
        returning id`);
      const [backend] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      locked.resolve(backend!.pid);
      await release.promise;
      return rows[0]?.id ?? null;
    });
    const [oldSessionId, replay] = await replayWhileWriterHoldsLock(
      directWriter,
      locked,
      release.resolve,
      workspace,
      key,
    );

    expect(oldSessionId).not.toBeNull();
    if (oldSessionId === null) throw new Error("old writer did not create a session");
    expect(replay.denied).toBe(false);
    if (replay.denied) return;
    expect(replay.created).toBe(false);
    expect(replay.session.id).toBe(oldSessionId);
    expect(await count("sessions", workspace.workspaceId)).toBe(1);

    // A contradictory denial is suppressed by the BEFORE guard rather than
    // surfacing a raw 23505 or creating a second outcome row.
    const denialRows = await admin<{ id: string }[]>`
      insert into session_spawn_denials (
        account_id, workspace_id, current_depth, attempted_depth,
        effective_max_nested_agent_depth, policy_source, code, idempotency_key
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, 0, 1, 0,
        'default', 'nested_agent_depth_exceeded', ${key}
      )
      returning id`;
    expect(denialRows).toHaveLength(0);
    expect(await count("session_spawn_denials", workspace.workspaceId)).toBe(0);
  }, 60_000);

  test("serializes an old denial writer and replays the denial winner", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth denial race");
    const key = `denial-race-${crypto.randomUUID()}`;
    const lockKey = `session-create:${workspace.workspaceId}:${key}`;

    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const oldWriter = admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const rows = await tx<{ id: string }[]>`
        insert into session_spawn_denials (
          account_id, workspace_id, current_depth, attempted_depth,
          effective_max_nested_agent_depth, policy_source, code, idempotency_key
        ) values (
          ${workspace.accountId}, ${workspace.workspaceId}, 3, 4, 3,
          'default', 'nested_agent_depth_exceeded', ${key}
        )
        returning id`;
      const [backend] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      locked.resolve(backend!.pid);
      await release.promise;
      return rows[0]?.id ?? null;
    });
    const [oldDenialId, replay] = await replayWhileWriterHoldsLock(
      oldWriter,
      locked,
      release.resolve,
      workspace,
      key,
    );

    expect(oldDenialId).not.toBeNull();
    if (oldDenialId === null) throw new Error("old writer did not create a denial");
    expect(replay.denied).toBe(true);
    const replayedDenial = denied(replay);
    expect(replayedDenial.id).toBe(oldDenialId);
    expect(await count("sessions", workspace.workspaceId)).toBe(0);
    expect(await count("session_spawn_denials", workspace.workspaceId)).toBe(1);

    // The old success-shaped source write is also suppressed by the same
    // ledger winner, with no raw unique violation and no session artifact.
    const sessionRows = await admin<{ id: string }[]>`
      insert into sessions (
        account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode, sandbox_backend,
        sandbox_group_id, create_idempotency_key, tool_policy
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, 'old success',
        'depth-policy-test', 'medium', 'standard', 'none', gen_random_uuid(), ${key},
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
      )
      returning id`;
    expect(sessionRows).toHaveLength(0);
    expect(await count("sessions", workspace.workspaceId)).toBe(0);
  }, 60_000);

  test("replays a keyed winner before evaluating a now-invalid depth", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth replay before policy");
    const key = `replay-before-policy-${crypto.randomUUID()}`;
    const winner = await createSession(
      db,
      sessionInput(workspace, "winner", { createIdempotencyKey: key }),
    );
    let deepestParent = winner;
    for (let depth = 1; depth <= 3; depth += 1) {
      deepestParent = await createSession(
        db,
        sessionInput(workspace, `depth-${depth}`, { parentSessionId: deepestParent.id }),
      );
    }

    // The same key already has a committed success, but this duplicate shape
    // would exceed the default depth if the policy trigger ran first. The
    // ledger-first path must suppress it and let the caller replay the winner
    // rather than raise 23514.
    const duplicateRows = await admin<{ id: string }[]>`
      insert into sessions (
        account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode, sandbox_backend,
        sandbox_group_id, parent_session_id, create_idempotency_key, tool_policy
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, 'duplicate',
        'depth-policy-test', 'medium', 'standard', 'none', gen_random_uuid(), ${deepestParent.id}, ${key},
        jsonb_build_object(
          'mode', 'explicit',
          'inheritedFromSessionId', ${deepestParent.id}::uuid
        )
      )
      returning id`;
    expect(duplicateRows).toHaveLength(0);
    expect(await count("sessions", workspace.workspaceId)).toBe(4);
    const [ledgerRow] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_create_idempotency_guard
      where workspace_id = ${workspace.workspaceId} and idempotency_key = ${key}`;
    expect(ledgerRow).toEqual({ count: 1 });
  }, 60_000);

  test("installs the guard before insert and cascades its ledger on workspace deletion", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth guard cleanup");
    const successKey = `guard-success-${crypto.randomUUID()}`;
    const denialKey = `guard-denial-${crypto.randomUUID()}`;
    await createSession(
      db,
      sessionInput(workspace, "success", { createIdempotencyKey: successKey }),
    );
    const denial = await createSessionWithIdempotencyKeyResult(db, {
      ...sessionInput(workspace, "denied", { maxNestedAgentDepthOverride: 5 }),
      createIdempotencyKey: denialKey,
    });
    expect(denied(denial).code).toBe("nested_agent_depth_override_forbidden");

    const [trigger] = await admin<{ definition: string }[]>`
      select pg_get_triggerdef(oid) as definition
      from pg_trigger
      where tgrelid = 'sessions'::regclass
        and tgname = 'session_idempotency_guard'
        and not tgisinternal`;
    expect(trigger?.definition).toContain("BEFORE INSERT");

    const [before] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_create_idempotency_guard
      where workspace_id = ${workspace.workspaceId}`;
    expect(before?.count).toBe(2);

    await admin`delete from workspaces where id = ${workspace.workspaceId}`;

    const [after] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_create_idempotency_guard
      where workspace_id = ${workspace.workspaceId}`;
    expect(after?.count).toBe(0);
    expect(await count("session_spawn_denials", workspace.workspaceId)).toBe(0);
  }, 60_000);

  test("allows reductions, requires authorization for increases, and inherits session policy", async () => {
    if (!available) return;
    const workspace = await freshWorkspace("db depth overrides");
    const reduced = await createSession(
      db,
      sessionInput(workspace, "reduced", { maxNestedAgentDepthOverride: 1 }),
    );
    const inherited = await createSession(
      db,
      sessionInput(workspace, "inherited", { parentSessionId: reduced.id }),
    );
    expect(reduced).toMatchObject({
      effectiveMaxNestedAgentDepth: 1,
      nestedAgentDepthPolicySource: "session",
      nestedAgentDepthPolicySessionId: reduced.id,
    });
    expect(inherited).toMatchObject({
      effectiveMaxNestedAgentDepth: 1,
      nestedAgentDepthPolicySource: "session",
      nestedAgentDepthPolicySessionId: reduced.id,
    });

    const forbidden = await createSessionWithIdempotencyKeyResult(db, {
      ...sessionInput(workspace, "forbidden increase", { maxNestedAgentDepthOverride: 5 }),
      createIdempotencyKey: `forbidden-${crypto.randomUUID()}`,
    });
    expect(denied(forbidden).code).toBe("nested_agent_depth_override_forbidden");

    const authorized = await createSession(
      db,
      sessionInput(workspace, "authorized increase", {
        maxNestedAgentDepthOverride: 5,
        allowNestedAgentDepthIncrease: true,
      }),
    );
    expect(authorized).toMatchObject({
      effectiveMaxNestedAgentDepth: 5,
      nestedAgentDepthPolicySource: "session",
      nestedAgentDepthPolicySessionId: authorized.id,
    });
  }, 60_000);

  test("uses persisted deployment policy rather than process configuration", async () => {
    if (!available) return;
    await migrate(shared!.adminUrl, undefined, { maxNestedAgentDepth: 5 });
    try {
      const workspace = await freshWorkspace("db persisted deployment policy");
      const session = await createSession(db, sessionInput(workspace, "persisted policy"));
      expect(session).toMatchObject({
        effectiveMaxNestedAgentDepth: 5,
        nestedAgentDepthPolicySource: "deployment",
      });
    } finally {
      await migrate(shared!.adminUrl, undefined, {});
    }
  }, 60_000);
});
