import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ASSEMBLY_JOB,
  changedInputs,
  findDonor,
  githubReads,
  LANDED_TOGETHER_MS,
  MAC_TARGETS,
  macJobName,
  MAX_AGE_MS,
  MAX_RUNS,
  reuseMacRuntime,
  type MacTarget,
  type MainJob,
  type MainRun,
  type Reads,
} from "./reuse-mac-runtime";

const NOW = Date.parse("2026-12-25T12:00:00Z");
const BATCH = "b".repeat(40);
const shaOf = (id: number) => id.toString(16).padStart(40, "0");
const run = (
  id: number,
  conclusion: string | null = "success",
  change: Partial<MainRun> = {},
): MainRun => ({
  id,
  attempt: 1,
  sha: shaOf(id),
  url: `https://github.com/o/r/actions/runs/${id}`,
  conclusion,
  createdAt: id * 60_000,
  ...change,
});
const makeJob = (
  name: string,
  conclusion: string | null = "success",
  {
    steps = ["success", conclusion],
    ageMs = 60_000,
  }: { steps?: (string | null)[]; ageMs?: number | undefined } = {},
): MainJob => ({
  id: name.length,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  completed_at: conclusion === null ? null : new Date(NOW - ageMs).toISOString(),
  steps: steps.map((step) => ({ conclusion: step })),
});
const passed = (ageMs?: number) => [
  makeJob(macJobName("darwin-x64"), "success", { ageMs }),
  makeJob(macJobName("darwin-arm64"), "success", { ageMs }),
  makeJob(ASSEMBLY_JOB),
];

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "reuse-mac-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const find = (runs: MainRun[], jobs: Record<number, MainJob[]>) =>
  findDonor({ mainRuns: async () => runs, jobs: async (id) => jobs[id] ?? [] }, NOW);

describe("choosing the main run", () => {
  test("takes the newest run whose macOS and assembly jobs passed", async () => {
    const donor = await find([run(4), run(3, null), run(2), run(1)], {
      // 4 built nothing; 3 is still building.
      3: [makeJob(macJobName("darwin-x64"), null), makeJob(macJobName("darwin-arm64"))],
      2: passed(),
      1: passed(),
    });
    expect(donor.id).toBe(2);
    expect(Object.keys(donor.jobs)).toEqual([...MAC_TARGETS]);
  });

  test("a main run waiting for release approval, or cancelled there, still counts", async () => {
    for (const conclusion of [null, "cancelled"])
      expect((await find([run(1, conclusion)], { 1: passed() })).id).toBe(1);
  });

  test("a failed main run is never a source, whatever failed", async () => {
    for (const conclusion of ["failure", "timed_out", "startup_failure"])
      expect((await find([run(2, conclusion), run(1)], { 2: passed(), 1: passed() })).id).toBe(1);
  });

  test("a failed macOS or assembly job on main stops reuse until one passes", async () => {
    for (const index of [0, 1, 2])
      for (const conclusion of ["failure", "cancelled", "timed_out"]) {
        const broken = passed();
        broken[index] = makeJob(broken[index]!.name, conclusion);
        const jobs = { 2: broken, 1: passed(), 3: passed() };
        await expect(find([run(2, "failure"), run(1)], jobs)).rejects.toThrow(
          `concluded ${conclusion} on main`,
        );
        expect((await find([run(3), run(2, "failure"), run(1)], jobs)).id).toBe(3);
      }
  });

  test("a macOS job whose runner was lost does not stop reuse", async () => {
    // Run 51613035772: checkout stayed in progress until GitHub cancelled the job.
    for (const steps of [[], ["success", null, null]]) {
      const lost = passed();
      lost[0] = makeJob(lost[0]!.name, "cancelled", { steps });
      lost[2] = makeJob(ASSEMBLY_JOB, "skipped", { steps: [] });
      expect((await find([run(2, "failure"), run(1)], { 2: lost, 1: passed() })).id).toBe(1);
    }
  });

  test("uses an older run while the assembly job is still running", async () => {
    const assembling = passed();
    assembling[2] = makeJob(ASSEMBLY_JOB, null);
    const jobs = { 2: assembling, 1: passed() };
    expect((await find([run(2, null), run(1)], jobs)).id).toBe(1);
  });

  test("a rerun that has not passed stops reuse only if the attempt before it failed", async () => {
    const rerunning = passed();
    rerunning[0] = makeJob(rerunning[0]!.name, null);
    const failed = passed();
    failed[0] = makeJob(failed[0]!.name, "failure");
    const findWith = (earlier: MainJob[], latest = rerunning) =>
      findDonor(
        {
          mainRuns: async () => [run(2, null, { attempt: 3 }), run(1)],
          jobs: async (id, attempt) => {
            if (id === 1) return passed();
            if (attempt !== undefined) expect(attempt).toBe(2);
            return attempt === undefined ? latest : earlier;
          },
        },
        NOW,
      );
    // Run 51463603863: the build failed, then its rerun lost the runner.
    const lost = passed();
    lost[0] = makeJob(lost[0]!.name, "cancelled", { steps: ["success", null] });
    // GitHub may not list the rerun's jobs before they start.
    for (const latest of [rerunning, [], lost])
      await expect(findWith(failed, latest)).rejects.toThrow(
        "concluded failure on main (attempt 2 of ",
      );
    // main-ci-cadence cancels some pushes before they build and reruns them later.
    expect((await findWith([])).id).toBe(1);
  });

  test("reads separate landings that are close together", async () => {
    // 18 seconds is the shortest gap seen between two runs that built macOS files.
    const runs = [run(2, null), run(1, "success", { createdAt: 2 * 60_000 - 18_000 })];
    expect((await find(runs, { 1: passed() })).id).toBe(1);
  });

  test("reads only the last run of commits that landed together", async () => {
    // Ten commits three seconds apart, whose last run lost its files, after a full build.
    const landed = Array.from({ length: 10 }, (_, index) =>
      run(20 - index, "success", { createdAt: NOW - index * 3_000 }),
    );
    const full = run(1, "success", { createdAt: NOW - 27_000 - LANDED_TOGETHER_MS - 1 });
    const read: number[] = [];
    const donor = await findDonor(
      {
        mainRuns: async () => [...landed, full],
        jobs: async (id) => {
          read.push(id);
          return id === 1 ? passed() : [];
        },
      },
      NOW,
    );
    expect(donor.id).toBe(1);
    expect(read).toEqual([20, 1]);
  });

  test("a failed job that lists no steps at all stops reuse", async () => {
    const unknown = passed();
    unknown[0] = makeJob(unknown[0]!.name, "failure");
    delete unknown[0].steps;
    await expect(find([run(2), run(1)], { 2: unknown, 1: passed() })).rejects.toThrow("on main");
  });

  test("needs a build from the last day, one job per name and a bounded search", async () => {
    await expect(find([run(1)], { 1: passed(MAX_AGE_MS + 1) })).rejects.toThrow("more than a day");
    await expect(find([run(1)], { 1: [...passed(), passed()[0]!] })).rejects.toThrow("twice");
    const many = Array.from({ length: MAX_RUNS + 1 }, (_, index) => run(100 - index));
    await expect(find(many, { [many.at(-1)!.id]: passed() })).rejects.toThrow("no recent main run");
  });
});

const library = (target: MacTarget) => `library for ${target}`;
function writeTarget(into: string, target: MacTarget, change: Record<string, unknown> = {}) {
  const path = join(into, "native", target);
  mkdirSync(path, { recursive: true });
  const bytes = library(target);
  writeFileSync(join(path, "opengeni_artifact_kernel.node"), bytes);
  writeFileSync(
    join(path, "artifact-kernel-build-receipt.json"),
    JSON.stringify({
      schemaVersion: 2,
      producer: "opengeni-artifact-kernel-smoke-v2",
      target,
      kind: "native",
      runtimeFiles: [
        {
          path: "opengeni_artifact_kernel.node",
          bytes: bytes.length,
          sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        },
      ],
      ...change,
    }),
  );
  return path;
}

const reads = (overrides: Partial<Reads> = {}): Reads => ({
  mainRuns: async () => [run(1)],
  jobs: async () => passed(),
  isOnMain: async () => true,
  artifact: async (_, name) => ({ id: name.length, sizeInBytes: 1, digest: "sha256:zip" }),
  receive: async (_, artifact, into) => {
    writeTarget(into, artifact.id === nameOf("darwin-x64").length ? "darwin-x64" : "darwin-arm64");
  },
  ...overrides,
});
const nameOf = (target: MacTarget) => `artifact-runtime-target-${shaOf(1)}-${target}`;
const reuse = (overrides: Partial<Reads> = {}, changed: string[] = []) =>
  reuseMacRuntime(
    { batchSha: BATCH, output: join(directory, "out"), changedInputs: () => changed, now: NOW },
    reads(overrides),
  );

describe("reusing its files", () => {
  test("records the run, commit, jobs and digests they came from", async () => {
    const provenance = await reuse();
    expect(provenance.batchSha).toBe(BATCH);
    expect(provenance.source).toEqual({
      runId: 1,
      runAttempt: 1,
      runUrl: run(1).url,
      commit: shaOf(1),
    });
    expect(provenance.targets.map(({ target }) => target)).toEqual([...MAC_TARGETS]);
    for (const { target, sha256, digest } of provenance.targets) {
      expect(digest).toBe("sha256:zip");
      expect(sha256).toBe(`sha256:${createHash("sha256").update(library(target)).digest("hex")}`);
    }
  });

  test("stops when an input changed, the commit left main or a file expired", async () => {
    await expect(reuse({}, ["bun.lock"])).rejects.toThrow("inputs differ");
    await expect(reuse({ isOnMain: async () => false })).rejects.toThrow("not on main");
    await expect(reuse({ artifact: async () => undefined })).rejects.toThrow("missing or expired");
    await expect(
      reuse({ artifact: async () => ({ id: 1, sizeInBytes: 1, digest: null }) }),
    ).rejects.toThrow("missing or expired");
  });

  test("stops when any lookup fails", async () => {
    const broken = async () => {
      throw new Error("GitHub 502");
    };
    for (const name of ["mainRuns", "jobs", "isOnMain", "artifact", "receive"] as const)
      await expect(reuse({ [name]: broken })).rejects.toThrow("GitHub 502");
  });

  test("stops when the files are not exactly what the receipt describes", async () => {
    const tampered: [string, (into: string) => void][] = [
      ["library", (into) => writeFileSync(join(into, "opengeni_artifact_kernel.node"), "other")],
      // The same size, so only the hash tells them apart.
      [
        "library",
        (into) =>
          writeFileSync(
            join(into, "opengeni_artifact_kernel.node"),
            library("darwin-x64").toUpperCase(),
          ),
      ],
      ["exactly the two", (into) => writeFileSync(join(into, "extra"), "")],
      ["exactly the two", (into) => rmSync(join(into, "artifact-kernel-build-receipt.json"))],
      ["not a regular file", (into) => symlinkSync("/etc/passwd", join(into, "link"))],
      [
        "too large",
        (into) =>
          writeFileSync(join(into, "artifact-kernel-build-receipt.json"), "x".repeat(262_145)),
      ],
    ];
    for (const [message, change] of tampered) {
      await expect(
        reuse({ receive: async (_, __, into) => change(writeTarget(into, "darwin-x64")) }),
      ).rejects.toThrow(message);
      rmSync(join(directory, "out"), { recursive: true });
    }
    for (const change of [
      { target: "darwin-arm64" },
      { schemaVersion: 1 },
      { kind: "wasm" },
      { runtimeFiles: [] },
    ]) {
      await expect(
        reuse({ receive: async (_, __, into) => void writeTarget(into, "darwin-x64", change) }),
      ).rejects.toThrow("not the one its receipt describes");
      rmSync(join(directory, "out"), { recursive: true });
    }
  });
});

describe("GitHub reads", () => {
  const row = (id: number, change: Record<string, unknown> = {}) => ({
    id,
    run_attempt: 1,
    head_sha: shaOf(id),
    head_branch: "main",
    event: "push",
    path: ".github/workflows/ci.yml",
    repository: { full_name: "o/r" },
    head_repository: { full_name: "o/r" },
    html_url: "https://github.com/o/r",
    conclusion: null,
    created_at: "2026-12-25T12:00:00Z",
    ...change,
  });
  const answering = (body: unknown, status = 200) =>
    githubReads("o/r", "token", (async () => Response.json(body, { status })) as never, {
      delaysMs: [],
    });

  test("keeps only this repository's ci.yml pushes to main, newest first", async () => {
    const rows = [
      row(1),
      row(9),
      row(2, { event: "pull_request" }),
      row(3, { head_branch: "batch/abc" }),
      row(4, { path: ".github/workflows/pr-ci.yml" }),
      row(5, { head_repository: { full_name: "fork/r" } }),
      row(6, { repository: { full_name: "fork/r" } }),
      row(7, { head_sha: "main" }),
    ];
    const runs = await answering({ workflow_runs: rows }).mainRuns();
    expect(runs.map(({ id }) => id)).toEqual([9, 1]);
    expect(runs[0]!.createdAt).toBe(NOW);
    await expect(answering({}).mainRuns()).rejects.toThrow("missing");
    await expect(answering({}, 403).mainRuns()).rejects.toThrow("GitHub 403");
  });

  test("reads an earlier attempt only when its job listing is complete", async () => {
    const jobs = passed();
    const urls: string[] = [];
    const fetcher = async (url: string) => {
      urls.push(url);
      return Response.json({ total_count: 3, jobs });
    };
    const github = githubReads("o/r", "token", fetcher as never, { delaysMs: [] });
    expect(await github.jobs(1, 2)).toEqual(jobs);
    expect(urls).toEqual([
      "https://api.github.com/repos/o/r/actions/runs/1/attempts/2/jobs?per_page=100",
    ]);
    await expect(answering({ total_count: 4, jobs }).jobs(1, 2)).rejects.toThrow("incomplete");
    await expect(answering({}).jobs(1, 2)).rejects.toThrow("incomplete");
  });

  test("a commit is on main only when main is at or ahead of it", async () => {
    for (const [status, expected] of [
      ["ahead", true],
      ["identical", true],
      ["behind", false],
      ["diverged", false],
      [undefined, false],
    ] as const)
      expect(await answering({ status }).isOnMain(shaOf(1))).toBe(expected);
  });

  test("refuses an archive whose digest is not the one GitHub recorded", async () => {
    const fetcher = async (url: string) =>
      url.startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: "https://storage.test/a" } })
        : new Response("zip");
    const target = githubReads("o/r", "token", fetcher as never, { delaysMs: [] });
    const artifact = { id: 1, sizeInBytes: 3, digest: `sha256:${"0".repeat(64)}` };
    await expect(target.receive(1, artifact, join(directory, "a"))).rejects.toThrow(
      "but the listing says",
    );
  });
});

test("changed inputs are read from the main commit itself", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  const origin = join(directory, "origin");
  const clone = join(directory, "clone");
  mkdirSync(join(origin, "apps"), { recursive: true });
  git(origin, "init", "--quiet");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  const commit = (file: string, text: string) => {
    writeFileSync(join(origin, file), text);
    git(origin, "add", "-A");
    git(origin, "commit", "--quiet", "--no-verify", "-m", text);
    return git(origin, "rev-parse", "HEAD");
  };
  const first = commit("bun.lock", "one");
  const second = commit("bun.lock", "two");
  commit("apps/a.ts", "unrelated");
  git(directory, "clone", "--quiet", "--depth=1", `file://${origin}`, clone);
  expect(changedInputs(second, clone)).toEqual([]);
  expect(changedInputs(first, clone)).toEqual(["bun.lock"]);
  expect(() => changedInputs("a".repeat(40), clone)).toThrow();
});

describe("workflow", () => {
  const load = (name: string) =>
    Bun.YAML.parse(
      readFileSync(resolve(import.meta.dir, "../../.github/workflows", name), "utf8"),
    ) as { jobs: Record<string, any> };

  test("only batch pushes look for files to reuse, with read access alone", () => {
    const job = load("ci.yml").jobs["mac-runtime-reuse"];
    expect(job.if).toBe(
      "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/heads/batch/') }}",
    );
    expect(job.permissions).toEqual({ contents: "read", actions: "read" });
    // Its failure or timeout never fails the batch.
    expect(job["continue-on-error"]).toBe(true);
    expect(job.needs).toBeUndefined();
    expect(job.outputs.artifact_name).toContain("steps.upload.outcome == 'success' && ");
    // The assembly job downloads artifact-runtime-target-<sha>-* as fresh builds.
    expect(job.steps.at(-1).with.name).not.toContain("artifact-runtime-target-");
  });

  test("the assembly job names the main run, for this batch only", () => {
    const steps = load("artifact-runtime.yml").jobs["aggregate"]!.steps as any[];
    const step = steps.find(({ name }) => name === "Name the main run the macOS files came from");
    expect(step.if).toBe("${{ inputs.reused_mac_artifact != '' }}");
    expect(step.run).toContain("select(.batchSha == $sha)");
    expect(step.run).toContain('tee -a "$GITHUB_STEP_SUMMARY"');
  });

  test("every other caller builds on macOS", () => {
    const callers = readdirSync(resolve(import.meta.dir, "../../.github/workflows"))
      .filter((name) => /\.ya?ml$/u.test(name))
      .flatMap((name) =>
        Object.values(load(name).jobs ?? {})
          .filter((job) => job.uses?.endsWith("/artifact-runtime.yml"))
          .map((job) => ({ name, job })),
      );
    expect(callers.length).toBeGreaterThanOrEqual(3);
    const reusing = callers.filter(({ job }) => "reused_mac_artifact" in (job.with ?? {}));
    expect(reusing.map(({ name }) => name)).toEqual(["ci.yml"]);
    expect(reusing[0]!.job.with.reused_mac_artifact).toBe(
      "${{ needs.mac-runtime-reuse.outputs.artifact_name }}",
    );
    expect(reusing[0]!.job.if).toStartWith("${{ !cancelled() && needs.plan.result == 'success'");
  });
});
