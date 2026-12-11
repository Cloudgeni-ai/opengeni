import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKFILL_DIST_TAG,
  type CliDeps,
  type PackageDocument,
  latestToRestore,
  pendingPlanPackages,
  registryDocument,
  registryLatest,
  releaseDistTag,
  restoreLatest,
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

const minute = 60_000;
const since = new Date("2026-12-11T08:00:00Z");
const at = (offsetMinutes: number) =>
  new Date(since.getTime() + offsetMinutes * minute).toISOString();

function document(latest: string | null, published: Record<string, string>): PackageDocument {
  return { latest, versions: Object.keys(published), time: { created: at(-9999), ...published } };
}

function plan(entries: { name: string; version: string; state: string }[]): string {
  return JSON.stringify({ schemaVersion: 1, phase: "plan", packages: entries });
}

function cliDeps(
  latest: Record<string, string | null>,
  documents: Record<string, PackageDocument | null>,
) {
  const out: string[] = [];
  const err: string[] = [];
  const writes: string[] = [];
  const deps: CliDeps = {
    readLatest: async (name) => latest[name] ?? null,
    readDocument: async (name) => documents[name] ?? null,
    setLatest: async (name, version) => {
      writes.push(`${name}@${version}`);
    },
    stdout: (message) => out.push(message),
    stderr: (message) => err.push(message),
  };
  return { deps, out, err, writes };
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
      const { deps, err } = cliDeps(
        { "@opengeni/sdk": "6.44.0", "@opengeni/contracts": "6.48.0" },
        {},
      );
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
      const published = cliDeps(
        { "@opengeni/sdk": "6.48.0", opengeni: "6.48.0" },
        { opengeni: document("6.48.0", { "6.44.0": at(-500), "6.48.0": at(-100) }) },
      );
      expect(await runCli(["check", "--root", root, "--plan", receipt], published.deps)).toBe(0);
      expect(pendingPlanPackages(readFileSync(receipt, "utf8"))).toEqual([
        { name: "@opengeni/new-package", version: "6.44.0" },
      ]);
      // An unpublished lower CLI would be tagged latest by a pre-guard source.
      const unpublished = cliDeps(
        { opengeni: "6.48.0" },
        { opengeni: document("6.48.0", { "6.48.0": at(-100) }) },
      );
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
});

describe("npm latest after overlapping publications", () => {
  test("restores the higher version a concurrent publication lost to this one", () => {
    // This run read latest 6.47.0 and tagged 6.48.0; meanwhile another run
    // published 6.49.0 as latest, and this run's write moved latest back.
    const raced = document("6.48.0", {
      "6.47.0": at(-600),
      "6.48.0": at(4),
      "6.49.0": at(2),
      "6.50.0-canary.1": at(3),
    });
    expect(latestToRestore(raced, since)).toBe("6.49.0");
    // Nothing published during the run is higher than latest.
    expect(latestToRestore(document("6.49.0", { "6.48.0": at(4), "6.49.0": at(2) }), since)).toBe(
      null,
    );
    // A deliberate earlier rollback (6.49.0 published before this run) stays.
    expect(latestToRestore(document("6.48.0", { "6.48.0": at(4), "6.49.0": at(-60) }), since)).toBe(
      null,
    );
    // The runner clock may be ahead of npm's by up to two minutes.
    expect(latestToRestore(document("6.48.0", { "6.48.0": at(4), "6.49.0": at(-1) }), since)).toBe(
      "6.49.0",
    );
    expect(latestToRestore(document(null, { "6.48.0": at(4) }), since)).toBe("6.48.0");
  });

  test("restore moves latest only where needed and reports it", async () => {
    const root = sourceTree("6.48.0");
    try {
      const { deps, out, writes } = cliDeps(
        {},
        {
          "@opengeni/sdk": document("6.48.0", { "6.48.0": at(4), "6.49.0": at(2) }),
          opengeni: document("6.49.0", { "6.48.0": at(4), "6.49.0": at(2) }),
        },
      );
      const receipt = join(root, "plan.json");
      writeFileSync(
        receipt,
        plan([
          { name: "@opengeni/sdk", version: "6.48.0", state: "pending" },
          { name: "@opengeni/new-package", version: "6.48.0", state: "pending" },
        ]),
      );
      const args = ["restore", "--root", root, "--plan", receipt, "--since", since.toISOString()];
      expect(await runCli(args, deps)).toBe(0);
      expect(writes).toEqual(["@opengeni/sdk@6.49.0"]);
      expect(out.at(-1)).toBe("Moved npm latest up again for 1 packages");
      const cliOnly = cliDeps({}, { opengeni: document("6.48.0", { "6.49.0": at(1) }) });
      expect(
        await runCli(
          ["restore", "--root", root, "--cli-only", "--since", since.toISOString()],
          cliOnly.deps,
        ),
      ).toBe(0);
      expect(cliOnly.writes).toEqual(["opengeni@6.49.0"]);
      expect(await runCli(["restore", "--root", root, "--cli-only"], cliOnly.deps)).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed latest move fails the restore", async () => {
    await expect(
      restoreLatest([{ name: "@opengeni/sdk", version: "6.48.0" }], since, {
        readDocument: async () => document("6.48.0", { "6.49.0": at(1) }),
        setLatest: async () => {
          throw new Error("npm dist-tag add failed");
        },
        log: () => {},
      }),
    ).rejects.toThrow("npm dist-tag add failed");
  });

  test("reads the full package document uncached; a missing package has none", async () => {
    const urls: string[] = [];
    const request = async (url: string) => {
      urls.push(url);
      if (url.includes("%40opengeni%2Fsdk")) {
        return Response.json({
          "dist-tags": { latest: "6.48.0" },
          versions: { "6.48.0": {} },
          time: { created: at(-1), "6.48.0": at(0) },
        });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    };
    expect(await registryDocument("@opengeni/sdk", request)).toEqual({
      latest: "6.48.0",
      versions: ["6.48.0"],
      time: { created: at(-1), "6.48.0": at(0) },
    });
    expect(await registryDocument("@opengeni/new-package", request)).toBeNull();
    expect(urls[0]).toBe("https://registry.npmjs.org/%40opengeni%2Fsdk?write=true");
  });

  test("the script starts and rejects an unknown mode", () => {
    const result = spawnSync("bun", [join(repoRoot, "scripts/npm-latest-guard.ts"), "bogus"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Unknown mode bogus");
  });

  test("every stable writer checks and restores npm latest from its own commit", () => {
    type Step = { name?: string; id?: string; if?: string; run?: string };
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
      const workflow = Bun.YAML.parse(
        readFileSync(join(repoRoot, ".github/workflows", file), "utf8"),
      ) as { jobs: Record<string, { steps: Step[] }> };
      const steps = workflow.jobs[jobName]!.steps;
      const find = (name: string) => steps.findIndex((step) => step.name === name);
      const publish = find(publishName);
      const check = steps.findIndex((step) => step.id === "latest-check");
      const restore = find("Keep npm latest at the highest version published meanwhile");
      expect(publish, file).toBeGreaterThan(0);
      expect(check, file).toBeGreaterThanOrEqual(0);
      expect(check, file).toBeLessThan(publish);
      expect(restore, file).toBeGreaterThan(publish);
      expect(steps[restore]!.run, file).toContain(
        `bun ${controller}/scripts/npm-latest-guard.ts restore`,
      );
      expect(steps[restore]!.run, file).toContain('--since "$SINCE"');
      if (file !== "publish-cli.yml") {
        expect(steps[check]!.run, file).toContain(
          `bun ${controller}/scripts/npm-latest-guard.ts check`,
        );
      }
    }
  });
});
