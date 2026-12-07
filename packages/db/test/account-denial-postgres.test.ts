import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, isAccountDenied, resetAccountDenialCache, type DbClient } from "../src";

// The denied-account admission read, on the restricted runtime role: only the
// organization's own `denied` decision while enforcement is on denies.
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("account-denial", "account_denial");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function decide(accountId: string, value: "denied" | "held" | "eligible") {
  const [current] = await shared!.admin<{ revision: number }[]>`select revision::int as revision
    from promotion_decisions where account_id = ${accountId}`;
  await shared!.admin`select opengeni_private.set_promotion_decision(${accountId}::uuid, ${value},
    'operator-v1', 'manual-review', '{"reason":"test review"}'::jsonb, 'operator:test',
    ${current?.revision ?? 0}::bigint)`;
}

async function enforcement(enabled: boolean) {
  await shared!.admin`update promotion_enforcement set enabled = ${enabled}`;
}

async function denied(accountId: string): Promise<boolean> {
  resetAccountDenialCache();
  return await isAccountDenied(client!.db, accountId);
}

test("only an explicit denial under enforcement denies, and reversing it restores work", async () => {
  if (!shared) return;
  await enforcement(true);
  const account = crypto.randomUUID();
  const neighbour = crypto.randomUUID();
  expect(await denied(account)).toBe(false);
  await decide(account, "held");
  expect(await denied(account)).toBe(false);
  await decide(account, "denied");
  expect(await denied(account)).toBe(true);
  // Another organization's denial never leaks across accounts.
  expect(await denied(neighbour)).toBe(false);
  // Enforcement off turns every decision off.
  await enforcement(false);
  expect(await denied(account)).toBe(false);
  await enforcement(true);
  expect(await denied(account)).toBe(true);
  // Lifting the denial through the normal decision setter restores work.
  await decide(account, "eligible");
  expect(await denied(account)).toBe(false);
});

test("the read is cached briefly per process", async () => {
  if (!shared) return;
  await enforcement(true);
  const account = crypto.randomUUID();
  await decide(account, "denied");
  expect(await denied(account)).toBe(true);
  await decide(account, "eligible");
  // Within the cache window the earlier answer stands; a reset reads again.
  expect(await isAccountDenied(client!.db, account)).toBe(true);
  expect(await denied(account)).toBe(false);
});

test("an unreadable decision admits and is reported", async () => {
  resetAccountDenialCache();
  const failures: unknown[] = [];
  const broken = {
    transaction: async () => {
      throw new Error("database unavailable");
    },
  } as unknown as DbClient["db"];
  expect(await isAccountDenied(broken, crypto.randomUUID(), (error) => failures.push(error))).toBe(
    false,
  );
  expect(failures).toHaveLength(1);
});
