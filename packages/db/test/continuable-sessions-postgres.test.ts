import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  mutateWorkspaceControlInTransaction,
  withWorkspaceSessionActivityRls,
} from "../src/index";
import { rawRows } from "../src/database";

// Resume wakes the chats that have work to go on with while it holds the
// workspace's control lock. These tests hold the list to a plain model of the
// rule, and to work that does not grow with the chats that have nothing to do.
setDefaultTimeout(120_000);

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let admin: postgres.Sql;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("continuable-sessions");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  admin = postgres(shared.adminUrl, { max: 1, prepare: false });
}, 180_000);

afterAll(async () => {
  await admin?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

type Chat = {
  id: string;
  /** Set on chats from before the workflow followed from the chat's ID. */
  workflow: string | null;
  parent: string | null;
  paused: number | null;
  override: number | null;
  compact: boolean;
  current: { status: string; decision: "none" | "before" | "after" } | null;
  /** The status of an open turn that is not the chat's current one. A chat has
   * one open turn at most, so its current one has ended, if it has any. */
  former: string | null;
  queued: string | null;
  interruption: string | null;
  waiter: boolean;
  goal: string | null;
  update: string | null;
};

const idle = (parent: string | null = null): Chat => ({
  id: crypto.randomUUID(),
  workflow: null,
  parent,
  paused: null,
  override: null,
  compact: false,
  current: null,
  former: null,
  queued: null,
  interruption: null,
  waiter: false,
  goal: null,
  update: null,
});

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Continuable chats",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Continuable chats",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
  const template = await createSession(client.db, {
    ...scope,
    initialMessage: "template",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return { ...scope, templateId: template.id };
}

type Workspace = Awaited<ReturnType<typeof workspace>>;

/** Stores chats in the given state directly; their triggers and foreign keys
 * describe how a chat gets there, which is not the subject here. */
async function store(scope: Workspace, chats: Chat[]): Promise<void> {
  const rows = chats.map((chat) => ({ ...chat, turn: chat.current ? crypto.randomUUID() : null }));
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into sessions
      select stored.*
      from sessions template
      cross join jsonb_to_recordset(${tx.json(rows as never)}) as chat(
        id uuid, parent uuid, paused bigint, override bigint, compact boolean, turn uuid,
        workflow text)
      cross join lateral jsonb_populate_record(template, jsonb_build_object(
        'id', chat.id, 'sandbox_group_id', chat.id, 'parent_session_id', chat.parent,
        'temporal_workflow_id', chat.workflow, 'control_version', 100,
        'direct_control_state', case when chat.paused is null then 'active' else 'paused' end,
        'direct_pause_revision', chat.paused, 'subtree_run_override_revision', chat.override,
        'compact_requested', chat.compact, 'active_turn_id', chat.turn
      )) stored
      where template.id = ${scope.templateId}`;
    const base = { account_id: scope.accountId, workspace_id: scope.workspaceId };
    for (const chat of rows) {
      const turn = (id: string, status: string, source: string, trigger: string) => tx`
        insert into session_turns ${tx({
          ...base,
          id,
          session_id: chat.id,
          trigger_event_id: trigger,
          temporal_workflow_id: "workflow",
          source,
          status,
          position: 1,
          prompt: "go",
          model: "scripted-model",
          reasoning_effort: "medium",
          sandbox_backend: "none",
          subscription_authority: tx.json({ version: 2, personal: [] }),
        })}`;
      const event = (id: string, sequence: number, type: string) => tx`
        insert into session_events ${tx({ ...base, id, session_id: chat.id, sequence, type })}`;
      if (chat.current) {
        const trigger = crypto.randomUUID();
        await event(trigger, 10, "user.message");
        if (chat.current.decision !== "none") {
          const sequence = chat.current.decision === "before" ? 5 : 15;
          await event(crypto.randomUUID(), sequence, "user.approvalDecision");
        }
        await turn(chat.turn!, chat.current.status, "user", trigger);
      }
      if (chat.former) {
        // Its trigger comes before the approval of the current turn, if any.
        const trigger = crypto.randomUUID();
        await event(trigger, 1, "user.message");
        await turn(crypto.randomUUID(), chat.former, "user", trigger);
      }
      if (chat.queued) {
        await turn(crypto.randomUUID(), "queued", chat.queued, crypto.randomUUID());
      }
      if (chat.interruption) {
        await tx`insert into session_attempt_interruptions ${tx({
          ...base,
          session_id: chat.id,
          operation_id: crypto.randomUUID(),
          attempt_id: crypto.randomUUID(),
          kind: "workspace_pause",
          control_revision: 1,
          state: chat.interruption,
        })}`;
      }
      if (chat.waiter) {
        await tx`insert into subscription_capacity_waiters ${tx({
          ...base,
          session_id: chat.id,
          turn_id: crypto.randomUUID(),
          provider: "codex",
          wait_reason: "limit",
        })}`;
      }
      if (chat.goal) {
        await tx`insert into session_goals ${tx({
          ...base,
          session_id: chat.id,
          status: chat.goal,
          text: "goal",
        })}`;
      }
      if (chat.update) {
        for (const key of ["first", "second"]) {
          await tx`insert into session_system_updates ${tx({
            ...base,
            session_id: chat.id,
            kind: "agent_message",
            source_id: "source",
            dedupe_key: `${chat.id}:${key}`,
            summary: "update",
            payload: tx.json({ type: "agent_message", text: "update" }),
            state: chat.update,
          })}`;
        }
      }
    }
  });
}

async function setWorkspacePause(scope: Workspace, revision: number | null): Promise<void> {
  await admin`
    update workspace_inference_controls
    set revision = 100, workspace_pause_revision = ${revision},
        workspace_state = ${revision === null ? "active" : "paused"}
    where workspace_id = ${scope.workspaceId}`;
}

type Listed = { session_id: string; temporal_workflow_id: string; reasons: string[] };

async function listed(scope: Workspace, root: string | null): Promise<Listed[]> {
  return await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, async (db) =>
    Array.from(
      await rawRows<Listed>(
        db,
        sql`select session_id, temporal_workflow_id, reasons
          from opengeni_private.list_continuable_sessions(${scope.workspaceId}::uuid, ${root}::uuid)`,
      ),
    ),
  );
}

/** The rule itself, applied to every chat: walk down from the roots, let the
 * newest pause or run override decide, and name each kind of open work. */
function expected(chats: Chat[], workspacePause: number | null, root: string | null): Listed[] {
  const newest = (left: number | null, right: number | null) =>
    left === null ? right : right === null ? left : Math.max(left, right);
  const result: Listed[] = [];
  const visit = (
    chat: Chat,
    pause: number | null,
    override: number | null,
    above: boolean,
  ): void => {
    const paused = newest(pause, chat.paused);
    const overridden = newest(override, chat.override);
    const inScope = above || chat.id === root;
    const blocked = paused !== null && (overridden === null || paused >= overridden);
    const status = chat.current?.status;
    const reasons = [
      ["pending", "delivered", "acknowledged"].includes(chat.interruption ?? "") &&
        "interruption_settlement",
      !blocked && ["user", "api"].includes(chat.queued ?? "") && "queued_human",
      !blocked && status === "recovering" && "recovering_turn",
      !blocked && (chat.waiter || status === "waiting_capacity") && "capacity_wait",
      !blocked &&
        status === "requires_action" &&
        chat.current!.decision === "after" &&
        "decided_approval",
      !blocked && chat.goal === "active" && "active_goal",
      !blocked && chat.update === "pending" && "pending_internal_updates",
      !blocked && chat.compact && "compaction_requested",
    ].filter((reason): reason is string => typeof reason === "string");
    if (inScope && reasons.length > 0) {
      result.push({
        session_id: chat.id,
        temporal_workflow_id: chat.workflow ?? `session-${chat.id}`,
        reasons,
      });
    }
    for (const child of chats) {
      if (child.parent === chat.id) visit(child, paused, overridden, inScope);
    }
  };
  for (const chat of chats) if (chat.parent === null) visit(chat, workspacePause, null, !root);
  return result.sort((left, right) => (left.session_id < right.session_id ? -1 : 1));
}

/** Small deterministic generator, so a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  return {
    chance: (probability: number) => next() < probability,
    pick: <T>(values: readonly T[]) => values[Math.floor(next() * values.length)]!,
  };
}

function randomChats(seed: number, count: number): Chat[] {
  const { chance, pick } = random(seed);
  const chats: Chat[] = [];
  for (let index = 0; index < count; index += 1) {
    const chat = idle(chats.length > 0 && chance(0.8) ? pick(chats).id : null);
    if (chance(0.15)) chat.paused = pick([1, 2, 3, 4]);
    if (chance(0.15)) chat.override = pick([1, 2, 3, 4]);
    chat.compact = chance(0.1);
    if (chance(0.5)) {
      chat.current = {
        status: pick([
          "running",
          "requires_action",
          "requires_action",
          "recovering",
          "waiting_capacity",
          "completed",
        ]),
        decision: pick(["none", "before", "after"]),
      };
    }
    if (chance(0.15)) chat.queued = pick(["user", "api"]);
    if (chance(0.2)) {
      chat.interruption = pick([
        "pending",
        "delivered",
        "acknowledged",
        "settled",
        "rejected_stale",
      ]);
    }
    chat.waiter = chance(0.1);
    if (chance(0.3)) chat.goal = pick(["active", "paused", "completed"]);
    if (chance(0.25)) chat.update = pick(["pending", "pending", "superseded"]);
    if ((chat.current?.status ?? "completed") === "completed" && chance(0.3))
      chat.former = pick(["recovering", "waiting_capacity", "requires_action"]);
    if (chance(0.2)) chat.workflow = `workflow-${index}`;
    chats.push(chat);
  }
  return chats;
}

describe("chats that can go on", () => {
  test("the list follows pauses, run overrides and every kind of open work", async () => {
    const kinds = new Set<string>();
    let ownWorkflows = 0;
    for (const seed of [11, 12, 13]) {
      const scope = await workspace();
      const other = await workspace();
      const chats = randomChats(seed, 60);
      await store(scope, chats);
      // Another workspace's open work is never in the list.
      await store(other, [{ ...idle(), goal: "active" }]);
      const parent = chats.find((chat) => chats.some((child) => child.parent === chat.id))!;
      const leaf = chats.find((chat) => !chats.some((child) => child.parent === chat.id))!;
      for (const pause of [null, 2, 4]) {
        await setWorkspacePause(scope, pause);
        for (const root of [null, parent.id, leaf.id, crypto.randomUUID()]) {
          const model = expected(chats, pause, root);
          expect(await listed(scope, root)).toEqual(model);
          for (const row of model) for (const reason of row.reasons) kinds.add(reason);
          ownWorkflows += model.filter((row) => row.temporal_workflow_id.startsWith("w")).length;
        }
      }
    }
    expect(ownWorkflows).toBeGreaterThan(0);
    expect([...kinds].sort()).toEqual([
      "active_goal",
      "capacity_wait",
      "compaction_requested",
      "decided_approval",
      "interruption_settlement",
      "pending_internal_updates",
      "queued_human",
      "recovering_turn",
    ]);
  });

  test("only the current turn counts, and a chat keeps the workflow it was given", async () => {
    const scope = await workspace();
    const former = ["recovering", "waiting_capacity", "requires_action"].map((status) => ({
      ...idle(),
      former: status,
      current: { status: "completed", decision: "after" as const },
    }));
    const named = { ...idle(), goal: "active", workflow: "workflow-of-its-own" };
    await store(scope, [...former, named]);
    await setWorkspacePause(scope, null);
    expect(await listed(scope, null)).toEqual([
      {
        session_id: named.id,
        temporal_workflow_id: "workflow-of-its-own",
        reasons: ["active_goal"],
      },
    ]);
  });

  test("resuming reads the open work, not every chat of the workspace", async () => {
    const scope = await workspace();
    const root = idle();
    const working = Array.from({ length: 20 }, () => ({ ...idle(root.id), goal: "active" }));
    await store(scope, [root, ...working]);
    const resumeReads = async () => {
      const control = (action: "pause" | "resume") =>
        withWorkspaceSessionActivityRls(client.db, scope.workspaceId, async (db) =>
          db.transaction(async (tx) => {
            const readBefore = await rowsRead(tx as never);
            const result = await mutateWorkspaceControlInTransaction(tx as never, {
              accountId: scope.accountId,
              workspaceId: scope.workspaceId,
              actor: { type: "human", subjectId: scope.subjectId },
              operationKey: crypto.randomUUID(),
              action,
            });
            return { result, reads: (await rowsRead(tx as never)) - readBefore };
          }),
        );
      await control("pause");
      const resumed = await control("resume");
      expect(resumed.result.wakeCount).toBe(20);
      return resumed.reads;
    };
    await admin`analyze sessions`;
    await resumeReads();
    const alone = await resumeReads();
    await store(
      scope,
      Array.from({ length: 3_000 }, () => idle(root.id)),
    );
    await admin`analyze sessions`;
    await resumeReads();
    const amongIdleChats = await resumeReads();
    // Reading each idle chat even once would add at least 3,000 index steps.
    expect(amongIdleChats - alone).toBeLessThan(1_500);
  });

  test("a Resume cancelled halfway leaves the workspace paused, and the next one works", async () => {
    const scope = await workspace();
    const chats = Array.from({ length: 5 }, () => ({ ...idle(), goal: "active" }));
    await store(scope, chats);
    const control = (action: "pause" | "resume", started?: (pid: number) => void) =>
      withWorkspaceSessionActivityRls(client.db, scope.workspaceId, async (db) => {
        const [backend] = await rawRows<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
        started?.(backend!.pid);
        return await mutateWorkspaceControlInTransaction(db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          actor: { type: "human", subjectId: scope.subjectId },
          operationKey: crypto.randomUUID(),
          action,
        });
      });
    const state = async () => {
      const [stored] = await admin`
        select workspace_state, workspace_pause_revision::int as pause, revision::int as revision,
          (select count(*)::int from workspace_control_events event
            where event.workspace_id = control.workspace_id) as events,
          (select coalesce(jsonb_object_agg(wake.session_id, wake.wake_revision), '{}')
            from session_workflow_wake_outbox wake
            where wake.workspace_id = control.workspace_id) as wakes
        from workspace_inference_controls control
        where control.workspace_id = ${scope.workspaceId}`;
      return stored!;
    };
    await control("resume");
    await control("pause");
    const paused = await state();
    expect(paused.workspace_state).toBe("paused");
    expect(Object.keys(paused.wakes as object)).toHaveLength(5);

    // Hold the last wake, so that Resume has changed the workspace and its
    // other wakes, and is still in the middle when it is cancelled.
    const last = chats
      .map((chat) => chat.id)
      .sort()
      .at(-1)!;
    const cancelled = await admin.begin(async (tx) => {
      await tx`select 1 from session_workflow_wake_outbox where session_id = ${last} for update`;
      let started!: (pid: number) => void;
      const backend = new Promise<number>((resolve) => (started = resolve));
      const outcome = control("resume", started).then(
        () => "resumed",
        () => "cancelled",
      );
      const pid = await backend;
      for (;;) {
        const [waiting] = await tx<{ blocked: boolean }[]>`
          select pg_backend_pid() = any(pg_blocking_pids(${pid})) as blocked`;
        if (waiting!.blocked) break;
        await Bun.sleep(20);
      }
      await tx`select pg_cancel_backend(${pid})`;
      return await outcome;
    });
    expect(cancelled).toBe("cancelled");
    expect(await state()).toEqual(paused);

    expect(await control("resume")).toMatchObject({
      outcome: "changed",
      workspaceState: "active",
      wakeCount: 5,
    });
  });
});

/** Rows and index entries of `sessions` this transaction has read. */
async function rowsRead(db: Parameters<typeof rawRows>[0]): Promise<number> {
  const [row] = await rawRows<{ rows: string | number }>(
    db,
    sql`select pg_stat_get_xact_tuples_returned('sessions'::regclass)
      + pg_stat_get_xact_tuples_fetched('sessions'::regclass)
      + coalesce((select sum(pg_stat_get_xact_tuples_returned(indexrelid))
          from pg_index where indrelid = 'sessions'::regclass), 0) as rows`,
  );
  return Number(row!.rows);
}
