import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { databaseUrlThroughPooler } from "@opengeni/config";
import {
  acquireSharedTestDatabase,
  recordTestRoleOwner,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { chmod, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDb,
  rawRows,
  withDatabaseQueryCancellation,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
} from "../src/database";
import { bootstrapWorkspace, createSession } from "../src/index";
import { anotherPoolerServes, poolerSettingsFromEnvironment } from "../src/pooler-agent";
import { startTestPooler, startTestService, type TestPooler } from "./pooler-fixture";

// Opengeni's own clients through a real PgBouncer in transaction mode with the
// real agent beside it: what the chart's pgbouncer pod runs.

let shared: SharedTestDatabase;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("pooler");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
}, 180_000);
afterAll(async () => {
  await shared?.release();
}, 60_000);

const through = (databaseUrl: string, port: number) =>
  databaseUrlThroughPooler(databaseUrl, `postgres://127.0.0.1:${port}`);
const openClient = (url: string, max: number, options: Parameters<typeof createDb>[1] = {}) =>
  createDb(url, { max, preparedStatements: true, ...options });

const SCOPE_SETTINGS = [
  "account_id",
  "workspace_id",
  "subject_id",
  "initiating_human_subject_id",
  "principal_kind",
  "private_file_owner",
  "organization_tenancy_lifecycle",
];

/** What a transaction that set no scope finds: the settings, and rows it may read. */
async function unscoped(db: Database) {
  const [row] = await rawRows<{ pid: number; scope: string; sessions: number }>(
    db,
    sql`select pg_backend_pid() as pid,
      (select coalesce(string_agg(name || '=' || value, ','), '') from (
        select name, current_setting('opengeni.' || name, true) as value
        from unnest(string_to_array(${SCOPE_SETTINGS.join(",")}, ',')) as name) settings
        where value <> '') as scope,
      (select count(*)::int from sessions) as sessions`,
  );
  return row!;
}

describe("row security through the pooler", () => {
  test("a server connection carries no scope from one transaction to the next", async () => {
    // Two server connections for sixteen clients, so scopes follow each other
    // on the same connection all the time.
    const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "2" });
    const clients = Array.from({ length: 4 }, () =>
      openClient(through(shared.appUrl, pooler.port), 4),
    );
    try {
      const tenants: Array<{
        accountId: string;
        workspaceId: string;
        subjectId: string;
        sessionId: string;
      }> = [];
      for (let index = 0; index < 4; index += 1) {
        const access = await bootstrapWorkspace(clients[0]!.db, {
          accountExternalSource: "pooler",
          accountExternalId: crypto.randomUUID(),
          accountName: `Account ${index}`,
          workspaceExternalSource: "pooler",
          workspaceExternalId: crypto.randomUUID(),
          workspaceName: `Workspace ${index}`,
          subjectId: `subject-${index}`,
        });
        const grant = access.workspaceGrants[0]!;
        const session = await createSession(clients[0]!.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          initialMessage: "Hello",
          resources: [],
          tools: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        });
        tenants.push({ ...grant, sessionId: session.id });
      }
      const servers = new Set<number>();
      let checks = 0;
      const work = async (worker: number) => {
        const { db } = clients[worker % clients.length]!;
        for (let round = 0; round < 40; round += 1) {
          const tenant = tenants[(worker + round) % tenants.length]!;
          const read = async (scoped: Database) => {
            const [row] = await rawRows<{ workspace: string; ids: string[]; pid: number }>(
              scoped,
              sql`select current_setting('opengeni.workspace_id', true) as workspace,
                (select array_agg(id::text) from sessions) as ids, pg_backend_pid() as pid`,
            );
            expect(row!.workspace).toBe(tenant.workspaceId);
            expect(row!.ids).toEqual([tenant.sessionId]);
            servers.add(row!.pid);
          };
          const kind = (worker + round) % 4;
          if (kind === 0) await withWorkspaceRls(db, tenant.workspaceId, read);
          if (kind === 1) {
            await withWorkspaceSubjectRls(db, tenant.workspaceId, tenant.subjectId, read);
          }
          if (kind === 2) {
            // Ends in an error the caller raises.
            const failed = withWorkspaceRls(db, tenant.workspaceId, async (scoped) => {
              await read(scoped);
              throw new Error("the work failed");
            });
            await expect(failed).rejects.toThrow("the work failed");
          }
          if (kind === 3) {
            // Ends in an error the database raises.
            const failed = withWorkspaceRls(db, tenant.workspaceId, (scoped) =>
              rawRows(scoped, sql`select 1 / ${0}::int`),
            );
            await expect(failed).rejects.toThrow();
          }
          const after = await unscoped(db);
          expect({ scope: after.scope, sessions: after.sessions }).toEqual({
            scope: "",
            sessions: 0,
          });
          servers.add(after.pid);
          checks += 1;
        }
      };
      await Promise.all(Array.from({ length: 16 }, (_, worker) => work(worker)));
      expect(checks).toBe(640);
      expect(servers.size).toBe(2);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await pooler.close();
    }
  }, 180_000);

  test("a client that disappears inside a transaction leaves no scope behind", async () => {
    const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "1" });
    const service = await startTestService(pooler.port);
    const watcher = openClient(through(shared.appUrl, pooler.port), 1);
    const victim = openClient(through(shared.appUrl, service.port), 1);
    try {
      const entered = Promise.withResolvers<number>();
      const lost = victim.db.transaction(async (tx) => {
        const [row] = await rawRows<{ pid: number }>(
          tx,
          sql`select pg_backend_pid() as pid, set_config('opengeni.workspace_id', ${crypto.randomUUID()}, true)`,
        );
        entered.resolve(row!.pid);
        await rawRows(tx, sql`select pg_sleep(30)`);
      });
      lost.catch(() => undefined);
      const pid = await entered.promise;
      await service.close();
      await expect(lost).rejects.toThrow();
      const after = await unscoped(watcher.db);
      expect(after.scope).toBe("");
      expect(after.sessions).toBe(0);
      // The pooler closes a connection it cannot return to a clean state.
      expect(after.pid).not.toBe(pid);
    } finally {
      await Promise.all([victim.close(), watcher.close()]);
      await pooler.close();
    }
  }, 120_000);
});

/** The driver's own error: its code and text. */
function describeFailure(error: unknown): string {
  const cause = ((error as { cause?: unknown }).cause ?? error) as {
    code?: string;
    message?: string;
  };
  return `${cause.code ?? "no code"}: ${cause.message ?? String(cause)}`;
}

/** Counts transactions, and proves none ran twice or was lost. */
async function probeTable(name: string) {
  await shared.admin.unsafe(`create table ${name} (id uuid primary key, value int not null)`);
  await shared.admin.unsafe(`grant select, insert on ${name} to opengeni_app`);
}

function traffic(clients: Array<ReturnType<typeof createDb>>, table: string, perClient = 4) {
  const [acknowledged, failures] = [new Set<string>(), [] as string[]];
  const latencies: number[] = [];
  const state = { running: true };
  const loops = clients.flatMap((client) =>
    Array.from({ length: perClient }, async () => {
      while (state.running) {
        const id = crypto.randomUUID();
        const started = performance.now();
        try {
          await client.db.transaction(async (tx) => {
            await rawRows(tx, sql`insert into ${sql.identifier(table)} values (${id}, ${1})`);
            await rawRows(tx, sql`select value from ${sql.identifier(table)} where id = ${id}`);
          });
          acknowledged.add(id);
          latencies.push(performance.now() - started);
        } catch (error) {
          failures.push(describeFailure(error));
        }
        await Bun.sleep(5);
      }
    }),
  );
  return {
    acknowledged,
    failures,
    latencies,
    stop: async () => {
      state.running = false;
      await Promise.all(loops);
    },
  };
}

async function storedIds(table: string): Promise<Set<string>> {
  const rows = await shared.admin.unsafe(`select id::text from ${table}`);
  return new Set(rows.map((row) => row.id as string));
}

/** What the agent logged when its pooler stopped. */
function stopped(pooler: TestPooler) {
  const [, nextPooler, seconds] = /"nextPooler":(true|false),"seconds":([\d.]+)/.exec(
    pooler.agentLog(),
  )!;
  return { nextPooler: nextPooler === "true", seconds: Number(seconds) };
}

/** A pooler with this URL accepts connections, but nothing listens where its database should be. */
function withoutPostgres() {
  const url = new URL(shared.appUrl);
  url.port = "1";
  return url.href;
}

describe("the pooler restarts while clients work", () => {
  test("a planned restart loses no transaction", async () => {
    await probeTable("pooler_drain_probe");
    const first = await startTestPooler(shared.appUrl);
    const service = await startTestService(first.port);
    const clients = [0, 1].map(() => openClient(through(shared.appUrl, service.port), 6));
    let second: TestPooler | undefined;
    try {
      const work = traffic(clients, "pooler_drain_probe");
      // One long transaction that is open when the old pod is told to stop, and
      // outlives every round of the drain.
      const long = clients[0]!.db.transaction(async (tx) => {
        await rawRows(tx, sql`select pg_sleep(15)`);
        return rawRows<{ value: number }>(tx, sql`select ${7}::int as value`);
      });
      await Bun.sleep(1_000);
      second = await startTestPooler(shared.appUrl);
      service.pointTo(second.port);
      await first.drain();
      const before = work.acknowledged.size;
      await Bun.sleep(1_000);
      await work.stop();
      expect((await long)[0]!.value).toBe(7);
      expect([...new Set(work.failures)]).toEqual([]);
      expect(work.acknowledged.size).toBeGreaterThan(before);
      expect(await storedIds("pooler_drain_probe")).toEqual(work.acknowledged);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await service.close();
      await Promise.all([first.close(), second?.close()]);
    }
  }, 120_000);

  // Clients can all have moved to the replacement before the agent sees it. The
  // pooler then has none left, and still serves until the agent does.
  for (const clientsMoveFirst of [false, true]) {
    const order = clientsMoveFirst ? "after its clients have moved there" : "with its clients";
    test(`an evicted pooler serves until it sees its replacement, ${order}`, async () => {
      const table = `pooler_evict_probe_${clientsMoveFirst ? "moved" : "seen"}`;
      await probeTable(table);
      const service = await startTestService(0);
      // Where the agent looks. For clients that move first, it changes later.
      const agentService = clientsMoveFirst ? await startTestService(0) : service;
      const first = await startTestPooler(shared.appUrl, {
        OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${agentService.port}`,
      });
      // While no pod is ready, Kubernetes keeps sending connections to the stopping one.
      service.pointTo(first.port);
      agentService.pointTo(first.port);
      const clients = [0, 1].map(() =>
        openClient(through(shared.appUrl, service.port), 6, { maxLifetimeSeconds: 1 }),
      );
      // Only the drain closes this one, so the agent finds a client at every look.
      const staying = openClient(through(shared.appUrl, service.port), 1, {
        idleTimeoutSeconds: 0,
      });
      let second: TestPooler | undefined;
      try {
        if (!clientsMoveFirst) await rawRows(staying.db, sql`select 1`);
        const work = traffic(clients, table);
        await Bun.sleep(500);
        const drained = first.drain();
        await Bun.sleep(3_000);
        const during = work.acknowledged.size;
        await Bun.sleep(1_000);
        expect(work.acknowledged.size).toBeGreaterThan(during);
        // The drain starts by closing idle clients, and logs only when it is done.
        const config = await first.show("SHOW CONFIG");
        expect(config.find((row) => row.key === "client_idle_timeout")?.value).toBe("0");
        second = await startTestPooler(shared.appUrl);
        service.pointTo(second.port);
        if (clientsMoveFirst) {
          await Bun.sleep(4_000);
          const { pathname } = new URL(shared.appUrl);
          const left = (await first.show("SHOW CLIENTS")).filter(
            (client) =>
              client.database === pathname.slice(1) &&
              !client.application_name?.startsWith("database-pooler:"),
          );
          expect(left).toEqual([]);
          expect(first.agentLog()).not.toContain("drained");
          agentService.pointTo(second.port);
        }
        await drained;
        expect(first.agentLog()).toContain('"nextPooler":true');
        const before = work.acknowledged.size;
        await Bun.sleep(1_000);
        await work.stop();
        expect([...new Set(work.failures)]).toEqual([]);
        expect(work.acknowledged.size).toBeGreaterThan(before);
        expect(await storedIds(table)).toEqual(work.acknowledged);
      } finally {
        await Promise.all([...clients, staying].map((client) => client.close()));
        await service.close();
        if (agentService !== service) await agentService.close();
        await Promise.all([first.close(), second?.close()]);
      }
    }, 120_000);
  }

  // Nobody uses this pooler when it is told to stop, but the next transaction
  // may come at any moment and still finds only this one. A second pooler that
  // answers without PostgreSQL must not count. (A real Service might keep sending
  // new connections there while it is ready; the agent can't change that.)
  for (const [pods, secondPod] of [
    ["one pod", false],
    ["a second one without PostgreSQL does not count", true],
  ] as const) {
    test(`an idle evicted pooler takes new clients until another one serves: ${pods}`, async () => {
      const service = await startTestService(0);
      const first = await startTestPooler(shared.appUrl, {
        OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${service.port}`,
      });
      const broken = secondPod ? await startTestPooler(withoutPostgres()) : undefined;
      let replacement: TestPooler | undefined;
      const newClient = async () => {
        const client = openClient(through(shared.appUrl, service.port), 1);
        try {
          return await client.db.transaction((tx) =>
            rawRows<{ value: number }>(tx, sql`select ${7}::int as value`),
          );
        } finally {
          await client.close();
        }
      };
      try {
        service.pointTo(broken?.port ?? first.port);
        const drained = first.drain();
        await Bun.sleep(5_000);
        service.pointTo(first.port);
        expect((await newClient())[0]!.value).toBe(7);
        expect(first.agentLog()).not.toContain("drained");
        replacement = await startTestPooler(shared.appUrl);
        service.pointTo(replacement.port);
        await drained;
        expect(first.agentLog()).toContain('"nextPooler":true');
        expect((await newClient())[0]!.value).toBe(7);
      } finally {
        await service.close();
        await Promise.all([first.close(), broken?.close(), replacement?.close()]);
      }
    }, 60_000);
  }

  test("an evicted pooler keeps serving while the Service still sends it connections", async () => {
    const service = await startTestService(0);
    // The agent's looks take turns by themselves, however often clients connect.
    const agentService = await startTestService(0);
    const second = await startTestPooler(shared.appUrl);
    const first = await startTestPooler(shared.appUrl, {
      OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${agentService.port}`,
    });
    service.pointTo(first.port, second.port);
    agentService.pointTo(first.port, second.port);
    try {
      const drained = first.drain();
      await Bun.sleep(5_000);
      for (let index = 0; index < 4; index += 1) {
        const client = openClient(through(shared.appUrl, service.port), 1);
        await rawRows(client.db, sql`select 1`).finally(() => client.close());
      }
      expect(first.agentLog()).not.toContain("drained");
      service.pointTo(second.port);
      agentService.pointTo(second.port);
      await drained;
      expect(stopped(first).nextPooler).toBe(true);
    } finally {
      await Promise.all([service.close(), agentService.close()]);
      await Promise.all([first.close(), second.close()]);
    }
  }, 60_000);

  test("a pooler whose own console does not answer gives up its look in time", async () => {
    const pooler = await startTestPooler(shared.appUrl);
    const silent = { run: () => new Promise<never>(() => {}), close: async () => undefined };
    const settings = poolerSettingsFromEnvironment({
      OPENGENI_DATABASE_URL: shared.appUrl,
      OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${pooler.port}`,
    });
    try {
      const password = decodeURIComponent(new URL(shared.appUrl).password);
      const since = Date.now();
      expect(await anotherPoolerServes(settings, password, silent, 1_000)).toBe(false);
      expect(Date.now() - since).toBeLessThan(4_000);
    } finally {
      await pooler.close();
    }
  }, 60_000);

  test("an idle evicted pooler stops soon when another one already serves", async () => {
    const service = await startTestService(0);
    const second = await startTestPooler(shared.appUrl);
    const pooler = await startTestPooler(shared.appUrl, {
      OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${service.port}`,
    });
    service.pointTo(second.port);
    try {
      await pooler.drain();
      expect(stopped(pooler).nextPooler).toBe(true);
      expect(stopped(pooler).seconds).toBeLessThan(15);
    } finally {
      await service.close();
      await Promise.all([pooler.close(), second.close()]);
    }
  }, 60_000);

  test("an evicted pooler without a replacement stops in time, with and without clients", async () => {
    const stop = async (withClient: boolean) => {
      const service = await startTestService(0);
      const pooler = await startTestPooler(shared.appUrl, {
        OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${service.port}`,
        OPENGENI_POOLER_NEXT_POOLER_WAIT_MS: "4000",
      });
      service.pointTo(pooler.port);
      const client = openClient(through(shared.appUrl, service.port), 1);
      try {
        if (withClient) await rawRows(client.db, sql`select 1`);
        await pooler.drain();
        return stopped(pooler);
      } finally {
        await client.close();
        await service.close();
        await pooler.close();
      }
    };
    for (const { nextPooler, seconds } of [await stop(true), await stop(false)]) {
      expect(nextPooler).toBe(false);
      expect(seconds).toBeGreaterThan(4);
      // The limit and the move itself.
      expect(seconds).toBeLessThan(20);
    }
  }, 90_000);

  test("a next pooler without PostgreSQL behind it does not count", async () => {
    const service = await startTestService(0);
    const first = await startTestPooler(shared.appUrl, {
      OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${service.port}`,
      OPENGENI_POOLER_NEXT_POOLER_WAIT_MS: "6000",
    });
    const second = await startTestPooler(withoutPostgres());
    service.pointTo(first.port);
    const client = openClient(through(shared.appUrl, service.port), 1);
    try {
      await rawRows(client.db, sql`select 1`);
      service.pointTo(second.port);
      await first.drain();
      expect(stopped(first).nextPooler).toBe(false);
    } finally {
      await client.close();
      await service.close();
      await Promise.all([first.close(), second.close()]);
    }
  }, 60_000);

  test("a lost pooler costs the transactions it carried, and clients come back by themselves", async () => {
    await probeTable("pooler_loss_probe");
    const first = await startTestPooler(shared.appUrl);
    const service = await startTestService(first.port);
    const clients = [0, 1].map(() => openClient(through(shared.appUrl, service.port), 6));
    let second: TestPooler | undefined;
    try {
      const work = traffic(clients, "pooler_loss_probe");
      await Bun.sleep(1_000);
      second = await startTestPooler(shared.appUrl);
      service.pointTo(second.port);
      await first.kill();
      await Bun.sleep(1_000);
      const [failures, before] = [work.failures.length, work.acknowledged.size];
      await Bun.sleep(1_000);
      await work.stop();
      // At most the transaction each of the eight loops had open.
      expect(failures).toBeLessThanOrEqual(8);
      expect(work.failures.length).toBe(failures);
      expect(work.acknowledged.size).toBeGreaterThan(before);
      const stored = await storedIds("pooler_loss_probe");
      for (const id of work.acknowledged) expect(stored.has(id)).toBe(true);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await service.close();
      await Promise.all([first.close(), second?.close()]);
    }
  }, 120_000);
});

describe("a caller leaves while its query runs", () => {
  test("only that query is cancelled, on a server connection others use too", async () => {
    // One server connection: a cancel that arrives late or at the wrong place
    // would hit somebody else's transaction.
    const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "1" });
    const clients = [0, 1].map(() => openClient(through(shared.appUrl, pooler.port), 3));
    await probeTable("pooler_cancel_probe");
    try {
      const work = traffic([clients[1]!], "pooler_cancel_probe", 3);
      for (let round = 0; round < 20; round += 1) {
        const started = performance.now();
        const error = await withDatabaseQueryCancellation(
          clients[0]!.db,
          AbortSignal.timeout(20 + round * 5),
          () => clients[0]!.db.transaction((tx) => rawRows(tx, sql`select pg_sleep(20)`)),
        ).then(
          () => undefined,
          (failure: unknown) => failure,
        );
        expect(error).toBeDefined();
        expect(performance.now() - started).toBeLessThan(5_000);
      }
      await work.stop();
      expect([...new Set(work.failures)]).toEqual([]);
      expect(work.acknowledged.size).toBeGreaterThan(20);
      expect(await storedIds("pooler_cancel_probe")).toEqual(work.acknowledged);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await pooler.close();
    }
  }, 60_000);
});

describe("the login's password rotates", () => {
  /** A login of its own whose password the test changes the way operators do. */
  async function rotatingLogin() {
    const role = `opengeni_bypass_${crypto.randomUUID().replaceAll("-", "")}`;
    // Characters that mean something to a URL, the pooler's files or SQL.
    const [previous, next] = [`old'p"w%${role.slice(-6)}`, `new"p'w #${role.slice(-6)}`];
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
    await shared.admin.unsafe(`create role ${role} login password ${literal(previous)}`);
    await recordTestRoleOwner(shared.admin, role);
    const directory = await mkdtemp(join(tmpdir(), "og-pooler-passwords-"));
    // Under root the agent runs as another user.
    await chmod(directory, 0o755);
    const files = {
      currentPasswordFile: join(directory, "password"),
      previousPasswordFile: join(directory, "previous-password"),
    };
    await writeFile(files.currentPasswordFile, previous);
    const url = new URL(shared.appUrl);
    url.username = role;
    url.password = encodeURIComponent(previous);
    // The order docs/deployment.md gives operators. Files change in one step,
    // as a mounted Secret's do.
    const replace = async (path: string, password: string) => {
      await writeFile(`${path}.next`, password);
      await rename(`${path}.next`, path);
    };
    return {
      role,
      url: url.href,
      files,
      passwords: [previous, next],
      environment: {
        OPENGENI_DATABASE_PASSWORD_FILE: files.currentPasswordFile,
        OPENGENI_DATABASE_PREVIOUS_PASSWORD_FILE: files.previousPasswordFile,
      },
      announce: async () => {
        await replace(files.previousPasswordFile, previous);
        await replace(files.currentPasswordFile, next);
      },
      change: () => shared.admin.unsafe(`alter role ${role} password ${literal(next)}`),
      finish: () => replace(files.previousPasswordFile, ""),
      close: async () => {
        await rm(directory, { recursive: true, force: true });
        await shared.admin.unsafe(`drop role ${role}`);
      },
    };
  }

  test("clients keep working while the role, the pooler and the applications switch", async () => {
    const login = await rotatingLogin();
    const { role, files } = login;
    const pooler = await startTestPooler(login.url, login.environment);
    // Short client connections, so the applications log in all the time.
    const client = openClient(through(login.url, pooler.port), 12, {
      passwordFiles: files,
      maxLifetimeSeconds: 1,
    });
    const failures: string[] = [];
    const state = { running: true };
    let [completed, width] = [0, 2];
    const servers = async () =>
      (await shared.admin`select pid from pg_stat_activity where usename = ${role}`).map(
        (row) => row.pid as number,
      );
    try {
      const loops = Array.from({ length: 12 }, async (_, index) => {
        while (state.running) {
          if (index < width) {
            await rawRows(client.db, sql`select pg_sleep(${0.1})`).then(
              () => (completed += 1),
              (error) => failures.push(describeFailure(error)),
            );
          }
          await Bun.sleep(10);
        }
      });
      await Bun.sleep(1_500);
      await login.announce();
      await Bun.sleep(1_500);
      const before = await servers();
      await login.change();
      // More statements at once need more server connections than are open, so
      // the pooler meets the new password right away.
      width = 12;
      await Bun.sleep(3_000);
      await login.finish();
      const after = await servers();
      expect(after.some((pid) => !before.includes(pid))).toBe(true);
      const count = completed;
      await Bun.sleep(2_500);
      state.running = false;
      await Promise.all(loops);
      expect([...new Set(failures)]).toEqual([]);
      expect(completed).toBeGreaterThan(count);
      expect(pooler.agentLog()).toContain("the pooler uses the rotated password");
      for (const password of login.passwords) expect(pooler.agentLog()).not.toContain(password);
    } finally {
      state.running = false;
      await client.close();
      await pooler.close();
      await login.close();
    }
  }, 120_000);

  test("a pooler that waits for its replacement still follows the password", async () => {
    const login = await rotatingLogin();
    const service = await startTestService(0);
    const environment = {
      ...login.environment,
      OPENGENI_POOLER_SERVICE_ADDRESS: `127.0.0.1:${service.port}`,
    };
    const first = await startTestPooler(login.url, environment);
    service.pointTo(first.port);
    const client = openClient(through(login.url, service.port), 8, {
      passwordFiles: login.files,
      maxLifetimeSeconds: 1,
    });
    // Only the drain closes this one, so the agent finds a client at every look.
    const staying = openClient(through(login.url, service.port), 1, {
      passwordFiles: login.files,
      idleTimeoutSeconds: 0,
    });
    const failures: string[] = [];
    const state = { running: true };
    let [completed, width] = [0, 1];
    let second: TestPooler | undefined;
    try {
      await rawRows(staying.db, sql`select 1`);
      const loops = Array.from({ length: 8 }, async (_, index) => {
        while (state.running) {
          if (index < width) {
            await client.db
              .transaction((tx) => rawRows(tx, sql`select pg_sleep(${0.1})`))
              .then(
                () => (completed += 1),
                (error) => failures.push(describeFailure(error)),
              );
          }
          await Bun.sleep(10);
        }
      });
      await Bun.sleep(500);
      const drained = first.drain();
      await Bun.sleep(1_000);
      await login.announce();
      await Bun.sleep(1_500);
      await login.change();
      // More transactions at once need new server connections, with the new password.
      width = 8;
      await Bun.sleep(3_000);
      expect(first.agentLog()).toContain("the pooler uses the rotated password");
      expect(first.agentLog()).not.toContain("drained");
      expect([...new Set(failures)]).toEqual([]);
      await login.finish();
      second = await startTestPooler(login.url, environment);
      service.pointTo(second.port);
      await drained;
      expect(first.agentLog()).toContain('"nextPooler":true');
      const count = completed;
      await Bun.sleep(1_000);
      state.running = false;
      await Promise.all(loops);
      expect([...new Set(failures)]).toEqual([]);
      expect(completed).toBeGreaterThan(count);
    } finally {
      state.running = false;
      await Promise.all([client.close(), staying.close()]);
      await service.close();
      await Promise.all([first.close(), second?.close()]);
      await login.close();
    }
  }, 120_000);
});

describe("a full pool", () => {
  test("transactions that hold the whole pool get their second connection from the reserve", async () => {
    const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "2" });
    const client = openClient(through(shared.appUrl, pooler.port), 8);
    try {
      let holding = 0;
      let allHold!: () => void;
      const bothHold = new Promise<void>((resolve) => (allHold = resolve));
      const nested = () =>
        client.db.transaction(async (outer) => {
          await rawRows(outer, sql`select 1`);
          if (++holding === 2) allHold();
          await bothHold;
          // The pool's two connections are both in a transaction that waits here.
          // With four such transactions the reserve of two would be held as well.
          const [row] = await rawRows<{ value: number }>(client.db, sql`select 1 as value`);
          return row!.value;
        });
      const done = Promise.all([nested(), nested()]);
      expect(await Promise.race([done, Bun.sleep(30_000).then(() => "blocked")])).toEqual([1, 1]);
    } finally {
      await client.close();
      await pooler.close();
    }
  }, 60_000);
});

describe("the pooler's numbers", () => {
  test("say how many connections are shared", async () => {
    const pooler = await startTestPooler(shared.appUrl, { OPENGENI_POOLER_POOL_SIZE: "2" });
    const client = openClient(through(shared.appUrl, pooler.port), 8);
    try {
      await Promise.all(
        Array.from({ length: 8 }, () => rawRows(client.db, sql`select pg_sleep(${0.2})`)),
      );
      const value = async (name: string) =>
        Number(
          new RegExp(`^opengeni_database_pooler_${name} (\\S+)$`, "m").exec(
            await pooler.metrics(),
          )![1],
        );
      const [idle, used] = [await value("servers_idle"), await value("servers_used")];
      expect(idle + used).toBe(2);
      expect(await value("clients_waiting")).toBe(0);
      expect(await value("transactions_total")).toBeGreaterThanOrEqual(8);
      expect(await value("wait_seconds_total")).toBeGreaterThan(0.3);
    } finally {
      await client.close();
      await pooler.close();
    }
  }, 60_000);
});
