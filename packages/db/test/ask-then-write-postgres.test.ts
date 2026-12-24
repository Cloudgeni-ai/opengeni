import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { type PgWireProxy, startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { askThenWrite, createDb, type Database, rawRows, withRlsContext } from "../src/database";

// One transaction in two waits: everything it asks leaves with BEGIN, everything
// it writes with COMMIT. Saving the waits must change nothing else: the order,
// what a refusal or a failure leaves behind, and which error the caller gets.

let shared: SharedTestDatabase;
let proxy: PgWireProxy;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("ask-then-write");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await shared.admin.unsafe(`
    create table ask_probe (id integer primary key, note text not null);
    grant select, insert, update, delete on ask_probe to public;`);
  proxy = await startPgWireProxy(shared.appUrl, { trace: true });
}, 180_000);

beforeEach(async () => {
  await shared.admin.unsafe(`truncate ask_probe; insert into ask_probe values (1, 'first')`);
});

afterAll(async () => {
  await proxy?.close();
  await shared?.release();
}, 60_000);

async function withPool(
  run: (db: Database) => Promise<void>,
  options: Parameters<typeof createDb>[1] = {},
) {
  const client = createDb(proxy.url, { max: 1, ...options });
  try {
    await rawRows(client.db, sql`select 1`);
    await run(client.db);
  } finally {
    await client.close();
  }
}

const context = () => ({ accountId: crypto.randomUUID() });
const notes = async () =>
  (await shared.admin<{ id: number; note: string }[]>`select id, note from ask_probe order by id`)
    .map(({ id, note }) => `${id}:${note}`)
    .join(" ");
const verbs = () => proxy.statements().map((text) => text.trim().split(/\s+/)[0]!.toLowerCase());
const code = (error: unknown): string | undefined => {
  for (let cause = error as { code?: string; cause?: unknown }; cause; cause = cause.cause as never)
    if (cause.code) return cause.code;
  return undefined;
};
const failure = (run: Promise<unknown>) =>
  run.then(
    () => {
      throw new Error("expected a failure");
    },
    (error: unknown) => error,
  );
const addSecond = sql`insert into ask_probe values (2, 'second') returning id`;

for (const preparedStatements of [true, false]) {
  test(`asks and writes in two waits and in order (${preparedStatements ? "prepared" : "unprepared"} statements)`, async () => {
    await withPool(
      async (db) => {
        const run = () =>
          askThenWrite(db, context(), {
            ask: {
              locked: sql`select note from ask_probe where id = ${1} for update`,
              skipped: undefined,
              scope: sql`select current_setting('opengeni.account_id') as account`,
            },
            write: ({ locked, skipped, scope }) => {
              expect(locked<{ note: string }>()[0]!.note).toStartWith("first");
              expect(skipped()).toEqual([]);
              expect(scope<{ account: string }>()[0]!.account).toHaveLength(36);
              return [
                sql`update ask_probe set note = note || ${"+"} where id = 1`,
                sql`select note from ask_probe where id = ${1}`,
              ];
            },
          });
        // The first use of a statement on a connection also describes it.
        await run();
        proxy.reset();
        const [, read] = await run();
        // Each statement sees what the one before it did.
        expect(read).toEqual([{ note: "first++" }]);
        expect(verbs()).toEqual([
          "begin",
          "with",
          "select",
          "select",
          "update",
          "select",
          "commit",
        ]);
        if (preparedStatements) expect(proxy.flights()).toBe(2);
      },
      { preparedStatements },
    );
    expect(await notes()).toBe("1:first++");
  }, 60_000);
}

test("more questions than fit in the pipeline still run in order, once each", async () => {
  await withPool(async (db) => {
    const ask = Object.fromEntries(
      Array.from({ length: 250 }, (_, index) => [`q${index}`, sql`select ${index}::int as answer`]),
    );
    await askThenWrite(db, context(), {
      ask,
      write: (answers) => {
        Object.values(answers).forEach((answer, index) => {
          expect(answer()).toEqual([{ answer: index }]);
        });
        return [addSecond];
      },
    });
    expect((await rawRows(db, sql`select 1 as one`))[0]).toEqual({ one: 1 });
  });
  expect(await notes()).toBe("1:first 2:second");
}, 60_000);

test("a refusal writes nothing, frees the locks and gives the caller's own error", async () => {
  await withPool(async (db) => {
    const refused = new Error("refused");
    await expect(
      askThenWrite(db, context(), {
        ask: { turn: sql`select 1 from ask_probe where id = 1 for update` },
        write: () => {
          throw refused;
        },
      }),
    ).rejects.toBe(refused);
    expect(verbs().at(-1)).toBe("rollback");
    // Free again, and the connection serves the next caller.
    await shared.admin`select 1 from ask_probe where id = 1 for update nowait`;
    await askThenWrite(db, context(), { ask: {}, write: () => [addSecond] });
  });
  expect(await notes()).toBe("1:first 2:second");
}, 60_000);

test("a question that fails in the middle is the error reported, and nothing is written", async () => {
  await withPool(async (db) => {
    const ask = {
      before: sql`select note from ask_probe where id = 1`,
      broken: sql`select 1 / (id - 1) from ask_probe`,
      after: sql`select note from ask_probe where id = 1`,
    };
    const read = await failure(
      askThenWrite(db, context(), {
        ask,
        write: ({ before, broken, after }) => {
          expect(before()).toEqual([{ note: "first" }]);
          broken();
          after();
          return [addSecond];
        },
      }),
    );
    expect(code(read)).toBe("22012");
    // Also when nobody read that answer.
    const unread = await failure(askThenWrite(db, context(), { ask, write: () => [addSecond] }));
    expect(code(unread)).toBe("22012");
    expect((await rawRows(db, sql`select 1 as one`))[0]).toEqual({ one: 1 });
  });
  expect(await notes()).toBe("1:first");
}, 60_000);

test("a write that fails rolls back the ones around it and gives its own error", async () => {
  await withPool(async (db) => {
    const writes = [
      addSecond,
      sql`insert into ask_probe values (1, 'again')`,
      sql`insert into ask_probe values (3, 'third')`,
    ];
    const error = await failure(
      askThenWrite(db, context(), { ask: { one: sql`select 1` }, write: () => writes }),
    );
    expect(code(error)).toBe("23505");
    // The write's own failure, which names it, not only what ended the transaction.
    expect(String(error)).toContain("insert into ask_probe values (1, 'again')");
    // The same inside another transaction, which goes on.
    await withRlsContext(db, context(), async (tx) => {
      const nested = await failure(askThenWrite(tx, context(), { ask: {}, write: () => writes }));
      expect(code(nested)).toBe("23505");
      expect(String(nested)).toContain("insert into ask_probe values (1, 'again')");
      await rawRows(tx, sql`insert into ask_probe values (4, 'outer')`);
    });
  });
  expect(await notes()).toBe("1:first 4:outer");
}, 60_000);

test("a write that cannot be built sends none of them", async () => {
  await withPool(async (db) => {
    const unbuildable = new Error("no value to send");
    const value = sql.param("x", {
      mapToDriverValue: () => {
        throw unbuildable;
      },
    });
    proxy.reset();
    await expect(
      askThenWrite(db, context(), {
        ask: {},
        write: () => [
          sql`insert into ask_probe values (2, 'second')`,
          sql`insert into ask_probe values (3, ${value})`,
        ],
      }),
    ).rejects.toThrow(unbuildable);
    expect(verbs().at(-1)).toBe("rollback");
    expect(verbs()).not.toContain("insert");
    expect(await notes()).toBe("1:first");
  });
});

test.each([0, 1, 2])(
  "a value the driver cannot encode in write %i saves none of them",
  async (position) => {
    await withPool(async (db) => {
      const add = (id: number, at: unknown) =>
        sql`insert into ask_probe (id, note) select ${id}, ${at}::timestamptz::text returning *`;
      const run = (at: (index: number) => unknown, on: Database = db) =>
        askThenWrite(on, context(), {
          ask: { one: sql`select 1` },
          write: () => [2, 3, 4].map((id, index) => add(id, at(index))),
        });
      const oneRaw = (index: number) => (index === position ? new Date() : "2026-01-01T00:00:00Z");
      // First the server describes the statement before the value is encoded,
      // then it is encoded at once: the driver finds out at different moments.
      for (let round = 0; round < 3; round += 1) {
        expect(code(await failure(run(oneRaw)))).toBe("ERR_INVALID_ARG_TYPE");
        expect(await notes()).toBe("1:first");
      }
      // The same inside another transaction, which goes on.
      await withRlsContext(db, context(), async (tx) => {
        expect(code(await failure(run(oneRaw, tx)))).toBe("ERR_INVALID_ARG_TYPE");
        await rawRows(tx, sql`insert into ask_probe (id, note) values (5, 'outer')`);
      });
      expect(await notes()).toBe("1:first 5:outer");
      await run(() => null).catch(() => undefined);
      expect(await run(() => "2026-01-01T00:00:00Z")).toHaveLength(3);
    });
  },
  60_000,
);

test("a column added meanwhile repeats the whole transaction, wherever it is noticed", async () => {
  await withPool(async (db) => {
    let judged = 0;
    const question = (id: number) => sql`select * from ask_probe where id = ${id}`;
    const plain = (id: number) =>
      sql`insert into ask_probe (id, note) values (${id}, 'saved') returning id`;
    const everything = (id: number) =>
      sql`insert into ask_probe (id, note) values (${id}, 'saved') returning *`;
    const run = (first: number, stale: "ask" | 0 | 1 | 2) =>
      askThenWrite(db, context(), {
        ask: { before: sql`select 1`, probe: stale === "ask" ? question(1) : undefined },
        write: ({ probe }) => {
          probe();
          judged += 1;
          return [0, 1, 2].map((index) =>
            index === stale ? everything(first + index) : plain(first + index),
          );
        },
      });
    let next = 10;
    for (const stale of ["ask", 0, 1, 2] as const) {
      await run(next, stale);
      await shared.admin.unsafe(`alter table ask_probe add column added_${next} text`);
      judged = 0;
      const rows = await run(next + 3, stale);
      expect(rows.map(([row]) => row!.id)).toEqual([next + 3, next + 4, next + 5]);
      if (stale !== "ask") expect(rows[stale]![0]).toHaveProperty(`added_${next}`, null);
      // A refused question is noticed before anything is decided on its answer.
      expect(judged).toBe(stale === "ask" ? 1 : 2);
      next += 10;
    }
    // Each of them saved once.
    const [saved] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from ask_probe where id >= 10`;
    expect(saved!.count).toBe(24);
  });
}, 60_000);

test("a repeat that refuses reports its refusal, not what made it repeat", async () => {
  await withPool(async (db) => {
    const gone = new Error("gone");
    const run = (refusesAt: number) => {
      let runs = 0;
      return askThenWrite(db, context(), {
        ask: { probe: sql`select 1` },
        write: () => {
          runs += 1;
          if (runs === refusesAt) throw gone;
          return [sql`update ask_probe set note = ${"changed"} where id = 1 returning *`];
        },
      });
    };
    await run(0);
    await shared.admin.unsafe(`
      alter table ask_probe add column added_for_refusal text;
      update ask_probe set note = 'first'`);
    // The first run's write is refused as stale; by the second its subject is gone.
    expect(await failure(run(2))).toBe(gone);
    expect(await notes()).toBe("1:first");
  });
}, 60_000);

test("a lock it cannot get in time fails as when it is awaited alone", async () => {
  await withPool(async (db) => {
    const lock = sql`select 1 from ask_probe where id = 1 for update`;
    const timeout = sql`select set_config('lock_timeout', '100ms', true)`;
    await shared.admin.begin(async (holder) => {
      await holder`select 1 from ask_probe where id = 1 for update`;
      const awaited = await failure(
        withRlsContext(db, context(), async (tx) => {
          await rawRows(tx, timeout);
          await rawRows(tx, lock);
        }),
      );
      const together = await failure(
        askThenWrite(db, context(), { ask: { timeout, lock }, write: () => [addSecond] }),
      );
      expect(code(awaited)).toBe("55P03");
      expect(code(together)).toBe("55P03");
    });
    // A lock that comes free in time is waited for, and what follows sees the
    // state its holder left.
    let asking: Promise<unknown> | undefined;
    await shared.admin.begin(async (holder) => {
      await holder`update ask_probe set note = 'changed' where id = 1`;
      asking = askThenWrite(db, context(), {
        ask: { lock, note: sql`select note from ask_probe where id = 1` },
        write: ({ note }) => {
          expect(note()).toEqual([{ note: "changed" }]);
          return [addSecond];
        },
      });
      for (;;) {
        const [waiting] = await holder<{ waiting: boolean }[]>`
          select exists (select 1 from pg_locks where not granted) as waiting`;
        if (waiting!.waiting) break;
      }
    });
    await asking;
  });
  expect(await notes()).toBe("1:changed 2:second");
}, 60_000);

test("inside another transaction it keeps that one's scope and commits with it", async () => {
  await withPool(async (db) => {
    const outer = context();
    const inner = context();
    const scope = sql`select current_setting('opengeni.account_id') as account`;
    const rolledBack = new Error("outer");
    const run = (tx: Database) =>
      askThenWrite(tx, inner, {
        ask: { scope },
        write: ({ scope: asked }) => {
          expect(asked()).toEqual([{ account: inner.accountId }]);
          return [sql`insert into ask_probe values (5, 'nested') returning id`];
        },
      });
    await withRlsContext(db, outer, async (tx) => {
      expect(await run(tx)).toEqual([[{ id: 5 }]]);
      expect(await rawRows(tx, scope)).toEqual([{ account: outer.accountId }]);
      throw rolledBack;
    }).catch((error) => expect(error).toBe(rolledBack));
    expect(await notes()).toBe("1:first");
    await withRlsContext(db, outer, run);
  });
  expect(await notes()).toBe("1:first 5:nested");
}, 60_000);

test("a connection lost while it asks ends the call, and the pool goes on", async () => {
  await withPool(async (db) => {
    await failure(
      askThenWrite(db, context(), {
        ask: { gone: sql`select pg_terminate_backend(pg_backend_pid())`, next: sql`select 1` },
        write: () => [addSecond],
      }),
    );
    expect(await notes()).toBe("1:first");
    await askThenWrite(db, context(), { ask: {}, write: () => [addSecond] });
  });
  expect(await notes()).toBe("1:first 2:second");
}, 60_000);

test("a BEGIN that fails asks nothing that lasts and writes nothing", async () => {
  await withPool(async (db) => {
    let judged = false;
    await failure(
      askThenWrite(
        db,
        context(),
        {
          ask: { lock: sql`select 1 from ask_probe where id = 1 for update` },
          write: () => {
            judged = true;
            return [addSecond];
          },
        },
        { isolationLevel: "not a level" as never },
      ),
    );
    expect(judged).toBe(false);
    await shared.admin`select 1 from ask_probe where id = 1 for update nowait`;
  });
  expect(await notes()).toBe("1:first");
}, 60_000);
