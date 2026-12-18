import { dbSearchPath, getSettings } from "@opengeni/config";
import { parseWorkspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  createDb,
  dryRunSandboxArchiveObjects,
  sandboxArchiveRetirementDryRunAvailable,
  sandboxArchiveUnreferencedCauses,
  type Database,
  type SandboxArchiveListedObject,
  type SandboxArchiveObservation,
  type SandboxArchiveUnreferencedCause,
} from "@opengeni/db";
import { createObjectStorage, type ObjectStorage } from "@opengeni/storage";
import { formatBytes } from "./format-bytes";

/**
 * What workspace archive retirement would keep and retire if it ran now
 * (docs/workspace-archive-storage.md "Retiring unreferenced archives"),
 * without recording or deleting anything.
 *
 *   bun run operator:sandbox-archive-retirement-dry-run
 *
 * Lists `sandbox-archives/v1/` once and classifies every page with the same
 * definer the sandbox reaper uses, in a transaction that is always rolled
 * back. The API image ships it: run it from /app with the deployment's object
 * storage and database settings (an API pod has them, and the migration Job's
 * environment adds the owner connection). It connects as
 * OPENGENI_MIGRATIONS_DATABASE_URL when that is set, which may always call
 * the definer, and otherwise as the runtime, once a migration grants it the
 * retirement routines. It works whatever OPENGENI_SANDBOX_ARCHIVE_RETIREMENT
 * is set to. The minimum age is the deployment's
 * OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_MIN_AGE_MS.
 *
 * Unreferenced archives are broken down by why nothing names their sandbox
 * group (superseded revisions of a group with a lease row; deleted chats;
 * chats that are all archived; a chat restored after its sandbox was
 * forgotten; nothing at all), so an operator can see what retirement would
 * remove before enabling it.
 */

const SANDBOX_ARCHIVE_PREFIX = "sandbox-archives/v1/";
const PAGE_SIZE = 1000;

type Totals = { objects: number; bytes: number };
type GroupTotals = Totals & { groups: number };
type NoLeaseRowCause = Exclude<SandboxArchiveUnreferencedCause, "superseded">;
const NO_LEASE_ROW_CAUSES = sandboxArchiveUnreferencedCauses.filter(
  (cause): cause is NoLeaseRowCause => cause !== "superseded",
);

export type SandboxArchiveRetirementDryRunReport = {
  minAgeMs: number;
  listed: Totals;
  /** Not a canonical archive key; never retired. */
  ignored: Totals;
  kept: Totals;
  /** Why archive keys are kept (objects). */
  keptBecause: { tooYoung: number; referenced: number; busy: number; foreign: number };
  /** What retirement would quarantine now and enforce would delete after the quarantine. */
  unreferenced: Totals & {
    /** Superseded revisions of groups that still have a lease row. */
    olderRevisions: GroupTotals;
    /** Archives of groups with no lease row (forgotten or deleted sandboxes). */
    noLeaseRow: GroupTotals;
    /** The groups with no lease row, by why nothing names them. */
    noLeaseRowByCause: Record<NoLeaseRowCause, GroupTotals>;
  };
  /** Sandbox groups with at least one canonical archive, and those whose every archive would retire. */
  groups: { listed: number; fullyUnreferenced: number };
  /** Keys already in the quarantine ledger (preview or enforce ran before). */
  alreadyQuarantined: number;
};

export type SandboxArchiveRetirementDryRunDependencies = {
  openDatabase: () => { db: Database; close: () => Promise<void> };
  listObjects: NonNullable<ObjectStorage["listObjects"]> | null;
  available: typeof sandboxArchiveRetirementDryRunAvailable;
  dryRun: typeof dryRunSandboxArchiveObjects;
  minAgeMs: () => number;
  output: (line: string) => void;
};

function defaultDependencies(): SandboxArchiveRetirementDryRunDependencies {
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
    available: sandboxArchiveRetirementDryRunAvailable,
    dryRun: dryRunSandboxArchiveObjects,
    minAgeMs: () => settings.sandboxArchiveRetirementMinAgeMs,
    output: (line) => console.log(line),
  };
}

const empty = (): Totals => ({ objects: 0, bytes: 0 });
const emptyGroups = (): GroupTotals => ({ objects: 0, bytes: 0, groups: 0 });
const add = (into: Totals, bytes: number) => {
  into.objects += 1;
  into.bytes += bytes;
};

export async function dryRun(
  dependencies: SandboxArchiveRetirementDryRunDependencies,
): Promise<SandboxArchiveRetirementDryRunReport> {
  const listObjects = dependencies.listObjects;
  if (!listObjects) {
    throw new Error("The configured object storage cannot list objects");
  }
  const minAgeMs = dependencies.minAgeMs();
  const client = dependencies.openDatabase();
  try {
    if (!(await dependencies.available(client.db))) {
      throw new Error(
        "This database connection cannot run the dry run: it needs EXECUTE on opengeni_private.observe_sandbox_archive_objects_v1. Set OPENGENI_MIGRATIONS_DATABASE_URL to the database owner (migration) connection, which has it; the runtime has it once the retirement routines are granted",
      );
    }
    const report: SandboxArchiveRetirementDryRunReport = {
      minAgeMs,
      listed: empty(),
      ignored: empty(),
      kept: empty(),
      keptBecause: { tooYoung: 0, referenced: 0, busy: 0, foreign: 0 },
      unreferenced: {
        ...empty(),
        olderRevisions: emptyGroups(),
        noLeaseRow: emptyGroups(),
        noLeaseRowByCause: Object.fromEntries(
          NO_LEASE_ROW_CAUSES.map((cause) => [cause, emptyGroups()]),
        ) as Record<NoLeaseRowCause, GroupTotals>,
      },
      groups: { listed: 0, fullyUnreferenced: 0 },
      alreadyQuarantined: 0,
    };
    const canonicalByGroup = new Map<string, number>();
    const unreferencedByGroup = new Map<
      string,
      { objects: number; cause: SandboxArchiveUnreferencedCause }
    >();
    let canonicalBytes = 0;
    let continuationToken: string | undefined;
    do {
      const page = await listObjects({
        prefix: SANDBOX_ARCHIVE_PREFIX,
        pageSize: PAGE_SIZE,
        ...(continuationToken ? { continuationToken } : {}),
      });
      const byWorkspace = new Map<
        string,
        { accountId: string; workspaceId: string; objects: SandboxArchiveListedObject[] }
      >();
      for (const object of page.objects) {
        add(report.listed, object.bytes);
        const parsed = parseWorkspaceArchiveObjectKey(object.key);
        if (!parsed) {
          add(report.ignored, object.bytes);
          continue;
        }
        const group = `${parsed.accountId}/${parsed.workspaceId}/${parsed.sandboxGroupId}`;
        canonicalByGroup.set(group, (canonicalByGroup.get(group) ?? 0) + 1);
        canonicalBytes += object.bytes;
        const scope = `${parsed.accountId}/${parsed.workspaceId}`;
        const entry = byWorkspace.get(scope) ?? {
          accountId: parsed.accountId,
          workspaceId: parsed.workspaceId,
          objects: [],
        };
        entry.objects.push(object);
        byWorkspace.set(scope, entry);
      }
      for (const entry of byWorkspace.values()) {
        const result = await dependencies.dryRun(client.db, { ...entry, minAgeMs });
        countKept(report, result.observation);
        report.alreadyQuarantined += result.observation.refreshed;
        for (const found of result.observation.unreferencedGroups) {
          const group = `${entry.accountId}/${entry.workspaceId}/${found.sandboxGroupId}`;
          const seen = unreferencedByGroup.get(group);
          const isNew = !seen;
          // A group's archives may span pages; its cause is the same on each.
          unreferencedByGroup.set(group, {
            objects: (seen?.objects ?? 0) + found.objects,
            cause: found.cause,
          });
          const targets: GroupTotals[] =
            found.cause === "superseded"
              ? [report.unreferenced.olderRevisions]
              : [
                  report.unreferenced.noLeaseRow,
                  report.unreferenced.noLeaseRowByCause[found.cause],
                ];
          for (const target of [report.unreferenced, ...targets] as Array<Totals | GroupTotals>) {
            target.objects += found.objects;
            target.bytes += found.bytes;
            if (isNew && "groups" in target) target.groups += 1;
          }
        }
      }
      continuationToken = page.nextContinuationToken;
    } while (continuationToken);

    report.kept = {
      objects: report.listed.objects - report.ignored.objects - report.unreferenced.objects,
      bytes: canonicalBytes - report.unreferenced.bytes,
    };
    report.groups.listed = canonicalByGroup.size;
    for (const [group, found] of unreferencedByGroup) {
      if (canonicalByGroup.get(group) === found.objects) report.groups.fullyUnreferenced += 1;
    }
    return report;
  } finally {
    await client.close();
  }
}

function countKept(
  report: SandboxArchiveRetirementDryRunReport,
  observation: SandboxArchiveObservation,
) {
  report.keptBecause.tooYoung += observation.tooYoung;
  report.keptBecause.referenced += observation.referenced;
  report.keptBecause.busy += observation.busy;
  // The definer ignores keys of an account this database does not have; the
  // keys sent were all canonical keys of this workspace.
  report.keptBecause.foreign += observation.ignored;
}

function totals(entry: Totals | GroupTotals): string {
  const objects = `${entry.objects} object${entry.objects === 1 ? "" : "s"}, ${formatBytes(entry.bytes)}`;
  return "groups" in entry
    ? `${objects} in ${entry.groups} group${entry.groups === 1 ? "" : "s"}`
    : objects;
}

const CAUSE_LABELS: Record<NoLeaseRowCause, string> = {
  deleted_chat: "their chats were deleted",
  archived_chat: "every chat naming them is archived (a restored chat starts a new sandbox)",
  live_chat: "a chat naming them is not archived (restored after its sandbox was forgotten)",
  no_chat: "no chat names them (deleted before deletions were recorded)",
};

export function renderDryRun(report: SandboxArchiveRetirementDryRunReport): string[] {
  const hours = report.minAgeMs / (60 * 60_000);
  return [
    "Workspace archive retirement dry run (nothing was recorded or deleted)",
    "",
    `Listed under ${SANDBOX_ARCHIVE_PREFIX}: ${totals(report.listed)}`,
    `  not an archive key (ignored): ${totals(report.ignored)}`,
    `Kept: ${totals(report.kept)}`,
    `  referenced (CURRENT, PREVIOUS, recovery, envelope or portable copy): ${report.keptBecause.referenced}`,
    `  in a busy group: ${report.keptBecause.busy}`,
    `  younger than ${Number.isInteger(hours) ? hours : hours.toFixed(2)} hours: ${report.keptBecause.tooYoung}`,
    `  of an account this database does not have: ${report.keptBecause.foreign}`,
    `Unreferenced (would be quarantined now, deleted by enforce after the quarantine): ${totals(report.unreferenced)}`,
    `  older revisions of groups with a lease row: ${totals(report.unreferenced.olderRevisions)}`,
    `  groups with no lease row: ${totals(report.unreferenced.noLeaseRow)}`,
    ...NO_LEASE_ROW_CAUSES.map(
      (cause) =>
        `    ${CAUSE_LABELS[cause]}: ${totals(report.unreferenced.noLeaseRowByCause[cause])}`,
    ),
    `  already quarantined: ${report.alreadyQuarantined}`,
    `Sandbox groups with archives: ${report.groups.listed}, of which every archive is unreferenced: ${report.groups.fullyUnreferenced}`,
  ];
}

export async function main(
  dependencies: SandboxArchiveRetirementDryRunDependencies = defaultDependencies(),
): Promise<number> {
  const report = await dryRun(dependencies);
  for (const line of renderDryRun(report)) dependencies.output(line);
  dependencies.output(`OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_DRY_RUN=${JSON.stringify(report)}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
