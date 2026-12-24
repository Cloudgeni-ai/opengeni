import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { createDb, type Database, rawRows, readStartingWith } from "../src/database";
import { withSharedReads } from "../src/database/shared-reads";
import { bootstrapWorkspace } from "../src/index";

// A read's first question leaves with BEGIN. It must get exactly what it got
// when it waited for BEGIN and the scope first: the same tenant, the same rows,
// its own error, and nothing from a transaction it does not end up using.

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: ReturnType<typeof createDb>;
type Tenant = { accountId: string; workspaceId: string };
let tenantA: Tenant;
let tenantB: Tenant;

async function tenant(): Promise<Tenant> {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Reads",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Reads",
    subjectId: id,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  return { accountId, workspaceId: workspaceId! };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("read-starting-with");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
  tenantA = await tenant();
  tenantB = await tenant();
  await shared.admin.unsafe(`
    create table first_read_probe (
      account_id text not null, workspace_id text not null, note text not null);
    alter table first_read_probe enable row level security;
    alter table first_read_probe force row level security;
    create policy tenant_scope on first_read_probe
      using (workspace_id = current_setting('opengeni.workspace_id', true)
        and account_id = current_setting('opengeni.account_id', true));
    grant select on first_read_probe to opengeni_app`);
  for (const { accountId, workspaceId } of [tenantA, tenantB])
    await shared.admin`
      insert into first_read_probe values (${accountId}, ${workspaceId}, ${workspaceId})`;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await proxy?.close();
  await shared?.release();
}, 60_000);

const notes = (db: Database) =>
  rawRows<{ note: string }>(db, sql`select note from first_read_probe`);
const note = (scope: Parameters<typeof readStartingWith>[1]) =>
  readStartingWith(client.db, scope, notes, (_, rows) => rows.map((row) => row.note));

/** The waits of `run` once each of its statements is known on the connection. */
async function waits(run: () => Promise<unknown>): Promise<number> {
  for (let round = 0; round < 3; round++) {
    await run();
    // A shared transaction commits just after its last read.
    await Bun.sleep(20);
    proxy.reset();
  }
  await run();
  return proxy.flights();
}

describe("a read that starts with a question", () => {
  test("waits once when shared, and for its COMMIT when alone", async () => {
    expect(await note(tenantA)).toEqual([tenantA.workspaceId]);
    expect(await waits(() => withSharedReads(() => note(tenantA)))).toBe(1);
    expect(await waits(() => note(tenantA))).toBe(2);
  });

  test("reads of one scope that come together leave together", async () => {
    const both = () =>
      withSharedReads(() =>
        Promise.all([note(tenantA), note({ accountId: null, workspaceId: tenantA.workspaceId })]),
      );
    expect(await waits(both)).toBe(1);
    expect(proxy.statements().filter((text) => /^begin/i.test(text.trim()))).toHaveLength(1);
    expect(await both()).toEqual([[tenantA.workspaceId], [tenantA.workspaceId]]);
  });

  test("a read that joins an open transaction asks there", async () => {
    await withSharedReads(async () => {
      const seen = await note(tenantA);
      proxy.reset();
      expect(await note(tenantA)).toEqual(seen);
      expect(proxy.statements()).toEqual([expect.stringContaining("first_read_probe")]);
    });
  });

  test("can ask more in the same transaction", async () => {
    const transaction = sql`select pg_current_xact_id_if_assigned() is null as "readOnly",
      transaction_timestamp()::text as began`;
    const read = () =>
      readStartingWith(
        client.db,
        tenantA,
        (db) => rawRows<{ began: string }>(db, transaction),
        async (db, [first]) => {
          const [second] = await rawRows<{ began: string }>(db, transaction);
          return [first!.began, second!.began];
        },
      );
    for (const [first, second] of [await read(), await withSharedReads(read)])
      expect(second).toBe(first!);
  });

  test("another account's workspace gives what it gives alone, never the rows", async () => {
    const foreign = { accountId: tenantB.accountId, workspaceId: tenantA.workspaceId };
    const outcome = (run: Promise<unknown>) =>
      run.then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String((error as Error).cause ?? error) }),
      );
    const alone = await outcome(note(foreign));
    expect(alone).not.toEqual({ value: [tenantA.workspaceId] });
    expect(await outcome(withSharedReads(() => note(foreign)))).toEqual(alone);
    const [mine, shared_] = await withSharedReads(() =>
      Promise.all([note(tenantA), outcome(note(foreign))]),
    );
    expect(mine).toEqual([tenantA.workspaceId]);
    expect(shared_).toEqual(alone);
  });

  test("its failure is its own", async () => {
    const broken = () =>
      readStartingWith(
        client.db,
        tenantA,
        (db) => rawRows(db, sql`select 1 / 0`),
        () => "answered",
      );
    await expect(broken()).rejects.toMatchObject({ cause: { message: "division by zero" } });
    const [failed, other] = await withSharedReads(() =>
      Promise.allSettled([broken(), note(tenantA)]),
    );
    expect(failed).toMatchObject({ reason: { cause: { message: "division by zero" } } });
    expect(other).toEqual({ status: "fulfilled", value: [tenantA.workspaceId] });
  });

  test("a stale scope or question is asked again", async () => {
    for (const run of [() => note(tenantA), () => withSharedReads(() => note(tenantA))]) {
      for (const place of [1, 2]) {
        await waits(run);
        await Bun.sleep(20);
        proxy.refuseStatement(place);
        expect(await run()).toEqual([tenantA.workspaceId]);
        await Bun.sleep(20);
      }
    }
  });

  test("an answer from outside the transaction is never used", async () => {
    // BEGIN fails: what left with it then runs on its own, without the scope.
    await shared.admin.unsafe(`create policy open_to_none on first_read_probe
      using (coalesce(current_setting('opengeni.workspace_id', true), '') = '')`);
    try {
      proxy.refuseStatement(0);
      expect(await withSharedReads(() => note(tenantA))).toEqual([tenantA.workspaceId]);
    } finally {
      await shared.admin`drop policy open_to_none on first_read_probe`;
    }
  });
});
