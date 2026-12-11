import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildReleaseCandidateReceipt,
  deploymentImageDigests,
  parseReleaseCandidateArgs,
  RELEASE_IMAGE_NAMES,
  RELEASE_IMAGE_ROLES,
  releaseImageNames,
  releaseBomImages,
  requiredReleaseImageRoles,
  validateReleaseCandidateReceipt,
  verifyReceiptFile,
  type ReleaseCandidateReceipt,
  type ReleaseImageRole,
} from "./release-candidate";
import { buildReleaseProducerMetadata } from "./release-provenance";

const sourceSha = "a".repeat(40);
const sourceTreeSha = "f".repeat(40);
const packages = [
  { name: "@opengeni/react", version: "0.18.0" },
  { name: "@opengeni/sdk", version: "0.18.0" },
];
const imageDigests = Object.fromEntries(
  RELEASE_IMAGE_ROLES.map((role, index) => [role, `sha256:${String(index + 1).repeat(64)}`]),
) as Record<ReleaseImageRole, string>;
const chart = {
  version: "0.18.0",
  bytesSha256: "8".repeat(64),
  artifact: "opengeni-0.18.0.tgz",
};
const producer = buildReleaseProducerMetadata({
  kind: "candidate",
  runId: 123,
  runAttempt: 1,
  sourceSha,
  sourceTreeSha,
});

describe("release candidate receipt", () => {
  test("parses the embedded-distribution package expectation, including an empty plan", () => {
    expect(
      parseReleaseCandidateArgs([
        "--verify",
        "evidence/release-candidate.json",
        "--source-sha",
        sourceSha,
        "--expected-packages",
        "@opengeni/react@0.18.0,@opengeni/sdk@0.18.0",
      ]),
    ).toEqual({
      verifyPath: "evidence/release-candidate.json",
      sourceSha,
      expectedPackages: "@opengeni/react@0.18.0,@opengeni/sdk@0.18.0",
    });
    expect(
      parseReleaseCandidateArgs([
        "--verify",
        "evidence/release-candidate.json",
        "--source-sha",
        sourceSha,
        "--expected-packages",
        "",
      ]),
    ).toEqual({
      verifyPath: "evidence/release-candidate.json",
      sourceSha,
      expectedPackages: "",
    });
    expect(() => parseReleaseCandidateArgs(["--expected-packages", ""])).toThrow(
      "--expected-packages requires --verify",
    );
    expect(() =>
      parseReleaseCandidateArgs([
        "--verify",
        "evidence/release-candidate.json",
        "--source-sha",
        sourceSha,
        "--expected-packages",
      ]),
    ).toThrow("--expected-packages requires a value");
  });

  test("binds the CLI package expectation to the receipt", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-release-candidate-"));
    const path = join(directory, "release-candidate.json");
    const receipt = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages,
      imageDigests,
      chart,
      producer,
    });
    await writeFile(path, `${JSON.stringify(receipt)}\n`, "utf8");

    try {
      await expect(
        verifyReceiptFile({
          path,
          sourceSha,
          expectedPackages: "@opengeni/react@0.18.0,@opengeni/sdk@0.18.0",
        }),
      ).resolves.toBeUndefined();
      await expect(
        verifyReceiptFile({
          path,
          sourceSha,
          expectedPackages: "@opengeni/sdk@0.19.0",
        }),
      ).rejects.toThrow("package plan");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("uses the product chart version independently of the npm package plan", () => {
    const receipt = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages: [],
      imageDigests,
      chart,
      producer,
    });
    expect(receipt.releaseVersion).toBe(chart.version);
    expect(receipt.packages).toEqual([]);
    expect(validateReleaseCandidateReceipt(receipt, { packages: [] })).toEqual(receipt);
  });

  test("normalizes the exact package and physical image inventory", () => {
    const receipt = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages: [...packages].reverse(),
      imageDigests,
      chart,
      producer,
    });

    expect(receipt).toEqual({
      schemaVersion: 2,
      sourceSha,
      sourceTreeSha,
      releaseVersion: "0.18.0",
      packages,
      images: Object.fromEntries(
        RELEASE_IMAGE_ROLES.map((role) => [
          role,
          { name: RELEASE_IMAGE_NAMES[role], digest: imageDigests[role] },
        ]),
      ) as ReleaseCandidateReceipt["images"],
      chart,
      producer,
      aliases: { migration: "api" },
    });
    // The app runtime ships for self-hosted installs; hosted deployments
    // never run it, so it is a BOM image but not a deployment image.
    expect(RELEASE_IMAGE_NAMES["app-runtime"]).toBe("ghcr.io/cloudgeni-ai/opengeni-app-runtime");
    expect(receipt.images["app-runtime"]).toEqual({
      name: "ghcr.io/cloudgeni-ai/opengeni-app-runtime",
      digest: imageDigests["app-runtime"],
    });
    expect(deploymentImageDigests(receipt)).toEqual({
      api: imageDigests.api,
      migration: imageDigests.api,
      worker: imageDigests.worker,
      web: imageDigests.web,
      relay: imageDigests.relay,
      sandbox: imageDigests.sandbox,
      "artifact-materializer": imageDigests["artifact-materializer"],
      "artifact-outbox-dispatcher": imageDigests["artifact-outbox-dispatcher"],
    });
    expect(releaseBomImages(receipt)).toEqual(
      RELEASE_IMAGE_ROLES.map((role) => ({
        name: RELEASE_IMAGE_NAMES[role],
        digest: imageDigests[role],
      })),
    );
  });

  test("binds every image to one configurable public OCI prefix", () => {
    const ociPrefix = "registry.example/open-source";
    const receipt = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages,
      imageDigests,
      chart,
      producer,
      ociPrefix,
    });

    expect(receipt.images).toEqual(
      Object.fromEntries(
        RELEASE_IMAGE_ROLES.map((role) => [
          role,
          { name: releaseImageNames(ociPrefix)[role], digest: imageDigests[role] },
        ]),
      ) as ReleaseCandidateReceipt["images"],
    );
    expect(validateReleaseCandidateReceipt(receipt, { ociPrefix })).toEqual(receipt);
    expect(() =>
      validateReleaseCandidateReceipt(receipt, { ociPrefix: "registry.example/other" }),
    ).toThrow("image must be");
  });

  test("rejects missing, extra, mutable, or provider-drifted image identities", () => {
    const valid = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages,
      imageDigests,
      chart,
      producer,
    });

    const missing = structuredClone(valid) as any;
    delete missing.images.relay;
    expect(() => validateReleaseCandidateReceipt(missing)).toThrow("exactly");

    const extra = structuredClone(valid) as any;
    extra.images.desktop = {
      name: "ghcr.io/example/desktop",
      digest: imageDigests.api,
    };
    expect(() => validateReleaseCandidateReceipt(extra)).toThrow("exactly");

    const mutable = structuredClone(valid) as any;
    mutable.images.api.digest = "latest";
    expect(() => validateReleaseCandidateReceipt(mutable)).toThrow("exact sha256 digest");

    const drifted = structuredClone(valid) as any;
    drifted.images.worker.name = "ghcr.io/example/worker";
    expect(() => validateReleaseCandidateReceipt(drifted)).toThrow(RELEASE_IMAGE_NAMES.worker);

    const prematurelyPublishedChart = structuredClone(valid) as any;
    prematurelyPublishedChart.chart.reference = "oci://ghcr.io/cloudgeni-ai/charts/opengeni";
    prematurelyPublishedChart.chart.manifestDigest = `sha256:${"9".repeat(64)}`;
    expect(() => validateReleaseCandidateReceipt(prematurelyPublishedChart)).toThrow("exactly");
  });

  test("a hotfix source that predates the app-runtime Dockerfile omits only that image", async () => {
    const oldSource = await mkdtemp(join(tmpdir(), "opengeni-hotfix-source-"));
    const newSource = await mkdtemp(join(tmpdir(), "opengeni-main-source-"));
    const previousSourceRoot = process.env.OPENGENI_RELEASE_SOURCE_ROOT;
    try {
      await mkdir(join(newSource, "docker"), { recursive: true });
      await writeFile(join(newSource, "docker/app-runtime.Dockerfile"), "FROM scratch\n");
      const oldRoles = requiredReleaseImageRoles(oldSource);
      expect(oldRoles).not.toContain("app-runtime");
      expect(oldRoles).toHaveLength(RELEASE_IMAGE_ROLES.length - 1);
      expect(requiredReleaseImageRoles(newSource)).toEqual([...RELEASE_IMAGE_ROLES]);

      const { "app-runtime": _omitted, ...hotfixDigests } = imageDigests;
      // A source with the Dockerfile must carry the image.
      expect(() =>
        buildReleaseCandidateReceipt({
          sourceSha,
          sourceTreeSha,
          packages,
          imageDigests: hotfixDigests,
          chart,
          producer,
          requiredRoles: requiredReleaseImageRoles(newSource),
        }),
      ).toThrow("app-runtime digest");
      // A deployed role is never optional.
      const { relay: _relay, ...noRelay } = hotfixDigests;
      expect(() =>
        buildReleaseCandidateReceipt({
          sourceSha,
          sourceTreeSha,
          packages,
          imageDigests: noRelay,
          chart,
          producer,
          requiredRoles: oldRoles,
        }),
      ).toThrow("relay digest");

      const hotfix = buildReleaseCandidateReceipt({
        sourceSha,
        sourceTreeSha,
        packages,
        imageDigests: hotfixDigests,
        chart,
        producer,
        requiredRoles: oldRoles,
      });
      expect(Object.keys(hotfix.images).sort()).toEqual([...oldRoles].sort());
      expect(releaseBomImages(hotfix)).toHaveLength(RELEASE_IMAGE_ROLES.length - 1);
      expect(deploymentImageDigests(hotfix).api).toBe(imageDigests.api);
      expect(validateReleaseCandidateReceipt(hotfix)).toEqual(hotfix);
      expect(() =>
        validateReleaseCandidateReceipt(hotfix, { requiredRoles: RELEASE_IMAGE_ROLES }),
      ).toThrow("exactly");

      const path = join(oldSource, "release-candidate.json");
      await writeFile(path, `${JSON.stringify(hotfix)}\n`, "utf8");
      process.env.OPENGENI_RELEASE_SOURCE_ROOT = oldSource;
      await expect(
        verifyReceiptFile({ path, sourceSha, expectedPackages: null }),
      ).resolves.toBeUndefined();
      process.env.OPENGENI_RELEASE_SOURCE_ROOT = newSource;
      await expect(verifyReceiptFile({ path, sourceSha, expectedPackages: null })).rejects.toThrow(
        "exactly",
      );
    } finally {
      if (previousSourceRoot === undefined) delete process.env.OPENGENI_RELEASE_SOURCE_ROOT;
      else process.env.OPENGENI_RELEASE_SOURCE_ROOT = previousSourceRoot;
      await rm(oldSource, { recursive: true, force: true });
      await rm(newSource, { recursive: true, force: true });
    }
  });

  test("binds source, package plan, release version, and migration alias", () => {
    const valid = buildReleaseCandidateReceipt({
      sourceSha,
      sourceTreeSha,
      packages,
      imageDigests,
      chart,
      producer,
    });
    expect(
      validateReleaseCandidateReceipt(valid, {
        sourceSha,
        sourceTreeSha,
        packages,
        producer,
      }),
    ).toEqual(valid);

    expect(() =>
      validateReleaseCandidateReceipt(valid, {
        sourceSha: "b".repeat(40),
        sourceTreeSha,
        packages,
        producer,
      }),
    ).toThrow("does not match");
    expect(() =>
      validateReleaseCandidateReceipt(valid, {
        sourceSha,
        packages: [{ name: "@opengeni/sdk", version: "0.19.0" }],
      }),
    ).toThrow("package plan");

    const wrongVersion = structuredClone(valid) as any;
    wrongVersion.releaseVersion = "0.19.0";
    expect(() => validateReleaseCandidateReceipt(wrongVersion)).toThrow("chart version");

    const wrongAlias = structuredClone(valid) as any;
    wrongAlias.aliases.migration = "worker";
    expect(() => validateReleaseCandidateReceipt(wrongAlias)).toThrow("alias the API");

    const chartDrift = structuredClone(valid) as any;
    chartDrift.chart.version = "0.19.0";
    chartDrift.chart.artifact = "opengeni-0.19.0.tgz";
    expect(() => validateReleaseCandidateReceipt(chartDrift)).toThrow("chart version");
  });
});
