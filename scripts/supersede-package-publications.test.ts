import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./publishable-workspaces";
import {
  ADMISSION_JOB,
  type ListedPublicationRun,
  cancelSupersededRuns,
  cancellable,
  githubApi,
  runMode,
  sourceOf,
  supersedingRun,
} from "./supersede-package-publications";

/** Sources on one linear history: a higher number contains every lower one. */
const sha = (n: number) => `${n}`.padStart(40, "0");

type FakeRun = {
  runNumber: number;
  status: string;
  source: number | string;
  /** Admission job conclusion; undefined means the run has no admission job. */
  admission?: string | null;
  pending?: string[];
  otherJobs?: string[];
  unreadable?: boolean;
};

const listed = (fake: FakeRun): ListedPublicationRun => ({
  id: 1_000 + fake.runNumber,
  run_number: fake.runNumber,
  status: fake.status,
  display_title: `publish-packages:${typeof fake.source === "number" ? sha(fake.source) : fake.source}`,
});

function fakeApi(runs: FakeRun[], options: { failRuns?: boolean } = {}) {
  const calls: string[] = [];
  const byId = new Map(runs.map((fake) => [1_000 + fake.runNumber, fake]));
  const api = async (path: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.startsWith("actions/workflows/publish-packages.yml/runs?")) {
      if (options.failRuns) throw new Error(`GET ${path}: 502`);
      const status = /status=(\w+)/.exec(path)?.[1];
      return {
        workflow_runs: runs
          .filter((fake) => !status || fake.status === status)
          .sort((a, b) => b.runNumber - a.runNumber)
          .map(listed),
      };
    }
    const compare = /^compare\/(\w+)\.\.\.(\w+)/.exec(path);
    if (compare) {
      const [base, head] = [Number(compare[1]), Number(compare[2])];
      return { status: base === head ? "identical" : base < head ? "ahead" : "behind" };
    }
    const id = Number(/actions\/runs\/(\d+)/.exec(path)?.[1]);
    const fake = byId.get(id);
    if (path.endsWith("/cancel")) return null;
    if (!fake || fake.unreadable) throw new Error(`GET ${path}: 502`);
    if (path.endsWith("/pending_deployments")) {
      return (fake.pending ?? []).map((name) => ({ environment: { name } }));
    }
    const jobs = [
      ...(fake.admission === undefined
        ? []
        : [{ name: ADMISSION_JOB, status: "completed", conclusion: fake.admission }]),
      ...(fake.otherJobs ?? []).map((status) => ({ name: "publish", status, conclusion: null })),
    ];
    return { total_count: jobs.length, jobs };
  };
  return { api, calls };
}

const current = { id: 1_090, runNumber: 90, sourceSha: sha(50) };
const parked = { pending: ["package-release"], otherJobs: ["waiting"] };

describe("superseding stale npm publications", () => {
  test("a run's source comes from its run-name", () => {
    expect(sourceOf({ display_title: `publish-packages:${sha(7)}` })).toBe(sha(7));
    expect(sourceOf({ display_title: "publish-packages:main" })).toBeNull();
    expect(sourceOf({ display_title: `publish-packages:${sha(7)} ` })).toBeNull();
  });

  test("only a newer admitted run whose source contains this one supersedes it", async () => {
    const { api } = fakeApi([
      { runNumber: 88, status: "waiting", source: 60, admission: "success" },
      { runNumber: 91, status: "completed", source: 70, admission: "failure" },
      { runNumber: 92, status: "in_progress", source: 70, admission: null },
      { runNumber: 93, status: "waiting", source: 40, admission: "success" },
      { runNumber: 94, status: "completed", source: "main", admission: "success" },
    ]);
    // Older, unadmitted (failed or still running admission), an older source
    // or an unreadable source never supersede.
    expect(await supersedingRun(api, current)).toBeUndefined();

    const newer = fakeApi([
      { runNumber: 91, status: "waiting", source: 50, admission: "success" },
      { runNumber: 95, status: "completed", source: 60, admission: "success" },
    ]);
    expect((await supersedingRun(newer.api, current))?.run_number).toBe(95);
  });

  test("an unadmitted dispatch, such as a mistyped source, cannot supersede a valid run", async () => {
    const { api } = fakeApi([
      { runNumber: 89, status: "waiting", source: 40, admission: "success", ...parked },
      { runNumber: 90, status: "completed", source: 99, admission: "failure" },
    ]);
    // Run 90 failed admission, so the workflow never runs its cancel job, and
    // run 89 does not count it as superseding.
    expect(
      await supersedingRun(api, { id: 1_089, runNumber: 89, sourceSha: sha(40) }),
    ).toBeUndefined();
  });

  test("a cancellable run is parked before publishing, has the recheck and runs nothing", () => {
    const state = {
      hasAdmission: true,
      pendingEnvironments: ["package-release"],
      parkedJobs: 1,
      activeJobs: 0,
    };
    expect(cancellable(state)).toBe(true);
    // Queued for the shared npm-stable-latest group, before any approval.
    expect(cancellable({ ...state, pendingEnvironments: [] })).toBe(true);
    expect(cancellable({ ...state, hasAdmission: false })).toBe(false);
    expect(cancellable({ ...state, activeJobs: 1 })).toBe(false);
    expect(cancellable({ ...state, parkedJobs: 0 })).toBe(false);
    expect(
      cancellable({ ...state, pendingEnvironments: ["package-release", "public-release"] }),
    ).toBe(false);
  });

  test("cancels only older parked runs it supersedes, never active, foreign or legacy ones", async () => {
    const { api, calls } = fakeApi([
      // Finished long ago: never inspected.
      { runNumber: 70, status: "completed", source: 20, admission: "success" },
      { runNumber: 80, status: "waiting", source: 30, admission: "success", ...parked },
      // Its publish job is queued for the shared group, not yet waiting for approval.
      {
        runNumber: 81,
        status: "pending",
        source: 30,
        admission: "success",
        otherJobs: ["pending"],
      },
      // Approved a moment ago: its publish job is running, not waiting.
      {
        runNumber: 83,
        status: "waiting",
        source: 30,
        admission: "success",
        pending: ["package-release"],
        otherJobs: ["in_progress"],
      },
      // Queued for a runner after approval: about to publish, kept.
      {
        runNumber: 82,
        status: "queued",
        source: 30,
        admission: "success",
        otherJobs: ["queued"],
      },
      { runNumber: 84, status: "waiting", source: 30, admission: "success", unreadable: true },
      // A newer source than this run's: kept.
      { runNumber: 85, status: "waiting", source: 60, admission: "success", ...parked },
      // From before the admission job, so its publish job has no recheck: kept.
      { runNumber: 86, status: "waiting", source: 30, ...parked },
      { runNumber: 87, status: "waiting", source: 50, admission: "success", ...parked },
      { runNumber: 91, status: "waiting", source: 30, admission: "success", ...parked },
    ]);
    const logs: string[] = [];
    const cancelled = await cancelSupersededRuns(api, current, (message) => logs.push(message));
    expect(cancelled).toEqual([1087, 1081, 1080]);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST actions/runs/1087/cancel",
      "POST actions/runs/1081/cancel",
      "POST actions/runs/1080/cancel",
    ]);
    // One unfiltered listing of recent runs, so queued and pending runs count.
    expect(calls.filter((call) => call.includes("/runs?"))).toEqual([
      "GET actions/workflows/publish-packages.yml/runs?branch=main&event=workflow_dispatch&per_page=100",
    ]);
    expect(calls.some((call) => call.includes("/1070/"))).toBe(false);
    expect(logs).toContain("Run #83 (1083) is not parked before publishing; kept");
    expect(logs).toContain("Run #82 (1082) is not parked before publishing; kept");
    expect(logs).toContain("Run #85 (1085) publishes a source this run does not contain; kept");
    expect(logs).toContain("Run #86 (1086) predates the supersession recheck; kept");
    expect(logs).toContain("Cancelled Run #81 (1081): superseded before it started publishing");
    expect(logs.some((line) => line.startsWith("::warning::Could not supersede Run #84"))).toBe(
      true,
    );
  });

  test("a run approved while a newer one cancels it publishes nothing", async () => {
    // Run 89 was approved just as admitted run 90 cancelled it. Its publish
    // job's recheck, before any registry write, finds run 90.
    const { api } = fakeApi([
      { runNumber: 89, status: "in_progress", source: 40, admission: "success" },
      { runNumber: 90, status: "in_progress", source: 50, admission: "success" },
    ]);
    const outputs: string[] = [];
    const logs: string[] = [];
    const code = await runMode(
      "recheck",
      api,
      { id: 1_089, runNumber: 89, sourceSha: sha(40) },
      (message) => logs.push(message),
      (name, value) => outputs.push(`${name}=${value}`),
    );
    expect(code).toBe(0);
    expect(outputs).toEqual(["superseded=true"]);
    expect(logs[0]).toContain("Superseded by newer publication run #90 (1090)");
  });

  test("a run admitted while this one settles stops it at the final recheck", async () => {
    // Run 89's first recheck finds nothing newer. Run 90 is admitted while 89
    // waits for npm to settle; its cancel keeps 89 (active), so 89's final
    // recheck, right before its first registry write, must stop it.
    const current89 = { id: 1_089, runNumber: 89, sourceSha: sha(40) };
    const recheck = async (runs: FakeRun[]) => {
      const outputs: string[] = [];
      const code = await runMode(
        "recheck",
        fakeApi(runs).api,
        current89,
        () => {},
        (name, value) => outputs.push(`${name}=${value}`),
      );
      return { code, outputs };
    };
    const run89: FakeRun = {
      runNumber: 89,
      status: "in_progress",
      source: 40,
      admission: "success",
    };
    expect(await recheck([run89])).toEqual({ code: 0, outputs: ["superseded=false"] });
    expect(
      await recheck([
        run89,
        { runNumber: 90, status: "in_progress", source: 50, admission: "success" },
      ]),
    ).toEqual({ code: 0, outputs: ["superseded=true"] });
  });

  test("the recheck fails closed and the pre-approval check fails open", async () => {
    const { api } = fakeApi([], { failRuns: true });
    const outputs: string[] = [];
    const logs: string[] = [];
    const output = (name: string, value: string) => outputs.push(`${name}=${value}`);
    expect(await runMode("recheck", api, current, (m) => logs.push(m), output)).toBe(1);
    expect(outputs).toEqual([]);
    expect(logs[0]).toStartWith(
      "::error::Could not confirm that no newer publication supersedes this run",
    );
    expect(await runMode("check", api, current, (m) => logs.push(m), output)).toBe(0);
    expect(outputs).toEqual(["superseded=false"]);
    expect(await runMode("cancel", api, current, (m) => logs.push(m), output)).toBe(0);
    expect(await runMode("bogus", api, current, () => {}, output)).toBe(2);
  });

  test("the GitHub client retries reads but never a cancel", async () => {
    let reads = 0;
    const flaky = (async () => {
      reads += 1;
      return reads < 3 ? new Response("", { status: 502 }) : Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const api = githubApi("o/r", "t", flaky, async () => {});
    expect(await api("actions/runs/1")).toEqual({ ok: true });
    let posts = 0;
    const failing = (async () => {
      posts += 1;
      return new Response("", { status: 502 });
    }) as unknown as typeof fetch;
    await expect(
      githubApi("o/r", "t", failing, async () => {})("actions/runs/1/cancel", { method: "POST" }),
    ).rejects.toThrow("POST actions/runs/1/cancel: 502");
    expect(posts).toBe(1);
  });

  test("the workflow admits before superseding, rechecks before publishing and keeps every gate", () => {
    const source = readFileSync(join(repoRoot, ".github/workflows/publish-packages.yml"), "utf8");
    type Step = {
      name?: string;
      id?: string;
      if?: string;
      run?: string;
      with?: Record<string, unknown>;
    };
    const workflow = Bun.YAML.parse(source) as {
      concurrency?: unknown;
      jobs: Record<
        string,
        {
          name?: string;
          needs?: string | string[];
          if?: string;
          environment?: string;
          concurrency?: unknown;
          permissions?: Record<string, string>;
          steps: Step[];
        }
      >;
    };
    // A per-source workflow group let runs for different sources pile up.
    expect(workflow.concurrency).toBeUndefined();
    const { admit, supersede, publish } = workflow.jobs;
    const names = (job: { steps: Step[] } | undefined) => job!.steps.map((step) => step.name);
    const index = (job: { steps: Step[] } | undefined, name: string) => {
      const at = names(job).indexOf(name);
      expect(at).toBeGreaterThanOrEqual(0);
      return at;
    };

    expect(admit?.name).toBe(ADMISSION_JOB);
    expect(admit?.environment).toBeUndefined();
    expect(admit?.permissions).toEqual({ contents: "read", checks: "read", actions: "read" });
    const check = index(admit, "Skip a publication that a newer admitted one supersedes");
    expect(index(admit, "Verify exact versioned main")).toBeLessThan(check);
    expect(index(admit, "Require successful protected source CI")).toBeLessThan(check);
    // A wrong expected_packages fails admission, so it never supersedes a valid run.
    const plan = index(admit, "Plan exact package publication");
    expect(index(admit, "Install dependencies")).toBeLessThan(plan);
    expect(plan).toBeLessThan(check);
    expect(admit!.steps[plan]!.run).toBe("bun scripts/verify-release-packages.ts");
    expect(admit!.steps[check]!.run).toBe(
      "bun .release/latest-guard/scripts/supersede-package-publications.ts check",
    );

    // Only an admitted run that is not itself superseded cancels anything.
    expect(supersede?.needs).toBe("admit");
    expect(supersede?.if).toBe("${{ needs.admit.outputs.superseded == 'false' }}");
    expect(supersede?.environment).toBeUndefined();
    expect(supersede?.permissions).toEqual({
      contents: "read",
      actions: "write",
      deployments: "read",
    });
    expect(supersede!.steps.at(-1)!.run).toBe(
      "bun scripts/supersede-package-publications.ts cancel",
    );

    expect(publish?.needs).toEqual(["admit", "supersede"]);
    expect(publish?.if).toContain("needs.admit.result == 'success'");
    expect(publish?.if).toContain("needs.admit.outputs.superseded == 'false'");
    expect(publish?.environment).toBe("package-release");
    // The shared stable-writer lock; queue: max never lets a run started later
    // replace a queued one.
    expect(publish?.concurrency).toEqual({
      group: "npm-stable-latest",
      queue: "max",
      "cancel-in-progress": false,
    });
    expect(publish?.permissions?.actions).toBe("read");
    // Admission still holds after approval.
    expect(index(publish, "Verify exact versioned main")).toBeLessThan(
      index(publish, "Publish unpublished package versions"),
    );
    const recheck = index(publish, "Stop if a newer publication supersedes this run");
    expect(publish!.steps[recheck]!.run).toBe(
      "bun .release/latest-guard/scripts/supersede-package-publications.ts recheck",
    );
    expect(recheck).toBeGreaterThan(index(publish, "Plan exact package publication"));
    expect(recheck).toBeLessThan(index(publish, "Check npm latest before publishing"));
    // A newer run admitted while this one settles: recheck as the last step before writing.
    const finalRecheck = index(publish, "Recheck supersession right before publishing");
    expect(publish!.steps[finalRecheck]).toMatchObject({
      id: "final-supersession",
      run: "bun .release/latest-guard/scripts/supersede-package-publications.ts recheck",
    });
    expect(finalRecheck).toBeGreaterThan(index(publish, "Wait for earlier npm writes to settle"));
    expect(finalRecheck).toBeGreaterThan(index(publish, "Check npm latest before publishing"));
    expect(finalRecheck).toBe(index(publish, "Publish unpublished package versions") - 1);
    const publishStep = publish!.steps[index(publish, "Publish unpublished package versions")]!;
    expect(publishStep.if).toContain("steps.supersession.outputs.superseded != 'true'");
    expect(publishStep.if).toContain("steps.final-supersession.outputs.superseded != 'true'");
    for (const name of [
      "Reconcile exact registry package identity",
      "Verify registry dependency exports from packed and published packages",
      "Retain verified package identity",
    ]) {
      expect(publish!.steps[index(publish, name)]!.if).toBe(
        "steps.supersession.outputs.superseded != 'true' && steps.final-supersession.outputs.superseded != 'true'",
      );
    }
    // The scripts deciding supersession come from this workflow's commit.
    for (const job of [admit, publish]) {
      const controller = job!.steps.find(
        (step) => step.name === "Check out this workflow's publication scripts",
      );
      expect(controller?.with).toMatchObject({
        ref: "${{ github.sha }}",
        path: ".release/latest-guard",
        "persist-credentials": false,
      });
    }
    expect(supersede!.steps[0]!.with).toMatchObject({ ref: "${{ github.sha }}" });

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
