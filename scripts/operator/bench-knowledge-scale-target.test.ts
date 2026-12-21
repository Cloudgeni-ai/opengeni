import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writerApplicationName } from "@opengeni/db";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  isCancelledSearch,
  startSearchWatchdog,
  verifySameDatabase,
} from "./bench-knowledge-scale-target";

// Two pristine databases on the shared test cluster; skipped without one.
let first: BlankTestDatabase | null = null;
let second: BlankTestDatabase | null = null;

beforeAll(async () => {
  first = await acquireBlankTestDatabase("bench_target_a");
  second = first ? await acquireBlankTestDatabase("bench_target_b") : null;
}, 180_000);

afterAll(async () => {
  await second?.release();
  await first?.release();
});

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

describe("the search watchdog", () => {
  test("cancels only this run's slow searches", async () => {
    if (!first) return;
    const serviceName = "knowledge-bench-watchdog-test";
    const admin = connect(first.databaseUrl);
    const own = connect(first.databaseUrl, writerApplicationName(serviceName));
    const product = connect(first.databaseUrl, "opengeni-api");
    const [row] = await admin<{ user: string }[]>`SELECT current_user AS user`;
    const stop = startSearchWatchdog({ admin, appRole: row!.user, serviceName }, 200);
    try {
      const ownSearch = own`SELECT pg_sleep(20) /* knowledge_entry_read */`.then(
        () => null,
        (error: unknown) => error,
      );
      const productSearch = product`SELECT pg_sleep(3) /* knowledge_entry_read */`.then(
        () => "finished",
        (error: unknown) => error,
      );
      expect(isCancelledSearch(await ownSearch)).toBe(true);
      expect(await productSearch).toBe("finished");
    } finally {
      await stop();
      await Promise.all([admin.end(), own.end(), product.end()]);
    }
  }, 30_000);
});
