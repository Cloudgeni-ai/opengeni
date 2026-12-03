#!/usr/bin/env bun
/**
 * Plans which lane=release candidate images are promoted from the exact-main-SHA
 * canary build instead of rebuilt.
 *
 * Only images whose build has no per-release input are eligible: sandbox, relay
 * and desktop. The API, worker, web and artifact images bake the release
 * version (OPENGENI_SERVER_VERSION) and are always rebuilt.
 *
 * An image is reused only when the source SHA's ci.yml builds it with the same
 * content inputs (Dockerfile, context, platforms, build arguments, labels) as
 * the controller's release-candidate.yml would. The two files are compared at
 * plan time, so a controller whose candidate recipe differs from the source's
 * main CI recipe rebuilds the image.
 *
 * A canary digest is reused only when GitHub build provenance signed by
 * `.github/workflows/ci.yml` for a `push` to `refs/heads/main` at exactly
 * source_sha covers that digest under that image's name, on a GitHub-hosted
 * runner, and the image index has exactly the platforms the candidate builds.
 * `gh attestation verify` enforces signer, ref and source digest; this script
 * re-checks every certificate field and the subject itself.
 *
 * Reuse is an optimisation and fails closed: any doubt about one image (no
 * canary tag, no or mismatched attestation, wrong platforms, a differing build
 * recipe, a lookup error) rebuilds that image exactly as before. The script
 * never fails the candidate.
 *
 * Usage (release-candidate.yml, controller checkout):
 *   SOURCE_SHA=<sha> OPENGENI_RELEASE_OCI_PREFIX=ghcr.io/cloudgeni-ai \
 *   SOURCE_CI_WORKFLOW=<source>/.github/workflows/ci.yml \
 *   CANDIDATE_WORKFLOW=<controller>/.github/workflows/release-candidate.yml \
 *   bun scripts/release/plan-main-image-reuse.ts <evidence.json>
 * Writes `<role>=true` and `<role>_digest=<digest>` step outputs for each
 * reused image and, when any image is reused, the promotion record at
 * <evidence.json>.
 */
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export const MAIN_IMAGE_REUSE_CONTRACT = Object.freeze({
  repository: "Cloudgeni-ai/opengeni",
  // GitHub's numeric ids survive a rename and differ for a recreated repository.
  repositoryId: "1212552738",
  repositoryOwnerId: "192358198",
  repositoryUri: "https://github.com/Cloudgeni-ai/opengeni",
  registryPrefix: "ghcr.io/cloudgeni-ai",
  signerWorkflow: "Cloudgeni-ai/opengeni/.github/workflows/ci.yml",
  signerUri: "https://github.com/Cloudgeni-ai/opengeni/.github/workflows/ci.yml@refs/heads/main",
  sourceRef: "refs/heads/main",
  trigger: "push",
  oidcIssuer: "https://token.actions.githubusercontent.com",
  predicateType: "https://slsa.dev/provenance/v1",
  // The platforms release-candidate.yml builds for each role.
  roles: Object.freeze({
    sandbox: Object.freeze(["linux/amd64", "linux/arm64"]),
    relay: Object.freeze(["linux/amd64", "linux/arm64"]),
    desktop: Object.freeze(["linux/amd64"]),
  }),
  // The Dockerfile each role is built from, in both workflows.
  dockerfiles: Object.freeze({
    sandbox: "docker/sandbox.Dockerfile",
    relay: "agent/crates/opengeni-relay/Dockerfile",
    desktop: "docker/desktop.Dockerfile",
  }),
});

export type ReusableRole = keyof typeof MAIN_IMAGE_REUSE_CONTRACT.roles;
export const REUSABLE_ROLES = Object.keys(MAIN_IMAGE_REUSE_CONTRACT.roles) as ReusableRole[];

export type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};
export type Run = (argv: string[]) => Promise<CommandResult>;

const shaPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^sha256:[0-9a-f]{64}$/;

export type VerifiedAttestation = {
  runInvocationUri: string;
  signerUri: string;
  signerDigest: string;
  sourceDigest: string;
  sourceRef: string;
  trigger: string;
  bundleSha256: string;
  bundle: unknown;
};

export type ReusedImage = {
  repository: string;
  digest: string;
  canaryTag: string;
  platforms: string[];
  buildRecipe: BuildRecipe;
  attestation: VerifiedAttestation;
};

export type ReusePlan = {
  reused: Partial<Record<ReusableRole, ReusedImage>>;
  rebuilt: Partial<Record<ReusableRole, string>>;
};

class NotReusable extends Error {}

function refuse(reason: string): never {
  throw new NotReusable(reason);
}

/** The content inputs of one image build, with equivalent expressions resolved. */
export type BuildRecipe = Record<string, string>;

const buildActions = [
  /^docker\/build-push-action@[0-9a-f]{40}$/,
  /^\.\/\.github\/actions\/docker-build-retry$/,
];
// Inputs that choose where an image is pushed or which layer cache is read,
// not what the image contains.
const placementInputs = new Set(["push", "tags", "cache-from", "cache-to"]);
// Expressions that evaluate to the same value in a ci.yml main push at
// source_sha (the attestation pins github.sha to it) and in the candidate.
// Any other expression makes the recipes incomparable, so the image rebuilds.
const equivalentExpressions: Record<string, string> = {
  "${{ inputs.source_sha }}": "<source-sha>",
  "${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}":
    "<source-sha>",
  "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'linux/amd64,linux/arm64' || 'linux/amd64' }}":
    "linux/amd64,linux/arm64",
  "${{ github.repository }}": "Cloudgeni-ai/opengeni",
};
// CI passes the verified artifact runtime inputs as this named context; the
// candidate places the same verified inputs in its main context at the
// Dockerfile's default bundle path, which the Dockerfile treats identically.
const runtimeInputsContext = "artifact-runtime-inputs=${{ runner.temp }}/artifact-runtime";

function resolveExpressions(value: string, where: string): string {
  return value.replace(/\$\{\{[^}]*\}\}/g, (expression) => {
    const resolved = equivalentExpressions[expression];
    if (resolved === undefined)
      refuse(`${where} uses ${expression}, which the plan cannot compare`);
    return resolved;
  });
}

/**
 * The recipe of the one step in `workflow` that builds `role`'s image for
 * publication (cache-only warm-up builds are not publications).
 */
export function buildRecipe(
  workflow: string,
  role: ReusableRole,
  workflowName: string,
): BuildRecipe {
  let parsed: { jobs?: Record<string, { steps?: unknown }> } | null;
  try {
    parsed = Bun.YAML.parse(workflow) as typeof parsed;
  } catch (error) {
    refuse(`${workflowName} is not valid YAML (${(error as Error).message})`);
  }
  const dockerfile = MAIN_IMAGE_REUSE_CONTRACT.dockerfiles[role];
  const builds: Array<Record<string, unknown>> = [];
  for (const job of Object.values(parsed?.jobs ?? {})) {
    for (const step of Array.isArray(job?.steps) ? job.steps : []) {
      const { uses, with: inputs } = (step ?? {}) as { uses?: unknown; with?: unknown };
      if (typeof uses !== "string" || !buildActions.some((pattern) => pattern.test(uses))) continue;
      const values = (inputs ?? {}) as Record<string, unknown>;
      if (values.file !== dockerfile || values.outputs === "type=cacheonly") continue;
      builds.push(values);
    }
  }
  if (builds.length !== 1) {
    refuse(`${workflowName} has ${builds.length} publishing builds of ${dockerfile}, expected 1`);
  }
  const recipe: BuildRecipe = {};
  for (const [input, raw] of Object.entries(builds[0]!)) {
    if (placementInputs.has(input)) continue;
    const value = typeof raw === "string" ? raw : JSON.stringify(raw);
    if (input === "build-contexts") {
      if (value.trim() !== runtimeInputsContext) {
        refuse(`${workflowName} builds ${role} with build-contexts ${value.trim()}`);
      }
      continue;
    }
    const where = `${workflowName} ${role} ${input}`;
    recipe[input] = value.includes("\n")
      ? value
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => resolveExpressions(line, where))
          .sort()
          .join("\n")
      : resolveExpressions(value.trim(), where);
  }
  return recipe;
}

/** Refuses unless the source's ci.yml and the controller's candidate build `role` alike. */
export function sameBuildRecipe(
  workflows: { sourceCi: string; candidate: string },
  role: ReusableRole,
): BuildRecipe {
  const main = buildRecipe(workflows.sourceCi, role, "the source's ci.yml");
  const candidate = buildRecipe(
    workflows.candidate,
    role,
    "the controller's release-candidate.yml",
  );
  for (const input of new Set([...Object.keys(main), ...Object.keys(candidate)])) {
    if (main[input] !== candidate[input]) {
      refuse(
        `main CI builds ${role} with ${input} ${JSON.stringify(main[input] ?? null)}, the candidate with ${JSON.stringify(candidate[input] ?? null)}`,
      );
    }
  }
  return candidate;
}

export function canaryTag(sourceSha: string): string {
  return `canary-sha-${sourceSha}`;
}

export function imageRepository(role: ReusableRole): string {
  return `${MAIN_IMAGE_REUSE_CONTRACT.registryPrefix}/opengeni-${role}`;
}

/** The canary index digest and its runnable platforms (attestation manifests excluded). */
export async function inspectCanaryIndex(
  reference: string,
  run: Run,
): Promise<{ digest: string; platforms: string[] }> {
  const result = await run([
    "docker",
    "buildx",
    "imagetools",
    "inspect",
    reference,
    "--format",
    "{{json .Manifest}}",
  ]);
  if (result.timedOut) refuse(`looking up ${reference} timed out`);
  if (result.exitCode !== 0) refuse(`no canary image ${reference}`);
  let manifest: { digest?: unknown; manifests?: unknown };
  try {
    manifest = JSON.parse(result.stdout) as typeof manifest;
  } catch {
    refuse(`${reference} returned an invalid manifest document`);
  }
  const digest = manifest.digest;
  if (typeof digest !== "string" || !digestPattern.test(digest)) {
    refuse(`${reference} returned an invalid digest`);
  }
  if (!Array.isArray(manifest.manifests)) refuse(`${reference} is not a multi-platform index`);
  const platforms = manifest.manifests
    .map((entry) => {
      const platform = (
        entry as { platform?: { os?: unknown; architecture?: unknown; variant?: unknown } }
      ).platform;
      if (typeof platform?.os !== "string" || typeof platform.architecture !== "string") {
        refuse(`${reference} has a manifest without a platform`);
      }
      const variant = typeof platform.variant === "string" ? `/${platform.variant}` : "";
      return `${platform.os}/${platform.architecture}${variant}`;
    })
    .filter((platform) => platform !== "unknown/unknown");
  return { digest, platforms: [...platforms].sort() };
}

function samePlatforms(actual: string[], expected: readonly string[]): boolean {
  const wanted = [...expected].sort();
  return (
    actual.length === wanted.length && actual.every((platform, index) => platform === wanted[index])
  );
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * One `gh attestation verify --format json` result that binds exactly this
 * digest, under this image name, to ci.yml on a main push at sourceSha.
 */
export function checkVerifiedResult(
  result: unknown,
  expected: { repository: string; digest: string; sourceSha: string },
): VerifiedAttestation {
  const contract = MAIN_IMAGE_REUSE_CONTRACT;
  const entry = result as {
    attestation?: { bundle?: unknown };
    verificationResult?: {
      signature?: { certificate?: Record<string, unknown> };
      statement?: { predicateType?: unknown; subject?: unknown };
    };
  };
  const certificate = entry?.verificationResult?.signature?.certificate ?? {};
  const statement = entry?.verificationResult?.statement ?? {};
  const checks: Array<[string, unknown, string]> = [
    ["OIDC issuer", certificate.issuer, contract.oidcIssuer],
    ["signer workflow", certificate.buildSignerURI, contract.signerUri],
    ["signer identity", certificate.subjectAlternativeName, contract.signerUri],
    ["build config", certificate.buildConfigURI, contract.signerUri],
    ["workflow repository", certificate.githubWorkflowRepository, contract.repository],
    ["source repository", certificate.sourceRepositoryURI, contract.repositoryUri],
    ["source repository id", certificate.sourceRepositoryIdentifier, contract.repositoryId],
    ["source owner id", certificate.sourceRepositoryOwnerIdentifier, contract.repositoryOwnerId],
    ["source ref", certificate.sourceRepositoryRef, contract.sourceRef],
    ["workflow ref", certificate.githubWorkflowRef, contract.sourceRef],
    ["source commit", certificate.sourceRepositoryDigest, expected.sourceSha],
    ["workflow commit", certificate.githubWorkflowSHA, expected.sourceSha],
    ["build trigger", certificate.buildTrigger, contract.trigger],
    ["workflow trigger", certificate.githubWorkflowTrigger, contract.trigger],
    ["runner", certificate.runnerEnvironment, "github-hosted"],
    ["predicate type", statement.predicateType, contract.predicateType],
  ];
  for (const [label, actual, wanted] of checks) {
    if (actual !== wanted) {
      refuse(`attestation ${label} is ${string(actual) || "missing"}, expected ${wanted}`);
    }
  }
  const hex = expected.digest.slice("sha256:".length);
  const subjects = Array.isArray(statement.subject) ? statement.subject : [];
  const covered = subjects.some(
    (subject) =>
      (subject as { name?: unknown })?.name === expected.repository &&
      (subject as { digest?: { sha256?: unknown } })?.digest?.sha256 === hex,
  );
  if (!covered) refuse(`attestation does not name ${expected.repository}@${expected.digest}`);
  const runInvocationUri = string(certificate.runInvocationURI);
  if (!runInvocationUri.startsWith(`${contract.repositoryUri}/actions/runs/`)) {
    refuse("attestation has no run of this repository");
  }
  const bundle = entry?.attestation?.bundle;
  if (bundle === undefined || bundle === null) refuse("attestation has no bundle");
  return {
    runInvocationUri,
    signerUri: contract.signerUri,
    signerDigest: string(certificate.buildSignerDigest),
    sourceDigest: expected.sourceSha,
    sourceRef: contract.sourceRef,
    trigger: contract.trigger,
    bundleSha256: createHash("sha256").update(JSON.stringify(bundle)).digest("hex"),
    bundle,
  };
}

export async function verifyMainAttestation(
  expected: { repository: string; digest: string; sourceSha: string },
  run: Run,
): Promise<VerifiedAttestation> {
  const contract = MAIN_IMAGE_REUSE_CONTRACT;
  const result = await run([
    "gh",
    "attestation",
    "verify",
    `oci://${expected.repository}@${expected.digest}`,
    "--repo",
    contract.repository,
    "--signer-workflow",
    contract.signerWorkflow,
    "--source-ref",
    contract.sourceRef,
    "--source-digest",
    expected.sourceSha,
    "--cert-oidc-issuer",
    contract.oidcIssuer,
    "--predicate-type",
    contract.predicateType,
    "--deny-self-hosted-runners",
    "--format",
    "json",
  ]);
  if (result.timedOut) refuse("attestation verification timed out");
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().split(/\r?\n/).at(-1) || `exit ${result.exitCode}`;
    refuse(`no attestation from ci.yml on main at the source SHA (${detail})`);
  }
  let results: unknown;
  try {
    results = JSON.parse(result.stdout);
  } catch {
    refuse("attestation verification returned invalid JSON");
  }
  if (!Array.isArray(results) || results.length === 0)
    refuse("attestation verification returned nothing");
  // gh verified every returned result; one that also passes these checks binds the image.
  let lastReason = "no attestation matched";
  for (const entry of results) {
    try {
      return checkVerifiedResult(entry, expected);
    } catch (error) {
      if (!(error instanceof NotReusable)) throw error;
      lastReason = error.message;
    }
  }
  refuse(lastReason);
}

export async function planMainImageReuse(options: {
  sourceSha: string;
  ociPrefix: string;
  workflows: { sourceCi: string; candidate: string };
  run: Run;
}): Promise<ReusePlan> {
  const plan: ReusePlan = { reused: {}, rebuilt: {} };
  const everyRole = (reason: string): ReusePlan => {
    for (const role of REUSABLE_ROLES) plan.rebuilt[role] = reason;
    return plan;
  };
  if (!shaPattern.test(options.sourceSha)) return everyRole("source SHA is not an exact commit");
  if (options.ociPrefix !== MAIN_IMAGE_REUSE_CONTRACT.registryPrefix) {
    return everyRole(
      `release registry ${options.ociPrefix || "(unset)"} is not the canary registry ${MAIN_IMAGE_REUSE_CONTRACT.registryPrefix}`,
    );
  }
  for (const role of REUSABLE_ROLES) {
    const repository = imageRepository(role);
    const tag = canaryTag(options.sourceSha);
    try {
      const recipe = sameBuildRecipe(options.workflows, role);
      const index = await inspectCanaryIndex(`${repository}:${tag}`, options.run);
      if (!samePlatforms(index.platforms, MAIN_IMAGE_REUSE_CONTRACT.roles[role])) {
        refuse(
          `canary platforms ${index.platforms.join(",") || "(none)"} differ from ${MAIN_IMAGE_REUSE_CONTRACT.roles[role].join(",")}`,
        );
      }
      // Verify the digest, never the movable tag.
      const attestation = await verifyMainAttestation(
        { repository, digest: index.digest, sourceSha: options.sourceSha },
        options.run,
      );
      plan.reused[role] = {
        repository,
        digest: index.digest,
        canaryTag: tag,
        platforms: index.platforms,
        buildRecipe: recipe,
        attestation,
      };
    } catch (error) {
      plan.rebuilt[role] =
        error instanceof NotReusable
          ? error.message
          : `unexpected error: ${(error as Error).message}`;
    }
  }
  return plan;
}

/** The promotion record published with the candidate and attested by its run. */
export function promotionRecord(sourceSha: string, plan: ReusePlan) {
  return {
    schemaVersion: 2,
    kind: "main-ci-promotion",
    sourceSha,
    signerWorkflow: MAIN_IMAGE_REUSE_CONTRACT.signerUri,
    images: plan.reused,
    rebuilt: plan.rebuilt,
  };
}

export function stepOutputs(plan: ReusePlan): string {
  return Object.entries(plan.reused)
    .map(
      ([role, image]) =>
        `${role.replaceAll("-", "_")}=true\n${role.replaceAll("-", "_")}_digest=${image.digest}\n`,
    )
    .join("");
}

export function stepSummary(sourceSha: string, plan: ReusePlan): string {
  const lines = [`### Main CI image reuse for ${sourceSha}`, ""];
  for (const [role, image] of Object.entries(plan.reused)) {
    lines.push(
      `- Reusing ${role} \`${image.digest}\` (attested by ci.yml, ${image.attestation.runInvocationUri})`,
    );
  }
  for (const [role, reason] of Object.entries(plan.rebuilt)) {
    lines.push(`- Rebuilding ${role}: ${reason}`);
  }
  return `${lines.join("\n")}\n`;
}

async function runCommand(argv: string[]): Promise<CommandResult> {
  const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 60_000); // one stalled lookup falls back alone, well within the step timeout
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timeout);
  }
}

if (import.meta.main) {
  const evidencePath = process.argv[2];
  const sourceSha = process.env.SOURCE_SHA ?? "";
  let plan: ReusePlan;
  try {
    if (!evidencePath) throw new Error("usage: plan-main-image-reuse.ts <evidence.json>");
    const workflow = (variable: string) => {
      const path = process.env[variable];
      if (!path) throw new Error(`${variable} is not set`);
      return readFileSync(path, "utf8");
    };
    plan = await planMainImageReuse({
      sourceSha,
      ociPrefix: process.env.OPENGENI_RELEASE_OCI_PREFIX ?? "",
      workflows: {
        sourceCi: workflow("SOURCE_CI_WORKFLOW"),
        candidate: workflow("CANDIDATE_WORKFLOW"),
      },
      run: runCommand,
    });
  } catch (error) {
    plan = { reused: {}, rebuilt: {} };
    for (const role of REUSABLE_ROLES)
      plan.rebuilt[role] = `planning failed: ${(error as Error).message}`;
  }
  if (evidencePath && Object.keys(plan.reused).length > 0) {
    try {
      writeFileSync(evidencePath, `${JSON.stringify(promotionRecord(sourceSha, plan), null, 2)}\n`);
    } catch (error) {
      // Without its promotion record nothing is reused.
      for (const role of Object.keys(plan.reused) as ReusableRole[]) {
        plan.rebuilt[role] = `promotion record not written: ${(error as Error).message}`;
      }
      plan.reused = {};
    }
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, stepOutputs(plan));
  const summary = stepSummary(sourceSha, plan);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  process.stdout.write(summary);
}
