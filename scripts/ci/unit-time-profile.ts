#!/usr/bin/env bun
/**
 * Measured unit file times for PR planning (pr-fast-plan.ts), recorded in
 * UNIT_TIME_PROFILE in the content-fenced shape of the E2E shard profile.
 *
 * run-unit-shard.ts runs a pool of Bun processes that share one stdout, so a
 * file's `##[group]` header and its closing `Ran N tests across 1 file. [T]`
 * line do not line up. Each process does announce its file when it starts
 * (`[unit-shard] batch|isolated: ... files=<path>`), and its closing line
 * comes T after that: a closing line at time e belongs to the running process
 * that started nearest to e - T.
 *
 * Refresh: download the timestamped logs of every unit shard job of a few
 * successful Batch CI runs (`gh run view <run> --job <job> --log`), then
 *
 *   bun scripts/ci/unit-time-profile.ts --output scripts/ci/unit-time-profile.json \
 *     --run <runId>:<attempt>:<sourceSha> <job logs of that run>... [--run ...]
 *
 * with every source commit available locally (git fetch origin <sha>).
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

import { UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS } from "./workspace";

const TIMESTAMP = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;
const START = /^\[unit-shard\] (?:batch|isolated): .* files=(.+)$/;
const END = /^Ran \d+ tests? across \d+ files?\. \[([\d.]+)(ms|s)\]$/;
/** How far a closing line may sit from its process's start plus duration. */
const MATCH_TOLERANCE_MILLISECONDS = 2_000;

/**
 * Each single-file process's duration in milliseconds, from one unit shard
 * job's timestamped log. A process running several files, or a closing line
 * no running process explains, is left out.
 */
export function unitFileDurationsFromLog(log: string): Map<string, number> {
  const running: { files: string[]; start: number }[] = [];
  const durations = new Map<string, number>();
  for (const line of log.split("\n")) {
    const stamped = TIMESTAMP.exec(line);
    if (!stamped) continue;
    const at = Date.parse(stamped[1]!);
    const text = stamped[2]!.trim();
    const start = START.exec(text);
    if (start) {
      running.push({ files: start[1]!.split(", ").map((path) => path.trim()), start: at });
      continue;
    }
    const end = END.exec(text);
    if (!end) continue;
    const duration = Number(end[1]) * (end[2] === "s" ? 1000 : 1);
    let best = -1;
    for (let index = 0; index < running.length; index++) {
      const gap = Math.abs(at - duration - running[index]!.start);
      if (
        running[index]!.start <= at &&
        gap <= MATCH_TOLERANCE_MILLISECONDS &&
        (best < 0 || gap < Math.abs(at - duration - running[best]!.start))
      )
        best = index;
    }
    if (best < 0) continue;
    const [process] = running.splice(best, 1);
    if (process!.files.length === 1) durations.set(process!.files[0]!, Math.round(duration));
  }
  return durations;
}

type Run = { runId: number; attempt: number; sourceSha: string; logs: string[] };

function parseArguments(args: readonly string[]): { output: string; runs: Run[] } {
  let output: string | undefined;
  const runs: Run[] = [];
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!;
    if (argument === "--output") output = args[++index];
    else if (argument === "--run") {
      const [runId, attempt, sourceSha] = (args[++index] ?? "").split(":");
      if (!runId || !attempt || !/^[0-9a-f]{40}$/.test(sourceSha ?? ""))
        throw new Error("--run takes <runId>:<attempt>:<40-hex sourceSha>");
      runs.push({
        runId: Number(runId),
        attempt: Number(attempt),
        sourceSha: sourceSha!,
        logs: [],
      });
    } else if (runs.length > 0) runs.at(-1)!.logs.push(argument);
    else throw new Error(`unexpected argument ${argument}`);
  }
  if (!output || runs.length === 0 || runs.some((run) => run.logs.length === 0))
    throw new Error(
      "usage: unit-time-profile.ts --output <json> --run <runId>:<attempt>:<sha> <logs>... [--run ...]",
    );
  return { output, runs };
}

function contentHash(sha: string, path: string): string | null {
  const shown = spawnSync("git", ["show", `${sha}:${path}`], { maxBuffer: 64 * 1024 * 1024 });
  return shown.status === 0 ? createHash("sha256").update(shown.stdout).digest("hex") : null;
}

if (import.meta.main) {
  const { output, runs } = parseArguments(process.argv.slice(2));
  // Observations per file, keyed by the file's content in that run's source.
  const observed = new Map<string, Map<string, { ms: number; runId: number; job: string }[]>>();
  for (const run of runs) {
    for (const log of run.logs) {
      for (const [path, ms] of unitFileDurationsFromLog(readFileSync(log, "utf8"))) {
        const sha256 = contentHash(run.sourceSha, path);
        if (!sha256) continue;
        const byContent = observed.get(path) ?? new Map();
        observed.set(path, byContent);
        const list = byContent.get(sha256) ?? [];
        byContent.set(sha256, list);
        list.push({ ms, runId: run.runId, job: basename(log) });
      }
    }
  }
  // The newest run's content of each file is the one recorded; each weight
  // is the lower median of the observations of exactly that content.
  const latest = runs.at(-1)!.sourceSha;
  const hashFile = (path: string) => {
    const sha256 = contentHash(latest, path);
    if (!sha256) throw new Error(`${path} is missing at ${latest}`);
    return sha256;
  };
  const entries: Record<string, { sha256: string; planningWeight: number }> = {};
  for (const path of [...observed.keys()].sort()) {
    const sha256 = contentHash(latest, path) ?? [...observed.get(path)!.keys()][0]!;
    const times = (observed.get(path)!.get(sha256) ?? []).map(({ ms }) => ms).sort((a, b) => a - b);
    if (times.length === 0) continue;
    const weight = Math.max(1, times[Math.floor((times.length - 1) / 2)]!);
    if (weight < UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS) continue;
    entries[path] = { sha256, planningWeight: weight };
  }
  const profile = {
    schemaVersion: 1,
    tier: "unit",
    units: "milliseconds",
    evidence: {
      repository: "Cloudgeni-ai/opengeni",
      targetSha: latest,
      measurement:
        "Each single-file Bun process's own `Ran ... [T]` duration in a successful Batch CI unit shard job, matched to the process that started T before it (unit-time-profile.ts). Files whose lower-median time is under the minimum are left to the source estimate.",
      minimumMilliseconds: UNIT_TIME_PROFILE_MINIMUM_MILLISECONDS,
      sources: runs.map(({ runId, attempt, sourceSha }) => ({ runId, attempt, sourceSha })),
    },
    environment: {
      platform: "linux",
      architecture: "x64",
      bunVersion: Bun.version,
      bunVersionFileSha256: hashFile(".bun-version"),
      dependencyLockSha256: hashFile("bun.lock"),
    },
    entries,
  };
  writeFileSync(output, `${JSON.stringify(profile, null, 2)}\n`);
  console.log(`${Object.keys(entries).length} file(s) recorded in ${output}`);
}
