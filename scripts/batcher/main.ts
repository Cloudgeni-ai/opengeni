#!/usr/bin/env bun
// One merge batcher pass, run by .github/workflows/merge-batcher.yml.
// `--dry-run` prints what it would do with read-only calls.
import { parseArgs } from "node:util";
import { GitHubRateLimitError, RestGitHub } from "./github";
import { DEFAULT_SETTINGS, type Settings } from "./model";
import { run } from "./pass";

function settings(env: Record<string, string | undefined>): Settings {
  const milliseconds = (name: string, fallbackMs: number) => {
    const value = env[name];
    if (value === undefined || value === "") return fallbackMs;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a number`);
    return parsed * 1000;
  };
  const maxBatch = Number(env.BATCHER_MAX_BATCH || DEFAULT_SETTINGS.maxBatch);
  if (!Number.isSafeInteger(maxBatch) || maxBatch < 1) throw new Error("BATCHER_MAX_BATCH");
  const concurrentBatches = Number(
    env.BATCHER_CONCURRENT_BATCHES || DEFAULT_SETTINGS.concurrentBatches,
  );
  if (concurrentBatches !== 1 && concurrentBatches !== 2)
    throw new Error("BATCHER_CONCURRENT_BATCHES must be 1 or 2");
  return {
    windowMs: milliseconds("BATCHER_WINDOW_SECONDS", DEFAULT_SETTINGS.windowMs),
    maxBatch,
    startTimeoutMs: milliseconds("BATCHER_START_TIMEOUT_SECONDS", DEFAULT_SETTINGS.startTimeoutMs),
    concurrentBatches,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "dry-run": { type: "boolean" },
      "max-minutes": { type: "string" },
    },
  });
  const token = process.env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required");
  const repository = process.env.GITHUB_REPOSITORY ?? "Cloudgeni-ai/opengeni";
  const minutes = Number(values["max-minutes"] ?? 8);
  const gh = new RestGitHub(repository, token);
  try {
    await run(gh, {
      settings: settings(process.env),
      deadline: Date.now() + minutes * 60_000,
      dryRun: values["dry-run"] === true,
    });
  } catch (error) {
    if (!(error instanceof GitHubRateLimitError)) throw error;
    // Nothing is broken: the first pass after the reset goes on from here.
    console.log(
      `::warning title=Merge batcher rate limited::GitHub's rate limit stopped this pass (${error.path}). It resets at ${new Date(error.resetAt).toISOString()}; the next pass after that goes on.`,
    );
  } finally {
    console.log(`GitHub API: ${gh.usage()}`);
  }
}

export { settings };
