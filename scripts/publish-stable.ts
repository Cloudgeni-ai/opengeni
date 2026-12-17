#!/usr/bin/env bun
/**
 * Publish the committed lockstep versions as `latest`. Unlike the full
 * release pipeline this only builds and publishes the npm packages; a version
 * that is already on npm is skipped, so a rerun finishes a partial publish.
 * Versions lower than npm's current `latest` are published as `backfill` and
 * never retag `latest` (see `npm-latest-guard.ts`).
 */
import { spawnSync } from "node:child_process";

import { LATEST_DIST_TAG, registryLatest, releaseDistTag } from "./npm-latest-guard";
import { releaseContractPackages, topologicallySortedPackages } from "./publishable-workspaces";
import { publishUnscopedFirst } from "./publish-unscoped-first";
import { sharedLockstepVersion } from "./release/lockstep-version";

function run(command: string, args: string[], cwd?: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

function published(name: string, version: string): boolean {
  const result = spawnSync("npm", ["view", `${name}@${version}`, "version", "--silent"], {
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === version;
}

export async function main(): Promise<void> {
  // npm trusted publishing exchanges this job's GitHub OIDC identity per write.
  if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL || !process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("npm trusted publishing needs GitHub OIDC (`permissions: id-token: write`)");
  }
  const packages = topologicallySortedPackages(releaseContractPackages());
  const version = sharedLockstepVersion(packages);
  run("bun", ["run", "build:packages"]);
  run("bun", ["scripts/publish-closure-guard.ts"]);
  run("bun", ["scripts/rewrite-workspace-deps.ts", "--strip-dev-dependencies"]);
  run("bun", ["scripts/rewrite-entry-points.ts"]);
  // The unscoped CLI is best-effort: a refused write warns and never fails this run.
  await publishUnscopedFirst();
  // Read npm latest right before the scoped writes, not before the build, so a
  // publication that finished meanwhile is seen.
  const tag = await releaseDistTag(
    packages,
    (name) => registryLatest(name),
    (message) => process.stdout.write(`${message}\n`),
  );
  process.stdout.write(`Publishing ${packages.length} packages at ${version} as ${tag}\n`);
  for (const pkg of packages) {
    if (published(pkg.name, pkg.version)) {
      if (tag !== LATEST_DIST_TAG) {
        process.stdout.write(`${pkg.name}@${pkg.version} already published; latest unchanged\n`);
        continue;
      }
      process.stdout.write(`${pkg.name}@${pkg.version} already published; tagging latest\n`);
      run("npm", ["dist-tag", "add", `${pkg.name}@${pkg.version}`, LATEST_DIST_TAG]);
      continue;
    }
    run("npm", ["publish", "--tag", tag, "--access", "public"], pkg.dir);
  }
}

if (import.meta.main) await main();
