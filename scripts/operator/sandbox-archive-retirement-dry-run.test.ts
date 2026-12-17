import { describe, expect, test } from "bun:test";
import type { Database, SandboxArchiveDryRun, SandboxArchiveListedObject } from "@opengeni/db";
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
  const unreferenced = new Map([
    [older, { sandboxGroupId: LIVE, groupHasLease: true }],
    [orphanA, { sandboxGroupId: FORGOTTEN, groupHasLease: false }],
    [orphanB, { sandboxGroupId: FORGOTTEN, groupHasLease: false }],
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
      const found = input.objects.flatMap((entry) => {
        const match = unreferenced.get(entry.key);
        return match ? [{ key: entry.key, bytes: entry.bytes, ...match }] : [];
      });
      return {
        observation: {
          listed: input.objects.length,
          ignored: 0,
          tooYoung: 0,
          referenced: input.objects.length - found.length,
          busy: 0,
          quarantined: found.length,
          refreshed: 0,
          released: 0,
          referencedWhileDeleting: 0,
        },
        unreferenced: found,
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
        olderRevisions: { objects: 1, bytes: 200 },
        noLeaseRow: { objects: 2, bytes: 1200 },
      },
      groups: { listed: 3, fullyUnreferenced: 1 },
    });
    expect(run.closed()).toBe(true);
  });

  test("prints a readable report and one machine-readable line", async () => {
    const run = harness();
    expect(await main(run.deps)).toBe(0);
    expect(run.lines[0]).toContain("nothing was recorded or deleted");
    expect(run.lines).toContain("Kept: 2 objects, 1.7 KiB");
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
