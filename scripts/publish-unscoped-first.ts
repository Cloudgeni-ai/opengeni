#!/usr/bin/env bun
/**
 * Publish the unscoped `opengeni` CLI, best-effort, before the `@opengeni/*`
 * packages (part of `bun run release:publish` and `publish-stable.ts`).
 *
 * The CLI is outside the release contract (see `isBestEffortPublication`): the
 * release must not fail because of it. If npm refuses the write, for example
 * because the `opengeni` package does not trust this workflow for npm trusted
 * publishing, this step prints a GitHub Actions warning and a step-summary line
 * and exits 0.
 *
 * Whatever happens, the CLI is then marked private in the ephemeral CI
 * checkout so `changeset publish` never tries it again. npm can acknowledge a
 * publish minutes before it shows the version, and a second attempt in that
 * window fails with "cannot publish over previously staged version".
 *
 * A version already on npm is left alone, so reruns are idempotent. When npm
 * answers a publish with that conflict (E409), it counts as published only
 * after the registry serves this exact version with the tarball integrity of
 * this checkout; any other refusal is a warning, never a publication.
 *
 * The version is tagged `latest` only when that does not move `latest` back
 * (see `npm-latest-guard.ts`); a lower version is published as `backfill`.
 *
 * When OPENGENI_CLI_PUBLISH_RECEIPT names a file, it records whether this run
 * may have written the CLI. The workflow's settle step requires npm to show
 * the CLI unless the receipt says npm certainly has no write of this run.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CliPublishReceipt,
  registryLatest,
  releaseDistTag,
  type ReleaseDistTag,
} from "./npm-latest-guard";
import { isNpmDefinitiveRefusalText, isNpmVersionConflictText } from "./npm-publish-outcome";
import {
  OPENGENI_CLI_PACKAGE_NAME,
  publishableWorkspacePackages,
  repoRoot,
  type WorkspacePackage,
} from "./publishable-workspaces";

export type UnscopedPublication = "absent" | "already-published" | "published" | "skipped";

export type UnscopedPublisher = {
  packages(): readonly Pick<WorkspacePackage, "name" | "version" | "dir">[];
  published(name: string, version: string): boolean;
  /** The package's current npm `latest`, or null when it has none. */
  latest(name: string): Promise<string | null>;
  /** Publish the package in `directory` under `tag`; throw when npm refuses it. */
  publish(directory: string, tag: ReleaseDistTag): void;
  /** The integrity of the tarball npm would publish from `directory`. */
  localIntegrity(directory: string): string;
  /** The registry's integrity for the version, waiting briefly for npm to show it; null if absent. */
  registryIntegrity(name: string, version: string): Promise<string | null>;
  /** Keep a later `changeset publish` from trying the package in `directory`. */
  exclude(directory: string): void;
  /** Record for the workflow whether this run may have written the CLI. */
  record?(receipt: CliPublishReceipt): void;
  log(message: string): void;
  warn(message: string): void;
};

/** An `npm publish` refusal, with npm's combined output for classification. */
export class NpmPublishError extends Error {
  constructor(
    message: string,
    readonly output: string,
  ) {
    super(message);
  }
}

/** Whether npm refused the publish because this version already exists or is staged. */
export function isVersionConflict(error: unknown): boolean {
  const text = error instanceof NpmPublishError ? `${error.message}\n${error.output}` : "";
  return isNpmVersionConflictText(text);
}

/**
 * Whether npm certainly refused the write: it rejected the credentials or
 * the rights to publish, so no version was accepted. A timeout, a server
 * error or an unknown failure may still have been accepted.
 */
export function isDefinitiveRefusal(error: unknown): boolean {
  const text = error instanceof NpmPublishError ? error.output : "";
  return isNpmDefinitiveRefusalText(text);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function npmVersionPublished(name: string, version: string): boolean {
  const result = spawnSync("npm", ["view", `${name}@${version}`, "version", "--silent"], {
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === version;
}

function npmPublish(directory: string, tag: ReleaseDistTag): void {
  // Same transport as `changeset publish`: npm honors publishConfig
  // (access public, provenance) and runs the prepublishOnly release guard.
  // Output is captured to classify a refusal, then passed through to the log.
  const result = spawnSync("npm", ["publish", "--access", "public", "--tag", tag], {
    cwd: directory,
    stdio: ["inherit", "pipe", "pipe"],
    encoding: "utf8",
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  if (result.status !== 0) {
    throw new NpmPublishError(
      `npm publish exited ${result.status ?? `on ${result.signal ?? result.error?.message}`}`,
      `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
    );
  }
}

function npmPackIntegrity(directory: string): string {
  // The prepublishOnly guard only checks; it does not change the packed bytes.
  const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: directory,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`npm pack exited ${result.status}: ${result.stderr}`);
  const [packed] = JSON.parse(result.stdout) as { integrity?: unknown }[];
  if (typeof packed?.integrity !== "string") throw new Error("npm pack reported no integrity");
  return packed.integrity;
}

export type RegistryIntegrityReader = {
  request?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

/**
 * The registry's `dist.integrity` of `name@version`, polled until npm shows
 * the version (a just-staged version can take minutes), or null if it never does.
 */
export async function registryIntegrity(
  name: string,
  version: string,
  reader: RegistryIntegrityReader = {},
): Promise<string | null> {
  const request = reader.request ?? fetch;
  const sleep = reader.sleep ?? ((milliseconds: number) => Bun.sleep(milliseconds));
  const now = reader.now ?? (() => performance.now());
  const deadline = now() + (reader.timeoutMs ?? 10 * 60_000);
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}?write=true`;
  for (;;) {
    try {
      const response = await request(url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) {
        const manifest = (await response.json()) as {
          name?: unknown;
          version?: unknown;
          dist?: { integrity?: unknown };
        };
        if (
          manifest.name === name &&
          manifest.version === version &&
          typeof manifest.dist?.integrity === "string"
        ) {
          return manifest.dist.integrity;
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } catch {
      // A transient read error is retried until the deadline.
    }
    if (now() >= deadline) return null;
    await sleep(10_000);
  }
}

/** Mark the package private in this (ephemeral, never committed) checkout. */
export function markPrivate(directory: string): void {
  const path = join(directory, "package.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  manifest.private = true;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function githubWarning(message: string): void {
  const annotation = message.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");
  process.stdout.write(
    `::warning title=${OPENGENI_CLI_PACKAGE_NAME} not published::${annotation}\n`,
  );
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      appendFileSync(summary, `- :warning: ${message}\n`);
    } catch {
      // The annotation above already carries the warning.
    }
  }
}

const npmPublisher: UnscopedPublisher = {
  packages: () => publishableWorkspacePackages(),
  published: npmVersionPublished,
  latest: (name) => registryLatest(name),
  publish: npmPublish,
  localIntegrity: npmPackIntegrity,
  registryIntegrity: (name, version) => registryIntegrity(name, version),
  exclude: markPrivate,
  record: (receipt) => {
    const path = process.env.OPENGENI_CLI_PUBLISH_RECEIPT;
    if (path) writeFileSync(path, `${JSON.stringify(receipt)}\n`);
  },
  log: (message) => process.stdout.write(`${message}\n`),
  warn: githubWarning,
};

/**
 * Whether npm's version-conflict refusal means this exact version is on npm:
 * the registry serves it with the integrity of the tarball from `directory`.
 */
async function conflictIsSameVersion(
  publisher: UnscopedPublisher,
  cli: Pick<WorkspacePackage, "name" | "version">,
  directory: string,
): Promise<boolean> {
  const local = publisher.localIntegrity(directory);
  const registry = await publisher.registryIntegrity(cli.name, cli.version);
  if (registry === local) return true;
  publisher.log(
    registry === null
      ? `npm reported a version conflict, but does not serve ${cli.name}@${cli.version}`
      : `npm serves ${cli.name}@${cli.version} with integrity ${registry}, not this checkout's ${local}`,
  );
  return false;
}

/** Publish the CLI if it is publishable and not on npm yet; never throws. */
export async function publishUnscopedFirst(
  publisher: UnscopedPublisher = npmPublisher,
): Promise<UnscopedPublication> {
  let cli: Pick<WorkspacePackage, "name" | "version" | "dir"> | undefined;
  try {
    cli = publisher.packages().find((pkg) => pkg.name === OPENGENI_CLI_PACKAGE_NAME);
  } catch (error) {
    publisher.warn(
      `Could not read the ${OPENGENI_CLI_PACKAGE_NAME} package (${errorMessage(error)}); ` +
        "the @opengeni packages publish without it.",
    );
    record(publisher, { name: OPENGENI_CLI_PACKAGE_NAME, version: null, mayHaveWritten: false });
    return "skipped";
  }
  if (!cli) {
    publisher.log(`${OPENGENI_CLI_PACKAGE_NAME} is not in the publishable set; nothing to do`);
    record(publisher, { name: OPENGENI_CLI_PACKAGE_NAME, version: null, mayHaveWritten: false });
    return "absent";
  }
  const directory = join(repoRoot, cli.dir);
  const write = { attempted: false, refused: false };
  const outcome = await publishCli(publisher, cli, directory, write);
  record(publisher, {
    name: cli.name,
    version: cli.version,
    mayHaveWritten: write.attempted && !write.refused,
  });
  try {
    publisher.exclude(directory);
  } catch (excludeError) {
    publisher.warn(
      `Could not exclude ${cli.name} from changeset publish: ${errorMessage(excludeError)}`,
    );
  }
  return outcome;
}

function record(publisher: UnscopedPublisher, receipt: CliPublishReceipt): void {
  try {
    publisher.record?.(receipt);
  } catch (error) {
    // Without a receipt the settle step requires npm to show the CLI.
    publisher.warn(`Could not record the ${receipt.name} publication: ${errorMessage(error)}`);
  }
}

async function publishCli(
  publisher: UnscopedPublisher,
  cli: Pick<WorkspacePackage, "name" | "version" | "dir">,
  directory: string,
  write: { attempted: boolean; refused: boolean },
): Promise<Exclude<UnscopedPublication, "absent">> {
  try {
    if (publisher.published(cli.name, cli.version)) {
      publisher.log(`${cli.name}@${cli.version} is already published`);
      return "already-published";
    }
    const tag = await releaseDistTag([cli], (name) => publisher.latest(name), publisher.log);
    publisher.log(
      `Publishing ${cli.name}@${cli.version} (best-effort, dist-tag ${tag}) before the @opengeni packages`,
    );
    try {
      write.attempted = true;
      publisher.publish(directory, tag);
    } catch (error) {
      write.refused = isDefinitiveRefusal(error);
      if (isVersionConflict(error) && (await conflictIsSameVersion(publisher, cli, directory))) {
        publisher.log(
          `npm already has ${cli.name}@${cli.version} with the same tarball integrity; ` +
            "counting it as published",
        );
        return "already-published";
      }
      throw error;
    }
    return "published";
  } catch (error) {
    publisher.warn(
      `${cli.name}@${cli.version} was not published: ${errorMessage(error)}. ` +
        `The release continues with the @opengeni packages. Check that the unscoped npm package ` +
        `"${cli.name}" trusts this workflow and environment for npm trusted publishing ` +
        `(see "npm trusted publishing" in CONTRIBUTING.md).`,
    );
    return "skipped";
  }
}

if (import.meta.main) await publishUnscopedFirst();
