import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKFILL_DIST_TAG,
  type CliDeps,
  awaitLatest,
  pendingPlanPackages,
  registryHasVersion,
  registryLatest,
  releaseDistTag,
  runCli,
  wouldMoveLatestBack,
} from "./npm-latest-guard";
import { repoRoot } from "./publishable-workspaces";
import { parseExpectedPackages } from "./verify-release-packages";

const latestOf =
  (tags: Record<string, string | null>) =>
  async (name: string): Promise<string | null> =>
    tags[name] ?? null;

describe("npm latest never moves back", () => {
  test("compares versions by semver, not by text", () => {
    expect(wouldMoveLatestBack("6.44.0", "6.48.0")).toBe(true);
    expect(wouldMoveLatestBack("6.9.0", "6.10.0")).toBe(true);
    expect(wouldMoveLatestBack("6.10.0", "6.9.0")).toBe(false);
    expect(wouldMoveLatestBack("6.48.0", "6.48.0")).toBe(false);
    expect(wouldMoveLatestBack("6.49.0", "6.48.0")).toBe(false);
    expect(wouldMoveLatestBack("6.48.0-canary.1", "6.48.0")).toBe(true);
    expect(wouldMoveLatestBack("1.0.0", null)).toBe(false);
    expect(() => wouldMoveLatestBack("6.48", "6.48.0")).toThrow("not a semver version");
    expect(() => wouldMoveLatestBack("6.48.0", "latest")).toThrow("not a semver version");
  });

  test("a stale publication is tagged backfill for every package and says why", async () => {
    const logs: string[] = [];
    const tag = await releaseDistTag(
      [
        { name: "@opengeni/sdk", version: "6.44.0" },
        { name: "@opengeni/contracts", version: "6.44.0" },
        { name: "@opengeni/new-package", version: "6.44.0" },
      ],
      latestOf({ "@opengeni/sdk": "6.48.0", "@opengeni/contracts": "6.44.0" }),
      (message) => logs.push(message),
    );
    expect(tag).toBe(BACKFILL_DIST_TAG);
    expect(logs).toEqual([
      "@opengeni/sdk@6.44.0 is lower than npm latest 6.48.0",
      "Publishing under dist-tag backfill; npm latest stays unchanged because 1 of 3 packages would move it back.",
    ]);
  });

  test("a current or newer publication, or a new package, keeps latest", async () => {
    const logs: string[] = [];
    const tag = await releaseDistTag(
      [
        { name: "@opengeni/sdk", version: "6.49.0" },
        { name: "@opengeni/contracts", version: "6.49.0" },
        { name: "opengeni", version: "6.49.0" },
      ],
      latestOf({ "@opengeni/sdk": "6.48.0", "@opengeni/contracts": "6.49.0" }),
      (message) => logs.push(message),
    );
    expect(tag).toBe("latest");
    expect(logs).toEqual([]);
  });

  test("an unreadable latest fails instead of publishing as latest", async () => {
    await expect(
      releaseDistTag(
        [{ name: "@opengeni/sdk", version: "6.49.0" }],
        async () => {
          throw new Error("registry unreachable");
        },
        () => {},
      ),
    ).rejects.toThrow("registry unreachable");
  });

  test("a writer waits until npm serves the latest it wrote before releasing the lock", async () => {
    // npm acknowledged @opengeni/sdk@6.49.0 but still serves 6.48.0 for two
    // reads; @opengeni/contracts was not written by this run and is settled.
    const served: Record<string, (string | null)[]> = {
      "@opengeni/sdk": ["6.48.0", "6.48.0", "6.49.0"],
      "@opengeni/contracts": ["6.49.0"],
      "@opengeni/new-package": [null, "6.49.0"],
    };
    const reads: string[] = [];
    const sleeps: number[] = [];
    const logs: string[] = [];
    await awaitLatest(
      [
        { name: "@opengeni/sdk", version: "6.49.0" },
        { name: "@opengeni/contracts", version: "6.49.0" },
        { name: "@opengeni/new-package", version: "6.49.0" },
      ],
      async (name) => {
        reads.push(name);
        const queue = served[name]!;
        return queue.length > 1 ? queue.shift()! : queue[0]!;
      },
      { log: (message) => logs.push(message), sleep: async (ms) => void sleeps.push(ms) },
    );
    expect(sleeps).toEqual([10_000, 10_000]);
    expect(reads.filter((name) => name === "@opengeni/contracts")).toHaveLength(1);
    expect(logs).toEqual([
      "Waiting for npm latest to settle for @opengeni/sdk@6.49.0 (npm latest 6.48.0), " +
        "@opengeni/new-package@6.49.0 (npm latest none)",
    ]);
  });

  test("an unsettled or unreadable latest fails at the deadline", async () => {
    let clock = 0;
    const options = {
      log: () => {},
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
      timeoutMs: 30_000,
    };
    await expect(
      awaitLatest([{ name: "opengeni", version: "6.49.0" }], async () => "6.48.0", options),
    ).rejects.toThrow(
      "npm latest has not settled for opengeni@6.49.0 (npm latest 6.48.0); check npm before " +
        "approving another stable npm publication",
    );
    clock = 0;
    await expect(
      awaitLatest(
        [{ name: "opengeni", version: "6.49.0" }],
        async () => {
          throw new Error("registry unreachable");
        },
        options,
      ),
    ).rejects.toThrow("opengeni@6.49.0 (npm latest unreadable)");
  });

  test("reads latest uncached, and a missing scoped package has none", async () => {
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      if (url.includes("/-/package/%40opengeni%2Fsdk/")) {
        return Response.json({ latest: "6.48.0", canary: "6.49.1-canary.1" });
      }
      if (url.includes("/-/package/")) return new Response('"Unauthorized"', { status: 401 });
      return Response.json({ error: "Not found" }, { status: 404 });
    };
    expect(await registryLatest("@opengeni/sdk", request)).toBe("6.48.0");
    expect(await registryLatest("@opengeni/new-package", request)).toBeNull();
    expect(urls).toEqual([
      "https://registry.npmjs.org/-/package/%40opengeni%2Fsdk/dist-tags?write=true",
      "https://registry.npmjs.org/-/package/%40opengeni%2Fnew-package/dist-tags?write=true",
      "https://registry.npmjs.org/%40opengeni%2Fnew-package?write=true",
    ]);
  });

  test("registry errors are retried, then fail", async () => {
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      return calls < 3 ? new Response("", { status: 503 }) : Response.json({ latest: "6.48.0" });
    };
    expect(await registryLatest("opengeni", flaky, async () => {})).toBe("6.48.0");
    await expect(
      registryLatest(
        "opengeni",
        async () => new Response("", { status: 500 }),
        async () => {},
      ),
    ).rejects.toThrow("Could not read npm latest for opengeni");
  });

  test("every stable publication path decides its dist-tag with the guard", () => {
    const script = readFileSync(join(repoRoot, "scripts/release-publish.sh"), "utf8");
    const guard = script.indexOf('release_dist_tag="$(bun scripts/npm-latest-guard.ts)"');
    expect(guard).toBeGreaterThan(script.indexOf("bun scripts/publish-unscoped-first.ts"));
    expect(guard).toBeLessThan(script.indexOf("bun node_modules/@changesets/cli/bin.js publish"));
    expect(script).toContain("bun node_modules/@changesets/cli/bin.js publish --tag backfill");
    // A latest publication waits for npm to settle before the job releases the lock.
    expect(script).toContain(
      "  bun node_modules/@changesets/cli/bin.js publish\n" +
        "  # npm can acknowledge a publish before `latest` moves. Hold the shared\n" +
        "  # npm-stable-latest group until it has, so the next stable writer reads it.\n" +
        "  bun scripts/npm-latest-guard.ts settle\n" +
        "elif",
    );
    const stable = readFileSync(join(repoRoot, "scripts/publish-stable.ts"), "utf8");
    expect(stable).toContain("await releaseDistTag(");
    expect(stable).toContain(
      'run("npm", ["publish", "--tag", tag, "--access", "public"], pkg.dir);',
    );
    expect(stable).not.toContain('"--tag", "latest"');
    // publish-stable reads latest after the build, right before its writes.
    expect(stable.indexOf("await releaseDistTag(")).toBeGreaterThan(
      stable.indexOf('run("bun", ["run", "build:packages"]);'),
    );
    expect(stable.indexOf("await awaitLatest(packages,")).toBeGreaterThan(
      stable.indexOf('run("npm", ["publish", "--tag", tag, "--access", "public"], pkg.dir);'),
    );
  });
});

function plan(entries: { name: string; version: string; state: string }[]): string {
  return JSON.stringify({ schemaVersion: 1, phase: "plan", packages: entries });
}

function cliDeps(latest: Record<string, string | null>, published: readonly string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    readLatest: async (name) => latest[name] ?? null,
    hasVersion: async (name, version) => published.includes(`${name}@${version}`),
    stdout: (message) => out.push(message),
    stderr: (message) => err.push(message),
  };
  return { deps, out, err };
}

function sourceTree(cliVersion: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "npm-latest-guard-"));
  if (cliVersion !== null) {
    mkdirSync(join(root, "packages/cli"), { recursive: true });
    writeFileSync(
      join(root, "packages/cli/package.json"),
      JSON.stringify({ name: "opengeni", version: cliVersion }),
    );
  }
  return root;
}

describe("the workflow-owned npm latest check", () => {
  test("a multiline package set reaches the plan, and every pending entry is checked", async () => {
    // The planner accepts newline-separated specs; the check reads its receipt,
    // so the second line is never skipped (the old Bash `read` stopped there).
    expect(
      parseExpectedPackages("@opengeni/sdk@6.44.0\n@opengeni/contracts@6.44.0").map(
        (pkg) => pkg.name,
      ),
    ).toEqual(["@opengeni/sdk", "@opengeni/contracts"]);
    const root = sourceTree(null);
    const receipt = join(root, "plan.json");
    writeFileSync(
      receipt,
      plan([
        { name: "@opengeni/sdk", version: "6.44.0", state: "pending" },
        { name: "@opengeni/contracts", version: "6.44.0", state: "pending" },
      ]),
    );
    try {
      const { deps, err } = cliDeps({ "@opengeni/sdk": "6.44.0", "@opengeni/contracts": "6.48.0" });
      expect(await runCli(["check", "--root", root, "--plan", receipt], deps)).toBe(1);
      expect(err).toContain("@opengeni/contracts@6.44.0 is lower than npm latest 6.48.0");
      expect(err.at(-1)).toStartWith("::error::This source has no npm latest guard");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("already-published plan entries and an already-published CLI are not checked", async () => {
    const root = sourceTree("6.44.0");
    const receipt = join(root, "plan.json");
    writeFileSync(
      receipt,
      plan([
        { name: "@opengeni/sdk", version: "6.44.0", state: "published" },
        { name: "@opengeni/new-package", version: "6.44.0", state: "pending" },
      ]),
    );
    try {
      const published = cliDeps({ "@opengeni/sdk": "6.48.0", opengeni: "6.48.0" }, [
        "opengeni@6.44.0",
        "opengeni@6.48.0",
      ]);
      expect(await runCli(["check", "--root", root, "--plan", receipt], published.deps)).toBe(0);
      expect(published.out).toEqual(["Publishing 1 packages keeps npm latest from moving back"]);
      expect(pendingPlanPackages(readFileSync(receipt, "utf8"))).toEqual([
        { name: "@opengeni/new-package", version: "6.44.0" },
      ]);
      // An unpublished lower CLI would be tagged latest by a pre-guard source.
      const unpublished = cliDeps({ opengeni: "6.48.0" }, ["opengeni@6.48.0"]);
      expect(await runCli(["check", "--root", root, "--plan", receipt], unpublished.deps)).toBe(1);
      expect(unpublished.err).toContain("opengeni@6.44.0 is lower than npm latest 6.48.0");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a malformed plan receipt fails", () => {
    expect(() => pendingPlanPackages(JSON.stringify({ phase: "verify", packages: [] }))).toThrow(
      "not a plan",
    );
    expect(() =>
      pendingPlanPackages(plan([{ name: "@opengeni/sdk", version: "6.44", state: "pending" }])),
    ).toThrow("not a semver version");
    expect(() =>
      pendingPlanPackages(plan([{ name: "@opengeni/sdk", version: "6.44.0", state: "maybe" }])),
    ).toThrow("unknown state");
  });

  test("reads one exact version uncached; a missing version is absent, errors fail", async () => {
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      return url.includes("/6.48.0?")
        ? Response.json({ name: "opengeni", version: "6.48.0" })
        : Response.json({ error: "Not found" }, { status: 404 });
    };
    expect(await registryHasVersion("opengeni", "6.48.0", request)).toBe(true);
    expect(await registryHasVersion("@opengeni/sdk", "6.49.0", request)).toBe(false);
    expect(urls).toEqual([
      "https://registry.npmjs.org/opengeni/6.48.0?write=true",
      "https://registry.npmjs.org/%40opengeni%2Fsdk/6.49.0?write=true",
    ]);
    let calls = 0;
    const flaky = async () => {
      calls += 1;
      return calls < 3 ? new Response("", { status: 503 }) : Response.json({});
    };
    expect(await registryHasVersion("opengeni", "6.48.0", flaky, async () => {})).toBe(true);
    await expect(
      registryHasVersion(
        "opengeni",
        "6.48.0",
        async () => new Response("", { status: 500 }),
        async () => {},
      ),
    ).rejects.toThrow("Could not read opengeni@6.48.0 from npm");
  });
});

describe("every stable npm writer", () => {
  test("the script starts and rejects an unknown mode", () => {
    const result = spawnSync("bun", [join(repoRoot, "scripts/npm-latest-guard.ts"), "bogus"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown mode bogus");
  });

  test("holds the shared lock and checks npm latest from its own commit before publishing", () => {
    type Step = { name?: string; id?: string; if?: string; run?: string };
    type Job = { steps: Step[]; concurrency?: unknown };
    const writers = [
      [
        "publish-packages.yml",
        "publish",
        "Publish unpublished package versions",
        ".release/latest-guard",
      ],
      ["publish-stable.yml", "publish", "Publish stable versions", ".release/latest-guard"],
      ["publish-cli.yml", "publish", "Publish the CLI", null],
      ["release.yml", "publish", "Publish evidence-bound packages", ".release/controller"],
      ["release-embedded.yml", "release", "Publish source-bound packages", ".release/controller"],
    ] as const;
    for (const [file, jobName, publishName, controller] of writers) {
      const source = readFileSync(join(repoRoot, ".github/workflows", file), "utf8");
      const workflow = Bun.YAML.parse(source) as { jobs: Record<string, Job> };
      const job = workflow.jobs[jobName]!;
      // One stable writer at a time: reading latest and writing tags never
      // interleave, and a queued writer is never replaced or cancelled.
      expect(job.concurrency, file).toEqual({
        group: "npm-stable-latest",
        queue: "max",
        "cancel-in-progress": false,
      });
      const steps = job.steps;
      const publish = steps.findIndex((step) => step.name === publishName);
      expect(publish, file).toBeGreaterThan(0);
      expect(source, file).not.toContain("npm-latest-guard.ts restore");
      // publish-cli-only refuses a CLI that is not newer than npm latest itself.
      if (controller === null) continue;
      const check = steps.findIndex((step) => step.id === "latest-check");
      expect(check, file).toBeGreaterThanOrEqual(0);
      expect(check, file).toBeLessThan(publish);
      expect(steps[check]!.run, file).toContain(
        `bun ${controller}/scripts/npm-latest-guard.ts check`,
      );
    }
  });
});
