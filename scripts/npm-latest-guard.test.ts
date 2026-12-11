import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKFILL_DIST_TAG,
  type CliDeps,
  awaitSettled,
  type PackageState,
  pendingPlanPackages,
  registryHasVersion,
  registryPackageState,
  registryLatest,
  releaseDistTag,
  runCli,
  settlingVersions,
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
  });
});

function plan(entries: { name: string; version: string; state: string }[]): string {
  return JSON.stringify({ schemaVersion: 1, phase: "plan", packages: entries });
}

function cliDeps(
  latest: Record<string, string | null>,
  published: readonly string[] = [],
  states: Record<string, PackageState | null> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const deps: CliDeps = {
    readLatest: async (name) => latest[name] ?? null,
    hasVersion: async (name, version) => published.includes(`${name}@${version}`),
    readState: async (name) => states[name] ?? null,
    stdout: (message) => out.push(message),
    stderr: (message) => err.push(message),
    settle: { sleep: async () => {}, timeoutMs: 0 },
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

  test("holds the shared lock, checks and settles npm from its own commit around publishing", () => {
    type Step = {
      name?: string;
      id?: string;
      if?: string;
      run?: string;
      env?: Record<string, string>;
    };
    type Job = { steps: Step[]; concurrency?: unknown };
    const writers = [
      [
        "publish-packages.yml",
        "publish",
        "Publish unpublished package versions",
        ".release/latest-guard",
      ],
      ["publish-stable.yml", "publish", "Publish stable versions", ".release/latest-guard"],
      ["publish-cli.yml", "publish", "Publish the CLI", ".release/latest-guard"],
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
      const publishId = steps[publish]!.id!;
      expect(publishId, file).toBeTruthy();
      // Before publishing: no earlier write to these packages is still settling.
      const before = steps.findIndex(
        (step) => step.name === "Wait for earlier npm writes to settle",
      );
      expect(before, file).toBeLessThan(publish);
      expect(before, file).toBeGreaterThanOrEqual(publish - 3);
      expect(steps[before]!.run, file).toContain(
        `bun ${controller}/scripts/npm-latest-guard.ts settle`,
      );
      expect(steps[before]!.run, file).not.toContain("--after-publish");
      // After publishing, even a failed or cancelled one: this run's writes settled.
      const after = steps.findIndex(
        (step) => step.name === "Wait for this publication to settle on npm",
      );
      expect(after, file).toBeGreaterThan(publish);
      expect(steps[after]!.if, file).toBe(
        `always() && contains(fromJSON('["success","failure","cancelled"]'), steps.${publishId}.outcome)`,
      );
      expect(steps[after]!.run, file).toContain("npm-latest-guard.ts settle --after-publish");
      // publish-cli-only refuses a CLI that is not newer than npm latest itself.
      if (file === "publish-cli.yml") {
        expect(steps[after]!.run, file).toContain("--cli-only");
        continue;
      }
      // The source records whether it may have written the best-effort CLI.
      const receipt = "opengeni-cli-publication.json";
      expect(steps[publish]!.env?.OPENGENI_CLI_PUBLISH_RECEIPT, file).toBe(
        `\${{ runner.temp }}/${receipt}`,
      );
      expect(steps[after]!.run, file).toContain(`--cli-receipt "$RUNNER_TEMP/${receipt}"`);
      // The legacy check reads latest only after earlier writes have settled.
      const check = steps.findIndex((step) => step.id === "latest-check");
      expect(check, file).toBeGreaterThan(before);
      expect(check, file).toBeLessThan(publish);
      expect(steps[check]!.run, file).toContain(
        `bun ${controller}/scripts/npm-latest-guard.ts check`,
      );
    }
  });
});

const hour = 60 * 60_000;
const now = Date.parse("2026-12-11T10:00:00Z");
const ago = (milliseconds: number) => new Date(now - milliseconds).toISOString();
const state = (
  latest: string | null,
  published: Record<string, string>,
  otherTagged: string[] = [],
  backfill: string | null = null,
): PackageState => ({ latest, otherTagged, backfill, published });

describe("npm writes settle around every stable publication", () => {
  test("a recent stable version above latest is still settling; a rollback is not", () => {
    const published = {
      "6.47.0": ago(30 * hour),
      "6.48.0": ago(20 * hour),
      "6.49.0": ago(2 * 60_000),
      "6.50.0-canary.1": ago(60_000),
    };
    expect(settlingVersions(state("6.48.0", published), now)).toEqual(["6.49.0"]);
    // Latest moved deliberately back from a version published long ago.
    expect(
      settlingVersions(state("6.47.0", { ...published, "6.49.0": ago(2 * hour) }), now),
    ).toEqual([]);
    expect(settlingVersions(state("6.49.0", published), now)).toEqual([]);
    // A new package whose first write has not set latest yet.
    expect(settlingVersions(state(null, { "6.49.0": ago(60_000) }), now)).toEqual(["6.49.0"]);
    // An unknown publish time counts as settling.
    expect(settlingVersions(state("6.48.0", { "6.49.0": "" }), now)).toEqual(["6.49.0"]);
    // A version another tag points at was written under that tag: a backfill,
    // or a version an operator rolled back and tagged.
    expect(settlingVersions(state("6.48.0", published, ["6.49.0"]), now)).toEqual([]);
  });

  test("an earlier backfill stays settled after the backfill tag moves on", async () => {
    // @opengeni/a is at 4.0.0, so two trains in a row backfill @opengeni/b
    // (latest 1.0.0), in either order; its backfill tag moved to the second,
    // leaving the first untagged above latest.
    for (const [first, second] of [
      ["2.0.0", "3.0.0"],
      ["3.0.0", "2.0.0"],
    ] as const) {
      const b = state(
        "1.0.0",
        { "1.0.0": ago(hour * 20), [first]: ago(5 * 60_000), [second]: ago(60_000) },
        [second],
        second,
      );
      expect(settlingVersions(b, now)).toEqual([]);
      const sleeps: number[] = [];
      await awaitSettled(
        [{ name: "@opengeni/b", version: second, mustAppear: true }],
        async () => b,
        { log: () => {}, sleep: async (ms) => void sleeps.push(ms), now: () => now, timeoutMs: 0 },
      );
      expect(sleeps).toEqual([]);
    }
    // A stable version published after the backfill is still settling.
    expect(
      settlingVersions(
        state(
          "1.0.0",
          { "1.0.0": ago(hour), "2.0.0": ago(5 * 60_000), "3.0.0": ago(60_000) },
          ["2.0.0"],
          "2.0.0",
        ),
        now,
      ),
    ).toEqual(["3.0.0"]);
  });

  test("a newer canary tag does not hide a stable write still settling", async () => {
    // Canary publishing does not hold the stable lock, so its tag vouches for nothing.
    const sdk = state(
      "1.0.0",
      { "1.0.0": ago(hour * 20), "3.0.0": ago(5 * 60_000), "4.0.0-canary.1": ago(60_000) },
      ["4.0.0-canary.1"],
    );
    expect(settlingVersions(sdk, now)).toEqual(["3.0.0"]);
    await expect(
      awaitSettled(
        [{ name: "@opengeni/sdk", version: "2.0.0", mustAppear: false }],
        async () => sdk,
        {
          log: () => {},
          sleep: async () => {},
          now: () => now,
          timeoutMs: 0,
        },
      ),
    ).rejects.toThrow("@opengeni/sdk: npm latest 1.0.0 is below 3.0.0");
  });

  test("a successful backfill above a package's latest is settled", async () => {
    // @opengeni/a is at 3.0.0, so a 2.0.0 train publishes every package as
    // backfill; @opengeni/b's 2.0.0 then sits above its latest 1.0.0 by design.
    const states: Record<string, PackageState> = {
      "@opengeni/a": state("3.0.0", { "2.0.0": ago(60_000), "3.0.0": ago(hour) }, ["2.0.0"]),
      "@opengeni/b": state("1.0.0", { "1.0.0": ago(hour), "2.0.0": ago(60_000) }, ["2.0.0"]),
    };
    const sleeps: number[] = [];
    await awaitSettled(
      [
        { name: "@opengeni/a", version: "2.0.0", mustAppear: true },
        { name: "@opengeni/b", version: "2.0.0", mustAppear: true },
      ],
      async (name) => states[name]!,
      { log: () => {}, sleep: async (ms) => void sleeps.push(ms), now: () => now, timeoutMs: 0 },
    );
    expect(sleeps).toEqual([]);
  });

  test("waits for an earlier writer's late write before this one reads latest", async () => {
    const sdk: PackageState[] = [
      state("6.48.0", { "6.48.0": ago(hour * 20), "6.49.0": ago(60_000) }),
      state("6.49.0", { "6.48.0": ago(hour * 20), "6.49.0": ago(70_000) }),
    ];
    const logs: string[] = [];
    const sleeps: number[] = [];
    await awaitSettled(
      [{ name: "@opengeni/sdk", version: "6.50.0", mustAppear: false }],
      async () => (sdk.length > 1 ? sdk.shift()! : sdk[0]!),
      {
        log: (message) => logs.push(message),
        sleep: async (ms) => void sleeps.push(ms),
        now: () => now,
      },
    );
    expect(sleeps).toEqual([10_000]);
    expect(logs).toEqual([
      "Waiting for npm to settle: @opengeni/sdk: npm latest 6.48.0 is below 6.49.0, published in the last hour",
    ]);
  });

  test("after a partial publish, waits for written versions; one npm never shows fails", async () => {
    let clock = now;
    const states: Record<string, PackageState[]> = {
      // Accepted, then shown and moved latest a poll later.
      "@opengeni/sdk": [
        state("6.48.0", { "6.48.0": ago(hour) }),
        state("6.49.0", { "6.48.0": ago(hour), "6.49.0": ago(0) }),
      ],
      // The publish failed before this one.
      "@opengeni/contracts": [state("6.48.0", { "6.48.0": ago(hour) })],
    };
    const logs: string[] = [];
    const settled = awaitSettled(
      [
        { name: "@opengeni/sdk", version: "6.49.0", mustAppear: true },
        { name: "@opengeni/contracts", version: "6.49.0", mustAppear: true },
      ],
      async (name) => {
        const queue = states[name]!;
        return queue.length > 1 ? queue.shift()! : queue[0]!;
      },
      {
        log: (message) => logs.push(message),
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
        timeoutMs: 30_000,
      },
    );
    // This run may have written it, and npm may still be hiding the write:
    // unconfirmed, so it fails rather than letting the next writer through.
    await expect(settled).rejects.toThrow(
      "npm has not settled: @opengeni/contracts@6.49.0: npm does not show it, so this run's " +
        "write is unconfirmed. Check npm before approving another stable npm publication",
    );
    expect(logs).toEqual([
      "Waiting for npm to settle: @opengeni/sdk@6.49.0: npm does not show it, so this run's write " +
        "is unconfirmed; @opengeni/contracts@6.49.0: npm does not show it, so this run's write is " +
        "unconfirmed",
    ]);
  });

  test("a write still settling or an unreadable package fails at the deadline", async () => {
    let clock = now;
    const options = {
      log: () => {},
      sleep: async (ms: number) => {
        clock += ms;
      },
      now: () => clock,
      timeoutMs: 30_000,
    };
    await expect(
      awaitSettled(
        [{ name: "opengeni", version: "6.49.0", mustAppear: true }],
        async () => state("6.48.0", { "6.48.0": ago(hour * 9), "6.49.0": ago(0) }),
        options,
      ),
    ).rejects.toThrow(
      "npm has not settled: opengeni: npm latest 6.48.0 is below 6.49.0, published in the " +
        "last hour. Check npm before approving another stable npm publication",
    );
    clock = now;
    await expect(
      awaitSettled(
        [{ name: "opengeni", version: "6.49.0", mustAppear: false }],
        async () => {
          throw new Error("registry unreachable");
        },
        options,
      ),
    ).rejects.toThrow("npm has not settled: opengeni@6.49.0: registry unreachable");
  });

  test("settle checks the planned packages and the CLI; a CLI is exempt only if never written", async () => {
    const root = sourceTree("6.49.0");
    const receipt = join(root, "plan.json");
    const cliReceipt = join(root, "cli.json");
    writeFileSync(receipt, plan([{ name: "@opengeni/sdk", version: "6.49.0", state: "pending" }]));
    const fresh = new Date().toISOString();
    const after = ["settle", "--after-publish", "--root", root, "--plan", receipt];
    const withReceipt = [...after, "--cli-receipt", cliReceipt];
    const writeCliReceipt = (version: string | null, mayHaveWritten: boolean) =>
      writeFileSync(cliReceipt, JSON.stringify({ name: "opengeni", version, mayHaveWritten }));
    try {
      // The CLI write is still settling: the scoped run waits for it too.
      const settling = cliDeps({}, [], {
        "@opengeni/sdk": state("6.49.0", { "6.49.0": fresh }),
        opengeni: state("6.48.0", { "6.48.0": ago(hour), "6.49.0": fresh }),
      });
      await expect(runCli(after, settling.deps)).rejects.toThrow(
        "opengeni: npm latest 6.48.0 is below 6.49.0",
      );
      // npm does not show the CLI. Without a receipt (a source from before
      // receipts), or when the CLI may have been written (a staged write npm
      // hides), the write is unconfirmed.
      const hidden = cliDeps({}, [], {
        "@opengeni/sdk": state("6.49.0", { "6.49.0": fresh }),
        opengeni: state("6.48.0", { "6.48.0": ago(hour) }),
      });
      const unconfirmed =
        "opengeni@6.49.0: npm does not show it, so this run's write is unconfirmed";
      await expect(runCli(after, hidden.deps)).rejects.toThrow(unconfirmed);
      await expect(runCli(withReceipt, hidden.deps)).rejects.toThrow(unconfirmed);
      writeCliReceipt("6.49.0", true);
      await expect(runCli(withReceipt, hidden.deps)).rejects.toThrow(unconfirmed);
      // A receipt for another version proves nothing.
      writeCliReceipt("6.48.1", false);
      await expect(runCli(withReceipt, hidden.deps)).rejects.toThrow(unconfirmed);
      // npm certainly has no write of this run: the best-effort CLI may be absent.
      writeCliReceipt("6.49.0", false);
      expect(await runCli(withReceipt, hidden.deps)).toBe(0);
      expect(hidden.out).toEqual(["npm has settled for 2 packages"]);
      writeCliReceipt(null, false);
      expect(await runCli(withReceipt, hidden.deps)).toBe(0);
      // Before publishing nothing has to appear.
      expect(await runCli(["settle", "--root", root, "--plan", receipt], hidden.deps)).toBe(0);
      // publish-cli always requires its CLI.
      await expect(
        runCli(["settle", "--after-publish", "--root", root, "--cli-only"], hidden.deps),
      ).rejects.toThrow(unconfirmed);
      expect(
        await runCli(["settle", "--root", root, "--cli-only", "--plan", receipt], hidden.deps),
      ).toBe(2);
      expect(
        await runCli(
          ["settle", "--root", root, "--plan", receipt, "--cli-receipt", cliReceipt],
          hidden.deps,
        ),
      ).toBe(2);
      expect(
        await runCli(
          ["settle", "--after-publish", "--root", root, "--cli-only", "--cli-receipt", cliReceipt],
          hidden.deps,
        ),
      ).toBe(2);
      expect(await runCli(["check", "--root", root, "--after-publish"], hidden.deps)).toBe(2);
      expect(
        await runCli(["check", "--root", root, "--cli-receipt", cliReceipt], hidden.deps),
      ).toBe(2);
      const noCli = sourceTree(null);
      try {
        expect(await runCli(["settle", "--root", noCli, "--cli-only"], hidden.deps)).toBe(2);
      } finally {
        rmSync(noCli, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reads the full package document uncached; a missing package is null", async () => {
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      return url.includes("%40opengeni%2Fsdk")
        ? Response.json({
            "dist-tags": { latest: "6.48.0", canary: "6.49.1-canary.1", backfill: "6.47.1" },
            versions: { "6.47.1": {}, "6.48.0": {}, "6.49.1-canary.1": {} },
            time: {
              created: ago(hour),
              "6.47.1": ago(hour),
              "6.48.0": ago(hour),
              "6.49.1-canary.1": ago(0),
            },
          })
        : Response.json({ error: "Not found" }, { status: 404 });
    };
    expect(await registryPackageState("@opengeni/sdk", request)).toEqual({
      latest: "6.48.0",
      otherTagged: ["6.49.1-canary.1", "6.47.1"],
      backfill: "6.47.1",
      published: { "6.47.1": ago(hour), "6.48.0": ago(hour), "6.49.1-canary.1": ago(0) },
    });
    expect(await registryPackageState("@opengeni/new-package", request)).toBeNull();
    expect(urls[0]).toBe("https://registry.npmjs.org/%40opengeni%2Fsdk?write=true");
  });
});
