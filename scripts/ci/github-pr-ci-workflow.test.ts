import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { GENERATED_ARTIFACT_CHECKS } from "./check-generated-artifacts";
import { PR_PATCH_SHARDS, PR_SHARED_SHARD_CAP } from "./pr-fast-plan";

const workflow = (name: string) =>
  Bun.YAML.parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")) as any;

test("PR-only capped selection precedes unit count; selected failures still fail aggregate", () => {
  const { jobs } = workflow("pr-ci");
  const plan = jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  expect(plan).toContain(
    'pr-fast-plan.ts --plan "$RUNNER_TEMP/pr-impact.json" --output "$RUNNER_TEMP/pr-plan.json"',
  );
  expect(plan.indexOf("pr-fast-plan.ts")).toBeLessThan(plan.indexOf("unit_count="));
  const units = jobs.fast.steps.find((step: any) => step.name === "Test every selected unit file");
  expect(units.if).toBe(
    "${{ needs.plan.outputs.docs_only != 'true' && needs.plan.outputs.unit_count != '0' }}",
  );
  expect(units["continue-on-error"]).toBeUndefined();
  expect(units.run).toContain("set -euo pipefail");
  expect(jobs.ready.steps[0].run).toContain('test "$FAST" = success');
  expect(JSON.stringify(workflow("ci"))).not.toContain("pr-fast-plan.ts");
});

test("PR CI reserves a bounded PR lane without cancelling main or batch", () => {
  const pr = workflow("pr-ci");
  expect(pr.concurrency.queue).toBeUndefined();
  expect(pr.concurrency["cancel-in-progress"]).toBe(true);
  expect(pr.concurrency.group).toBe(
    "pr-ci-${{ github.event.pull_request.number || inputs.pr_number }}",
  );
  expect(pr.permissions).toEqual({ contents: "read", actions: "read", "pull-requests": "read" });
  expect(pr.on.pull_request.branches).toEqual(["main"]);
  expect(
    pr.jobs.plan.steps.some((s: any) => /github-pr-ci.ts (priority|admit-fast)/.test(s.run ?? "")),
  ).toBe(false);
  expect(Object.keys(pr.jobs).sort()).toEqual([
    "agent",
    "browser",
    "e2e",
    "fast",
    "fault-injection",
    "plan",
    "postgres-orchestrator",
    "react",
    "ready",
    "shared",
  ]);
  expect(pr.jobs.fast.needs).toBe("plan");
  expect(pr.jobs.fast["timeout-minutes"]).toBe(15);
  expect(pr.jobs.fast.strategy).toBeUndefined();
  expect(pr.jobs.plan.concurrency).toBeUndefined();
  expect(pr.jobs.fast.concurrency).toBeUndefined();
});

test("actual concurrency expression isolates PRs and matches dispatch", () => {
  const group = String(workflow("pr-ci").concurrency.group);
  const expression = group.slice(group.indexOf("${{") + 3, group.lastIndexOf("}}"));
  // Evaluate this authored expression's restricted function subset, not a
  // second implementation of the bucket algorithm. actionlint checks GHA syntax.
  const evaluate = new Function("github", "inputs", `return (${expression});`);
  const bucket = (number: number, dispatch: boolean) =>
    evaluate(
      { event: { pull_request: { number: dispatch ? undefined : number } } },
      { pr_number: dispatch ? String(number) : undefined },
    );
  const buckets = new Set<string>();
  for (let number = 1; number <= 1000; number++) {
    const actual = String(bucket(number, false));
    expect(actual).toBe(String(number));
    expect(String(bucket(number, true))).toBe(actual);
    buckets.add(actual);
  }
  expect(buckets.size).toBe(1000);
  expect(workflow("pr-ci").jobs.fast.strategy).toBeUndefined();
});

test("required aggregate covers docs and every selected job at exact head", () => {
  const { jobs } = workflow("pr-ci");
  expect(jobs.fast.steps.some((s: any) => s.run === "bun run lint")).toBe(true);
  expect(jobs.ready.name).toBe("PR CI");
  expect(jobs.ready.needs).toEqual([
    "plan",
    "fast",
    "shared",
    "react",
    "e2e",
    "browser",
    "postgres-orchestrator",
    "fault-injection",
    "agent",
  ]);
  expect(jobs.ready.if).toBe("${{ always() }}");
  const aggregate = jobs.ready.steps[0].run;
  for (const required of [
    'test "$PLAN" = success',
    'test "$FAST" = success',
    'if [ "$SHARED_SELECTED" = true ]; then test "$SHARED" = success; else test "$SHARED" = skipped; fi',
    'if [ "$REACT_SELECTED" = true ]; then test "$REACT" = success; else test "$REACT" = skipped; fi',
    'if [ "$E2E_COUNT" = 0 ]; then test "$E2E" = skipped; else test "$E2E" = success; fi',
    'if [ "$BROWSER_LANE_COUNT" = 0 ]; then test "$BROWSER" = skipped; else test "$BROWSER" = success; fi',
    'if [ "$INTEGRATION_COUNT" = 0 ]; then test "$POSTGRES_ORCHESTRATOR" = skipped; else test "$POSTGRES_ORCHESTRATOR" = success; fi',
    'if [ "$FAULT_INJECTION_SELECTED" = true ]; then test "$FAULT_INJECTION" = success; else test "$FAULT_INJECTION" = skipped; fi',
    'if [ "$AGENT_SELECTED" = true ]; then test "$AGENT" = success; else test "$AGENT" = skipped; fi',
  ])
    expect(aggregate).toContain(required);
  expect(jobs.ready.steps[0].env.REACT_SELECTED).toBe(
    "${{ needs.plan.outputs.docs_only != 'true' && needs.plan.outputs.react_clean == 'true' }}",
  );
  expect(jobs.ready.steps[0].env.SHARED_SELECTED).toBe(jobs.shared.if);
  expect(jobs.ready.steps[0].env.REACT_SELECTED).toBe(jobs.react.if);
  expect(jobs.fast.if).toBeUndefined();
  const commands = jobs.fast.steps.map((s: any) => s.run ?? "").join("\n");
  expect(commands).toContain("run-typecheck-plan.ts");
  expect(commands).not.toContain("--exclude generated-fonts");
  expect(readFileSync("scripts/ci/impact.ts", "utf8")).toContain('"generated-fonts"');
  for (const name of ["fast", "shared", "react"]) {
    expect(jobs[name]["runs-on"]).toBe("ubuntu-24.04");
    const checkout = jobs[name].steps.find((s: any) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout.with.ref).toBe("${{ needs.plan.outputs.head }}");
    expect(checkout.with["persist-credentials"]).toBe(false);
  }
  const units = jobs.fast.steps.find((s: any) => s.name === "Test every selected unit file");
  expect(units.if).toBe(
    "${{ needs.plan.outputs.docs_only != 'true' && needs.plan.outputs.unit_count != '0' }}",
  );
  expect(units.env.OPENGENI_REQUIRE_REAL_DB).toBe("1");
  expect(units.run).toContain("batch-setup.ts postgres");
  expect(units.run).toContain("run-unit-shard.ts");
});

test("PR shared-module tests run the plan's shards through the fast checks' unit runner", () => {
  const { jobs } = workflow("pr-ci");
  const job = jobs.shared;
  expect(job.needs).toBe("plan");
  expect(job.if).toBe(
    "${{ needs.plan.outputs.docs_only != 'true' && needs.plan.outputs.shared_count != '0' }}",
  );
  // Only a dependency-patch PR has more shards than the ordinary cap; those
  // are Batch's unit shards and get its limits.
  expect(PR_PATCH_SHARDS).toBeGreaterThan(PR_SHARED_SHARD_CAP);
  expect(job["timeout-minutes"]).toBe(workflow("ci").jobs["unit-shards"]["timeout-minutes"]);
  const shard = job.steps.find((s: any) => s.name === "Test the shared modules' direct unit files");
  expect(shard.env.SHARD_SECONDS).toBe(
    `\${{ matrix.total > ${PR_SHARED_SHARD_CAP} && 1200 || 840 }}`,
  );
  expect(shard.run).toContain('--timeout-seconds "$SHARD_SECONDS" --');
  expect(shard.run).toContain('exit "$code"');
  expect(job.strategy["fail-fast"]).toBe(false);
  expect(job.strategy.matrix.include).toBe("${{ fromJSON(needs.plan.outputs.shared_matrix) }}");
  const plan = jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  expect(plan.indexOf("pr-fast-plan.ts")).toBeLessThan(plan.indexOf("shared_count="));
  expect(plan).toContain(`jq '.prSharedUnitTests // [] | length' "$RUNNER_TEMP/pr-plan.json"`);
  expect(plan).toContain(
    `jq -c 'if (.prSharedMatrix // [] | length) == 0 then [{index:0,number:1,total:1}] else .prSharedMatrix end' "$RUNNER_TEMP/pr-plan.json"`,
  );
  expect(jobs.plan.outputs.shared_count).toBe("${{ steps.plan.outputs.shared_count }}");
  expect(jobs.plan.outputs.shared_matrix).toBe("${{ steps.plan.outputs.shared_matrix }}");
  // What ran and what was deferred to Batch shows in the run summary.
  expect(plan).toContain(`jq '.prSharedUnits // null' "$RUNNER_TEMP/pr-plan.json"`);
  // The fast checks' full-history checkout: unit files such as
  // migration-1007-signup-use-case-current.test.ts read origin/main.
  const checkout = (j: any) => j.steps.find((s: any) => s.uses?.startsWith("actions/checkout@"));
  expect(checkout(job).with).toEqual(checkout(jobs.fast).with);
  expect(checkout(job).with["fetch-depth"]).toBe(0);
  // Complete history without old file contents, which no job may lack silently:
  // scripts/ci/git-blobs.ts fetches the ones that are read.
  for (const j of [jobs.plan, jobs.fast, job]) {
    expect(checkout(j).with["fetch-depth"]).toBe(0);
    expect(checkout(j).with.filter).toBe("blob:none");
    // This workflow also runs heads older than git-blobs.ts, whose planners
    // select less when a read fails: they get the same checkout unfiltered.
    const older = "${{ hashFiles('scripts/ci/git-blobs.ts') == '' }}";
    const at = j.steps.indexOf(checkout(j));
    const [discard, full] = j.steps.slice(at + 1, at + 3);
    expect(discard).toMatchObject({ if: older, run: "rm -rf .git" });
    expect(full.if).toBe(older);
    expect(full.uses).toBe(checkout(j).uses);
    const { filter: _, ...unfiltered } = checkout(j).with;
    expect(full.with).toEqual(unfiltered);
  }
  expect(readFileSync("scripts/ci/pr-fast-plan.ts", "utf8")).toContain(
    "prSharedUnitTests: shared.unitTests",
  );
  // The fast checks' own unit setup and runner, over the shared selection.
  const fast = jobs.fast.steps.find((s: any) => s.name === "Test every selected unit file");
  const units = job.steps.find((s: any) => s.name === "Test the shared modules' direct unit files");
  expect(units.env.OPENGENI_REQUIRE_REAL_DB).toBe(fast.env.OPENGENI_REQUIRE_REAL_DB);
  expect(units.env.SHARD_INDEX).toBe("${{ matrix.index }}");
  expect(units.env.SHARD_TOTAL).toBe("${{ matrix.total }}");
  expect(units.run).toContain(
    `jq '{schemaVersion, unitTests: .prSharedUnitTests}' "$RUNNER_TEMP/pr-plan/pr-plan.json" > "$RUNNER_TEMP/pr-shared-plan.json"`,
  );
  expect(units.run).toContain("bun scripts/ci/batch-setup.ts postgres");
  expect(units.run).toContain(
    'bun scripts/ci/run-unit-shard.ts --plan "$RUNNER_TEMP/pr-shared-plan.json" --shard "$SHARD_INDEX" --shards "$SHARD_TOTAL"',
  );
  const tools = (j: any) => j.steps.find((s: any) => s.name === "Install pinned test tools");
  expect(tools(job).uses).toBe(tools(jobs.fast).uses);
  expect(tools(job).with).toEqual(tools(jobs.fast).with);
  // Batch's unit shards set no concurrency: resource-budget.ts's default.
  expect(job.env).toEqual({ OPENGENI_TEST_MAX_CONCURRENCY: "4" });
  expect(workflow("ci").jobs["unit-shards"].env?.OPENGENI_TEST_MAX_CONCURRENCY).toBeUndefined();
  expect(workflow("ci").env?.OPENGENI_TEST_MAX_CONCURRENCY).toBeUndefined();
  expect(readFileSync("scripts/ci/resource-budget.ts", "utf8")).toContain(
    "const DEFAULT_MAX_CONCURRENCY = 4;",
  );
});

test("PR fast checks run Batch's cheap source contracts before they can cost a batch", () => {
  const { steps } = workflow("pr-ci").jobs.fast;
  const index = (text: string) => steps.findIndex((s: any) => (s.run ?? "").includes(text));
  const changesets = steps[index("scripts/ci/changeset-plan.ts")];
  expect(changesets.run).toContain("set -euo pipefail");
  expect(changesets.run).toContain("bun scripts/ci/check-generated-artifacts.ts");
  expect(changesets.run).toContain(
    "bun scripts/workflow-execution-graph.ts --git-tree 'HEAD^{tree}'",
  );
  expect(changesets.if).toBeUndefined();
  expect(changesets["continue-on-error"]).toBeUndefined();
  // Cheapest checks first; every one runs before the selected unit files.
  expect(index("bun install --frozen-lockfile")).toBeLessThan(index("changeset-plan.ts"));
  expect(index("changeset-plan.ts")).toBeLessThan(index("bun run lint"));
  expect(index("run-guards-plan.ts")).toBeLessThan(index("run-unit-shard.ts"));
  // The same shared verdict is Batch's source contract, not a second copy.
  const batch = readFileSync("scripts/ci/batch-source.ts", "utf8");
  expect(batch).toContain('from "./changeset-plan"');
  expect(batch).toContain('"scripts/generate-site-browser-runtime.ts", "--check"');
  // ...and the generated-artifact step re-renders the same Site runtime.
  expect(
    GENERATED_ARTIFACT_CHECKS.some(
      (check) => check.check.join(" ") === "bun scripts/generate-site-browser-runtime.ts --check",
    ),
  ).toBe(true);

  // Guards: exactly Batch's deferrals plus lint (its own step above), so every
  // guard that can fail Batch source contracts fails the PR first.
  const guards = steps[index("run-guards-plan.ts")];
  expect(guards.if).toBeUndefined();
  expect(guards.run).toContain('--plan "$RUNNER_TEMP/pr-plan/pr-plan.json"');
  expect(guards.run).toContain("--scope-scans-to-changes");
  expect(batch).not.toContain("--scope-scans-to-changes");
  const excluded = (text: string) =>
    [...text.matchAll(/--exclude"?,?\s*"?([a-z-]+)/g)].map((m) => m[1]);
  const batchExcluded = excluded(batch.slice(batch.indexOf("run-guards-plan.ts")));
  expect(batchExcluded.sort()).toEqual(["example-builds", "publish-closure"]);
  expect(excluded(guards.run).sort()).toEqual([...batchExcluded, "lint"].sort());
});

test("PR fast checks build the production web bundle whenever the plan selects it", () => {
  const { jobs } = workflow("pr-ci");
  const plan = jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  expect(plan.indexOf("pr-fast-plan.ts")).toBeLessThan(plan.indexOf("web_bundle="));
  expect(plan).toContain(`jq '.prWebBundle == true' "$RUNNER_TEMP/pr-plan.json"`);
  expect(jobs.plan.outputs.web_bundle).toBe("${{ steps.plan.outputs.web_bundle }}");
  const steps = jobs.fast.steps as any[];
  const pr = steps.find((step) => step.name === "Production web bundle");
  expect(pr.if).toBe("${{ needs.plan.outputs.web_bundle == 'true' }}");
  expect(pr.env).toEqual({ NODE_ENV: "production" });
  expect(pr.run).toContain("bun run --cwd apps/web build");
  expect(pr.run).toContain("bun run check:web-bundle-budget");
  const batch = workflow("ci").jobs["package-contracts"].steps.find(
    (step: any) => step.name === "Web bundle budget",
  );
  expect(batch.run).toContain("bun run check:web-bundle-budget");
  expect(pr["continue-on-error"]).toBeUndefined();
  expect(steps.indexOf(pr)).toBeLessThan(
    steps.findIndex((step) => step.name === "Test every selected unit file"),
  );
});

test("PR runs Batch's whole React warning-free gate whenever a React test is impacted", () => {
  const pr = workflow("pr-ci");
  const batchJob = workflow("ci").jobs["test-suite"];
  const batch = batchJob.steps.find((s: any) => s.name === "React warning-free test gate");
  const job = pr.jobs.react;
  const gate = job.steps.find((s: any) => s.name === "React warning-free test gate");
  // The same command as Batch over every React unit file, never a subset.
  expect(batch.run).toBe("bun run test:react:clean");
  expect(gate.run).toBe(batch.run);
  expect(gate.if).toBeUndefined();
  expect(gate["continue-on-error"]).toBeUndefined();
  // Batch runs it at the default test concurrency; the PR workflow's lower
  // default would change which React tests share a process's timing.
  expect(batchJob.env?.OPENGENI_TEST_MAX_CONCURRENCY).toBeUndefined();
  expect(workflow("ci").env?.OPENGENI_TEST_MAX_CONCURRENCY).toBeUndefined();
  expect(readFileSync("scripts/ci/resource-budget.ts", "utf8")).toContain(
    "const DEFAULT_MAX_CONCURRENCY = 4;",
  );
  expect(job.env).toEqual({ OPENGENI_TEST_MAX_CONCURRENCY: "4" });
  expect(job.needs).toBe("plan");
  expect(job["runs-on"]).toBe(batchJob["runs-on"]);
  expect(job.if).toBe(
    "${{ needs.plan.outputs.docs_only != 'true' && needs.plan.outputs.react_clean == 'true' }}",
  );
  const checkout = job.steps.find((s: any) => s.uses?.startsWith("actions/checkout@"));
  expect(checkout.with.ref).toBe("${{ needs.plan.outputs.head }}");
  expect(checkout.with["persist-credentials"]).toBe(false);
  // Selection reads the full impacted set, not the capped PR unit sample, or
  // the PR plan's import graph (pr-fast-plan.ts) for React tests that import
  // a package React does not declare.
  const plan = pr.jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  expect(plan).toContain(
    `react_clean=$(jq -n --slurpfile impact "$RUNNER_TEMP/pr-impact.json" --slurpfile pr "$RUNNER_TEMP/pr-plan.json" 'any($impact[0].unitTests[]?; startswith("packages/react/")) or $pr[0].prReactTestReachesChange == true')`,
  );
  expect(plan.indexOf("pr-fast-plan.ts")).toBeLessThan(plan.indexOf("react_clean="));
  expect(readFileSync("scripts/ci/pr-fast-plan.ts", "utf8")).toContain(
    "prReactTestReachesChange: reactTestReachesChange(reactCleanUnitFiles(), signals)",
  );
  expect(pr.jobs.plan.outputs.react_clean).toBe("${{ steps.plan.outputs.react_clean }}");
  // The impact selection prefix is the gate's own discovery prefix.
  expect(readFileSync("scripts/test-react-clean.ts", "utf8")).toContain(
    '.filter((path) => path.startsWith("packages/react/"))',
  );
});

test("PR runs Batch's own E2E and browser jobs for its impacted subset", () => {
  const pr = workflow("pr-ci");
  const ci = workflow("ci");
  const plan = pr.jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  for (const output of ["e2e_count", "e2e_matrix", "browser_lane_count", "browser_lane_matrix"]) {
    expect(pr.jobs.plan.outputs[output]).toBe(`\${{ steps.plan.outputs.${output} }}`);
    expect(plan.indexOf("pr-fast-plan.ts")).toBeLessThan(plan.indexOf(`${output}=`));
  }
  // A head whose pr-fast-plan.ts predates the PR selection passes Batch's whole
  // impacted set through; the PR must not run it all in one fallback shard.
  expect(plan).toContain(
    `e2e_count=$(jq 'if has("prBrowserE2e") then .e2eTests | length else 0 end'`,
  );
  expect(plan).toContain(
    `browser_lane_count=$(jq 'if has("prBrowserE2e") then .browserAcceptanceLanes | length else 0 end'`,
  );
  expect(plan).toContain(
    'cp "$RUNNER_TEMP/pr-plan.json" "$RUNNER_TEMP/pr-lane-plan/impact-plan.json"',
  );
  const upload = pr.jobs.plan.steps.find((s: any) => s.with?.name === "pr-lane-plan");
  expect(upload.with.path).toBe("${{ runner.temp }}/pr-lane-plan/impact-plan.json");
  const lanes = {
    e2e: ["ci-e2e-shards.yml", "e2e-shards", "e2e_count"],
    browser: ["ci-browser-acceptance.yml", "browser-acceptance", "browser_lane_count"],
    "postgres-orchestrator": [
      "ci-integration-shards-postgres-orchestrator.yml",
      "integration-shards-postgres-orchestrator",
      "integration_count",
    ],
  } as const;
  for (const [job, [file, batchJob, count]] of Object.entries(lanes)) {
    const uses = `./.github/workflows/${file}`;
    // The PR and Batch call the same reusable job, never a copy.
    expect(pr.jobs[job].uses).toBe(uses);
    expect(ci.jobs[batchJob].uses).toBe(uses);
    expect(pr.jobs[job].needs).toBe("plan");
    expect(pr.jobs[job].if).toBe(`\${{ needs.plan.outputs.${count} != '0' }}`);
    expect(pr.jobs[job].with.ref).toBe("${{ needs.plan.outputs.head }}");
    const called = workflow(file.replace(/\.yml$/, ""));
    expect(Object.keys(called.on)).toEqual(["workflow_call"]);
    expect(Object.keys(called.jobs)).toEqual([batchJob]);
    expect(called.jobs[batchJob].strategy.matrix.include).toBe("${{ fromJSON(inputs.matrix) }}");
    const checkout = called.jobs[batchJob].steps.find((s: any) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ inputs.ref }}");
    expect(JSON.stringify(called)).not.toContain("needs.");
  }
  expect(pr.jobs.e2e.with.plan_artifact).toBe("pr-lane-plan");
  expect(ci.jobs["e2e-shards"].with.plan_artifact).toBe("ci-impact-plan");
});

test("the Postgres orchestrator real-service shards block PR CI, Batch and main", () => {
  const pr = workflow("pr-ci");
  const ci = workflow("ci");
  const called = workflow("ci-integration-shards-postgres-orchestrator");
  const job = called.jobs["integration-shards-postgres-orchestrator"];
  // Blocking: a failed shard fails the job, and every aggregate requires it.
  expect(job["continue-on-error"]).toBeUndefined();
  expect(job.strategy["fail-fast"]).toBe(true);
  const run = job.steps.find((s: any) => (s.run ?? "").includes("run-test-shard.ts")).run;
  expect(run).toContain("--tier integration");
  expect(run).toContain("--orchestrator postgres");
  // Sharded as the Temporal real-service lane is, with the same deadlines.
  const temporal = ci.jobs["integration-shards"];
  expect(job["timeout-minutes"]).toBe(temporal["timeout-minutes"]);
  expect(ci.jobs["integration-shards-postgres-orchestrator"].with.matrix).toBe(
    "${{ needs.plan.outputs.integration_matrix }}",
  );
  expect(ci.jobs["integration-shards-postgres-orchestrator"].if).toBe(temporal.if);
  expect(ci.jobs["integration-shards-postgres-orchestrator"].with.plan_artifact).toBe(
    "ci-impact-plan",
  );
  for (const aggregate of ["test", "release-image-validation"])
    expect(ci.jobs[aggregate].needs).toContain("integration-shards-postgres-orchestrator");
  const required = readFileSync("scripts/ci/required-results.jq", "utf8");
  expect(required).toContain(
    '(if $integration == 0 then ."integration-shards-postgres-orchestrator".result == "skipped" else ."integration-shards-postgres-orchestrator".result == "success" end)',
  );
  expect(required).toContain('."integration-shards-postgres-orchestrator".result == "skipped" and');
  // PR CI runs the PR's impacted real-service tests, at most six shards.
  expect(pr.jobs["postgres-orchestrator"].with.plan_artifact).toBe("pr-lane-plan");
  expect(pr.jobs["postgres-orchestrator"].with.matrix).toBe(
    "${{ needs.plan.outputs.integration_matrix }}",
  );
  const plan = pr.jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  const matrix = /integration_matrix=\$\(jq -c '([^']+)'/.exec(plan)?.[1];
  expect(matrix).toBeDefined();
  for (const [count, total] of [
    [0, 1],
    [1, 1],
    [4, 4],
    [26, 6],
  ] as const) {
    const result = Bun.spawnSync(["jq", "-c", matrix!], {
      stdin: Buffer.from(JSON.stringify({ integrationTests: Array.from({ length: count }) })),
    });
    const shards = JSON.parse(result.stdout.toString()) as Array<Record<string, number>>;
    expect(shards).toEqual(
      Array.from({ length: total }, (_, index) => ({ index, number: index + 1, total })),
    );
  }
});

test("the short fault-injection profile blocks only orchestrator changes, with a fixed seed", () => {
  const pr = workflow("pr-ci");
  const ci = workflow("ci");
  for (const job of [pr.jobs["fault-injection"], ci.jobs["orchestrator-fault-injection"]]) {
    expect(job["continue-on-error"]).toBeUndefined();
    const run = job.steps.find((s: any) => (s.run ?? "").includes("test/fault-injection/run.ts"))
      .run as string;
    expect(run).toContain("--profile short");
    expect(run).toContain("--services compose");
    // A fixed seed: a failure replays and blames the change, not the draw.
    expect(run).toMatch(/--seed \d+ /);
  }
  // Selected by the impact plan's faultInjectionRequired, not by every run.
  expect(pr.jobs["fault-injection"].if).toBe("${{ needs.plan.outputs.fault_injection == 'true' }}");
  // A head older than faultInjectionRequired has no harness to run, whatever
  // its real-service tests.
  const plan = pr.jobs.plan.steps.find((step: any) => step.id === "plan").run as string;
  const selection = /fault_injection=\$\(jq '([^']+)'/.exec(plan)?.[1];
  expect(selection).toBeDefined();
  for (const [prPlan, selected] of [
    [{ faultInjectionRequired: true, integrationTests: [] }, "true"],
    [{ faultInjectionRequired: false, integrationTests: ["a.test.ts"] }, "false"],
    [{ integrationTests: ["a.test.ts"] }, "false"],
    [{ integrationTests: [] }, "false"],
  ] as const) {
    const result = Bun.spawnSync(["jq", selection!], {
      stdin: Buffer.from(JSON.stringify(prPlan)),
    });
    expect([prPlan, result.stdout.toString().trim()]).toEqual([prPlan, selected]);
  }
  expect(ci.jobs["orchestrator-fault-injection"].if).toContain(
    "needs.plan.outputs.fault_injection == 'true'",
  );
  expect(pr.jobs["fault-injection"].steps[0].with.ref).toBe("${{ needs.plan.outputs.head }}");
  // The final aggregate requires it when selected; the image gate never waits for it.
  expect(ci.jobs.test.needs).toContain("orchestrator-fault-injection");
  expect(ci.jobs["release-image-validation"].needs).not.toContain("orchestrator-fault-injection");
  for (const aggregate of ["test", "release-image-validation"]) {
    const run = ci.jobs[aggregate].steps.find((s: any) =>
      (s.run ?? "").includes("required-results.jq"),
    ).run as string;
    expect(run).toContain('--argjson faultInjection "$FAULT_INJECTION_REQUIRED"');
  }
  // Random seeds run nightly and gate nothing.
  const nightly = workflow("orchestrator-fault-injection-nightly");
  expect(Object.keys(nightly.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  const nightlyRun = nightly.jobs["fault-injection"].steps.find((s: any) =>
    (s.run ?? "").includes("test/fault-injection/run.ts"),
  ).run as string;
  expect(nightlyRun).not.toContain("--seed");
});

test("write-capable supersession handler executes trusted base only on a new PR push", () => {
  const handler = workflow("pr-ci-superseded");
  expect(handler.on.pull_request_target.types).toEqual(["synchronize"]);
  const job = Object.values(handler.jobs)[0] as any;
  const checkout = job.steps.find((s: any) => s.uses?.startsWith("actions/checkout@"));
  expect(checkout.with.ref).toBe("${{ github.event.pull_request.base.sha }}");
  expect(job.steps.some((s: any) => s.run === "bun scripts/ci/github-pr-ci.ts superseded")).toBe(
    true,
  );
});

test("Version release explicitly queues hosted exact-head CI after trusted validation dispatch", () => {
  const release = workflow("release");
  const steps = Object.values(release.jobs).flatMap((j: any) => j.steps ?? []) as any[];
  const dispatch = steps.findIndex((s) => s.id === "version_ci");
  const queue = steps.findIndex((s) => s.run === "bun scripts/ci/github-pr-ci.ts queue-version");
  expect(dispatch).toBeGreaterThanOrEqual(0);
  expect(queue).toBeGreaterThan(dispatch);
  expect(steps[queue].env.VERSION_HEAD_SHA).toContain(
    "steps.version_ci.outputs.automation_head_sha",
  );
  expect(workflow("ci")["run-name"]).toContain("Version PR {0} head {1}");
});

test("PR runs Agent CI's PR subset at the exact head when agent paths change", () => {
  const { jobs } = workflow("pr-ci");
  expect(jobs.plan.outputs.agent).toBe("${{ steps.identity.outputs.agent }}");
  expect(jobs.agent).toEqual({
    name: "PR Agent CI",
    needs: "plan",
    if: "${{ needs.plan.outputs.agent == 'true' }}",
    uses: "./.github/workflows/agent-ci.yml",
    with: { ref: "${{ needs.plan.outputs.head }}", pr: true },
  });
  const agent = workflow("agent-ci");
  expect(agent.on.workflow_call.inputs.ref.required).toBe(true);
  expect(agent.on.workflow_call.inputs.pr.default).toBe(false);
  // The PR subset: fmt + clippy, Rust 1.82, and test + build on every OS.
  for (const name of ["lint", "msrv", "test"]) {
    expect(agent.jobs[name].if ?? "").not.toContain("inputs.pr");
    const checkout = agent.jobs[name].steps.find((s: any) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ inputs.ref }}");
  }
  expect(agent.jobs.test.strategy.matrix.os).toEqual([
    "ubuntu-24.04",
    "macos-26",
    "windows-latest",
  ]);
  for (const name of ["cua-linux", "cua-windows", "native-command-supervisor", "install-smoke"])
    expect(agent.jobs[name].if).toStartWith("${{ !inputs.pr && ");
});
