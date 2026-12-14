import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "@opengeni/db";
import { sql } from "drizzle-orm";
import { describeOrchestratorError } from "../src";

// Regression (security re-review, PR #8574): describing a failed Drizzle query
// used its whole message, `Failed query: <sql> params: <values>`, so a failed
// turn-completion write logged the encoded turn failure (user or provider
// text) and hid the real reason. The description is now the cause and its
// SQLSTATE, never the statement or its parameters.

const SECRET = "provider 400: user prompt says SECRET-PROMPT-TEXT";

let shared: BlankTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireBlankTestDatabase("describe-error");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.databaseUrl, { max: 1 });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

async function failedQuery(): Promise<unknown> {
  try {
    await client!.db.execute(sql`select ${SECRET}::text as failure, 1 / 0 as boom`);
  } catch (error) {
    return error;
  }
  throw new Error("query did not fail");
}

describe("describeOrchestratorError", () => {
  test("a failed query is described by its cause, without the statement or its parameters", async () => {
    if (!client) return;
    const error = await failedQuery();
    expect(String((error as Error).message)).toContain("SECRET-PROMPT-TEXT");
    for (const described of [
      describeOrchestratorError(error),
      // pg-boss emits plain copies of errors on its `error` event.
      describeOrchestratorError({ ...(error as object), message: (error as Error).message }),
    ]) {
      expect(described).not.toContain("SECRET-PROMPT-TEXT");
      expect(described).not.toContain("Failed query");
      expect(described).not.toContain("params");
    }
    expect(describeOrchestratorError(error)).toBe("division by zero (SQLSTATE 22012)");
  });

  test("a query error without a cause never shows its statement", () => {
    const error = new Error(`Failed query: insert into t values ($1)\nparams: ${SECRET}`);
    expect(describeOrchestratorError(error)).toBe("database query failed");
    expect(describeOrchestratorError(new Error("connection refused"))).toBe("connection refused");
  });
});
