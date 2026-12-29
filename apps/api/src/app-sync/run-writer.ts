import {
  type AccessGrant,
  type AppSyncAction,
  type AppSyncTableTarget,
  type ScheduledTask,
  type SiteSqlValue,
  isAppSyncServerCodeTool,
} from "@opengeni/contracts";
import { type AppSyncMissingKey, SiteDataError, type SiteDataWriteOp } from "@opengeni/db";
import { createHash } from "node:crypto";
import { writeSiteDataWithAccess } from "../site-data/operations";
import { type SiteDataAccess, resolveSiteDataAccess } from "../site-data/service";
import {
  deleteSiteSqlRowsForSync,
  requireSiteSqlForSync,
  upsertSiteSqlRowsForSync,
} from "../site-sql/run";
import { asAppAutomation } from "../site-tool-data";
import {
  type AppSyncDeps,
  type AppSyncRunContext,
  forbidden,
  invalid,
  sharedSyncNeedsMembers,
} from "./context";
import { type AppSyncRecords, readPath } from "./records";

const WRITE_BATCH = 100;

// --- writing ---------------------------------------------------------------------

/** Thrown once a run no longer holds its lease: it stops and leaves the run to the holder. */
export class AppSyncLeaseLost extends Error {
  constructor() {
    super("The sync run lost its lease to another executor");
    this.name = "AppSyncLeaseLost";
  }
}

/** Where one person's run writes: a collection or a Site SQL table. */
type SyncWriter = {
  write(records: AppSyncRecords["records"]): Promise<number>;
  /** A table sync's fingerprint of what it writes for each record (see `remove`). */
  fingerprints?(records: AppSyncRecords["records"]): string[];
  /**
   * Remove records this sync wrote that it is still the last writer of;
   * returns how many it removed. Others are kept.
   */
  remove(keys: readonly AppSyncMissingKey[]): Promise<number>;
};

async function writeRecords(
  deps: AppSyncDeps,
  access: SiteDataAccess,
  collection: string,
  records: AppSyncRecords["records"],
): Promise<number> {
  let written = 0;
  for (let start = 0; start < records.length; start += WRITE_BATCH) {
    const operations = records.slice(start, start + WRITE_BATCH).map((record): SiteDataWriteOp => ({
      op: "put",
      collection,
      key: record.key,
      data: record.data,
    }));
    const result = await writeSiteDataWithAccess(deps, access, operations);
    written += result.results.length;
  }
  return written;
}

/**
 * Delete records by key, only while this sync is still their last writer: a
 * record a person, the app or a webhook changed since is kept. Each delete
 * is fenced on the version read, so a change in between keeps it too.
 * Records already gone, or kept, are skipped.
 */
async function deleteRecords(
  deps: AppSyncDeps,
  access: SiteDataAccess,
  collection: string,
  keys: readonly string[],
): Promise<number> {
  let removed = 0;
  for (let start = 0; start < keys.length; start += WRITE_BATCH) {
    const owned: SiteDataWriteOp[] = [];
    for (const key of keys.slice(start, start + WRITE_BATCH)) {
      const record = await access.store.get(access.caller, collection, { key });
      if (record && record.updatedBy === access.caller.actor)
        owned.push({ op: "delete", collection, key, expectedVersion: record.version });
    }
    let batch = owned;
    while (batch.length > 0) {
      try {
        const result = await writeSiteDataWithAccess(deps, access, batch);
        removed += result.results.length;
        break;
      } catch (error) {
        const index = (error as SiteDataError).details?.index;
        if (
          !(error instanceof SiteDataError) ||
          (error.code !== "not_found" && error.code !== "conflict") ||
          typeof index !== "number"
        )
          throw error;
        // Gone or changed since it was read: keep it and go on.
        batch = batch.filter((_, position) => position !== index);
      }
    }
  }
  return removed;
}

/** A record value as one SQLite value: objects and lists as JSON text. */
function sqlValue(value: unknown): SiteSqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  return JSON.stringify(value) ?? null;
}

function tableWriter(
  deps: AppSyncDeps,
  access: SiteDataAccess,
  siteId: string,
  target: AppSyncTableTarget,
): SyncWriter {
  const others = Object.keys(target.columns).filter((column) => column !== target.keyColumn);
  const values = (record: AppSyncRecords["records"][number]) =>
    others.map((column) => sqlValue(readPath(record.data, target.columns[column]!)));
  return {
    // Counts records, not the database's row writes (an index write counts there too).
    write: async (records) => {
      await upsertSiteSqlRowsForSync(deps, access, siteId, {
        table: target.table,
        keyColumn: target.keyColumn,
        columns: [target.keyColumn, ...others],
        rows: records.map((record) => [record.key, ...values(record)]),
      });
      return records.length;
    },
    fingerprints: (records) => records.map((record) => sqlRowFingerprint(values(record))),
    // A table row names no writer: remove it only while its mapped columns
    // still hold what the sync wrote.
    remove: async (keys) => {
      const written = new Map(
        keys.flatMap((entry) => (entry.hash ? [[entry.key, entry.hash] as const] : [])),
      );
      return await deleteSiteSqlRowsForSync(deps, access, siteId, {
        table: target.table,
        keyColumn: target.keyColumn,
        keys: [...written.keys()],
        match: {
          columns: others,
          owned: (row) =>
            written.get(String(row[target.keyColumn])) ===
            sqlRowFingerprint(others.map((column) => row[column])),
        },
      });
    },
  };
}

/**
 * A fingerprint of a row's values as SQLite gives them back: booleans as
 * 1/0 and everything else as text, so a value reads the same after the
 * column's type affinity converted it.
 */
function sqlRowFingerprint(values: readonly unknown[]): string {
  const text = values.map((value) =>
    value === null || value === undefined
      ? null
      : typeof value === "boolean"
        ? value
          ? "1"
          : "0"
        : typeof value === "object"
          ? JSON.stringify(value)
          : String(value),
  );
  return createHash("sha256").update(JSON.stringify(text)).digest("hex").slice(0, 40);
}

/**
 * The access a sync run writes with: the App as the person sees it (so a
 * lost audience stops the sync), the sync's own principal and writer, and
 * the run's automation chain depth and ids on change events. An archived App
 * stops its syncs.
 */
async function syncAccess(
  deps: AppSyncDeps,
  grant: AccessGrant,
  task: ScheduledTask,
  action: AppSyncAction,
  context: AppSyncRunContext,
  /** What it writes may be the workspace's shared-account data (runForPerson). */
  sharedAccount: boolean,
): Promise<SiteDataAccess> {
  const access = await resolveSiteDataAccess(deps, grant, action.siteId);
  if (access.site.status !== "active")
    throw forbidden("The app is archived, so its syncs don't run. Restore the app to sync again.");
  if (action.mode === "shared" && access.caller.role !== "manager")
    throw forbidden(
      "The sync's owner can no longer manage this app's data. Someone who manages the app should save the sync again.",
    );
  if (!action.target) {
    const collection = await access.store.getCollection(
      { accountId: task.accountId, workspaceId: task.workspaceId, siteId: action.siteId },
      action.collection,
    );
    if (!collection)
      throw invalid(`The app has no collection named "${action.collection}" any more.`);
    if (action.mode === "shared" && collection.accessMode === "per_viewer")
      throw invalid(
        `"${action.collection}" keeps each person's records separately, so a shared sync can't fill it. Use a personal sync or a shared collection.`,
      );
    // None chosen yet: the run's first mark makes it members-only (markTarget).
    if (sharedAccount && collection.audience === "app")
      throw sharedSyncNeedsMembers(action.collection, isAppSyncServerCodeTool(action.tool));
    if (action.mode === "personal" && collection.accessMode !== "per_viewer")
      throw invalid(
        `A personal sync fills each person's own records, so "${action.collection}" must be a per_viewer collection.`,
      );
  } else if (!action.target || action.mode !== "shared")
    throw invalid("This sync has nowhere to write. Save it again with a collection or a table.");
  const principal = action.mode === "shared" ? `schedule:${task.id}` : access.caller.principal;
  return asAppAutomation({
    ...access,
    // Sync writes are the server's own trusted writes: they count in the
    // App's manager window, and a personal one stays in the person's records.
    caller: {
      ...access.caller,
      role: "manager",
      principal,
      actor: `schedule:${task.id}`,
      framed: false,
      // The run's depth carries on to change events so a loop stops at the
      // chain limit. The run itself stays off them: a sync runs no model, so
      // its writes aren't Opengeni's own and triggers hear them by default.
      chainDepth: context.chainDepth,
      ...(context.limitedCredential ? { limitedCredential: true } : {}),
      // Shared-account data: the store keeps it to members-only
      // collections and databases in the write's own transaction.
      ...(sharedAccount ? { sharedAccount: true } : {}),
    },
  });
}

export async function syncWriter(
  deps: AppSyncDeps,
  grant: AccessGrant,
  task: ScheduledTask,
  action: AppSyncAction,
  context: AppSyncRunContext,
  sharedAccount: boolean,
): Promise<SyncWriter> {
  const access = await syncAccess(deps, grant, task, action, context, sharedAccount);
  if (!action.target) {
    const collection = action.collection;
    return {
      write: (records) => writeRecords(deps, access, collection, records),
      remove: (keys) =>
        deleteRecords(
          deps,
          access,
          collection,
          keys.map((entry) => entry.key),
        ),
    };
  }
  await requireSiteSqlForSync(deps, access, action.siteId, { sharedAccount });
  return tableWriter(deps, access, action.siteId, action.target!);
}
