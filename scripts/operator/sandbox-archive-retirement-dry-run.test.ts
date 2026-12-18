import { describe, expect, test } from "bun:test";
import type {
  Database,
  SandboxArchiveDryRun,
  SandboxArchiveListedObject,
  SandboxArchiveUnreferencedCause,
} from "@opengeni/db";
import {
  dryRun,
  main,
  type SandboxArchiveRetirementDryRunDependencies,
} from "./sandbox-archive-retirement-dry-run";

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const WORKSPACE_A = "00000000-0000-4000-8000-00000000000a";
const WORKSPACE_B = "00000000-0000-4000-8000-00000000000b";
const LIVE = "00000000-0000-4000-8000-000000000011";
const FORGOTTEN = "00000000-0000-4000-8000-000000000012";
const OTHER = "00000000-0000-4000-8000-000000000013";
const DAY = 24 * 60 * 60_000;

let revision = 0;
function key(workspace: string, group: string): string {
  revision += 1;
  const sha = revision.toString(16).padStart(64, "0");
  return `sandbox-archives/v1/${ACCOUNT}/${workspace}/${group}/wa1:${String(Date.now()).padStart(13, "0")}:${sha}.tar`;
}

function object(objectKey: string, bytes: number): SandboxArchiveListedObject {
  return { key: objectKey, bytes, lastModified: new Date(Date.now() - 2 * DAY) };
}

function harness(options: { available?: boolean } = {}) {
  const current = key(WORKSPACE_A, LIVE);
  const older = key(WORKSPACE_A, LIVE);
  const orphanA = key(WORKSPACE_A, FORGOTTEN);
  const orphanB = key(WORKSPACE_A, FORGOTTEN);
  const otherCurrent = key(WORKSPACE_B, OTHER);
  const pages = [
    {
      objects: [object(current, 100), object(older, 200), object("sandbox-archives/v1/README", 7)],
      nextContinuationToken: "next",
    },
    { objects: [object(orphanA, 400), object(orphanB, 800), object(otherCurrent, 1600)] },
  ];
  const unreferenced = new Map<
    string,
    { sandboxGroupId: string; cause: SandboxArchiveUnreferencedCause }
  >([
    [older, { sandboxGroupId: LIVE, cause: "superseded" }],
    [orphanA, { sandboxGroupId: FORGOTTEN, cause: "deleted_chat" }],
    [orphanB, { sandboxGroupId: FORGOTTEN, cause: "deleted_chat" }],
  ]);
  const listings: unknown[] = [];
  const calls: Array<{ workspaceId: string; keys: string[]; minAgeMs: number }> = [];
  const lines: string[] = [];
  let closed = false;
  const deps: SandboxArchiveRetirementDryRunDependencies = {
    openDatabase: () => ({
      db: {} as Database,
      close: async () => {
        closed = true;
      },
    }),
    listObjects: async (args) => {
      listings.push(args);
      return pages[args.continuationToken === "next" ? 1 : 0]!;
    },
    available: async () => options.available ?? true,
    dryRun: async (_db, input): Promise<SandboxArchiveDryRun> => {
      calls.push({
        workspaceId: input.workspaceId,
        keys: input.objects.map((entry) => entry.key),
        minAgeMs: input.minAgeMs,
      });
      const groups = new Map<
        string,
        {
          sandboxGroupId: string;
          objects: number;
          bytes: number;
          cause: SandboxArchiveUnreferencedCause;
        }
      >();
      let found = 0;
      for (const entry of input.objects) {
        const match = unreferenced.get(entry.key);
        if (!match) continue;
        found += 1;
        const group = groups.get(match.sandboxGroupId) ?? { ...match, objects: 0, bytes: 0 };
        group.objects += 1;
        group.bytes += entry.bytes;
        groups.set(match.sandboxGroupId, group);
      }
      const unreferencedBytes = [...groups.values()].reduce((sum, group) => sum + group.bytes, 0);
      return {
        observation: {
          listed: input.objects.length,
          ignored: 0,
          tooYoung: 0,
          referenced: input.objects.length - found,
          busy: 0,
          quarantined: found,
          refreshed: 0,
          released: 0,
          referencedWhileDeleting: 0,
          tooYoungBytes: 0,
          referencedBytes:
            input.objects.reduce((sum, entry) => sum + entry.bytes, 0) - unreferencedBytes,
          busyBytes: 0,
          foreignBytes: 0,
          unreferencedBytes,
          unreferencedGroups: [...groups.values()],
        },
      };
    },
    minAgeMs: () => DAY,
    output: (line) => lines.push(line),
  };
  return { deps, listings, calls, lines, closed: () => closed };
}

describe("sandbox archive retirement dry run", () => {
  test("lists the prefix once and totals what would be kept and retired", async () => {
    const run = harness();
    const report = await dryRun(run.deps);
    expect(run.listings).toEqual([
      { prefix: "sandbox-archives/v1/", pageSize: 1000 },
      { prefix: "sandbox-archives/v1/", pageSize: 1000, continuationToken: "next" },
    ]);
    // One classification per page and workspace, non-archive keys never sent.
    expect(run.calls.map((call) => [call.workspaceId, call.keys.length, call.minAgeMs])).toEqual([
      [WORKSPACE_A, 2, DAY],
      [WORKSPACE_A, 2, DAY],
      [WORKSPACE_B, 1, DAY],
    ]);
    expect(report).toMatchObject({
      listed: { objects: 6, bytes: 3107 },
      ignored: { objects: 1, bytes: 7 },
      kept: { objects: 2, bytes: 1700 },
      keptBecause: { referenced: 2, busy: 0, tooYoung: 0, foreign: 0 },
      unreferenced: {
        objects: 3,
        bytes: 1400,
        olderRevisions: { objects: 1, bytes: 200, groups: 1 },
        noLeaseRow: { objects: 2, bytes: 1200, groups: 1 },
        noLeaseRowByCause: {
          deleted_chat: { objects: 2, bytes: 1200, groups: 1 },
          archived_chat: { objects: 0, bytes: 0, groups: 0 },
          live_chat: { objects: 0, bytes: 0, groups: 0 },
          no_chat: { objects: 0, bytes: 0, groups: 0 },
        },
      },
      groups: { listed: 3, fullyUnreferenced: 1 },
    });
    expect(run.closed()).toBe(true);
  });

  test("a group whose archives span pages is counted once", async () => {
    const run = harness();
    const spanning = key(WORKSPACE_A, FORGOTTEN);
    const listObjects = run.deps.listObjects!;
    const report = await dryRun({
      ...run.deps,
      listObjects: async (args) => {
        const page = await listObjects(args);
        return args.continuationToken
          ? page
          : { ...page, objects: [...page.objects, object(spanning, 50)] };
      },
      dryRun: async (db, input) => {
        const result = await run.deps.dryRun(db, input);
        if (!input.objects.some((entry) => entry.key === spanning)) return result;
        const observation = result.observation;
        observation.referenced -= 1;
        observation.referencedBytes -= 50;
        observation.quarantined += 1;
        observation.unreferencedBytes += 50;
        observation.unreferencedGroups.push({
          sandboxGroupId: FORGOTTEN,
          objects: 1,
          bytes: 50,
          cause: "deleted_chat",
        });
        return result;
      },
    });
    expect(report.unreferenced.noLeaseRowByCause.deleted_chat).toEqual({
      objects: 3,
      bytes: 1250,
      groups: 1,
    });
    expect(report.groups).toEqual({ listed: 3, fullyUnreferenced: 1 });
  });

  test("prints a readable report and one machine-readable line", async () => {
    const run = harness();
    expect(await main(run.deps)).toBe(0);
    expect(run.lines[0]).toContain("nothing was recorded or deleted");
    expect(run.lines).toContain("Kept: 2 objects, 1.7 KiB");
    expect(run.lines).toContain("    their chats were deleted: 2 objects, 1.2 KiB in 1 group");
    const json = run.lines.at(-1)!;
    expect(json.startsWith("OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_DRY_RUN=")).toBe(true);
    expect(JSON.parse(json.slice(json.indexOf("=") + 1)).unreferenced.bytes).toBe(1400);
  });

  test("refuses a connection that cannot classify, and storage that cannot list", async () => {
    const unavailable = harness({ available: false });
    await expect(dryRun(unavailable.deps)).rejects.toThrow("cannot run the dry run");
    expect(unavailable.listings).toEqual([]);
    expect(unavailable.closed()).toBe(true);
    const unlisted = harness();
    await expect(dryRun({ ...unlisted.deps, listObjects: null })).rejects.toThrow(
      "cannot list objects",
    );
  });
});
