import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  createDb,
  ensureManagedAccessForUser,
  reserveScheduledTaskStartSlot,
  withRlsContext,
  type DbClient,
} from "../src";

let shared: SharedTestDatabase | null = null;
// Two pools stand in for two control workers.
let first: DbClient | null = null;
let second: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("scheduled-task-start-pacing");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL is required for the scheduled start pacing test");
    }
    return;
  }
  first = createDb(shared.appUrl, { max: 4 });
  second = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await first?.close();
  await second?.close();
  await shared?.release();
}, 180_000);

async function account(label: string): Promise<string> {
  const suffix = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(first!.db, {
    userId: `start-pacing-${label}-${suffix}`,
    email: `start-pacing-${label}-${suffix}@example.test`,
    name: "Start pacing fixture",
  });
  return access.workspaceGrants[0]!.accountId;
}

describe("scheduled task start pacing", () => {
  test("simultaneous fires of one account get distinct slots, capped, and accounts are independent", async () => {
    if (!shared || !first || !second) return;
    const accountId = await account("burst");
    const pacing = { accountId, spacingMs: 2_000, maxDelayMs: 10_000 };
    const delays = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        reserveScheduledTaskStartSlot((index % 2 === 0 ? first : second)!.db, pacing),
      ),
    );
    const sorted = [...delays].sort((a, b) => a - b);
    // First start goes at once; the rest are about 2 s apart until the cap,
    // and nobody waits longer than the cap.
    expect(sorted[0]).toBe(0);
    for (let index = 1; index <= 5; index += 1) {
      expect(sorted[index]!).toBeGreaterThan(index * 2_000 - 1_000);
      expect(sorted[index]!).toBeLessThanOrEqual(index * 2_000);
    }
    for (const delay of sorted) expect(delay).toBeLessThanOrEqual(10_000);
    expect(sorted.slice(5).every((delay) => delay > 9_000)).toBe(true);

    // Another organization is not held back by this one's burst.
    const otherAccountId = await account("other");
    expect(
      await reserveScheduledTaskStartSlot(first.db, { ...pacing, accountId: otherAccountId }),
    ).toBe(0);

    // After a quiet spell the next start goes at once again.
    await shared.admin`
      update scheduled_task_start_pacing
      set next_start_at = now() - interval '1 minute'
      where account_id = ${accountId}::uuid`;
    expect(await reserveScheduledTaskStartSlot(second.db, pacing)).toBe(0);

    // Spacing 0 turns pacing off without touching the table.
    expect(await reserveScheduledTaskStartSlot(first.db, { ...pacing, spacingMs: 0 })).toBe(0);

    // Rows are invisible outside their account.
    const hidden = await withRlsContext(
      first.db,
      { accountId: crypto.randomUUID(), workspaceId: null },
      async (db) => await db.execute(sql`select account_id from scheduled_task_start_pacing`),
    );
    expect(hidden).toHaveLength(0);
  }, 120_000);
});
