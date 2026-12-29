import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

// Contract: the migration only adds one nullable column per table, so a
// recording or event stored before the upgrade, or by the previous release
// after it, carries no limit and behaves as it did.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const TABLES = ["recording_events", "recordings"];

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let directory: string | null = null;
let ours = "";
let workspace: { id: string; account_id: string };

/** Stores a recording and its event as the previous release does: it names only the columns it knows. */
async function storeRecording() {
  const id = crypto.randomUUID();
  await owned!.admin`insert into recordings
      (id, account_id, workspace_id, owner_subject_id, title)
    values (${id}, ${workspace.account_id}, ${workspace.id}, 'user:ada', 'Weekly sync')`;
  await owned!.admin`insert into recording_events
      (account_id, workspace_id, recording_id, owner_subject_id, visibility, type)
    values (${workspace.account_id}, ${workspace.id}, ${id}, 'user:ada', 'user_private',
      'recording.started')`;
}

async function columns() {
  const rows = await owned!.admin<Record<string, unknown>[]>`
    select table_name, data_type, is_nullable, column_default
    from information_schema.columns
    where table_schema = 'public' and column_name = 'limited_credential'
      and table_name = any(${TABLES}::text[]) order by table_name`;
  return [...rows];
}

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("migration-limited-credential-recordings");
  if (!owned) {
    if (requireRealDatabase) throw new Error("PostgreSQL fixture is unavailable");
    return;
  }
  directory = await mkdtemp(join(tmpdir(), "og-migration-recordings-"));
  const files = (await readdir(SHIPPED)).filter((file) => file.endsWith(".sql")).sort();
  ours = files.find((file) => file.endsWith("_limited_credential_recordings.sql")) ?? "";
  if (!ours) throw new Error("the migration is missing");
  const position = files.indexOf(ours);
  for (const file of files.slice(0, position))
    await symlink(join(SHIPPED, file), join(directory, file));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
  const [account] = await owned.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Before') returning id`;
  const [created] = await owned.admin<{ id: string; account_id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Before')
    returning id, account_id`;
  workspace = created!;
  expect(await columns()).toEqual([]);
  await storeRecording();
  for (const file of files.slice(position))
    await symlink(join(SHIPPED, file), join(directory, file));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
}, 900_000);

afterAll(async () => {
  await owned?.release();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 60_000);

test("each table gains one nullable column without a default, and rerunning changes nothing", async () => {
  if (!owned) return;
  const added = await columns();
  expect(added).toEqual(
    TABLES.map((table_name) => ({
      table_name,
      data_type: "boolean",
      is_nullable: "YES",
      column_default: null,
    })),
  );
  await owned.admin.unsafe(await readFile(join(SHIPPED, ours), "utf8"));
  expect(await columns()).toEqual(added);
});

test("recordings from the previous release, before and after the upgrade, carry no limit", async () => {
  if (!owned) return;
  await storeRecording();
  for (const table of TABLES) {
    const rows = await owned.admin<{ limited_credential: boolean | null }[]>`
      select limited_credential from ${owned.admin(table)} where workspace_id = ${workspace.id}`;
    expect(rows.map((row) => row.limited_credential)).toEqual([null, null]);
  }
});
