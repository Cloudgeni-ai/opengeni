import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { ghServerError, GITHUB_READ_ATTEMPTS, githubReadDelayMs } from "./github-read-retry";
import { isPublishedPackageName } from "./publishable-workspaces";

const repository = "Cloudgeni-ai/opengeni";
// spawnSync's default 1 MiB would cut a large listing off with no message.
const GH_MAX_BUFFER = 64 * 1024 * 1024;

export function deployedSource(value: unknown): string {
  const health = value as { ok?: unknown; service?: unknown; deploymentRevision?: unknown };
  if (
    !health ||
    health.ok !== true ||
    health.service !== "opengeni" ||
    typeof health.deploymentRevision !== "string" ||
    !/^[a-f0-9]{40}$/.test(health.deploymentRevision)
  ) {
    throw new Error("Production must report a healthy exact source revision");
  }
  return health.deploymentRevision;
}

export function candidatePackages(value: unknown, sourceSha: string): string[] {
  const candidate = value as { sourceSha?: unknown; schemaVersion?: unknown; packages?: unknown };
  if (
    !candidate ||
    candidate.sourceSha !== sourceSha ||
    candidate.schemaVersion !== 2 ||
    !Array.isArray(candidate.packages)
  ) {
    throw new Error("Candidate must match the deployed source");
  }
  const seen = new Set<string>();
  return candidate.packages.map((pkg: { name: string; version: string }) => {
    if (
      !pkg ||
      !isPublishedPackageName(pkg.name) ||
      typeof pkg.version !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
      seen.has(pkg.name)
    ) {
      throw new Error("Candidate must contain unique stable package versions");
    }
    seen.add(pkg.name);
    return `${pkg.name}@${pkg.version}`;
  });
}

/**
 * Runs `gh` and returns its output. A `gh api` read that GitHub answered with
 * a 5xx is retried a few times with growing waits. A failure names what went
 * wrong: gh's own message, or why gh could not run or finish.
 */
export function runGhCommand(
  args: string[],
  options: { command?: string; sleep?: (milliseconds: number) => void } = {},
): string {
  const sleep = options.sleep ?? ((milliseconds: number) => Bun.sleepSync(milliseconds));
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync(options.command ?? "gh", args, {
      encoding: "utf8",
      maxBuffer: GH_MAX_BUFFER,
    });
    if (!result.error && result.status === 0) return result.stdout;
    const retry =
      args[0] === "api" &&
      !result.error &&
      ghServerError(result.stderr ?? "") &&
      attempt < GITHUB_READ_ATTEMPTS;
    if (!retry) throw new Error(ghFailure(args, result));
    sleep(githubReadDelayMs(attempt - 1));
  }
}

function ghFailure(args: string[], result: SpawnSyncReturns<string>): string {
  const command = `gh ${args.slice(0, 2).join(" ")}`;
  if (result.error) return `${command} failed: ${result.error.message}`;
  const stderr = result.stderr?.trim();
  if (stderr) return stderr;
  return `${command} exited with ${result.status ?? `signal ${result.signal}`} and no message`;
}

function gh(...args: string[]): string {
  return runGhCommand(args);
}

async function json(url: string, request: typeof fetch): Promise<unknown> {
  const response = await request(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

export async function reconcile(runGh = gh, request: typeof fetch = fetch): Promise<void> {
  const sourceSha = deployedSource(await json("https://app.opengeni.ai/healthz", request));
  let candidateJson: string;
  try {
    candidateJson = runGh(
      "release",
      "download",
      `opengeni-candidate-${sourceSha}`,
      "--repo",
      repository,
      "--pattern",
      "release-candidate.json",
      "--output",
      "-",
    );
  } catch (error) {
    // A deploy that bypassed the release pipeline has no candidate, so there is
    // no package set this job may publish. Packages for it are published by hand.
    if (error instanceof Error && /release not found/i.test(error.message)) {
      console.log(`${sourceSha}: no release candidate (direct deploy); nothing to reconcile`);
      return;
    }
    throw error;
  }
  const candidate = JSON.parse(candidateJson);
  const packages = candidatePackages(candidate, sourceSha);
  // Probe availability only. The publisher independently verifies source CI,
  // production ancestry, the complete package closure and registry identity.
  const missing = await Promise.all(
    packages.map(async (spec) => {
      const split = spec.lastIndexOf("@");
      const response = await request(
        `https://registry.npmjs.org/${encodeURIComponent(spec.slice(0, split))}/${spec.slice(split + 1)}`,
        { signal: AbortSignal.timeout(30_000) },
      );
      if (response.status === 404) return true;
      if (!response.ok) throw new Error(`Registry probe failed: HTTP ${response.status}`);
      return false;
    }),
  );
  if (!missing.some(Boolean)) {
    console.log(`${sourceSha}: packages already available`);
    return;
  }
  const runs = JSON.parse(
    runGh(
      "api",
      `repos/${repository}/actions/workflows/publish-packages.yml/runs?per_page=100`,
      // The full listing is over 1 MB; only these two fields are read.
      "--jq",
      "{workflow_runs: [.workflow_runs[] | {display_title, status}]}",
    ),
  );
  if (
    runs.workflow_runs.some(
      (run: { display_title: string; status: string }) =>
        run.display_title === `publish-packages:${sourceSha}` && run.status !== "completed",
    )
  ) {
    console.log(`${sourceSha}: publication already running`);
    return;
  }
  runGh(
    "workflow",
    "run",
    "publish-packages.yml",
    "--repo",
    repository,
    "--ref",
    "main",
    "-f",
    `source_sha=${sourceSha}`,
    "-f",
    `expected_packages=${packages.join(",")}`,
    "-f",
    "confirm=true",
  );
  console.log(`${sourceSha}: dispatched exact package publication`);
}

if (import.meta.main) await reconcile();
