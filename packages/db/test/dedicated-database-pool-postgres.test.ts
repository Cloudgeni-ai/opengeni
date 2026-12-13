import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, dedicatedDatabasePoolFor, type Database } from "../src";
import { rawRows } from "../src/database";

let shared: RestrictedRuntimeTestDatabase | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "dedicated-database-pool",
    "og_dedicated_pool",
  );
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("PostgreSQL required");
  }
}, 300_000);

afterAll(async () => {
  await shared?.release();
}, 120_000);

test("a dedicated pool logs in like its handle, on its own connections, and closes on its own", async () => {
  if (!shared) return;
  const client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
  try {
    const dedicated = dedicatedDatabasePoolFor(client.db, 1)!;
    const backend = async (db: Database) =>
      (
        await rawRows<{ pid: number; path: string; role: string }>(
          db,
          sql`select pg_backend_pid() as pid, current_setting('search_path') as path,
            current_user::text as role`,
        )
      )[0]!;
    const own = await backend(dedicated.db);
    const app = await backend(client.db);
    expect(own.path).toBe(app.path);
    expect(own.role).toBe(app.role);
    expect(own.pid).not.toBe(app.pid);
    // At most one connection: the same backend serves every statement.
    expect((await backend(dedicated.db)).pid).toBe(own.pid);
    await dedicated.close();
    expect((await backend(client.db)).path).toBe(app.path);
    // A handle built outside createDb has none.
    expect(dedicatedDatabasePoolFor({} as Database, 1)).toBeUndefined();
  } finally {
    await client.close();
  }
});
