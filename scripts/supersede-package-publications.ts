#!/usr/bin/env bun
/**
 * Supersede older stable npm publications.
 *
 * Each `publish-packages.yml` run first admits its source (dispatched from
 * protected main, reachable from production, source CI green, exact package
 * plan) in the read-only "Admit publication" job. Its publish job then queues
 * for the shared `npm-stable-latest` group and waits for `package-release`
 * approval. Runs nobody approved used to pile up, and approving a stale one
 * later would publish old versions. A newer admitted run whose source
 * contains an older run's source supersedes that older run:
 *
 *   check    In the admission job: when a newer admitted run already
 *            supersedes this one, skip publishing and never ask for approval.
 *            A GitHub API failure warns; the recheck still holds.
 *   recheck  In the publish job, right before the first registry write: when
 *            a newer admitted run supersedes this one, publish nothing. When
 *            that cannot be read, fail before writing anything.
 *   cancel   After this run is admitted: cancel older runs this run
 *            supersedes whose publish job is still parked (queued for the
 *            group or waiting for approval) and none of whose jobs is active.
 *            A run approved at the same moment is harmless to cancel: this
 *            run's admission has completed, so that run's recheck finds it
 *            and publishes nothing. Runs from before the admission job (no
 *            recheck) are kept.
 *
 * Workflows run this from their own commit, never from the source checkout.
 * It is self-contained so a sparse checkout of `scripts/` can run it.
 */
import { appendFileSync } from "node:fs";

export const PUBLICATION_WORKFLOW = "publish-packages.yml";
export const PACKAGE_RELEASE_ENVIRONMENT = "package-release";
/** The `name:` of the admission job in publish-packages.yml. */
export const ADMISSION_JOB = "Admit publication";

export type Api = (path: string, init?: RequestInit) => Promise<unknown>;

export type ListedPublicationRun = {
  id: number;
  run_number: number;
  status: string;
  display_title: string;
};

export type CurrentRun = { id: number; runNumber: number; sourceSha: string };

type Job = { name: string; status: string; conclusion: string | null };

const SOURCE_SHA = /^[0-9a-f]{40}$/u;
const RUN_TITLE = /^publish-packages:([0-9a-f]{40})$/u;

/** The source a run publishes, from its `run-name`, or null for anything else. */
export function sourceOf(run: Pick<ListedPublicationRun, "display_title">): string | null {
  return RUN_TITLE.exec(run.display_title)?.[1] ?? null;
}

const runsPath = (query: string) =>
  `actions/workflows/${PUBLICATION_WORKFLOW}/runs?branch=main&event=workflow_dispatch&${query}`;

async function jobsOf(api: Api, runId: number, filter: "all" | "latest"): Promise<Job[]> {
  const data = (await api(`actions/runs/${runId}/jobs?filter=${filter}&per_page=100`)) as {
    total_count: number;
    jobs: Job[];
  };
  if (data.total_count > data.jobs.length) {
    throw new Error(`run ${runId} has more jobs than one page`);
  }
  return data.jobs;
}

/** Whether any attempt of the run passed admission (which also means it was confirmed). */
export async function admitted(api: Api, runId: number): Promise<boolean> {
  const jobs = await jobsOf(api, runId, "all");
  return jobs.some((job) => job.name === ADMISSION_JOB && job.conclusion === "success");
}

/** Whether `head` contains `base`: equal, or `base` is an ancestor of `head`. */
export async function contains(api: Api, base: string, head: string): Promise<boolean> {
  if (base === head) return true;
  const comparison = (await api(`compare/${base}...${head}?per_page=1`)) as { status?: string };
  return comparison.status === "ahead" || comparison.status === "identical";
}

/**
 * The newest later run that supersedes this one: it passed admission and its
 * source contains this run's source. Whatever happens to it after admission,
 * this run stays superseded; dispatch a new publication to publish again.
 */
export async function supersedingRun(
  api: Api,
  current: CurrentRun,
): Promise<ListedPublicationRun | undefined> {
  const recent = (await api(runsPath("per_page=100"))) as {
    workflow_runs: ListedPublicationRun[];
  };
  const later = recent.workflow_runs
    .filter((run) => run.id !== current.id && run.run_number > current.runNumber)
    .sort((a, b) => b.run_number - a.run_number);
  for (const run of later) {
    const source = sourceOf(run);
    if (source === null) continue;
    if (!(await admitted(api, run.id))) continue;
    if (await contains(api, current.sourceSha, source)) return run;
  }
  return undefined;
}

export type ParkedRunState = {
  hasAdmission: boolean;
  pendingEnvironments: string[];
  /** Jobs waiting for approval or queued for a concurrency group. */
  parkedJobs: number;
  /** Jobs queued for a runner, running or otherwise not parked. */
  activeJobs: number;
};

const PARKED_JOB_STATUSES = new Set(["waiting", "pending"]);

/**
 * Cancel only a run that has the admission job (so its publish job rechecks
 * before writing), whose publish job is parked, whose only pending deployment
 * (if any) is `package-release`, and none of whose jobs is active.
 */
export function cancellable(state: ParkedRunState): boolean {
  return (
    state.hasAdmission &&
    state.activeJobs === 0 &&
    state.parkedJobs > 0 &&
    state.pendingEnvironments.every((name) => name === PACKAGE_RELEASE_ENVIRONMENT)
  );
}

async function parkedRunState(api: Api, runId: number): Promise<ParkedRunState> {
  const pending = (await api(`actions/runs/${runId}/pending_deployments`)) as {
    environment: { name: string };
  }[];
  const jobs = await jobsOf(api, runId, "latest");
  const unfinished = jobs.filter((job) => job.status !== "completed");
  return {
    hasAdmission: jobs.some((job) => job.name === ADMISSION_JOB),
    pendingEnvironments: pending.map((deployment) => deployment.environment.name),
    parkedJobs: unfinished.filter((job) => PARKED_JOB_STATUSES.has(job.status)).length,
    activeJobs: unfinished.filter((job) => !PARKED_JOB_STATUSES.has(job.status)).length,
  };
}

/** Cancels older runs this admitted run supersedes that are still parked before publishing. */
export async function cancelSupersededRuns(
  api: Api,
  current: CurrentRun,
  log: (message: string) => void,
): Promise<number[]> {
  const recent = (await api(runsPath("per_page=100"))) as {
    workflow_runs: ListedPublicationRun[];
  };
  const cancelled: number[] = [];
  for (const run of recent.workflow_runs) {
    if (run.status === "completed") continue;
    if (run.id === current.id || run.run_number >= current.runNumber) continue;
    const label = `Run #${run.run_number} (${run.id})`;
    try {
      const source = sourceOf(run);
      if (source === null || !(await contains(api, source, current.sourceSha))) {
        log(`${label} publishes a source this run does not contain; kept`);
        continue;
      }
      const state = await parkedRunState(api, run.id);
      if (!cancellable(state)) {
        log(
          state.hasAdmission
            ? `${label} is not parked before publishing; kept`
            : `${label} predates the supersession recheck; kept`,
        );
        continue;
      }
      await api(`actions/runs/${run.id}/cancel`, { method: "POST" });
      cancelled.push(run.id);
      log(`Cancelled ${label}: superseded before it started publishing`);
    } catch (error) {
      log(`::warning::Could not supersede ${label}: ${errorText(error)}`);
    }
  }
  return cancelled;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A small GitHub REST client: retries reads on network errors, 5xx and 429. */
export function githubApi(
  repo: string,
  token: string,
  fetcher: typeof fetch = fetch,
  sleep: (milliseconds: number) => Promise<void> = (milliseconds) => Bun.sleep(milliseconds),
): Api {
  return async (path, init) => {
    const method = init?.method ?? "GET";
    const attempts = method === "GET" ? 4 : 1;
    let lastError: unknown;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await fetcher(`https://api.github.com/repos/${repo}/${path}`, {
          ...init,
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
          },
          signal: AbortSignal.timeout(30_000),
        });
        if (response.status === 202 || response.status === 204) return null;
        if (response.ok) return await response.json();
        await response.body?.cancel().catch(() => {});
        lastError = new Error(`${method} ${path}: ${response.status}`);
        if (response.status < 500 && response.status !== 429) break;
      } catch (error) {
        lastError = error;
      }
      if (attempt < attempts) await sleep(attempt * 2_000);
    }
    throw lastError;
  };
}

function setOutput(name: string, value: string): void {
  const path = process.env.GITHUB_OUTPUT;
  if (path) appendFileSync(path, `${name}=${value}\n`);
}

export type Mode = "check" | "recheck" | "cancel";

/** Runs one mode; returns the process exit code. */
export async function runMode(
  mode: string | undefined,
  api: Api,
  current: CurrentRun,
  log: (message: string) => void,
  output: (name: string, value: string) => void = setOutput,
): Promise<number> {
  if (mode === "cancel") {
    try {
      await cancelSupersededRuns(api, current, log);
    } catch (error) {
      log(`::warning::Could not list publications waiting for approval: ${errorText(error)}`);
    }
    return 0;
  }
  if (mode !== "check" && mode !== "recheck") {
    log(`Unknown mode ${mode}; expected check, recheck or cancel`);
    return 2;
  }
  let newer: ListedPublicationRun | undefined;
  try {
    newer = await supersedingRun(api, current);
  } catch (error) {
    if (mode === "recheck") {
      log(
        `::error::Could not confirm that no newer publication supersedes this run, so nothing was published: ${errorText(error)}`,
      );
      return 1;
    }
    log(`::warning::Could not check for a newer publication: ${errorText(error)}`);
    output("superseded", "false");
    return 0;
  }
  output("superseded", newer ? "true" : "false");
  if (newer) {
    log(
      `::notice::Superseded by newer publication run #${newer.run_number} (${newer.id}); this run publishes nothing`,
    );
  }
  return 0;
}

async function main(): Promise<void> {
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const token = process.env.GITHUB_TOKEN ?? "";
  const current = {
    id: Number(process.env.GITHUB_RUN_ID),
    runNumber: Number(process.env.GITHUB_RUN_NUMBER),
    sourceSha: process.env.SOURCE_SHA ?? "",
  };
  if (
    !repo ||
    !token ||
    !Number.isSafeInteger(current.id) ||
    !Number.isSafeInteger(current.runNumber) ||
    !SOURCE_SHA.test(current.sourceSha)
  ) {
    throw new Error(
      "GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_RUN_ID, GITHUB_RUN_NUMBER and SOURCE_SHA are required",
    );
  }
  process.exitCode = await runMode(process.argv[2], githubApi(repo, token), current, (message) =>
    process.stdout.write(`${message}\n`),
  );
}

if (import.meta.main) await main();
