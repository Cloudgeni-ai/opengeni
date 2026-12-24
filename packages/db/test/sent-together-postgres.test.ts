import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { eq, sql } from "drizzle-orm";
import { withRlsContext, type Database } from "../src/database";
import { rawRows } from "../src/database/raw-rows";
import { createDb, type DbClient } from "../src/index";
import * as schema from "../src/schema";
import { sent } from "../src/sent-together";

let shared: SharedTestDatabase;
let proxy: PgWireProxy;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("sent-together");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // Traced from the start: a prepared statement's text is sent only once.
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  client = createDb(proxy.url, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await proxy?.close();
  await shared?.release();
}, 180_000);

const { managedAccounts, workspaces } = schema;
const nobody = "00000000-0000-4000-8000-000000000000";

/**
 * Every way our code sends a statement, each known by a text only it has. They
 * find no row, so any of them may run in any order.
 */
const WAYS: [name: string, text: RegExp, send: (tx: Database) => PromiseLike<unknown>][] = [
  ["a raw statement", /select 1 as raw/, (tx) => tx.execute(sql`select 1 as raw`)],
  ["rawRows", /select 1 as rows/, (tx) => rawRows(tx, sql`select 1 as rows`)],
  [
    "a setting",
    /set_config\('opengeni\.test_order'/,
    (tx) => rawRows(tx, sql`select set_config('opengeni.test_order', ${"1"}, true)`),
  ],
  [
    "a built select",
    /^select "id" from "managed_accounts"/,
    (tx) =>
      tx
        .select({ id: managedAccounts.id })
        .from(managedAccounts)
        .where(eq(managedAccounts.id, nobody)),
  ],
  [
    "a built select with a lock",
    /^select "name" from "workspaces".*for share/,
    (tx) =>
      tx
        .select({ name: workspaces.name })
        .from(workspaces)
        .where(eq(workspaces.id, nobody))
        .limit(1)
        .for("share"),
  ],
  [
    "a built update",
    /^update "workspaces" set "name" = \$1 where "workspaces"."id" = \$2$/,
    (tx) => tx.update(workspaces).set({ name: "none" }).where(eq(workspaces.id, nobody)),
  ],
  [
    "a built update with an answer",
    /^update "workspaces" .* returning "id"/,
    (tx) =>
      tx
        .update(workspaces)
        .set({ name: "none" })
        .where(eq(workspaces.id, nobody))
        .returning({ id: workspaces.id }),
  ],
  [
    "a built delete",
    /^delete from "session_pins"/,
    (tx) => tx.delete(schema.sessionPins).where(eq(schema.sessionPins.id, nobody)),
  ],
  [
    "a built insert",
    /^insert into "session_pins"/,
    (tx) =>
      tx
        .insert(schema.sessionPins)
        .select(tx.select().from(schema.sessionPins).where(eq(schema.sessionPins.id, nobody))),
  ],
];

const nameOf = (statement: string) =>
  WAYS.find(([, text]) => text.test(statement.replace(/\s+/g, " ").trim()))?.[0];

/** Every way straight after every other, so one that leaves later is overtaken. */
const pairs = WAYS.flatMap((first) => WAYS.flatMap((second) => [first, second]));

describe("statements sent together reach PostgreSQL in the order they were called", () => {
  const scope = { accountId: nobody, workspaceId: nobody };
  const HANDLES: Record<string, (send: (tx: Database) => Promise<void>) => Promise<unknown>> = {
    "a transaction": (send) => client.db.transaction((tx) => send(tx as unknown as Database)),
    "a savepoint": (send) =>
      client.db.transaction((tx) =>
        tx.transaction((nested) => send(nested as unknown as Database)),
      ),
    "a scope": (send) => withRlsContext(client.db, scope, send),
  };
  for (const [name, open] of Object.entries(HANDLES)) {
    test(`whichever way they are sent, in ${name}`, async () => {
      const expected = pairs.map(([way]) => way);
      // The first uses of a statement on a connection describe it before it runs.
      for (let round = 0; round < 3; round += 1) {
        proxy.reset();
        await open(async (tx) => {
          await Promise.all(pairs.map(([, , send]) => sent(send(tx))));
        });
        const order = proxy
          .statements()
          .map(nameOf)
          .filter((way) => way !== undefined);
        expect(order).toEqual(expected);
      }
    });
  }
});
