import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb } from "@opengeni/db";
import { sql } from "drizzle-orm";
import {
  acquireBlankTestDatabase,
  acquireOwnerMigratedTestDatabase,
  acquireSharedTestDatabase,
  type BlankTestDatabase,
  type OwnerMigratedTestDatabase,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { topicExpression, topicOf } from "./bench-knowledge-scale-shape";
import {
  isCancelledSearch,
  KNOWLEDGE_TABLES,
  openTarget,
  searchRoleProblems,
  searchUrl,
  verifySameDatabase,
  verifySearchRole,
  type SearchRoleFacts,
} from "./bench-knowledge-scale-target";

// Two pristine databases, a migrated one with the restricted application role,
// and one owned by a role without superuser or BYPASSRLS, on the shared test
// cluster; skipped without one.
let first: BlankTestDatabase | null = null;
let second: BlankTestDatabase | null = null;
let migrated: SharedTestDatabase | null = null;
let owned: OwnerMigratedTestDatabase | null = null;

beforeAll(async () => {
  first = await acquireBlankTestDatabase("bench_target_a");
  second = first ? await acquireBlankTestDatabase("bench_target_b") : null;
  migrated = first ? await acquireSharedTestDatabase("bench_target_app") : null;
  owned = first ? await acquireOwnerMigratedTestDatabase("bench_target_owner") : null;
  if (owned) {
    // The Knowledge tables, owned by that role, with row security forced on
    // their owner as in the product.
    const owner = postgres(owned.ownerUrl, { max: 1, onnotice: () => undefined });
    try {
      for (const table of KNOWLEDGE_TABLES)
        await owner.unsafe(`
          CREATE TABLE ${table} (account_id uuid);
          ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
          ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
          CREATE POLICY tenant ON ${table} USING
            (account_id = (NULLIF(current_setting('opengeni.account_id', true), ''))::uuid);`);
    } finally {
      await owner.end();
    }
  }
}, 180_000);

afterAll(async () => {
  await owned?.release();
  await migrated?.release();
  await second?.release();
  await first?.release();
  // Dropping the databases can take longer than the 5 s default under load.
}, 60_000);

function connect(url: string, applicationName?: string) {
  return postgres(url, {
    max: 1,
    onnotice: () => undefined,
    ...(applicationName ? { connection: { application_name: applicationName } } : {}),
  });
}

describe("the same-database check", () => {
  test("passes when both URLs reach one database", async () => {
    if (!first) return;
    const admin = connect(first.databaseUrl);
    try {
      await verifySameDatabase(admin, first.databaseUrl);
    } finally {
      await admin.end();
    }
  });

  test("refuses another database on the same server", async () => {
    if (!first || !second) return;
    const admin = connect(first.databaseUrl);
    try {
      await expect(verifySameDatabase(admin, second.databaseUrl)).rejects.toThrow(
        /do not reach the same database/,
      );
    } finally {
      await admin.end();
    }
  });
});

describe("the search URL", () => {
  test("sets statement_timeout and keeps the URL's other parameters", () => {
    const url = new URL(
      searchUrl("postgres://app:secret@db:5432/opengeni?sslmode=require", 120_000),
    );
    expect(url.searchParams.get("statement_timeout")).toBe("120000");
    expect(url.searchParams.get("sslmode")).toBe("require");
    expect(url.username).toBe("app");
    expect(url.pathname).toBe("/opengeni");
  });

  test("refuses a timeout that is not a positive whole number of milliseconds", () => {
    expect(() => searchUrl("postgres://db/x", 0)).toThrow(/positive/);
    expect(() => searchUrl("postgres://db/x", 1.5)).toThrow(/positive/);
  });

  test("stops a search at the timeout with SQLSTATE 57014", async () => {
    if (!migrated) return;
    const client = createDb(searchUrl(migrated.appUrl, 200), { serviceName: "bench-target-test" });
    try {
      const started = performance.now();
      const error = await client.db.execute(sql`SELECT pg_sleep(20)`).then(
        () => null,
        (failure: unknown) => failure,
      );
      expect(isCancelledSearch(error)).toBe(true);
      expect(performance.now() - started).toBeLessThan(10_000);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("the search role check", () => {
  const clean: SearchRoleFacts = {
    role: "opengeni_app",
    superuser: false,
    bypassRls: false,
    missing: [],
    inactive: [],
    owned: [],
    statementTimeoutMs: 120_000,
  };

  test("accepts a restricted role whose searches stop at the timeout", () => {
    expect(searchRoleProblems(clean, 120_000)).toEqual([]);
    expect(searchRoleProblems({ ...clean, statementTimeoutMs: 0 }, null)).toEqual([]);
  });

  test("names each way the role would skip row security or the timeout", () => {
    expect(
      searchRoleProblems(
        {
          ...clean,
          role: "postgres",
          superuser: true,
          bypassRls: true,
          missing: ["knowledge_entries"],
          inactive: ["knowledge_entry_vectors"],
          owned: ["knowledge_entry_search"],
          statementTimeoutMs: 0,
        },
        120_000,
      ),
    ).toEqual([
      "postgres is a superuser",
      "postgres has BYPASSRLS",
      "postgres cannot find knowledge_entries (check --search-path)",
      "row security is not active for postgres on knowledge_entry_vectors",
      "postgres owns knowledge_entry_search",
      "the search connections' statement_timeout is 0 ms, not the 120000 ms asked for (a connection pooler may drop startup settings: connect to PostgreSQL directly)",
    ]);
  });

  test("passes the application role with the timeout in place", async () => {
    if (!migrated) return;
    const facts = await verifySearchRole(searchUrl(migrated.appUrl, 4_321), 4_321);
    expect(facts).toMatchObject({
      superuser: false,
      bypassRls: false,
      missing: [],
      inactive: [],
      owned: [],
      statementTimeoutMs: 4_321,
    });
  });

  test("refuses the privileged URL passed as the application URL, before seeding", async () => {
    if (!migrated) return;
    const name = new URL(migrated.adminUrl).pathname.slice(1);
    await expect(
      openTarget(
        "unused",
        { databaseUrl: migrated.adminUrl, appDatabaseUrl: migrated.adminUrl, confirmWrite: name },
        60_000,
      ),
    ).rejects.toThrow(/is a superuser; .*row security is not active/);
    const [organizations] = await migrated.admin<{ count: number }[]>`
      SELECT count(*)::int AS count FROM managed_accounts`;
    expect(organizations?.count).toBe(0);
  });

  test("refuses a table owner, though row security is forced on it", async () => {
    if (!owned) return;
    await expect(verifySearchRole(owned.ownerUrl, null)).rejects.toThrow(
      /owns knowledge_entries, knowledge_entry_revisions/,
    );
  });

  test("refuses an application URL that cannot find the tables", async () => {
    if (!first) return;
    await expect(verifySearchRole(first.databaseUrl, null)).rejects.toThrow(
      /cannot find knowledge_entries/,
    );
  });
});

describe("the seed's topic expression", () => {
  test("in PostgreSQL, gives every topic entries, as topicOf does", async () => {
    if (!first) return;
    const admin = connect(first.databaseUrl);
    try {
      // 300, 3 and 69 share a factor with the original stride, 40,503.
      for (const topics of [300, 3, 7, 69, 256]) {
        const entries = topics * 4;
        const [row] = await admin.unsafe<{ topics: number; matches: number }[]>(
          `
          SELECT count(DISTINCT topic)::int AS topics,
            count(*) FILTER (WHERE topic = expected)::int AS matches
          FROM (SELECT ${topicExpression("n", topics)} AS topic, expected
            FROM unnest($1::int[], $2::int[]) AS t(n, expected)) s`,
          [
            Array.from({ length: entries }, (_, index) => index + 1),
            Array.from({ length: entries }, (_, index) => topicOf(index + 1, topics)),
          ],
        );
        expect(row).toEqual({ topics, matches: entries });
      }
    } finally {
      await admin.end();
    }
  });
});
