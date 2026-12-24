import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { type SQL, sql } from "drizzle-orm";

import {
  createDb,
  type Database,
  rawRows,
  withRlsContext,
  withSessionRlsActorContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../src/database";
import { withSharedReads } from "../src/database/shared-reads";
import { bootstrapWorkspace } from "../src/index";
import { withOrgAgentsVisible } from "../src/organization-agent-runtime";
import * as schema from "../src/schema";

// Reads marked `sharedRead` use one read-only transaction inside
// `withSharedReads`. Each must get exactly what its own transaction gave it:
// the same rows, tenant and actor, and nobody else's error.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let db: Database;

type Tenant = { accountId: string; workspaceId: string; subjectId: string };
let tenantA: Tenant;
let tenantB: Tenant;

const SHARED = { sharedRead: true } as const;

async function tenant(label: string): Promise<Tenant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${label}-${suffix}`,
    accountName: label,
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${label}-${suffix}`,
    workspaceName: label,
    subjectId: `subject-${label}-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("shared-reads");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  db = client.db;
  tenantA = await tenant("a");
  tenantB = await tenant("b");
  await shared.admin`create table shared_read_probe (workspace_id text not null, note text not null)`;
  await shared.admin`alter table shared_read_probe enable row level security`;
  await shared.admin`alter table shared_read_probe force row level security`;
  await shared.admin`
    create policy tenant_scope on shared_read_probe
      using (workspace_id = current_setting('opengeni.workspace_id', true))
      with check (workspace_id = current_setting('opengeni.workspace_id', true))`;
  await shared.admin`grant select, insert on shared_read_probe to opengeni_app`;
}, 180_000);

beforeEach(async () => {
  await shared.admin`truncate shared_read_probe`;
  for (const { workspaceId } of [tenantA, tenantB]) {
    await shared.admin`insert into shared_read_probe values (${workspaceId}, 'first')`;
  }
});

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Seen = {
  transaction: string;
  workspace: string;
  subject: string;
  initiator: string;
  readOnly: string;
  notes: number;
};

async function look(scoped: Database, before: SQL = sql`select 1`): Promise<Seen> {
  await scoped.execute(before);
  const [seen] = await rawRows<Seen>(
    scoped,
    sql`select
      pg_backend_pid() || '/' || extract(epoch from transaction_timestamp())::text as transaction,
      current_setting('opengeni.workspace_id', true) as workspace,
      coalesce(current_setting('opengeni.subject_id', true), '') as subject,
      coalesce(current_setting('opengeni.initiating_human_subject_id', true), '') as initiator,
      current_setting('transaction_read_only') as "readOnly",
      (select count(*)::int from shared_read_probe) as notes`,
  );
  return seen!;
}

const read = (workspaceId: string, before?: SQL) =>
  withWorkspaceRls(db, workspaceId, (scoped) => look(scoped, before), SHARED);

const transactions = (seen: Seen[]) => new Set(seen.map(({ transaction }) => transaction)).size;

describe("shared reads", () => {
  test("reads of one scope use one read-only transaction, at the same time and in a row", async () => {
    const seen = await withSharedReads(async () => {
      const together = await Promise.all([1, 2, 3].map(() => read(tenantA.workspaceId)));
      return [...together, await read(tenantA.workspaceId), await read(tenantA.workspaceId)];
    });
    expect(transactions(seen)).toBe(1);
    for (const each of seen) {
      expect(each).toMatchObject({ workspace: tenantA.workspaceId, readOnly: "on", notes: 1 });
    }
  });

  test("a read that keeps its plans still shares with one that does not", async () => {
    const planned = () =>
      withWorkspaceRls(
        db,
        tenantA.workspaceId,
        async (tx) => {
          const seen = await look(tx);
          const [row] = await rawRows<{ mode: string }>(
            tx,
            sql`select current_setting('plan_cache_mode') as mode`,
          );
          return { ...seen, mode: row!.mode };
        },
        { ...SHARED, planFamily: "session-read" },
      );
    const [plain, kept] = await withSharedReads(() =>
      Promise.all([read(tenantA.workspaceId), planned()]),
    );
    expect(transactions([plain, kept])).toBe(1);
    expect(kept.mode).toBe("auto");
    // Also when it is the one that opens their transaction.
    const [first, second] = await withSharedReads(() =>
      Promise.all([planned(), read(tenantA.workspaceId)]),
    );
    expect(transactions([first, second])).toBe(1);
    expect(first.mode).toBe("auto");
    expect((await planned()).mode).toBe("force_generic_plan");
  });

  test("a read outside withSharedReads or without the mark shares with no other", async () => {
    const outside = await Promise.all([read(tenantA.workspaceId), read(tenantA.workspaceId)]);
    const unmarked = await withSharedReads(() =>
      Promise.all([1, 2].map(() => withWorkspaceRls(db, tenantA.workspaceId, (tx) => look(tx)))),
    );
    expect(transactions([...outside, ...unmarked])).toBe(4);
    for (const each of outside) expect(each).toMatchObject({ readOnly: "on", notes: 1 });
    for (const each of unmarked) expect(each).toMatchObject({ readOnly: "off", notes: 1 });
  });

  test("a read that names its workspace's account shares with one that does not; another account's does not", async () => {
    const inAccount = (accountId: string) =>
      withRlsContext(
        db,
        { accountId, workspaceId: tenantA.workspaceId },
        async (tx) => {
          const seen = await look(tx);
          const [row] = await rawRows<{ account: string }>(
            tx,
            sql`select current_setting('opengeni.account_id', true) as account`,
          );
          return { ...seen, account: row!.account };
        },
        SHARED,
      );
    const [resolved, named] = await withSharedReads(() =>
      Promise.all([read(tenantA.workspaceId), inAccount(tenantA.accountId)]),
    );
    expect(transactions([resolved, named])).toBe(1);
    expect(named.account).toBe(tenantA.accountId);
    // Exactly what it gets without sharing: its own account, or its own refusal.
    const outcome = (run: Promise<{ account: string }>) =>
      run.then(
        ({ account }) => account,
        (error: unknown) => String((error as Error).cause ?? error),
      );
    const alone = await outcome(inAccount(tenantB.accountId));
    const [, other] = await withSharedReads(() =>
      Promise.all([read(tenantA.workspaceId), outcome(inAccount(tenantB.accountId))]),
    );
    expect(other).toBe(alone);
    expect(other).not.toBe(tenantA.accountId);
  });

  test("different tenants, subjects, actors and locks never share", async () => {
    const actor = (initiatingHumanSubjectId: string) => () =>
      withSessionRlsActorContext({ subjectId: tenantA.subjectId, initiatingHumanSubjectId }, () =>
        read(tenantA.workspaceId),
      );
    const seen = await withSharedReads(() =>
      Promise.all([
        read(tenantA.workspaceId),
        read(tenantB.workspaceId),
        withWorkspaceSubjectRls(db, tenantA.workspaceId, "someone", (tx) => look(tx), SHARED),
        actor("user:one")(),
        actor("user:two")(),
        withRlsContext(db, tenantA, (tx) => look(tx), SHARED, "none"),
      ]),
    );
    expect(transactions(seen)).toBe(6);
    expect(seen.map(({ workspace }) => workspace)).toEqual([
      tenantA.workspaceId,
      tenantB.workspaceId,
      ...Array.from({ length: 4 }, () => tenantA.workspaceId),
    ]);
    expect(seen.map(({ initiator }) => initiator)).toEqual([
      "",
      "",
      "",
      "user:one",
      "user:two",
      "",
    ]);
    expect(seen[2]!.subject).toBe("someone");
  });

  test("a read sees what was committed before it, also in a transaction that was already open", async () => {
    await withSharedReads(async () => {
      const before = await read(tenantA.workspaceId);
      // Keeps the transaction open across the write.
      const slow = read(tenantA.workspaceId, sql`select pg_sleep(0.05)`);
      await withWorkspaceRls(db, tenantA.workspaceId, (tx) =>
        tx.execute(sql`insert into shared_read_probe values (${tenantA.workspaceId}, 'second')`),
      );
      const after = await read(tenantA.workspaceId);
      expect([before.notes, after.notes]).toEqual([1, 2]);
      expect(transactions([before, after, await slow])).toBe(1);
    });
  });

  test("one read's database error reaches only that read", async () => {
    const [first, broken, last] = await withSharedReads(() =>
      Promise.allSettled([
        read(tenantA.workspaceId, sql`select pg_sleep(0.05)`),
        read(tenantA.workspaceId, sql`select 1 / 0`),
        read(tenantA.workspaceId),
      ]),
    );
    expect(first).toMatchObject({ status: "fulfilled", value: { notes: 1 } });
    expect(last).toMatchObject({ status: "fulfilled", value: { notes: 1 } });
    expect(broken.status).toBe("rejected");
    expect(String((broken as PromiseRejectedResult).reason.cause)).toContain("division by zero");
  });

  test("another read's database error leaves no gap in a read that catches errors", async () => {
    // Drizzle reads the rows of a built query in another way than those of raw SQL.
    const lookups: Record<string, (scoped: Database) => Promise<unknown[]>> = {
      raw: (scoped) => rawRows(scoped, sql`select note from shared_read_probe`),
      built: async (scoped) =>
        await scoped.select({ id: schema.workspaces.id }).from(schema.workspaces).limit(1),
    };
    const answers: Record<string, (rows: Promise<unknown[]>) => Promise<unknown>> = {
      "goes on without it": async (rows) => (await rows.catch(() => [])).length,
      "throws an error of its own": async (rows) => {
        const found = await rows.catch(() => {
          throw new Error("no notes");
        });
        return found.length;
      },
    };
    const cases = Object.entries(answers).flatMap(([name, answer]) =>
      Object.entries(lookups).flatMap(([kind, lookUp]) =>
        // The failure comes before the read's first statement, or before its second.
        [0, 1].map((answered) => ({ name, answer, kind, lookUp, answered })),
      ),
    );
    for (const { name, answer, kind, lookUp, answered } of cases) {
      const [reader, broken] = await withSharedReads(async () => {
        const failed = Promise.withResolvers<void>();
        const reading = withWorkspaceRls(
          db,
          tenantA.workspaceId,
          async (scoped) => {
            for (let done = 0; done < answered; done += 1) await lookUp(scoped);
            await failed.promise;
            return await answer(lookUp(scoped));
          },
          SHARED,
        );
        const breaking = read(tenantA.workspaceId, sql`select 1 / 0`).finally(failed.resolve);
        return await Promise.allSettled([reading, breaking]);
      });
      expect([name, kind, answered, reader]).toEqual([
        name,
        kind,
        answered,
        { status: "fulfilled", value: 1 },
      ]);
      expect(broken.status).toBe("rejected");
    }
  });

  test("a read that catches its own error answers as it does alone", async () => {
    const reading = () =>
      withWorkspaceRls(
        db,
        tenantA.workspaceId,
        async (scoped) => {
          const before = await look(scoped);
          await scoped.execute(sql`select 1 / 0`).catch(() => undefined);
          return before.notes;
        },
        SHARED,
      );
    // A failed statement fails its whole transaction, caught or not.
    const [alone] = await Promise.allSettled([reading()]);
    const [beside, other] = await withSharedReads(() =>
      Promise.allSettled([reading(), read(tenantA.workspaceId)]),
    );
    expect(alone.status).toBe("rejected");
    expect(beside).toEqual(alone);
    expect(other).toMatchObject({ status: "fulfilled", value: { notes: 1 } });
  });

  test("an application error passes unchanged, runs once and leaves the others alone", async () => {
    const mine = new Error("not a database error");
    let runs = 0;
    const [failed, other] = await withSharedReads(() =>
      Promise.allSettled([
        withWorkspaceRls(
          db,
          tenantA.workspaceId,
          async () => {
            runs += 1;
            throw mine;
          },
          SHARED,
        ),
        read(tenantA.workspaceId, sql`select pg_sleep(0.02)`),
      ]),
    );
    expect((failed as PromiseRejectedResult).reason).toBe(mine);
    expect(runs).toBe(1);
    expect(other).toMatchObject({ status: "fulfilled", value: { readOnly: "on" } });
  });

  test("a marked callback that writes or nests still works, in its own transaction", async () => {
    await withSharedReads(async () => {
      const [other] = await Promise.all([
        read(tenantA.workspaceId),
        withWorkspaceRls(
          db,
          tenantA.workspaceId,
          (tx) =>
            tx.execute(
              sql`insert into shared_read_probe values (${tenantA.workspaceId}, 'written')`,
            ),
          SHARED,
        ),
      ]);
      expect(other.workspace).toBe(tenantA.workspaceId);
      const nested = await withWorkspaceRls(
        db,
        tenantA.workspaceId,
        (tx) => tx.transaction((inner) => look(inner as unknown as Database)),
        SHARED,
      );
      expect(nested).toMatchObject({ readOnly: "off", notes: 2 });
    });
  });

  test("a read that changes its transaction gets one of its own, also when it catches the refusal", async () => {
    const setting = "opengeni.org_agents_v1";
    const changes: Record<string, (scoped: Database) => Promise<unknown>> = {
      setting: (scoped) => scoped.execute(sql`select set_config(${setting}, '1', true)`),
      "setting, in SQL": (scoped) => scoped.execute(sql`set local opengeni.org_agents_v1 = '1'`),
      lock: (scoped) => scoped.execute(sql`select pg_advisory_xact_lock(4711)`),
      savepoint: (scoped) => scoped.transaction(async () => undefined),
      // What a read of a chat that runs an organization agent does.
      "organization agents": (scoped) => withOrgAgentsVisible(scoped, async () => undefined),
    };
    const state = async (scoped: Database) => {
      const [row] = await rawRows<{ transaction: string; readOnly: string; value: string }>(
        scoped,
        sql`select pg_backend_pid() || '/' || transaction_timestamp()::text as transaction,
          current_setting('transaction_read_only') as "readOnly",
          coalesce(current_setting(${setting}, true), '') || '/' || (
            select count(*) from pg_locks
            where locktype = 'advisory' and objid = 4711 and pid = pg_backend_pid()) as value`,
      );
      return row!;
    };
    const watch = async (scoped: Database) => {
      const seen = [];
      for (let round = 0; round < 8; round += 1) seen.push(await state(scoped));
      return seen;
    };
    for (const [name, change] of Object.entries(changes)) {
      for (const catches of [false, true]) {
        // It opens the transaction, or joins one that is open already.
        for (const joins of [false, true]) {
          let runs = 0;
          const changing = async (scoped: Database) => {
            runs += 1;
            await (catches ? change(scoped).catch(() => undefined) : change(scoped));
            return await state(scoped);
          };
          const [changed, watched] = await withSharedReads(async () => {
            const opened = Promise.withResolvers<void>();
            const watching = withWorkspaceRls(
              db,
              tenantA.workspaceId,
              async (scoped) => {
                await state(scoped);
                opened.resolve();
                return await watch(scoped);
              },
              SHARED,
            );
            if (joins) await opened.promise;
            return await Promise.all([
              withWorkspaceRls(db, tenantA.workspaceId, changing, SHARED),
              watching,
            ]);
          });
          const label = `${name}, ${catches ? "caught" : "not caught"}, ${joins ? "joins" : "opens"}`;
          expect([label, runs, changed.readOnly]).toEqual([label, 2, "off"]);
          expect([label, ...new Set(watched.map(({ value }) => value))]).toEqual([label, "/0"]);
          expect([label, new Set(watched.map(({ transaction }) => transaction)).size]).toEqual([
            label,
            1,
          ]);
          expect(watched[0]!.transaction).not.toBe(changed.transaction);
        }
      }
    }
  });

  test("a lost connection costs its reads one more try", async () => {
    const seen = await withSharedReads(async () => {
      const pending = [1, 2].map(() => read(tenantA.workspaceId, sql`select pg_sleep(0.3)`));
      await Bun.sleep(100);
      await shared.admin`
        select pg_terminate_backend(pid) from pg_stat_activity
          where datname = current_database() and query like '%pg_sleep(0.3)%'
            and pid <> pg_backend_pid()`;
      return await Promise.all(pending);
    });
    expect(seen.map(({ notes, readOnly }) => ({ notes, readOnly }))).toEqual([
      { notes: 1, readOnly: "off" },
      { notes: 1, readOnly: "off" },
    ]);
  });

  test("many reads at once spread over a few transactions, and all of them end", async () => {
    const seen = await withSharedReads(() =>
      Promise.all(Array.from({ length: 24 }, () => read(tenantA.workspaceId))),
    );
    expect(transactions(seen)).toBeLessThanOrEqual(6);
    // Nothing keeps a transaction, its connection or its locks afterwards.
    await Bun.sleep(50);
    const [open] = await shared.admin`
      select count(*)::int as count from pg_stat_activity
        where datname = current_database() and usename = 'opengeni_app' and state <> 'idle'`;
    expect(open!.count).toBe(0);
  });
});
