import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb, observeDatabasePool, type Database } from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { createMetricsListenerApp } from "../src/http/metrics-listener";

const settings = testSettings({ observabilityMetricsEnabled: true, apiMetricsPort: 9464 });
const REFRESHED = "opengeni_automation_runs_refreshed_timestamp_seconds";
const COUNTS = "# TYPE opengeni_automation_runs_total counter";
let shared: RestrictedRuntimeTestDatabase;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("metrics-silent-pool");
  if (!acquired) throw new Error("The silent request pool test requires PostgreSQL");
  shared = acquired;
}, 180_000);
afterAll(async () => {
  await shared?.release();
}, 180_000);

/** The scrape, or a failure once it has taken far longer than it should. */
async function scrape(app: ReturnType<typeof createMetricsListenerApp>): Promise<string> {
  const text = await Promise.race([
    Promise.resolve(app.request("/metrics")).then((response) => response.text()),
    Bun.sleep(2_000).then(() => null),
  ]);
  if (text === null) throw new Error("/metrics did not answer within 2 seconds");
  return text;
}
const automationLines = (text: string) =>
  text.split("\n").filter((line) => line.startsWith("opengeni_automation_runs_"));
const waiting = (text: string) =>
  Number(text.match(/^opengeni_database_pool_transactions_waiting\{[^}]*\} (\d+)$/m)?.[1]);

test("/metrics answers with the last counts and the waiting requests while every request connection is silent", async () => {
  const observability = createObservability(settings, { component: "api" });
  const proxy = await startPgWireProxy(shared.appUrl);
  const client = createDb(proxy.url, {
    searchPath: shared.schema,
    max: 2,
    poolObserver: observeDatabasePool(observability, "api"),
  });
  const stuck: Promise<unknown>[] = [];
  try {
    const app = createMetricsListenerApp(settings, observability, client.db);
    let healthy = await scrape(app);
    for (let i = 0; i < 100 && !healthy.includes(COUNTS); i += 1) {
      await Bun.sleep(20);
      healthy = await scrape(app);
    }
    expect(healthy).toContain(COUNTS);
    // Open both connections, and let the last background read finish.
    await Promise.all(
      [0, 1].map(() => client.db.transaction((tx) => tx.execute(sql`select pg_sleep(0.2)`))),
    );
    const before = automationLines(await scrape(app));
    await Bun.sleep(300);

    proxy.setDelayMs(120_000);
    for (let i = 0; i < 5; i += 1) {
      stuck.push(client.db.transaction((tx) => tx.execute(sql`select 1`)).catch(() => undefined));
    }
    await Bun.sleep(50);
    const first = await scrape(app);
    expect(waiting(first)).toBe(5);
    expect(first).toContain(`# TYPE ${REFRESHED} gauge`);
    expect(automationLines(first).length).toBe(before.length);
    // The first of these scrapes started one read, which now waits as well; the
    // others start none, so scraping a stuck pool does not add to it.
    const second = await scrape(app);
    const third = await scrape(app);
    expect(waiting(second)).toBe(6);
    expect(waiting(third)).toBe(6);
    expect(automationLines(second)).toEqual(automationLines(first));
    expect(automationLines(third)).toEqual(automationLines(first));
  } finally {
    await proxy.close();
    await Promise.race([client.close().catch(() => undefined), Bun.sleep(5_000)]);
    void Promise.allSettled(stuck);
  }
}, 60_000);

test("/metrics leaves the counts out until a read succeeds, and retries after a failure", async () => {
  let reads = 0;
  let fail = (_error: Error) => {};
  const db = {
    transaction: () => {
      reads += 1;
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    },
  } as unknown as Database;
  const app = createMetricsListenerApp(
    settings,
    { prometheusMetrics: async () => "opengeni_test_total 1\n" },
    db,
  );
  expect(await scrape(app)).toBe("opengeni_test_total 1\n");
  expect(await scrape(app)).toBe("opengeni_test_total 1\n");
  expect(reads).toBe(1);
  fail(new Error("the database is unreachable"));
  await Bun.sleep(0);
  expect(await scrape(app)).toBe("opengeni_test_total 1\n");
  expect(reads).toBe(2);
});
