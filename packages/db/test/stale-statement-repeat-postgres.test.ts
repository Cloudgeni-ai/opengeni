import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import esm from "postgres";

import { startPooledStatementsProxy } from "./pooled-statements-proxy";

// PostgreSQL refuses a prepared statement whose result columns changed (0A000,
// "cached plan must not change result type"). Our driver patch hands it back to
// the pool, which sends it again. Other callers' statements are on their way by
// then. The repeat must not land in a transaction it does not belong to: that
// would undo it after its caller heard it was saved, or hand its settings to
// somebody else. Nor may it come between another statement and its answer.

const require = createRequire(import.meta.url);
const cjs = require(
  join(dirname(require.resolve("postgres")), "../cjs/src/index.js"),
) as typeof esm;

type Sql = esm.Sql;
/** Our driver patch's third argument: a statement sent right behind BEGIN. */
type BeginWithOpening = <T>(
  modes: string,
  run: (tx: esm.TransactionSql) => Promise<T>,
  options: { opening: (sql: Sql) => void },
) => Promise<T>;

const REFUSED = "0A000";

let shared: SharedTestDatabase;
let proxy: Awaited<ReturnType<typeof startPooledStatementsProxy>>;
let columns = 0;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("stale-statement-repeat");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await createStaleRepeat();
  await shared.admin`
    create table stale_values (
      id int primary key, yes boolean, no boolean, bytes bytea, document jsonb,
      at timestamptz, words text[], amount numeric, nothing text, changing text)`;
  await shared.admin.unsafe(`
    create function stale_repeat_add(p_id int) returns int language plpgsql volatile as $$
    begin
      insert into stale_repeat (id, note) values (p_id, 'by function');
      return p_id;
    end $$`);
}, 180_000);

afterAll(async () => {
  await proxy?.close();
  await shared?.release();
}, 60_000);

beforeEach(async () => {
  // Each test its own server connection, stale only from what the test changes.
  await proxy?.close();
  proxy = await startPooledStatementsProxy(shared.adminUrl);
  await shared.admin`truncate stale_repeat`;
  await shared.admin`insert into stale_repeat (id, note) values (0, 'first')`;
});

async function createStaleRepeat() {
  await shared.admin`create table stale_repeat (id int primary key, note text)`;
}

/** Makes every prepared statement that returns `stale_repeat.*` stale. */
async function changeResultType() {
  columns += 1;
  await shared.admin.unsafe(`alter table stale_repeat add column added_${columns} text`);
}

async function savedIds(): Promise<number[]> {
  const rows = await shared.admin<{ id: number }[]>`
    select id from stale_repeat where id > 0 order by id`;
  return rows.map((row) => row.id);
}

const codeOf = (work: PromiseLike<unknown>): Promise<unknown> =>
  Promise.resolve(work).then(
    () => "ok",
    (error: { code?: unknown; message?: string }) => error.code ?? error.message,
  );

const add = (sql: Sql | esm.TransactionSql, id: number) =>
  sql`insert into stale_repeat (id, note) values (${id}, 'saved') returning *`;

const variants: [string, typeof esm, () => string][] = [
  ["esm driver, direct", esm, () => shared.adminUrl],
  ["cjs driver, direct", cjs, () => shared.adminUrl],
  ["esm driver, behind a pooler", esm, () => proxy.url],
];

describe.each(variants)("a refused statement, %s", (_name, postgres, url) => {
  /** One connection that has prepared `add`, and a result type changed since. */
  async function withStaleAdd(run: (sql: Sql) => Promise<void>, prepare?: (sql: Sql) => unknown) {
    const sql = postgres(url(), { max: 1, prepare: true, onnotice: () => {} });
    try {
      await add(sql, 1000);
      await prepare?.(sql);
      await shared.admin`delete from stale_repeat where id = 1000`;
      await changeResultType();
      await run(sql);
    } finally {
      await sql.end({ timeout: 1 });
    }
  }

  test.each(["commits", "rolls back"])(
    "is saved on its own when the transaction queued behind it %s",
    async (end) => {
      await withStaleAdd(async (sql) => {
        const write = add(sql, 1).execute();
        const other = sql.begin(async (tx) => {
          await tx`insert into stale_repeat (id) values (2)`;
          const seen = await tx`select id from stale_repeat where id = 1`;
          if (end === "rolls back") throw new Error("other caller gave up");
          return seen.length;
        });
        expect(await codeOf(other)).toBe(end === "commits" ? "ok" : "other caller gave up");
        const [row] = await write;
        expect(row).toMatchObject({ id: 1, [`added_${columns}`]: null });
        expect(await savedIds()).toEqual(end === "commits" ? [1, 2] : [1]);
      });
    },
  );

  test("does not hand its settings to the transaction queued behind it", async () => {
    const asTenant = (sql: Sql, tenant: string) =>
      sql`select set_config('stale_repeat.tenant', ${tenant}, true) as tenant, probe.*
        from stale_repeat probe where id = 0`;
    await withStaleAdd(
      async (sql) => {
        const first = asTenant(sql, "a").execute();
        const second = (sql.begin as unknown as BeginWithOpening)(
          "",
          async (tx) => {
            const [row] = await tx`select current_setting('stale_repeat.tenant') as tenant`;
            return row!.tenant;
          },
          {
            opening: (opened) =>
              void opened`select set_config('stale_repeat.tenant', 'b', true)`.execute(),
          },
        );
        expect(await second).toBe("b");
        expect((await first)[0]).toMatchObject({ tenant: "a", id: 0 });
      },
      (sql) => asTenant(sql, "warm"),
    );
  });

  test("is not saved after the transaction it belongs to was given up", async () => {
    const check = (sql: Sql | esm.TransactionSql) =>
      sql`select id from stale_repeat where id = ${0}`;
    await withStaleAdd(
      async (sql) => {
        let write: Promise<unknown> | undefined;
        const work = sql.begin(async (tx) => {
          const allowed = check(tx).execute();
          // ROLLBACK is on its way before the write behind this is refused.
          void tx`select pg_sleep(0.1)`.execute();
          write = codeOf(add(tx, 1));
          await allowed;
          throw new Error("the check said no");
        });
        expect(await codeOf(work)).toBe("the check said no");
        expect(await write).toBe(REFUSED);
        await sql`select 1`;
        expect(await savedIds()).toEqual([]);
      },
      (sql) => check(sql),
    );
  });

  test("fails its own transaction, which saves nothing", async () => {
    await withStaleAdd(async (sql) => {
      const work = sql.begin(async (tx) => {
        await tx`insert into stale_repeat (id) values (2)`;
        await add(tx, 1);
      });
      expect(await codeOf(work)).toBe(REFUSED);
      expect(await savedIds()).toEqual([]);
      // Every stale statement is forgotten, so repeating the transaction works.
      await sql.begin((tx) => add(tx, 1));
      expect(await savedIds()).toEqual([1]);
    });
  });

  test("that calls a writing function writes once", async () => {
    const call = (sql: Sql, id: number) =>
      sql`select stale_repeat_add(${id}), probe.* from stale_repeat probe where id = 0`;
    await withStaleAdd(
      async (sql) => {
        expect(await call(sql, 1)).toHaveLength(1);
        await changeResultType();
        const write = call(sql, 2).execute();
        const other = sql.begin(async () => {
          throw new Error("other caller gave up");
        });
        expect(await codeOf(other)).toBe("other caller gave up");
        expect(await write).toHaveLength(1);
        expect(await savedIds()).toEqual([1, 2]);
      },
      (sql) => call(sql, 1001).then(() => shared.admin`delete from stale_repeat where id = 1001`),
    );
  });

  test("reports what its repeat ran into", async () => {
    await withStaleAdd(async (sql) => {
      expect(await codeOf(add(sql, 0))).toBe("23505");
    });
  });

  test("and one sent behind it for the first time each get their own answer", async () => {
    await withStaleAdd(async (sql) => {
      const refused = add(sql, 1).execute();
      const behind = sql`insert into stale_repeat (id, note) values (${2}, ${"behind"})`.execute();
      const [mine, other] = await Promise.all([refused, behind]);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ id: 1, note: "saved", [`added_${columns}`]: null });
      expect([other.length, other.count]).toEqual([0, 1]);
      expect([...(await sql`select ${3}::int as three`)]).toEqual([{ three: 3 }]);
      expect(await savedIds()).toEqual([1, 2]);
    });
  });

  test("saves the values it was given", async () => {
    const sql = postgres(url(), { max: 1, prepare: true, onnotice: () => {} });
    const save = (id: number) => sql`
      insert into stale_values (id, yes, no, bytes, document, at, words, amount, nothing)
      values (${id}, ${true}, ${false}, ${Buffer.from("hi")}, ${sql.json({ a: [1, "b"] })},
        ${new Date("2026-01-02T03:04:05.678Z")}, ${["one", 'two "2"']}, ${"12.50"}, ${null})
      returning *`;
    try {
      await shared.admin`truncate stale_values`;
      const { id: _first, ...expected } = (await save(1))[0]!;
      await shared.admin.unsafe(`alter table stale_values add column added_${(columns += 1)} text`);
      const { id: _second, ...repeated } = (await save(2))[0]!;
      expect(repeated).toEqual({ ...expected, [`added_${columns}`]: null });
      const kept = await shared.admin`
        select count(*)::int as rows, count(distinct to_jsonb(stale_values) - 'id')::int as kinds
        from stale_values`;
      expect([...kept]).toEqual([{ rows: 2, kinds: 1 }]);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  test("can be cancelled while it waits for the pool again", async () => {
    await withStaleAdd(async (sql) => {
      const write = add(sql, 1).execute();
      const outcome = codeOf(write);
      let entered = () => {};
      const running = new Promise<void>((resolve) => (entered = resolve));
      let finish = () => {};
      const held = new Promise<void>((resolve) => (finish = resolve));
      const other = sql.begin(async () => {
        entered();
        await held;
      });
      await running;
      write.cancel();
      expect(await outcome).toBe("57014");
      finish();
      await other;
      await sql`select 1`;
      expect(await savedIds()).toEqual([]);
    });
  });

  test("is not reported saved when the pool closes before it ran again", async () => {
    await withStaleAdd(async (sql) => {
      const outcome = codeOf(add(sql, 1).execute());
      await sql.end();
      expect(await outcome).toBe("CONNECTION_ENDED");
      expect(await savedIds()).toEqual([]);
    });
  });

  test("leaves a connection that was reserved behind it", async () => {
    await withStaleAdd(async (sql) => {
      let finish = () => {};
      const held = new Promise<void>((resolve) => (finish = resolve));
      let entered = () => {};
      const running = new Promise<void>((resolve) => (entered = resolve));
      const holding = sql.begin(async () => {
        entered();
        await held;
      });
      await running;
      // Both wait for the only connection, which then takes them in one go.
      const write = add(sql, 1).execute();
      await new Promise((resolve) => setImmediate(resolve));
      const reserving = sql.reserve();
      finish();
      await holding;
      const reserved = await reserving;
      await reserved`begin`;
      await reserved`rollback`;
      expect(await savedIds()).toEqual([]);
      reserved.release();
      expect(await write).toHaveLength(1);
      expect(await savedIds()).toEqual([1]);
    });
  });

  test.each<[string, (reserved: Sql) => PromiseLike<unknown>]>([
    ["a script", (reserved) => reserved.unsafe("select 1; select 'mine' as value")],
    ["a statement prepared before", (reserved) => reserved`select 'mine' as value`],
    [
      "one with a value, for the first time",
      (reserved) => reserved`select ${"mine"}::text as value`,
    ],
  ])("waits for a reservation that came meanwhile and runs %s", async (kind, run) => {
    const prepare = kind.includes("before") ? run : undefined;
    await withStaleAdd(async (sql) => {
      let write!: Promise<esm.Row[]>;
      let reserving!: Promise<esm.ReservedSql>;
      // The lock keeps the statement running until the reservation waits for it.
      await shared.admin.begin(async (tx) => {
        await tx`lock table stale_repeat`;
        write = Promise.resolve(add(sql, 1));
        await new Promise((resolve) => setTimeout(resolve, 30));
        reserving = sql.reserve();
      });
      const reserved = await reserving;
      const mine = Promise.resolve(run(reserved));
      const others = [0, 1, 2].map((n) => sql`select ${n}::int as other`.execute());
      expect(JSON.stringify(await mine)).toContain('{"value":"mine"}');
      await reserved`begin`;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(await savedIds()).toEqual([]);
      await reserved`rollback`;
      reserved.release();
      const [row] = await write;
      expect(row).toMatchObject({ id: 1, note: "saved" });
      const answers = await Promise.all(others);
      expect(answers.map((rows) => rows[0])).toEqual([0, 1, 2].map((n) => ({ other: n })));
      expect(await savedIds()).toEqual([1]);
    }, prepare);
  });

  test("on a reserved connection stays out of a transaction opened by hand", async () => {
    await withStaleAdd(async (sql) => {
      const reserved = await sql.reserve();
      try {
        const write = add(reserved, 1).execute();
        const begun = reserved`begin`.execute();
        expect(await codeOf(write)).toBe(REFUSED);
        await begun;
        await reserved`rollback`;
        expect(await savedIds()).toEqual([]);

        // Its caller repeats it, and nothing else is stale on that connection.
        await add(reserved, 1);
        expect(await savedIds()).toEqual([1]);
      } finally {
        reserved.release();
      }
    });
  });
});

describe.each(variants.slice(0, 2))(
  "a refused statement on its own server connection, %s",
  (_n, postgres) => {
    test("cancelled behind another caller's query stops nothing else", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      try {
        await add(sql, 1000);
        await shared.admin`delete from stale_repeat where id = 1000`;
        await changeResultType();
        const write = add(sql, 1).execute();
        const outcome = codeOf(write);
        const other = codeOf(sql`select pg_sleep(0.4)`.execute());
        await Bun.sleep(150);
        await write.cancel();
        expect(await other).toBe("ok");
        // The server may have run it before the cancel arrived; its caller knows.
        const saved = (await outcome) === "ok" ? [1] : [];
        expect(await savedIds()).toEqual(saved);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });

    test("no longer known there is prepared again beside one sent for the first time", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      try {
        await add(sql, 1);
        await sql.unsafe("deallocate all");
        const again = add(sql, 2).execute();
        const behind =
          sql`insert into stale_repeat (id, note) values (${3}, ${"behind"})`.execute();
        expect((await again)[0]).toMatchObject({ id: 2, note: "saved" });
        expect((await behind).count).toBe(1);
        expect(await savedIds()).toEqual([1, 2, 3]);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });

    test("in a transaction opened by hand is left to its caller", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      try {
        await add(sql, 1000);
        await shared.admin`delete from stale_repeat where id = 1000`;
        await changeResultType();
        await sql`begin`;
        expect(await codeOf(add(sql, 1))).toBe(REFUSED);
        await sql`rollback`;
        expect(await savedIds()).toEqual([]);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });

    test("in a transaction is what its caller hears of, not what failed behind it", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      try {
        await add(sql, 1000);
        await shared.admin`delete from stale_repeat where id = 1000`;
        await changeResultType();
        const work = sql.begin((tx) =>
          Promise.all([
            add(tx, 1),
            tx`insert into stale_repeat (id, note) values (${2}, 'behind')`,
          ]),
        );
        expect(await codeOf(work)).toBe(REFUSED);
        expect(await savedIds()).toEqual([]);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });

    test("in a transaction leaves nothing stale for the next one", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      const both = () =>
        sql.begin(async (tx) => {
          await tx`select * from stale_repeat where id = ${0}`;
          await add(tx, 1);
        });
      try {
        await both();
        await shared.admin`delete from stale_repeat where id = 1`;
        await changeResultType();
        expect(await codeOf(both())).toBe(REFUSED);
        expect(await codeOf(both())).toBe("ok");
        expect(await savedIds()).toEqual([1]);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });

    test("whose column got another type takes that type", async () => {
      const sql = postgres(shared.adminUrl, { max: 1, prepare: true, onnotice: () => {} });
      const save = (id: number) =>
        sql`insert into stale_values (id, changing) values (${id}, ${"42"})`;
      try {
        await shared.admin`truncate stale_values`;
        await shared.admin`alter table stale_values alter column changing type text`;
        await save(1);
        await shared.admin`
        alter table stale_values alter column changing type int using changing::int`;
        const again = save(2).execute();
        const behind = sql`select ${"behind"}::text as who`.execute();
        expect((await again).count).toBe(1);
        expect([...(await behind)]).toEqual([{ who: "behind" }]);
        expect([...(await shared.admin`select changing from stale_values where id = 2`)]).toEqual([
          { changing: 42 },
        ]);
      } finally {
        await sql.end({ timeout: 1 });
      }
    });
  },
);

test("a statement that is refused every time is given up", async () => {
  // A pooler that takes every version of a text for the one it holds.
  const stuck = await startPooledStatementsProxy(shared.adminUrl, (text) =>
    text.replace(/\n\/\* statement version \d+ \*\//, ""),
  );
  let sent = 0;
  const sql = esm(stuck.url, {
    max: 1,
    prepare: true,
    onnotice: () => {},
    debug: (_connection, text) => void (sent += Number(text.includes("insert into stale_repeat"))),
  });
  try {
    await add(sql, 1000);
    await shared.admin`delete from stale_repeat where id = 1000`;
    await changeResultType();
    sent = 0;
    expect(await codeOf(add(sql, 1))).toBe(REFUSED);
    expect(sent).toBe(11);
    expect(await savedIds()).toEqual([]);
    expect([...(await sql`select 1 as one`)]).toEqual([{ one: 1 }]);
  } finally {
    await sql.end({ timeout: 1 });
    await stuck.close();
  }
});

/** The same numbers for the same seed (mulberry32). */
function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

// The stand-in for a pooler serves one client connection.
const connections = [...variants, ...variants.slice(0, 2)].map(
  ([name, postgres, url], index) => [name, index < variants.length ? 1 : 3, postgres, url] as const,
);

describe("many callers while columns are added", () => {
  test.each(connections)(
    "each get their own answer, %s, %d connection(s)",
    async (_name, max, postgres, url) => {
      const sql = postgres(url(), { max, prepare: true, onnotice: () => {} });
      // A table holds 1,600 columns, counting every one added before.
      await shared.admin`drop table stale_repeat`;
      await createStaleRepeat();
      const expected = new Map<number, string>();
      const callers = 12;
      const steps = 40;
      let finished = 0;

      const caller = async (who: number) => {
        const pick = seeded(9498 * max + who);
        for (let step = 1; step <= steps; step += 1) {
          const id = who * 1000 + step;
          const note = `${who}:${step}:${pick(1_000_000)}`;
          const kind = pick(6);
          if (kind === 0) {
            const rows = await sql`
            insert into stale_repeat (id, note) values (${id}, ${note}) returning *`;
            expect(rows.map((row) => [row.id, row.note])).toEqual([[id, note]]);
          } else if (kind === 1) {
            const done = await sql`insert into stale_repeat (id, note) values (${id}, ${note})`;
            expect([done.length, done.count]).toEqual([0, 1]);
          } else if (kind === 2) {
            // Text no connection has seen: its parameters are described first.
            const rows = await sql.unsafe(
              `insert into stale_repeat (id, note) values ($1, $2) returning id, note, ${id} as own`,
              [id, note],
              { prepare: true },
            );
            expect(rows.map((row) => [row.id, row.note, row.own])).toEqual([[id, note, id]]);
          } else if (kind === 3) {
            const both = () =>
              sql.begin(async (tx) => {
                await tx`insert into stale_repeat (id, note) values (${id}, 'half') returning *`;
                const rows = await tx`
                update stale_repeat set note = ${note} where id = ${id} returning *`;
                return rows.map((row) => [row.id, row.note]);
              });
            let answer: unknown;
            while (answer === undefined) {
              answer = await both().catch((error: { code?: string }) => {
                // Only its caller can repeat a transaction.
                if (error.code !== REFUSED) throw error;
              });
            }
            expect(answer).toEqual([[id, note]]);
          } else {
            const mine = [...expected.keys()].filter((key) => Math.floor(key / 1000) === who);
            const wanted = mine[pick(mine.length || 1)] ?? 0;
            const rows = await sql`select * from stale_repeat where id = ${wanted}`;
            expect(rows.map((row) => row.note)).toEqual(wanted ? [expected.get(wanted)] : []);
          }
          if (kind < 4) expected.set(id, note);
          finished += 1;
        }
      };

      const changes = { going: true };
      const changing = (async () => {
        // One change for each finished step at most, however slow the machine is.
        for (let seen = -1; changes.going; await Bun.sleep(4)) {
          if (finished === seen) continue;
          seen = finished;
          await changeResultType();
        }
      })();
      try {
        await Promise.all(Array.from({ length: callers }, (_, index) => caller(index + 1)));
      } finally {
        changes.going = false;
        await changing;
        await sql.end({ timeout: 1 });
      }
      const stored = await shared.admin<{ id: number; note: string }[]>`
      select id, note from stale_repeat order by id`;
      expect(stored.map((row) => [row.id, row.note])).toEqual(
        [...expected].sort(([left], [right]) => left - right),
      );
    },
    60_000,
  );
});
