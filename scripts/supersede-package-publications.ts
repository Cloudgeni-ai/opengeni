#!/usr/bin/env bun
/**
 * Supersede older stable npm publications that still wait for approval.
 *
 * Each `publish-packages.yml` run parks on the `package-release` environment
 * until someone approves it. Runs that nobody approved used to pile up, and
 * approving a stale one later would publish old versions. When a run starts,
 * this cancels every older run of the workflow that is only waiting for that
 * approval: nothing of it has run past the approval, so nothing was published.
 * A run that is publishing, queued for a runner or otherwise active is never
 * touched. If a newer run already exists, this run is superseded itself and
 * cancels itself before it asks for approval.
 *
 * It is housekeeping: a GitHub API failure warns and lets the run continue,
 * because the approval gate and the npm `latest` guard still hold.
 */
import { appendFileSync } from "node:fs";
import { cadenceApi, inspectParkedRun } from "./ci/main-approval-superseded";

export const PUBLICATION_WORKFLOW = "publish-packages.yml";
export const PACKAGE_RELEASE_ENVIRONMENT = "package-release";

type Api = (path: string, init?: RequestInit) => Promise<unknown>;

export type ListedPublicationRun = {
  id: number;
  run_number: number;
  status: string;
  head_sha: string;
  created_at: string;
  run_attempt: number;
  run_started_at: string;
};

export type CurrentRun = { id: number; runNumber: number };

/** The newest run of the workflow after this one that has not finished, if any. */
export function supersedingRun(
  runs: readonly ListedPublicationRun[],
  current: CurrentRun,
): ListedPublicationRun | undefined {
  return runs
    .filter(
      (r) => r.id !== current.id && r.run_number > current.runNumber && r.status !== "completed",
    )
    .sort((a, b) => b.run_number - a.run_number)[0];
}

/** Earlier runs parked on an approval, candidates for cancellation. */
export function olderWaitingRuns(
  runs: readonly ListedPublicationRun[],
  current: CurrentRun,
): ListedPublicationRun[] {
  return runs.filter(
    (r) => r.id !== current.id && r.run_number < current.runNumber && r.status === "waiting",
  );
}

/**
 * Cancel only a run whose sole pending deployment is `package-release` and
 * none of whose jobs is active: its publish job never started, so cancelling
 * it cannot interrupt a publication.
 */
export function onlyWaitingForPackageRelease(state: {
  pendingEnvironments: string[];
  activeJobs: number;
  unreadable?: boolean;
}): boolean {
  return (
    !state.unreadable &&
    state.activeJobs === 0 &&
    state.pendingEnvironments.length > 0 &&
    state.pendingEnvironments.every((name) => name === PACKAGE_RELEASE_ENVIRONMENT)
  );
}

export type SupersedeResult = {
  superseded: ListedPublicationRun | undefined;
  cancelled: number[];
};

const runsPath = (query: string) =>
  `actions/workflows/${PUBLICATION_WORKFLOW}/runs?branch=main&event=workflow_dispatch&${query}`;

export async function supersedePublications(
  api: Api,
  current: CurrentRun,
  log: (message: string) => void,
): Promise<SupersedeResult> {
  const recent = (await api(runsPath("per_page=100"))) as {
    workflow_runs: ListedPublicationRun[];
  };
  const superseded = supersedingRun(recent.workflow_runs, current);
  const waiting: ListedPublicationRun[] = [];
  for (let page = 1; page <= 5; page++) {
    const data = (await api(runsPath(`status=waiting&per_page=100&page=${page}`))) as {
      workflow_runs: ListedPublicationRun[];
    };
    waiting.push(...data.workflow_runs);
    if (data.workflow_runs.length < 100) break;
  }
  const cancelled: number[] = [];
  for (const run of olderWaitingRuns(waiting, current)) {
    const state = await inspectParkedRun(api, run);
    if (!onlyWaitingForPackageRelease(state)) {
      log(`Run #${run.run_number} (${run.id}) is not only waiting for approval; kept`);
      continue;
    }
    try {
      await api(`actions/runs/${run.id}/cancel`, { method: "POST" });
      cancelled.push(run.id);
      log(
        `Cancelled run #${run.run_number} (${run.id}): superseded while waiting for ${PACKAGE_RELEASE_ENVIRONMENT} approval`,
      );
    } catch (error) {
      log(
        `::warning::Could not cancel superseded run #${run.run_number} (${run.id}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { superseded, cancelled };
}

function setOutput(name: string, value: string): void {
  const path = process.env.GITHUB_OUTPUT;
  if (path) appendFileSync(path, `${name}=${value}\n`);
}

async function main(): Promise<void> {
  const repo = process.env.GITHUB_REPOSITORY ?? "Cloudgeni-ai/opengeni";
  const token = process.env.GITHUB_TOKEN;
  const current = {
    id: Number(process.env.GITHUB_RUN_ID),
    runNumber: Number(process.env.GITHUB_RUN_NUMBER),
  };
  if (!token || !Number.isSafeInteger(current.id) || !Number.isSafeInteger(current.runNumber)) {
    throw new Error("GITHUB_TOKEN, GITHUB_RUN_ID and GITHUB_RUN_NUMBER are required");
  }
  const api = cadenceApi(repo, token);
  const log = (message: string) => process.stdout.write(`${message}\n`);
  let result: SupersedeResult;
  try {
    result = await supersedePublications(api, current, log);
  } catch (error) {
    log(
      `::warning::Could not check for superseded publications: ${error instanceof Error ? error.message : String(error)}`,
    );
    setOutput("superseded", "false");
    return;
  }
  if (!result.superseded) {
    setOutput("superseded", "false");
    return;
  }
  // Even if the self-cancel below fails, the publish job sees this and skips.
  setOutput("superseded", "true");
  log(
    `::notice::Superseded by newer run #${result.superseded.run_number} (${result.superseded.id}); this run publishes nothing`,
  );
  try {
    await api(`actions/runs/${current.id}/cancel`, { method: "POST" });
  } catch (error) {
    log(`Could not cancel this run: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (import.meta.main) await main();
