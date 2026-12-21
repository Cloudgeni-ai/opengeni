import { describe, expect, test } from "bun:test";
import {
  computeWorkspaceCaptureLegacyStoragePlan,
  type WorkspaceCaptureStorageRefRow,
} from "../src/index";

function row(
  revision: number,
  state: "available" | "failed",
  keys: Partial<Pick<WorkspaceCaptureStorageRefRow, "manifestKey" | "treeIndexKey" | "blobKeys">>,
): WorkspaceCaptureStorageRefRow {
  return {
    id: `r${revision}`,
    revision,
    state,
    manifestKey: keys.manifestKey ?? null,
    treeIndexKey: keys.treeIndexKey ?? null,
    blobKeys: keys.blobKeys ?? [],
  };
}

/** Manifests named `big:*` are over the reader cap (or gone). */
const plan = (rows: WorkspaceCaptureStorageRefRow[]) =>
  computeWorkspaceCaptureLegacyStoragePlan(rows, (key) => !key.startsWith("big:"));
const flags = (result: ReturnType<typeof plan>) =>
  result.clears.map((clear) => [clear.id, clear.clearTree, clear.clearManifest, clear.clearBlobs]);

describe("computeWorkspaceCaptureLegacyStoragePlan", () => {
  test("plans every tree object and clears its column, keeping manifests and blobs", () => {
    const result = plan([
      row(2, "available", {
        manifestKey: "big:m2",
        treeIndexKey: "t2",
        blobKeys: ["b1", "b2"],
      }),
      row(1, "available", {
        manifestKey: "m1",
        treeIndexKey: "t1",
        blobKeys: ["b1"],
      }),
    ]);
    expect(result.deletes).toEqual([
      { key: "t2", reason: "tree" },
      { key: "t1", reason: "tree" },
    ]);
    expect(flags(result)).toEqual([
      ["r2", true, false, false],
      ["r1", true, false, false],
    ]);
    // An available capture keeps even a manifest over the reader cap (the
    // capture route still serves it through a signed URL).
    expect([...result.keep].sort()).toEqual(["b1", "b2", "big:m2", "m1"]);
  });

  test("an older failed row with an unreadable manifest loses it and its unshared blobs", () => {
    const result = plan([
      row(3, "available", { manifestKey: "m3", blobKeys: ["shared"] }),
      row(2, "failed", {
        manifestKey: "big:m2",
        blobKeys: ["shared", "only-failed"],
      }),
    ]);
    expect(result.deletes).toEqual([
      { key: "big:m2", reason: "failed_capture" },
      { key: "only-failed", reason: "failed_capture" },
    ]);
    expect(result.clears).toEqual([
      {
        id: "r2",
        clearTree: false,
        clearManifest: true,
        clearBlobs: true,
        expected: {
          manifestKey: "big:m2",
          treeIndexKey: null,
          blobKeys: ["shared", "only-failed"],
        },
      },
    ]);
  });

  test("a failed row whose manifest readers can still load is left alone", () => {
    const result = plan([
      row(3, "available", { manifestKey: "m3" }),
      row(2, "failed", { manifestKey: "m2", blobKeys: ["b2"] }),
    ]);
    expect(result.deletes).toEqual([]);
    expect(result.clears).toEqual([]);
  });

  test("the newest failed revision keeps its blobs (the next capture may reuse them)", () => {
    const result = plan([
      row(4, "failed", {
        manifestKey: "big:m4",
        treeIndexKey: "t4",
        blobKeys: ["b4"],
      }),
      row(3, "available", { manifestKey: "m3", blobKeys: ["b3"] }),
    ]);
    expect(result.deletes).toEqual([
      { key: "t4", reason: "tree" },
      { key: "big:m4", reason: "failed_capture" },
    ]);
    expect(flags(result)).toEqual([["r4", true, true, false]]);
    expect(result.keep.has("b4")).toBe(true);
  });

  test("a failed row without keys and an available row without a tree need nothing", () => {
    const result = plan([
      row(2, "available", { manifestKey: "m2", blobKeys: ["b"] }),
      row(1, "failed", {}),
    ]);
    expect(result.deletes).toEqual([]);
    expect(result.clears).toEqual([]);
  });
});
