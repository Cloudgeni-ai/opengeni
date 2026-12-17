#!/usr/bin/env bun
/**
 * npm trusted publishing (GitHub Actions OIDC) for every npm write this
 * repository makes. No workflow holds a long-lived npm token.
 *
 * npm accepts a write only when the job's GitHub OIDC identity matches a
 * trusted publisher configured on that package: this repository, the
 * workflow file and its environment. `NPM_TRUSTED_PUBLISHERS` is the one list
 * of those identities; `scripts/npm-trusted-publishing.test.ts` keeps it equal
 * to the workflows, and CONTRIBUTING.md explains how to configure a package.
 *
 *   preflight --workflow <file> --root <source>
 *       Before the first write, exchange an OIDC token for every package the
 *       workflow may publish, so a missing package or trusted publisher fails
 *       the run before anything reaches npm. The best-effort unscoped CLI only
 *       warns, as its publication does. Also requires an npm CLI that supports
 *       trusted publishing.
 *   matrix
 *       Print the trusted publishers each publishable package needs.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  isBestEffortPublication,
  OPENGENI_CLI_PACKAGE_NAME,
  publishableWorkspacePackages,
  repoRoot,
} from "./publishable-workspaces";

export const NPM_REGISTRY = "https://registry.npmjs.org";
export const TRUSTED_PUBLISHING_REPOSITORY = "Cloudgeni-ai/opengeni";
/** The first npm CLI that exchanges GitHub OIDC tokens for npm publish. */
export const MINIMUM_TRUSTED_PUBLISHING_NPM = "11.5.1";
/** The first npm CLIs whose `npm dist-tag` also authenticates through OIDC (11.x and 12.x lines). */
export const MINIMUM_TRUSTED_DIST_TAG_NPM = ["11.21.0", "12.2.0"] as const;

/** Which packages a workflow writes: the release contract, all publishable packages, or only the CLI. */
export type TrustedPublisherScope = "contract" | "all" | "cli";

export type TrustedPublisher = {
  workflow: string;
  environment: string;
  scope: TrustedPublisherScope;
  /** The workflow also moves dist-tags with `npm dist-tag` ("Allow npm dist-tag" on npm). */
  distTag: boolean;
};

export const NPM_TRUSTED_PUBLISHERS: readonly TrustedPublisher[] = [
  {
    workflow: "publish-canary.yml",
    environment: "package-release",
    scope: "contract",
    distTag: false,
  },
  { workflow: "publish-stable.yml", environment: "package-release", scope: "all", distTag: true },
  {
    workflow: "publish-packages.yml",
    environment: "package-release",
    scope: "all",
    distTag: false,
  },
  { workflow: "publish-cli.yml", environment: "package-release", scope: "cli", distTag: false },
  { workflow: "release.yml", environment: "production-release", scope: "all", distTag: false },
  {
    workflow: "release-embedded.yml",
    environment: "embedded-release",
    scope: "all",
    distTag: false,
  },
];

export function trustedPublisher(workflow: string): TrustedPublisher {
  const publisher = NPM_TRUSTED_PUBLISHERS.find((entry) => entry.workflow === workflow);
  if (!publisher) throw new Error(`${workflow} is not an npm trusted publisher of this repository`);
  return publisher;
}

export function packagesInScope(names: readonly string[], scope: TrustedPublisherScope): string[] {
  if (scope === "cli") return names.filter((name) => name === OPENGENI_CLI_PACKAGE_NAME);
  if (scope === "contract") return names.filter((name) => !isBestEffortPublication(name));
  return [...names];
}

export class NpmTrustedPublishingError extends Error {}

type OidcEnvironment = Partial<
  Record<"ACTIONS_ID_TOKEN_REQUEST_URL" | "ACTIONS_ID_TOKEN_REQUEST_TOKEN", string>
>;
type Request = (url: string, init: RequestInit) => Promise<Response>;
export type ExchangeOptions = {
  env?: OidcEnvironment;
  request?: Request;
  registry?: string;
  timeoutMs?: number;
};

/** npm's escaped package name for registry paths: `@scope%2fname`. */
export function npmEscapedName(name: string): string {
  return name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
}

async function registryMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown; error?: unknown };
    const message = typeof body.message === "string" ? body.message : body.error;
    return typeof message === "string" ? message.replace(/\s+/g, " ").slice(0, 200) : "";
  } catch {
    return "";
  }
}

/**
 * Exchanges this job's GitHub OIDC identity for a short-lived npm token that
 * may write only `packageName`. Throws before any write when npm refuses.
 * The token is never logged.
 */
export async function exchangeNpmPublishToken(
  packageName: string,
  options: ExchangeOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const request: Request = options.request ?? ((url, init) => fetch(url, init));
  const registry = options.registry ?? NPM_REGISTRY;
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new NpmTrustedPublishingError(
      "GitHub OIDC is unavailable; the publishing job needs `permissions: id-token: write`",
    );
  }
  const idUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  idUrl.searchParams.set("audience", `npm:${new URL(registry).hostname}`);
  const idResponse = await request(idUrl.toString(), {
    headers: {
      authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!idResponse.ok) {
    throw new NpmTrustedPublishingError(
      `GitHub OIDC token request failed with HTTP ${idResponse.status}`,
    );
  }
  const idToken = ((await idResponse.json()) as { value?: unknown }).value;
  if (typeof idToken !== "string" || idToken === "") {
    throw new NpmTrustedPublishingError("GitHub OIDC token response had no token");
  }
  const exchange = await request(
    `${registry}/-/npm/v1/oidc/token/exchange/package/${npmEscapedName(packageName)}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!exchange.ok) {
    const message = await registryMessage(exchange);
    throw new NpmTrustedPublishingError(
      `npm refused trusted publishing for ${packageName} (HTTP ${exchange.status}` +
        `${message ? `: ${message}` : ""}). The package must exist on npm and trust this ` +
        `repository, workflow file and environment, and a trusted publisher that no publish ` +
        `validated within two days of its creation has expired and must be added again; ` +
        `see "npm trusted publishing" in CONTRIBUTING.md.`,
    );
  }
  const token = ((await exchange.json()) as { token?: unknown }).token;
  if (typeof token !== "string" || token === "") {
    throw new NpmTrustedPublishingError(
      `npm trusted publishing returned no token for ${packageName}`,
    );
  }
  return token;
}

/**
 * Per-package npm write credentials for one run. `verify` exchanges a token
 * for every package before the first write; `token` reuses a recent one and
 * exchanges again once it is older than `maxAgeMs`.
 */
export class NpmTrustedPublishingSession {
  readonly #tokens = new Map<string, { token: string; at: number }>();

  constructor(
    private readonly options: ExchangeOptions & { maxAgeMs?: number; now?: () => number } = {},
  ) {}

  async verify(names: readonly string[]): Promise<void> {
    const failures: string[] = [];
    for (const name of names) {
      try {
        await this.token(name, true);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (failures.length > 0) {
      throw new NpmTrustedPublishingError(
        `npm trusted publishing is not ready for ${failures.length} package(s); nothing was published:\n` +
          failures.join("\n"),
      );
    }
  }

  async token(name: string, fresh = false): Promise<string> {
    const now = (this.options.now ?? Date.now)();
    const cached = this.#tokens.get(name);
    if (!fresh && cached && now - cached.at < (this.options.maxAgeMs ?? 5 * 60_000)) {
      return cached.token;
    }
    const token = await exchangeNpmPublishToken(name, this.options);
    this.#tokens.set(name, { token, at: now });
    return token;
  }
}

function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string) => value.trim().split("-")[0]!.split(".").map(Number);
  const [a, b] = [parse(version), parse(minimum)];
  for (let index = 0; index < 3; index++) {
    if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  }
  return true;
}

export function assertTrustedPublishingNpm(version: string, distTag = false): void {
  const valid = /^\d+\.\d+\.\d+/.test(version.trim());
  if (!valid || !versionAtLeast(version, MINIMUM_TRUSTED_PUBLISHING_NPM)) {
    throw new NpmTrustedPublishingError(
      `npm ${version.trim() || "(missing)"} cannot publish through trusted publishing; ` +
        `npm ${MINIMUM_TRUSTED_PUBLISHING_NPM} or later is required`,
    );
  }
  const [eleven, twelve] = MINIMUM_TRUSTED_DIST_TAG_NPM;
  const major = Number(version.trim().split(".")[0]);
  if (
    distTag &&
    !(major === 11 ? versionAtLeast(version, eleven) : versionAtLeast(version, twelve))
  ) {
    throw new NpmTrustedPublishingError(
      `npm ${version.trim()} cannot move dist-tags through trusted publishing; ` +
        `npm ${eleven} or later (or ${twelve} or later on npm 12) is required`,
    );
  }
}

export type PreflightDeps = {
  npmVersion(): string;
  exchange(name: string): Promise<string>;
  log(message: string): void;
  warn(message: string): void;
};

export async function preflight(
  workflow: string,
  names: readonly string[],
  deps: PreflightDeps,
): Promise<void> {
  const publisher = trustedPublisher(workflow);
  assertTrustedPublishingNpm(deps.npmVersion(), publisher.distTag);
  const failures: string[] = [];
  for (const name of packagesInScope(names, publisher.scope)) {
    try {
      await deps.exchange(name);
      deps.log(`${name}: trusted publishing ready`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (publisher.scope !== "cli" && isBestEffortPublication(name)) deps.warn(message);
      else failures.push(message);
    }
  }
  if (failures.length > 0) {
    throw new NpmTrustedPublishingError(
      `npm trusted publishing is not ready for ${failures.length} package(s); nothing was published:\n` +
        failures.join("\n"),
    );
  }
}

export function trustMatrix(names: readonly string[]): string[] {
  return names.flatMap((name) =>
    NPM_TRUSTED_PUBLISHERS.filter((entry) => packagesInScope([name], entry.scope).length > 0).map(
      (entry) =>
        `${name}\t${TRUSTED_PUBLISHING_REPOSITORY}\t${entry.workflow}\t${entry.environment}\t` +
        (entry.distTag ? "publish+dist-tag" : "publish"),
    ),
  );
}

async function runCli(argv: string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { workflow: { type: "string" }, root: { type: "string" } },
  });
  const names = publishableWorkspacePackages(values.root ?? repoRoot).map((pkg) => pkg.name);
  if (positionals[0] === "matrix") {
    process.stdout.write(`${trustMatrix(names).join("\n")}\n`);
    return 0;
  }
  if (positionals[0] !== "preflight" || !values.workflow || !values.root) {
    process.stderr.write(
      "usage: npm-trusted-publishing.ts preflight --workflow <file> --root <source> | matrix\n",
    );
    return 2;
  }
  try {
    await preflight(values.workflow, names, {
      npmVersion: () => {
        const result = spawnSync("npm", ["--version"], { encoding: "utf8" });
        return result.status === 0 ? result.stdout : "";
      },
      exchange: (name) => exchangeNpmPublishToken(name),
      log: (message) => process.stdout.write(`${message}\n`),
      warn: (message) => {
        process.stdout.write(`::warning::${message.replace(/\n/g, " ")}\n`);
        if (process.env.GITHUB_STEP_SUMMARY)
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${message}\n`);
      },
    });
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stdout.write(`::error::${message.split("\n")[0]}\n`);
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await runCli(process.argv.slice(2));
