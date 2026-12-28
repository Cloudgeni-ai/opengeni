import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";

import { bootstrapWorkspace, createSession } from "../src";
import { createDb, withWorkspaceRls } from "../src/database";

// The fence trigger on session tables searched pg_locks, which reads every
// lock and backend slot on the server, for every row written. Migration 2135
// lets it re-take a lock its transaction names. These tests pin both halves:
// scoped writes never search pg_locks, and nothing is written unfenced.

let shared: SharedTestDatabase;
let pool: ReturnType<typeof createDb>;
let app: ReturnType<typeof postgres>;
type Target = { accountId: string; workspaceId: string; sessionId: string };
let a: Target;
let b: Target;

const MISSING = "session tenancy mutation requires the workspace fence";
const key = (target: Target) => `session-tenancy:${target.workspaceId}`;

async function newTarget(): Promise<Target> {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(pool.db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Fence",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Fence",
    subjectId: `fence-${identity}`,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const session = await createSession(pool.db, {
    accountId,
    workspaceId: workspaceId!,
    initialMessage: "Fence",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { accountId, workspaceId: workspaceId!, sessionId: session.id };
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-fence-lock-scan");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  pool = createDb(shared.appUrl, { max: 1 });
  app = postgres(shared.appUrl, { max: 2 });
  a = await newTarget();
  b = await newTarget();
}, 180_000);

afterAll(async () => {
  await app?.end();
  await pool?.close();
  await shared?.release();
}, 60_000);

beforeEach(async () => {
  await shared.admin`update sessions set last_input_tokens = 0`;
});

/** Run `body` while this test's database has no pg_locks view, so any search
 * of it fails instead of only being slow. */
async function withoutLockView(body: () => Promise<void>): Promise<void> {
  const rename = async (from: string, to: string) => {
    await shared.admin.begin(async (tx) => {
      await tx`set local allow_system_table_mods = on`;
      await tx.unsafe(`alter view pg_catalog.${from} rename to ${to}`);
    });
  };
  await rename("pg_locks", "pg_locks_hidden");
  try {
    await body();
  } finally {
    await rename("pg_locks_hidden", "pg_locks");
  }
}

type Tx = postgres.TransactionSql;

const setMarker = (tx: Tx, value: string) =>
  tx`select set_config('opengeni.session_tenancy_fence', ${value}, true)`;
const marker = async (tx: Tx) =>
  (await tx`select current_setting('opengeni.session_tenancy_fence', true) as value`)[0]!.value;
const lock = (tx: Tx, of: Target) =>
  tx`select pg_advisory_xact_lock_shared(hashtextextended(${key(of)}, 0))`;
const scope = (tx: Tx, of: Target) =>
  tx`select set_config('opengeni.account_id', ${of.accountId}, true),
    set_config('opengeni.workspace_id', ${of.workspaceId}, true),
    set_config('opengeni.lossless_content_writer', '1', true),
    set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
const write = (tx: Tx, of: Target, tokens: number) =>
  tx`update sessions set last_input_tokens = ${tokens} where id = ${of.sessionId}`;
const heldFences = async (tx: Tx, of: Target) =>
  (
    await tx`select count(*)::int as n from pg_locks
      where locktype = 'advisory' and pid = pg_backend_pid() and granted
        and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key(of)}, 0)`
  )[0]!.n as number;
async function storedTokens(of: Target): Promise<number> {
  const [row] = await shared.admin`select last_input_tokens as n from sessions
    where id = ${of.sessionId}`;
  return row!.n;
}

/** Why a write was refused, or null. The transaction is always rolled back. */
async function refused(body: (tx: Tx) => Promise<unknown>): Promise<string | null> {
  const undo = new Error("undo");
  return await app
    .begin(async (tx) => {
      await body(tx);
      throw undo;
    })
    .then(
      () => null,
      (error: Error) => (error === undo ? null : error.message),
    );
}

test("scoped writes never search the server's locks", async () => {
  await withoutLockView(async () => {
    await withWorkspaceRls(pool.db, a.workspaceId, async (db) => {
      for (const n of [1, 2, 3]) {
        await db.execute(
          sql`update sessions set last_input_tokens = ${n} where id = ${a.sessionId}`,
        );
      }
    });
  });
  expect(await storedTokens(a)).toBe(3);
});

test("a lock taken without the setting is searched for once per transaction", async () => {
  await app.begin(async (tx) => {
    await scope(tx, a);
    await lock(tx, a);
    await write(tx, a, 1);
    // From here on the setting spares later rows the search, as above.
    expect(await marker(tx)).toBe(key(a));
    await write(tx, a, 2);
  });
  expect(await storedTokens(a)).toBe(2);
  // The setting ends with its transaction.
  expect(
    await refused(async (tx) => {
      expect((await marker(tx)) || null).toBeNull();
      await scope(tx, a);
      await write(tx, a, 3);
    }),
  ).toBe(MISSING);
});

test("a write without the fence is refused, whatever other fence is held or named", async () => {
  expect(
    await refused(async (tx) => {
      await scope(tx, a);
      await write(tx, a, 1);
    }),
  ).toBe(MISSING);
  expect(
    await refused(async (tx) => {
      await scope(tx, a);
      await lock(tx, b);
      await setMarker(tx, key(b));
      await write(tx, a, 1);
    }),
  ).toBe(MISSING);
});

test("naming a fence that is not held takes it before the write", async () => {
  await app.begin(async (tx) => {
    await scope(tx, a);
    await setMarker(tx, key(a));
    expect(await heldFences(tx, a)).toBe(0);
    await write(tx, a, 1);
    expect(await heldFences(tx, a)).toBe(1);
  });
});

test("naming a fence another transaction holds exclusively is refused", async () => {
  await app.begin(async (holder) => {
    await holder`select pg_advisory_xact_lock(hashtextextended(${key(a)}, 0))`;
    expect(
      await refused(async (tx) => {
        await scope(tx, a);
        await setMarker(tx, key(a));
        await write(tx, a, 1);
      }),
    ).toBe(MISSING);
  });
});

test("an exclusive holder keeps writing while others wait for the fence", async () => {
  let waiter: Promise<unknown> | undefined;
  await app.begin(async (tx) => {
    await scope(tx, a);
    await tx`select pg_advisory_xact_lock(hashtextextended(${key(a)}, 0))`;
    await write(tx, a, 1);
    waiter = app.begin(async (other) => {
      await other`select pg_advisory_xact_lock(hashtextextended(${key(a)}, 0))`;
    });
    waiter.catch(() => {});
    for (;;) {
      const [row] = await shared.admin`select count(*)::int as n from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`;
      if (row!.n > 0) break;
      await Bun.sleep(10);
    }
    await write(tx, a, 2);
  });
  await waiter;
  expect(await storedTokens(a)).toBe(2);
});

test("a rolled back savepoint takes its fence and the setting with it", async () => {
  expect(
    await refused(async (tx) => {
      await scope(tx, a);
      await tx
        .savepoint(async (inner) => {
          await lock(inner, a);
          await write(inner, a, 1);
          expect(await marker(inner)).toBe(key(a));
          throw new Error("inner");
        })
        .catch((error: Error) => expect(error.message).toBe("inner"));
      expect((await marker(tx)) || null).toBeNull();
      expect(await heldFences(tx, a)).toBe(0);
      await write(tx, a, 2);
    }),
  ).toBe(MISSING);
});

test("a scope nested in another workspace leaves both able to write", async () => {
  await withWorkspaceRls(pool.db, a.workspaceId, async (outer) => {
    await withWorkspaceRls(outer, b.workspaceId, async (inner) => {
      await inner.execute(sql`update sessions set last_input_tokens = 7 where id = ${b.sessionId}`);
    });
    await outer.execute(sql`update sessions set last_input_tokens = 8 where id = ${a.sessionId}`);
  });
  expect([await storedTokens(a), await storedTokens(b)]).toEqual([8, 7]);
});

test("the function keeps its owner's rights, pinned path and grants", async () => {
  const [row] = await shared.admin`
    select p.prosecdef, p.proconfig, has_function_privilege('opengeni_app', p.oid, 'execute') as app,
      p.proowner = other.proowner as same_owner
    from pg_proc p, pg_proc other
    where p.oid = 'opengeni_private.require_session_tenancy_fence()'::regprocedure
      and other.oid = 'opengeni_private.close_session_tenancy_fenced_access(uuid)'::regprocedure`;
  expect(row).toEqual({
    prosecdef: true,
    proconfig: ["search_path=pg_catalog, pg_temp"],
    app: false,
    same_owner: true,
  });
});
