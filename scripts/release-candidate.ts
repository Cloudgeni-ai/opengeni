import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { parseExpectedPackages, type PublishablePackage } from "./verify-release-packages";
import {
  validateReleaseProducerMetadata,
  type ReleaseProducerMetadata,
} from "./release-provenance";
import {
  DEFAULT_RELEASE_OCI_PREFIX,
  isExactSha256Digest,
  normalizeReleaseOciPrefix,
  releaseImageName,
  releaseOciPrefixFromEnvironment,
} from "./release-registry";

export const RELEASE_IMAGE_ROLES = [
  "api",
  "worker",
  "web",
  "relay",
  "sandbox",
  "artifact-materializer",
  "artifact-outbox-dispatcher",
  "app-runtime",
] as const;
export type ReleaseImageRole = (typeof RELEASE_IMAGE_ROLES)[number];

export const RELEASE_IMAGE_NAMES: Record<ReleaseImageRole, string> = {
  api: releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "api"),
  worker: releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "worker"),
  web: releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "web"),
  relay: releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "relay"),
  sandbox: releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "sandbox"),
  "artifact-materializer": releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "artifact-materializer"),
  "artifact-outbox-dispatcher": releaseImageName(
    DEFAULT_RELEASE_OCI_PREFIX,
    "artifact-outbox-dispatcher",
  ),
  "app-runtime": releaseImageName(DEFAULT_RELEASE_OCI_PREFIX, "app-runtime"),
};

/**
 * Released for self-hosted installs only: hosted Opengeni runs the Sites
 * gateway on Cloudflare, so its staging and production deployments (and their
 * acceptance evidence) never carry this image.
 */
export const SELF_HOSTED_ONLY_RELEASE_IMAGE_ROLES = ["app-runtime"] as const;
export type DeployedReleaseImageRole = Exclude<
  ReleaseImageRole,
  (typeof SELF_HOSTED_ONLY_RELEASE_IMAGE_ROLES)[number]
>;
export type SelfHostedOnlyReleaseImageRole = (typeof SELF_HOSTED_ONLY_RELEASE_IMAGE_ROLES)[number];

/**
 * Dockerfiles of the roles a source tree can predate. A hotfix candidate is
 * built by the current controller from an older production source; when that
 * source has no Dockerfile for a self-hosted-only role, its candidate omits the
 * role. Any source that has the Dockerfile must carry the image.
 */
export const SELF_HOSTED_ONLY_RELEASE_IMAGE_DOCKERFILES: Record<
  SelfHostedOnlyReleaseImageRole,
  string
> = {
  "app-runtime": "docker/app-runtime.Dockerfile",
};

function isSelfHostedOnlyRole(role: string): role is SelfHostedOnlyReleaseImageRole {
  return (SELF_HOSTED_ONLY_RELEASE_IMAGE_ROLES as readonly string[]).includes(role);
}

/** The image roles a candidate built from `sourceRoot` must carry. */
export function requiredReleaseImageRoles(sourceRoot: string): ReleaseImageRole[] {
  return RELEASE_IMAGE_ROLES.filter(
    (role) =>
      !isSelfHostedOnlyRole(role) ||
      existsSync(join(sourceRoot, SELF_HOSTED_ONLY_RELEASE_IMAGE_DOCKERFILES[role])),
  );
}

/** Roles every candidate carries, whatever its source predates. */
export const DEPLOYED_RELEASE_IMAGE_ROLES: readonly DeployedReleaseImageRole[] =
  RELEASE_IMAGE_ROLES.filter(
    (role): role is DeployedReleaseImageRole => !isSelfHostedOnlyRole(role),
  );

export function releaseImageNames(
  ociPrefix: string = DEFAULT_RELEASE_OCI_PREFIX,
): Record<ReleaseImageRole, string> {
  const prefix = normalizeReleaseOciPrefix(ociPrefix);
  return Object.fromEntries(
    RELEASE_IMAGE_ROLES.map((role) => [role, releaseImageName(prefix, role)]),
  ) as Record<ReleaseImageRole, string>;
}

export type ReleaseCandidateImage = {
  name: string;
  digest: string;
};

export type ReleaseChartCandidate = {
  version: string;
  bytesSha256: string;
  artifact: string;
};

export type ReleaseChartIdentity = ReleaseChartCandidate & {
  reference: string;
  manifestDigest: string;
};

export type ReleaseCandidateReceipt = {
  schemaVersion: 2;
  sourceSha: string;
  sourceTreeSha: string;
  releaseVersion: string;
  packages: PublishablePackage[];
  images: Record<DeployedReleaseImageRole, ReleaseCandidateImage> &
    Partial<Record<SelfHostedOnlyReleaseImageRole, ReleaseCandidateImage>>;
  chart: ReleaseChartCandidate;
  producer: ReleaseProducerMetadata;
  aliases: {
    migration: "api";
  };
};

const sourceShaPattern = /^[0-9a-f]{40}$/;
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const hashPattern = /^[0-9a-f]{64}$/;

export function buildReleaseCandidateReceipt(input: {
  sourceSha: string;
  sourceTreeSha: string;
  packages: PublishablePackage[];
  imageDigests: Partial<Record<ReleaseImageRole, string>>;
  chart: ReleaseChartCandidate;
  producer: ReleaseProducerMetadata;
  ociPrefix?: string;
  /** Roles that must be present. Defaults to every role. */
  requiredRoles?: readonly ReleaseImageRole[];
}): ReleaseCandidateReceipt {
  if (!sourceShaPattern.test(input.sourceSha)) {
    throw new Error("release candidate sourceSha must be 40 lowercase hexadecimal characters");
  }
  if (!sourceShaPattern.test(input.sourceTreeSha)) {
    throw new Error("release candidate sourceTreeSha must be 40 lowercase hexadecimal characters");
  }
  if (input.producer.sourceSha !== input.sourceSha) {
    throw new Error("release candidate producer sourceSha must equal sourceSha");
  }
  if (input.producer.sourceTreeSha !== input.sourceTreeSha) {
    throw new Error("release candidate producer sourceTreeSha must equal sourceTreeSha");
  }
  const chart = normalizeChart(input.chart);
  const releaseVersion = chart.version;
  const packages = normalizePackages(input.packages);
  const imageNames = releaseImageNames(input.ociPrefix);
  const requiredRoles = input.requiredRoles ?? RELEASE_IMAGE_ROLES;
  const images = {} as Record<ReleaseImageRole, ReleaseCandidateImage>;
  for (const role of RELEASE_IMAGE_ROLES) {
    const digest = input.imageDigests[role];
    if (!requiredRoles.includes(role) && isSelfHostedOnlyRole(role) && !digest) continue;
    if (typeof digest !== "string" || !digestPattern.test(digest)) {
      throw new Error(`release candidate ${role} digest must be an exact sha256 digest`);
    }
    images[role] = { name: imageNames[role], digest };
  }

  return {
    schemaVersion: 2,
    sourceSha: input.sourceSha,
    sourceTreeSha: input.sourceTreeSha,
    releaseVersion,
    packages,
    images,
    chart,
    producer: validateReleaseProducerMetadata(input.producer, {
      kind: "candidate",
      sourceSha: input.sourceSha,
      sourceTreeSha: input.sourceTreeSha,
    }),
    aliases: { migration: "api" },
  };
}

export function validateReleaseCandidateReceipt(
  value: unknown,
  expected?: {
    sourceSha?: string;
    sourceTreeSha?: string;
    packages?: PublishablePackage[];
    producer?: ReleaseProducerMetadata;
    ociPrefix?: string;
    /**
     * Roles that must be present. Defaults to the deployed roles: without the
     * source tree a verifier cannot tell whether it predates a self-hosted-only
     * image. Pass requiredReleaseImageRoles(sourceRoot) when the source is
     * checked out.
     */
    requiredRoles?: readonly ReleaseImageRole[];
  },
): ReleaseCandidateReceipt {
  const receipt = object(value, "release candidate receipt");
  exactKeys(
    receipt,
    [
      "schemaVersion",
      "sourceSha",
      "sourceTreeSha",
      "releaseVersion",
      "packages",
      "images",
      "chart",
      "producer",
      "aliases",
    ],
    "release candidate receipt",
  );
  if (receipt.schemaVersion !== 2) {
    throw new Error("release candidate receipt schemaVersion must be 2");
  }
  if (typeof receipt.sourceSha !== "string" || !sourceShaPattern.test(receipt.sourceSha)) {
    throw new Error("release candidate sourceSha must be 40 lowercase hexadecimal characters");
  }
  if (typeof receipt.sourceTreeSha !== "string" || !sourceShaPattern.test(receipt.sourceTreeSha)) {
    throw new Error("release candidate sourceTreeSha must be 40 lowercase hexadecimal characters");
  }
  if (typeof receipt.releaseVersion !== "string" || !versionPattern.test(receipt.releaseVersion)) {
    throw new Error("release candidate releaseVersion must be an exact semver version");
  }

  const packages = normalizePackages(receipt.packages);

  const rawImages = object(receipt.images, "release candidate images");
  const requiredRoles: readonly ReleaseImageRole[] =
    expected?.requiredRoles ?? DEPLOYED_RELEASE_IMAGE_ROLES;
  const presentRoles = RELEASE_IMAGE_ROLES.filter(
    (role) => requiredRoles.includes(role) || Object.hasOwn(rawImages, role),
  );
  exactKeys(rawImages, presentRoles, "release candidate images");
  const inferredOciPrefix = inferReleaseOciPrefix(rawImages);
  const expectedImageNames = releaseImageNames(
    expected?.ociPrefix ? normalizeReleaseOciPrefix(expected.ociPrefix) : inferredOciPrefix,
  );
  const imageDigests: Partial<Record<ReleaseImageRole, string>> = {};
  for (const role of presentRoles) {
    const image = object(rawImages[role], `release candidate image ${role}`);
    exactKeys(image, ["name", "digest"], `release candidate image ${role}`);
    if (image.name !== expectedImageNames[role]) {
      throw new Error(`release candidate ${role} image must be ${expectedImageNames[role]}`);
    }
    if (!isExactSha256Digest(image.digest)) {
      throw new Error(`release candidate ${role} digest must be an exact sha256 digest`);
    }
    imageDigests[role] = image.digest;
  }

  const chart = normalizeChart(receipt.chart);
  if (chart.version !== receipt.releaseVersion) {
    throw new Error("release candidate chart version must equal releaseVersion");
  }
  const producer = validateReleaseProducerMetadata(receipt.producer, {
    kind: "candidate",
    sourceSha: receipt.sourceSha,
    sourceTreeSha: receipt.sourceTreeSha,
  });

  const aliases = object(receipt.aliases, "release candidate aliases");
  exactKeys(aliases, ["migration"], "release candidate aliases");
  if (aliases.migration !== "api") {
    throw new Error("release candidate migration image must alias the API image");
  }

  if (expected?.sourceSha && receipt.sourceSha !== expected.sourceSha) {
    throw new Error(
      `release candidate sourceSha ${receipt.sourceSha} does not match ${expected.sourceSha}`,
    );
  }
  if (expected?.sourceTreeSha && receipt.sourceTreeSha !== expected.sourceTreeSha) {
    throw new Error(
      `release candidate sourceTreeSha ${receipt.sourceTreeSha} does not match ${expected.sourceTreeSha}`,
    );
  }
  if (expected?.producer && JSON.stringify(producer) !== JSON.stringify(expected.producer)) {
    throw new Error("release candidate producer provenance does not match the trusted run");
  }
  if (expected?.packages) {
    const expectedPackages = normalizePackages(expected.packages);
    if (JSON.stringify(packages) !== JSON.stringify(expectedPackages)) {
      throw new Error("release candidate package plan does not match expected_packages");
    }
  }

  return buildReleaseCandidateReceipt({
    sourceSha: receipt.sourceSha,
    sourceTreeSha: receipt.sourceTreeSha,
    packages,
    imageDigests,
    chart,
    producer,
    ociPrefix: inferredOciPrefix,
    requiredRoles: presentRoles,
  });
}

export function deploymentImageDigests(
  receipt: ReleaseCandidateReceipt,
): Record<DeployedReleaseImageRole | "migration", string> {
  return {
    api: receipt.images.api.digest,
    migration: receipt.images.api.digest,
    worker: receipt.images.worker.digest,
    web: receipt.images.web.digest,
    relay: receipt.images.relay.digest,
    sandbox: receipt.images.sandbox.digest,
    "artifact-materializer": receipt.images["artifact-materializer"].digest,
    "artifact-outbox-dispatcher": receipt.images["artifact-outbox-dispatcher"].digest,
  };
}

export function releaseBomImages(receipt: ReleaseCandidateReceipt): ReleaseCandidateImage[] {
  const images: Partial<Record<ReleaseImageRole, ReleaseCandidateImage>> = receipt.images;
  return RELEASE_IMAGE_ROLES.flatMap((role) => {
    const image = images[role];
    return image ? [image] : [];
  });
}

function normalizePackages(value: unknown): PublishablePackage[] {
  if (!Array.isArray(value)) {
    throw new Error("release candidate packages must be an array");
  }
  const specs = value.map((item, index) => {
    const pkg = object(item, `release candidate packages[${index}]`);
    exactKeys(pkg, ["name", "version"], `release candidate packages[${index}]`);
    if (typeof pkg.name !== "string" || typeof pkg.version !== "string") {
      throw new Error(`release candidate packages[${index}] must contain name and version`);
    }
    return `${pkg.name}@${pkg.version}`;
  });
  return parseExpectedPackages(specs.join(",")).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function normalizeChart(value: unknown): ReleaseChartCandidate {
  const chart = object(value, "release candidate chart");
  exactKeys(chart, ["version", "bytesSha256", "artifact"], "release candidate chart");
  if (typeof chart.version !== "string" || !versionPattern.test(chart.version)) {
    throw new Error("release candidate chart version must be an exact semver version");
  }
  if (typeof chart.bytesSha256 !== "string" || !hashPattern.test(chart.bytesSha256)) {
    throw new Error("release candidate chart bytesSha256 must be lowercase SHA-256");
  }
  if (typeof chart.artifact !== "string" || chart.artifact !== `opengeni-${chart.version}.tgz`) {
    throw new Error("release candidate chart artifact must match its version");
  }
  return {
    version: chart.version,
    bytesSha256: chart.bytesSha256,
    artifact: chart.artifact,
  };
}

function inferReleaseOciPrefix(images: Record<string, unknown>): string {
  const api = object(images.api, "release candidate image api");
  if (typeof api.name !== "string" || !api.name.endsWith("/opengeni-api")) {
    throw new Error("release candidate API image must use the opengeni-api repository");
  }
  return normalizeReleaseOciPrefix(api.name.slice(0, -"/opengeni-api".length));
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const canonical = [...expected].sort();
  if (actual.length !== canonical.length || actual.some((key, index) => key !== canonical[index])) {
    throw new Error(`${label} must contain exactly: ${canonical.join(", ")}`);
  }
}

function parseJson<T>(label: string, value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`${label} must be valid JSON`);
  }
}

async function writeReceiptFromEnvironment(): Promise<void> {
  const sourceRoot = process.env.OPENGENI_RELEASE_SOURCE_ROOT ?? process.cwd();
  const receipt = buildReleaseCandidateReceipt({
    sourceSha: process.env.OPENGENI_RELEASE_CANDIDATE_SOURCE_SHA ?? "",
    sourceTreeSha: process.env.OPENGENI_RELEASE_CANDIDATE_SOURCE_TREE_SHA ?? "",
    packages: parseJson<PublishablePackage[]>(
      "OPENGENI_RELEASE_CANDIDATE_PACKAGES",
      process.env.OPENGENI_RELEASE_CANDIDATE_PACKAGES ?? "",
    ),
    imageDigests: parseJson<Partial<Record<ReleaseImageRole, string>>>(
      "OPENGENI_RELEASE_CANDIDATE_IMAGE_DIGESTS",
      process.env.OPENGENI_RELEASE_CANDIDATE_IMAGE_DIGESTS ?? "",
    ),
    chart: parseJson<ReleaseChartCandidate>(
      "OPENGENI_RELEASE_CANDIDATE_CHART",
      process.env.OPENGENI_RELEASE_CANDIDATE_CHART ?? "",
    ),
    producer: parseJson<ReleaseProducerMetadata>(
      "OPENGENI_RELEASE_CANDIDATE_PRODUCER",
      process.env.OPENGENI_RELEASE_CANDIDATE_PRODUCER ?? "",
    ),
    ociPrefix: releaseOciPrefixFromEnvironment(),
    requiredRoles: requiredReleaseImageRoles(sourceRoot),
  });
  const outputPath = resolve(
    sourceRoot,
    process.env.OPENGENI_RELEASE_CANDIDATE_PATH ?? "evidence/release-candidate.json",
  );
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  const sha256 = createHash("sha256").update(serialized).digest("hex");
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serialized, "utf8");
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `sha256=${sha256}\n`, "utf8");
  }
  console.log(JSON.stringify({ path: outputPath, sha256, receipt }));
}

export async function verifyReceiptFile(args: {
  path: string;
  sourceSha: string;
  expectedPackages: string | null;
}): Promise<void> {
  const raw = await readFile(resolve(args.path), "utf8");
  if (raw.length > 1024 * 1024) {
    throw new Error("release candidate receipt exceeds 1 MiB");
  }
  const packageExpectation =
    args.expectedPackages === null
      ? {}
      : { packages: parseExpectedPackages(args.expectedPackages) };
  const receipt = validateReleaseCandidateReceipt(
    parseJson<unknown>("release candidate receipt", raw),
    {
      sourceSha: args.sourceSha,
      ociPrefix: releaseOciPrefixFromEnvironment(),
      // The release workflows check the source out at OPENGENI_RELEASE_SOURCE_ROOT.
      requiredRoles: requiredReleaseImageRoles(
        process.env.OPENGENI_RELEASE_SOURCE_ROOT ?? process.cwd(),
      ),
      ...packageExpectation,
    },
  );
  console.log(JSON.stringify({ ok: true, receipt }));
}

export function parseReleaseCandidateArgs(values: string[]): {
  verifyPath: string | null;
  sourceSha: string;
  expectedPackages: string | null;
} {
  const output = {
    verifyPath: null as string | null,
    sourceSha: "",
    expectedPackages: null as string | null,
  };
  for (let index = 0; index < values.length; index += 1) {
    const flag = values[index];
    const next = (allowEmpty = false) => {
      index += 1;
      if (index >= values.length) throw new Error(`${flag} requires a value`);
      const value = values[index] ?? "";
      if (!allowEmpty && !value) throw new Error(`${flag} requires a value`);
      return value;
    };
    if (flag === "--verify") output.verifyPath = next();
    else if (flag === "--source-sha") output.sourceSha = next();
    else if (flag === "--expected-packages") output.expectedPackages = next(true);
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (output.verifyPath && !output.sourceSha) {
    throw new Error("--verify requires --source-sha");
  }
  if (output.expectedPackages !== null && !output.verifyPath) {
    throw new Error("--expected-packages requires --verify");
  }
  return output;
}

if (import.meta.main) {
  const args = parseReleaseCandidateArgs(process.argv.slice(2));
  if (args.verifyPath) {
    await verifyReceiptFile({
      path: args.verifyPath,
      sourceSha: args.sourceSha,
      expectedPackages: args.expectedPackages,
    });
  } else {
    await writeReceiptFromEnvironment();
  }
}
