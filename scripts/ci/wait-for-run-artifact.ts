#!/usr/bin/env bun
// The sandbox and desktop image jobs build every layer that does not need the
// artifact runtime while artifact-runtime.yml is still producing it, then wait
// here for that run-local artifact. artifact-runtime.yml uploads it only after
// it proved the complete target matrix, so its presence in this run is the
// evidence a job-level `needs` gave; the image build still verifies it against
// the exact source SHA. A failed producer fails the wait at once.
//
// The run's artifact listing is not consistent from one read to the next: it
// can show an artifact that the next lookup by name, including the one
// actions/download-artifact makes, does not find yet. So the wait is not over
// when the artifact is listed but when it has been downloaded: by the id the
// listing gave, retried while GitHub cannot serve it yet, checked against the
// listed size and digest, and extracted into --path.
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { retryingFetch, type RetryOptions } from "./batch-receipt";

export type RunJob = { name: string; status: string; conclusion: string | null };
/** The listing's row for the artifact. `digest` is the archive's `sha256:<hex>`. */
export type ListedArtifact = { id: number; sizeInBytes: number; digest: string | null };
export type Verdict =
  | { kind: "ready" }
  | { kind: "wait"; pending: number }
  | { kind: "failed"; reason: string };
/** What one attempt to fetch a listed artifact found. */
export type Receipt =
  | { kind: "received" }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; reason: string };

/** Polls in a row the producer may report success before its artifact is listed. */
export const SETTLED_POLLS_WITHOUT_ARTIFACT = 6;
/** Polls in a row the producer may show no job at all before the wait fails. */
export const ABSENT_POLLS_WITHOUT_PRODUCER = 30;
/**
 * Polls on which the artifact may be listed but not yet downloadable before
 * the wait fails: about two minutes at the default poll interval.
 */
export const UNAVAILABLE_DOWNLOADS = 12;
/**
 * Reads in a row that may be refused (401, 403 or 404, but not a rate limit)
 * before the wait fails.
 */
export const REFUSED_READS = 3;
/** One attempt to read the archive from storage; a failed one waits for the next poll. */
export const ARCHIVE_READ_TIMEOUT_MS = 2 * 60_000;
/**
 * Leaves room under the wait step's 60-minute timeout for one last poll (two
 * GitHub reads that retry for up to about 137 seconds each, and one archive
 * read), so the wait reports why it failed instead of being killed.
 */
export const DEADLINE_MS = 50 * 60_000;

/** A GitHub read that answered with an error status. */
export class GitHubReadError extends Error {
  constructor(
    readonly status: number,
    path: string,
    /** GitHub also answers a rate-limited read with 403. */
    readonly rateLimited = false,
  ) {
    super(`GitHub ${status}${rateLimited ? " (rate limited)" : ""} for ${path}`);
  }

  /** A permission, token or run problem that retrying will not fix. */
  get refused(): boolean {
    return [401, 403, 404].includes(this.status) && !this.rateLimited;
  }
}

/** GitHub's rate-limit answers, as scripts/ci/github-pr-ci.ts reads them. */
export function isRateLimited(response: Response): boolean {
  if (response.status !== 403 && response.status !== 429) return false;
  return (
    response.headers.get("x-ratelimit-remaining") === "0" ||
    Number(response.headers.get("retry-after")) > 0
  );
}

/**
 * `jobs` is the run's latest attempt of every job. A called workflow's jobs are
 * named `<caller job name> / <job name>`; `producer` is the caller job name.
 * The caller job itself is listed under `producer` when the called workflow
 * never started its jobs, for example when it was skipped or failed to start.
 */
export function verdict(
  artifactListed: boolean,
  jobs: readonly RunJob[],
  producer: string,
  settledPolls: number,
  absentPolls = 0,
): Verdict {
  if (artifactListed) return { kind: "ready" };
  const caller = jobs.find((job) => job.name === producer);
  if (caller?.status === "completed" && caller.conclusion !== "success")
    return {
      kind: "failed",
      reason:
        caller.conclusion === "skipped"
          ? `${producer} was skipped`
          : `${producer} concluded ${caller.conclusion}`,
    };
  const produced = jobs.filter((job) => job.name.startsWith(`${producer} / `));
  const failed = produced.find(
    (job) =>
      job.status === "completed" && job.conclusion !== "success" && job.conclusion !== "skipped",
  );
  if (failed) return { kind: "failed", reason: `${failed.name} concluded ${failed.conclusion}` };
  const pending = produced.filter((job) => job.status !== "completed").length;
  if (produced.length === 0 && absentPolls >= ABSENT_POLLS_WITHOUT_PRODUCER)
    return { kind: "failed", reason: `${producer} started no jobs in this run` };
  if (produced.length > 0 && pending === 0 && settledPolls >= SETTLED_POLLS_WITHOUT_ARTIFACT) {
    const skipped = produced.find((job) => job.conclusion === "skipped");
    return {
      kind: "failed",
      reason: skipped
        ? `${skipped.name} was skipped`
        : `${producer} finished without uploading the artifact`,
    };
  }
  return { kind: "wait", pending };
}

export type RunReads = {
  listedArtifact(name: string): Promise<ListedArtifact | undefined>;
  latestJobs(): Promise<RunJob[]>;
  /**
   * Writes the artifact's archive to `file`. Returns false while GitHub cannot
   * serve it yet (404); throws for every other failure.
   */
  downloadArtifact(artifact: ListedArtifact, file: string): Promise<boolean>;
};

export function githubRunReads(
  repository: string,
  runId: string,
  token: string,
  fetcher: typeof fetch = fetch,
  retry: RetryOptions = {},
): RunReads {
  const repoApi = `https://api.github.com/repos/${repository}/actions`;
  const api = `${repoApi}/runs/${runId}`;
  const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" };
  const get = async (path: string): Promise<Record<string, unknown>> => {
    const response = await retryingFetch(fetcher, `${api}/${path}`, { headers }, 30_000, retry);
    if (!response.ok)
      throw new GitHubReadError(response.status, `runs/${runId}/${path}`, isRateLimited(response));
    return (await response.json()) as Record<string, unknown>;
  };
  return {
    async listedArtifact(name) {
      const page = await get(`artifacts?name=${encodeURIComponent(name)}&per_page=100`);
      const artifacts = (page.artifacts ?? []) as {
        id?: number;
        name?: string;
        expired?: boolean;
        size_in_bytes?: number;
        digest?: string | null;
      }[];
      const matches = artifacts.filter(
        (artifact) => artifact.name === name && artifact.expired !== true,
      );
      if (matches.length === 0) return undefined;
      if (matches.length > 1)
        throw new Error(`runs/${runId} lists ${matches.length} artifacts named ${name}`);
      const [artifact] = matches;
      if (typeof artifact?.id !== "number" || typeof artifact.size_in_bytes !== "number")
        throw new Error(`runs/${runId} lists ${name} without an id and size`);
      return {
        id: artifact.id,
        sizeInBytes: artifact.size_in_bytes,
        digest: artifact.digest ?? null,
      };
    },
    async latestJobs() {
      const jobs: RunJob[] = [];
      for (let page = 1; ; page++) {
        const body = await get(`jobs?filter=latest&per_page=100&page=${page}`);
        const rows = (body.jobs ?? []) as RunJob[];
        jobs.push(...rows);
        if (rows.length < 100 || jobs.length >= Number(body.total_count ?? 0)) return jobs;
      }
    },
    async downloadArtifact(artifact, file) {
      // GitHub answers with a redirect to a signed storage URL, which must not
      // receive the token.
      const path = `artifacts/${artifact.id}/zip`;
      const answer = await retryingFetch(
        fetcher,
        `${repoApi}/${path}`,
        { headers, redirect: "manual" },
        30_000,
        retry,
      );
      await answer.body?.cancel();
      if (answer.status === 404) return false;
      const location = answer.headers.get("location");
      if (answer.status !== 302 || !location)
        throw new GitHubReadError(answer.status, path, isRateLimited(answer));
      const archive = await retryingFetch(fetcher, location, {}, ARCHIVE_READ_TIMEOUT_MS, {
        ...retry,
        delaysMs: [],
      });
      if (archive.status === 404) {
        await archive.body?.cancel();
        return false;
      }
      if (!archive.ok) {
        await archive.body?.cancel();
        throw new Error(`artifact storage answered ${archive.status} for ${path}`);
      }
      await Bun.write(file, archive);
      return true;
    },
  };
}

/** Extracts a zip archive into an empty directory. */
export async function unzipArchive(archive: string, directory: string): Promise<void> {
  const unzip = Bun.spawn(["unzip", "-q", archive, "-d", directory], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await unzip.exited) !== 0) throw new Error(`unzip exited ${unzip.exitCode} for ${archive}`);
}

export async function sha256File(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

/**
 * Downloads a listed artifact into `directory`, which must be empty or absent,
 * through a zip next to it. The archive is extracted only after its size and
 * digest match the listing.
 */
export function receiveInto(
  reads: Pick<RunReads, "downloadArtifact">,
  directory: string,
  extract: (archive: string, directory: string) => Promise<void> = unzipArchive,
): (artifact: ListedArtifact) => Promise<Receipt> {
  const archive = `${directory.replace(/\/+$/u, "")}.zip`;
  return async (artifact) => {
    // upload-artifact records the digest when it finalizes the upload.
    if (!artifact.digest?.startsWith("sha256:"))
      return { kind: "unavailable", reason: `artifact ${artifact.id} has no sha256 digest yet` };
    try {
      if (!(await reads.downloadArtifact(artifact, archive)))
        return { kind: "unavailable", reason: `GitHub cannot serve artifact ${artifact.id} yet` };
      const size = (await stat(archive)).size;
      if (size !== artifact.sizeInBytes)
        return {
          kind: "failed",
          reason: `artifact ${artifact.id} downloaded ${size} bytes, but the listing says ${artifact.sizeInBytes}`,
        };
      const digest = `sha256:${await sha256File(archive)}`;
      if (digest !== artifact.digest)
        return {
          kind: "failed",
          reason: `artifact ${artifact.id} downloaded as ${digest}, but the listing says ${artifact.digest}`,
        };
      await mkdir(directory, { recursive: true });
      if ((await readdir(directory)).length > 0)
        return { kind: "failed", reason: `${directory} is not empty` };
      await extract(archive, directory);
      return { kind: "received" };
    } finally {
      await rm(archive, { force: true });
    }
  };
}

export async function waitForArtifact(
  reads: RunReads,
  name: string,
  producer: string,
  receive: (artifact: ListedArtifact) => Promise<Receipt>,
  {
    pollMs = 10_000,
    deadlineMs = DEADLINE_MS,
    now = () => Date.now(),
    sleep = (ms: number) => Bun.sleep(ms),
    log = (line: string) => console.log(line),
  } = {},
): Promise<Verdict> {
  const deadline = now() + deadlineMs;
  let settledPolls = 0;
  let absentPolls = 0;
  let refusedReads = 0;
  let unavailableDownloads = 0;
  let lastPending = -1;
  for (;;) {
    try {
      const listed = await reads.listedArtifact(name);
      if (listed) {
        const receipt = await receive(listed);
        refusedReads = 0;
        if (receipt.kind === "received") return { kind: "ready" };
        if (receipt.kind === "failed") return receipt;
        unavailableDownloads++;
        if (unavailableDownloads >= UNAVAILABLE_DOWNLOADS)
          return {
            kind: "failed",
            reason: `${name} is listed but could not be downloaded in ${unavailableDownloads} tries: ${receipt.reason}`,
          };
        log(`[wait-for-run-artifact] ${name} is listed but not downloadable: ${receipt.reason}`);
      } else {
        const jobs = await reads.latestJobs();
        refusedReads = 0;
        const result = verdict(false, jobs, producer, settledPolls, absentPolls);
        if (result.kind !== "wait") return result;
        // Only the called workflow's jobs count: a caller job listed without
        // them is a producer that never started its work.
        const present = jobs.some((job) => job.name.startsWith(`${producer} / `));
        absentPolls = present ? 0 : absentPolls + 1;
        settledPolls = present && result.pending === 0 ? settledPolls + 1 : 0;
        if (result.pending !== lastPending) {
          log(
            `[wait-for-run-artifact] ${name}: ${result.pending} ${producer} job(s) still running`,
          );
          lastPending = result.pending;
        }
      }
    } catch (error) {
      // GitHub failing to answer is not evidence about the producer; keep
      // waiting until the deadline. A read refused again and again (a missing
      // permission or a wrong run) will not recover, so fail it early.
      const refused = error instanceof GitHubReadError && error.refused;
      refusedReads = refused ? refusedReads + 1 : 0;
      if (refusedReads >= REFUSED_READS)
        return { kind: "failed", reason: `GitHub refused ${refusedReads} reads: ${String(error)}` };
      log(`[wait-for-run-artifact] read failed, retrying: ${String(error)}`);
    }
    if (now() >= deadline) return { kind: "failed", reason: `${name} did not appear in time` };
    await sleep(pollMs);
  }
}

if (import.meta.main) {
  const arg = (flag: string) => {
    const index = process.argv.indexOf(flag);
    const value = index >= 0 ? process.argv[index + 1] : undefined;
    if (!value)
      throw new Error(
        `usage: wait-for-run-artifact.ts --name <artifact> --producer <job> --path <directory>`,
      );
    return value;
  };
  const name = arg("--name");
  const producer = arg("--producer");
  const path = arg("--path");
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_TOKEN } = process.env;
  if (!GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_TOKEN)
    throw new Error("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_TOKEN are required");
  const reads = githubRunReads(GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_TOKEN);
  const result = await waitForArtifact(reads, name, producer, receiveInto(reads, path));
  if (result.kind !== "ready") {
    console.log(`::error::${result.kind === "failed" ? result.reason : "unexpected wait"}`);
    process.exit(1);
  }
  console.log(`[wait-for-run-artifact] ${name} is downloaded and verified in ${path}`);
}
