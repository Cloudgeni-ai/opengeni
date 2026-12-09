import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isPublishedPackageName } from "./publishable-workspaces";
import {
  DEPLOYED_RELEASE_IMAGE_ROLES,
  RELEASE_IMAGE_ROLES,
  releaseImageNames,
  type ReleaseChartIdentity,
} from "./release-candidate";
import {
  isExactSha256Digest,
  normalizeReleaseOciPrefix,
  releaseChartReference,
} from "./release-registry";

export type ReleaseBomPackage = {
  name: string;
  version: string;
  gitHead: string;
  integrity: string;
};

export type ReleaseBomImage = {
  name: string;
  digest: string;
};

export type ReleaseBom = {
  schemaVersion: 2;
  sourceSha: string;
  releaseVersion: string;
  packages: ReleaseBomPackage[];
  images: ReleaseBomImage[];
  chart: ReleaseChartIdentity;
};

const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const sourceShaPattern = /^[0-9a-f]{40}$/;
const integrityPattern = /^sha512-[A-Za-z0-9+/=]+$/;
const imageDigestPattern = /^sha256:[0-9a-f]{64}$/;
const artifactKernelReleasePackages = [
  "@opengeni/artifact-tool",
  "@opengeni/artifact-kernel-wasm-document",
  "@opengeni/artifact-kernel-wasm-presentation",
  "@opengeni/artifact-kernel-wasm-spreadsheet",
] as const;

function uniqueBy<T>(items: T[], key: (item: T) => string, label: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) throw new Error(`duplicate ${label}: ${value}`);
    seen.add(value);
  }
}

export function buildReleaseBom(input: {
  sourceSha: string;
  releaseVersion: string;
  packages: Array<ReleaseBomPackage & { state: "published" }>;
  images: ReleaseBomImage[];
  chart: ReleaseChartIdentity;
}): ReleaseBom {
  if (!sourceShaPattern.test(input.sourceSha)) {
    throw new Error("release BOM sourceSha must be 40 lowercase hexadecimal characters");
  }
  if (!versionPattern.test(input.releaseVersion)) {
    throw new Error("release BOM releaseVersion must be an exact semver version");
  }
  if (input.packages.length === 0) throw new Error("release BOM packages must not be empty");
  if (input.images.length === 0) throw new Error("release BOM images must not be empty");

  for (const pkg of input.packages) {
    if (
      !isPublishedPackageName(pkg.name) ||
      !versionPattern.test(pkg.version) ||
      !sourceShaPattern.test(pkg.gitHead) ||
      !integrityPattern.test(pkg.integrity)
    ) {
      throw new Error(`invalid release BOM package identity: ${pkg.name}@${pkg.version}`);
    }
    if (pkg.state !== "published") {
      throw new Error(`release BOM package is not published: ${pkg.name}@${pkg.version}`);
    }
  }
  for (const image of input.images) {
    if (typeof image.name !== "string" || !imageDigestPattern.test(image.digest)) {
      throw new Error(`invalid release BOM image identity: ${image.name}@${image.digest}`);
    }
  }
  const ociPrefix = inferReleaseOciPrefix(input.images);
  const imageNames = releaseImageNames(ociPrefix);
  // A hotfix of a source that predates a self-hosted-only image omits it; the
  // candidate receipt already proved which roles its source must carry.
  const allowedReleaseImages = new Set(RELEASE_IMAGE_ROLES.map((role) => imageNames[role]));
  const requiredReleaseImages = DEPLOYED_RELEASE_IMAGE_ROLES.map((role) => imageNames[role]).sort();
  const chart = normalizeChart(input.chart, input.releaseVersion, ociPrefix);

  uniqueBy(input.packages, (pkg) => pkg.name, "package");
  uniqueBy(input.images, (image) => image.name, "image");
  assertArtifactKernelReleaseClosure(input.packages);
  const suppliedImages = new Set(input.images.map((image) => image.name));
  for (const requiredImage of requiredReleaseImages) {
    if (!suppliedImages.has(requiredImage)) {
      throw new Error(`release BOM is missing required image: ${requiredImage}`);
    }
  }
  for (const supplied of suppliedImages) {
    if (!allowedReleaseImages.has(supplied)) {
      throw new Error(`release BOM has an unknown image: ${supplied}`);
    }
  }

  return {
    schemaVersion: 2,
    sourceSha: input.sourceSha,
    releaseVersion: input.releaseVersion,
    packages: input.packages
      .map(({ name, version, gitHead, integrity }) => ({ name, version, gitHead, integrity }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    images: [...input.images].sort((a, b) => a.name.localeCompare(b.name)),
    chart,
  };
}

function assertArtifactKernelReleaseClosure(
  packages: Array<ReleaseBomPackage & { state: "published" }>,
): void {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  if (!artifactKernelReleasePackages.some((name) => byName.has(name))) return;
  const closure = artifactKernelReleasePackages.map((name) => byName.get(name));
  if (closure.some((pkg) => pkg === undefined)) {
    throw new Error(
      `release BOM artifact kernel closure must contain exactly: ${artifactKernelReleasePackages.join(", ")}`,
    );
  }
  const identities = new Set(closure.map((pkg) => `${pkg!.version}:${pkg!.gitHead}`));
  if (identities.size !== 1) {
    throw new Error(
      "release BOM artifact-tool and modality WASM packages must have one exact version/source identity",
    );
  }
}

function normalizeChart(
  value: unknown,
  releaseVersion: string,
  ociPrefix: string,
): ReleaseChartIdentity {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("release BOM chart must be an object");
  }
  const chart = value as Record<string, unknown>;
  const expectedKeys = ["reference", "version", "manifestDigest", "bytesSha256", "artifact"];
  const canonicalKeys = [...expectedKeys].sort();
  const actualKeys = Object.keys(chart).sort();
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== canonicalKeys[index])
  ) {
    throw new Error(`release BOM chart must contain exactly: ${canonicalKeys.join(", ")}`);
  }
  const expectedChartReference = releaseChartReference(ociPrefix);
  if (chart.reference !== expectedChartReference) {
    throw new Error("release BOM chart reference is not the official OCI chart");
  }
  if (chart.version !== releaseVersion) {
    throw new Error("release BOM chart version must equal releaseVersion");
  }
  if (
    typeof chart.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(chart.version)
  ) {
    throw new Error("release BOM chart version must be an exact semver version");
  }
  if (!isExactSha256Digest(chart.manifestDigest)) {
    throw new Error("release BOM chart manifestDigest must be an exact sha256 digest");
  }
  if (typeof chart.bytesSha256 !== "string" || !/^[0-9a-f]{64}$/.test(chart.bytesSha256)) {
    throw new Error("release BOM chart bytesSha256 must be lowercase SHA-256");
  }
  if (chart.artifact !== `opengeni-${releaseVersion}.tgz`) {
    throw new Error("release BOM chart artifact must match releaseVersion");
  }
  return {
    reference: expectedChartReference,
    version: chart.version,
    manifestDigest: chart.manifestDigest,
    bytesSha256: chart.bytesSha256 as string,
    artifact: chart.artifact as string,
  };
}

function inferReleaseOciPrefix(images: ReleaseBomImage[]): string {
  const apiImages = images.filter((image) => image.name.endsWith("/opengeni-api"));
  if (apiImages.length !== 1) {
    throw new Error("release BOM must contain one opengeni-api image");
  }
  const apiImage = apiImages[0];
  if (!apiImage) {
    throw new Error("release BOM opengeni-api image disappeared during validation");
  }
  return normalizeReleaseOciPrefix(apiImage.name.slice(0, -"/opengeni-api".length));
}

function parseJsonArray<T>(name: string, value: string): T[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${name} must be a JSON array`);
  return parsed as T[];
}

function parseJson<T>(name: string, value: string): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`${name} must be valid JSON`);
  }
}

async function main(): Promise<void> {
  const bom = buildReleaseBom({
    sourceSha: process.env.OPENGENI_RELEASE_BOM_SOURCE_SHA ?? "",
    releaseVersion: process.env.OPENGENI_RELEASE_BOM_VERSION ?? "",
    packages: parseJsonArray<ReleaseBomPackage & { state: "published" }>(
      "OPENGENI_RELEASE_BOM_PACKAGES",
      process.env.OPENGENI_RELEASE_BOM_PACKAGES ?? "",
    ),
    images: parseJsonArray<ReleaseBomImage>(
      "OPENGENI_RELEASE_BOM_IMAGES",
      process.env.OPENGENI_RELEASE_BOM_IMAGES ?? "",
    ),
    chart: parseJson<ReleaseChartIdentity>(
      "OPENGENI_RELEASE_BOM_CHART",
      process.env.OPENGENI_RELEASE_BOM_CHART ?? "",
    ),
  });
  const serialized = `${JSON.stringify(bom, null, 2)}\n`;
  const sha256 = createHash("sha256").update(serialized).digest("hex");
  const outputPath = resolve(
    process.env.OPENGENI_RELEASE_SOURCE_ROOT ?? process.cwd(),
    process.env.OPENGENI_RELEASE_BOM_PATH ?? "evidence/release-bom.json",
  );
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, serialized, "utf8");

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `sha256=${sha256}\n`, "utf8");
  }
  console.log(JSON.stringify({ path: outputPath, sha256, bom }));
}

if (import.meta.main) await main();
