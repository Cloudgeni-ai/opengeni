import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb, databaseListenConnectionFor, type DbClient } from "@opengeni/db";
import postgres from "postgres";
import { createOrchestratorNotificationSource } from "../src";

// The orchestrator's LISTEN connection is named after the process's service,
// so pg_stat_activity tells it apart from the pool and from other services.
// It reads and writes no tables, so its name carries no writer receipt.

let shared: BlankTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireBlankTestDatabase("listener-name");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.databaseUrl, { max: 1, serviceName: "worker-control" });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

test("the LISTEN connection is named <service>:orchestrator-listen", async () => {
  if (!shared || !client) return;
  const listen = databaseListenConnectionFor(client.db)!;
  expect(listen.serviceName).toBe("worker-control");
  const source = createOrchestratorNotificationSource(listen.databaseUrl, {
    serviceName: listen.serviceName,
  });
  const observer = postgres(shared.databaseUrl, { max: 1 });
  try {
    const connected = new Promise<void>((resolve) => {
      source.subscribe((event) => {
        if (event.type === "connected") resolve();
      });
    });
    await connected;
    const rows = await observer<{ name: string }[]>`
      select application_name as name from pg_stat_activity
      where datname = current_database() and application_name like 'worker-control%'
      order by 1`;
    expect(rows.map((row) => row.name)).toContain("worker-control:orchestrator-listen");
  } finally {
    await source.close();
    await observer.end();
  }
}, 60_000);
