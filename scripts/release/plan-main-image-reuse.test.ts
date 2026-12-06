import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAIN_IMAGE_REUSE_CONTRACT,
  REUSABLE_ROLES,
  checkVerifiedResult,
  planMainImageReuse,
  promotionRecord,
  sameBuildRecipe,
  stepOutputs,
  type CommandResult,
} from "./plan-main-image-reuse";

const repoRoot = join(import.meta.dir, "..", "..");
const workflows = {
  sourceCi: readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
  candidate: readFileSync(join(repoRoot, ".github/workflows/release-candidate.yml"), "utf8"),
};

const sourceSha = "453b575a66f3cf3a1d46afceceb5199c7d531275";
const otherSha = "7b12b21cf59a2730a1a3232a9b7ec9c3fcd039c6";
const digests = {
  sandbox: `sha256:${"a".repeat(64)}`,
  relay: `sha256:${"b".repeat(64)}`,
  desktop: `sha256:${"c".repeat(64)}`,
} as const;
type Role = keyof typeof digests;
const roles = Object.keys(digests) as Role[];
const repo = (role: string) => `ghcr.io/cloudgeni-ai/opengeni-${role}`;

// The certificate gh returns for a ci.yml main push (field names as observed on
// a real attestation of this repository).
function certificate(overrides: Record<string, unknown> = {}) {
  const signer =
    "https://github.com/Cloudgeni-ai/opengeni/.github/workflows/ci.yml@refs/heads/main";
  return {
    certificateIssuer: "CN=sigstore-intermediate,O=sigstore.dev",
    subjectAlternativeName: signer,
    issuer: "https://token.actions.githubusercontent.com",
    githubWorkflowTrigger: "push",
    githubWorkflowSHA: sourceSha,
    githubWorkflowName: "CI",
    githubWorkflowRepository: "Cloudgeni-ai/opengeni",
    githubWorkflowRef: "refs/heads/main",
    buildSignerURI: signer,
    buildSignerDigest: sourceSha,
    runnerEnvironment: "github-hosted",
    sourceRepositoryURI: "https://github.com/Cloudgeni-ai/opengeni",
    sourceRepositoryIdentifier: "1212552738",
    sourceRepositoryOwnerIdentifier: "192358198",
    sourceRepositoryDigest: sourceSha,
    sourceRepositoryRef: "refs/heads/main",
    buildConfigURI: signer,
    buildConfigDigest: sourceSha,
    buildTrigger: "push",
    runInvocationURI: "https://github.com/Cloudgeni-ai/opengeni/actions/runs/123/attempts/1",
    sourceRepositoryVisibilityAtSigning: "public",
    ...overrides,
  };
}

function verified(
  role: Role,
  options: { cert?: Record<string, unknown>; subject?: { name: string; digest: string } } = {},
) {
  const subject = options.subject ?? { name: repo(role), digest: digests[role] };
  return {
    attestation: { bundle: { mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", role } },
    verificationResult: {
      signature: { certificate: certificate(options.cert) },
      statement: {
        predicateType: "https://slsa.dev/provenance/v1",
        subject: [{ name: subject.name, digest: { sha256: subject.digest.slice(7) } }],
      },
    },
  };
}

function index(role: Role, platforms?: string[]) {
  const runnable = platforms ?? [...MAIN_IMAGE_REUSE_CONTRACT.roles[role]];
  return {
    digest: digests[role],
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: [...runnable, "unknown/unknown"].map((platform) => {
      const [os, architecture] = platform.split("/");
      return { platform: { os, architecture } };
    }),
  };
}

type Fixture = {
  inspect?: Partial<Record<Role, unknown | null>>;
  verify?: Partial<Record<Role, CommandResult | unknown[]>>;
  throwOn?: Role;
};

function runner(fixture: Fixture = {}) {
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<CommandResult> => {
    calls.push(argv);
    const role = roles.find((candidate) =>
      argv.some((arg) => arg.includes(`opengeni-${candidate}`)),
    );
    if (!role) throw new Error(`unexpected command ${argv.join(" ")}`);
    if (fixture.throwOn === role) throw new Error("spawn failed");
    if (argv[0] === "docker") {
      const value =
        fixture.inspect && role in fixture.inspect ? fixture.inspect[role] : index(role);
      if (value === null) {
        return { exitCode: 1, stdout: "", stderr: `ERROR: ${argv[4]}: not found` };
      }
      return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
    }
    const value = fixture.verify?.[role] ?? [verified(role)];
    if (!Array.isArray(value)) return value as CommandResult;
    return { exitCode: 0, stdout: JSON.stringify(value), stderr: "" };
  };
  return { run, calls };
}

const plan = (fixture?: Fixture, ociPrefix = "ghcr.io/cloudgeni-ai", sources = workflows) => {
  const { run, calls } = runner(fixture);
  return planMainImageReuse({ sourceSha, ociPrefix, workflows: sources, run }).then((result) => ({
    result,
    calls,
  }));
};

describe("main CI image reuse plan", () => {
  test("reuses sandbox, relay and desktop canary digests attested by ci.yml on main", async () => {
    const { result, calls } = await plan();
    expect(Object.keys(result.reused).sort()).toEqual(["desktop", "relay", "sandbox"]);
    expect(result.rebuilt).toEqual({});
    for (const role of roles) {
      expect(result.reused[role]).toEqual(
        expect.objectContaining({
          repository: repo(role),
          digest: digests[role],
          canaryTag: `canary-sha-${sourceSha}`,
          attestation: expect.objectContaining({
            runInvocationUri:
              "https://github.com/Cloudgeni-ai/opengeni/actions/runs/123/attempts/1",
            sourceDigest: sourceSha,
            trigger: "push",
          }),
        }),
      );
    }
    // Verification pins the digest, never the movable canary tag.
    const verify = calls.find((argv) => argv[0] === "gh" && argv[3]!.includes("opengeni-sandbox"))!;
    expect(verify).toEqual([
      "gh",
      "attestation",
      "verify",
      `oci://${repo("sandbox")}@${digests.sandbox}`,
      "--repo",
      "Cloudgeni-ai/opengeni",
      "--signer-workflow",
      "Cloudgeni-ai/opengeni/.github/workflows/ci.yml",
      "--source-ref",
      "refs/heads/main",
      "--source-digest",
      sourceSha,
      "--cert-oidc-issuer",
      "https://token.actions.githubusercontent.com",
      "--predicate-type",
      "https://slsa.dev/provenance/v1",
      "--deny-self-hosted-runners",
      "--format",
      "json",
    ]);
    expect(stepOutputs(result)).toBe(
      `sandbox=true\nsandbox_digest=${digests.sandbox}\n` +
        `relay=true\nrelay_digest=${digests.relay}\n` +
        `desktop=true\ndesktop_digest=${digests.desktop}\n`,
    );
    const record = promotionRecord(sourceSha, result);
    expect(record).toEqual(
      expect.objectContaining({ schemaVersion: 2, kind: "main-ci-promotion", sourceSha }),
    );
    expect(record.images.sandbox?.attestation.bundle).toEqual(
      verified("sandbox").attestation.bundle,
    );
  });

  // Negative cases: each rebuilds that image, never fails, never reuses.
  const refusals: Array<[string, Fixture, RegExp]> = [
    [
      "an unattested canary image",
      {
        verify: {
          sandbox: {
            exitCode: 1,
            stdout: "",
            stderr:
              "Error: HTTP 404: Not Found (https://api.github.com/repos/Cloudgeni-ai/opengeni/attestations/sha256:aa)",
          },
        },
      },
      /no attestation from ci.yml on main at the source SHA \(Error: HTTP 404/,
    ],
    [
      "an attestation for another source SHA",
      {
        verify: { sandbox: [verified("sandbox", { cert: { sourceRepositoryDigest: otherSha } })] },
      },
      /attestation source commit is 7b12b21c.*, expected 453b575a/,
    ],
    [
      // As signed for the compute-control image by compute-release.yml.
      "an image attested by another workflow",
      {
        verify: {
          sandbox: [
            verified("sandbox", {
              cert: {
                subjectAlternativeName:
                  "https://github.com/Cloudgeni-ai/opengeni/.github/workflows/compute-release.yml@refs/heads/main",
                buildSignerURI:
                  "https://github.com/Cloudgeni-ai/opengeni/.github/workflows/compute-release.yml@refs/heads/main",
              },
            }),
          ],
        },
      },
      /attestation signer workflow is .*compute-release\.yml@refs\/heads\/main, expected .*ci\.yml@refs\/heads\/main/,
    ],
    [
      "a dispatch of ci.yml rather than a main push",
      {
        verify: {
          sandbox: [
            verified("sandbox", {
              cert: {
                buildTrigger: "workflow_dispatch",
                githubWorkflowTrigger: "workflow_dispatch",
              },
            }),
          ],
        },
      },
      /attestation build trigger is workflow_dispatch, expected push/,
    ],
    [
      "a build from a batch branch",
      {
        verify: {
          sandbox: [
            verified("sandbox", {
              cert: {
                sourceRepositoryRef: "refs/heads/batch/x",
                githubWorkflowRef: "refs/heads/batch/x",
              },
            }),
          ],
        },
      },
      /attestation source ref is refs\/heads\/batch\/x/,
    ],
    [
      "a self-hosted runner",
      {
        verify: { sandbox: [verified("sandbox", { cert: { runnerEnvironment: "self-hosted" } })] },
      },
      /attestation runner is self-hosted/,
    ],
    [
      "an attestation that names another image",
      {
        verify: {
          sandbox: [
            verified("sandbox", { subject: { name: repo("relay"), digest: digests.sandbox } }),
          ],
        },
      },
      /attestation does not name ghcr\.io\/cloudgeni-ai\/opengeni-sandbox@sha256:a{64}/,
    ],
    [
      "an attestation for another digest",
      {
        verify: {
          sandbox: [
            verified("sandbox", { subject: { name: repo("sandbox"), digest: digests.relay } }),
          ],
        },
      },
      /attestation does not name/,
    ],
    [
      "a canary missing a platform the candidate builds",
      { inspect: { sandbox: index("sandbox", ["linux/amd64"]) } },
      /canary platforms linux\/amd64 differ from linux\/amd64,linux\/arm64/,
    ],
    ["no canary image for the source SHA", { inspect: { sandbox: null } }, /no canary image/],
    [
      "a single-platform manifest instead of an index",
      {
        inspect: {
          sandbox: {
            digest: digests.sandbox,
            mediaType: "application/vnd.oci.image.manifest.v1+json",
          },
        },
      },
      /not a multi-platform index/,
    ],
    ["an empty verification result", { verify: { sandbox: [] } }, /returned nothing/],
    ["an unexpected command failure", { throwOn: "sandbox" }, /unexpected error: spawn failed/],
  ];
  test.each(refusals)("rebuilds the image for %s", async (_label, fixture, reason) => {
    const { result } = await plan(fixture);
    expect(result.reused.sandbox).toBeUndefined();
    expect(result.rebuilt.sandbox).toMatch(reason);
    // The other images are judged on their own evidence.
    expect(Object.keys(result.reused).sort()).toEqual(["desktop", "relay"]);
  });

  test("accepts one matching result among several verified ones", async () => {
    const { result } = await plan({
      verify: {
        sandbox: [
          verified("sandbox", { cert: { buildTrigger: "workflow_dispatch" } }),
          verified("sandbox"),
        ],
      },
    });
    expect(result.reused.sandbox?.digest).toBe(digests.sandbox);
  });

  test("reuses nothing outside the canary registry or for a malformed source", async () => {
    const azure = await plan({}, "example.azurecr.io/opengeni");
    expect(azure.result.reused).toEqual({});
    expect(azure.calls).toHaveLength(0);
    expect(azure.result.rebuilt.relay).toMatch(/is not the canary registry ghcr\.io\/cloudgeni-ai/);
    const { run, calls } = runner();
    const malformed = await planMainImageReuse({
      sourceSha: "main",
      ociPrefix: "ghcr.io/cloudgeni-ai",
      workflows,
      run,
    });
    expect(malformed.reused).toEqual({});
    expect(calls).toHaveLength(0);
  });

  test("checks every certificate binding itself, not only gh's flags", () => {
    const expected = { repository: repo("relay"), digest: digests.relay, sourceSha };
    expect(checkVerifiedResult(verified("relay"), expected).sourceDigest).toBe(sourceSha);
    // Each binding is mutated alone, so dropping any single check fails here.
    const other =
      "https://github.com/Cloudgeni-ai/opengeni/.github/workflows/release.yml@refs/heads/main";
    const fields: Array<[string, unknown, RegExp]> = [
      ["issuer", "https://example.com", /OIDC issuer/],
      ["buildSignerURI", other, /signer workflow/],
      ["subjectAlternativeName", other, /signer identity/],
      ["buildConfigURI", other, /build config/],
      ["githubWorkflowRepository", "someone/opengeni", /workflow repository/],
      ["sourceRepositoryURI", "https://github.com/someone/opengeni", /source repository is/],
      ["sourceRepositoryIdentifier", "999", /source repository id/],
      ["sourceRepositoryOwnerIdentifier", "999", /source owner id/],
      ["sourceRepositoryRef", "refs/heads/batch/x", /source ref/],
      ["githubWorkflowRef", "refs/heads/batch/x", /workflow ref/],
      ["sourceRepositoryDigest", otherSha, /source commit/],
      ["githubWorkflowSHA", otherSha, /workflow commit/],
      ["buildTrigger", "workflow_dispatch", /build trigger/],
      ["githubWorkflowTrigger", "workflow_dispatch", /workflow trigger/],
      ["runnerEnvironment", "self-hosted", /runner/],
      ["runInvocationURI", "https://github.com/someone/opengeni/actions/runs/1", /no run of this/],
    ];
    for (const [field, value, reason] of fields) {
      expect(() =>
        checkVerifiedResult(verified("relay", { cert: { [field]: value } }), expected),
      ).toThrow(reason);
      expect(() =>
        checkVerifiedResult(verified("relay", { cert: { [field]: undefined } }), expected),
      ).toThrow();
    }
    const wrongPredicate = verified("relay");
    wrongPredicate.verificationResult.statement.predicateType = "https://in-toto.io/attestation/x";
    expect(() => checkVerifiedResult(wrongPredicate, expected)).toThrow(/predicate type/);
    const noBundle = verified("relay") as { attestation?: unknown };
    delete noBundle.attestation;
    expect(() => checkVerifiedResult(noBundle, expected)).toThrow(/no bundle/);
  });
});

describe("main CI and candidate build recipes", () => {
  test("main CI builds every reusable image exactly as the candidate does", () => {
    for (const role of REUSABLE_ROLES) {
      const recipe = sameBuildRecipe(workflows, role);
      expect(recipe.file).toBe(MAIN_IMAGE_REUSE_CONTRACT.dockerfiles[role]);
      expect(recipe.platforms).toBe(MAIN_IMAGE_REUSE_CONTRACT.roles[role].join(","));
    }
    expect(sameBuildRecipe(workflows, "sandbox")["build-args"]).toBe(
      "OPENGENI_REQUIRE_ARTIFACT_RUNTIME=true\nOPENGENI_SOURCE_SHA=<source-sha>",
    );
  });

  const ciSandboxArgs =
    "            OPENGENI_REQUIRE_ARTIFACT_RUNTIME=true\n          push: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}\n          tags: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('ghcr.io/cloudgeni-ai/opengeni-sandbox";
  const drift: Array<[string, () => { sourceCi: string; candidate: string }, RegExp]> = [
    [
      "an extra build argument in main CI",
      () => ({
        ...workflows,
        sourceCi: workflows.sourceCi.replace(
          ciSandboxArgs,
          ciSandboxArgs.replace(
            "ARTIFACT_RUNTIME=true\n",
            "ARTIFACT_RUNTIME=true\n            OPENGENI_EXTRA=1\n",
          ),
        ),
      }),
      /main CI builds sandbox with build-args/,
    ],
    [
      "a different Dockerfile target in the candidate",
      () => ({
        ...workflows,
        candidate: workflows.candidate.replace(
          "          file: docker/sandbox.Dockerfile\n          platforms: linux/amd64,linux/arm64\n          push: true",
          "          file: docker/sandbox.Dockerfile\n          target: slim\n          platforms: linux/amd64,linux/arm64\n          push: true",
        ),
      }),
      /main CI builds sandbox with target null, the candidate with "slim"/,
    ],
    [
      "an expression the plan cannot compare",
      () => ({
        ...workflows,
        candidate: workflows.candidate.replace(
          "          file: docker/sandbox.Dockerfile\n          platforms: linux/amd64,linux/arm64\n          push: true",
          "          file: docker/sandbox.Dockerfile\n          platforms: ${{ vars.SANDBOX_PLATFORMS }}\n          push: true",
        ),
      }),
      /uses \$\{\{ vars\.SANDBOX_PLATFORMS \}\}, which the plan cannot compare/,
    ],
    [
      "another named build context in main CI",
      () => ({
        ...workflows,
        sourceCi: workflows.sourceCi.replace(
          "build-contexts: artifact-runtime-inputs=${{ runner.temp }}/artifact-runtime\n          file: docker/sandbox.Dockerfile",
          "build-contexts: artifact-runtime-inputs=/tmp/elsewhere\n          file: docker/sandbox.Dockerfile",
        ),
      }),
      /builds sandbox with build-contexts artifact-runtime-inputs=\/tmp\/elsewhere/,
    ],
    [
      "a source without a main CI sandbox build",
      () => ({
        ...workflows,
        sourceCi: workflows.sourceCi.replaceAll(
          "file: docker/sandbox.Dockerfile",
          "file: docker/other.Dockerfile",
        ),
      }),
      /has 0 publishing builds of docker\/sandbox\.Dockerfile/,
    ],
  ];
  test.each(drift)("rebuilds the image for %s", async (_label, mutate, reason) => {
    const sources = mutate();
    // Each mutation must actually change the text it targets.
    expect(sources).not.toEqual(workflows);
    const { result, calls } = await plan({}, "ghcr.io/cloudgeni-ai", sources);
    expect(result.reused.sandbox).toBeUndefined();
    expect(result.rebuilt.sandbox).toMatch(reason);
    // The registry is never consulted for an image whose recipe differs.
    expect(calls.some((argv) => argv.some((arg) => arg.includes("opengeni-sandbox")))).toBe(false);
    expect(Object.keys(result.reused).sort()).toEqual(["desktop", "relay"]);
  });
});

describe("plan-main-image-reuse CLI", () => {
  // Runs the real script with stub docker and gh on PATH.
  function cli(verifyExit: number, withWorkflows = true) {
    const dir = mkdtempSync(join(tmpdir(), "plan-main-image-reuse-"));
    try {
      const bin = join(dir, "bin");
      Bun.spawnSync(["mkdir", "-p", bin]);
      const inspectJson = JSON.stringify(index("sandbox"));
      writeFileSync(join(dir, "inspect.json"), inspectJson);
      writeFileSync(join(dir, "verify.json"), JSON.stringify([verified("sandbox")]));
      writeFileSync(
        join(bin, "docker"),
        `#!/bin/sh\ncase "$4" in *opengeni-sandbox:*) cat "${dir}/inspect.json" ;; *) echo "ERROR: $4: not found" >&2; exit 1 ;; esac\n`,
      );
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/sh\n[ ${verifyExit} -eq 0 ] || { echo "Error: HTTP 404: Not Found" >&2; exit ${verifyExit}; }\ncat "${dir}/verify.json"\n`,
      );
      chmodSync(join(bin, "docker"), 0o755);
      chmodSync(join(bin, "gh"), 0o755);
      const output = join(dir, "output");
      const evidence = join(dir, "reuse.json");
      writeFileSync(output, "");
      const result = Bun.spawnSync(
        ["bun", join(import.meta.dir, "plan-main-image-reuse.ts"), evidence],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            SOURCE_SHA: sourceSha,
            OPENGENI_RELEASE_OCI_PREFIX: "ghcr.io/cloudgeni-ai",
            SOURCE_CI_WORKFLOW: withWorkflows ? join(repoRoot, ".github/workflows/ci.yml") : "",
            CANDIDATE_WORKFLOW: withWorkflows
              ? join(repoRoot, ".github/workflows/release-candidate.yml")
              : "",
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: join(dir, "summary"),
          },
        },
      );
      return {
        exitCode: result.exitCode,
        output: readFileSync(output, "utf8"),
        evidence: existsSync(evidence) ? JSON.parse(readFileSync(evidence, "utf8")) : null,
        summary: readFileSync(join(dir, "summary"), "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("writes step outputs and the promotion record only for verified images", () => {
    const run = cli(0);
    expect(run.exitCode).toBe(0);
    expect(run.output).toBe(`sandbox=true\nsandbox_digest=${digests.sandbox}\n`);
    expect(run.evidence).toEqual(
      expect.objectContaining({
        kind: "main-ci-promotion",
        sourceSha,
        images: { sandbox: expect.objectContaining({ digest: digests.sandbox }) },
      }),
    );
    expect(run.summary).toContain("Rebuilding relay: no canary image");
  });

  test("falls back to rebuilding everything, successfully, when nothing verifies", () => {
    const run = cli(1);
    expect(run.exitCode).toBe(0);
    expect(run.output).toBe("");
    expect(run.evidence).toBeNull();
    expect(run.summary).toContain("Rebuilding sandbox: no attestation from ci.yml on main");
  });

  test("rebuilds everything, successfully, without both workflows to compare", () => {
    const run = cli(0, false);
    expect(run.exitCode).toBe(0);
    expect(run.output).toBe("");
    expect(run.evidence).toBeNull();
    expect(run.summary).toContain(
      "Rebuilding sandbox: planning failed: SOURCE_CI_WORKFLOW is not set",
    );
  });
});
