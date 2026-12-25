#!/usr/bin/env bun
// Lets a merge batch use the macOS runtime files main already built and smoked
// from the same inputs, so it does not wait for macOS runners. ci.yml runs this
// only for batch/** pushes: main, release candidates and every other caller of
// artifact-runtime.yml always build on a real Mac.
//
// A donor is a main push whose own macOS jobs and runtime assembly succeeded in
// the last 24 hours. Its commit must still be on main and none of the build's
// inputs may differ from the batch. If a newer main run failed one of those
// jobs, nothing is reused until a later one passes. Each file must match the
// digest GitHub recorded for the upload and the donor's own smoke receipt.
//
// Anything else, including an unreadable answer, leaves the output empty and
// the batch builds on macOS as before. This script never fails the batch.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MAC_BUILD_INPUTS } from "../artifact-runtime-inputs";
import { BATCH_PREFIX, CI_WORKFLOW } from "../batcher/model";
import { retryingFetch, type RetryOptions } from "./batch-receipt";
import {
  githubRunReads,
  receiveInto,
  sha256File,
  type ListedArtifact,
  type RunJob,
} from "./wait-for-run-artifact";

export const MAC_TARGETS = ["darwin-x64", "darwin-arm64"] as const;
export type MacTarget = (typeof MAC_TARGETS)[number];
/** The caller job in ci.yml; a called workflow's jobs are listed below it. */
export const PRODUCER = "Build exact artifact runtime inputs";
export const macJobName = (target: MacTarget) => `${PRODUCER} / Native smoke receipt (${target})`;
export const ASSEMBLY_JOB = `${PRODUCER} / Assemble and prove container runtime inputs`;
/** Reused output is never older, so a change in GitHub's Mac image shows within a day. */
export const MAX_AGE_MS = 24 * 60 * 60_000;
/** Pushes to main examined, up to three GitHub reads each; fifteen reads at most in all. */
export const MAX_RUNS = 3;
/**
 * The batcher lands a batch's commits a few seconds apart, and only the last
 * one's run builds the runtime. A run followed this closely by a newer one is
 * skipped without a read.
 */
export const LANDED_TOGETHER_MS = 10_000;
/** The whole lookup; ci.yml gives the job five minutes. */
export const DEADLINE_MS = 3 * 60_000;
/** Written beside the reused files and shown by the assembly job. */
export const PROVENANCE_FILE = "mac-reuse.json";

const PASSED = ["success", "skipped"];
const SHA = /^[0-9a-f]{40}$/u;
const RECEIPT_FILE = "artifact-kernel-build-receipt.json";
const NATIVE_FILE = "opengeni_artifact_kernel.node";
const MAX_RECEIPT_BYTES = 256 * 1024;

export type MainRun = {
  id: number;
  attempt: number;
  sha: string;
  url: string;
  conclusion: string | null;
  createdAt: number;
};
export type MainJob = RunJob & {
  id: number;
  completed_at: string | null;
  steps?: readonly { conclusion?: string | null }[];
};
export type Donor = MainRun & { jobs: Record<MacTarget, number> };

/** Why the batch builds on macOS after all. */
export class BuildInstead extends Error {}

export type Reads = {
  /** Recent ci.yml runs for pushes to main, newest first. */
  mainRuns(): Promise<MainRun[]>;
  /** The jobs of one attempt; the latest result of every job without it. */
  jobs(runId: number, attempt?: number): Promise<MainJob[]>;
  isOnMain(sha: string): Promise<boolean>;
  artifact(runId: number, name: string): Promise<ListedArtifact | undefined>;
  /** Extracts the artifact into an empty directory after checking its digest. */
  receive(runId: number, artifact: ListedArtifact, directory: string): Promise<void>;
};

function macAndAssemblyJobs(run: MainRun, jobs: MainJob[]): (MainJob | undefined)[] {
  return [...MAC_TARGETS.map(macJobName), ASSEMBLY_JOB].map((name) => {
    const matches = jobs.filter((job) => job.name === name);
    if (matches.length > 1) throw new BuildInstead(`${run.url} lists '${name}' twice`);
    return matches[0];
  });
}

/**
 * When GitHub loses a runner, or a run is cancelled while queued, no step of
 * the job reports a failure: the running step stays in progress. That says
 * nothing about the build, so an older run may still do.
 */
function stopIfFailed(run: MainRun, attempt: number, jobs: (MainJob | undefined)[]): void {
  const failed = jobs.find(
    (job) =>
      job?.status === "completed" &&
      !PASSED.includes(job.conclusion ?? "") &&
      (job.steps?.some(({ conclusion }) => !PASSED.includes(conclusion ?? "success")) ?? true),
  );
  if (failed)
    throw new BuildInstead(
      `'${failed.name}' concluded ${failed.conclusion} on main (attempt ${attempt} of ${run.url})`,
    );
}

/** The newest main run whose macOS output may be reused. */
export async function findDonor(
  reads: Pick<Reads, "mainRuns" | "jobs">,
  now: number,
): Promise<Donor> {
  const pushes = (await reads.mainRuns()).filter((run, index, all) => {
    const newer = all[index - 1];
    return !newer || !(newer.createdAt - run.createdAt <= LANDED_TOGETHER_MS);
  });
  for (const run of pushes.slice(0, MAX_RUNS)) {
    const relevant = macAndAssemblyJobs(run, await reads.jobs(run.id));
    stopIfFailed(run, run.attempt, relevant);
    // A rerun that has not passed, or lost its runner, hides a failure in the
    // attempt before it. Attempts before that one are not read.
    if (run.attempt > 1 && relevant.some((job) => job?.conclusion !== "success")) {
      const earlier = run.attempt - 1;
      stopIfFailed(run, earlier, macAndAssemblyJobs(run, await reads.jobs(run.id, earlier)));
    }
    if (run.conclusion !== null && !["success", "cancelled"].includes(run.conclusion)) continue;
    if (!relevant.every((job) => job?.status === "completed" && job.conclusion === "success"))
      continue;
    const [x64, arm64] = relevant as [MainJob, MainJob, MainJob];
    for (const job of [x64, arm64]) {
      const age = now - Date.parse(job.completed_at ?? "");
      if (!(age >= 0 && age <= MAX_AGE_MS))
        throw new BuildInstead(`main last built the macOS files more than a day ago (${run.url})`);
    }
    return { ...run, jobs: { "darwin-x64": x64.id, "darwin-arm64": arm64.id } };
  }
  throw new BuildInstead("no recent main run has finished macOS files");
}

/** Requires exactly the target's receipt and library, and the library its receipt describes. */
export async function verifyTarget(directory: string, target: MacTarget): Promise<string> {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isFile()) throw new BuildInstead(`${target}: ${entry.name} is not a regular file`);
      return path;
    })
    .sort();
  const receiptPath = join(directory, "native", target, RECEIPT_FILE);
  const nativePath = join(directory, "native", target, NATIVE_FILE);
  if (JSON.stringify(files) !== JSON.stringify([receiptPath, nativePath].sort()))
    throw new BuildInstead(`${target}: the artifact does not hold exactly the two expected files`);
  if (statSync(receiptPath).size > MAX_RECEIPT_BYTES)
    throw new BuildInstead(`${target}: the receipt is too large`);
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  const sha256 = `sha256:${await sha256File(nativePath)}`;
  const [file] = receipt.runtimeFiles ?? [];
  if (
    receipt.schemaVersion !== 2 ||
    receipt.producer !== "opengeni-artifact-kernel-smoke-v2" ||
    receipt.target !== target ||
    receipt.kind !== "native" ||
    receipt.runtimeFiles?.length !== 1 ||
    file.path !== NATIVE_FILE ||
    file.bytes !== statSync(nativePath).size ||
    file.sha256 !== sha256
  )
    throw new BuildInstead(`${target}: the library is not the one its receipt describes`);
  return sha256;
}

export type Provenance = {
  schemaVersion: 1;
  batchSha: string;
  source: { runId: number; runAttempt: number; runUrl: string; commit: string };
  targets: {
    target: MacTarget;
    jobId: number;
    artifactId: number;
    digest: string;
    sha256: string;
  }[];
};

/** Downloads and checks the donor's files into `output`; throws when the batch must build. */
export async function reuseMacRuntime(
  options: {
    batchSha: string;
    output: string;
    /** Inputs that differ between a main commit and this checkout. */
    changedInputs(sha: string): string[];
    now?: number;
  },
  reads: Reads,
): Promise<Provenance> {
  const donor = await findDonor(reads, options.now ?? Date.now());
  if (!(await reads.isOnMain(donor.sha)))
    throw new BuildInstead(`${donor.sha} is not on main any more`);
  const changed = options.changedInputs(donor.sha);
  if (changed.length > 0)
    throw new BuildInstead(
      `inputs differ from ${donor.sha}: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ` and ${changed.length - 5} more` : ""}`,
    );
  mkdirSync(options.output, { recursive: true });
  if (readdirSync(options.output).length > 0)
    throw new BuildInstead(`${options.output} is not empty`);
  const targets: Provenance["targets"] = [];
  for (const target of MAC_TARGETS) {
    const name = `artifact-runtime-target-${donor.sha}-${target}`;
    const artifact = await reads.artifact(donor.id, name);
    if (!artifact?.digest) throw new BuildInstead(`${name} is missing or expired`);
    const directory = join(options.output, "received", target);
    await reads.receive(donor.id, artifact, directory);
    const sha256 = await verifyTarget(directory, target);
    targets.push({
      target,
      jobId: donor.jobs[target],
      artifactId: artifact.id,
      digest: artifact.digest,
      sha256,
    });
  }
  return {
    schemaVersion: 1,
    batchSha: options.batchSha,
    source: {
      runId: donor.id,
      runAttempt: donor.attempt,
      runUrl: donor.url,
      commit: donor.sha,
    },
    targets,
  };
}

export function githubReads(
  repository: string,
  token: string,
  fetcher: typeof fetch = fetch,
  retry: RetryOptions = {},
): Reads {
  const get = async (path: string): Promise<Record<string, any>> => {
    const response = await retryingFetch(
      fetcher,
      `https://api.github.com/repos/${repository}/${path}`,
      { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" } },
      30_000,
      retry,
    );
    if (!response.ok) throw new Error(`GitHub ${response.status} for ${path}`);
    return (await response.json()) as Record<string, any>;
  };
  const run = (id: number) => githubRunReads(repository, String(id), token, fetcher, retry);
  return {
    async mainRuns() {
      const body = await get("actions/workflows/ci.yml/runs?branch=main&event=push&per_page=100");
      if (!Array.isArray(body.workflow_runs)) throw new Error("the main run listing is missing");
      return (body.workflow_runs as Record<string, any>[])
        .filter(
          (row) =>
            row.head_branch === "main" &&
            row.event === "push" &&
            row.path === CI_WORKFLOW &&
            row.repository?.full_name === repository &&
            row.head_repository?.full_name === repository &&
            Number.isSafeInteger(row.id) &&
            Number.isSafeInteger(row.run_attempt) &&
            SHA.test(row.head_sha),
        )
        .map((row) => ({
          id: row.id,
          attempt: row.run_attempt,
          sha: row.head_sha,
          url: String(row.html_url),
          conclusion: row.conclusion ?? null,
          createdAt: Date.parse(row.created_at),
        }))
        .sort((a, b) => b.id - a.id);
    },
    async jobs(runId, attempt) {
      if (attempt === undefined) return (await run(runId).latestJobs()) as MainJob[];
      const body = await get(`actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`);
      if (!Array.isArray(body.jobs) || body.total_count !== body.jobs.length)
        throw new Error(`the job listing of attempt ${attempt} of run ${runId} is incomplete`);
      return body.jobs;
    },
    isOnMain: async (sha) =>
      ["ahead", "identical"].includes((await get(`compare/${sha}...main?per_page=1`)).status),
    artifact: (runId, name) => run(runId).listedArtifact(name),
    async receive(runId, artifact, directory) {
      const receipt = await receiveInto(run(runId), directory)(artifact);
      if (receipt.kind !== "received") throw new BuildInstead(receipt.reason);
    },
  };
}

/** Fetches one main commit and lists the build inputs that differ from HEAD. */
export function changedInputs(sha: string, cwd = process.cwd()): string[] {
  const git = (...args: string[]) =>
    execFileSync("git", ["--literal-pathspecs", ...args], {
      cwd,
      encoding: "utf8",
      timeout: 60_000,
    });
  git("fetch", "--quiet", "--depth=1", "--no-tags", "origin", sha);
  return git("diff", "--name-only", "--no-renames", "-z", sha, "HEAD", "--", ...MAC_BUILD_INPUTS)
    .split("\0")
    .filter(Boolean);
}

if (import.meta.main) {
  const { GITHUB_REPOSITORY, GITHUB_REF, GITHUB_SHA, GITHUB_TOKEN } = process.env;
  const output = process.argv[2];
  const report = (line: string) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  try {
    if (!GITHUB_REPOSITORY || !GITHUB_SHA || !GITHUB_TOKEN || !output)
      throw new Error("GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN and a directory are required");
    if (!GITHUB_REF?.startsWith(`refs/heads/${BATCH_PREFIX}`))
      throw new BuildInstead("only merge batches reuse macOS files");
    const provenance = await Promise.race([
      reuseMacRuntime(
        { batchSha: GITHUB_SHA, output, changedInputs },
        githubReads(GITHUB_REPOSITORY, GITHUB_TOKEN),
      ),
      Bun.sleep(DEADLINE_MS).then(() => {
        throw new BuildInstead("the lookup took too long");
      }),
    ]);
    // One tree with the layout the target artifacts have, plus the provenance.
    mkdirSync(join(output, "native"));
    for (const target of MAC_TARGETS)
      renameSync(
        join(output, "received", target, "native", target),
        join(output, "native", target),
      );
    await rm(join(output, "received"), { recursive: true });
    await writeFile(join(output, PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, "reused=true\n");
    report(
      `Reusing the macOS runtime files main built for ${provenance.source.commit} (${provenance.source.runUrl}).`,
    );
  } catch (error) {
    report(`Building the macOS runtime files: ${(error as Error).message}.`);
  }
  // The deadline leaves a lookup behind that would keep the process alive.
  process.exit(0);
}
