import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import {
  claimDueScheduledTaskFires,
  claimDueScheduledTaskFiresWithNextDue,
  compareAndSetScheduledTaskOwner,
  databaseClockMs,
  listScheduledTaskHandoverCandidates,
  lockScheduledTaskFire,
  lockScheduledTaskOrchestration,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  scheduledTaskFireClaimQuery,
  withScheduledTaskScope,
  type ScheduledTaskOrchestration,
} from "../src/testing";
import { nudgeScheduledTaskFire } from "../src/schedules/index";

// Migration 2015 on PostgreSQL with the production posture: a NOSUPERUSER
// NOBYPASSRLS migration owner, FORCE RLS and the restricted runtime role.
// Nothing here grants the runtime anything beyond what the migrations and
// provisioning give it.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-orchestration", "og_sched");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

type Workspace = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Workspace> {
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Schedule orchestration",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Schedule orchestration",
    subjectId: crypto.randomUUID(),
  });
  return access.workspaceGrants[0]!;
}

async function task(scope: Workspace): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope,
    name: "Orchestrated review",
    status: "active",
    schedule: { type: "interval", everySeconds: 60 },
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope.subjectId },
  });
}

function row(of: ScheduledTask, nowMs: number, patch: Partial<ScheduledTaskOrchestration> = {}) {
  return {
    taskId: of.id,
    accountId: of.accountId,
    workspaceId: of.workspaceId,
    backend: "postgres",
    temporalScheduleId: of.temporalScheduleId,
    appliedSchedule: of.schedule,
    overlapPolicy: "buffer_one",
    paused: false,
    appliedClockRevision: 0,
    nextFireAtMs: nowMs - 1_000,
    processedThroughMs: nowMs - 60_000,
    specUpdatedAtMs: nowMs - 60_000,
    bufferedFireAtMs: null,
    runningFireKey: null,
    remainingActions: null,
    claimUntilMs: null,
    handover: null,
    ...patch,
  } satisfies ScheduledTaskOrchestration;
}

async function save(of: ScheduledTask, patch: Partial<ScheduledTaskOrchestration> = {}) {
  return await withScheduledTaskScope(client!.db, of, async (tx) => {
    const now = await databaseClockMs(tx);
    const saved = row(of, now, patch);
    await saveScheduledTaskOrchestration(tx, saved);
    return saved;
  });
}

describe("migration 2015", () => {
  test("both tables force row security, the claims table holds ids only and no definer exists", async () => {
    if (!shared || !client) return;
    const tables = await shared.admin<{ name: string; rls: boolean; force: boolean }[]>`
      select relname as name, relrowsecurity as rls, relforcerowsecurity as force
      from pg_class
      where oid in ('scheduled_task_orchestration'::regclass,
        'scheduled_task_orchestration_claims'::regclass)
      order by relname`;
    expect([...tables]).toEqual([
      { name: "scheduled_task_orchestration", rls: true, force: true },
      { name: "scheduled_task_orchestration_claims", rls: true, force: true },
    ]);
    const policies = await shared.admin<{ table: string; polname: string; using: string }[]>`
      select polrelid::regclass::text as table, polname, pg_get_expr(polqual, polrelid) as using
      from pg_policy
      where polrelid in ('scheduled_task_orchestration'::regclass,
        'scheduled_task_orchestration_claims'::regclass)
      order by polrelid::regclass::text, polname`;
    expect(policies.map(({ polname, using }) => [polname, using])).toEqual([
      ["workspace_isolation", "opengeni_private.workspace_rls_visible(account_id, workspace_id)"],
      ["scheduled_task_orchestration_claims_coordination", "true"],
    ]);
    const columns = await shared.admin<{ name: string }[]>`
      select attname as name from pg_attribute
      where attrelid = 'scheduled_task_orchestration_claims'::regclass and attnum > 0
        and not attisdropped
      order by attnum`;
    expect(columns.map((column) => column.name)).toEqual([
      "task_id",
      "account_id",
      "workspace_id",
      "backend",
      "next_fire_at",
      "claim_until",
      "handover_pending",
      "updated_at",
    ]);
    const [{ definers } = { definers: -1 }] = await shared.admin<{ definers: number }[]>`
      select count(*)::int as definers from pg_proc
      where proname in ('claim_due_scheduled_task_fires_v1', 'list_scheduled_task_handover_candidates_v1')`;
    expect(definers).toBe(0);
    const [foreignKey] = await shared.admin<{ validated: boolean; definition: string }[]>`
      select convalidated as validated, pg_get_constraintdef(oid) as definition
      from pg_constraint where conname = 'scheduled_task_orchestration_task_fk'`;
    expect(foreignKey).toEqual({
      validated: true,
      definition: "FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id) ON DELETE CASCADE",
    });
  });

  test("workspace isolation hides and refuses other workspaces' rows", async () => {
    if (!shared || !client) return;
    const [first, second] = [await workspace(), await workspace()];
    const owned = await task(first);
    await save(owned);
    expect(
      await withScheduledTaskScope(client.db, second, (tx) =>
        readScheduledTaskOrchestration(tx, owned.id),
      ),
    ).toBeNull();
    expect(
      (
        await withScheduledTaskScope(client.db, first, (tx) =>
          readScheduledTaskOrchestration(tx, owned.id),
        )
      )?.backend,
    ).toBe("postgres");
    await expect(
      withScheduledTaskScope(client.db, second, async (tx) =>
        saveScheduledTaskOrchestration(tx, row(owned, Date.now())),
      ),
    ).rejects.toThrow();
    const [{ count } = { count: -1 }] = rows<{ count: number }>(
      await client.db.execute(sql`select count(*)::int as count from scheduled_task_orchestration`),
    );
    expect(count).toBe(0);
  });

  test("the due claim spans workspaces, honours owner, due time, leases and row locks", async () => {
    if (!shared || !client) return;
    await shared.admin`delete from scheduled_task_orchestration`;
    const [first, second] = [await workspace(), await workspace()];
    const dueA = await task(first);
    const dueB = await task(second);
    const notDue = await task(first);
    const temporalOwned = await task(second);
    const locked = await task(first);
    await save(dueA);
    await save(dueB);
    await save(notDue, { nextFireAtMs: Date.now() + 3_600_000 });
    await save(temporalOwned, { backend: "temporal" });
    await save(locked);

    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let lockedIt!: () => void;
    const isLocked = new Promise<void>((resolve) => (lockedIt = resolve));
    // A tick that still holds the claims row (its claim, or a save in flight).
    const holder = withScheduledTaskScope(client.db, locked, async (tx) => {
      await lockScheduledTaskOrchestration(tx, locked.id);
      await tx.execute(
        sql`select 1 from scheduled_task_orchestration_claims where task_id = ${locked.id}::uuid for update`,
      );
      lockedIt();
      await held;
    });
    await isLocked;
    const claimed = await claimDueScheduledTaskFires(client.db, { limit: 50, leaseSeconds: 30 });
    release();
    await holder;
    expect(claimed.map((ref) => ref.taskId).sort()).toEqual([dueA.id, dueB.id].sort());
    expect(claimed.find((ref) => ref.taskId === dueB.id)).toEqual({
      accountId: second.accountId,
      workspaceId: second.workspaceId,
      taskId: dueB.id,
    });
    // Leased: only the row that was locked is claimable now.
    const again = await claimDueScheduledTaskFires(client.db, { limit: 50, leaseSeconds: 30 });
    expect(again.map((ref) => ref.taskId)).toEqual([locked.id]);
    // Nothing is due now; the earliest fire not due yet is at most the hour-away one.
    const idle = await claimDueScheduledTaskFiresWithNextDue(client.db, {
      limit: 50,
      leaseSeconds: 30,
    });
    expect(idle.claimed).toEqual([]);
    expect(idle.nextDueInMs).toBeGreaterThan(0);
    expect(idle.nextDueInMs!).toBeLessThanOrEqual(3_600_000);
    // The claim stamped the lease, which the task's own scope reads back.
    const leased = await withScheduledTaskScope(client.db, first, (tx) =>
      readScheduledTaskOrchestration(tx, dueA.id),
    );
    expect(leased!.claimUntilMs).toBeGreaterThan(Date.now());
    await expect(
      claimDueScheduledTaskFires(client.db, { limit: 0, leaseSeconds: 30 }),
    ).rejects.toThrow("1 to 500");
    await expect(
      claimDueScheduledTaskFires(client.db, { limit: 1, leaseSeconds: 3_600 }),
    ).rejects.toThrow("5 to 600");
  });

  test("the due claim reads only due rows among 50k tasks", async () => {
    if (!shared || !client) return;
    // The 50k rows exist only inside this rolled-back transaction; replica
    // mode skips the foreign keys so they need no tasks behind them.
    const admin = createDb(shared.adminUrl, { max: 1, searchPath: shared.schema });
    const rollback = new Error("rollback");
    let plan: { blocks: number; claimed: number } | null = null;
    try {
      await admin.db.transaction(async (tx) => {
        await tx.execute(sql`set local session_replication_role = replica`);
        await tx.execute(sql`
          insert into scheduled_task_orchestration_claims
            (task_id, account_id, workspace_id, backend, next_fire_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
            case when g % 10 = 0 then 'temporal' else 'postgres' end,
            case when g <= 5 then now() - interval '1 minute'
              else now() + make_interval(secs => g) end
          from generate_series(1, 50000) g`);
        await tx.execute(sql`analyze scheduled_task_orchestration_claims`);
        await tx.execute(sql.raw(`set local role ${new URL(shared!.appUrl).username}`));
        const result = (await tx.execute(
          sql`explain (analyze, buffers, format json) ${scheduledTaskFireClaimQuery({ limit: 100, leaseSeconds: 60 })}`,
        )) as unknown as Array<Record<string, unknown>>;
        const raw = (result as unknown as { rows?: unknown[] }).rows ?? result;
        const cell = Object.values(raw[0] as Record<string, unknown>)[0];
        const explained = (typeof cell === "string" ? JSON.parse(cell) : cell) as Array<{
          Plan: Record<string, number>;
        }>;
        const top = explained[0]!.Plan;
        plan = {
          blocks: (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0),
          claimed: top["Actual Rows"] ?? 0,
        };
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await admin.close();
    }
    // Measured: 38 blocks; clock_timestamp() instead read 1,151 here.
    expect(plan!.claimed).toBeGreaterThanOrEqual(5);
    expect(plan!.blocks).toBeLessThan(200);
  });

  test("the owner flips only from the expected backend", async () => {
    if (!shared || !client) return;
    const scope = await workspace();
    const owned = await task(scope);
    await save(owned);
    await withScheduledTaskScope(client.db, scope, async (tx) => {
      expect(
        await compareAndSetScheduledTaskOwner(tx, {
          taskId: owned.id,
          from: "temporal",
          to: "postgres",
          handover: null,
        }),
      ).toBe(false);
      expect(
        await compareAndSetScheduledTaskOwner(tx, {
          taskId: owned.id,
          from: "postgres",
          to: "temporal",
          handover: { direction: "to_temporal", atMs: 1, fromMs: 1 },
        }),
      ).toBe(true);
      const flipped = await readScheduledTaskOrchestration(tx, owned.id);
      expect(flipped!.backend).toBe("temporal");
      expect(flipped!.handover).toEqual({ direction: "to_temporal", atMs: 1, fromMs: 1 });
    });
    const [claims] = await shared.admin<{ backend: string; pending: boolean }[]>`
      select backend, handover_pending as pending from scheduled_task_orchestration_claims
      where task_id = ${owned.id}::uuid`;
    expect(claims).toEqual({ backend: "temporal", pending: true });
  });

  test("a fire's end brings a buffered fire forward, and only then", async () => {
    if (!shared || !client) return;
    const scope = await workspace();
    const buffered = await task(scope);
    const plain = await task(scope);
    await save(buffered, {
      nextFireAtMs: Date.now() + 600_000,
      bufferedFireAtMs: Date.now() - 30_000,
    });
    await save(plain, { nextFireAtMs: Date.now() + 600_000 });
    expect(await nudgeScheduledTaskFire(client.db, { ...scope, taskId: buffered.id })).toBe(true);
    expect(await nudgeScheduledTaskFire(client.db, { ...scope, taskId: plain.id })).toBe(false);
    const nudged = await withScheduledTaskScope(client.db, scope, (tx) =>
      readScheduledTaskOrchestration(tx, buffered.id),
    );
    expect(nudged!.nextFireAtMs).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test("the handover listing finds rows the other backend owns and unfinished handovers", async () => {
    if (!shared || !client) return;
    const scope = await workspace();
    const temporalOwned = await task(scope);
    const postgresOwned = await task(scope);
    const midHandover = await task(scope);
    const withoutRow = await task(scope);
    await save(temporalOwned, { backend: "temporal", nextFireAtMs: null });
    await save(postgresOwned);
    await save(midHandover, { handover: { direction: "to_postgres", phase: "deleting", atMs: 1 } });

    const mine = (refs: { workspaceId: string; taskId: string }[]) =>
      refs
        .filter((ref) => ref.workspaceId === scope.workspaceId)
        .map((ref) => ref.taskId)
        .sort();
    const list = (backend: "temporal" | "postgres", after: string | null, limit: number) =>
      listScheduledTaskHandoverCandidates(client!.db, { backend, after, limit });
    const toPostgres = await list("postgres", null, 500);
    // A task without a row is found from its Temporal Schedule instead.
    expect(mine(toPostgres)).toEqual([temporalOwned.id, midHandover.id].sort());
    expect(mine(toPostgres)).not.toContain(withoutRow.id);
    expect(mine(await list("temporal", null, 500))).toEqual(
      [postgresOwned.id, midHandover.id].sort(),
    );
    // Keyset pages of one cover the same tasks in task id order.
    const paged: { workspaceId: string; taskId: string }[] = [];
    for (let after: string | null = null; ;) {
      const page = await list("postgres", after, 1);
      if (page.length === 0) break;
      paged.push(...page);
      after = page[0]!.taskId;
    }
    expect(paged.map((ref) => ref.taskId)).toEqual(toPostgres.map((ref) => ref.taskId));
  });

  test("deleting the task deletes its row", async () => {
    if (!shared || !client) return;
    const scope = await workspace();
    const owned = await task(scope);
    await save(owned);
    await shared.admin`delete from scheduled_tasks where id = ${owned.id}::uuid`;
    const [{ count } = { count: -1 }] = await shared.admin<{ count: number }[]>`
      select (select count(*) from scheduled_task_orchestration where task_id = ${owned.id}::uuid)
        + (select count(*) from scheduled_task_orchestration_claims where task_id = ${owned.id}::uuid)
        as count`.then((found) => found.map((entry) => ({ count: Number(entry.count) })));
    expect(count).toBe(0);
  });

  test("the tick's lock read returns the row, the clock and the task's state, and waits at most its lock timeout", async () => {
    if (!shared || !client) return;
    const scope = await workspace();
    const owned = await task(scope);
    await save(owned);
    const before = await databaseClockMs(client.db);
    const read = await withScheduledTaskScope(client.db, scope, (tx) =>
      lockScheduledTaskFire(tx, owned.id),
    );
    expect(read!.row.taskId).toBe(owned.id);
    expect(read!.nowMs).toBeGreaterThanOrEqual(before);
    expect(read!.task).toEqual({ visible: true, deleted: false, manual: false });
    await shared.admin`
      update scheduled_tasks set deleted_at = now(), status = 'paused' where id = ${owned.id}::uuid
    `;
    const deleted = await withScheduledTaskScope(client.db, scope, (tx) =>
      lockScheduledTaskFire(tx, owned.id),
    );
    expect(deleted!.task).toEqual({ visible: true, deleted: true, manual: false });

    // Another transaction holds the row: the read gives up after its timeout.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let lockedIt!: () => void;
    const isLocked = new Promise<void>((resolve) => (lockedIt = resolve));
    const holder = withScheduledTaskScope(client.db, scope, async (tx) => {
      await lockScheduledTaskOrchestration(tx, owned.id);
      lockedIt();
      await held;
    });
    await isLocked;
    const startedMs = Date.now();
    try {
      await expect(
        withScheduledTaskScope(client.db, scope, (tx) => lockScheduledTaskFire(tx, owned.id, 300)),
      ).rejects.toThrow();
      expect(Date.now() - startedMs).toBeLessThan(3_000);
    } finally {
      release();
      await holder;
    }
  });
});

function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}
