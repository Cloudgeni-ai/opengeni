import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

// 1994 adds columns to the day rollup scopes and attribute sets, which needs
// ACCESS EXCLUSIVE. Every Spend read holds ACCESS SHARE on the scopes while
// it runs, so 1994 takes that lock in its retried, bounded attempts and
// waits a read out instead of failing the release on one lock timeout.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");

let owned: OwnerMigratedTestDatabase | null = null;
let directory: string | null = null;
let shippedFiles: string[] = [];
let ours = -1;

async function linkThrough(last: number) {
  for (const file of shippedFiles.slice(0, last + 1)) {
    await symlink(join(SHIPPED, file), join(directory!, file)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
}

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("migration-1994-spend-scale-locks");
  if (!owned) {
    if (requireRealDatabase) throw new Error("PostgreSQL fixture is unavailable");
    return;
  }
  directory = await mkdtemp(join(tmpdir(), "og-migration-1994-"));
  shippedFiles = (await readdir(SHIPPED)).filter((file) => file.endsWith(".sql")).sort();
  ours = shippedFiles.findIndex((file) => file.endsWith("_insights_usage_spend_scale.sql"));
  if (ours < 0) throw new Error("the spend scale migration is missing");
  await linkThrough(ours - 1);
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
}, 600_000);

afterAll(async () => {
  await owned?.release();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 120_000);

test("1994 waits out a Spend read in flight", async () => {
  if (!owned) return;
  const admin = owned.admin;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reading!: () => void;
  const read = new Promise<void>((resolve) => {
    reading = resolve;
  });
  // A read of the day scopes that is still running, as Spend's window
  // statement holds them until it ends.
  const reader = admin.begin(async (tx) => {
    await tx`select count(*) from opengeni_private.insights_usage_day_rollup_scopes`;
    reading();
    await released;
  });
  await read;
  await linkThrough(ours);
  const started = performance.now();
  const migrated = migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory! }).then(
    () => null,
    (error: unknown) => String(error),
  );
  // Past several of 1994's 300 ms lock attempts: it has to wait them out.
  await Bun.sleep(1_500);
  release();
  await reader;
  expect(await migrated).toBeNull();
  expect(performance.now() - started).toBeGreaterThan(1_500);
  const columns = await admin<{ name: string }[]>`
    select attname as name from pg_attribute
    where attrelid = 'opengeni_private.insights_usage_day_rollup_scopes'::regclass
      and attname in ('levels', 'levels_ready') and not attisdropped
    order by attname`;
  expect(columns.map((column) => column.name)).toEqual(["levels", "levels_ready"]);
}, 600_000);
