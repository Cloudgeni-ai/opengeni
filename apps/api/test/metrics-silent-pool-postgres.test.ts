import { afterAll, afterEach, beforeAll, expect, setSystemTime, test } from "bun:test";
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
afterEach(() => {
  setSystemTime();
});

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

test("counts recover on a later scrape when one of six connections went silent under a read", async () => {
  const observability = createObservability(settings, { component: "api" });
  const proxy = await startPgWireProxy(shared.appUrl);
  const client = createDb(proxy.url, {
    searchPath: shared.schema,
    max: 6,
    poolObserver: observeDatabasePool(observability, "api"),
  });
  const refreshedAt = (text: string) =>
    Number(text.match(new RegExp(`^${REFRESHED}\\{[^}]*\\} (\\S+)$`, "m"))?.[1]);
  try {
    const app = createMetricsListenerApp(
      { ...settings, apiDatabasePoolMax: 6 },
      observability,
      client.db,
    );
    for (let i = 0; i < 100 && !(await scrape(app)).includes(COUNTS); i += 1) await Bun.sleep(20);
    await Promise.all(
      Array.from({ length: 6 }, () =>
        client.db.transaction((tx) => tx.execute(sql`select pg_sleep(0.2)`)),
      ),
    );
    await scrape(app);
    await Bun.sleep(300);

    // The read this scrape starts is lost; every later statement is answered.
    proxy.setDelayMs(120_000);
    const before = refreshedAt(await scrape(app));
    await Bun.sleep(100);
    proxy.setDelayMs(0);
    await client.db.transaction((tx) => tx.execute(sql`select 1`));
    const stuck = await scrape(app);
    expect(waiting(stuck)).toBe(1);
    expect(refreshedAt(stuck)).toBe(before);

    const later = Date.now() + 61_000;
    setSystemTime(new Date(later));
    await scrape(app);
    let recovered = "";
    for (let i = 0; i < 100 && !(refreshedAt(recovered) > before); i += 1) {
      await Bun.sleep(20);
      recovered = await scrape(app);
    }
    expect(refreshedAt(recovered)).toBeGreaterThanOrEqual(later / 1000);
    // The alert reads this exact series to see that requests are being served.
    expect(recovered).toMatch(
      /^opengeni_database_pool_transaction_admission_seconds_bucket\{(?=[^}]*pool="api")(?=[^}]*outcome="completed")(?=[^}]*le="10")[^}]*\} [1-9]\d*$/m,
    );
  } finally {
    await proxy.close();
    await Promise.race([client.close().catch(() => undefined), Bun.sleep(5_000)]);
  }
}, 60_000);

/** A database whose count reads settle only when the test says so. */
function heldReads(apiDatabasePoolMax: number) {
  const answer: ((runs: string) => void)[] = [];
  const db = {
    transaction: () =>
      new Promise((resolve) => {
        answer.push((runs) => resolve([{ trigger_kind: "event", outcome: "ok", runs }]));
      }),
  } as unknown as Database;
  const app = createMetricsListenerApp(
    { ...settings, apiDatabasePoolMax },
    { prometheusMetrics: async () => "" },
    db,
  );
  const runs = async () =>
    (await scrape(app)).match(
      /^opengeni_automation_runs_total\{trigger_kind="event",outcome="ok",[^}]*\} (\d+)$/m,
    )?.[1];
  return { answer, runs };
}

test("a late answer never replaces newer counts", async () => {
  const { answer, runs } = heldReads(32);
  const start = Date.now();
  setSystemTime(new Date(start));
  await runs();
  setSystemTime(new Date(start + 59_000));
  await runs();
  expect(answer.length).toBe(1);
  setSystemTime(new Date(start + 60_000));
  await runs();
  expect(answer.length).toBe(2);
  answer[1]!("20");
  await Bun.sleep(0);
  expect(await runs()).toBe("20");
  // That scrape started a third read. The first one answers only now.
  answer[0]!("10");
  await Bun.sleep(0);
  expect(await runs()).toBe("20");
  answer[2]!("30");
  await Bun.sleep(0);
  expect(await runs()).toBe("30");
});

test("unanswered count reads stay within a third of the pool and at most three", async () => {
  for (const [poolMax, most] of [
    [1, 1],
    [2, 1],
    [5, 1],
    [6, 2],
    [9, 3],
    [32, 3],
  ] as const) {
    const { answer, runs } = heldReads(poolMax);
    const start = Date.now();
    for (let minute = 0; minute < 10; minute += 1) {
      setSystemTime(new Date(start + minute * 61_000));
      await runs();
    }
    expect([poolMax, answer.length]).toEqual([poolMax, most]);
    // An answer frees its place.
    answer[0]!("1");
    await Bun.sleep(0);
    expect(await runs()).toBe("1");
    expect(answer.length).toBe(most + 1);
  }
});
