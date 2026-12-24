import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { eq, sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";

import {
  createDb,
  type Database,
  rawRows,
  readInRlsContext,
  readInWorkspace,
  withRlsContext,
  withSessionRlsActorContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
} from "../src/database";
import { withRlsScope } from "../src/database/rls-context";
import { withSharedReads } from "../src/database/shared-reads";
import {
  type SessionRlsActorContext,
  sessionRlsActorContext,
  withSiteViewerRlsContext,
} from "../src/database/actor-context";
import {
  bootstrapWorkspace,
  createSession,
  getSession,
  withSiteRuntimeAdmission,
} from "../src/index";
import * as schema from "../src/schema";
import { sent } from "../src/sent-together";

// A read marked `sharedRead` starts while its transaction is still opening. It
// must get exactly what it got when it waited for that, however it asks.

const probe = pgTable("early_read_probe", {
  accountId: text("account_id").notNull(),
  workspaceId: text("workspace_id").notNull(),
  name: text("name").notNull(),
});

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: ReturnType<typeof createDb>;
type Tenant = { accountId: string; workspaceId: string };
let tenantA: Tenant;
let tenantB: Tenant;

async function tenant(name: string): Promise<Tenant> {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: name,
    subjectId: id,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  return { accountId, workspaceId: workspaceId! };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("early-read");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
  tenantA = await tenant("Early A");
  tenantB = await tenant("Early B");
  await shared.admin.unsafe(`
    create table early_read_probe (
      account_id text not null, workspace_id text not null, name text not null);
    alter table early_read_probe enable row level security;
    alter table early_read_probe force row level security;
    create policy tenant_scope on early_read_probe
      using (workspace_id = current_setting('opengeni.workspace_id', true)
        and account_id = current_setting('opengeni.account_id', true));
    grant select on early_read_probe to opengeni_app`);
  for (const [name, { accountId, workspaceId }] of Object.entries({
    "Early A": tenantA,
    "Early B": tenantB,
  }))
    await shared.admin`insert into early_read_probe values (${accountId}, ${workspaceId}, ${name})`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

const names = async (db: Database) => {
  const rows = await db.select({ name: probe.name }).from(probe);
  return rows.map((row) => row.name);
};
const account = async (db: Database, { accountId }: Tenant) => {
  const [row] = await db
    .select({ name: schema.managedAccounts.name })
    .from(schema.managedAccounts)
    .where(eq(schema.managedAccounts.id, accountId));
  return row?.name;
};
/** The one transaction each statement of a read must run in, and its scope. */
const where = async (db: Database) => {
  const [row] = await rawRows<{ transaction: string; workspace: string; readOnly: string }>(
    db,
    sql`select pg_backend_pid() || '/' || transaction_timestamp()::text as transaction,
      current_setting('opengeni.workspace_id', true) as workspace,
      current_setting('transaction_read_only') as "readOnly"`,
  );
  return row!;
};

/** The waits of `run` once each of its statements is known on the connection. */
async function waits(run: () => Promise<unknown>): Promise<number> {
  for (let round = 0; round < 3; round++) {
    await run();
    // The transaction commits just after its last read.
    await Bun.sleep(20);
    proxy.reset();
  }
  await run();
  return proxy.flights();
}

type Around = <T>(run: () => Promise<T>) => Promise<T>;
/** `together` is how many transactions two reads of one scope use at once. */
const ways: { way: string; around: Around; together: number }[] = [
  { way: "alone", around: (run) => run(), together: 2 },
  { way: "inside withSharedReads", around: (run) => withSharedReads(run), together: 1 },
];

for (const { way, around, together } of ways) {
  describe(`a read that starts with its transaction, ${way}`, () => {
    test("waits for the database once per answer it needs", async () => {
      const read = (body: (db: Database) => Promise<unknown>) => () =>
        around(() => readInWorkspace(client.db, tenantA.workspaceId, body));
      expect(await read(names)()).toEqual(["Early A"]);
      expect(await waits(read(names))).toBe(1);
      expect(await waits(read(where))).toBe(1);
      expect(
        await waits(
          read(async (db) => await Promise.all([sent(names(db)), account(db, tenantA), where(db)])),
        ),
      ).toBe(1);
      expect(
        await waits(
          read(async (db) => {
            await names(db);
            return await account(db, tenantA);
          }),
        ),
      ).toBe(2);
    });

    test("keeps to one transaction and scope, also when it asks late", async () => {
      // Late: past the moment statements can follow BEGIN, before and after the
      // transaction is open.
      proxy.setDelayMs(30);
      try {
        const seen = await around(() =>
          readInRlsContext(client.db, tenantA, async (db) => {
            const answers = [where(db)];
            await Bun.sleep(5);
            answers.push(
              where(db),
              names(db).then((found) => {
                expect(found).toEqual(["Early A"]);
                return where(db);
              }),
            );
            await Bun.sleep(100);
            answers.push(where(db));
            return await Promise.all(answers);
          }),
        );
        expect(seen).toHaveLength(4);
        for (const each of seen) {
          expect(each).toEqual(seen[0]!);
          expect(each).toMatchObject({ workspace: tenantA.workspaceId, readOnly: "on" });
        }
      } finally {
        proxy.setDelayMs(0);
      }
    });

    test("one that asks late gets nothing when its transaction is not used", async () => {
      // The named account is not the workspace's, so the read runs alone.
      const foreign = { accountId: tenantB.accountId, workspaceId: tenantA.workspaceId };
      const seen: unknown[] = [];
      const read = () =>
        readInRlsContext(client.db, foreign, async (db) => {
          await Bun.sleep(40);
          const rows = await names(db).catch((error: unknown) => {
            seen.push("refused");
            throw error;
          });
          seen.push(rows);
          return rows;
        });
      const outcome = (run: Promise<unknown>) => run.then(String, (error: unknown) => `${error}`);
      const expected = await outcome(read());
      await Bun.sleep(60);
      seen.length = 0;
      expect(await outcome(around(read))).toBe(expected);
      await Bun.sleep(60);
      expect(seen.flat()).not.toContain("Early A");
      // It hears that it gets none, instead of waiting for ever.
      expect(seen).toContain("refused");
    });

    test("asks for the account only once it is known", async () => {
      const named = await around(() =>
        withRlsScope(
          client.db,
          { accountId: null, workspaceId: tenantA.workspaceId, locks: [] },
          async (_db, { accountId }) => accountId,
          { sharedRead: true },
        ),
      );
      expect(named).toBe(tenantA.accountId);
    });

    test("keeps its own actor when it had to wait for a connection", async () => {
      const actorOf = async (db: Database) => {
        const subject = sessionRlsActorContext.getStore()?.subjectId;
        await where(db);
        return [subject, sessionRlsActorContext.getStore()?.subjectId];
      };
      const seen = await around(() =>
        Promise.all(
          ["one", "two", "three"].map((subjectId) =>
            withSessionRlsActorContext({ subjectId }, () =>
              readInRlsContext(client.db, tenantA, actorOf),
            ),
          ),
        ),
      );
      expect(seen).toEqual([
        ["one", "one"],
        ["two", "two"],
        ["three", "three"],
      ]);
    });

    test("keeps its own context in a transaction another read opened", async () => {
      const caller = new AsyncLocalStorage<string>();
      const callerOf = async (db: Database) => {
        const before = caller.getStore();
        return [before, (await where(db)).transaction, caller.getStore()];
      };
      const seen = await around(() =>
        Promise.all(
          ["one", "two"].map((name) =>
            caller.run(name, () => readInRlsContext(client.db, tenantA, callerOf)),
          ),
        ),
      );
      expect(seen.map(([before, , after]) => [before, after])).toEqual([
        ["one", "one"],
        ["two", "two"],
      ]);
      expect(new Set(seen.map(([, transaction]) => transaction)).size).toBe(together);
    });

    test("a refused BEGIN, scope or question is asked again", async () => {
      const read = () => around(() => readInWorkspace(client.db, tenantA.workspaceId, names));
      for (const place of [0, 1, 2]) {
        await waits(read);
        await Bun.sleep(20);
        proxy.refuseStatement(place);
        expect(await read()).toEqual(["Early A"]);
        await Bun.sleep(20);
      }
    });

    test("a reader it uses reads on in the same scope, and any other scope is its own", async () => {
      const outer = <T>(read: (db: Database) => Promise<T>) =>
        around(() => readInWorkspace(client.db, tenantA.workspaceId, read));
      const sameScope = () =>
        outer(async (db) => [
          await where(db),
          await readInRlsContext(db, tenantA, where),
          await withWorkspaceRls(db, tenantA.workspaceId, where),
        ]);
      const [first, ...nested] = await sameScope();
      expect(nested).toEqual([first!, first!]);
      expect(first).toMatchObject({ workspace: tenantA.workspaceId, readOnly: "on" });
      // Also when it is the first thing the read does.
      expect(await outer((db) => readInRlsContext(db, tenantA, names))).toEqual(["Early A"]);
      expect(await waits(sameScope)).toBe(3);
      expect(proxy.statements().join(" ")).not.toMatch(/savepoint/i);

      const subject = async (db: Database) => {
        const [row] = await rawRows<{ subject: string | null }>(
          db,
          sql`select nullif(current_setting('opengeni.subject_id', true), '') as subject`,
        );
        return row!.subject;
      };
      expect(
        await outer(async (db) => [
          await withWorkspaceSubjectRls(db, tenantA.workspaceId, "someone", subject),
          await withSessionRlsActorContext({ subjectId: "actor" }, () =>
            withWorkspaceRls(db, tenantA.workspaceId, subject),
          ),
          await subject(db),
          await withWorkspaceRls(db, tenantB.workspaceId, names),
          await names(db),
        ]),
      ).toEqual(["someone", "actor", null, ["Early B"], ["Early A"]]);
      // Another organization's account over this workspace: as when it is alone.
      const foreign = { accountId: tenantB.accountId, workspaceId: tenantA.workspaceId };
      const outcome = (run: Promise<unknown>) => run.then(String, (error: unknown) => `${error}`);
      expect(await outcome(outer((db) => withRlsContext(db, foreign, names)))).toBe(
        await outcome(withRlsContext(client.db, foreign, names)),
      );
    });

    test("whoever a nested reader reads for, it reads as in an ordinary transaction", async () => {
      const root = crypto.randomUUID();
      const site = { siteId: crypto.randomUUID(), principal: "viewer" };
      const someone = { subjectId: "someone" };
      const inWorkspace: Around = (run) => run();
      const actor =
        (context: SessionRlsActorContext): Around =>
        (run) =>
          withSessionRlsActorContext(context, run);
      const people: Around[] = [
        inWorkspace,
        actor(someone),
        actor({ subjectId: "another" }),
        actor({ ...someone, agentRootSessionId: root }),
        actor({ ...someone, privateFileOwnerSubjectId: "owner" }),
        actor({ ...someone, initiatingHumanSubjectId: "human" }),
        (run) => withSiteViewerRlsContext(site, run),
        (run) => withSiteViewerRlsContext({ ...site, principal: "another" }, run),
        (run) => withSiteViewerRlsContext({ ...site, siteId: root }, run),
      ];
      const workspaces = [tenantA.workspaceId, tenantB.workspaceId];
      const settings = async (db: Database) => {
        const rows = await rawRows<{ name: string; value: string }>(
          db,
          sql`select name, coalesce(current_setting('opengeni.' || name, true), '') as value
            from unnest(array['account_id', 'workspace_id', 'agent_root_session_id', 'site_id',
              'site_viewer_principal', 'subject_id', 'private_file_owner',
              'initiating_human_subject_id']) as name`,
        );
        return rows.map(({ name, value }) => `${name}=${value}`).join(" ");
      };
      const scope = (workspaceId: string) => ({ accountId: null, workspaceId, locks: [] });
      const seen = async (outer: Around, inner: Around, workspaceId: string, sharedRead: boolean) =>
        await outer(() =>
          around(() =>
            withRlsScope(
              client.db,
              scope(tenantA.workspaceId),
              async (db) => [
                await inner(() => withRlsScope(db, scope(workspaceId), settings)),
                await settings(db),
              ],
              { sharedRead },
            ),
          ),
        );
      const distinct = new Set<string>();
      for (const outer of people) {
        for (const inner of people) {
          for (const workspaceId of workspaces) {
            const expected = await seen(outer, inner, workspaceId, false);
            expect(await seen(outer, inner, workspaceId, true)).toEqual(expected);
            distinct.add(expected[0]!);
          }
        }
      }
      expect(distinct.size).toBeGreaterThan(people.length);
    });

    test("a lock its scope does not hold is taken", async () => {
      const lock = { key: `early:${crypto.randomUUID()}`, mode: "shared", hash: "text" } as const;
      const held = async (db: Database) => {
        const [row] = await rawRows<{ held: number }>(
          db,
          sql`select count(*)::int as held from pg_locks
            where locktype = 'advisory' and pid = pg_backend_pid()`,
        );
        return row!.held;
      };
      const scope = { accountId: null, workspaceId: tenantA.workspaceId };
      const counts = await around(() =>
        withRlsScope(
          client.db,
          { ...scope, locks: [] },
          async (db) => [await held(db), await withRlsScope(db, { ...scope, locks: [lock] }, held)],
          { sharedRead: true },
        ),
      );
      expect(counts).toEqual([0, 1]);
    });

    test("reading a chat for a Site request takes no lock, so it runs once", async () => {
      const session = await createSession(client.db, {
        ...tenantA,
        initialMessage: "",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      const admission = {
        workspaceId: tenantA.workspaceId,
        sessionId: session.id,
        admissionId: crypto.randomUUID(),
      };
      const read = () =>
        around(() =>
          withSiteRuntimeAdmission(admission, () =>
            getSession(client.db, tenantA.workspaceId, session.id),
          ),
        );
      await waits(read);
      proxy.reset();
      expect(await read()).toMatchObject({ id: session.id });
      expect(proxy.statements().filter((query) => /^begin/i.test(query))).toHaveLength(1);
      expect(proxy.statements().join(" ")).not.toContain("site_runtime_conversations");
    });

    test("a workspace that does not exist is reported as such", async () => {
      await expect(
        around(() =>
          readInWorkspace(client.db, crypto.randomUUID(), async (db) => {
            if ((await names(db)).length === 0) throw new Error("no names");
          }),
        ),
      ).rejects.toThrow(/workspace/i);
    });
  });
}
