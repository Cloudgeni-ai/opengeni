import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  isPlanNotice,
  planLine,
  prepareAutoExplain,
  selectPlan,
} from "./bench-knowledge-search-plan";

let shared: SharedTestDatabase | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("bench-knowledge-plan");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1")
    throw new Error("PostgreSQL required");
}, 180_000);

afterAll(async () => {
  await shared?.release();
}, 60_000);

/** A dedicated single connection, as the benchmark opens one per plan. */
async function withConnection<T>(
  url: string,
  run: (sql: postgres.Sql, notices: string[]) => Promise<T>,
): Promise<T> {
  const notices: string[] = [];
  const sql = postgres(url, {
    max: 1,
    onnotice: (notice) => {
      if (isPlanNotice(notice.message)) notices.push(notice.message);
    },
  });
  try {
    return await run(sql, notices);
  } finally {
    await sql.end();
  }
}

describe("Knowledge search benchmark plan capture (real PostgreSQL)", () => {
  test("a library the server does not have is reported, not thrown", async () => {
    if (!shared) return;
    const reason = await withConnection(shared.adminUrl, (sql) =>
      prepareAutoExplain(sql, "opengeni_no_such_library"),
    );
    expect(reason).toBe("the opengeni_no_such_library library is not installed on this PostgreSQL");
  }, 60_000);

  test("a role that may not load the library is reported, not thrown", async () => {
    if (!shared) return;
    // The restricted application role is not a superuser.
    const reason = await withConnection(shared.appUrl, (sql) => prepareAutoExplain(sql));
    // A server without the library answers "not installed" to every role.
    expect(reason).toMatch(/may not load or configure auto_explain|is not installed/u);
    expect(reason).not.toBeNull();
  }, 60_000);

  test("the connection stays usable after an unavailable library", async () => {
    if (!shared) return;
    const answer = await withConnection(shared.adminUrl, async (sql) => {
      expect(await prepareAutoExplain(sql, "opengeni_no_such_library")).not.toBeNull();
      const [row] = await sql<{ one: number }[]>`SELECT 1 AS one`;
      return row?.one;
    });
    expect(answer).toBe(1);
  }, 60_000);

  test("with the library, the connection logs the plan of a statement it runs", async () => {
    if (!shared) return;
    await withConnection(shared.adminUrl, async (sql, notices) => {
      const reason = await prepareAutoExplain(sql);
      // A native test server may be built without contrib modules.
      if (reason) {
        expect(reason).toContain("is not installed");
        return;
      }
      await sql`SELECT pg_sleep(0.02)`;
      const plan = selectPlan(notices);
      expect(plan).toContain("actual time=");
      const line = planLine({
        entries: 10,
        shape: "keyword",
        plan,
        planFile: "plan.txt",
        unavailable: null,
      });
      expect(line).toMatchObject({ entries: 10, shape: "keyword", planFile: "plan.txt" });
      expect(line.plannedStatementMs).toBeGreaterThanOrEqual(20);
    });
  }, 60_000);
});

describe("Knowledge search benchmark plan capture", () => {
  const failing = (code: string) =>
    ({
      unsafe: async () => {
        throw Object.assign(new Error(`failed with ${code}`), { code });
      },
    }) as unknown as postgres.Sql;

  test("only a missing library and a forbidden load are tolerated", async () => {
    expect(await prepareAutoExplain(failing("58P01"))).toContain("is not installed");
    expect(await prepareAutoExplain(failing("42501"))).toContain("needs a superuser");
    await expect(prepareAutoExplain(failing("08006"))).rejects.toThrow("failed with 08006");
    await expect(prepareAutoExplain(failing("42501"), "bad name; DROP")).rejects.toThrow(
      "invalid library name",
    );
  });

  test("no logged plan selects nothing", () => {
    expect(selectPlan([])).toBeNull();
  });

  test("the search statement's plan is preferred and shortened", () => {
    const vector = `'[${Array.from({ length: 120 }, () => "0.5").join(",")}]'`;
    const helper = "duration: 3 ms  plan:\nQuery Text: SELECT helper()\nResult  (cost=0..1)";
    const search = `duration: 9 ms  plan:\nQuery Text: WITH candidate_rows AS (SELECT 1)\nSELECT 2\nLimit  (cost=1..2) (actual time=1.000..9.500 rows=5 loops=1)\n  Filter: (embedding <=> ${vector})`;
    const plan = selectPlan([helper, search]);
    expect(plan).toStartWith("Limit  (cost=1..2)");
    expect(plan).toContain("'[query vector]'");
    expect(plan).not.toContain("candidate_rows");
  });

  test("a missing plan is a line that says why, with no file", () => {
    expect(
      planLine({
        entries: 5000,
        shape: "hybrid",
        plan: null,
        planFile: null,
        unavailable: "the auto_explain library is not installed on this PostgreSQL",
      }),
    ).toEqual({
      entries: 5000,
      shape: "hybrid",
      plannedStatementMs: null,
      planFile: null,
      planUnavailable: "the auto_explain library is not installed on this PostgreSQL",
    });
    expect(
      planLine({ entries: 5000, shape: "keyword", plan: null, planFile: null, unavailable: null })
        .planUnavailable,
    ).toBe("no statement ran for 2ms or longer, so none was logged");
  });
});
