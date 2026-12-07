import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "../src";
import {
  claimDueScheduledTaskFires,
  compareAndSetScheduledTaskOwner,
  databaseClockMs,
  listScheduledTaskHandoverCandidates,
  lockScheduledTaskOrchestration,
  nudgeScheduledTaskFire,
  readScheduledTaskOrchestration,
  saveScheduledTaskOrchestration,
  SCHEDULED_TASK_ORCHESTRATION_ROUTINES,
  scheduledTaskOrchestrationRoutinesGranted,
  withScheduledTaskScope,
  type ScheduledTaskOrchestration,
} from "../src/orchestrator-schedules";

// Migration 1875 on PostgreSQL with the production posture: a NOSUPERUSER
// NOBYPASSRLS migration owner, FORCE RLS and the restricted runtime role.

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

async function grantRoutines() {
  await shared!.admin.unsafe(
    `GRANT EXECUTE ON FUNCTION ${SCHEDULED_TASK_ORCHESTRATION_ROUTINES.join(", ")} TO opengeni_app`,
  );
}

describe("migration 1875", () => {
  test("the table forces row security and the definers are withheld from the runtime", async () => {
    if (!shared || !client) return;
    const [table] = await shared.admin<{ rls: boolean; force: boolean }[]>`
      select relrowsecurity as rls, relforcerowsecurity as force
      from pg_class where oid = 'scheduled_task_orchestration'::regclass`;
    expect(table).toEqual({ rls: true, force: true });
    const policies = await shared.admin<{ polname: string }[]>`
      select polname from pg_policy where polrelid = 'scheduled_task_orchestration'::regclass
      order by polname`;
    expect(policies.map((policy) => policy.polname)).toEqual([
      "workspace_isolation",
      "zz_maintenance_claim_select",
      "zz_maintenance_claim_update",
    ]);
    const definers = await shared.admin<{ name: string; definer: boolean; path: string[] }[]>`
      select p.oid::regprocedure::text as name, p.prosecdef as definer, p.proconfig as path
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'opengeni_private'
        and p.proname in ('claim_due_scheduled_task_fires_v1', 'list_scheduled_task_handover_candidates_v1')
      order by 1`;
    expect(definers.map((definer) => definer.definer)).toEqual([true, true]);
    for (const definer of definers) {
      expect(definer.path[0]).toBe(
        `search_path=pg_catalog, ${shared.schema}, opengeni_private, pg_temp`,
      );
    }
    const [publicExecute] = await shared.admin<{ allowed: boolean }[]>`
      select bool_or(has_function_privilege('public', p.oid, 'EXECUTE')) as allowed
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'opengeni_private'
        and p.proname in ('claim_due_scheduled_task_fires_v1', 'list_scheduled_task_handover_candidates_v1')`;
    expect(publicExecute!.allowed).toBe(false);
    expect(await scheduledTaskOrchestrationRoutinesGranted(client.db)).toBe(false);
    await expect(
      claimDueScheduledTaskFires(client.db, { limit: 10, leaseSeconds: 30 }),
    ).rejects.toThrow();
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
    await grantRoutines();
    expect(await scheduledTaskOrchestrationRoutinesGranted(client.db)).toBe(true);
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
    const holder = withScheduledTaskScope(client.db, locked, async (tx) => {
      await lockScheduledTaskOrchestration(tx, locked.id);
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
    // The claim stamped the lease and left the maintenance registry empty.
    const leased = await withScheduledTaskScope(client.db, first, (tx) =>
      readScheduledTaskOrchestration(tx, dueA.id),
    );
    expect(leased!.claimUntilMs).toBeGreaterThan(Date.now());
    const [{ open } = { open: -1 }] = await shared.admin<{ open: number }[]>`
      select count(*)::int as open from opengeni_private.maintenance_claim_capabilities`;
    expect(open).toBe(0);
    const invalid = await claimDueScheduledTaskFires(client.db, {
      limit: 0,
      leaseSeconds: 30,
    }).catch((error: Error) => error);
    expect(String((invalid as Error & { cause?: Error }).cause?.message)).toContain(
      "invalid scheduled task fire claim request",
    );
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

  test("the handover listing finds tasks the other backend owns and unfinished handovers", async () => {
    if (!shared || !client) return;
    await grantRoutines();
    const scope = await workspace();
    const temporalOwned = await task(scope);
    const postgresOwned = await task(scope);
    const midHandover = await task(scope);
    const deleted = await task(scope);
    const manual = await task(scope);
    await save(postgresOwned);
    await save(midHandover, { handover: { direction: "to_postgres", phase: "deleting", atMs: 1 } });
    await shared.admin`update scheduled_tasks set status = 'paused', deleted_at = now() where id = ${deleted.id}::uuid`;
    await shared.admin`update scheduled_tasks set schedule = '{"type":"manual"}'::jsonb where id = ${manual.id}::uuid`;

    const mine = (refs: { workspaceId: string; taskId: string }[]) =>
      refs
        .filter((ref) => ref.workspaceId === scope.workspaceId)
        .map((ref) => ref.taskId)
        .sort();
    const list = (backend: "temporal" | "postgres", after: string | null, limit: number) =>
      listScheduledTaskHandoverCandidates(client!.db, { backend, after, limit });
    const toPostgres = await list("postgres", null, 500);
    expect(mine(toPostgres)).toEqual([temporalOwned.id, midHandover.id].sort());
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
      select count(*)::int as count from scheduled_task_orchestration where task_id = ${owned.id}::uuid`;
    expect(count).toBe(0);
  });
});

function rows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}
