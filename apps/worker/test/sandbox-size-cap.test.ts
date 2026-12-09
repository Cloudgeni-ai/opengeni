import { expect, test } from "bun:test";
import type { Database } from "@opengeni/db";
import { sandboxSizeWithinOrganizationCap } from "../src/sandbox-resume";

const db = {} as Database;
const settings = { computeLargeMemoryMib: 16_384, computeLargeMaxPerOrganization: 2 };
const ids = { accountId: "account", backend: "compute" as const, sandboxSize: "large" as const };

test("a new large box stays large only while its organization is under the large-box cap", async () => {
  const counted: unknown[] = [];
  const running = (boxes: number | Error) => async (_db: Database, input: unknown) => {
    counted.push(input);
    if (boxes instanceof Error) throw boxes;
    return boxes;
  };
  expect(await sandboxSizeWithinOrganizationCap(db, settings, ids, running(1))).toBe("large");
  expect(counted).toEqual([{ accountId: "account" }]);
  // At the cap, or when the count cannot be read, the box is standard; never an error.
  expect(await sandboxSizeWithinOrganizationCap(db, settings, ids, running(2))).toBeUndefined();
  expect(
    await sandboxSizeWithinOrganizationCap(db, settings, ids, running(new Error("read"))),
  ).toBeUndefined();
  // A cap of 0 gives no organization a large box, without reading anything.
  counted.length = 0;
  expect(
    await sandboxSizeWithinOrganizationCap(
      db,
      { ...settings, computeLargeMaxPerOrganization: 0 },
      ids,
      running(0),
    ),
  ).toBeUndefined();
  // A standard request, another backend, or a deployment without the large
  // size reads nothing and is unchanged.
  for (const [cfg, box] of [
    [settings, { ...ids, sandboxSize: undefined }],
    [settings, { ...ids, backend: "modal" as const }],
    [{ ...settings, computeLargeMemoryMib: undefined }, ids],
  ] as const) {
    expect(await sandboxSizeWithinOrganizationCap(db, cfg, box, running(0))).toBe(box.sandboxSize);
  }
  expect(counted).toEqual([]);
});
