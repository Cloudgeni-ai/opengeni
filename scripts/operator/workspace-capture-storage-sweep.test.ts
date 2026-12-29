import { describe, expect, test } from "bun:test";
import type { Database, WorkspaceCaptureStorageRefRow } from "@opengeni/db";
import type { ListedObject } from "@opengeni/storage";
import {
  main,
  parseArguments,
  parseCaptureObjectKey,
  sweep,
  type WorkspaceCaptureStorageSweepDependencies,
} from "./workspace-capture-storage-sweep";

const WS = "00000000-0000-4000-8000-00000000000a";
const LIVE = "00000000-0000-4000-8000-000000000011";
const GONE = "00000000-0000-4000-8000-000000000012";
const NOW = Date.parse("2026-12-20T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const BIG = 9 * 1024 * 1024; // over the 8 MiB manifest cap readers parse
const prefix = (session: string) => `workspace-captures/${WS}/${session}`;

function object(key: string, bytes: number, ageMs = 2 * DAY): ListedObject {
  return { key, bytes, lastModified: new Date(NOW - ageMs) };
}

function harness() {
  const p = prefix(LIVE);
  const rows: WorkspaceCaptureStorageRefRow[] = [
    {
      id: "r3",
      revision: 3,
      state: "available",
      manifestKey: `${p}/manifests/t3/c3.json`,
      treeIndexKey: `${p}/trees/t3/c3.json`,
      blobKeys: [`${p}/blobs/c3/${"a".repeat(64)}`],
    },
    {
      id: "r2",
      revision: 2,
      state: "failed",
      manifestKey: `${p}/manifests/t2/c2.json`,
      treeIndexKey: `${p}/trees/t2/c2.json`,
      blobKeys: [`${p}/blobs/c3/${"a".repeat(64)}`, `${p}/blobs/c2/${"b".repeat(64)}`],
    },
  ];
  const store = new Map<string, ListedObject>(
    [
      object(`${p}/blobs/c2/${"b".repeat(64)}`, 70),
      object(`${p}/blobs/c3/${"a".repeat(64)}`, 50),
      object(`${p}/blobs/old/${"c".repeat(64)}`, 9),
      object(`${p}/blobs/new/${"d".repeat(64)}`, 8, 60_000),
      object(`${p}/manifests/t2/c2.json`, BIG),
      object(`${p}/manifests/t3/c3.json`, 500),
      object(`${p}/trees/t2/c2.json`, 30),
      object(`${p}/trees/t3/c3.json`, 40),
      object(`${prefix(GONE)}/manifests/t1/c1.json`, 11),
      object("workspace-captures/not-a-session-key.json", 5),
    ].map((entry) => [entry.key, entry]),
  );
  const cleared: string[] = [];
  const deleted: string[] = [];
  const dependencies: WorkspaceCaptureStorageSweepDependencies = {
    openDatabase: () => ({ db: {} as Database, close: async () => undefined }),
    listObjects: async ({ continuationToken }) => {
      const keys = [...store.keys()].sort();
      const start = continuationToken ? Number(continuationToken) : 0;
      const page = keys.slice(start, start + 4).map((key) => store.get(key)!);
      return {
        objects: page,
        ...(start + 4 < keys.length ? { nextContinuationToken: String(start + 4) } : {}),
      };
    },
    deleteObject: async (key) => {
      deleted.push(key);
      store.delete(key);
    },
    listRefs: async (_db, input) =>
      input.sessionId === LIVE ? rows.map((entry) => ({ ...entry })) : [],
    clearKeys: async (_db, input) => {
      const target = rows.find((entry) => entry.id === input.id)!;
      if (target.treeIndexKey !== input.expected.treeIndexKey) return false;
      if (input.clearTree) target.treeIndexKey = null;
      if (input.clearManifest) target.manifestKey = null;
      if (input.clearBlobs) target.blobKeys = [];
      cleared.push(input.id);
      return true;
    },
    now: () => NOW,
    output: () => undefined,
  };
  return { dependencies, rows, store, cleared, deleted, p };
}

describe("workspace capture storage sweep", () => {
  test("parses only session capture keys", () => {
    expect(parseCaptureObjectKey(`${prefix(LIVE)}/manifests/x.json`)).toEqual({
      workspaceId: WS,
      sessionId: LIVE,
    });
    expect(parseCaptureObjectKey("workspace-captures/x/y/z")).toBeNull();
  });

  test("a dry run classifies everything and changes nothing", async () => {
    const { dependencies, cleared, deleted } = harness();
    const report = await sweep(dependencies, { apply: false, minAgeMs: DAY });
    expect(report.listed).toEqual({ objects: 10, bytes: 723 + BIG });
    expect(report.ignored).toEqual({ objects: 1, bytes: 5 });
    expect(report.kept).toEqual({ objects: 2, bytes: 550 });
    expect(report.removable.tree).toEqual({ objects: 2, bytes: 70 });
    expect(report.removable.failed_capture).toEqual({
      objects: 2,
      bytes: 70 + BIG,
    });
    expect(report.removable.orphan).toEqual({ objects: 1, bytes: 9 });
    expect(report.tooYoung).toEqual({ objects: 1, bytes: 8 });
    expect(report.sessionsWithoutRows).toEqual({
      objects: 1,
      bytes: 11,
      sessions: 1,
    });
    expect(cleared).toEqual([]);
    expect(deleted).toEqual([]);
  });

  test("apply clears rows first and deletes only keys no row names afterwards", async () => {
    const { dependencies, rows, store, deleted, p } = harness();
    const report = await sweep(dependencies, { apply: true, minAgeMs: DAY });
    expect(report.rowsCleared).toBe(2);
    expect(report.deleted).toEqual({ objects: 5, bytes: 149 + BIG });
    expect(deleted.sort()).toEqual(
      [
        `${p}/blobs/c2/${"b".repeat(64)}`,
        `${p}/blobs/old/${"c".repeat(64)}`,
        `${p}/manifests/t2/c2.json`,
        `${p}/trees/t2/c2.json`,
        `${p}/trees/t3/c3.json`,
      ].sort(),
    );
    // Everything the available capture names is still there, and named.
    expect(store.has(`${p}/manifests/t3/c3.json`)).toBe(true);
    expect(store.has(`${p}/blobs/c3/${"a".repeat(64)}`)).toBe(true);
    expect(rows[0]).toMatchObject({
      manifestKey: `${p}/manifests/t3/c3.json`,
      treeIndexKey: null,
    });
    expect(rows[1]).toMatchObject({
      manifestKey: null,
      treeIndexKey: null,
      blobKeys: [],
    });
    // A young unnamed object and a session without rows are untouched.
    expect(store.has(`${p}/blobs/new/${"d".repeat(64)}`)).toBe(true);
    expect(store.has(`${prefix(GONE)}/manifests/t1/c1.json`)).toBe(true);
  });

  test("a row that changed after planning keeps every key it still names", async () => {
    const { dependencies, rows, store, p } = harness();
    const listRefs = dependencies.listRefs;
    let reads = 0;
    dependencies.listRefs = async (db, input) => {
      const result = await listRefs(db, input);
      reads += 1;
      // Between planning and clearing, a concurrent writer re-points the failed row.
      if (reads === 1) rows[1]!.treeIndexKey = `${p}/trees/t2/c2-rewritten.json`;
      return result;
    };
    const report = await sweep(dependencies, { apply: true, minAgeMs: DAY });
    expect(report.rowsChanged).toBe(1);
    expect(store.has(`${p}/manifests/t2/c2.json`)).toBe(true);
    expect(store.has(`${p}/blobs/c2/${"b".repeat(64)}`)).toBe(true);
  });

  test("arguments", () => {
    expect(parseArguments([])).toEqual({ apply: false, minAgeMs: DAY });
    expect(parseArguments(["--apply", "--min-age-hours", "48"])).toEqual({
      apply: true,
      minAgeMs: 2 * DAY,
    });
    expect(() => parseArguments(["--min-age-hours", "0"])).toThrow();
    expect(() => parseArguments(["--delete-everything"])).toThrow();
  });

  test("main prints a machine-readable report", async () => {
    const { dependencies } = harness();
    const lines: string[] = [];
    dependencies.output = (line) => lines.push(line);
    expect(await main([], dependencies)).toBe(0);
    expect(lines[0]).toContain("dry run");
    expect(lines.at(-1)).toStartWith("OPENGENI_WORKSPACE_CAPTURE_STORAGE_SWEEP=");
  });
});
