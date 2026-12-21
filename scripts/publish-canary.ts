#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import libnpmpublish from "libnpmpublish";
import { admitCanarySource, canaryGit, verifyCanaryController } from "./canary-source-admission";
import { signCanarySource, type SuppliedCanaryProvenance } from "./canary-source-provenance";
import { isNpmDefinitiveRefusalText, isNpmVersionConflictText } from "./npm-publish-outcome";
import { NpmTrustedPublishingSession } from "./npm-trusted-publishing";

import {
  boundedCanaryBody,
  canaryErrorCategory,
  canaryResponseHeaders,
  CanaryReceiptStore,
  withCanaryReadSignal,
  type CanaryCustody,
} from "./canary-publication-receipts";
import { lockstepCanaryBase, retiredVersionSet } from "./release/lockstep-version";
import {
  isBestEffortPublication,
  isPublishedPackageName,
  releaseContractPackages,
  repoRoot,
  topologicallySortedPackages,
  type WorkspacePackage,
} from "./publishable-workspaces";

export function workflowCanarySequence(runId?: string, runAttempt?: string): number {
  if (runId === undefined && runAttempt === undefined) return 0;
  if (!runId || !runAttempt || !/^[1-9]\d*$/.test(runId) || !/^[1-9]\d*$/.test(runAttempt)) {
    throw new Error("Canary workflow run identity is invalid");
  }
  const attempt = Number(runAttempt);
  const sequence = Number(runId) * 1000 + attempt;
  if (attempt >= 1000 || !Number.isSafeInteger(sequence)) {
    throw new Error("Canary workflow run identity exceeds the safe sequence range");
  }
  return sequence;
}

export function nextCanaryVersion(
  baseVersion: string,
  lastCanary: string | null,
  minimumSequence = 0,
): string {
  if (!Number.isSafeInteger(minimumSequence) || minimumSequence < 0) {
    throw new Error("Canary minimum sequence is invalid");
  }
  const base = baseVersion.replace(/-canary\.\d+$/, "");
  const prefix = `${base}-canary.`;
  if (lastCanary && lastCanary.startsWith(prefix)) {
    const n = Number(lastCanary.slice(prefix.length));
    if (Number.isSafeInteger(n) && n >= 0) {
      if (minimumSequence > 0 && n >= minimumSequence) {
        throw new Error("Canary workflow attempt is superseded; dispatch a new publication run");
      }
      const next = Math.max(n + 1, minimumSequence);
      if (!Number.isSafeInteger(next)) throw new Error("Canary sequence exhausted");
      return `${prefix}${next}`;
    }
  }
  return `${prefix}${minimumSequence}`;
}

/**
 * Canaries preview the NEXT lockstep release, so their base is the next free
 * patch after the committed version (`1.0.0` -> `1.0.2-canary.N` while the
 * retired `1.0.1` is skipped). They therefore sort after the committed
 * version, even when it is already published, and never reuse a retired base.
 */
export function canaryBasePackages(
  packages: readonly { name: string; version: string }[],
): { name: string; version: string }[] {
  const taken = retiredVersionSet(packages.map((pkg) => pkg.name));
  return packages.map((pkg) => ({
    name: pkg.name,
    version: lockstepCanaryBase(pkg.version, taken),
  }));
}

export function planCanaryVersions(
  packages: readonly { name: string; version: string }[],
  tags: ReadonlyMap<string, string | null>,
  fixedGroups: readonly (readonly string[])[],
  minimumSequence = 0,
): Map<string, string> {
  const versions = new Map(
    packages.map((pkg) => [
      pkg.name,
      nextCanaryVersion(pkg.version, tags.get(pkg.name) ?? null, minimumSequence),
    ]),
  );
  for (const group of fixedGroups) {
    if (group.length === 0) continue;
    const planned = group.map((name) => {
      const version = versions.get(name);
      if (!version) throw new Error(`Fixed canary package is not publishable: ${name}`);
      return version;
    });
    const base = planned[0]!.replace(/-canary\.\d+$/, "");
    if (planned.some((version) => !version.startsWith(`${base}-canary.`))) {
      throw new Error(
        `Fixed canary packages must share a committed base version: ${group.join(", ")}`,
      );
    }
    const next = Math.max(
      ...planned.map((version) => Number(version.slice(`${base}-canary.`.length))),
    );
    for (const name of group) versions.set(name, `${base}-canary.${next}`);
  }
  return versions;
}

type RegistryPackage = {
  "dist-tags": { latest?: string; canary?: string; "canary-backfill"?: string };
  versions: Record<
    string,
    {
      gitHead?: unknown;
      dist?: {
        integrity?: string;
        attestations?: { url?: string; provenance?: { predicateType?: string } };
      };
    }
  >;
};
type RegistryRequest = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const registry = "https://registry.npmjs.org";
// npm acknowledges a publication with 202 Accepted and processes it afterwards.
// The version stays unreadable until processing finishes: usually 5-25 minutes,
// once 55 minutes (12 Dec 2026). Confirmation is a separate, re-runnable job, so
// this window only decides when one confirmation attempt stops waiting;
// re-running it resumes against the same published versions.
export const CANARY_VISIBILITY_TIMEOUT_MS = 90 * 60_000;
const CANARY_RECEIPT_REQUEST_TIMEOUT_MS = 10_000;
/** One npm write request; acknowledged writes have taken longer than 30s. */
const CANARY_WRITE_REQUEST_TIMEOUT_MS = 90_000;
/** The first write plus bounded resends of the identical frozen archive. */
export const CANARY_WRITE_ATTEMPTS = 4;
const CANARY_WRITE_RETRY_DELAYS_MS = [5_000, 15_000, 45_000] as const;
/**
 * A resend starts only if its wait, registry reread and whole write fit inside
 * this window from the start of the write phase. The publish job allows 30
 * minutes; setup and packing take about 4 and keeping receipts about 1, so the
 * remaining first writes still finish inside the job.
 */
export const CANARY_WRITE_RESEND_WINDOW_MS = 15 * 60_000;
// npm tags a brand-new package `latest: 0.0.0-stage` while its first version
// waits in the staged-publishing queue for a maintainer's 2FA approval.
const NPM_STAGED_PLACEHOLDER_VERSION = "0.0.0-stage";
// A dist-tags read that npm answered 401; readRegistryPackage decides whether
// the package is absent.
const UNAUTHORIZED_TAGS = Symbol("unauthorized dist-tags");
// Poll each still-invisible version after 5s, 10s, 20s, 40s, then every minute.
const CANARY_RECEIPT_FIRST_POLL_MS = 5_000;
const CANARY_RECEIPT_MAX_POLL_MS = 60_000;
export const CANARY_RECEIPT_MAX_COHORT = 64;

/** A registry read that failed for a reason that can clear by itself (transport, 429, 5xx). */
export class CanaryRegistryUnavailable extends Error {}

/** npm accepted every write, but some versions were not readable within one confirmation window. */
export class CanaryVisibilityPending extends Error {}

/** The publisher's own deadline for one write passed; npm may still accept it. */
export class CanaryWriteDeadlineExceeded extends Error {}

/**
 * npm answered the write without error, but the answer did not confirm its
 * provenance. npm may hold this write, so it is never resent.
 */
export class CanaryWriteNotConfirmed extends Error {}

// `canary` always names the newest published main source. A publication for an
// older main commit (a staging deploy of an earlier source, a re-run attempt or
// a late dispatch) still publishes its exact versions for pinning, but under
// `canary-backfill`, so `npm install @opengeni/<pkg>@canary` never goes back.
export const CANARY_BACKFILL_TAG = "canary-backfill";
export type CanaryDistTag = "canary" | typeof CANARY_BACKFILL_TAG;
const SOURCE_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * `canary` moves only when the source descends from (or equals) the source of
 * every version the tag currently names. Versions published before canaries
 * recorded their source (`gitHead`) cannot be ordered and do not hold the tag.
 */
export function selectCanaryDistTag(
  source: string,
  taggedSources: readonly (string | undefined)[],
  descends: (ancestor: string, descendant: string) => boolean,
): CanaryDistTag {
  if (!SOURCE_SHA_PATTERN.test(source)) throw new Error("Canary source identity is invalid");
  for (const tagged of taggedSources) {
    if (tagged === undefined || tagged === source) continue;
    if (!SOURCE_SHA_PATTERN.test(tagged)) throw new Error("Canary tag source identity is invalid");
    if (!descends(tagged, source)) return CANARY_BACKFILL_TAG;
  }
  return "canary";
}

/** Git ancestry on the controller's complete main history; unknown order fails closed. */
export function canarySourceDescends(root: string, ancestor: string, descendant: string): boolean {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GIT_NO_REPLACE_OBJECTS: "1" },
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error("Canary tag source order cannot be established; no publication was attempted");
}

/** The recorded source of each distinct version the `canary` tag names now. */
export async function currentCanarySources(
  metadata: ReadonlyMap<string, RegistryPackage>,
  read: typeof readRegistryPackage = readRegistryPackage,
  custody?: CanaryCustody,
): Promise<(string | undefined)[]> {
  const tagged = new Map<string, string>();
  for (const [name, pkg] of metadata) {
    const version = pkg["dist-tags"].canary;
    if (version !== undefined && !tagged.has(version)) tagged.set(version, name);
  }
  const sources: (string | undefined)[] = [];
  for (const [version, name] of tagged) {
    // Canary versions created before the canary versioning scheme stay unordered.
    if (!/^\d+\.\d+\.\d+-canary\.(0|[1-9]\d*)$/.test(version)) {
      sources.push(undefined);
      continue;
    }
    const current = await read(name, fetch, registry, {
      revalidate: true,
      receiptVersion: version,
      signal: AbortSignal.timeout(CANARY_RECEIPT_REQUEST_TIMEOUT_MS),
      custody,
    });
    const gitHead = current.versions[version]?.gitHead;
    if (gitHead !== undefined && gitHead !== null && typeof gitHead !== "string") {
      throw new Error(`Canary tag source identity is invalid for ${name}`);
    }
    sources.push(gitHead ?? undefined);
  }
  return sources;
}

type RegistryReadOptions = {
  signal?: AbortSignal;
  revalidate?: boolean;
  custody?: CanaryCustody | undefined;
  receiptVersion?: string;
  beforeAdditionalRequest?: () => void;
};
type ReceiptPollOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  custody?: CanaryCustody | undefined;
};

export function verifyCanarySourceBinding(
  env: Record<string, string | undefined>,
  actualHead: string,
  sourceRoot: string,
  scriptRoot: string,
  controllerHead = actualHead,
): void {
  verifyCanaryController(env, controllerHead);
  const sha = env.GITHUB_SHA;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REPOSITORY !== "Cloudgeni-ai/opengeni" ||
    env.GITHUB_SERVER_URL !== "https://github.com" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !==
      "Cloudgeni-ai/opengeni/.github/workflows/publish-canary.yml@refs/heads/main" ||
    !sha ||
    !/^[0-9a-f]{40}$/.test(sha) ||
    sha !== env.GITHUB_WORKFLOW_SHA ||
    env.SOURCE_SHA !== actualHead ||
    (sha !== actualHead && resolve(sourceRoot) === resolve(scriptRoot)) ||
    !env.GITHUB_RUN_ID ||
    !env.GITHUB_RUN_ATTEMPT ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ||
    // npm writes use trusted publishing (GitHub OIDC); no long-lived token may be present.
    env.NODE_AUTH_TOKEN !== undefined ||
    !env.GITHUB_OUTPUT
  ) {
    throw new Error("Canary source, workflow, registry auth, and provenance identity must agree");
  }
  workflowCanarySequence(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT);
}

async function readRegistryDocument(
  name: string,
  url: string,
  request: RegistryRequest,
  options: RegistryReadOptions,
  unauthorizedMayBeAbsent = false,
): Promise<unknown> {
  let response: Response;
  try {
    response = await withCanaryReadSignal(
      request(url, {
        method: "GET",
        cache: "no-store",
        redirect: "manual",
        credentials: "omit",
        headers: {
          accept: options.revalidate ? "application/json" : "application/vnd.npm.install-v1+json",
          ...(options.revalidate ? { "cache-control": "no-cache" } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      options.signal,
    );
  } catch (error) {
    const category = canaryErrorCategory(error);
    options.custody?.record("READ_FAILED", { package: name, category });
    if (category === "request_timeout")
      throw new DOMException("Canary read timed out", "TimeoutError");
    // Transport exception text is deliberately excluded from publication logs.
    // eslint-disable-next-line preserve-caught-error
    throw new CanaryRegistryUnavailable(`Canary registry read failed for ${name}`);
  }
  const bytes = options.custody
    ? await options.custody.capture(name, response, options.signal)
    : await boundedCanaryBody(response, options.signal);
  if (response.status === 404) return undefined;
  if (response.status === 401 && unauthorizedMayBeAbsent) return UNAUTHORIZED_TAGS;
  if (response.status === 429 || response.status >= 500) {
    throw new CanaryRegistryUnavailable(`Registry metadata for ${name} failed: ${response.status}`);
  }
  if (!response.ok) throw new Error(`Registry metadata for ${name} failed: ${response.status}`);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(`Registry metadata for ${name} is invalid JSON`);
  }
}

export async function readRegistryPackage(
  name: string,
  request: RegistryRequest = fetch,
  base = registry,
  options: RegistryReadOptions = {},
): Promise<RegistryPackage> {
  // These are GETs, including registry cache revalidation. A receipt needs the
  // current tags and one immutable version, not every historical manifest.
  const suffix = options.revalidate ? "?write=true" : "";
  if (options.receiptVersion !== undefined) {
    const version = options.receiptVersion;
    if (!/^\d+\.\d+\.\d+-canary\.(0|[1-9]\d*)$/.test(version)) {
      throw new Error("Canary receipt version identity is invalid");
    }
    options.custody?.record("READ_SELECTION", { package: name, selection: "tags" });
    const tagsDocument = await readRegistryDocument(
      name,
      `${base}/-/package/${encodeURIComponent(name)}/dist-tags${suffix}`,
      request,
      options,
      true,
    );
    if (tagsDocument === UNAUTHORIZED_TAGS) {
      // npm answers 401, not 404, for the dist-tags of a package it has never
      // published (a brand-new workspace package's first canary). Only a 404
      // for the package itself proves that; anything else keeps the 401.
      options.signal?.throwIfAborted();
      options.beforeAdditionalRequest?.();
      options.custody?.record("READ_SELECTION", { package: name, selection: "package" });
      const packageDocument = await readRegistryDocument(
        name,
        `${base}/${encodeURIComponent(name)}${suffix}`,
        request,
        options,
      );
      if (packageDocument !== undefined) {
        throw new Error(`Registry metadata for ${name} failed: 401`);
      }
      return { "dist-tags": {}, versions: {} };
    }
    const tags = tagsDocument === undefined ? {} : tagsDocument;
    if (
      !tags ||
      typeof tags !== "object" ||
      Array.isArray(tags) ||
      (Object.hasOwn(tags, "latest") &&
        typeof (tags as Record<string, unknown>).latest !== "string") ||
      (Object.hasOwn(tags, "canary") &&
        typeof (tags as Record<string, unknown>).canary !== "string") ||
      (Object.hasOwn(tags, CANARY_BACKFILL_TAG) &&
        typeof (tags as Record<string, unknown>)[CANARY_BACKFILL_TAG] !== "string")
    ) {
      throw new Error(`Registry tags for ${name} are incomplete`);
    }
    // The first request is reserved by the caller; charge a second before I/O.
    // Both requests retain its same signal, monotonic deadline and custody.
    options.signal?.throwIfAborted();
    options.beforeAdditionalRequest?.();
    options.custody?.record("READ_SELECTION", { package: name, selection: "version", version });
    const selected = await readRegistryDocument(
      name,
      `${base}/${encodeURIComponent(name)}/${version}${suffix}`,
      request,
      options,
    );
    if (
      selected !== undefined &&
      (!selected ||
        typeof selected !== "object" ||
        Array.isArray(selected) ||
        (selected as Record<string, unknown>).name !== name ||
        (selected as Record<string, unknown>).version !== version)
    ) {
      throw new Error(`Registry version identity for ${name} is invalid`);
    }
    return {
      "dist-tags": tags as RegistryPackage["dist-tags"],
      versions:
        selected === undefined
          ? {}
          : { [version]: selected as RegistryPackage["versions"][string] },
    };
  }
  const json = (await readRegistryDocument(
    name,
    `${base}/${encodeURIComponent(name)}${suffix}`,
    request,
    options,
  )) as Partial<RegistryPackage> | undefined;
  if (json === undefined) return { "dist-tags": {}, versions: {} };
  if (
    !json ||
    typeof json !== "object" ||
    !json["dist-tags"] ||
    typeof json["dist-tags"] !== "object" ||
    Array.isArray(json["dist-tags"]) ||
    (json["dist-tags"].latest !== undefined && typeof json["dist-tags"].latest !== "string") ||
    (json["dist-tags"].canary !== undefined && typeof json["dist-tags"].canary !== "string") ||
    (json["dist-tags"][CANARY_BACKFILL_TAG] !== undefined &&
      typeof json["dist-tags"][CANARY_BACKFILL_TAG] !== "string") ||
    !json.versions ||
    typeof json.versions !== "object" ||
    Array.isArray(json.versions)
  ) {
    throw new Error(`Registry metadata for ${name} is incomplete`);
  }
  return json as RegistryPackage;
}

export function assertCanaryPlan(
  packages: readonly { name: string }[],
  versions: ReadonlyMap<string, string>,
  metadata: ReadonlyMap<string, RegistryPackage>,
): void {
  for (const pkg of packages) {
    const selected = versions.get(pkg.name);
    const existing = metadata.get(pkg.name);
    if (!selected || !existing) throw new Error(`Missing canary plan for ${pkg.name}`);
    if (Object.hasOwn(existing.versions, selected)) {
      throw new Error(`Canary version already exists for ${pkg.name}`);
    }
  }
}

export async function publishCanaryArtifact(
  manifest: Record<string, unknown>,
  tarball: Buffer,
  token: string,
  publish: typeof libnpmpublish.publish = libnpmpublish.publish,
  targetRegistry = registry,
  timeoutMs = 120_000,
  supplied?: SuppliedCanaryProvenance,
  distTag: CanaryDistTag = "canary",
): Promise<{ status: number; transparencyLogUrl: string; headers: Record<string, string> }> {
  assertCanaryManifest(manifest);
  if (
    !token ||
    tarball.length === 0 ||
    (distTag !== "canary" && distTag !== CANARY_BACKFILL_TAG) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > 120_000
  ) {
    throw new Error("Canary package, archive, or registry auth is invalid");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new CanaryWriteDeadlineExceeded(
          "Canary library publication deadline exceeded; outcome unknown",
        ),
      );
    }, timeoutMs);
  });
  let response: Awaited<ReturnType<typeof publish>>;
  try {
    response = await Promise.race([
      publish(manifest, tarball, {
        registry: targetRegistry,
        forceAuth: { token },
        defaultTag: distTag,
        access: "public",
        provenance: !supplied,
        ...(supplied ? { provenanceFile: supplied.file } : {}),
        retry: { retries: 0 },
        timeout: Math.min(CANARY_WRITE_REQUEST_TIMEOUT_MS, timeoutMs),
        signal: controller.signal,
      }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer!);
  }
  if (
    !response.ok ||
    !Number.isInteger(response.status) ||
    response.status < 200 ||
    response.status >= 300 ||
    !/^https:\/\/search\.sigstore\.dev\/\?logIndex=\d+$/.test(
      supplied?.transparencyLogUrl ?? response.transparencyLogUrl ?? "",
    )
  ) {
    throw new CanaryWriteNotConfirmed(
      `Canary provenance publication was not confirmed for ${manifest.name}`,
    );
  }
  return {
    status: response.status,
    transparencyLogUrl: supplied?.transparencyLogUrl ?? response.transparencyLogUrl!,
    headers: canaryResponseHeaders(response.headers),
  };
}

function assertCanaryManifest(manifest: Record<string, unknown>): void {
  if (
    typeof manifest.name !== "string" ||
    typeof manifest.version !== "string" ||
    !/^\d+\.\d+\.\d+-canary\.(0|[1-9]\d*)$/.test(manifest.version) ||
    (manifest.gitHead !== undefined &&
      (typeof manifest.gitHead !== "string" || !SOURCE_SHA_PATTERN.test(manifest.gitHead))) ||
    (manifest.tag !== undefined && manifest.tag !== "canary") ||
    (manifest.publishConfig as Record<string, unknown> | undefined)?.access !== "public" ||
    (manifest.publishConfig as Record<string, unknown> | undefined)?.provenance !== true ||
    ((manifest.publishConfig as Record<string, unknown> | undefined)?.tag !== undefined &&
      (manifest.publishConfig as Record<string, unknown>).tag !== "canary")
  ) {
    throw new Error("Canary package, archive, or registry auth is invalid");
  }
}

export type CanaryArchive = {
  name: string;
  version: string;
  previousLatest: string | undefined;
  integrity: string;
  archiveBytes: number;
};

export type FrozenCanaryArtifact = CanaryArchive & {
  manifest: Record<string, unknown>;
  manifestSha256: string;
  packed: Buffer;
};

export function freezeCanaryCohort(
  packages: readonly {
    name: string;
    version: string;
    previousLatest: string | undefined;
    manifest: Record<string, unknown>;
    packed: Buffer;
  }[],
  custody: CanaryCustody,
): readonly FrozenCanaryArtifact[] {
  if (packages.length === 0 || packages.length > 64)
    throw new Error("Canary cohort size is invalid");
  const names = new Set<string>();
  let totalBytes = 0;
  const frozen = packages.map((pkg) => {
    assertCanaryManifest(pkg.manifest);
    if (
      names.has(pkg.name) ||
      pkg.manifest.name !== pkg.name ||
      pkg.manifest.version !== pkg.version ||
      pkg.packed.length === 0 ||
      pkg.packed.length > 64 * 1024 * 1024
    ) {
      throw new Error("Canary packed cohort is invalid");
    }
    names.add(pkg.name);
    totalBytes += pkg.packed.length;
    if (totalBytes > 512 * 1024 * 1024) throw new Error("Canary archives exceed cohort bound");
    const manifest = JSON.parse(JSON.stringify(pkg.manifest)) as Record<string, unknown>;
    return Object.freeze({
      name: pkg.name,
      version: pkg.version,
      previousLatest: pkg.previousLatest,
      manifest: Object.freeze(manifest),
      manifestSha256: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
      packed: pkg.packed,
      integrity: `sha512-${createHash("sha512").update(pkg.packed).digest("base64")}`,
      archiveBytes: pkg.packed.length,
    });
  });
  const plan = frozen.map(({ packed: _packed, manifest: _manifest, ...identity }) => identity);
  custody.record("COHORT_PLAN", {
    packages: plan,
    packageCount: plan.length,
    archiveBytes: totalBytes,
    planSha256: createHash("sha256").update(JSON.stringify(plan)).digest("hex"),
  });
  return Object.freeze(frozen);
}

const CANARY_WRITE_ERROR_CODES: readonly string[] = [
  "E400",
  "E401",
  "E402",
  "E403",
  "E404",
  "E408",
  "E409",
  "E413",
  "E422",
  "E429",
  "E500",
  "E502",
  "E503",
  "E504",
  "ENEEDAUTH",
  "EOTP",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EUSAGE",
  "FETCH_ERROR",
  "FETCH_ABORTED",
  "TLOG_CREATE_ENTRY_ERROR",
  "CA_CREATE_SIGNING_CERTIFICATE_ERROR",
];
/** minipass-fetch `FetchError.type` values; `request-timeout` is npm's own write timeout. */
const CANARY_FETCH_ERROR_TYPES: readonly string[] = [
  "request-timeout",
  "body-timeout",
  "system",
  "aborted",
  "invalid-json",
  "max-size",
  "max-redirect",
  "no-redirect",
  "invalid-redirect",
];
const CANARY_WRITE_ERROR_NAMES: readonly string[] = [
  "FetchError",
  "AbortError",
  "HttpErrorGeneral",
  "HttpErrorAuthOTP",
  "HttpErrorAuthIPAddress",
  "HttpErrorAuthUnknown",
  "TypeError",
];

export type CanaryWriteDiagnostic = {
  category: string;
  code?: string;
  type?: string;
  name?: string;
};

/** Diagnostic only: never converts an unknown write into proof of no write. */
export function canaryWriteFailureDiagnostic(error: unknown): CanaryWriteDiagnostic {
  if (error instanceof Error && /^root was signed by \d+\/\d+ keys$/.test(error.message)) {
    return { category: "tuf_root_signature_verification_failed" };
  }
  if (error instanceof CanaryWriteDeadlineExceeded) {
    return { category: "publisher_deadline_exceeded" };
  }
  if (error instanceof CanaryWriteNotConfirmed) {
    return { category: "response_without_confirmed_provenance" };
  }
  const field = (key: string, allowed: readonly string[]) => {
    const value = error && typeof error === "object" && key in error ? (error as never)[key] : "";
    return typeof value === "string" && allowed.includes(value) ? value : undefined;
  };
  const name = field("name", CANARY_WRITE_ERROR_NAMES);
  const code = field("code", CANARY_WRITE_ERROR_CODES);
  const type = field("type", CANARY_FETCH_ERROR_TYPES);
  return {
    category: code ? "registry_or_transport_error" : "publication_or_acknowledgement_failed",
    ...(code ? { code } : {}),
    ...(type ? { type } : {}),
    ...(name ? { name } : {}),
  };
}

function describeCanaryWriteDiagnostic(diagnostic: CanaryWriteDiagnostic): string {
  return [diagnostic.category, diagnostic.code, diagnostic.type, diagnostic.name]
    .filter(Boolean)
    .join("/");
}

/**
 * What a failed canary write allows. `conflict`: npm says it already holds
 * this exact version. `refused`: the write certainly did not happen and a
 * resend cannot change that (credentials, rights, invalid local input, a
 * failed trust-root check). `unconfirmed`: npm answered without error but
 * provenance was not confirmed, so npm may hold the write and it is never
 * resent. `uncertain`: npm may or may not have the write. The raw error is
 * only matched here; it is never recorded or printed.
 */
export function classifyCanaryWriteFailure(
  error: unknown,
): "conflict" | "refused" | "unconfirmed" | "uncertain" {
  if (error instanceof CanaryWriteNotConfirmed) return "unconfirmed";
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : "";
  if (isNpmVersionConflictText(`${code}\n${error instanceof Error ? error.message : ""}`)) {
    return "conflict";
  }
  if (
    canaryWriteFailureDiagnostic(error).category === "tuf_root_signature_verification_failed" ||
    isNpmDefinitiveRefusalText(code) ||
    ["EUSAGE", "EPRIVATE", "EUNSCOPED", "EBADSEMVER", "EPACKAGEEXTENSIONS", "EAUTHIP"].includes(
      code,
    )
  ) {
    return "refused";
  }
  return "uncertain";
}

/**
 * Whether npm serves this run's exact canary version: `absent`, `identical`
 * (same archive integrity), or `unreadable` for a timed-out or unavailable
 * read. A different archive or a moved stable tag throws.
 */
async function servedCanaryCopy(
  pkg: FrozenCanaryArtifact,
  read: typeof readRegistryPackage,
  custody: CanaryCustody,
): Promise<"absent" | "identical" | "unreadable"> {
  let current: RegistryPackage;
  try {
    current = await read(pkg.name, fetch, registry, {
      revalidate: true,
      receiptVersion: pkg.version,
      signal: AbortSignal.timeout(CANARY_RECEIPT_REQUEST_TIMEOUT_MS),
      custody,
    });
  } catch (error) {
    if (
      error instanceof CanaryRegistryUnavailable ||
      canaryErrorCategory(error) === "request_timeout"
    ) {
      return "unreadable";
    }
    throw error;
  }
  // npm points `latest` of a package's first publication at that version, or
  // at its staged placeholder; nothing else may have moved it.
  const latest = current["dist-tags"].latest;
  const firstPublication =
    pkg.previousLatest === undefined &&
    (latest === pkg.version || latest === NPM_STAGED_PLACEHOLDER_VERSION);
  if (latest !== pkg.previousLatest && !firstPublication) {
    throw new Error(`Stable tag changed during canary publication for ${pkg.name}`);
  }
  if (!Object.hasOwn(current.versions, pkg.version)) return "absent";
  const integrity = current.versions[pkg.version]?.dist?.integrity;
  if (integrity !== pkg.integrity) {
    throw new Error(`Canary archive integrity differs for ${pkg.name}`);
  }
  return "identical";
}

export type CanaryWriteRetryOptions = {
  sleep?: (milliseconds: number) => Promise<unknown>;
  /** Monotonic clock for the resend window; defaults to `performance.now`. */
  now?: () => number;
  /** One line per uncertain write attempt; defaults to stdout. */
  log?: (line: string) => void;
};

/** A registry write credential, or a source of short-lived per-package credentials. */
export type CanaryWriteToken = string | ((packageName: string) => Promise<string>);

export async function publishPreparedCanaries(
  packages: readonly FrozenCanaryArtifact[],
  custody: CanaryCustody,
  token: CanaryWriteToken,
  read: typeof readRegistryPackage = readRegistryPackage,
  publish: typeof libnpmpublish.publish = libnpmpublish.publish,
  timeoutMs = 120_000,
  provenance?: (pkg: FrozenCanaryArtifact) => Promise<SuppliedCanaryProvenance>,
  distTag: CanaryDistTag = "canary",
  retry: CanaryWriteRetryOptions = {},
): Promise<void> {
  const wait = retry.sleep ?? sleep;
  const now = retry.now ?? (() => performance.now());
  const log = retry.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const resendUntil = now() + CANARY_WRITE_RESEND_WINDOW_MS;
  for (const pkg of packages) {
    if (
      pkg.packed.length !== pkg.archiveBytes ||
      `sha512-${createHash("sha512").update(pkg.packed).digest("base64")}` !== pkg.integrity ||
      createHash("sha256").update(JSON.stringify(pkg.manifest)).digest("hex") !== pkg.manifestSha256
    ) {
      throw new Error(`Frozen canary archive changed for ${pkg.name}`);
    }
    // Read the current tags and only this canary version, not the full
    // packument: full documents grow with every canary and, summed over the
    // cohort, exceed the run's registry custody bound.
    const current = await read(pkg.name, fetch, registry, {
      revalidate: true,
      receiptVersion: pkg.version,
      signal: AbortSignal.timeout(CANARY_RECEIPT_REQUEST_TIMEOUT_MS),
      custody,
    });
    if (current["dist-tags"].latest !== pkg.previousLatest) {
      throw new Error(`Stable tag changed before canary publication for ${pkg.name}`);
    }
    if (Object.hasOwn(current.versions, pkg.version)) {
      throw new Error(`Canary version already exists for ${pkg.name}`);
    }
    const binding = {
      package: pkg.name,
      version: pkg.version,
      integrity: pkg.integrity,
      archiveBytes: pkg.archiveBytes,
      manifestSha256: pkg.manifestSha256,
    };
    const supplied = await provenance?.(pkg);
    if (supplied?.evidence)
      custody.record("PROVENANCE_PREPARED", {
        ...binding,
        provenance: supplied.evidence,
        transparencyLogUrl: supplied.transparencyLogUrl,
        artifact: `canary-source-provenance-${process.env.SOURCE_SHA}`,
        meaning: "SIGNED_INPUT_NOT_REGISTRY_WRITE_ACCEPTANCE",
      });
    const intent = custody.record("WRITE_INTENT", { ...binding, distTag });
    await writeCanary(pkg, binding, intent, {
      custody,
      token,
      read,
      publish,
      timeoutMs,
      supplied,
      distTag,
      wait,
      now,
      log,
      resendUntil,
    });
  }
  custody.record("WRITE_PHASE_COMPLETE", { packageCount: packages.length });
}

/**
 * Writes one frozen canary archive. The version is unique to this workflow
 * attempt and the archive bytes are frozen, so resending them is idempotent:
 * npm either accepts the write or answers that it already holds the version.
 * Before each resend the registry is read: an identical served copy counts as
 * the write, a different archive or moved stable tag fails. When a resend
 * meets npm's version conflict and npm does not serve the version yet, the
 * write counts as held by npm; the confirm job still requires every version
 * to be served with this archive's integrity, canary tag and provenance. A
 * conflict on the first write always fails closed, even when npm serves an
 * identical copy: nothing of this run can have reached npm before it.
 */
async function writeCanary(
  pkg: FrozenCanaryArtifact,
  binding: Record<string, unknown>,
  intent: unknown,
  context: {
    custody: CanaryCustody;
    token: CanaryWriteToken;
    read: typeof readRegistryPackage;
    publish: typeof libnpmpublish.publish;
    timeoutMs: number;
    supplied: SuppliedCanaryProvenance | undefined;
    distTag: CanaryDistTag;
    wait: (milliseconds: number) => Promise<unknown>;
    now: () => number;
    log: (line: string) => void;
    resendUntil: number;
  },
): Promise<void> {
  const { custody } = context;
  let writes = 0;
  const unknown = (reason: string) =>
    new Error(
      `Canary write outcome is unknown for ${pkg.name} after ${writes} ` +
        `write${writes === 1 ? "" : "s"}; ${reason}`,
    );
  const present = (attempt: number, evidence: string) => {
    try {
      custody.record("WRITE_PRESENT", {
        ...binding,
        intent,
        attempt,
        evidence,
        meaning: "NPM_HOLDS_THIS_RUN_VERSION_CONFIRM_JOB_VERIFIES_BYTES",
      });
    } catch {
      throw unknown("its receipt could not be recorded");
    }
  };
  // A resend after `attempt` runs only if its wait, reread and write fit the window.
  const canResend = (attempt: number) =>
    attempt < CANARY_WRITE_ATTEMPTS &&
    context.now() +
      CANARY_WRITE_RETRY_DELAYS_MS[attempt - 1]! +
      CANARY_RECEIPT_REQUEST_TIMEOUT_MS +
      context.timeoutMs <=
      context.resendUntil;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      await context.wait(CANARY_WRITE_RETRY_DELAYS_MS[attempt - 2]!);
      const served = await servedCanaryCopy(pkg, context.read, custody);
      if (served === "identical") {
        present(attempt, "registry_serves_identical_archive");
        return;
      }
      if (served === "unreadable") {
        if (!canResend(attempt)) throw unknown("npm stayed unreadable");
        context.log(
          `${pkg.name}@${pkg.version} npm unreadable before resend ${attempt}; ` +
            `rereading in ${CANARY_WRITE_RETRY_DELAYS_MS[attempt - 1]! / 1000}s`,
        );
        continue;
      }
      custody.record("WRITE_RETRY", { ...binding, intent, attempt });
    }
    let acknowledgement: Awaited<ReturnType<typeof publishCanaryArtifact>>;
    let token: string;
    try {
      token = typeof context.token === "string" ? context.token : await context.token(pkg.name);
    } catch (error) {
      // Nothing of this attempt was sent, but an earlier attempt may have reached npm.
      // eslint-disable-next-line preserve-caught-error
      if (writes > 0) throw unknown("its registry credential could not be renewed for a resend");
      throw error;
    }
    writes++;
    try {
      acknowledgement = await publishCanaryArtifact(
        pkg.manifest,
        pkg.packed,
        token,
        context.publish,
        registry,
        context.timeoutMs,
        context.supplied,
        context.distTag,
      );
    } catch (error) {
      const failure = classifyCanaryWriteFailure(error);
      const again = failure === "uncertain" && canResend(attempt);
      const diagnostic = canaryWriteFailureDiagnostic(error);
      // The original intent is already durable; storage failure cannot establish no write.
      try {
        custody.record("WRITE_UNKNOWN", {
          ...binding,
          intent,
          attempt,
          noReplay: !again,
          diagnostic,
        });
      } catch {
        // Retain INTENT without a trusted acknowledgement; never continue or infer idle.
        // eslint-disable-next-line preserve-caught-error
        throw unknown("its receipt could not be recorded");
      }
      // Only allowlisted fields are printed; the raw error never is.
      context.log(
        `${pkg.name}@${pkg.version} write attempt ${attempt}/${CANARY_WRITE_ATTEMPTS} ` +
          `${failure} (${describeCanaryWriteDiagnostic(diagnostic)})` +
          (again
            ? `; rereading npm and resending in ${CANARY_WRITE_RETRY_DELAYS_MS[attempt - 1]! / 1000}s`
            : "; not resent"),
      );
      if (failure === "conflict") {
        // Only this workflow attempt writes this version. Before its first
        // write nothing of this run can be on npm, so a first-write conflict
        // fails closed even when npm serves an identical copy.
        if (attempt === 1) {
          throw unknown("npm reports the version exists before this run wrote it");
        }
        // On a resend, a conflict means an earlier attempt of this write reached npm.
        const served = await servedCanaryCopy(pkg, context.read, custody);
        if (served === "identical") {
          present(attempt, "registry_serves_identical_archive");
          return;
        }
        present(attempt, "npm_reports_version_held_not_yet_served");
        return;
      }
      // Raw provider errors may include credential-bearing request details;
      // retain only the allowlisted diagnostic above, never the original cause.
      if (!again) {
        throw unknown(
          failure === "refused"
            ? "npm or the publisher refused it"
            : failure === "unconfirmed"
              ? "npm answered without confirmed provenance, so it is not resent"
              : attempt >= CANARY_WRITE_ATTEMPTS
                ? "no attempts remain"
                : "no time remains in the publish job for a resend",
        );
      }
      continue;
    }
    try {
      custody.record("WRITE_ACKNOWLEDGED", {
        ...binding,
        intent,
        ...(attempt > 1 ? { attempt } : {}),
        ...acknowledgement,
        meaning: "POSITIVE_LIBRARY_HTTP_RESPONSE_NOT_SIGNED_BYTE_ACCEPTANCE",
      });
    } catch {
      try {
        custody.record("WRITE_UNKNOWN", {
          ...binding,
          intent,
          attempt,
          noReplay: true,
          diagnostic: { category: "acknowledgement_receipt_failed" },
        });
      } catch {
        // Retain INTENT without a trusted acknowledgement; never continue or infer idle.
      }
      throw unknown("its acknowledgement could not be recorded");
    }
    return;
  }
}

const CANARY_VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)-canary\.(0|[1-9]\d*)$/;

/** True when `candidate` is a canary that sorts after `version` (a later publication). */
export function isLaterCanary(candidate: string, version: string): boolean {
  const later = CANARY_VERSION_PATTERN.exec(candidate)?.slice(1).map(Number);
  const current = CANARY_VERSION_PATTERN.exec(version)?.slice(1).map(Number);
  if (!later || !current) return false;
  for (let index = 0; index < 4; index++) {
    if (later[index] !== current[index]) return later[index]! > current[index]!;
  }
  return false;
}

function receiptObservation(pkg: CanaryArchive, current: RegistryPackage): string {
  // npm always points `latest` at a package's first published version, whatever
  // tag the publish asked for. For a package with no stable release yet that is
  // this canary, or npm's staged-publishing placeholder when the registry holds
  // the new package for maintainer approval. Nothing else may have moved the tag.
  const latest = current["dist-tags"].latest;
  const staged = pkg.previousLatest === undefined && latest === NPM_STAGED_PLACEHOLDER_VERSION;
  const firstPublication = pkg.previousLatest === undefined && (latest === pkg.version || staged);
  if (latest !== pkg.previousLatest && !firstPublication) {
    throw new Error(`Stable tag changed during canary publication for ${pkg.name}`);
  }
  if (!Object.hasOwn(current.versions, pkg.version)) {
    return staged ? "staged_approval_pending" : "version_pending";
  }
  // A re-run confirmation can observe a later canary publication's tag; that
  // later publication could only start after this one's writes were accepted.
  // An older source is published under `canary-backfill` and leaves `canary`
  // on the newer source, so either tag shows that npm applied the write.
  const names = (tag: string | undefined) =>
    tag === pkg.version || (tag !== undefined && isLaterCanary(tag, pkg.version));
  if (!names(current["dist-tags"].canary) && !names(current["dist-tags"][CANARY_BACKFILL_TAG])) {
    return "canary_tag_pending";
  }
  const dist = current.versions[pkg.version]?.dist;
  if (dist?.integrity && dist.integrity !== pkg.integrity) {
    throw new Error(`Canary archive integrity differs for ${pkg.name}`);
  }
  if (!dist?.integrity) return "integrity_pending";
  if (typeof dist.attestations?.url !== "string") return "attestation_pending";
  if (dist.attestations.provenance?.predicateType !== "https://slsa.dev/provenance/v1") {
    return "provenance_pending";
  }
  return "matched";
}

/**
 * Waits until npm has processed every acknowledged write, then qualifies the
 * complete cohort with one fresh reread. Waiting is time-based: each pending
 * version is polled with backoff until the window ends. Waiting reads record one
 * observation each; the final complete-cohort reread retains full response custody.
 * Transport failures, 429 and 5xx responses count as "not yet"; a moved stable
 * tag, different archive integrity or invalid identity fail immediately.
 */
export async function confirmCanaryCohort(
  packages: readonly CanaryArchive[],
  read: typeof readRegistryPackage = readRegistryPackage,
  options: ReceiptPollOptions = {},
): Promise<void> {
  const now = options.now ?? performance.now.bind(performance);
  const waitForNextPoll = options.sleep ?? sleep;
  const timeoutMs = options.timeoutMs ?? CANARY_VISIBILITY_TIMEOUT_MS;
  const firstPollMs = options.pollIntervalMs ?? CANARY_RECEIPT_FIRST_POLL_MS;
  const maxPollMs = options.maxPollIntervalMs ?? CANARY_RECEIPT_MAX_POLL_MS;
  if (
    packages.length === 0 ||
    packages.length > CANARY_RECEIPT_MAX_COHORT ||
    new Set(packages.map((pkg) => pkg.name)).size !== packages.length ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isFinite(firstPollMs) ||
    firstPollMs <= 0 ||
    !Number.isFinite(maxPollMs) ||
    maxPollMs < firstPollMs
  ) {
    throw new Error("Canary receipt cohort, interval or deadline is invalid");
  }
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const pending = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const lastObservation = new Map(packages.map((pkg) => [pkg.name, "not_observed"]));
  let observations = 0;
  const observe = async (pkg: CanaryArchive, final: boolean): Promise<string> => {
    const remaining = deadline - now();
    if (remaining <= 0) return "read_exceeded_deadline";
    observations++;
    let observation: string;
    try {
      const current = await read(pkg.name, fetch, registry, {
        revalidate: true,
        receiptVersion: pkg.version,
        signal: AbortSignal.timeout(
          Math.max(1, Math.ceil(Math.min(CANARY_RECEIPT_REQUEST_TIMEOUT_MS, remaining))),
        ),
        custody: final ? options.custody : undefined,
      });
      observation = now() >= deadline ? "read_exceeded_deadline" : receiptObservation(pkg, current);
    } catch (error) {
      if (canaryErrorCategory(error) === "request_timeout") observation = "request_timeout";
      else if (error instanceof CanaryRegistryUnavailable) observation = "registry_unavailable";
      else throw error;
    }
    options.custody?.record("READ_OBSERVATION", {
      package: pkg.name,
      version: pkg.version,
      ...(final ? { phase: "final" } : {}),
      observation,
    });
    return observation;
  };
  const observeAll = async (cohort: readonly CanaryArchive[], final: boolean) => {
    const results: { pkg: CanaryArchive; observation: string }[] = [];
    for (let offset = 0; offset < cohort.length; offset += 4) {
      const settled = await Promise.allSettled(
        cohort
          .slice(offset, offset + 4)
          .map(async (pkg) => ({ pkg, observation: await observe(pkg, final) })),
      );
      for (const result of settled) {
        if (result.status === "rejected") throw result.reason;
        results.push(result.value);
      }
    }
    return results;
  };
  let interval = firstPollMs;
  while (true) {
    const staged: string[] = [];
    for (const { pkg, observation } of await observeAll([...pending.values()], false)) {
      lastObservation.set(pkg.name, observation);
      if (observation === "matched") pending.delete(pkg.name);
      if (observation === "staged_approval_pending") staged.push(`${pkg.name}@${pkg.version}`);
    }
    // Polling cannot clear a staged first publication; only a maintainer can.
    if (staged.length) {
      throw new Error(
        `npm staged publishing holds the first publication of ${staged.join(", ")}. ` +
          "A maintainer must approve it with 2FA (npm stage list, then npm stage approve <id>, " +
          "or the Staged Packages tab on npmjs.com); then re-run the confirmation job.",
      );
    }
    if (pending.size === 0) {
      // Every version has been seen once. Qualify the whole cohort together;
      // anything that no longer matches goes back to waiting.
      for (const { pkg, observation } of await observeAll(packages, true)) {
        if (observation === "matched") continue;
        lastObservation.set(pkg.name, observation);
        pending.set(pkg.name, pkg);
      }
      if (pending.size === 0) {
        options.custody?.record("COHORT_READS_MATCHED", {
          packageCount: packages.length,
          observations,
          elapsedMs: Math.round(now() - startedAt),
          freshCompleteCohort: true,
        });
        return;
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await waitForNextPoll(Math.min(interval, remaining));
    interval = Math.min(maxPollMs, interval * 2);
    if (now() >= deadline) break;
  }
  const unavailable = [...pending.values()]
    .map((pkg) => `${pkg.name}@${pkg.version} (${lastObservation.get(pkg.name)})`)
    .join(", ");
  throw new CanaryVisibilityPending(
    `Canary registry receipt is unavailable for ${unavailable} after ` +
      `${Math.round((now() - startedAt) / 1000)}s and ${observations} observations`,
  );
}

export async function confirmCanaryPublication(
  name: string,
  version: string,
  previousLatest: string | undefined,
  tarball: Buffer,
  read: typeof readRegistryPackage = readRegistryPackage,
  options: ReceiptPollOptions = {},
): Promise<void> {
  return confirmCanaryCohort(
    [
      {
        name,
        version,
        previousLatest,
        integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
        archiveBytes: tarball.length,
      },
    ],
    read,
    options,
  );
}

const SITE_PACKAGES = [
  "@opengeni/sdk",
  "@opengeni/react",
  "@opengeni/codemode",
  "@opengeni/ogtool",
] as const;

export function canarySitePins(packages: readonly CanaryArchive[]): Record<string, string> {
  const pins = Object.fromEntries(
    packages
      .filter((pkg) => (SITE_PACKAGES as readonly string[]).includes(pkg.name))
      .map((pkg) => [pkg.name, pkg.version]),
  );
  if (Object.keys(pins).length !== SITE_PACKAGES.length) {
    throw new Error("Canary Site package cohort is incomplete");
  }
  return pins;
}

export const CANARY_COHORT_SCHEMA = "opengeni.canary-cohort.v1";
export type CanaryCohort = {
  schema: typeof CANARY_COHORT_SCHEMA;
  source: string;
  workflowSource: string;
  runId: string;
  attempt: string;
  packages: CanaryArchive[];
};

/** The acknowledged cohort the publish job hands to the confirmation job. */
export function canaryCohortHandoff(
  packages: readonly CanaryArchive[],
  identity: Omit<CanaryCohort, "schema" | "packages">,
): string {
  const cohort: CanaryCohort = {
    schema: CANARY_COHORT_SCHEMA,
    ...identity,
    packages: packages.map((pkg) => ({
      name: pkg.name,
      version: pkg.version,
      ...(pkg.previousLatest === undefined ? {} : { previousLatest: pkg.previousLatest }),
      integrity: pkg.integrity,
      archiveBytes: pkg.archiveBytes,
    })) as CanaryArchive[],
  };
  return JSON.stringify(parseCanaryCohort(JSON.stringify(cohort), identity));
}

export function parseCanaryCohort(
  text: string,
  expected: { source: string; workflowSource: string; runId: string },
): CanaryCohort {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Canary cohort handoff is not JSON");
  }
  const isObject = (item: unknown): item is Record<string, unknown> =>
    item !== null && typeof item === "object" && !Array.isArray(item);
  const onlyKeys = (item: Record<string, unknown>, keys: string[]) =>
    Object.keys(item).every((key) => keys.includes(key));
  if (
    !isObject(value) ||
    !onlyKeys(value, ["schema", "source", "workflowSource", "runId", "attempt", "packages"]) ||
    value.schema !== CANARY_COHORT_SCHEMA ||
    value.source !== expected.source ||
    value.workflowSource !== expected.workflowSource ||
    value.runId !== expected.runId ||
    typeof value.attempt !== "string" ||
    !/^[1-9]\d{0,2}$/.test(value.attempt) ||
    !Array.isArray(value.packages) ||
    value.packages.length === 0 ||
    value.packages.length > CANARY_RECEIPT_MAX_COHORT
  ) {
    throw new Error("Canary cohort handoff identity differs");
  }
  const names = new Set<string>();
  for (const pkg of value.packages) {
    if (
      !isObject(pkg) ||
      !onlyKeys(pkg, ["name", "version", "previousLatest", "integrity", "archiveBytes"]) ||
      !isPublishedPackageName(pkg.name) ||
      names.has(pkg.name) ||
      typeof pkg.version !== "string" ||
      !CANARY_VERSION_PATTERN.test(pkg.version) ||
      (pkg.previousLatest !== undefined &&
        (typeof pkg.previousLatest !== "string" ||
          !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(pkg.previousLatest))) ||
      typeof pkg.integrity !== "string" ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity) ||
      !Number.isSafeInteger(pkg.archiveBytes) ||
      (pkg.archiveBytes as number) <= 0 ||
      (pkg.archiveBytes as number) > 64 * 1024 * 1024
    ) {
      throw new Error("Canary cohort handoff package is invalid");
    }
    names.add(pkg.name);
  }
  return value as CanaryCohort;
}

function writeVersion(pkg: WorkspacePackage, version: string, source: string): void {
  const json = JSON.parse(readFileSync(pkg.packagePath, "utf8")) as Record<string, unknown>;
  json.version = version;
  // Records the exact source so the next publication can order itself against
  // this one, and so `npm view <pkg>@canary gitHead` names the commit.
  json.gitHead = source;
  writeFileSync(pkg.packagePath, `${JSON.stringify(json, null, 2)}\n`);
}

function run(command: string, args: string[], cwd?: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: process.env });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed`);
  }
}

export async function main(): Promise<void> {
  if (process.versions.bun) {
    throw new Error("Canary publication requires native Node for Sigstore/TUF verification");
  }
  const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (head.status !== 0) throw new Error("Canary source HEAD cannot be resolved");
  verifyCanarySourceBinding(
    process.env,
    head.stdout.trim(),
    repoRoot,
    scriptRoot,
    canaryGit(scriptRoot, ["rev-parse", "HEAD"]),
  );
  await admitCanarySource(scriptRoot);
  mkdirSync(join(scriptRoot, ".release"), { recursive: true });
  const provenanceDirectory = join(scriptRoot, ".release/canary-provenance");
  if (process.env.SOURCE_SHA !== process.env.GITHUB_SHA)
    mkdirSync(provenanceDirectory, { mode: 0o700 });
  const custody = new CanaryReceiptStore(join(scriptRoot, ".release/canary-receipts"), {
    source: process.env.SOURCE_SHA!,
    workflowSource: process.env.GITHUB_WORKFLOW_SHA!,
    runId: process.env.GITHUB_RUN_ID!,
    attempt: process.env.GITHUB_RUN_ATTEMPT!,
  });
  // Canaries publish only the release contract (no best-effort unscoped CLI);
  // sourceCohort in canary-reconciliation-inputs must compute the same set.
  const packages = topologicallySortedPackages(releaseContractPackages());
  const config = JSON.parse(readFileSync(join(repoRoot, ".changeset/config.json"), "utf8")) as {
    fixed?: string[][];
  };
  const metadata = new Map<string, RegistryPackage>();
  for (let offset = 0; offset < packages.length; offset += 4) {
    const results = await Promise.allSettled(
      packages.slice(offset, offset + 4).map(
        async (pkg) =>
          [
            pkg.name,
            await readRegistryPackage(pkg.name, fetch, registry, {
              custody,
              signal: AbortSignal.timeout(CANARY_RECEIPT_REQUEST_TIMEOUT_MS),
            }),
          ] as const,
      ),
    );
    let failed = false;
    for (const result of results) {
      if (result.status === "fulfilled") metadata.set(...result.value);
      else failed = true;
    }
    if (failed) throw new Error("Canary registry discovery failed; no publication was attempted");
  }
  const versions = planCanaryVersions(
    canaryBasePackages(packages),
    new Map(packages.map((pkg) => [pkg.name, metadata.get(pkg.name)!["dist-tags"].canary ?? null])),
    // The best-effort CLI shares the fixed group but is not a canary package.
    (config.fixed ?? []).map((group) => group.filter((name) => !isBestEffortPublication(name))),
    // Registry tags can lag reserved/staged versions. Each workflow attempt
    // therefore starts in a fresh range without guessing or overwriting them.
    workflowCanarySequence(process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT),
  );
  assertCanaryPlan(packages, versions, metadata);
  const distTag = selectCanaryDistTag(
    process.env.SOURCE_SHA!,
    await currentCanarySources(metadata, readRegistryPackage, custody),
    (ancestor, descendant) => canarySourceDescends(scriptRoot, ancestor, descendant),
  );
  process.stdout.write(
    distTag === "canary"
      ? "Publishing under dist-tag canary\n"
      : `This source does not descend from the current canary's source; publishing under dist-tag ${CANARY_BACKFILL_TAG} and leaving canary unchanged\n`,
  );
  for (const pkg of packages) {
    const next = versions.get(pkg.name)!;
    writeVersion(pkg, next, process.env.SOURCE_SHA!);
    process.stdout.write(`${pkg.name}@${next}\n`);
  }
  run("bun", ["run", "build:packages"], repoRoot);
  run("bun", ["scripts/publish-closure-guard.ts"], repoRoot);
  run("bun", ["scripts/rewrite-workspace-deps.ts", "--strip-dev-dependencies"], repoRoot);
  run("bun", ["scripts/rewrite-entry-points.ts"], repoRoot);
  const packDir = mkdtempSync(join(tmpdir(), "opengeni-canary-pack-"));
  let phase = "packing";
  try {
    const prepared: Parameters<typeof freezeCanaryCohort>[0][number][] = [];
    let archiveBytes = 0;
    for (const pkg of packages) {
      run("bun", ["run", "prepublishOnly"], join(repoRoot, pkg.dir));
      const result = spawnSync(
        "bun",
        ["pm", "pack", "--ignore-scripts", "--quiet", "--destination", packDir],
        { cwd: join(repoRoot, pkg.dir), encoding: "utf8", env: process.env },
      );
      if (result.status !== 0) throw new Error(`Bun pack failed for ${pkg.name}`);
      const tarballPath = resolve(packDir, result.stdout.trim());
      if (
        dirname(tarballPath) !== packDir ||
        !/^[a-z0-9][a-z0-9._-]*\.tgz$/.test(basename(tarballPath))
      ) {
        throw new Error(`Bun pack returned an invalid archive name for ${pkg.name}`);
      }
      const manifest = JSON.parse(readFileSync(pkg.packagePath, "utf8")) as Record<string, unknown>;
      if (manifest.name !== pkg.name || manifest.version !== versions.get(pkg.name)) {
        throw new Error(`Canary package metadata is invalid for ${pkg.name}`);
      }
      const size = statSync(tarballPath).size;
      archiveBytes += size;
      if (size <= 0 || size > 64 * 1024 * 1024 || archiveBytes > 512 * 1024 * 1024) {
        throw new Error("Bun packed canary archives exceed cohort bound");
      }
      const packed = readFileSync(tarballPath);
      prepared.push({
        name: pkg.name,
        version: versions.get(pkg.name)!,
        previousLatest: metadata.get(pkg.name)!["dist-tags"].latest,
        manifest,
        packed,
      });
    }
    const frozen = freezeCanaryCohort(prepared, custody);
    canarySitePins(frozen);
    // Every package must accept this workflow as a trusted publisher before
    // the first write; a partial cohort is worse than none.
    const npmCredentials = new NpmTrustedPublishingSession();
    await npmCredentials.verify(frozen.map((pkg) => pkg.name));
    phase = "publication";
    await publishPreparedCanaries(
      frozen,
      custody,
      (name) => npmCredentials.token(name),
      readRegistryPackage,
      libnpmpublish.publish,
      undefined,
      process.env.SOURCE_SHA !== process.env.GITHUB_SHA
        ? (pkg: FrozenCanaryArtifact) =>
            signCanarySource(pkg.manifest, pkg.packed, provenanceDirectory)
        : undefined,
      distTag,
    );
    // npm processes accepted writes asynchronously. The separate confirmation
    // job waits for visibility and can be re-run without publishing again.
    phase = "cohort_handoff";
    appendFileSync(
      process.env.GITHUB_OUTPUT!,
      `cohort=${canaryCohortHandoff(frozen, {
        source: process.env.SOURCE_SHA!,
        workflowSource: process.env.GITHUB_WORKFLOW_SHA!,
        runId: process.env.GITHUB_RUN_ID!,
        attempt: process.env.GITHUB_RUN_ATTEMPT!,
      })}\n`,
    );
    for (const pkg of packages) {
      process.stdout.write(`${pkg.name}@${versions.get(pkg.name)} accepted by npm\n`);
    }
  } catch (error) {
    try {
      custody.record("PUBLICATION_FAILED", { phase, noReplay: true });
    } catch {
      // Existing intents remain authoritative when recording an error also fails.
    }
    throw error;
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
