// opengeni:test-saturates-cpu (each replay builds the repository dependency graph)
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Replays PRs that passed PR CI and then failed a batch on tests PR CI never
 * selected, through the same two commands PR CI runs (impact.ts, then
 * pr-fast-plan.ts), and requires the tests Batch failed on to be selected.
 * A unit test counts as selected when the fast checks or the shared-module
 * shards run it. Each also requires the PR's own changed unit test files to
 * run.
 */
type Escape = {
  name: string;
  diff: string;
  diffPaths?: string[];
  changedFiles: string[];
  missedUnitTests: string[];
  missedE2eTests: string[];
};

const FIXTURES = "scripts/ci/fixtures/pr-ci-escapes";
const { escapes } = JSON.parse(readFileSync(join(FIXTURES, "escapes.json"), "utf8")) as {
  escapes: Escape[];
};

/** Only the sections of a unified diff for the given paths. */
function diffSections(diff: string, paths: readonly string[]) {
  return diff
    .split(/^(?=diff --git )/m)
    .filter((section) => paths.some((path) => section.startsWith(`diff --git a/${path} `)))
    .join("");
}

async function run(command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}:\n${stderr}\n${stdout}`);
}

async function replay(escape: Escape, directory: string) {
  const files = join(directory, "files.txt");
  const impact = join(directory, "impact.json");
  const plan = join(directory, "pr-plan.json");
  const diff = join(directory, "change.diff");
  writeFileSync(files, `${escape.changedFiles.join("\n")}\n`);
  const recorded = readFileSync(join(FIXTURES, escape.diff), "utf8");
  writeFileSync(diff, escape.diffPaths ? diffSections(recorded, escape.diffPaths) : recorded);
  await run(["bun", "scripts/ci/impact.ts", "--files", files, "--output", impact]);
  await run(["bun", "scripts/ci/pr-fast-plan.ts", "--plan", impact, "--output", plan], {
    OPENGENI_PR_DIFF_FILE: diff,
  });
  return {
    batch: JSON.parse(readFileSync(impact, "utf8")) as { unitTests: string[]; e2eTests: string[] },
    pr: JSON.parse(readFileSync(plan, "utf8")) as {
      unitTests: string[];
      prSharedUnitTests: string[];
      e2eTests: string[];
    },
  };
}

describe("PR CI selects the tests that escaped it into a batch", () => {
  test("every recorded escape", async () => {
    const root = mkdtempSync(join(tmpdir(), "pr-ci-escapes-"));
    try {
      const results = await Promise.all(
        escapes.map(async (escape, index) => {
          const directory = join(root, String(index));
          mkdirSync(directory);
          return { escape, ...(await replay(escape, directory)) };
        }),
      );
      const missing: string[] = [];
      for (const { escape, batch, pr } of results) {
        const unit = new Set([...pr.unitTests, ...pr.prSharedUnitTests]);
        const e2e = new Set(pr.e2eTests);
        // A test removed from the tree since can no longer escape.
        const present = (path: string) => existsSync(path);
        const own = escape.changedFiles.filter((path) => batch.unitTests.includes(path));
        const wanted = [...new Set([...escape.missedUnitTests, ...own])].filter(present);
        const wantedE2e = escape.missedE2eTests.filter(present);
        expect(wanted.length + wantedE2e.length).toBeGreaterThan(0);
        // Batch selects them, so the PR may.
        for (const path of wanted) expect(batch.unitTests).toContain(path);
        for (const path of wantedE2e) expect(batch.e2eTests).toContain(path);
        for (const path of wanted.filter((candidate) => !unit.has(candidate)))
          missing.push(`${escape.name}: unit ${path}`);
        for (const path of wantedE2e.filter((candidate) => !e2e.has(candidate)))
          missing.push(`${escape.name}: e2e ${path}`);
      }
      expect(missing).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);
});
