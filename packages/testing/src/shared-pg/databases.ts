import postgres from "postgres";
import { releaseContainer } from "./container";
import { DB_RETAINED_COMMENT, databaseOwnerComment, quoteIdent, quoteLiteral } from "./ownership";
import { ADMIN_URL } from "./server";
import { type ContainerHandle, reaperNote, withLock } from "./state-files";
import {
  ensureTemplateBuilt,
  stampTemplateUse,
  templateDbName,
  templatePruningEnabled,
} from "./template";

/** CREATE a uniquely-named database in the shared container. */
export async function createDatabase(dbName: string): Promise<void> {
  // CREATE DATABASE cannot run in a transaction and is safe to issue
  // concurrently from many processes.
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    await root.unsafe(`CREATE DATABASE "${dbName}"`);
    await recordDatabaseOwner(root, dbName);
  } finally {
    await root.end().catch(() => undefined);
  }
}

/**
 * CREATE a uniquely-named database as a clone of the migrated template. Under
 * parallel test-file processes two clones can race and Postgres briefly reports
 * the template as "being accessed by other users" — a transient that clears in
 * milliseconds — so retry a few times before giving up.
 */
export async function cloneFromTemplate(dbName: string): Promise<void> {
  const root = postgres(ADMIN_URL, { max: 1 });
  try {
    const deadline = Date.now() + 30_000;
    let rebuilt = false;
    for (;;) {
      try {
        await root.unsafe(`CREATE DATABASE "${dbName}" TEMPLATE "${await templateDbName()}"`);
        await recordDatabaseOwner(root, dbName);
        if (templatePruningEnabled()) await stampTemplateUse(root, await templateDbName());
        return;
      } catch (err) {
        const message = String((err as { message?: string })?.message ?? err);
        if (!rebuilt && isMissingTemplateError(err)) {
          // The reaper pruned a long-unused template (or someone dropped it)
          // after this process checked it: rebuild it under the lock, once.
          rebuilt = true;
          await withLock(() => ensureTemplateBuilt());
          continue;
        }
        if (
          /being accessed by other users|source database/i.test(message) &&
          Date.now() < deadline
        ) {
          await Bun.sleep(50 + Math.random() * 100);
          continue;
        }
        throw err;
      }
    }
  } finally {
    await root.end().catch(() => undefined);
  }
}

/** Best-effort DROP of this file's database, then release its exact holder. */
export async function dropDatabaseAndRelease(
  dbName: string,
  handle: ContainerHandle,
): Promise<void> {
  const dropper = postgres(ADMIN_URL, { max: 1 });
  await dropper.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
  await dropper.end().catch(() => undefined);
  await releaseContainer(handle);
}

/**
 * Record this process as the database's owner so the reaper can tell an
 * orphan (owner provably dead) from a database a live test is using. Best
 * effort: without the record the reaper falls back to its idle-window rule.
 */
export async function recordDatabaseOwner(root: postgres.Sql, dbName: string): Promise<void> {
  await root
    .unsafe(`COMMENT ON DATABASE ${quoteIdent(dbName)} IS ${quoteLiteral(databaseOwnerComment())}`)
    .catch(
      (error: unknown) => void reaperNote(`could not record owner of ${dbName}: ${String(error)}`),
    );
}

/**
 * Keep a per-test database the caller deliberately leaves behind (for example
 * a benchmark fixture reused across runs): the reaper never drops a database
 * whose comment is anything other than a harness owner record. Throws when
 * the marker cannot be written, because the database would then be reaped.
 */
export async function retainTestDatabase(databaseName: string): Promise<void> {
  const root = postgres(ADMIN_URL, { max: 1, onnotice: () => undefined });
  try {
    await root.unsafe(
      `COMMENT ON DATABASE ${quoteIdent(databaseName)} IS ${quoteLiteral(DB_RETAINED_COMMENT)}`,
    );
  } finally {
    await root.end().catch(() => undefined);
  }
}

function isMissingTemplateError(error: unknown): boolean {
  const details = error as { code?: unknown; message?: unknown };
  return (
    details?.code === "3D000" &&
    typeof details.message === "string" &&
    /template database .* does not exist/iu.test(details.message)
  );
}

export function uniqueDbName(label: string): string {
  return `og_${label
    .replace(/[^a-z0-9]/gi, "_")
    .toLowerCase()
    .slice(0, 24)}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}
