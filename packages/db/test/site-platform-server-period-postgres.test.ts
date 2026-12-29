// Migration 2087: server code meters roll into a new month whoever moves the
// row there, including a writer that predates them (the previous release,
// during a rolling deploy).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb, createWorkspace, readSitePlatformUsage, type DbClient } from "../src/index";
import { recordSitePlatformUsage } from "./helpers/workspace-rows";

let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("migration-2087-server-period");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function workspace() {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Server period') returning id`;
  const accountId = String(account!.id);
  const workspaceId = (await createWorkspace(client.db, { accountId, name: "Server period" })).id;
  return { accountId, workspaceId };
}

const LAST_MONTH = new Date("2026-11-20T12:00:00Z");
const THIS_MONTH = new Date("2026-12-03T12:00:00Z");

/** The previous release's month roll, verbatim: it knows no server code counters. */
async function previousReleaseRoll(
  scope: { accountId: string; workspaceId: string },
  period: string,
) {
  await shared.admin`
    insert into site_platform_usage (workspace_id, account_id, period_start)
      values (${scope.workspaceId}, ${scope.accountId}, ${period}::date)
      on conflict (workspace_id) do update set
        requests = case when site_platform_usage.period_start < excluded.period_start
          then 0 else site_platform_usage.requests end,
        sql_rows_read = case when site_platform_usage.period_start < excluded.period_start
          then 0 else site_platform_usage.sql_rows_read end,
        sql_rows_written = case when site_platform_usage.period_start < excluded.period_start
          then 0 else site_platform_usage.sql_rows_written end,
        storage_peak_bytes = case when site_platform_usage.period_start < excluded.period_start
          then site_platform_usage.storage_bytes else site_platform_usage.storage_peak_bytes end,
        charged_micros = case when site_platform_usage.period_start < excluded.period_start
          then 0 else site_platform_usage.charged_micros end,
        shadow_micros = case when site_platform_usage.period_start < excluded.period_start
          then 0 else site_platform_usage.shadow_micros end,
        period_start = greatest(site_platform_usage.period_start, excluded.period_start)`;
  await shared.admin`
    update site_platform_usage set requests = requests + 1, updated_at = now()
    where workspace_id = ${scope.workspaceId}`;
}

test("a previous-release writer rolling into a new month leaves no server code usage behind", async () => {
  const scope = await workspace();
  await recordSitePlatformUsage(client.db, scope, {
    serverRunMs: 5_000,
    serverHostCalls: 40,
    serverOutboundBytes: 9_000,
    now: LAST_MONTH,
  });
  await shared.admin`update site_platform_usage set charged_micros = 1234
    where workspace_id = ${scope.workspaceId}`;

  // An old pod meters a request in the new month first.
  await previousReleaseRoll(scope, "2026-12-01");
  const rolled = await readSitePlatformUsage(client.db, scope, THIS_MONTH);
  expect(rolled).toMatchObject({
    periodStart: "2026-12-01",
    requests: 1,
    chargedMicros: 0,
    serverRunMs: 0,
    serverHostCalls: 0,
    serverOutboundBytes: 0,
  });

  // This release then counts only this month's runs.
  const after = await recordSitePlatformUsage(client.db, scope, {
    serverRunMs: 70,
    serverHostCalls: 2,
    serverOutboundBytes: 300,
    now: THIS_MONTH,
  });
  expect(after).toMatchObject({
    periodStart: "2026-12-01",
    requests: 1,
    serverRunMs: 70,
    serverHostCalls: 2,
    serverOutboundBytes: 300,
  });

  // Writes within a month add up; a write for an earlier month never resets.
  await previousReleaseRoll(scope, "2026-12-01");
  await previousReleaseRoll(scope, "2026-11-01");
  expect(await readSitePlatformUsage(client.db, scope, THIS_MONTH)).toMatchObject({
    requests: 3,
    serverRunMs: 70,
    serverHostCalls: 2,
    serverOutboundBytes: 300,
  });
});

test("this release rolling into a new month resets the server code counters too", async () => {
  const scope = await workspace();
  await recordSitePlatformUsage(client.db, scope, { serverRunMs: 800, now: LAST_MONTH });
  const after = await recordSitePlatformUsage(client.db, scope, {
    serverRunMs: 15,
    now: THIS_MONTH,
  });
  expect(after).toMatchObject({ periodStart: "2026-12-01", serverRunMs: 15 });
});
