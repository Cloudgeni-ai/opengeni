#!/usr/bin/env bun
// Builds scripts/ci/unit-shard-profile.gen.json from Batch CI unit shard logs.
//
//   bun scripts/ci/unit-shard-profile.ts --latest 5
//   bun scripts/ci/unit-shard-profile.ts <runId>[:<attempt>] ...
//
// `--latest` reads the newest batches that passed on their first attempt. Each
// file's weight is the lower median of its observed times. A time is the
// runner's `[unit-shard] finished:` record for a single-file process that
// passed. Logs from before that record match bun's `Ran N tests across 1 file.
// [T]` line to the start line T earlier, only when no other file started
// within the longest startup delay seen; otherwise the time is dropped rather
// than guessed. A killed or failed file is never counted.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { UNIT_SHARD_PROFILE } from "./workspace";

const REPOSITORY = "Cloudgeni-ai/opengeni";
const USAGE = "usage: unit-shard-profile.ts --latest <count> | <runId>[:<attempt>] ...";
const START = /\[unit-shard\] [A-Za-z-]+: .*files=(\S+)/;
const RAN = /Ran \d+ tests? across 1 file\. \[([\d.]+)(ms|s)\]/;
const FINISHED = /\[unit-shard\] finished: exitCode=(\d+) elapsedMs=(\d+) files=(\S+)$/;
const FAILED = /\[unit-shard\] failed: exitCode=\d+ files=(.+)$/;
// Bun's own clock starts just after the runner logs the start line: within
// 50 ms in 99% and 100 ms in 99.9% of 26,626 Batch CI files, and at most
// 1,972 ms. Times print to 10 ms, so the window also reaches a little past
// the start.
const STARTUP_MS = 2000;
const ROUNDING_MS = 60;

/** File times in milliseconds from one unit shard job log. */
export function unitShardLogTimes(log: string): Map<string, number> {
  const lines = log.split("\n");
  if (lines.some((line) => FINISHED.test(line))) {
    const times = new Map<string, number>();
    for (const line of lines) {
      const finished = line.match(FINISHED);
      if (finished && finished[1] === "0") times.set(finished[3]!, Number(finished[2]));
    }
    return times;
  }
  const starts: { path: string; at: number; matched: boolean }[] = [];
  const times = new Map<string, number>();
  const failed = new Set<string>();
  for (const line of lines) {
    const failure = line.match(FAILED);
    if (failure) {
      for (const path of failure[1]!.split(", ")) failed.add(path);
      continue;
    }
    const at = Date.parse(line.slice(0, line.indexOf(" ")));
    const start = line.match(START);
    if (start) {
      if (!start[1]!.endsWith(",")) starts.push({ path: start[1]!, at, matched: false });
      continue;
    }
    const ran = line.match(RAN);
    if (!ran || Number.isNaN(at)) continue;
    const milliseconds = Number(ran[1]) * (ran[2] === "ms" ? 1 : 1000);
    const startedAt = at - milliseconds;
    const candidates = starts.filter(
      (candidate) =>
        candidate.at <= startedAt + ROUNDING_MS && candidate.at >= startedAt - STARTUP_MS,
    );
    if (candidates.length !== 1 || candidates[0]!.matched) continue;
    candidates[0]!.matched = true;
    times.set(candidates[0]!.path, milliseconds);
  }
  for (const path of failed) times.delete(path);
  return times;
}

function gh(args: string[]): string {
  // GitHub's log endpoints answer 502 now and then; a later try succeeds.
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (result.status === 0) return result.stdout;
    if (attempt === 4) throw new Error(`gh ${args.join(" ")}: ${result.stderr.trim()}`);
    Bun.sleepSync(attempt * 3000);
  }
}

/** The newest `count` batch runs that passed on their first attempt. */
export function latestBatchRuns(
  runs: readonly { id: number; head_branch: string | null; run_attempt: number }[],
  count: number,
): { runId: number; attempt: number }[] {
  const latest = runs
    .filter((run) => run.head_branch?.startsWith("batch/") && run.run_attempt === 1)
    .slice(0, count)
    .map((run) => ({ runId: run.id, attempt: 1 }));
  if (latest.length < count) throw new Error(`found only ${latest.length} passed batch run(s)`);
  return latest;
}

function requestedRuns(args: readonly string[]): { runId: number; attempt: number }[] {
  if (args[0] === "--latest") {
    const count = Number(args[1]);
    if (args.length !== 2 || !Number.isSafeInteger(count) || count < 1) throw new Error(USAGE);
    // GitHub lists the newest runs first.
    const path = `repos/${REPOSITORY}/actions/workflows/ci.yml/runs?event=push&status=success&per_page=100`;
    return latestBatchRuns(JSON.parse(gh(["api", path])).workflow_runs, count);
  }
  const runs = args.map((value) => {
    const [runId, attempt = "1"] = value.split(":");
    return { runId: Number(runId), attempt: Number(attempt) };
  });
  if (runs.length === 0 || runs.some((run) => !run.runId || !run.attempt)) throw new Error(USAGE);
  return runs;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main(): Promise<void> {
  const runs = requestedRuns(process.argv.slice(2));
  const observed = new Map<string, number[]>();
  const sources = [];
  for (const { runId, attempt } of runs) {
    // A rerun attempt lists the jobs it reused from the earlier attempt again,
    // under new ids. Count only jobs that started in this attempt.
    const attemptStartedAt = Date.parse(
      JSON.parse(gh(["api", `repos/${REPOSITORY}/actions/runs/${runId}/attempts/${attempt}`]))
        .run_started_at,
    );
    const jobs = JSON.parse(
      gh([
        "api",
        `repos/${REPOSITORY}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`,
      ]),
    ).jobs.filter(
      (job: { name: string; started_at: string }) =>
        /^Unit tests \(shard \d+\/\d+\)$/.test(job.name) &&
        Date.parse(job.started_at) >= attemptStartedAt,
    );
    for (const job of jobs) {
      const log = gh([
        "api",
        "--allow-escape-sequences",
        `repos/${REPOSITORY}/actions/jobs/${job.id}/logs`,
      ]).replace(
        // oxlint-disable-next-line no-control-regex
        /\x1b\[[0-9;]*m/g,
        "",
      );
      for (const [path, milliseconds] of unitShardLogTimes(log)) {
        observed.set(path, [...(observed.get(path) ?? []), milliseconds]);
      }
    }
    sources.push({
      runId,
      attempt,
      sourceSha: jobs[0]?.head_sha ?? null,
      jobIds: jobs.map((job: { id: number }) => job.id),
    });
  }
  const root = process.cwd();
  const lines = [...observed.keys()]
    .filter((path) => existsSync(join(root, path)))
    .sort()
    .map((path) => {
      const times = observed.get(path)!.sort((left, right) => left - right);
      const weight = Math.max(1, Math.round(times[Math.floor((times.length - 1) / 2)]!));
      const entry = { sha256: sha256(join(root, path)), planningWeight: weight };
      return `    ${JSON.stringify(path)}: ${JSON.stringify(entry)}`;
    });
  const header = {
    schemaVersion: 1,
    tier: "unit",
    units: "milliseconds",
    evidence: {
      repository: REPOSITORY,
      measurement:
        "Each file's own process time from bun's Ran line in Batch CI unit shard logs, including its share of a runner it shares with other files. Killed files are never counted.",
      selection:
        "Every unit shard job of the listed runs. Each weight is the file's lower-median observed time; sha256 is the file's content when the profile was built.",
      sources,
    },
    environment: {
      // The runners that measured the files, not the machine reading their logs.
      platform: "linux",
      architecture: "x64",
      bunVersion: readFileSync(join(root, ".bun-version"), "utf8").trim(),
      bunVersionFileSha256: sha256(join(root, ".bun-version")),
      dependencyLockSha256: sha256(join(root, "bun.lock")),
    },
  };
  const body = JSON.stringify(header, null, 2).replace(/\n}$/, "");
  writeFileSync(
    join(root, UNIT_SHARD_PROFILE),
    `${body},\n  "entries": {\n${lines.join(",\n")}\n  }\n}\n`,
  );
  process.stdout.write(`${UNIT_SHARD_PROFILE}: ${lines.length} files from ${runs.length} run(s)\n`);
}

if (import.meta.main) await main();
