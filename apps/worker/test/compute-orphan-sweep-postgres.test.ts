import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  acquireLease,
  bootstrapWorkspace,
  commitWarmingToWarm,
  computeSandboxNamed,
  computeSandboxesInUse,
  createDb,
  createSandboxEnrollment,
  createSession,
  endComputeGroupOfArchivedChats,
  releaseLeaseHolder,
  revokeSandboxEnrollment,
} from "@opengeni/db";
import {
  createComputeOrphanSweepProgress,
  sweepComputeOrphans,
  type ComputeSandboxIdentity,
} from "@opengeni/runtime/sandbox";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  COMPUTE_ORPHAN_SWEEP_BUDGET_MS,
  runComputeOrphanSweep,
  sweepComputeOrphansForConfiguredBackend,
} from "../src/activities/sandbox-lease/compute-orphans";

// The orphan sweep against real records, as opengeni_app under FORCE RLS: the
// batch read may only pass sandboxes over, so with it and without it the sweep
// must end, revoke and delete exactly the same ones.
setDefaultTimeout(180_000);

const GATEWAY = "wss://sweep.test/v1/compute/agent-link";
const HOUR_MS = 3_600_000;

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("compute-orphan-sweep");
  if (!shared) return;
  client = createDb(shared.appUrl);
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Workspace = { accountId: string; workspaceId: string; subjectId: string };
type Box = ComputeSandboxIdentity & { accountId: string; sessionId: string };

async function workspace(): Promise<Workspace> {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "compute-orphan-sweep",
    accountExternalId: id,
    accountName: "Compute orphan sweep",
    workspaceExternalSource: "compute-orphan-sweep",
    workspaceExternalId: id,
    workspaceName: "Compute orphan sweep",
    subjectId: `user:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

/** A chat with an idle warm sandbox its lease and enrollment name. */
async function liveBox(of: Workspace, options: { held?: boolean } = {}): Promise<Box> {
  const session = await createSession(client.db, {
    accountId: of.accountId,
    workspaceId: of.workspaceId,
    initialMessage: "",
    createdBy: { kind: "subject", subjectId: of.subjectId },
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "compute",
  });
  const group = {
    accountId: of.accountId,
    workspaceId: of.workspaceId,
    sandboxGroupId: session.sandboxGroupId,
  };
  const holder = { kind: "turn" as const, holderId: "turn-1" };
  const sandboxId = `sbx-${crypto.randomUUID()}`;
  const enrollmentId = crypto.randomUUID();
  await acquireLease(client.db, {
    computePolicy: "unbounded_test_fixture",
    ...group,
    ...holder,
    backend: "compute",
    leaseTtlMs: 45_000,
  });
  await commitWarmingToWarm(client.db, {
    ...group,
    expectedEpoch: 0,
    instanceId: sandboxId,
    leaseTtlMs: 45_000,
  });
  if (!options.held) {
    await releaseLeaseHolder(client.db, { ...group, ...holder, idleGraceMs: 0 });
  }
  await createSandboxEnrollment(client.db, {
    ...group,
    enrollmentId,
    hasDisplay: false,
    workspaceRoot: "/workspace",
  });
  return { ...group, sandboxId, enrollmentId, sessionId: session.id };
}

async function setLease(box: Box, change: Record<string, unknown>) {
  const admin = shared!.admin;
  await admin`update sandbox_leases set ${admin(change)}
    where workspace_id = ${box.workspaceId} and sandbox_group_id = ${box.sandboxGroupId}`;
}

async function setChat(box: Box, change: Record<string, unknown>) {
  const admin = shared!.admin;
  await admin`update sessions set ${admin(change)}
    where workspace_id = ${box.workspaceId} and id = ${box.sessionId}`;
}

type Listed = { identity: ComputeSandboxIdentity; createdMs: number };

/** The control service's inventory; a delete of a sandbox already gone succeeds. */
class Inventory {
  readonly boxes = new Map<string, Listed>();
  readonly deletes: string[] = [];

  add(identity: ComputeSandboxIdentity, ageMs = HOUR_MS) {
    this.boxes.set(identity.sandboxId, { identity, createdMs: Date.now() - ageMs });
  }

  views() {
    return [...this.boxes.values()].map(({ identity, createdMs }) => ({
      id: identity.sandboxId,
      created_ms: createdMs,
      metadata: {
        opengeni_gateway: GATEWAY,
        opengeni_workspace_id: identity.workspaceId,
        opengeni_sandbox_group_id: identity.sandboxGroupId,
        opengeni_enrollment_id: identity.enrollmentId,
      },
    }));
  }

  readonly control = {
    list: async () => this.views() as never,
    delete: async (sandboxId: string) => {
      this.deletes.push(sandboxId);
      this.boxes.delete(sandboxId);
    },
  };
}

type SweepInput = Parameters<typeof sweepComputeOrphans>[0];

/** The worker's wiring; `batched: false` is the sweep before the batch read. */
async function sweep(
  inventory: Inventory,
  options: { batched: boolean } & Partial<Pick<SweepInput, "inUse" | "named" | "signal">>,
) {
  const { batched, ...overrides } = options;
  return await sweepComputeOrphans({
    control: inventory.control,
    gateway: GATEWAY,
    ...(batched ? { inUse: readInUse } : {}),
    named: (identity) => computeSandboxNamed(client.db, identity),
    endIfUnused: (identity) => endComputeGroupOfArchivedChats(client.db, identity),
    revokeEnrollment: async (input) => {
      await revokeSandboxEnrollment(client.db, input);
    },
    progress: createComputeOrphanSweepProgress(),
    ...overrides,
  });
}

const readInUse = (workspaceId: string, sandboxes: readonly ComputeSandboxIdentity[]) =>
  computeSandboxesInUse(client.db, { workspaceId, sandboxes });

/** One sandbox of every kind the sweep has to tell apart, by label. */
async function world() {
  const inventory = new Inventory();
  const labels = new Map<string, string>();
  const boxes = new Map<string, Box>();
  const home = await workspace();
  const other = await workspace();
  const place = (label: string, box: Box, ageMs?: number) => {
    labels.set(box.sandboxId, label);
    boxes.set(label, box);
    inventory.add(box, ageMs);
  };
  const dayOld = new Date(Date.now() - 25 * HOUR_MS);
  const make = async (
    label: string,
    change?: (box: Box) => Promise<unknown>,
    options: { held?: boolean; ageMs?: number } = {},
  ) => {
    const box = await liveBox(home, options);
    await change?.(box);
    place(label, box, options.ageMs);
  };
  await make("live");
  await make("live-held", undefined, { held: true });
  await make("resuming", (box) => setLease(box, { liveness: "warming", instance_id: null }));
  await make("orphan-lease-moved-on", (box) => setLease(box, { instance_id: "another-box" }));
  await make("orphan-revoked", (box) => revokeSandboxEnrollment(client.db, box));
  await make("orphan-just-created", (box) => setLease(box, { instance_id: "another-box" }), {
    ageMs: 60_000,
  });
  await make("archived", (box) => setChat(box, { archived_at: dayOld }));
  await make("archived-held", (box) => setChat(box, { archived_at: dayOld }), { held: true });
  await make("archived-today", (box) => setChat(box, { archived_at: new Date() }));
  await make("archived-working", (box) =>
    setChat(box, { archived_at: dayOld, status: "requires_action" }),
  );
  await make("check-fails");
  place("other-workspace-live", await liveBox(other));
  // The other workspace's live records, claimed under this workspace.
  const foreign = await liveBox(other);
  place("orphan-claims-foreign-records", { ...foreign, workspaceId: home.workspaceId });
  place("orphan-of-deleted-workspace", {
    ...foreign,
    sandboxId: `sbx-${crypto.randomUUID()}`,
    workspaceId: crypto.randomUUID(),
  });
  const failing = boxes.get("check-fails")!.sandboxId;
  const named = async (identity: ComputeSandboxIdentity) => {
    if (identity.sandboxId === failing) throw new Error("database unavailable");
    return await computeSandboxNamed(client.db, identity);
  };
  /** What the records say of each sandbox after a sweep. */
  const records = async () => {
    const state: Record<string, unknown> = {};
    for (const [label, box] of boxes) {
      const [row] = await shared!.admin`
        select e.status, lease.liveness, lease.group_end_requested_at is not null as ending
        from enrollments e
        left join sandbox_leases lease on lease.workspace_id = e.workspace_id
          and lease.sandbox_group_id = e.sandbox_group_id
        where e.id = ${box.enrollmentId}`;
      state[label] = { ...row, listed: inventory.boxes.has(box.sandboxId) };
    }
    return state;
  };
  const label = (identities: readonly ComputeSandboxIdentity[]) =>
    identities.map((identity) => labels.get(identity.sandboxId)).sort();
  return { inventory, boxes, named, records, label, home };
}

/** The control service's API over one inventory. */
const serve = (inventory: Inventory, onList: () => void = () => {}) =>
  Bun.serve({
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (request.method === "DELETE") {
        await inventory.control.delete(pathname.split("/").at(-1)!);
        return Response.json({});
      }
      onList();
      return Response.json(inventory.views());
    },
  });

const configured = (server: ReturnType<typeof serve>) =>
  testSettings({
    computeApiUrl: `http://127.0.0.1:${server.port}`,
    computeApiKey: "control-key",
    computeLinkUrl: GATEWAY,
  });

/** The database, telling `begun` as each transaction starts. */
const onTransaction = (begun: () => void) =>
  new Proxy(client.db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "transaction") return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => {
        begun();
        return (value as (...values: unknown[]) => unknown).apply(target, args);
      };
    },
  });

describe("the compute orphan sweep over real records", () => {
  test("ends, revokes and deletes exactly what it did before the batch read", async () => {
    if (!shared) return;
    const before = await world();
    const after = await world();
    const failedRead = await world();
    const run = async (
      of: Awaited<ReturnType<typeof world>>,
      options: Parameters<typeof sweep>[1],
    ) => {
      const result = await sweep(of.inventory, options);
      return {
        examined: result.examined,
        failed: result.failed,
        deleted: of.label(result.deleted),
        ended: of.label(result.ended),
        records: await of.records(),
      };
    };
    const old = await run(before, { batched: false, named: before.named });
    // The batch vouches for a sandbox only the exact check would fail on, so
    // the failing one is withheld from its answer here.
    const failing = after.boxes.get("check-fails")!.sandboxId;
    const batched = await run(after, {
      batched: true,
      named: after.named,
      inUse: async (workspaceId, sandboxes) =>
        (await readInUse(workspaceId, sandboxes)).filter((id) => id !== failing),
    });
    const withoutAnswer = await run(failedRead, {
      batched: true,
      named: failedRead.named,
      inUse: async () => {
        throw new Error("database unavailable");
      },
    });
    expect(batched).toEqual(old);
    expect(withoutAnswer).toEqual(old);
    expect(old).toMatchObject({
      failed: 1,
      ended: ["archived"],
      deleted: [
        "orphan-claims-foreign-records",
        "orphan-lease-moved-on",
        "orphan-of-deleted-workspace",
        "orphan-revoked",
      ],
    });
    // Claiming another workspace's enrollment never revokes it.
    expect(old.records["orphan-claims-foreign-records"]).toMatchObject({ status: "active" });
  });

  test("a sandbox that changes between the batch read and its turn is judged on what is true then", async () => {
    if (!shared) return;
    const home = await workspace();
    const inventory = new Inventory();
    const revived = await liveBox(home);
    const restored = await liveBox(home);
    const abandoned = await liveBox(home);
    await setLease(revived, { instance_id: "another-box" });
    await setChat(restored, { archived_at: new Date(Date.now() - 25 * HOUR_MS) });
    for (const box of [revived, restored, abandoned]) inventory.add(box);
    const result = await sweep(inventory, {
      batched: true,
      inUse: async (workspaceId, sandboxes) => {
        const answer = await readInUse(workspaceId, sandboxes);
        await setLease(revived, { instance_id: revived.sandboxId });
        await setChat(restored, { archived_at: null });
        await setLease(abandoned, { instance_id: "another-box" });
        return answer;
      },
    });
    // Live again: kept. Abandoned since: left for the next pass, which takes it.
    expect(result).toMatchObject({ deleted: [], ended: [], failed: 0 });
    expect(inventory.deletes).toEqual([]);
    const next = await sweep(inventory, { batched: true });
    expect(next.deleted.map((box) => box.sandboxId)).toEqual([abandoned.sandboxId]);
    expect([...inventory.boxes.keys()].sort()).toEqual(
      [revived.sandboxId, restored.sandboxId].sort(),
    );
  });

  test("two workers at once, one still on the old sweep, do what one does", async () => {
    if (!shared) return;
    const one = await world();
    const two = await world();
    await sweep(one.inventory, { batched: true });
    const results = await Promise.all([
      sweep(two.inventory, { batched: true }),
      sweep(two.inventory, { batched: false }),
    ]);
    expect(await two.records()).toEqual(await one.records());
    expect(results.map((result) => result.failed)).toEqual([0, 0]);
    // The group's end is asked for once, whoever gets there first.
    expect(results.flatMap((result) => two.label(result.ended))).toEqual(["archived"]);
  });

  test("a worker that hangs in its batch read is stopped, and the next one does its work", async () => {
    if (!shared) return;
    const of = await world();
    const before = await of.records();
    const stop = new AbortController();
    const hung = sweep(of.inventory, {
      batched: true,
      inUse: () => new Promise<string[]>(() => {}),
      signal: stop.signal,
    });
    // Another worker's pass does not wait for the hung one.
    const other = await sweep(of.inventory, { batched: true });
    expect(other.deleted).toHaveLength(4);
    expect(of.label(other.ended)).toEqual(["archived"]);
    stop.abort();
    expect(await hung).toMatchObject({ deleted: [], ended: [], failed: 0 });
    expect(before.live).toEqual((await of.records()).live);
  });

  test("the worker's own sweep reads the sandboxes in use together, past reads that fail", async () => {
    if (!shared) return;
    const home = await workspace();
    const inventory = new Inventory();
    const live = await Promise.all(Array.from({ length: 12 }, () => liveBox(home)));
    const orphan = await liveBox(home);
    await setLease(orphan, { instance_id: "another-box" });
    const lockedAway = await liveBox(await workspace());
    // PostgreSQL refuses a NUL in text, so this workspace's queries fail at once.
    const refused = { ...(await liveBox(await workspace())), sandboxId: "sbx-\u0000" };
    for (const box of [...live, orphan, lockedAway, refused]) inventory.add(box);
    const server = serve(inventory);
    let transactions = 0;
    const counted = onTransaction(() => {
      transactions += 1;
    });
    const warnings = new Map<string, Record<string, unknown>>();
    const observability = {
      info: () => {},
      warn: (message: string, fields: Record<string, unknown>) => warnings.set(message, fields),
    };
    const unlock = Promise.withResolvers<void>();
    const locked = Promise.withResolvers<void>();
    const holding = shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(
        hashtextextended(${`session-tenancy:${lockedAway.workspaceId}`}, 0))`;
      locked.resolve();
      await unlock.promise;
    });
    const startedAt = Date.now();
    try {
      await locked.promise;
      const deleted = await sweepComputeOrphansForConfiguredBackend(
        configured(server),
        counted,
        observability as never,
      );
      expect(deleted).toBe(1);
      // The locked workspace's read and check each end at their own short
      // limit, far inside the pass's budget.
      expect(Date.now() - startedAt).toBeLessThan(COMPUTE_ORPHAN_SWEEP_BUDGET_MS / 2);
    } finally {
      unlock.resolve();
      await holding;
      await server.stop(true);
    }
    expect(inventory.deletes).toEqual([orphan.sandboxId]);
    const failedReads = warnings.get("sandbox reaper: compute sandbox batch reads failed");
    // PostgreSQL's reason only: the driver's message repeats the query and its ids.
    expect(failedReads).toEqual({
      failed: 2,
      error: expect.stringMatching(/^invalid byte sequence/),
    });
    // The stale inventory, one batch read, the orphan's check and revoke, and
    // the two failing workspaces' reads and checks. Checking the twelve live ones
    // singly would take 24 more.
    expect(transactions).toBeLessThanOrEqual(10);
  });

  test("a sweep out of time leaves the rest for the next one instead of failing it", async () => {
    if (!shared) return;
    const inventory = new Inventory();
    for (let index = 0; index < 100; index += 1) {
      inventory.add({
        sandboxId: `sbx-${crypto.randomUUID()}`,
        workspaceId: crypto.randomUUID(),
        sandboxGroupId: crypto.randomUUID(),
        enrollmentId: crypto.randomUUID(),
      });
    }
    let listed = false;
    const server = serve(inventory, () => {
      listed = true;
    });
    const budgetMs = 3_000;
    const endsAtMs = Date.now() + budgetMs;
    // A loop kept busy past the budget from the first batch read on: the
    // time is up before the signal's timer has had a chance to run.
    const busy = onTransaction(() => {
      if (listed) Bun.sleepSync(Math.max(1, endsAtMs + 200 - Date.now()));
    });
    const warnings: string[] = [];
    let completed: Record<string, unknown> | undefined;
    try {
      await runComputeOrphanSweep(
        configured(server),
        busy,
        {
          info: (_message: string, fields: Record<string, unknown>) => {
            completed = fields;
          },
          warn: (message: string) => warnings.push(message),
        } as never,
        budgetMs,
      );
    } finally {
      await server.stop(true);
    }
    expect(completed).toMatchObject({ examined: 100, deleted: 0, failed: 0, stoppedEarly: true });
    expect(warnings).toEqual([]);
    expect(inventory.deletes).toEqual([]);
  });

  test("a stale inventory read the sweep stopped is logged as stopped", async () => {
    if (!shared) return;
    const server = serve(new Inventory());
    const warnings: Record<string, unknown>[] = [];
    try {
      // The time is up before the stale inventory has answered.
      await runComputeOrphanSweep(
        configured(server),
        onTransaction(() => Bun.sleepSync(100)),
        {
          info: () => {},
          warn: (message: string, fields: Record<string, unknown>) =>
            warnings.push({ message, ...fields }),
        } as never,
        50,
      );
    } finally {
      await server.stop(true);
    }
    expect(warnings).toEqual([
      {
        message: "sandbox reaper: stale compute enrollment inventory failed",
        error: "ComputeOrphanSweepStopped",
      },
    ]);
  });

  test("a failure PostgreSQL did not explain is logged without the driver's query", async () => {
    if (!shared) return;
    const inventory = new Inventory();
    inventory.add({
      sandboxId: `sbx-${crypto.randomUUID()}`,
      workspaceId: crypto.randomUUID(),
      sandboxGroupId: crypto.randomUUID(),
      enrollmentId: crypto.randomUUID(),
    });
    const server = serve(inventory);
    const query = () => new Error("Failed query: select secret");
    const unreachable = onTransaction(() => {
      throw Object.assign(query(), {
        cause: Object.assign(query(), { code: "ECONNREFUSED", cause: query() }),
      });
    });
    const warnings: Record<string, unknown>[] = [];
    try {
      await runComputeOrphanSweep(configured(server), unreachable, {
        info: () => {},
        warn: (message: string, fields: Record<string, unknown>) =>
          warnings.push({ message, ...fields }),
      } as never);
    } finally {
      await server.stop(true);
    }
    expect(warnings).toEqual([
      {
        message: "sandbox reaper: stale compute enrollment inventory failed",
        error: "ECONNREFUSED",
      },
      {
        message: "sandbox reaper: compute sandbox batch reads failed",
        failed: 1,
        error: "ECONNREFUSED",
      },
    ]);
    expect(inventory.deletes).toEqual([]);
  });
});
