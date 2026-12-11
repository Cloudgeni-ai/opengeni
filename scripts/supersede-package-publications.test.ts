import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./publishable-workspaces";
import {
  type ListedPublicationRun,
  olderWaitingRuns,
  onlyWaitingForPackageRelease,
  supersedePublications,
  supersedingRun,
} from "./supersede-package-publications";

const run = (
  runNumber: number,
  status: string,
  extra: Partial<ListedPublicationRun> = {},
): ListedPublicationRun => ({
  id: 1_000 + runNumber,
  run_number: runNumber,
  status,
  head_sha: `${runNumber}`.padStart(40, "a"),
  created_at: "2026-12-11T07:00:00Z",
  run_attempt: 1,
  run_started_at: "2026-12-11T07:00:00Z",
  ...extra,
});

const current = { id: 1_090, runNumber: 90 };

type RunState = {
  pending: string[];
  jobs: { status: string }[];
  fails?: boolean;
};

function fakeApi(runs: ListedPublicationRun[], states: Record<number, RunState>) {
  const calls: string[] = [];
  const api = async (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.startsWith("actions/workflows/publish-packages.yml/runs?")) {
      const status = /status=(\w+)/.exec(path)?.[1];
      return { workflow_runs: runs.filter((r) => !status || r.status === status) };
    }
    const id = Number(/actions\/runs\/(\d+)/.exec(path)?.[1]);
    const state = states[id];
    if (path.endsWith("/cancel")) return null;
    if (!state || state.fails) throw new Error(`GET ${path}: 502`);
    if (path.endsWith("/pending_deployments")) {
      return state.pending.map((name) => ({ environment: { name } }));
    }
    return { total_count: state.jobs.length, jobs: state.jobs };
  };
  return { api, calls };
}

const parked: RunState = {
  pending: ["package-release"],
  jobs: [{ status: "completed" }, { status: "waiting" }],
};

describe("superseding stale npm publications", () => {
  test("a newer unfinished run supersedes this one; finished or older runs do not", () => {
    const runs = [
      run(85, "completed"),
      run(89, "waiting"),
      run(90, "in_progress"),
      run(91, "completed"),
    ];
    expect(supersedingRun(runs, current)).toBeUndefined();
    expect(
      supersedingRun([...runs, run(92, "queued"), run(93, "waiting")], current)?.run_number,
    ).toBe(93);
  });

  test("only earlier runs parked on approval are candidates", () => {
    const runs = [
      run(84, "waiting"),
      run(85, "in_progress"),
      run(88, "queued"),
      run(90, "waiting"),
      run(92, "waiting"),
    ];
    expect(olderWaitingRuns(runs, current).map((r) => r.run_number)).toEqual([84]);
  });

  test("a run is cancellable only while package-release approval is all it waits for", () => {
    expect(
      onlyWaitingForPackageRelease({ pendingEnvironments: ["package-release"], activeJobs: 0 }),
    ).toBe(true);
    expect(
      onlyWaitingForPackageRelease({ pendingEnvironments: ["package-release"], activeJobs: 1 }),
    ).toBe(false);
    expect(onlyWaitingForPackageRelease({ pendingEnvironments: [], activeJobs: 0 })).toBe(false);
    expect(
      onlyWaitingForPackageRelease({
        pendingEnvironments: ["package-release", "public-release"],
        activeJobs: 0,
      }),
    ).toBe(false);
    expect(
      onlyWaitingForPackageRelease({
        pendingEnvironments: ["package-release"],
        activeJobs: 0,
        unreadable: true,
      }),
    ).toBe(false);
  });

  test("cancels older parked runs and never one that is publishing or unreadable", async () => {
    const runs = [
      run(80, "waiting"),
      run(83, "waiting"),
      run(84, "waiting"),
      run(85, "in_progress"),
      run(86, "waiting"),
      run(90, "in_progress"),
    ];
    const { api, calls } = fakeApi(runs, {
      1080: parked,
      // Approved a moment ago: its publish job is running, not waiting.
      1083: { pending: [], jobs: [{ status: "completed" }, { status: "in_progress" }] },
      1084: { ...parked, fails: true },
      1085: { pending: [], jobs: [{ status: "in_progress" }] },
      1086: parked,
    });
    const logs: string[] = [];
    const result = await supersedePublications(api, current, (message) => logs.push(message));
    expect(result.superseded).toBeUndefined();
    expect(result.cancelled).toEqual([1080, 1086]);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST actions/runs/1080/cancel",
      "POST actions/runs/1086/cancel",
    ]);
    expect(
      logs.some((line) => line.includes("Run #83 (1083) is not only waiting for approval; kept")),
    ).toBe(true);
    expect(calls).toContain(
      "GET actions/workflows/publish-packages.yml/runs?branch=main&event=workflow_dispatch&status=waiting&per_page=100&page=1",
    );
  });

  test("reports a newer run without cancelling it", async () => {
    const { api, calls } = fakeApi([run(90, "in_progress"), run(91, "waiting")], { 1091: parked });
    const result = await supersedePublications(api, current, () => {});
    expect(result.superseded?.run_number).toBe(91);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
  });

  test("the workflow supersedes before approval in its own group and keeps every gate", () => {
    const source = readFileSync(join(repoRoot, ".github/workflows/publish-packages.yml"), "utf8");
    const workflow = Bun.YAML.parse(source) as {
      concurrency?: unknown;
      jobs: Record<
        string,
        {
          needs?: string;
          if?: string;
          environment?: string;
          concurrency?: { group: string; "cancel-in-progress": boolean };
          permissions?: Record<string, string>;
        }
      >;
    };
    // A per-source workflow group let runs for different sources pile up, and
    // would hold a same-source run before it could supersede anything.
    expect(workflow.concurrency).toBeUndefined();
    const { supersede, publish } = workflow.jobs;
    expect(supersede?.environment).toBeUndefined();
    expect(supersede?.permissions).toEqual({
      contents: "read",
      actions: "write",
      deployments: "read",
    });
    expect(publish?.needs).toBe("supersede");
    expect(publish?.if).toContain("needs.supersede.outputs.superseded != 'true'");
    expect(publish?.environment).toBe("package-release");
    expect(publish?.concurrency).toEqual({
      group: "publish-packages",
      "cancel-in-progress": false,
    });
    expect(source).toContain("run: bun scripts/supersede-package-publications.ts");
    // Sources from before the latest guard are refused, after approval and
    // before any publish, when they would move npm latest back.
    const legacyGuard = source.indexOf(
      "Refuse to move npm latest back for a source without the latest guard",
    );
    expect(legacyGuard).toBeGreaterThan(source.indexOf("Plan exact package publication"));
    expect(legacyGuard).toBeLessThan(source.indexOf("Publish unpublished package versions"));
    // Other publishers keep their own groups, so manual canary publishes are never cancelled.
    for (const [file, group] of [
      ["publish-canary.yml", "publish-canary"],
      ["publish-stable.yml", "publish-stable"],
      ["publish-cli.yml", "publish-cli"],
    ] as const) {
      const other = Bun.YAML.parse(
        readFileSync(join(repoRoot, ".github/workflows", file), "utf8"),
      ) as { concurrency?: { group?: string; "cancel-in-progress"?: boolean } };
      expect(other.concurrency).toEqual({ group, "cancel-in-progress": false });
    }
  });
});
