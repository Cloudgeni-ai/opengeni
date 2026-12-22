import { dbSearchPath, getSettings } from "@opengeni/config";
import { WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES } from "@opengeni/contracts";
import {
  clearWorkspaceCaptureLegacyKeys,
  computeWorkspaceCaptureLegacyStoragePlan,
  createDb,
  listWorkspaceCaptureStorageRefs,
  type Database,
  type WorkspaceCaptureStorageRefRow,
} from "@opengeni/db";
import { createObjectStorage, type ListedObject, type ObjectStorage } from "@opengeni/storage";
import { formatBytes } from "./format-bytes";

/**
 * Remove workspace capture objects that no reader can reach
 * (docs/workspace-capture-storage.md):
 *
 *   bun run operator:workspace-capture-storage-sweep            # report only
 *   bun run operator:workspace-capture-storage-sweep --apply    # clear and delete
 *
 * - tree: the separate tree-index objects older releases wrote next to each
 *   manifest. The manifest carries the same tree and is all readers load.
 * - failed_capture: objects of failed capture rows whose manifest no reader
 *   can load (larger than the file route's manifest cap, or gone). The
 *   capture route never serves a failed row. The newest row's blobs stay,
 *   because the next capture may reuse them; a failed row with a readable
 *   manifest is left as it is.
 * - orphan: objects under a session's capture prefix that no row of that
 *   session names, older than --min-age-hours (default 24) so an in-flight
 *   capture's uploads are never touched.
 *
 * Sessions with capture objects but no capture rows are only reported: account
 * and chat deletion own those. Keys an available row names are never deleted.
 * With --apply, each row's keys are cleared first (only while it still names
 * exactly the planned keys), the session's rows are read again, and only keys
 * no row names any more are deleted. Running it again is safe.
 */

const CAPTURE_PREFIX = "workspace-captures/";
const PAGE_SIZE = 1000;
const DELETE_CONCURRENCY = 8;
const DEFAULT_MIN_AGE_MS = 24 * 60 * 60_000;

type Totals = { objects: number; bytes: number };
export type WorkspaceCaptureSweepReason = "tree" | "failed_capture" | "orphan";

export type WorkspaceCaptureStorageSweepReport = {
  apply: boolean;
  minAgeMs: number;
  listed: Totals;
  /** Not a session capture key; never touched. */
  ignored: Totals;
  kept: Totals;
  removable: Record<WorkspaceCaptureSweepReason, Totals>;
  /** Sessions with objects but no capture rows (reported, never deleted). */
  sessionsWithoutRows: Totals & { sessions: number };
  /** Unreferenced objects younger than the minimum age (kept). */
  tooYoung: Totals;
  sessions: number;
  rowsCleared: number;
  /** Rows whose keys changed between planning and clearing (session skipped). */
  rowsChanged: number;
  deleted: Totals;
  deleteFailures: number;
};

export type WorkspaceCaptureStorageSweepDependencies = {
  openDatabase: () => { db: Database; close: () => Promise<void> };
  listObjects: NonNullable<ObjectStorage["listObjects"]> | null;
  deleteObject: ObjectStorage["deleteObject"] | null;
  listRefs: typeof listWorkspaceCaptureStorageRefs;
  clearKeys: typeof clearWorkspaceCaptureLegacyKeys;
  now: () => number;
  output: (line: string) => void;
};

function defaultDependencies(): WorkspaceCaptureStorageSweepDependencies {
  const settings = getSettings();
  const storage = createObjectStorage(settings);
  return {
    openDatabase: () => {
      const url = process.env.OPENGENI_MIGRATIONS_DATABASE_URL?.trim() || settings.databaseUrl;
      const searchPath = dbSearchPath(settings);
      const client = createDb(url, {
        ...(searchPath ? { searchPath } : {}),
        rlsStrategy: settings.rlsStrategy,
        max: 1,
      });
      return { db: client.db, close: async () => await client.close() };
    },
    listObjects: storage?.listObjects?.bind(storage) ?? null,
    deleteObject: storage ? storage.deleteObject.bind(storage) : null,
    listRefs: listWorkspaceCaptureStorageRefs,
    clearKeys: clearWorkspaceCaptureLegacyKeys,
    now: () => Date.now(),
    output: (line) => console.log(line),
  };
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SESSION_KEY = new RegExp(`^${CAPTURE_PREFIX}(${UUID})/(${UUID})/.+$`);

export function parseCaptureObjectKey(
  key: string,
): { workspaceId: string; sessionId: string } | null {
  const match = SESSION_KEY.exec(key);
  return match ? { workspaceId: match[1]!, sessionId: match[2]! } : null;
}

const empty = (): Totals => ({ objects: 0, bytes: 0 });
const add = (into: Totals, bytes: number) => {
  into.objects += 1;
  into.bytes += bytes;
};

function namedKeys(rows: WorkspaceCaptureStorageRefRow[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.manifestKey) keys.add(row.manifestKey);
    if (row.treeIndexKey) keys.add(row.treeIndexKey);
    for (const key of row.blobKeys) keys.add(key);
  }
  return keys;
}

export async function sweep(
  dependencies: WorkspaceCaptureStorageSweepDependencies,
  options: { apply: boolean; minAgeMs: number },
): Promise<WorkspaceCaptureStorageSweepReport> {
  const listObjects = dependencies.listObjects;
  if (!listObjects) throw new Error("The configured object storage cannot list objects");
  if (options.apply && !dependencies.deleteObject) {
    throw new Error("The configured object storage cannot delete objects");
  }
  const report: WorkspaceCaptureStorageSweepReport = {
    apply: options.apply,
    minAgeMs: options.minAgeMs,
    listed: empty(),
    ignored: empty(),
    kept: empty(),
    removable: { tree: empty(), failed_capture: empty(), orphan: empty() },
    sessionsWithoutRows: { ...empty(), sessions: 0 },
    tooYoung: empty(),
    sessions: 0,
    rowsCleared: 0,
    rowsChanged: 0,
    deleted: empty(),
    deleteFailures: 0,
  };
  const cutoff = dependencies.now() - options.minAgeMs;
  const client = dependencies.openDatabase();
  try {
    const db = client.db;
    let pending: {
      workspaceId: string;
      sessionId: string;
      objects: ListedObject[];
    } | null = null;

    const settle = async (group: NonNullable<typeof pending>) => {
      report.sessions += 1;
      const rows = await dependencies.listRefs(db, group);
      if (rows.length === 0) {
        report.sessionsWithoutRows.sessions += 1;
        for (const object of group.objects) add(report.sessionsWithoutRows, object.bytes);
        return;
      }
      const sizes = new Map(group.objects.map((object) => [object.key, object.bytes]));
      const plan = computeWorkspaceCaptureLegacyStoragePlan(rows, (key) => {
        const bytes = sizes.get(key);
        return bytes !== undefined && bytes <= WORKSPACE_CAPTURE_MANIFEST_MAX_BYTES;
      });
      const planned = new Map(plan.deletes.map((entry) => [entry.key, entry.reason]));
      const named = namedKeys(rows);
      const remove: ListedObject[] = [];
      for (const object of group.objects) {
        const reason: WorkspaceCaptureSweepReason | undefined =
          planned.get(object.key) ?? (named.has(object.key) ? undefined : "orphan");
        if (!reason) {
          add(report.kept, object.bytes);
        } else if (reason === "orphan" && object.lastModified.getTime() > cutoff) {
          add(report.tooYoung, object.bytes);
        } else {
          add(report.removable[reason], object.bytes);
          remove.push(object);
        }
      }
      if (!options.apply || (plan.clears.length === 0 && remove.length === 0)) return;
      for (const clear of plan.clears) {
        if (
          await dependencies.clearKeys(db, {
            workspaceId: group.workspaceId,
            ...clear,
          })
        ) {
          report.rowsCleared += 1;
        } else {
          report.rowsChanged += 1;
        }
      }
      // Delete only what no row names after the clears, whatever happened meanwhile.
      const stillNamed = namedKeys(await dependencies.listRefs(db, group));
      const targets = remove.filter((object) => !stillNamed.has(object.key));
      for (let index = 0; index < targets.length; index += DELETE_CONCURRENCY) {
        const batch = targets.slice(index, index + DELETE_CONCURRENCY);
        const results = await Promise.allSettled(
          batch.map(async (object) => await dependencies.deleteObject!(object.key)),
        );
        results.forEach((result, position) => {
          if (result.status === "fulfilled") add(report.deleted, batch[position]!.bytes);
          else report.deleteFailures += 1;
        });
      }
    };

    let continuationToken: string | undefined;
    do {
      const page = await listObjects({
        prefix: CAPTURE_PREFIX,
        pageSize: PAGE_SIZE,
        ...(continuationToken ? { continuationToken } : {}),
      });
      for (const object of page.objects) {
        add(report.listed, object.bytes);
        const parsed = parseCaptureObjectKey(object.key);
        if (!parsed) {
          add(report.ignored, object.bytes);
          continue;
        }
        // Listings are in key order, so one session's objects are contiguous.
        if (
          pending &&
          (pending.workspaceId !== parsed.workspaceId || pending.sessionId !== parsed.sessionId)
        ) {
          await settle(pending);
          pending = null;
        }
        pending ??= { ...parsed, objects: [] };
        pending.objects.push(object);
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken);
    if (pending) await settle(pending);
    return report;
  } finally {
    await client.close();
  }
}

function totals(entry: Totals): string {
  return `${entry.objects} object${entry.objects === 1 ? "" : "s"}, ${formatBytes(entry.bytes)}`;
}

export function renderSweep(report: WorkspaceCaptureStorageSweepReport): string[] {
  const removable = Object.values(report.removable).reduce(
    (sum, entry) => ({
      objects: sum.objects + entry.objects,
      bytes: sum.bytes + entry.bytes,
    }),
    empty(),
  );
  const hours = report.minAgeMs / (60 * 60_000);
  return [
    report.apply
      ? "Workspace capture storage sweep (applied)"
      : "Workspace capture storage sweep dry run (nothing was changed or deleted)",
    "",
    `Listed under ${CAPTURE_PREFIX}: ${totals(report.listed)} in ${report.sessions} sessions`,
    `  not a session capture key (ignored): ${totals(report.ignored)}`,
    `Kept (named by a capture row): ${totals(report.kept)}`,
    `Unreachable: ${totals(removable)}`,
    `  tree-index objects (the manifest carries the tree): ${totals(report.removable.tree)}`,
    `  objects of failed captures whose manifest no reader can load: ${totals(report.removable.failed_capture)}`,
    `  named by no row of their session: ${totals(report.removable.orphan)}`,
    `Unnamed but younger than ${Number.isInteger(hours) ? hours : hours.toFixed(2)} hours (kept): ${totals(report.tooYoung)}`,
    `Sessions with objects but no capture rows (reported only): ${report.sessionsWithoutRows.sessions}, ${totals(report.sessionsWithoutRows)}`,
    ...(report.apply
      ? [
          `Rows cleared: ${report.rowsCleared}; rows that changed meanwhile (skipped): ${report.rowsChanged}`,
          `Deleted: ${totals(report.deleted)}; delete failures: ${report.deleteFailures}`,
        ]
      : []),
  ];
}

export function parseArguments(argv: string[]): {
  apply: boolean;
  minAgeMs: number;
} {
  let apply = false;
  let minAgeMs = DEFAULT_MIN_AGE_MS;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--apply") apply = true;
    else if (argument === "--min-age-hours") {
      const hours = Number(argv[index + 1]);
      if (!Number.isFinite(hours) || hours < 1) {
        throw new Error("--min-age-hours needs a number of at least 1");
      }
      minAgeMs = hours * 60 * 60_000;
      index += 1;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return { apply, minAgeMs };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  dependencies: WorkspaceCaptureStorageSweepDependencies = defaultDependencies(),
): Promise<number> {
  const report = await sweep(dependencies, parseArguments(argv));
  for (const line of renderSweep(report)) dependencies.output(line);
  dependencies.output(`OPENGENI_WORKSPACE_CAPTURE_STORAGE_SWEEP=${JSON.stringify(report)}`);
  return report.deleteFailures > 0 ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
