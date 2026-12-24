import { describe, expect, test } from "bun:test";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  or,
  placeholder,
  sql,
  type SQL,
} from "drizzle-orm";
import {
  alias,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgSchema,
  pgTable,
  text,
  timestamp,
  unionAll,
  uuid,
} from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as drizzleUtils from "drizzle-orm/utils";

// Exported by the module, but left out of its types.
const { mapResultRow, orderSelectedFields } = drizzleUtils as unknown as {
  mapResultRow: (
    fields: unknown,
    row: unknown[],
    joinsNotNullableMap: Record<string, boolean>,
  ) => Record<string, unknown>;
  orderSelectedFields: (fields: Record<string, unknown>) => unknown[];
};

/**
 * patches/drizzle-orm@0.45.2.patch makes Drizzle write a statement in one pass
 * and reuse what a table definition or a template literal fixes for good. The
 * SQL and parameters below were recorded from the unpatched library, so a
 * patched build (or a new version) must produce exactly the same.
 */
const mood = pgEnum("mood", ["calm", "busy"]);
const people = pgTable("people", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
  mood: mood("mood"),
  age: integer("age").default(3),
  tags: jsonb("tags").$type<string[]>(),
  active: boolean("active").$defaultFn(() => true),
  seenAt: timestamp("seen_at", { withTimezone: true }),
  quoted: text('odd "name"'),
});
const audit = pgSchema("audit");
const entries = audit.table("entries", {
  id: integer("id").generatedAlwaysAsIdentity(),
  personId: uuid("person_id"),
  note: text("note"),
});
const db = drizzle.mock();
const ID = "00000000-0000-4000-8000-000000000001";
const AT = new Date("2026-01-02T03:04:05.678Z");

const statements: Record<string, () => { toSQL(): { sql: string; params: unknown[] } }> = {
  wholeTable: () => db.select().from(people).where(eq(people.id, ID)).limit(1),
  wholeTableAgain: () => db.select().from(people).where(eq(people.id, ID)).limit(1),
  schemaTable: () => db.select().from(entries).orderBy(desc(entries.id), asc(entries.note)),
  partial: () =>
    db
      .select({
        id: people.id,
        upper: sql<string>`upper(${people.name})`.as("upper_name"),
        nested: { age: people.age, count: sql<number>`count(*)` },
      })
      .from(people)
      .groupBy(people.id)
      .having(gt(sql`count(*)`, 2)),
  join: () =>
    db
      .select()
      .from(people)
      .leftJoin(entries, eq(entries.personId, people.id))
      .where(and(isNull(entries.note), or(eq(people.mood, "busy"), eq(people.active, false)))),
  aliased: () => {
    const other = alias(people, "other");
    return db
      .select()
      .from(other)
      .innerJoin(people, eq(other.id, people.id))
      .where(eq(other.seenAt, AT));
  },
  aliasedAlone: () => db.select().from(alias(people, "p2")).for("update", { skipLocked: true }),
  withAndSubquery: () => {
    const recent = db.$with("recent").as(db.select().from(people).where(gt(people.seenAt, AT)));
    const counted = db
      .select({ personId: entries.personId, n: sql<number>`count(*)`.as("n") })
      .from(entries)
      .groupBy(entries.personId)
      .as("counted");
    return db
      .with(recent)
      .select({ id: recent.id, n: counted.n })
      .from(recent)
      .leftJoin(counted, eq(counted.personId, recent.id));
  },
  lists: () =>
    db
      .select({ id: people.id })
      .from(people)
      .where(
        and(
          inArray(people.name, ["a", "b"]),
          sql`${people.age} in ${[1, 2, 3]}`,
          sql`${people.tags} @> ${sql.param(["x"], people.tags)}`,
          sql`${null} is null and ${undefined} true`,
        ),
      ),
  inlined: () =>
    db
      .select({ id: people.id })
      .from(people)
      .where(sql`${"it's"} <> ${4} and ${true} and ${null} is null`.inlineParams()),
  names: () =>
    db
      .select({ e: sql`${sql.identifier('we"ird')}::${mood}` })
      .from(sql`${people} ${sql.raw("x")}`),
  placeholders: () =>
    db
      .select({ id: people.id })
      .from(people)
      .where(and(eq(people.id, placeholder("id")), sql`${people.age} > ${placeholder("age")}`)),
  scalarSubquery: () =>
    db
      .select({ id: people.id })
      .from(people)
      .where(inArray(people.id, db.select({ id: entries.personId }).from(entries))),
  union: () =>
    unionAll(
      db.select({ id: people.id }).from(people),
      db.select({ id: sql<string>`${entries.personId}` }).from(entries),
    )
      .orderBy(asc(people.id))
      .limit(5),
  insert: () =>
    db
      .insert(people)
      .values([
        { id: ID, name: "n", tags: ["a"], seenAt: AT },
        { id: ID, name: "m", mood: "calm", age: sql`1 + ${1}`, active: false },
      ])
      .onConflictDoUpdate({
        target: people.id,
        set: { name: sql`excluded.name`, seenAt: AT },
        setWhere: eq(people.active, true),
      })
      .returning(),
  insertGenerated: () =>
    db.insert(entries).values({ personId: ID }).onConflictDoNothing().returning({ id: entries.id }),
  update: () =>
    db
      .update(people)
      .set({ name: "z", tags: ["q"], age: sql`${people.age} + 1`, seenAt: null })
      .where(eq(people.id, ID))
      .returning(),
  updateFrom: () =>
    db
      .update(people)
      .set({ name: entries.note as unknown as SQL<string> })
      .from(entries)
      .where(eq(entries.personId, people.id))
      .returning(),
  delete: () => db.delete(people).where(eq(people.id, ID)).returning(),
};

test("writes the same SQL and parameters as the unpatched library", () => {
  const written = Object.fromEntries(
    Object.entries(statements).map(([name, build]) => {
      const { params, sql: statement } = build().toSQL();
      return [name, { params, sql: statement }];
    }),
  );
  expect(written).toMatchInlineSnapshot(`
    {
      "aliased": {
        "params": [
          "2026-01-02T03:04:05.678Z",
        ],
        "sql": "select "other"."id", "other"."name", "other"."mood", "other"."age", "other"."tags", "other"."active", "other"."seen_at", "other"."odd ""name""", "people"."id", "people"."name", "people"."mood", "people"."age", "people"."tags", "people"."active", "people"."seen_at", "people"."odd ""name""" from "people" "other" inner join "people" on "other"."id" = "people"."id" where "other"."seen_at" = $1",
      },
      "aliasedAlone": {
        "params": [],
        "sql": "select "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name""" from "people" "p2" for update skip locked",
      },
      "delete": {
        "params": [
          "00000000-0000-4000-8000-000000000001",
        ],
        "sql": "delete from "people" where "people"."id" = $1 returning "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name"""",
      },
      "inlined": {
        "params": [],
        "sql": "select "id" from "people" where 'it''s' <> 4 and true and null is null",
      },
      "insert": {
        "params": [
          "00000000-0000-4000-8000-000000000001",
          "n",
          "["a"]",
          true,
          "2026-01-02T03:04:05.678Z",
          "00000000-0000-4000-8000-000000000001",
          "m",
          "calm",
          1,
          false,
          "2026-01-02T03:04:05.678Z",
          true,
        ],
        "sql": "insert into "people" ("id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name""") values ($1, $2, default, default, $3, $4, $5, default), ($6, $7, $8, 1 + $9, default, $10, default, default) on conflict ("id") do update set "name" = excluded.name, "seen_at" = $11 where "people"."active" = $12 returning "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name"""",
      },
      "insertGenerated": {
        "params": [
          "00000000-0000-4000-8000-000000000001",
        ],
        "sql": "insert into "audit"."entries" ("id", "person_id", "note") values (default, $1, default) on conflict do nothing returning "id"",
      },
      "join": {
        "params": [
          "busy",
          false,
        ],
        "sql": "select "people"."id", "people"."name", "people"."mood", "people"."age", "people"."tags", "people"."active", "people"."seen_at", "people"."odd ""name""", "audit"."entries"."id", "audit"."entries"."person_id", "audit"."entries"."note" from "people" left join "audit"."entries" on "audit"."entries"."person_id" = "people"."id" where ("audit"."entries"."note" is null and ("people"."mood" = $1 or "people"."active" = $2))",
      },
      "lists": {
        "params": [
          "a",
          "b",
          1,
          2,
          3,
          "["x"]",
          null,
        ],
        "sql": "select "id" from "people" where ("people"."name" in ($1, $2) and "people"."age" in ($3, $4, $5) and "people"."tags" @> $6 and $7 is null and  true)",
      },
      "names": {
        "params": [],
        "sql": "select "we""ird"::"mood" from "people" x",
      },
      "partial": {
        "params": [
          2,
        ],
        "sql": "select "id", upper("name") as "upper_name", "age", count(*) from "people" group by "people"."id" having count(*) > $1",
      },
      "placeholders": {
        "params": [
          Placeholder {
            "name": "id",
          },
          Placeholder {
            "name": "age",
          },
        ],
        "sql": "select "id" from "people" where ("people"."id" = $1 and "people"."age" > $2)",
      },
      "scalarSubquery": {
        "params": [],
        "sql": "select "id" from "people" where "people"."id" in (select "person_id" from "audit"."entries")",
      },
      "schemaTable": {
        "params": [],
        "sql": "select "id", "person_id", "note" from "audit"."entries" order by "audit"."entries"."id" desc, "audit"."entries"."note" asc",
      },
      "union": {
        "params": [
          5,
        ],
        "sql": "(select "id" from "people") union all (select "person_id" from "audit"."entries") order by "id" asc  limit $1",
      },
      "update": {
        "params": [
          "z",
          "["q"]",
          null,
          "00000000-0000-4000-8000-000000000001",
        ],
        "sql": "update "people" set "name" = $1, "age" = "people"."age" + 1, "tags" = $2, "seen_at" = $3 where "people"."id" = $4 returning "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name"""",
      },
      "updateFrom": {
        "params": [],
        "sql": "update "people" set "name" = "audit"."entries"."note" from "audit"."entries" where "audit"."entries"."person_id" = "people"."id" returning "people"."id", "people"."name", "people"."mood", "people"."age", "people"."tags", "people"."active", "people"."seen_at", "people"."odd ""name""", "audit"."entries"."id", "audit"."entries"."person_id", "audit"."entries"."note"",
      },
      "wholeTable": {
        "params": [
          "00000000-0000-4000-8000-000000000001",
          1,
        ],
        "sql": "select "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name""" from "people" where "people"."id" = $1 limit $2",
      },
      "wholeTableAgain": {
        "params": [
          "00000000-0000-4000-8000-000000000001",
          1,
        ],
        "sql": "select "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name""" from "people" where "people"."id" = $1 limit $2",
      },
      "withAndSubquery": {
        "params": [
          "2026-01-02T03:04:05.678Z",
        ],
        "sql": "with "recent" as (select "id", "name", "mood", "age", "tags", "active", "seen_at", "odd ""name""" from "people" where "people"."seen_at" > $1) select "recent"."id", "n" from "recent" left join (select "person_id", count(*) as "n" from "audit"."entries" group by "audit"."entries"."person_id") "counted" on "counted"."person_id" = "recent"."id"",
      },
    }
  `);
});

describe("reading rows back", () => {
  const row = [ID, "n", "calm", 4, ["a"], true, "2026-01-02 03:04:05.678+00", null];

  test("a whole table's row has every column, decoded, in order", () => {
    const query = db.select().from(people) as unknown as {
      _prepare(): { fields: unknown };
    };
    const read = mapResultRow(query._prepare().fields, row, { people: true });
    expect(read).toEqual({
      id: ID,
      name: "n",
      mood: "calm",
      age: 4,
      tags: ["a"],
      active: true,
      seenAt: AT,
      quoted: null,
    });
    expect(Object.keys(read)).toEqual(Object.keys(people as never as object).slice(0, 8));
  });

  test("a left-joined table without a match reads as null", () => {
    const query = db
      .select()
      .from(people)
      .leftJoin(entries, eq(entries.personId, people.id)) as unknown as {
      _prepare(): {
        fields: unknown;
        joinsNotNullableMap: Record<string, boolean>;
      };
    };
    const { fields, joinsNotNullableMap } = query._prepare();
    const read = mapResultRow(fields, [...row, null, null, null], joinsNotNullableMap);
    expect(read.people).toMatchObject({ id: ID, seenAt: AT });
    expect(read.entries).toBeNull();
  });
});

test("sql.raw writes no text for a missing value", () => {
  for (const missing of [undefined, null])
    expect(db.execute(sql`a${sql.raw(missing as unknown as string)}b`).getQuery().sql).toBe("ab");
});

describe("what a definition fixes for good is worked out once", () => {
  test("a whole table's field list, for select and returning", () => {
    const fields = (query: unknown) =>
      (query as { _prepare(): { fields: unknown } })._prepare().fields;
    const first = fields(db.select().from(people));
    expect(fields(db.select().from(people).where(eq(people.id, ID)))).toBe(first);
    expect(fields(db.insert(people).values({ id: ID, name: "n" }).returning())).toBe(first);
    expect(fields(db.update(people).set({ name: "n" }).returning())).toBe(first);
    expect(fields(db.delete(people).returning())).toBe(first);
  });

  test("but never for a partial, joined or aliased selection", () => {
    const fields = (query: unknown) =>
      (query as { _prepare(): { fields: unknown } })._prepare().fields;
    const shared = fields(db.select().from(people));
    for (const build of [
      () => db.select({ id: people.id }).from(people),
      () => db.select().from(alias(people, "p2")),
      () => db.select().from(people).leftJoin(entries, eq(entries.personId, people.id)),
    ]) {
      expect(fields(build())).not.toBe(shared);
      expect(fields(build())).not.toBe(fields(build()));
    }
    expect(orderSelectedFields({ id: people.id })).not.toBe(orderSelectedFields({ id: people.id }));
  });

  test("the text of a template literal", () => {
    const build = (value: number) => sql`a ${value} b`;
    const chunks = (query: SQL) => query.queryChunks;
    expect(chunks(build(1))[0]).toBe(chunks(build(2))[0]);
    expect(chunks(build(1))).not.toBe(chunks(build(1)));
  });

  test("but never the text of an ordinary array, which may change", () => {
    const pieces = ["x ", ""];
    const build = () => db.execute(sql(pieces as unknown as TemplateStringsArray, 1)).getQuery();
    expect(build()).toMatchObject({ sql: "x $1", params: [1] });
    pieces[0] = "y ";
    expect(build()).toMatchObject({ sql: "y $1", params: [1] });
  });
});
