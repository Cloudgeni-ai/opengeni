import { test, expect } from "bun:test";
import {
  agentChanged,
  agentCiPaths,
  docsOnly,
  isVersionPr,
  mainReleaseApprovalOnly,
  priorityHold,
  supersededPrRuns,
  supersededVersionValidationRuns,
} from "./github-pr-ci";
const run = (id: number, path: string, event = "push", head_branch = "main") => ({
  id,
  path,
  event,
  head_branch,
  head_sha: "a".repeat(40),
  status: "in_progress",
  run_attempt: 1,
  pull_requests: [{ number: 42 }],
});
test("non-document files under docs never skip source checks", () => {
  for (const path of ["docs/off.ts", "docs/a.sh", "docs/config.json"])
    expect(docsOnly([path])).toBe(false);
  expect(docsOnly(["docs/guide.md", "README.md"])).toBe(true);
});
test("cancellation selects only older heads of the exact PR CI workflow", () => {
  const runs = [
    run(1, ".github/workflows/pr-ci.yml", "pull_request", "feature"),
    run(2, ".github/workflows/ci.yml"),
    run(3, ".github/workflows/ci.yml", "push", "batch/0123456789ab"),
    {
      ...run(4, ".github/workflows/pr-ci.yml", "pull_request", "feature"),
      pull_requests: [{ number: 43 }],
    },
    {
      ...run(5, ".github/workflows/pr-ci.yml", "pull_request", "feature"),
      head_sha: "b".repeat(40),
    },
  ];
  expect(supersededPrRuns(runs, 42, "b".repeat(40), false)).toEqual([1]);
});
test("Version dispatch supersession cannot select main or batch runs", () => {
  expect(
    supersededPrRuns(
      [
        run(1, ".github/workflows/pr-ci.yml", "workflow_dispatch", "changeset-release/main"),
        run(2, ".github/workflows/ci.yml", "workflow_dispatch", "main"),
        run(3, ".github/workflows/pr-ci.yml", "workflow_dispatch", "other"),
      ],
      42,
      "b".repeat(40),
      true,
    ),
  ).toEqual([1]);
});
test("Version dispatch runs belong only to a verified Version PR, not to a branch name", () => {
  const dispatch = run(
    1,
    ".github/workflows/pr-ci.yml",
    "workflow_dispatch",
    "changeset-release/main",
  );
  expect(supersededPrRuns([dispatch], 42, "b".repeat(40), false)).toEqual([]);
  const repo = "owner/repo",
    version = {
      head: { ref: "changeset-release/main", repo: { full_name: repo } },
      user: { login: "github-actions[bot]" },
    };
  expect(isVersionPr(version, repo)).toBe(true);
  expect(
    isVersionPr({ ...version, head: { ...version.head, repo: { full_name: "fork/repo" } } }, repo),
  ).toBe(false);
  expect(isVersionPr({ ...version, head: { ...version.head, repo: null } }, repo)).toBe(false);
  expect(isVersionPr({ ...version, user: { login: "contributor" } }, repo)).toBe(false);
  expect(isVersionPr({ ...version, head: { ...version.head, ref: "feature" } }, repo)).toBe(false);
});
test("Version validation yields to main and batch CI only", () => {
  const main = { run: run(1, ".github/workflows/ci.yml"), jobs: [] };
  const batch = {
    run: run(2, ".github/workflows/ci.yml", "push", "batch/0123456789ab"),
    jobs: [{ name: "unit", status: "queued", conclusion: null }],
  };
  expect(priorityHold([main], 3)).toContain("main");
  expect(priorityHold([batch], 3)).toContain("batch");
  expect(priorityHold([batch], 2)).toBeNull();
  const production = { ...batch, run: run(5, ".github/workflows/ci.yml", "push", "production") };
  expect(priorityHold([production], 3)).toBeNull();
  const pullRequest = { ...batch, run: run(6, ".github/workflows/pr-ci.yml", "pull_request") };
  expect(priorityHold([pullRequest], 3)).toBeNull();
});
test("pre-fanout and unknown job states hold; proven approval waits do not", () => {
  const r = run(1, ".github/workflows/ci.yml");
  for (const status of ["queued", "in_progress", "pending", "requested", "mystery"])
    expect(
      priorityHold([{ run: r, jobs: [{ name: "job", status, conclusion: null }] }], 2),
    ).not.toBeNull();
  expect(
    priorityHold(
      [
        {
          run: r,
          jobs: [
            { name: "test", status: "completed", conclusion: "success" },
            { name: "deploy", status: "waiting", conclusion: null },
          ],
        },
      ],
      2,
    ),
  ).toBeNull();
  expect(priorityHold([{ run: r, jobs: [] }], 1)).toBeNull();
});
test("main public-release approval tail with pending descendants is zero demand", () => {
  const main = { ...run(1, ".github/workflows/ci.yml"), status: "waiting" };
  const tail = [
    { id: 10, name: "test", status: "completed", conclusion: "success" },
    { id: 11, name: "Build API workload image", status: "waiting", conclusion: null },
    { id: 12, name: "Deploy staging", status: "pending", conclusion: null },
  ];
  const job = (patch: Record<string, unknown>, index = 1) =>
    tail.map((j, i) => (i === index ? { ...j, ...patch } : j));
  expect(mainReleaseApprovalOnly(main, tail)).toBe(true);
  expect(priorityHold([{ run: main, jobs: tail }], 99)).toBeNull();
  for (const jobs of [
    [],
    job({ name: "Deploy production" }),
    job({ status: "queued" }, 2),
    job({ status: "in_progress" }, 0),
    job({ status: "requested" }, 2),
    job({ status: "mystery" }, 2),
    job({ id: 10 }, 2),
    job({ id: 0 }, 2),
    job({ id: undefined }, 0),
    [...tail, { id: 13, name: "Build API workload image", status: "waiting", conclusion: null }],
  ]) {
    expect(mainReleaseApprovalOnly(main, jobs)).toBe(false);
    expect(priorityHold([{ run: main, jobs }], 99)).toContain("main run 1");
  }
  // Run status must itself be waiting; listed demand is never re-read as idle.
  expect(mainReleaseApprovalOnly({ ...main, status: "in_progress" }, tail)).toBe(false);
  // The release-tail proof applies only to main push CI: Batch handling is unchanged.
  const batch = {
    ...run(2, ".github/workflows/ci.yml", "push", "batch/0123456789ab"),
    status: "waiting",
  };
  expect(priorityHold([{ run: batch, jobs: tail }], 99)).toContain("batch run 2");
  expect(
    priorityHold([{ run: batch, jobs: tail.filter((j) => j.status !== "pending") }], 99),
  ).toBeNull();
});
test("docs-only filters never hide code/workflow/renamed source", () => {
  expect(docsOnly(["README.md", "docs/guide.md"])).toBe(true);
  for (const paths of [
    [],
    ["docs/x.md", "src/x.ts"],
    [".github/workflows/pr-ci.yml"],
    ["packages/x/README.md"],
    ["docs/x.md", "old.ts"],
  ])
    expect(docsOnly(paths)).toBe(false);
});
test("legacy full Version validation cancellation is exact-title bound, never main push", () => {
  const old = {
    ...run(10, ".github/workflows/ci.yml", "workflow_dispatch", "main"),
    display_title: `Version PR 42 head ${"a".repeat(40)}`,
  };
  expect(
    supersededVersionValidationRuns(
      [
        old,
        { ...old, id: 11, event: "push" },
        { ...old, id: 12, display_title: `Version PR 43 head ${"a".repeat(40)}` },
        { ...old, id: 13, display_title: `Version PR 42 head ${"b".repeat(40)}` },
        { ...old, id: 14, path: ".github/workflows/pr-ci.yml" },
      ],
      42,
      "b".repeat(40),
    ),
  ).toEqual([10]);
});

test("agent changes select Agent CI by its own main trigger paths", () => {
  const patterns = agentCiPaths();
  expect(patterns).toContain("agent/**");
  expect(patterns).toContain(".github/workflows/agent-ci.yml");
  expect(agentChanged(["agent/crates/opengeni-agent/src/main.rs"], patterns)).toBe(true);
  expect(agentChanged(["docs/x.md", ".github/workflows/agent-ci.yml"], patterns)).toBe(true);
  expect(agentChanged(["packages/browserd/src/cua/x.ts"], patterns)).toBe(true);
  for (const paths of [
    [],
    ["apps/api/src/x.ts"],
    ["docs/agent.md"],
    ["packages/browserd/src/x.ts"],
  ])
    expect(agentChanged(paths, patterns)).toBe(false);
});
