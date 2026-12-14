#!/usr/bin/env bun
// Builds scripts/ci/unit-shard-profile.gen.json from Batch CI unit shard logs.
//
//   bun scripts/ci/unit-shard-profile.ts <runId>[:<attempt>] ...
//
// Each file's weight is the lower median of its observed times. A time is the
// `Ran N tests across 1 file. [T]` that bun prints when the file's process
// ends, matched to the `[unit-shard] ...: files=<path>` line that started it
// T earlier, so a killed file (no Ran line) is never counted.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { UNIT_SHARD_PROFILE } from "./workspace";

const REPOSITORY = "Cloudgeni-ai/opengeni";
const START = /\[unit-shard\] [A-Za-z-]+: .*files=(\S+)/;
const RAN = /Ran \d+ tests? across 1 file\. \[([\d.]+)(ms|s)\]/;

/** File times in milliseconds from one unit shard job log. */
export function unitShardLogTimes(log: string): Map<string, number> {
  const starts: { path: string; at: number; matched: boolean }[] = [];
  const times = new Map<string, number>();
  for (const line of log.split("\n")) {
    const at = Date.parse(line.slice(0, line.indexOf(" ")));
    const start = line.match(START);
    if (start) {
      starts.push({ path: start[1]!, at, matched: false });
      continue;
    }
    const ran = line.match(RAN);
    if (!ran || Number.isNaN(at)) continue;
    const milliseconds = Number(ran[1]) * (ran[2] === "ms" ? 1 : 1000);
    const startedAt = at - milliseconds;
    let best: (typeof starts)[number] | undefined;
    for (const candidate of starts) {
      if (candidate.matched || candidate.at > at + 500) continue;
      if (!best || Math.abs(candidate.at - startedAt) < Math.abs(best.at - startedAt)) {
        best = candidate;
      }
    }
    if (!best || Math.abs(best.at - startedAt) > 3000) continue;
    best.matched = true;
    times.set(best.path, milliseconds);
  }
  return times;
}

function gh(args: string[]): string {
  const result = spawnSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh ${args.join(" ")}: ${result.stderr.trim()}`);
  return result.stdout;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function main(): Promise<void> {
  const runs = process.argv.slice(2).map((value) => {
    const [runId, attempt = "1"] = value.split(":");
    return { runId: Number(runId), attempt: Number(attempt) };
  });
  if (runs.length === 0 || runs.some((run) => !run.runId || !run.attempt)) {
    throw new Error("usage: unit-shard-profile.ts <runId>[:<attempt>] ...");
  }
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
      platform: process.platform,
      architecture: process.arch,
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
