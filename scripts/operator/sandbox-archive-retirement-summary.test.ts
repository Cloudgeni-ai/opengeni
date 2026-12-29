import { describe, expect, test } from "bun:test";
import type { Database, SandboxArchiveRetirementSummary } from "@opengeni/db";
import { formatBytes } from "./format-bytes";
import {
  main,
  summaryInput,
  type SandboxArchiveRetirementSummaryDependencies,
} from "./sandbox-archive-retirement-summary";

const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60_000;

const summary: SandboxArchiveRetirementSummary = {
  states: {
    quarantined: { objects: 3, bytes: 3 * GIB },
    deleted: { objects: 1, bytes: GIB },
  },
  deletableNow: { objects: 2, bytes: 2 * GIB },
  byAge: [
    { age: "under 1 day", objects: 1, bytes: GIB },
    { age: "7 to 30 days", objects: 2, bytes: 2 * GIB },
  ],
  topGroups: [
    {
      accountId: "00000000-0000-4000-8000-000000000001",
      workspaceId: "00000000-0000-4000-8000-000000000002",
      sandboxGroupId: "00000000-0000-4000-8000-000000000003",
      objects: 3,
      bytes: 3 * GIB,
    },
  ],
};

function dependencies(lines: string[], requested: unknown[] = []) {
  let closed = false;
  const deps: SandboxArchiveRetirementSummaryDependencies = {
    openDatabase: () => ({
      db: {} as Database,
      close: async () => {
        closed = true;
      },
    }),
    summarize: async (_db, input) => {
      requested.push(input);
      return summary;
    },
    quarantineMs: () => 7 * DAY,
    output: (line) => lines.push(line),
  };
  return { deps, closed: () => closed };
}

describe("sandbox archive retirement summary", () => {
  test("prints totals, what enforce would delete now, ages and top groups", async () => {
    const lines: string[] = [];
    const requested: unknown[] = [];
    const fake = dependencies(lines, requested);
    expect(await main({}, fake.deps)).toBe(0);
    expect(requested).toEqual([{ quarantineMs: 7 * DAY, topGroups: 20 }]);
    const text = lines.join("\n");
    expect(text).toContain("quarantined    3 objects, 3.0 GiB");
    expect(text).toContain("Deletable now (unreferenced for at least 7 days): 2 objects, 2.0 GiB");
    expect(text).toContain("7 to 30 days     2 objects, 2.0 GiB");
    expect(text).toContain(
      "00000000-0000-4000-8000-000000000001/00000000-0000-4000-8000-000000000002/00000000-0000-4000-8000-000000000003  3 objects, 3.0 GiB",
    );
    const json = lines.at(-1)!;
    expect(json.startsWith("OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY=")).toBe(true);
    expect(JSON.parse(json.slice(json.indexOf("=") + 1))).toMatchObject({
      quarantineMs: 7 * DAY,
      deletableNow: { objects: 2 },
    });
    expect(fake.closed()).toBe(true);
  });

  test("the quarantine and group count can be overridden and are validated", () => {
    expect(
      summaryInput(
        {
          OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_QUARANTINE_MS: String(DAY),
          OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_TOP_GROUPS: "5",
        },
        () => 7 * DAY,
      ),
    ).toEqual({ quarantineMs: DAY, topGroups: 5 });
    expect(() =>
      summaryInput({ OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_QUARANTINE_MS: "-1" }, () => 0),
    ).toThrow();
    expect(() =>
      summaryInput({ OPENGENI_SANDBOX_ARCHIVE_RETIREMENT_SUMMARY_TOP_GROUPS: "501" }, () => 0),
    ).toThrow();
  });

  test("bytes are shown in binary units", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(282 * GIB)).toBe("282.0 GiB");
  });
});
