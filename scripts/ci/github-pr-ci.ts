import { appendFileSync, readFileSync } from "node:fs";

class IncompleteInventory extends Error {}

type Run = {
  id: number;
  path: string;
  event: string;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion?: string | null;
  pull_requests?: { number: number }[];
  run_attempt: number;
  display_title?: string;
};
type Job = { status: string; conclusion: string | null; name: string; id?: number };
type PullIdentity = {
  head: { ref: string; repo?: { full_name?: string } | null };
  user?: { login?: string } | null;
};
const VERSION_BRANCH = "changeset-release/main";
/** The bot-authored, same-repository Version PR; only it owns Version dispatch runs. */
/**
 * A PR a workflow in this repository opened with its GITHUB_TOKEN (the Version
 * PR, the pin refreshes). Such pushes start no pull_request workflows, so its
 * PR CI is dispatched on its exact head instead.
 */
export function isAutomationPr(p: PullIdentity, repo: string): boolean {
  return p.head.repo?.full_name === repo && p.user?.login === "github-actions[bot]";
}
export function isVersionPr(p: PullIdentity, repo: string): boolean {
  return p.head.ref === VERSION_BRANCH && isAutomationPr(p, repo);
}
/**
 * Older PR CI runs of PR `number`. Version PR CI starts by workflow_dispatch on
 * the Version branch, which carries no PR number, so those runs belong to the
 * PR only when the caller verified it is the Version PR (`isVersionPr`); a head
 * branch name alone is chosen by whoever opens the PR, including forks.
 */
export function supersededPrRuns(
  runs: Run[],
  number: number,
  head: string,
  versionPr: boolean,
): number[] {
  return runs
    .filter(
      (r) =>
        Number.isSafeInteger(r.id) &&
        r.id > 0 &&
        /^[a-f0-9]{40}$/.test(r.head_sha) &&
        r.path.split("@")[0] === ".github/workflows/pr-ci.yml" &&
        r.status !== "completed" &&
        r.head_sha !== head &&
        ((r.event === "pull_request" && r.pull_requests?.some((p) => p.number === number)) ||
          (versionPr && r.event === "workflow_dispatch" && r.head_branch === VERSION_BRANCH)),
    )
    .map((r) => r.id);
}
/**
 * Main push CI whose only waiting job is the public-release approval for
 * `Build API workload image`, with every other job completed or pending, holds
 * no runner (the merge-batcher main approval-only rule). In ci.yml every job not
 * downstream of that approval has its prerequisites completed when it waits, so
 * such a job is queued, running (both hold) or finished, never pending. Unique
 * positive job IDs are required; anything else is not proof of zero demand.
 */
export function mainReleaseApprovalOnly(run: Run, jobs: Job[]): boolean {
  if (run.status !== "waiting") return false;
  const ids = new Set<number>();
  let waiting = 0;
  for (const job of jobs) {
    const id = job.id;
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0 || ids.has(id)) return false;
    ids.add(id);
    if (job.status === "waiting") {
      if (job.name !== "Build API workload image") return false;
      waiting++;
    } else if (job.status !== "pending" && job.status !== "completed") return false;
  }
  return waiting === 1;
}
/** Version validation yields to main CI and merge batcher candidate CI. */
export function priorityHold(runs: { run: Run; jobs: Job[] }[], ownRun: number): string | null {
  for (const { run, jobs } of runs) {
    if (run.id === ownRun || run.status === "completed") continue;
    const path = run.path.split("@")[0];
    const main =
      path === ".github/workflows/ci.yml" && run.event === "push" && run.head_branch === "main";
    if (!main && !isBatchRun(run)) continue;
    if (main && mainReleaseApprovalOnly(run, jobs)) continue;
    // Completed testing plus only environment-approval waits is not runner demand.
    // An empty/pre-fanout or unknown job observation is not proof of spare capacity.
    if (!jobs.length || jobs.some((j) => !["completed", "waiting"].includes(j.status)))
      return `${main ? "main" : "batch"} run ${run.id} has priority`;
  }
  return null;
}
/** Merge batcher candidate CI: ci.yml pushed on batch/<id>. */
function isBatchRun(run: Pick<Run, "path" | "event" | "head_branch">): boolean {
  return (
    run.event === "push" &&
    run.path.split("@")[0] === ".github/workflows/ci.yml" &&
    run.head_branch.startsWith("batch/")
  );
}
/** The paths that run Agent CI on main, from its own trigger. */
export function agentCiPaths(): string[] {
  const workflow = Bun.YAML.parse(readFileSync(".github/workflows/agent-ci.yml", "utf8")) as {
    on: { push: { paths: string[] } };
  };
  return workflow.on.push.paths;
}
/** Whether a PR changes a path that runs Agent CI on main. */
export function agentChanged(paths: string[], patterns: string[] = agentCiPaths()): boolean {
  const globs = patterns.map((pattern) => new Bun.Glob(pattern));
  return paths.some((path) => globs.some((glob) => glob.match(path)));
}
export function docsOnly(paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => /^(?:docs\/.+\.mdx?|[^/]+\.md)$/.test(p));
}
export function supersededVersionValidationRuns(
  runs: Run[],
  number: number,
  head: string,
): number[] {
  return runs
    .filter((r) => {
      if (
        r.path.split("@")[0] !== ".github/workflows/ci.yml" ||
        r.event !== "workflow_dispatch" ||
        r.status === "completed" ||
        !Number.isSafeInteger(r.id) ||
        r.id <= 0
      )
        return false;
      const match = r.display_title?.match(/^Version PR ([1-9][0-9]*) head ([a-f0-9]{40})$/);
      return match && Number(match[1]) === number && match[2] !== head;
    })
    .map((r) => r.id);
}

// A provider gateway error or a dropped connection on a read is transient: the
// same read can be repeated. Mutations are never repeated (their outcome is unknown).
const TRANSIENT_READ_STATUSES = new Set([502, 503, 504]);
const TRANSIENT_READ_RETRIES = 5;
export function transientReadDelay(retry: number, random: () => number): number {
  // 2 s doubling to at most 30 s, with up to half of it as jitter.
  const base = Math.min(30000, 2000 * 2 ** retry);
  return Math.round(base / 2 + (base / 2) * random());
}

export async function runPrCiCommand(
  action = process.argv[2],
  env: Record<string, string | undefined> = process.env,
  transport: typeof fetch = fetch,
  laneArgument = process.argv[3],
  timing: { now: () => number; sleep: (ms: number) => Promise<unknown>; random?: () => number } = {
    now: Date.now,
    sleep: (ms: number) => Bun.sleep(ms),
  },
) {
  const repo = env.GITHUB_REPOSITORY,
    token = env.GITHUB_TOKEN;
  if (!repo || !token) throw Error("Repository and GitHub token required");
  const random = timing.random ?? Math.random;
  const admissionStartedAt = timing.now();
  const deadline = admissionStartedAt + 5 * 60 * 60 * 1000;
  const prPriorityYieldDeadline = admissionStartedAt + 15 * 60 * 1000;
  let readAfter = 0;
  async function api(path: string, method = "GET", body?: unknown): Promise<any> {
    let transientRetries = 0;
    // Waits before repeating a read after a transient failure, or reports that
    // the bounded retries are spent.
    const retryTransientRead = async (): Promise<boolean> => {
      if (method !== "GET" || transientRetries >= TRANSIENT_READ_RETRIES) return false;
      const delay = transientReadDelay(transientRetries++, random);
      if (timing.now() + delay >= deadline) return false;
      await timing.sleep(delay);
      return true;
    };
    for (;;) {
      if (method === "GET" && readAfter > timing.now()) {
        if (readAfter >= deadline) throw Error("Provider rate budget exceeds admission deadline");
        await timing.sleep(readAfter - timing.now());
      }
      let r: Response;
      try {
        r = await transport(`https://api.github.com/repos/${repo}/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30000),
        });
      } catch (error) {
        // A network error or the 30 s timeout.
        if (await retryTransientRead()) continue;
        throw error;
      }
      const remaining = r.headers.get("x-ratelimit-remaining"),
        reset = Number(r.headers.get("x-ratelimit-reset")) * 1000;
      const retry = Number(r.headers.get("retry-after")) * 1000;
      if (
        remaining !== null &&
        Number(remaining) <= 25 &&
        Number.isFinite(reset) &&
        reset > timing.now()
      )
        readAfter = reset + 1000;
      if (
        method === "GET" &&
        (r.status === 429 || (r.status === 403 && (remaining === "0" || retry > 0)))
      ) {
        readAfter = Math.max(
          readAfter,
          timing.now() + Math.max(60000, Number.isFinite(retry) ? retry : 0),
        );
        continue; // authenticated reads only; never replay a mutation
      }
      if (TRANSIENT_READ_STATUSES.has(r.status) && (await retryTransientRead())) continue;
      if (!r.ok) throw Error(`GitHub ${method} ${r.status}`);
      return r.status === 204 ? null : r.json();
    }
  }
  async function activeRuns(workflow: string, filter = ""): Promise<Run[]> {
    const all: Run[] = [];
    for (const status of ["queued", "in_progress", "waiting", "pending", "requested"])
      all.push(
        ...(await pages(
          `actions/workflows/${workflow}/runs?status=${status}${filter}`,
          "workflow_runs",
        )),
      );
    return [...new Map(all.map((r) => [r.id, r])).values()];
  }
  async function pages(path: string, key?: string): Promise<any[]> {
    const all: any[] = [];
    for (let p = 1; p <= 100; p++) {
      const data = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${p}`);
      const rows = key ? data[key] : data;
      if (!Array.isArray(rows)) throw Error("Malformed provider page");
      if (key === "workflow_runs" && Number(data.total_count) > 1000)
        throw Error("Filtered provider run inventory exceeds search bound");
      all.push(...rows);
      if (rows.length < 100) {
        if (key && Number(data.total_count) > all.length)
          throw new IncompleteInventory(
            `Incomplete provider inventory: ${path} page=${p} reported=${data.total_count} observed=${all.length}`,
          );
        return all;
      }
    }
    throw Error("Incomplete provider pagination");
  }
  const output = (name: string, value: string) => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
  };
  if (action === "priority") {
    if (laneArgument !== "pr") throw Error("Invalid priority lane");
    while (timing.now() < deadline) {
      const raw: Run[] = [];
      try {
        raw.push(...(await activeRuns("ci.yml", "&event=push")));
      } catch (error) {
        if (!(error instanceof IncompleteInventory)) throw error;
        // Status-filtered inventories can change while GitHub computes a page.
        // Missing demand never grants admission: discard the partial snapshot
        // and rescan at the normal bounded, rate-aware read cadence.
        console.log(`${error.message}; priority remains held`);
        await timing.sleep(300000);
        continue;
      }
      const unique = [...new Map(raw.map((r) => [r.id, r])).values()].filter(
        (r) =>
          r.id !== Number(env.GITHUB_RUN_ID) &&
          ((r.path.split("@")[0] === ".github/workflows/ci.yml" &&
            r.event === "push" &&
            r.head_branch === "main") ||
            isBatchRun(r)),
      );
      const observations = [];
      for (const run of unique)
        observations.push({
          run,
          // Known queued/running demand needs no per-job inventory. Only waiting
          // runs can be cleared by proving every remaining job waits on approval.
          jobs:
            run.status === "waiting"
              ? await pages(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs")
              : [],
        });
      const hold = priorityHold(observations, Number(env.GITHUB_RUN_ID));
      if (!hold) {
        console.log("Higher-priority observed demand clear; repository admission granted");
        return;
      }
      // PR CI already serializes one complete fast fanout. Main priority is a
      // bounded courtesy, not a provider scheduling guarantee: continuous main
      // pushes must not starve the PRs that repair main. Only a complete known
      // inventory reaches this branch; unknown demand still holds above.
      if (timing.now() >= prPriorityYieldDeadline) {
        console.log("PR priority yield reached 15 minutes; admitting one serialized fast fanout");
        return;
      }
      console.log(hold);
      await timing.sleep(300000);
    }
    throw Error("Higher-priority demand did not clear within admission deadline");
  }
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  if (action === "superseded") {
    if (env.GITHUB_EVENT_NAME !== "pull_request_target" || event.action !== "synchronize")
      throw Error("Only a new PR push may cancel superseded runs");
    const p = event.pull_request,
      live = await api(`pulls/${p.number}`);
    if (live.head.sha !== p.head.sha) throw Error("Supersession event is stale");
    const runs = await activeRuns("pr-ci.yml", `&branch=${encodeURIComponent(p.head.ref)}`);
    for (const id of supersededPrRuns(runs, p.number, p.head.sha, isVersionPr(live, repo))) {
      if ((await api(`pulls/${p.number}`)).head.sha !== p.head.sha)
        throw Error("Head changed before cancellation");
      await api(`actions/runs/${id}/cancel`, "POST");
    }
    return;
  }
  if (action === "identity") {
    const number = Number(event.pull_request?.number ?? event.inputs?.pr_number),
      head = event.pull_request?.head.sha ?? event.inputs?.head_sha;
    const p = await api(`pulls/${number}`);
    if (p.state !== "open" || p.head.sha !== head || p.base.ref !== "main")
      throw Error("PR CI exact-head identity changed");
    if (
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      (!isAutomationPr(p, repo) || env.GITHUB_SHA !== head)
    )
      throw Error("Dispatched PR CI must run the exact head of a same-repository automation PR");
    const files = await pages(`pulls/${number}/files`);
    const paths: string[] = files.flatMap((f) => [
      f.filename,
      ...(f.previous_filename ? [f.previous_filename] : []),
    ]);
    output("head", head);
    output("base", p.base.sha);
    // An incomplete file list could hide an agent change: run it then.
    output("agent", String(files.length !== p.changed_files || agentChanged(paths)));
    output("docs_only", String(files.length === p.changed_files && docsOnly(paths)));
    return;
  }
  if (action === "queue-version") {
    const number = Number(env.VERSION_PR_NUMBER),
      head = env.VERSION_HEAD_SHA;
    const p = await api(`pulls/${number}`);
    if (p.state !== "open" || p.head.sha !== head || !isVersionPr(p, repo))
      throw Error("Version identity changed");
    const runs = await activeRuns("pr-ci.yml", `&branch=${encodeURIComponent(p.head.ref)}`);
    const validations = await activeRuns(
      "ci.yml",
      `&event=workflow_dispatch&branch=${encodeURIComponent(p.head.ref)}`,
    );
    const exact: Run[] = await pages(
      `actions/workflows/pr-ci.yml/runs?head_sha=${head}&event=workflow_dispatch`,
      "workflow_runs",
    );
    for (const id of [
      ...supersededPrRuns(runs, number, head!, true),
      ...supersededVersionValidationRuns(validations, number, head!),
    ]) {
      if ((await api(`pulls/${number}`)).head.sha !== head)
        throw Error("Version head changed before cancellation");
      await api(`actions/runs/${id}/cancel`, "POST");
    }
    // GITHUB_TOKEN label/push events do not recursively start CI. Explicit dispatch
    // does, with ref pinned again by the identity job and admission at exact SHA.
    if (
      !exact.some(
        (r) =>
          r.event === "workflow_dispatch" &&
          r.head_sha === head &&
          (r.status !== "completed" || r.conclusion === "success"),
      )
    )
      await api("actions/workflows/pr-ci.yml/dispatches", "POST", {
        ref: p.head.ref,
        inputs: { pr_number: String(number), head_sha: head },
      });
    if ((await api(`pulls/${number}`)).head.sha !== head)
      throw Error("Version head changed before readiness label");
    await api(`issues/${number}/labels`, "POST", { labels: ["queue-ready"] });
    return;
  }
  throw Error("Unknown PR CI command");
}
if (import.meta.main) await runPrCiCommand();
