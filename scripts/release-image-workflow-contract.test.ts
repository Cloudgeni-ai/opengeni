import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { excludedWorkspaceDirectories } from "./publishable-workspaces";
import { DEPLOYED_RELEASE_IMAGE_ROLES, RELEASE_IMAGE_ROLES } from "./release-candidate";

const root = resolve(import.meta.dir, "..");
const exactCiSource =
  "${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}";

type WorkflowStep = {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  env?: Record<string, string>;
  run?: string;
  with?: Record<string, unknown>;
  "working-directory"?: string;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
};

type ParsedWorkflow = {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
};

async function workflow(name: string): Promise<string> {
  return readFile(resolve(root, ".github/workflows", name), "utf8");
}

async function action(name: string): Promise<string> {
  return readFile(resolve(root, ".github/actions", name, "action.yml"), "utf8");
}

async function workspaceManifestPaths(): Promise<Map<string, string>> {
  const manifests = new Map<string, string>();
  const excluded = excludedWorkspaceDirectories(root);
  for (const scope of ["apps", "examples", "packages"] as const) {
    for (const entry of await readdir(resolve(root, scope), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      // A `!dir` workspace entry keeps its own install outside the root lockfile.
      if (excluded.has(`${scope}/${entry.name}`)) continue;
      const manifestPath = `${scope}/${entry.name}/package.json`;
      // Bun's `scope/*` workspace globs skip directories without a manifest
      // (for example an example whose app lives in a subdirectory).
      if (!existsSync(resolve(root, manifestPath))) continue;
      const manifest = JSON.parse(await readFile(resolve(root, manifestPath), "utf8")) as {
        name?: string;
      };
      if (manifest.name) manifests.set(manifest.name, manifestPath);
    }
  }
  return manifests;
}

const sandboxArtifactRuntimeCopy =
  "COPY --from=artifact-runtime-builder /opt/opengeni/artifact-runtime /opt/opengeni/artifact-runtime";
const sandboxCheckovCopy = "COPY --from=checkov-runtime /opt/checkov /opt/checkov";

function keepsStableSandboxToolchainBeforeArtifactRuntime(dockerfile: string): boolean {
  const runtimeCopy = dockerfile.indexOf(sandboxArtifactRuntimeCopy);
  const runtimeDoctor = dockerfile.indexOf("opengeni-artifact-runtime doctor --json");
  const stableToolchain = [
    "releases.hashicorp.com/terraform/${TERRAFORM_VERSION}",
    'pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"',
    "https://cli.github.com/packages/githubcli-archive-keyring.gpg",
    "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}",
  ];

  // Only the headless image installs Azure CLI. Preserve its cache-ordering
  // check without requiring Azure tooling in the stock desktop image.
  if (dockerfile.includes("https://aka.ms/InstallAzureCLIDeb")) {
    stableToolchain.push("https://aka.ms/InstallAzureCLIDeb");
  }

  return (
    runtimeCopy >= 0 &&
    runtimeDoctor > runtimeCopy &&
    stableToolchain.every((marker) => {
      const tool = dockerfile.indexOf(marker);
      return tool >= 0 && tool < runtimeCopy;
    })
  );
}

function buildsSandboxCheckovOffTheSerialToolchain(dockerfile: string): boolean {
  const checkovStage = dockerfile.indexOf("FROM python:3.12-slim AS checkov-runtime");
  const finalStage = dockerfile.indexOf("\nFROM python:3.12-slim\n", checkovStage + 1);
  const checkovInstall = dockerfile.indexOf(
    'pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"',
    checkovStage,
  );
  const ttydInstall = dockerfile.indexOf(
    "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}",
    finalStage,
  );
  const checkovCopy = dockerfile.indexOf(sandboxCheckovCopy, finalStage);
  const checkovVerification = dockerfile.indexOf(
    "ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov",
    checkovCopy,
  );
  const runtimeCopy = dockerfile.indexOf(sandboxArtifactRuntimeCopy, finalStage);
  const versionProbes = dockerfile.match(/checkov --version/g)?.length ?? 0;

  return (
    checkovStage >= 0 &&
    checkovInstall > checkovStage &&
    finalStage > checkovInstall &&
    ttydInstall > finalStage &&
    checkovCopy > ttydInstall &&
    checkovVerification > checkovCopy &&
    runtimeCopy > checkovVerification &&
    versionProbes === 1
  );
}

function ghApiCommands(source: string): string[] {
  const commands: string[] = [];
  let command = "";

  for (const line of source.split("\n")) {
    const start = line.search(/\bgh api\b/);
    if (!command && start >= 0) command = line.slice(start);
    else if (command) command += `\n${line}`;

    if (command && !/\\\s*$/.test(line)) {
      commands.push(command);
      command = "";
    }
  }

  if (command) commands.push(command);
  return commands;
}

function setupBunSteps(parsed: ParsedWorkflow, jobName: string): WorkflowStep[] {
  return (parsed.jobs[jobName]?.steps ?? []).filter((step) =>
    step.uses?.startsWith("oven-sh/setup-bun@"),
  );
}

function stepIndex(parsed: ParsedWorkflow, jobName: string, name: string): number {
  const index = (parsed.jobs[jobName]?.steps ?? []).findIndex((step) => step.name === name);
  if (index < 0) throw new Error(`${jobName} is missing required step ${name}`);
  return index;
}

describe("release image workflow contract", () => {
  test("every release image loop carries exactly the release candidate roles", async () => {
    // One role list (scripts/release-candidate.ts) for every workflow that
    // builds or audits the released images. The candidate and hotfix loops
    // also carry the Modal desktop box the chart pins. Release and embedded
    // release promote exactly the roles in the receipt, so a hotfix of a
    // source that predates the app runtime promotes the rest. Staging never
    // deploys self-hosted-only roles.
    const roles = RELEASE_IMAGE_ROLES.join(" ");
    const receiptLoop = `roles="$(jq -er '.images | keys | join(" ")' evidence/release-candidate.json)"\n          for role in $roles; do`;
    const expected: Array<[string, number, string]> = [
      ["release-candidate.yml", 1, `for role in ${roles}; do`],
      ["release-candidate.yml", 2, `for role in ${roles} desktop; do`],
      ["release.yml", 3, receiptLoop],
      ["release-embedded.yml", 3, receiptLoop],
      ["verify-public-container-packages.yml", 1, `for role in ${roles}; do`],
      [
        "staging-canary-dispatch.yml",
        1,
        `for image in ${DEPLOYED_RELEASE_IMAGE_ROLES.join(" ")}; do`,
      ],
    ];
    for (const [name, count, loop] of expected) {
      const text = await workflow(name);
      expect(text.split(loop).length - 1, `${name}: ${loop}`).toBe(count);
    }
    for (const name of ["release.yml", "release-embedded.yml"]) {
      expect(await workflow(name), name).not.toContain(`for role in ${roles}; do`);
    }
    const candidate = await workflow("release-candidate.yml");
    expect(candidate).toContain(
      "api|worker|sandbox|relay|artifact-materializer|artifact-outbox-dispatcher|app-runtime|desktop) ;;",
    );
    expect(candidate).toContain(
      "for role in api worker sandbox relay artifact-materializer artifact-outbox-dispatcher app-runtime desktop; do",
    );
    for (const role of RELEASE_IMAGE_ROLES) {
      const digestVar = `${role.toUpperCase().replaceAll("-", "_")}_DIGEST`;
      // Both the anonymous pull proof and the receipt read the role's digest.
      expect(
        candidate.split(`${digestVar}: \${{ steps.${role}.outputs.digest }}`).length - 1,
        role,
      ).toBe(2);
    }
    expect(candidate).toContain('"app-runtime":$appRuntime');
    // A hotfix source that predates the app runtime builds no app runtime and
    // its receipt omits the role.
    expect(candidate.split("hashFiles('docker/app-runtime.Dockerfile') != ''").length - 1).toBe(2);
    expect(candidate).toContain(
      'if [ "$role" = app-runtime ] && [ -z "$expected" ] && [ ! -f docker/app-runtime.Dockerfile ]; then',
    );
    // Old per-commit app-runtime sha- tags never block an embedded release.
    expect(await workflow("release-embedded.yml")).toContain(
      'if [ "$role" = app-runtime ] && [ "$tag" != "$RELEASE_VERSION" ]; then',
    );
  });

  test("the CI image build wrapper forwards every input to one pinned build and one retry", async () => {
    const wrapper = Bun.YAML.parse(await action("docker-build-retry")) as {
      inputs: Record<string, unknown>;
      outputs: Record<string, { value: string }>;
      runs: {
        using: string;
        steps: Array<{
          id?: string;
          if?: string;
          uses?: string;
          "continue-on-error"?: boolean;
          with?: Record<string, string>;
        }>;
      };
    };
    expect(wrapper.runs.using).toBe("composite");
    const builds = wrapper.runs.steps.filter((step) => step.uses);
    expect(builds.map((step) => [step.id, step.uses, step.if, step["continue-on-error"]])).toEqual([
      [
        "first",
        "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
        undefined,
        true,
      ],
      [
        "retry",
        "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc",
        "${{ steps.first.outcome == 'failure' }}",
        undefined,
      ],
    ]);
    const forwarded = Object.fromEntries(
      Object.keys(wrapper.inputs).map((name) => [name, `\${{ inputs.${name} }}`]),
    );
    for (const build of builds) expect(build.with).toEqual(forwarded);
    expect(wrapper.outputs.digest?.value).toBe(
      "${{ steps.first.outcome == 'success' && steps.first.outputs.digest || steps.retry.outputs.digest }}",
    );

    // Every CI image build goes through the wrapper with inputs it declares.
    const ci = Bun.YAML.parse(
      await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8"),
    ) as { jobs: Record<string, { steps?: Array<{ uses?: string; with?: object }> }> };
    const ciBuilds = Object.values(ci.jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.uses?.includes("build-push")),
    );
    expect(ciBuilds).toEqual([]);
    const wrapped = Object.values(ci.jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.uses === "./.github/actions/docker-build-retry"),
    );
    // Nine image roles, the batch API image and the two sandbox warm builds.
    expect(wrapped).toHaveLength(12);
    for (const step of wrapped) {
      for (const name of Object.keys(step.with ?? {})) expect(wrapper.inputs).toHaveProperty(name);
    }
  });

  test("both agent bake consumers install source dependencies, derive the input identity and reuse only signed bakes", async () => {
    const [ci, candidate] = await Promise.all([
      workflow("ci.yml"),
      workflow("release-candidate.yml"),
    ]);
    const ciJobs = (Bun.YAML.parse(ci) as ParsedWorkflow).jobs;
    const candidateSteps = (Bun.YAML.parse(candidate) as ParsedWorkflow).jobs.candidate!.steps!;
    // Main CI compiles in the key-less api-agent-bake job before release
    // approval and signs in the approved api-image job; the release candidate
    // compiles and signs in one job. Both keep every build step away from the
    // key and give it to the signing step alone.
    const consumers = [
      {
        build: ciJobs["api-agent-bake"]!.steps!,
        sign: ciJobs["api-image"]!.steps!,
        checkout: "${{ github.sha }}",
        fingerprint: "inputs",
        reuseTargets: ["${{ matrix.arch }}-unknown-linux-musl"],
        installName: "Install canary interaction dependencies",
        buildTools: "scripts/install-agent-build-tools.sh zigbuild",
        signTools: "scripts/install-agent-build-tools.sh rsign",
      },
      {
        build: candidateSteps,
        sign: candidateSteps,
        checkout: "${{ inputs.source_sha }}",
        fingerprint: "agent-inputs",
        reuseTargets: ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"],
        installName: "Install source interaction dependencies",
        buildTools: "scripts/install-agent-build-tools.sh zigbuild rsign",
        signTools: "scripts/install-agent-build-tools.sh zigbuild rsign",
      },
    ];
    const keyed = (step: WorkflowStep | undefined) =>
      JSON.stringify(step ?? {}).includes("OPENGENI_AGENT_MINISIGN_KEY");
    const reusePath = (target: string) => `\${{ runner.temp }}/agent-bake-reuse/${target}`;
    const validReuse = (consumer: (typeof consumers)[number], bake: number, sign: number) => {
      const steps = consumer.build;
      const fingerprint = steps.findIndex((step) => step.id === consumer.fingerprint);
      const setup = steps.findIndex((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
      const rust = steps.findIndex((step) => /rustup toolchain install/.test(step.run ?? ""));
      const digest = `\${{ steps.${consumer.fingerprint}.outputs.digest }}`;
      const restores = steps
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => step.uses?.startsWith("actions/cache/restore@"));
      const saves = consumer.sign
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => step.uses?.startsWith("actions/cache/save@"));
      return (
        fingerprint > setup &&
        fingerprint > rust &&
        steps[fingerprint]?.run?.includes('digest="$(scripts/bake-agent.sh inputs)"') === true &&
        restores.length === consumer.reuseTargets.length &&
        consumer.reuseTargets.every((target) =>
          restores.some(
            ({ step, index }) =>
              index > fingerprint &&
              index < bake &&
              step.with?.path === reusePath(target) &&
              step.with?.key === `opengeni-agent-bake-${target}-${digest}`,
          ),
        ) &&
        // Only signed bakes are kept, under their own target and digest.
        saves.length === 2 &&
        ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"].every((target) =>
          saves.some(
            ({ step, index }) =>
              index > sign &&
              step.with?.path === reusePath(target) &&
              String(step.with?.key ?? "").startsWith(`opengeni-agent-bake-${target}-\${{ `),
          ),
        )
      );
    };
    const validConsumer = (consumer: (typeof consumers)[number]) => {
      const steps = consumer.build;
      const signSteps = consumer.sign;
      const sameJob = steps === signSteps;
      const bake = steps.findIndex((step) => step.run === "scripts/bake-agent.sh build");
      const tools = steps.findIndex((step) => step.run === consumer.buildTools);
      const signTools = signSteps.findIndex((step) => step.run === consumer.signTools);
      const sign = signSteps.findIndex((step) => step.run === "scripts/bake-agent.sh sign");
      const install = steps.findIndex((step) => step.name === consumer.installName);
      const setup = steps.findLastIndex(
        (step, index) => index < bake && step.uses?.startsWith("oven-sh/setup-bun@"),
      );
      const checkout = steps.findIndex(
        (step) =>
          step.uses?.startsWith("actions/checkout@") && step.with?.ref === consumer.checkout,
      );
      const allSteps = sameJob ? steps : [...steps, ...signSteps];
      return (
        checkout >= 0 &&
        setup > checkout &&
        steps[setup]?.with?.["bun-version-file"] === ".bun-version" &&
        install > setup &&
        bake > install &&
        steps[install]?.run === "bun install --frozen-lockfile" &&
        [undefined, "."].includes(steps[install]?.["working-directory"]) &&
        steps[install]?.if === steps[bake]?.if &&
        steps[setup]?.if === steps[bake]?.if &&
        // The bake's identity is its input digest, which the bake derives
        // itself; an earlier signed bake of the same digest is offered for
        // reuse, and each newly signed bake is kept for the next.
        steps[bake]?.env?.OPENGENI_RUNTIME_BUILD_ID === undefined &&
        steps[bake]?.env?.OGE_BAKE_REUSE_DIR === "${{ runner.temp }}/agent-bake-reuse" &&
        validReuse(consumer, bake, sign) &&
        // Pinned tools install and the build runs before, and without, the
        // signing key; the signing step alone receives it.
        tools > install &&
        bake > tools &&
        steps[tools]?.if === steps[bake]?.if &&
        (sameJob
          ? sign > bake && signSteps[sign]?.if === steps[bake]?.if
          : // A separate build job never signs, and the signing job never
            // compiles agent code or installs its build tools.
            sign >= 0 &&
            !steps.some((step) => step.run === "scripts/bake-agent.sh sign") &&
            !signSteps.some(
              (step) =>
                step.run === "scripts/bake-agent.sh build" ||
                /\b(?:bun install|zigbuild)\b/.test(step.run ?? ""),
            )) &&
        signTools >= 0 &&
        signTools < sign &&
        signSteps[signTools]?.if === signSteps[sign]?.if &&
        signSteps[sign]?.env?.OPENGENI_AGENT_MINISIGN_KEY ===
          "${{ secrets.OPENGENI_AGENT_MINISIGN_KEY }}" &&
        Object.keys(signSteps[sign]?.env ?? {}).length === 1 &&
        allSteps.filter(keyed).length === 1
      );
    };
    for (const consumer of consumers) {
      expect(validConsumer(consumer)).toBe(true);
      for (const mutate of [
        ({ build: steps }: (typeof consumers)[number]) => {
          const install = steps.find((step) => step.name === consumer.installName)!;
          install.run = "bun install";
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const install = steps.find((step) => step.name === consumer.installName)!;
          install["working-directory"] = ".release/controller";
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const install = steps.findIndex((step) => step.name === consumer.installName);
          steps.push(...steps.splice(install, 1));
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const bake = steps.find((step) => step.run === "scripts/bake-agent.sh build")!;
          bake.env!.OPENGENI_RUNTIME_BUILD_ID = "${{ github.sha }}";
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          // Offered only after the bake, a restored bake could never be reused.
          const restore = steps.findIndex((step) =>
            step.uses?.startsWith("actions/cache/restore@"),
          );
          steps.push(...steps.splice(restore, 1));
        },
        ({ sign: steps }: (typeof consumers)[number]) => {
          // Kept before signing, an unsigned bake would be offered.
          const save = steps.findIndex((step) => step.uses?.startsWith("actions/cache/save@"));
          const sign = steps.findIndex((step) => step.run === "scripts/bake-agent.sh sign");
          steps.splice(sign, 0, ...steps.splice(save, 1));
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const restore = steps.find((step) => step.uses?.startsWith("actions/cache/restore@"))!;
          restore.with!.key = "opengeni-agent-bake-x86_64-unknown-linux-musl-${{ github.sha }}";
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const bake = steps.find((step) => step.run === "scripts/bake-agent.sh build")!;
          bake.env!.OPENGENI_AGENT_MINISIGN_KEY = "${{ secrets.OPENGENI_AGENT_MINISIGN_KEY }}";
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const tools = steps.find((step) => step.run === consumer.buildTools)!;
          tools.env = { OPENGENI_AGENT_MINISIGN_KEY: "${{ secrets.OPENGENI_AGENT_MINISIGN_KEY }}" };
        },
        ({ sign: steps }: (typeof consumers)[number]) => {
          const tools = steps.find((step) => step.run === consumer.signTools)!;
          tools.env = { OPENGENI_AGENT_MINISIGN_KEY: "${{ secrets.OPENGENI_AGENT_MINISIGN_KEY }}" };
        },
        ({ build, sign: signSteps }: (typeof consumers)[number]) => {
          // Signing before the build (one job) or inside the build job.
          const sign = signSteps.findIndex((step) => step.run === "scripts/bake-agent.sh sign");
          const [moved] = signSteps.splice(sign, 1);
          const bake = build.findIndex((step) => step.run === "scripts/bake-agent.sh build");
          build.splice(bake, 0, moved!);
        },
        ({ build: steps }: (typeof consumers)[number]) => {
          const tools = steps.findIndex((step) => step.run === consumer.buildTools);
          steps.splice(tools, 1);
        },
        ({ sign: steps }: (typeof consumers)[number]) => {
          const tools = steps.findIndex((step) => step.run === consumer.signTools);
          steps.splice(tools, 1);
        },
        ({ sign: steps }: (typeof consumers)[number]) => {
          const sign = steps.findIndex((step) => step.run === "scripts/bake-agent.sh sign");
          const tools = steps.findIndex((step) => step.run === consumer.signTools);
          steps.splice(tools, 0, ...steps.splice(sign, 1));
        },
      ]) {
        const invalid = structuredClone(consumer);
        mutate(invalid);
        expect(validConsumer(invalid)).toBe(false);
      }
    }
    // The signing job of main CI never compiles agent code itself.
    const compilingSigner = structuredClone(consumers[0]!);
    compilingSigner.sign.splice(1, 0, { run: "scripts/bake-agent.sh build" });
    expect(validConsumer(compilingSigner)).toBe(false);
    const sourceIdentity = structuredClone(consumers[1]!);
    sourceIdentity.build.find(
      (step) => step.run === "scripts/bake-agent.sh build",
    )!.env!.OPENGENI_RUNTIME_BUILD_ID = "${{ inputs.source_sha }}";
    expect(validConsumer(sourceIdentity)).toBe(false);
  });

  test("runs controller and source phases with their owner-specific Bun pins", async () => {
    const [candidate, acceptance, release, embedded] = await Promise.all([
      workflow("release-candidate.yml"),
      workflow("release-acceptance.yml"),
      workflow("release.yml"),
      workflow("release-embedded.yml"),
    ]);
    const parsed = {
      candidate: Bun.YAML.parse(candidate) as ParsedWorkflow,
      acceptance: Bun.YAML.parse(acceptance) as ParsedWorkflow,
      release: Bun.YAML.parse(release) as ParsedWorkflow,
      embedded: Bun.YAML.parse(embedded) as ParsedWorkflow,
    };
    const source = ".bun-version";
    const controller = ".release/controller/.bun-version";
    const summaries = (steps: WorkflowStep[]) =>
      steps.map((step) => ({
        name: step.name,
        if: step.if,
        versionFile: step.with?.["bun-version-file"],
      }));

    expect(summaries(setupBunSteps(parsed.candidate, "candidate"))).toEqual([
      { name: "Set up controller Bun", if: undefined, versionFile: controller },
      { name: "Set up source Bun", if: undefined, versionFile: source },
      { name: "Set up restored controller Bun", if: undefined, versionFile: controller },
    ]);
    expect(summaries(setupBunSteps(parsed.acceptance, "acceptance"))).toEqual([
      { name: "Set up controller Bun", if: undefined, versionFile: controller },
    ]);
    expect(summaries(setupBunSteps(parsed.release, "publish"))).toEqual([
      {
        name: "Set up controller Bun for provenance verification",
        if: undefined,
        versionFile: controller,
      },
      {
        name: "Set up source Bun for package verification",
        if: undefined,
        versionFile: source,
      },
      {
        name: "Set up restored controller Bun after source verification",
        if: undefined,
        versionFile: controller,
      },
      {
        name: "Set up source Bun for package publication",
        if: "steps.package-plan.outputs.needs_publish == 'true'",
        versionFile: source,
      },
      {
        name: "Set up restored controller Bun after source publication",
        if: undefined,
        versionFile: controller,
      },
    ]);
    expect(summaries(setupBunSteps(parsed.release, "images"))).toEqual([
      {
        name: "Set up controller Bun for release evidence",
        if: undefined,
        versionFile: controller,
      },
    ]);
    expect(summaries(setupBunSteps(parsed.embedded, "source-verification"))).toEqual([
      { name: "Set up controller Bun", if: undefined, versionFile: controller },
      { name: "Set up source Bun", if: undefined, versionFile: source },
      { name: "Set up restored controller Bun", if: undefined, versionFile: controller },
    ]);
    expect(summaries(setupBunSteps(parsed.embedded, "release"))).toEqual([
      { name: "Set up controller Bun", if: undefined, versionFile: controller },
      {
        name: "Set up source Bun for package preparation",
        if: undefined,
        versionFile: source,
      },
      {
        name: "Set up restored controller Bun after package preparation",
        if: undefined,
        versionFile: controller,
      },
      {
        name: "Set up source Bun for package publication",
        if: "steps.package-plan.outputs.needs_publish == 'true'",
        versionFile: source,
      },
      {
        name: "Set up restored controller Bun after source publication",
        if: undefined,
        versionFile: controller,
      },
    ]);

    expect(stepIndex(parsed.candidate, "candidate", "Set up source Bun")).toBeLessThan(
      stepIndex(parsed.candidate, "candidate", "Install the Rust toolchain"),
    );
    expect(
      stepIndex(parsed.candidate, "candidate", "Refuse occupied run-scoped candidate tags"),
    ).toBeLessThan(stepIndex(parsed.candidate, "candidate", "Set up source Bun"));
    expect(
      stepIndex(
        parsed.candidate,
        "candidate",
        "Restore the exact controller after source execution",
      ),
    ).toBeLessThan(stepIndex(parsed.candidate, "candidate", "Set up restored controller Bun"));
    expect(
      stepIndex(parsed.release, "publish", "Set up source Bun for package verification"),
    ).toBeLessThan(stepIndex(parsed.release, "publish", "Install admitted source dependencies"));
    expect(
      stepIndex(parsed.release, "publish", "Download and validate the complete acceptance bundle"),
    ).toBeLessThan(
      stepIndex(parsed.release, "publish", "Set up source Bun for package verification"),
    );
    expect(
      stepIndex(parsed.release, "publish", "Restore the controller after source verification"),
    ).toBeLessThan(
      stepIndex(
        parsed.release,
        "publish",
        "Set up restored controller Bun after source verification",
      ),
    );
    expect(
      stepIndex(parsed.release, "publish", "Set up source Bun for package publication"),
    ).toBeLessThan(stepIndex(parsed.release, "publish", "Publish evidence-bound packages"));
    expect(stepIndex(parsed.release, "publish", "Plan exact package publication")).toBeLessThan(
      stepIndex(parsed.release, "publish", "Set up source Bun for package publication"),
    );
    expect(
      stepIndex(parsed.release, "publish", "Restore the controller after source publication"),
    ).toBeLessThan(
      stepIndex(
        parsed.release,
        "publish",
        "Set up restored controller Bun after source publication",
      ),
    );
    expect(stepIndex(parsed.embedded, "source-verification", "Set up source Bun")).toBeLessThan(
      stepIndex(parsed.embedded, "source-verification", "Install admitted source dependencies"),
    );
    expect(
      stepIndex(
        parsed.embedded,
        "source-verification",
        "Download and validate the admitted candidate receipt",
      ),
    ).toBeLessThan(stepIndex(parsed.embedded, "source-verification", "Set up source Bun"));
    expect(
      stepIndex(
        parsed.embedded,
        "source-verification",
        "Restore the controller after source verification",
      ),
    ).toBeLessThan(
      stepIndex(parsed.embedded, "source-verification", "Set up restored controller Bun"),
    );
    expect(
      stepIndex(parsed.embedded, "release", "Set up source Bun for package preparation"),
    ).toBeLessThan(
      stepIndex(parsed.embedded, "release", "Prepare admitted package bytes for publication"),
    );
    expect(
      stepIndex(parsed.embedded, "release", "Download and validate immutable candidate"),
    ).toBeLessThan(
      stepIndex(parsed.embedded, "release", "Set up source Bun for package preparation"),
    );
    expect(
      stepIndex(parsed.embedded, "release", "Restore the controller after package preparation"),
    ).toBeLessThan(
      stepIndex(
        parsed.embedded,
        "release",
        "Set up restored controller Bun after package preparation",
      ),
    );
    expect(
      stepIndex(parsed.embedded, "release", "Set up source Bun for package publication"),
    ).toBeLessThan(stepIndex(parsed.embedded, "release", "Publish source-bound packages"));
    expect(stepIndex(parsed.embedded, "release", "Plan exact package publication")).toBeLessThan(
      stepIndex(parsed.embedded, "release", "Set up source Bun for package publication"),
    );
    expect(
      stepIndex(parsed.embedded, "release", "Restore the controller after source publication"),
    ).toBeLessThan(
      stepIndex(
        parsed.embedded,
        "release",
        "Set up restored controller Bun after source publication",
      ),
    );
  });

  test("stages Bun dependency patches before the workload image frozen install", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    const patchCopy = dockerfile.indexOf("COPY patches patches");
    const frozenInstall = dockerfile.indexOf(
      "RUN timeout --kill-after=10 180 bun install --frozen-lockfile",
    );

    expect(patchCopy).toBeGreaterThan(-1);
    expect(frozenInstall).toBeGreaterThan(patchCopy);
  });

  test("stages every workspace manifest and its dependency closure before frozen install", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    const installPrefix = dockerfile.slice(
      0,
      dockerfile.indexOf("RUN timeout --kill-after=10 180 bun install --frozen-lockfile"),
    );
    const stagedPaths = new Set([
      "package.json",
      ...Array.from(
        installPrefix.matchAll(/^COPY (\S+\/package\.json) \S+\/package\.json$/gmu),
        (match) => match[1]!,
      ),
    ]);
    const workspaces = await workspaceManifestPaths();

    expect([...stagedPaths].sort()).toEqual(["package.json", ...workspaces.values()].sort());

    for (const manifestPath of stagedPaths) {
      const manifest = JSON.parse(await readFile(resolve(root, manifestPath), "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const dependencies = {
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.optionalDependencies,
      };
      for (const [name, range] of Object.entries(dependencies)) {
        if (!range.startsWith("workspace:")) continue;
        const dependencyManifest = workspaces.get(name);
        expect(
          dependencyManifest,
          `${manifestPath} references unknown workspace ${name}`,
        ).toBeDefined();
        expect(stagedPaths, `${manifestPath} requires unstaged ${dependencyManifest}`).toContain(
          dependencyManifest!,
        );
      }
    }
  });

  test.each(["docker/sandbox.Dockerfile", "docker/desktop.Dockerfile"])(
    "%s source stage installs from staged manifests before copying the tree",
    async (path) => {
      const [dockerfile, workload] = await Promise.all([
        readFile(resolve(root, path), "utf8"),
        readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8"),
      ]);
      const manifestStart = dockerfile.indexOf("AS workspace-manifests");
      const stageStart = dockerfile.indexOf("\nFROM ", manifestStart);
      const manifests = dockerfile.slice(manifestStart, stageStart);
      const stageEnd = dockerfile.indexOf("\nFROM ", stageStart + 1);
      const stage = dockerfile.slice(stageStart, stageEnd);
      const frozenInstall = stage.indexOf("bun install --frozen-lockfile");
      const treeCopy = stage.indexOf("COPY . .");

      expect(manifestStart).toBeGreaterThan(-1);
      expect(manifests).toContain("COPY patches patches");
      expect(manifests).not.toContain("COPY . .");
      expect(stage).toStartWith("\nFROM workspace-manifests AS browserd-source-build\n");
      expect(frozenInstall).toBeGreaterThan(-1);
      expect(treeCopy).toBeGreaterThan(frozenInstall);
      const installRun = stage.lastIndexOf("\nRUN ", frozenInstall);
      expect(installRun).toBeGreaterThan(-1);
      expect(stage.slice(installRun, frozenInstall)).toContain("--mount=type=cache,");

      const staged = (source: string, end: number) =>
        Array.from(
          source.slice(0, end).matchAll(/^COPY (\S+\/package\.json) \S+\/package\.json$/gmu),
          (match) => match[1]!,
        ).sort();
      const sandboxStaged = staged(manifests, manifests.length);
      const workloadStaged = staged(
        workload,
        workload.indexOf("RUN timeout --kill-after=10 180 bun install --frozen-lockfile"),
      );
      expect(sandboxStaged).toEqual(workloadStaged);
      expect(sandboxStaged).toEqual([...(await workspaceManifestPaths()).values()].sort());
    },
  );

  test.each(["docker/sandbox.Dockerfile", "docker/desktop.Dockerfile"])(
    "%s copies and doctors the native artifact runtime after the stable toolchain",
    async (path) => {
      const dockerfile = await readFile(resolve(root, path), "utf8");
      expect(keepsStableSandboxToolchainBeforeArtifactRuntime(dockerfile)).toBe(true);
    },
  );

  test("keeps stable sandbox tools cacheable across exact runtime revisions", async () => {
    const dockerfile = await readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8");

    expect(keepsStableSandboxToolchainBeforeArtifactRuntime(dockerfile)).toBe(true);

    const runtimeBlockStart = dockerfile.indexOf("# Exact native document");
    const runtimeBlockEnd = dockerfile.indexOf("ENV HOME=/workspace", runtimeBlockStart);
    const runtimeBlock = dockerfile.slice(runtimeBlockStart, runtimeBlockEnd);
    const withoutRuntimeBlock =
      dockerfile.slice(0, runtimeBlockStart) + dockerfile.slice(runtimeBlockEnd);
    const terraformLayer = withoutRuntimeBlock.indexOf(
      'RUN set -eux; \\\n    arch="${TARGETARCH:-$(dpkg --print-architecture)}"; \\\n    case "${arch}" in \\\n      amd64) terraform_arch=',
    );
    const previousOrdering =
      withoutRuntimeBlock.slice(0, terraformLayer) +
      runtimeBlock +
      withoutRuntimeBlock.slice(terraformLayer);

    expect(runtimeBlockStart).toBeGreaterThan(-1);
    expect(runtimeBlockEnd).toBeGreaterThan(runtimeBlockStart);
    expect(terraformLayer).toBeGreaterThan(-1);
    expect(keepsStableSandboxToolchainBeforeArtifactRuntime(previousOrdering)).toBe(false);
  });

  test("retries the Azure CLI bootstrap in the headless sandbox image", async () => {
    const dockerfile = await readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8");
    expect(dockerfile).toContain(
      "curl --retry 5 --retry-all-errors --retry-delay 2 -fsSL https://aka.ms/InstallAzureCLIDeb",
    );
    const azureLayer = dockerfile.slice(dockerfile.indexOf("InstallAzureCLIDeb"));
    expect(azureLayer.slice(0, azureLayer.search(/\n\n/u))).toContain(
      "rm -rf /var/lib/apt/lists/*",
    );
    expect(dockerfile).toContain("ARG AZURE_DEVOPS_EXTENSION_VERSION=1.0.6");
    expect(dockerfile).toContain(
      'az extension add --name azure-devops --version "$AZURE_DEVOPS_EXTENSION_VERSION"',
    );
    expect(dockerfile).not.toContain("az extension add --name azure-devops; \\");
  });

  test("desktop excludes Azure tooling while retaining browser and document tools", async () => {
    const dockerfile = await readFile(resolve(root, "docker/desktop.Dockerfile"), "utf8");
    for (const marker of [
      "InstallAzureCLIDeb",
      "azure-cli",
      "azure-devops",
      "AZURE_DEVOPS_EXTENSION_VERSION",
      "AZURE_EXTENSION_DIR",
      "/opt/az",
    ]) {
      expect(dockerfile).not.toContain(marker);
    }
    expect(dockerfile).toContain("xdotool scrot ffmpeg");
    expect(dockerfile).toContain("COPY --from=anydoc-runtime-builder /out /opt/opengeni/anydoc");
    expect(dockerfile).toContain('test "$(anydoc --version)" = 0.1.8');
    expect(dockerfile).toContain("COPY --from=browserd-build /out/opengeni-browserd");
    expect(dockerfile).not.toContain("agent-browser");
    expect(dockerfile).toContain("ARG OPENGENI_BROWSER_BIN_AMD64=/opt/google/chrome/google-chrome");
  });

  test("builds Checkov outside the serial sandbox toolchain", async () => {
    const dockerfile = await readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8");

    expect(buildsSandboxCheckovOffTheSerialToolchain(dockerfile)).toBe(true);

    const checkovFinalizationStart = dockerfile.indexOf(sandboxCheckovCopy);
    const checkovFinalizationEnd = dockerfile.indexOf(
      "# Exact native document",
      checkovFinalizationStart,
    );
    const serialCheckov = dockerfile
      .replace(
        "FROM python:3.12-slim AS checkov-runtime",
        "FROM python:3.12-slim AS unused-checkov",
      )
      .replace(
        dockerfile.slice(checkovFinalizationStart, checkovFinalizationEnd),
        'RUN set -eux; \\\n    pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"; \\\n    checkov --version\n\n',
      );

    expect(checkovFinalizationStart).toBeGreaterThan(-1);
    expect(checkovFinalizationEnd).toBeGreaterThan(checkovFinalizationStart);
    expect(buildsSandboxCheckovOffTheSerialToolchain(serialCheckov)).toBe(false);

    const duplicateBuilderProbe = dockerfile.replace(
      '/opt/checkov/bin/pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"',
      '/opt/checkov/bin/pip install --no-cache-dir "checkov==${CHECKOV_VERSION}"; \\\n+    /opt/checkov/bin/checkov --version',
    );
    expect(buildsSandboxCheckovOffTheSerialToolchain(duplicateBuilderProbe)).toBe(false);
  });

  test("dedicated artifact sidecars run self-contained production bundles", async () => {
    const [dockerfile, builder] = await Promise.all([
      readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8"),
      readFile(resolve(root, "scripts/build-runtime-processes.ts"), "utf8"),
    ]);

    for (const target of ["artifact-materializer", "artifact-outbox"]) {
      expect(builder).toContain(`"${target}"`);
      expect(dockerfile).toContain(`RUN bun scripts/build-runtime-processes.ts ${target}`);
    }
    expect(builder).toContain("splitting: false");
    expect(dockerfile).toContain(
      'CMD ["bun", "apps/worker/dist/process/artifact-materializer/artifact-materializer-entry.js"]',
    );
    expect(dockerfile).toContain(
      'CMD ["bun", "apps/worker/dist/process/artifact-outbox/artifact-outbox-entry.js"]',
    );
    expect(dockerfile).not.toContain('"start:artifact-materializer"');
    expect(dockerfile).not.toContain('"start:artifact-outbox"');
  });

  test("coalesces mutable Version-PR work without cancelling immutable publication", async () => {
    const [release, ci] = await Promise.all([workflow("release.yml"), workflow("ci.yml")]);
    const versionProjection = release.slice(
      release.indexOf("\n  version:\n"),
      release.indexOf("\n  publish:\n"),
    );

    expect(release).toContain(
      "github.event_name == 'push' && 'release-version-latest-main' || format('release-publish-{0}', inputs.source_sha)",
    );
    expect(release).toContain("cancel-in-progress: ${{ github.event_name == 'push' }}");
    expect(ci).toContain("format('ci-{0}-{1}', github.run_id, github.run_attempt)");
    expect(ci).toContain(
      "cancel-in-progress: ${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}",
    );
    expect(ci).not.toContain(
      "format('ci-automation-{0}-{1}', inputs.automation_pr_number, inputs.automation_head_sha)",
    );
    for (const duplicatedGate of [
      "scripts/ci/run-typecheck-plan.ts",
      "scripts/ci/run-build-plan.ts",
      "bun scripts/publish-closure-guard.ts",
      "bun run test:runtime-embedding-consumer",
      "bun run test:ogtool-package",
    ]) {
      expect(versionProjection).not.toContain(duplicatedGate);
      expect(ci).toContain(duplicatedGate);
    }
  });

  test("downloads artifact ZIPs through portable gh api stdout redirection", async () => {
    const workflows = await Promise.all(
      ["release-acceptance.yml", "release.yml", "release-embedded.yml"].map(workflow),
    );
    const commands = workflows.flatMap(ghApiCommands);
    expect(commands.filter((command) => command.includes("--output"))).toHaveLength(0);
    const artifactDownloads = commands.filter(
      (command) => command.includes("/actions/artifacts/") && command.includes("/zip"),
    );

    expect(artifactDownloads).toHaveLength(7);
    for (const command of artifactDownloads) {
      expect(command).toMatch(/\/zip["']?\s*\\?\s*(?:\n\s*)?>\s*[^\s]+/);
    }
  });

  test("candidate builds every image under a fresh attempt tag and freezes a full-SHA receipt", async () => {
    const [candidate, admissionWorkflow] = await Promise.all([
      workflow("release-candidate.yml"),
      workflow("release-source-admission.yml"),
    ]);
    const parsed = Bun.YAML.parse(candidate) as {
      on: {
        workflow_dispatch: {
          inputs: Record<string, { required?: boolean; default?: unknown }>;
        };
      };
      jobs: Record<
        string,
        {
          needs?: string | string[];
          permissions?: Record<string, string>;
          uses?: string;
          with?: Record<string, unknown>;
          steps?: Array<{
            name?: string;
            run?: string;
            uses?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };
    const admissionParsed = Bun.YAML.parse(admissionWorkflow) as {
      on: {
        workflow_call: { inputs: Record<string, { required?: boolean; default?: unknown }> };
      };
      permissions: Record<string, string>;
      jobs: Record<
        string,
        {
          permissions?: Record<string, string>;
          steps?: Array<{
            name?: string;
            if?: string;
            run?: string;
            uses?: string;
            env?: Record<string, string>;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };

    expect(candidate).not.toContain("expected_packages:");
    const dockerignore = await readFile(resolve(root, ".dockerignore"), "utf8");
    expect(dockerignore.split(/\r?\n/u)).toContain(".release/controller");
    expect(candidate).not.toContain("OPENGENI_EXPECTED_PACKAGES");
    expect(candidate).toContain('OPENGENI_RELEASE_PACKAGE_DERIVE_EXPECTED: "true"');
    for (const identity of [
      "target: api",
      "target: worker",
      "target: web",
      "target: artifact-materializer",
      "target: artifact-outbox-dispatcher",
      "file: docker/sandbox.Dockerfile",
      "file: agent/crates/opengeni-relay/Dockerfile",
      "file: docker/app-runtime.Dockerfile",
    ]) {
      expect(candidate).toContain(identity);
    }
    expect(candidate).toContain("docker/setup-qemu-action@");
    expect(candidate.match(/platforms: linux\/amd64,linux\/arm64/g)).toHaveLength(8);
    // The eight BOM roles plus the amd64 Modal desktop box the chart pins.
    expect(
      candidate.match(/org\.opencontainers\.image\.revision=\$\{\{ inputs\.source_sha \}\}/g),
    ).toHaveLength(9);
    expect(
      candidate.match(
        /org\.opencontainers\.image\.source=https:\/\/github\.com\/\$\{\{ github\.repository \}\}/g,
      ),
    ).toHaveLength(9);
    expect(candidate).toContain(
      "candidate-${SOURCE_SHA}-run-${GITHUB_RUN_ID}-attempt-${GITHUB_RUN_ATTEMPT}",
    );
    expect(candidate).toContain("opengeni-candidate-${SOURCE_SHA}");
    expect(candidate).toContain("evidence/release-candidate.json");
    expect(candidate).toContain("cmp evidence/release-candidate.json");
    const anonymousGate = candidate.indexOf("Verify candidate images support anonymous pull");
    const receiptWrite = candidate.indexOf("Write immutable candidate receipt");
    const receiptPublish = candidate.indexOf("Publish immutable source-SHA candidate receipt");
    expect(anonymousGate).toBeGreaterThan(-1);
    expect(anonymousGate).toBeLessThan(receiptWrite);
    expect(anonymousGate).toBeLessThan(receiptPublish);
    expect(candidate.slice(anonymousGate, receiptWrite)).toContain('docker logout "$REGISTRY"');
    expect(candidate.slice(anonymousGate, receiptWrite)).toContain(
      "docker buildx imagetools inspect",
    );
    const occupiedTagGate = candidate.indexOf("Refuse occupied run-scoped candidate tags");
    const firstSourceExecution = candidate.indexOf("Install the Rust toolchain");
    const controllerRestore = candidate.indexOf(
      "Restore the exact controller after source execution",
    );
    const chartPackaging = candidate.indexOf(
      "Package the deterministic immutable Helm chart candidate",
    );
    expect(occupiedTagGate).toBeGreaterThan(-1);
    expect(occupiedTagGate).toBeLessThan(firstSourceExecution);
    expect(candidate).not.toContain("exists=false");
    expect(candidate).not.toContain("if: steps.existing-");
    expect(controllerRestore).toBeGreaterThan(anonymousGate);
    expect(controllerRestore).toBeLessThan(chartPackaging);
    expect(candidate).toContain("bun scripts/package-release-chart.ts");
    expect(candidate).toContain(
      'bun scripts/release-version.ts "$GITHUB_WORKSPACE/deploy/helm/opengeni/Chart.yaml"',
    );
    expect(candidate).not.toContain('map(select(.name == "@opengeni/sdk"))');
    expect(candidate).toContain("Refuse an occupied product release version");
    expect(candidate.match(/bun scripts\/package-release-chart\.ts/g)).toHaveLength(2);
    expect(candidate.match(/--deployment-revision "\$SOURCE_SHA"/g)).toHaveLength(2);
    expect(candidate).toContain("packaged chart config.OPENGENI_DEPLOYMENT_REVISION is not");
    expect(candidate).not.toContain("helm push");
    expect(candidate).toContain("release-chart.sha256");
    expect(candidate).toContain("Refuse to rerun a completed immutable candidate");
    expect(candidate).toContain("use its original successful producer run ID");
    expect(candidate).toContain("bun scripts/resolve-github-release-state.ts");
    expect(candidate).toContain('git merge-base --is-ancestor "$SOURCE_SHA" origin/production');
    expect(candidate).not.toContain('[ "$(git rev-parse origin/production)" = "$SOURCE_SHA" ]');
    expect(parsed.on.workflow_dispatch.inputs.controller_sha?.required).toBe(true);
    expect(parsed.on.workflow_dispatch.inputs.provenance_sha).toMatchObject({
      required: false,
      default: "",
    });
    expect(parsed.jobs.admission?.uses).toBe("./.github/workflows/release-source-admission.yml");
    expect(parsed.jobs.admission?.with).toEqual({
      source_sha: "${{ inputs.source_sha }}",
      controller_sha: "${{ inputs.controller_sha }}",
      provenance_sha: "${{ inputs.provenance_sha }}",
      lane: "${{ inputs.lane }}",
      review_after_merge: "${{ inputs.review_after_merge }}",
    });
    // Hotfix lane: explicit, defaulting to the ordinary Version lane; only the
    // hotfix lane tolerates pending changesets, suffixes the version and may
    // reuse the unchanged relay digest from the live candidate.
    expect(parsed.on.workflow_dispatch.inputs.lane).toMatchObject({
      required: false,
      default: "release",
      options: ["release", "hotfix"],
    });
    expect(parsed.on.workflow_dispatch.inputs.reuse_source_sha).toMatchObject({
      required: false,
      default: "",
    });
    expect(candidate).toContain('version="${version}-hotfix-${SOURCE_SHA::12}"');
    expect(candidate).toContain(
      "reuse_source_sha, reuse_images and review_after_merge are only valid for lane=hotfix",
    );
    expect(candidate).toContain('git diff --quiet "$REUSE_SOURCE_SHA" "$SOURCE_SHA" -- agent');
    expect(candidate).toContain(
      "run-name: release-candidate:${{ inputs.lane || 'release' }}:${{ inputs.source_sha }}",
    );
    expect(candidate).toContain('skip "no candidate receipt"');
    expect(parsed.on.workflow_dispatch.inputs.reuse_images).toMatchObject({
      required: false,
      default: "",
    });
    expect(parsed.on.workflow_dispatch.inputs.review_after_merge).toMatchObject({
      required: false,
      default: false,
      type: "boolean",
    });
    // Per-workload rebuild: the reuse plan runs before any image build, and
    // every image either builds or takes its exact reused digest, which the
    // anonymous pull proof then covers like a built one.
    const candidateSteps = parsed.jobs.candidate?.steps ?? [];
    const candidateStepIndex = (id: string) => candidateSteps.findIndex((step) => step.id === id);
    expect(candidateStepIndex("reuse")).toBeGreaterThan(-1);
    // lane=release promotes only the three images main CI builds with the
    // candidate's exact inputs, behind the rollback variable; the rest, and
    // every hotfix image, never take a main CI digest.
    const mainReuse = candidateSteps[candidateStepIndex("main-reuse")];
    expect(mainReuse?.if).toBe(
      "${{ inputs.lane == 'release' && vars.RELEASE_REUSE_MAIN_CI_IMAGES == 'true' }}",
    );
    expect(mainReuse?.run).toContain(
      'bun scripts/release/plan-main-image-reuse.ts "$GITHUB_WORKSPACE/evidence/release-candidate-reuse.json"',
    );
    expect(mainReuse?.run).toContain("cd .release/controller");
    // Reuse is optional: a crash, hang or failed attestation rebuilds.
    expect(mainReuse?.["continue-on-error"]).toBe(true);
    expect(mainReuse?.["timeout-minutes"]).toBe(10);
    // The source's ci.yml and the controller's candidate recipe are compared.
    expect(mainReuse?.env).toMatchObject({
      SOURCE_CI_WORKFLOW: "${{ github.workspace }}/.github/workflows/ci.yml",
      CANDIDATE_WORKFLOW:
        "${{ github.workspace }}/.release/controller/.github/workflows/release-candidate.yml",
    });
    const promotionAttest = candidateSteps[candidateStepIndex("attest-main-promotion")];
    expect(promotionAttest?.name).toBe("Attest the main CI image promotion");
    expect(promotionAttest?.uses).toBe(
      "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
    );
    expect(promotionAttest?.with?.["subject-path"]).toBe("evidence/release-candidate-reuse.json");
    expect(promotionAttest?.if).toBe(
      "${{ steps.main-reuse.outcome == 'success' && (steps.main-reuse.outputs.sandbox == 'true' || steps.main-reuse.outputs.relay == 'true' || steps.main-reuse.outputs.desktop == 'true') }}",
    );
    expect(promotionAttest?.["continue-on-error"]).toBe(true);
    expect(candidateStepIndex("attest-main-promotion")).toBeGreaterThan(
      candidateStepIndex("main-reuse"),
    );
    // Only an attested promotion is accepted; otherwise its record is dropped.
    const promoted = candidateSteps[candidateStepIndex("main-promoted")];
    expect(promoted?.if).toBe(
      "${{ steps.main-reuse.outcome == 'success' && steps.attest-main-promotion.outcome == 'success' }}",
    );
    expect(promoted?.["continue-on-error"]).toBe(true);
    expect(candidateStepIndex("main-promoted")).toBeGreaterThan(
      candidateStepIndex("attest-main-promotion"),
    );
    const dropRecord = candidateSteps.find(
      (step) => step.name === "Drop an unattested main CI promotion record",
    );
    expect(dropRecord?.if).toBe(
      "${{ inputs.lane == 'release' && steps.main-promoted.outcome != 'success' }}",
    );
    expect(dropRecord?.run).toBe("rm -f evidence/release-candidate-reuse.json");
    expect(candidateSteps.indexOf(dropRecord!)).toBeGreaterThan(
      candidateStepIndex("main-promoted"),
    );
    const mainReusable = new Set(["sandbox", "relay", "desktop"]);
    for (const role of [
      "api",
      "worker",
      "web",
      "sandbox",
      "relay",
      "artifact-materializer",
      "artifact-outbox-dispatcher",
      "app-runtime",
      "desktop",
    ]) {
      const key = role.replaceAll("-", "_");
      expect(candidateStepIndex(`build-${role}`)).toBeGreaterThan(candidateStepIndex("reuse"));
      expect(candidateStepIndex(`build-${role}`)).toBeGreaterThan(candidateStepIndex("main-reuse"));
      expect(candidateSteps[candidateStepIndex(`build-${role}`)]?.if).toBe(
        mainReusable.has(role)
          ? `\${{ steps.reuse.outputs.${key} != 'true' && steps.main-promoted.outputs.${key} != 'true' }}`
          : role === "app-runtime"
            ? `\${{ steps.reuse.outputs.${key} != 'true' && hashFiles('docker/app-runtime.Dockerfile') != '' }}`
            : `\${{ steps.reuse.outputs.${key} != 'true' }}`,
      );
      expect(candidateSteps[candidateStepIndex(role)]?.env?.REUSED_DIGEST).toBe(
        mainReusable.has(role)
          ? `\${{ steps.reuse.outputs.${key}_digest || steps.main-promoted.outputs.${key}_digest }}`
          : `\${{ steps.reuse.outputs.${key}_digest }}`,
      );
    }
    // A promoted relay still frees the runner unless the sandbox was promoted too.
    expect(
      candidateSteps.find((step) => step.name === "Make room for the relay candidate")?.if,
    ).toBe(
      "${{ steps.reuse.outputs.relay != 'true' && (steps.main-promoted.outputs.relay != 'true' || steps.main-promoted.outputs.sandbox != 'true') }}",
    );
    // Main CI signs the provenance the candidate requires, only on main pushes.
    const ciParsed = Bun.YAML.parse(await workflow("ci.yml")) as {
      jobs: Record<
        string,
        {
          if?: string;
          needs?: string[];
          permissions?: unknown;
          steps?: WorkflowStep[];
          "continue-on-error"?: boolean;
        }
      >;
    };
    const provenanceJob = ciParsed.jobs["canary-image-provenance"];
    expect(provenanceJob?.if).toBe(
      "${{ !cancelled() && needs.plan.result == 'success' && github.event_name == 'push' && github.ref == 'refs/heads/main' && (needs.sandbox-image.result == 'success' || needs.relay-image.result == 'success' || needs.desktop-image.result == 'success') }}",
    );
    expect(provenanceJob?.needs).toEqual(["plan", "sandbox-image", "relay-image", "desktop-image"]);
    expect(provenanceJob?.permissions).toEqual({
      contents: "read",
      attestations: "write",
      "id-token": "write",
    });
    // Canary and artifact runtime publication need a green main run; a failed
    // attestation must only cost the reuse, never main CI.
    expect(provenanceJob?.["continue-on-error"]).toBe(true);
    // The whole run (and so canary admission) waits for it: keep it short.
    expect((provenanceJob as { "timeout-minutes"?: number })?.["timeout-minutes"]).toBe(5);
    expect(
      (provenanceJob?.steps ?? []).map((step) => [
        step.uses,
        step.with?.["subject-name"],
        step.with?.["subject-digest"],
      ]),
    ).toEqual(
      ["sandbox", "relay", "desktop"].map((role) => [
        "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8",
        `ghcr.io/cloudgeni-ai/opengeni-${role}`,
        `\${{ needs.${role}-image.outputs.${role}_digest }}`,
      ]),
    );
    // Nothing in CI waits on the provenance job.
    for (const [name, job] of Object.entries(ciParsed.jobs)) {
      if (name === "canary-image-provenance") continue;
      expect([job.needs ?? []].flat()).not.toContain("canary-image-provenance");
    }
    expect(parsed.jobs["artifact-runtime"]?.needs).toBe("admission");
    expect(parsed.jobs.candidate?.needs).toEqual(["admission", "artifact-runtime"]);
    expect(parsed.jobs.admission?.permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      "pull-requests": "read",
      statuses: "read",
    });
    expect(admissionParsed.permissions).toEqual({ contents: "read" });
    expect(admissionParsed.jobs.verify?.permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      "pull-requests": "read",
      statuses: "read",
    });
    const controllerCheckout = admissionParsed.jobs.verify?.steps?.find(
      (step) => step.name === "Check out exact retained release controller",
    );
    expect(controllerCheckout?.with?.ref).toBe("${{ github.sha }}");
    expect(
      admissionParsed.jobs.verify?.steps?.find(
        (step) => step.name === "Verify controller identity and exact reviewed merge provenance",
      )?.run,
    ).toBe("node scripts/check-release-pr-automation.mjs verify-approved-merge");
    // Tested-descendant admission: explicit separate provenance, Git objects
    // fetched only for that lane, and no release-source checkout.
    expect(admissionParsed.on.workflow_call.inputs.provenance_sha).toMatchObject({
      required: false,
      default: "",
    });
    const verifyStep = admissionParsed.jobs.verify?.steps?.find(
      (step) => step.name === "Verify controller identity and exact reviewed merge provenance",
    );
    expect(verifyStep?.env).toMatchObject({
      SOURCE_SHA: "${{ inputs.source_sha }}",
      RELEASE_PROVENANCE_SHA: "${{ inputs.provenance_sha }}",
      RELEASE_LANE: "${{ inputs.lane }}",
      RELEASE_DESCENDANT_GIT_DIR: "${{ github.workspace }}",
    });
    expect(admissionParsed.on.workflow_call.inputs.lane).toMatchObject({
      required: false,
      default: "release",
    });
    const historyStep = admissionParsed.jobs.verify?.steps?.find(
      (step) =>
        step.name === "Restore protected main history as Git data for the descendant merge audit",
    );
    expect(historyStep?.if).toBe(
      "${{ inputs.lane != 'hotfix' && inputs.provenance_sha != '' && inputs.provenance_sha != inputs.source_sha }}",
    );
    expect(historyStep?.run).toContain("--unshallow origin");
    expect(historyStep?.run).toContain("'+refs/heads/main:refs/remotes/origin/main'");
    expect(historyStep?.run).not.toMatch(/git (checkout|switch|restore|worktree|reset)/);
    expect(admissionParsed.jobs.verify?.steps?.map((step) => step.name)).toEqual([
      "Check out exact retained release controller",
      "Restore protected main history as Git data for the descendant merge audit",
      "Verify controller identity and exact reviewed merge provenance",
    ]);
    expect(admissionWorkflow).not.toContain("ref: ${{ inputs.source_sha }}");
    expect(candidate).toContain("uses: ./.release/controller/.github/actions/public-oci-login");
    expect(parsed.jobs.candidate?.permissions).toEqual({
      contents: "write",
      packages: "write",
      attestations: "write",
      "id-token": "write",
    });
    expect(candidate).not.toContain('gh release view "$tag"');
    expect(candidate).not.toContain('existing_tag_sha="$(gh api');
  });

  test("candidate web deployment identity uses the validated source SHA, not its release version or controller", async () => {
    const parsed = Bun.YAML.parse(await workflow("release-candidate.yml")) as ParsedWorkflow;
    const steps = parsed.jobs.candidate?.steps ?? [];
    const sourceRevision = "${{ inputs.source_sha }}";
    const validation =
      steps[stepIndex(parsed, "candidate", "Validate exact retained versioned main source")];
    const checkout = steps[stepIndex(parsed, "candidate", "Check out candidate source")];
    const webBuilds = steps.filter(
      (step) => step.uses?.startsWith("docker/build-push-action@") && step.with?.target === "web",
    );

    expect(webBuilds).toHaveLength(1);
    const web = webBuilds[0]!;
    expect(web.id).toBe("build-web");
    expect(web.with?.context).toBe(".");
    expect(web.with?.file).toBe("docker/opengeni.Dockerfile");
    expect(checkout.with?.ref).toBe(sourceRevision);
    expect(validation.env?.SOURCE_SHA).toBe(sourceRevision);
    expect(validation.if).toBeUndefined();
    expect(validation.run).toContain('[[ "$SOURCE_SHA" =~ ^[0-9a-f]{40}$ ]]');
    expect(validation.run).toContain('[ "$(git rev-parse HEAD)" = "$SOURCE_SHA" ]');
    expect(steps.indexOf(checkout)).toBeLessThan(steps.indexOf(validation));
    expect(steps.indexOf(validation)).toBeLessThan(steps.indexOf(web));

    // Build identity matches the API's source revision. The product version and
    // immutable attempt tag remain separate release/publication identities.
    expect(String(web.with?.["build-args"]).trim().split(/\r?\n/)).toEqual([
      `OPENGENI_DEPLOYMENT_REVISION=${sourceRevision}`,
      "OPENGENI_SERVER_VERSION=${{ steps.meta.outputs.version }}",
      "OPENGENI_DEBIAN_UPDATES=${{ vars.OPENGENI_DEBIAN_UPDATES || 'apply' }}",
    ]);
    expect(web.with?.tags).toBe(
      "${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/opengeni-web:${{ steps.meta.outputs.candidate_tag }}",
    );
    expect(String(web.with?.labels).trim().split(/\r?\n/)).toEqual([
      `org.opencontainers.image.revision=${sourceRevision}`,
      "org.opencontainers.image.source=https://github.com/${{ github.repository }}",
    ]);
    const identity = steps[stepIndex(parsed, "candidate", "Resolve candidate identity")];
    expect(identity.env?.SOURCE_SHA).toBe(sourceRevision);
    expect(identity.run).toContain('echo "version=$version" >> "$GITHUB_OUTPUT"');
    expect(identity.run).toContain(
      'echo "candidate_tag=candidate-${SOURCE_SHA}-run-${GITHUB_RUN_ID}-attempt-${GITHUB_RUN_ATTEMPT}" >> "$GITHUB_OUTPUT"',
    );
  });

  test("candidate sandbox and desktop builds require the downloaded runtime inputs", async () => {
    const parsed = Bun.YAML.parse(await workflow("release-candidate.yml")) as ParsedWorkflow;
    const steps = parsed.jobs.candidate?.steps ?? [];
    const download = steps.findIndex(
      (step) =>
        step.name === "Download exact artifact runtime inputs" &&
        step.with?.path === ".release/artifact-runtime",
    );
    expect(download).toBeGreaterThanOrEqual(0);
    for (const file of ["docker/sandbox.Dockerfile", "docker/desktop.Dockerfile"]) {
      const builds = steps.filter(
        (step) => step.uses?.startsWith("docker/build-push-action@") && step.with?.file === file,
      );
      expect(builds, file).toHaveLength(1);
      expect(steps.indexOf(builds[0]!), file).toBeGreaterThan(download);
      expect(String(builds[0]!.with?.["build-args"]).trim().split("\n"), file).toContain(
        "OPENGENI_REQUIRE_ARTIFACT_RUNTIME=true",
      );
    }
  });

  test("candidate chart pins the Modal desktop box it built from the same source", async () => {
    const parsed = Bun.YAML.parse(await workflow("release-candidate.yml")) as ParsedWorkflow;
    const steps = parsed.jobs.candidate?.steps ?? [];
    const sourceRevision = "${{ inputs.source_sha }}";
    const desktopBuilds = steps.filter(
      (step) =>
        step.uses?.startsWith("docker/build-push-action@") &&
        step.with?.file === "docker/desktop.Dockerfile",
    );
    expect(desktopBuilds).toHaveLength(1);
    const build = desktopBuilds[0]!;
    expect(build.id).toBe("build-desktop");
    expect(build.with?.context).toBe(".");
    expect(build.with?.platforms).toBe("linux/amd64");
    expect(build.with?.push).toBe(true);
    expect(build.with?.["build-args"]).toBe(
      `OPENGENI_SOURCE_SHA=${sourceRevision}\nOPENGENI_REQUIRE_ARTIFACT_RUNTIME=true\n`,
    );
    expect(build.with?.tags).toBe(
      "${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/opengeni-desktop:${{ steps.meta.outputs.candidate_tag }}",
    );
    expect(build.with?.["cache-from"]).toBeUndefined();

    const occupied =
      steps[stepIndex(parsed, "candidate", "Refuse occupied run-scoped candidate tags")];
    expect(occupied.run).toContain("artifact-outbox-dispatcher app-runtime desktop; do");
    const resolveDigest = steps[stepIndex(parsed, "candidate", "Resolve desktop candidate digest")];
    expect(resolveDigest.env?.BUILT_DIGEST).toBe("${{ steps.build-desktop.outputs.digest }}");
    const anonymous =
      steps[stepIndex(parsed, "candidate", "Verify candidate images support anonymous pull")];
    expect(anonymous.env?.DESKTOP_DIGEST).toBe("${{ steps.desktop.outputs.digest }}");
    expect(anonymous.run).toContain("artifact-outbox-dispatcher app-runtime desktop; do");

    const chart =
      steps[
        stepIndex(parsed, "candidate", "Package the deterministic immutable Helm chart candidate")
      ];
    expect(steps.indexOf(anonymous)).toBeLessThan(steps.indexOf(chart));
    expect(chart.env?.DESKTOP_IMAGE_REF).toBe(
      "${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/opengeni-desktop@${{ steps.desktop.outputs.digest }}",
    );
    expect(chart.run?.match(/--desktop-image-ref "\$DESKTOP_IMAGE_REF"/g)).toHaveLength(2);
    expect(chart.run).toContain(
      'helm show values "$chart_path" > .release/chart-proof/values.yaml',
    );
    expect(chart.run).toContain(
      'grep -qxF "  imageRef: \\"${DESKTOP_IMAGE_REF}\\"" .release/chart-proof/values.yaml || {',
    );
  });

  test("main CI publishes exact-SHA canary images without granting PR publication", async () => {
    const ci = await workflow("ci.yml");
    const images = ci.slice(ci.indexOf("\n  api-image:\n"), ci.indexOf("\n  automation-report:\n"));
    const parsed = Bun.YAML.parse(ci) as {
      jobs: Record<
        string,
        {
          name?: string;
          needs?: string | string[];
          if?: string;
          steps?: Array<{
            name?: string;
            if?: string;
            env?: Record<string, string>;
            run?: string;
            with?: Record<string, unknown>;
          }>;
        }
      >;
    };

    const leafNames = [
      "api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
      "desktop-image",
    ];
    for (const jobName of [
      "worker-image",
      "web-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
    ]) {
      expect(parsed.jobs[jobName]?.needs).toEqual(["automation-admission", "plan"]);
    }
    expect(parsed.jobs["artifact-materializer-image"]?.needs).toEqual([
      "automation-admission",
      "plan",
      "artifact-runtime",
    ]);
    // The sandbox images build their runtime-independent layers while the
    // artifact runtime is produced, then wait for its artifact in the job.
    for (const jobName of ["sandbox-image", "desktop-image"]) {
      expect(parsed.jobs[jobName]?.needs).toEqual(["automation-admission", "plan"]);
    }
    // The protected API image additionally waits for pre-image validation and
    // for the unsigned agent bakes compiled before its approval.
    expect(parsed.jobs["api-image"]?.needs).toEqual([
      "automation-admission",
      "plan",
      "artifact-runtime",
      "release-image-validation",
      "api-agent-bake",
    ]);
    expect(parsed.jobs.images?.name).toBe("Workload image builds");
    expect(parsed.jobs.images?.needs).toEqual([
      "automation-admission",
      "plan",
      "api-image",
      "batch-api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
      "desktop-image",
    ]);
    for (const jobName of ["sandbox-image", "desktop-image"]) {
      expect(parsed.jobs[jobName]?.if).toBe(
        parsed.jobs["artifact-materializer-image"]?.if?.replace(
          "needs.artifact-runtime.result == 'success'",
          "needs.plan.outputs.artifact_runtime_required == 'true'",
        ),
      );
    }
    // Same selection as its peers, plus: a main push requests public-release
    // approval only after every non-image lane and both agent bakes succeeded.
    // A batch builds it in batch-api-image instead, without that gate.
    expect(parsed.jobs["api-image"]?.if).toBe(
      parsed.jobs["artifact-materializer-image"]!.if!.replace(
        "needs.artifact-runtime.result == 'success' && ",
        "needs.artifact-runtime.result == 'success' && !startsWith(github.ref, 'refs/heads/batch/') && ",
      ).replace(
        / \}\}$/u,
        " && (github.event_name != 'push' || github.ref != 'refs/heads/main' || (needs.release-image-validation.result == 'success' && needs.api-agent-bake.result == 'success')) }}",
      ),
    );
    for (const jobName of [
      "worker-image",
      "web-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
    ]) {
      expect(parsed.jobs[jobName]?.if).toBe(parsed.jobs["worker-image"]?.if);
    }
    expect(parsed.jobs.images?.if).toBe(
      "${{ always() && needs.plan.result == 'success' && needs.plan.outputs.bake_images == 'true' && (github.event_name != 'workflow_dispatch' || needs.automation-admission.result == 'success') }}",
    );
    // Eight image jobs, the batch API image and the speaker models publish job.
    expect(images.match(/packages: write/g)).toHaveLength(10);
    for (const jobName of leafNames) {
      const login = parsed.jobs[jobName]?.steps?.find((step) => step.name === "Log in to GHCR");
      expect(login?.with).toEqual({
        registry: "ghcr.io",
        username: "${{ github.actor }}",
        password: "${{ secrets.GITHUB_TOKEN }}",
      });
    }
    const apiSteps = parsed.jobs["api-image"]?.steps ?? [];
    const mainPush = "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}";
    // The agent compiles before approval in a key-less, registry-less job
    // that runs only for the exact main push and uploads an unsigned bake.
    const bakeJob = parsed.jobs["api-agent-bake"] as {
      name?: string;
      needs?: string[];
      if?: string;
      environment?: unknown;
      permissions?: Record<string, string>;
      strategy?: { matrix?: { arch?: string[] } };
      outputs?: Record<string, string>;
      steps?: WorkflowStep[];
    };
    expect(bakeJob.needs).toEqual(["automation-admission", "plan"]);
    expect(bakeJob.if).toBe(
      "${{ !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.bake_images == 'true' && github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
    );
    expect(bakeJob.environment).toBeUndefined();
    expect(bakeJob.permissions).toEqual({ contents: "read" });
    expect(JSON.stringify(bakeJob)).not.toContain("secrets.");
    expect(bakeJob.strategy?.matrix?.arch).toEqual(["x86_64", "aarch64"]);
    expect(bakeJob.outputs).toEqual({
      bake_sha256_x86_64: "${{ steps.pack.outputs.bake_sha256_x86_64 }}",
      bake_sha256_aarch64: "${{ steps.pack.outputs.bake_sha256_aarch64 }}",
      bake_inputs_x86_64: "${{ steps.inputs.outputs.bake_inputs_x86_64 }}",
      bake_inputs_aarch64: "${{ steps.inputs.outputs.bake_inputs_aarch64 }}",
    });
    const bakeSteps = bakeJob.steps ?? [];
    expect(bakeSteps.every((step) => step.if === undefined)).toBe(true);
    const bake = bakeSteps.find((step) => step.name === "Bake exact-SHA canary agent");
    expect(bake?.env).toEqual({
      OGE_BAKE_TARGETS: "${{ matrix.arch }}-unknown-linux-musl",
      OGE_BAKE_REUSE_DIR: "${{ runner.temp }}/agent-bake-reuse",
    });
    const fingerprint = bakeSteps.find((step) => step.id === "inputs");
    expect(fingerprint?.env).toEqual({ ARCH: "${{ matrix.arch }}" });
    expect(fingerprint?.run).toContain('echo "bake_inputs_$ARCH=$digest" >> "$GITHUB_OUTPUT"');
    expect(bake?.run).toBe("scripts/bake-agent.sh build");
    expect(bakeSteps.some((step) => step.run === "scripts/bake-agent.sh sign")).toBe(false);
    const pack = bakeSteps.find((step) => step.id === "pack");
    expect(bakeSteps.indexOf(bake!)).toBeLessThan(bakeSteps.indexOf(pack!));
    expect(pack?.run).toContain('test ! -e "agent/install/baked/$asset.minisig"');
    expect(pack?.run).toContain('echo "bake_sha256_$ARCH=$digest" >> "$GITHUB_OUTPUT"');
    const upload = bakeSteps.find((step) => step.name === "Upload unsigned canary agent bake");
    expect(bakeSteps.indexOf(upload!)).toBe(bakeSteps.length - 1);
    expect(upload?.with).toEqual({
      name: "api-agent-bake-${{ matrix.arch }}-${{ github.sha }}",
      path: "${{ runner.temp }}/api-agent-bake/agent-${{ matrix.arch }}.tar",
      "if-no-files-found": "error",
      "retention-days": 3,
    });
    // After approval, api-image stages only bakes whose digest matches the
    // bake job's own outputs, outside the Docker build context, then signs.
    for (const arch of ["x86_64", "aarch64"]) {
      const download = apiSteps.find(
        (step) => step.name === `Download unsigned ${arch} canary agent bake`,
      );
      expect(download?.if).toBe(mainPush);
      // A missing bake reaches the staging step's fail-closed recovery message.
      expect(download?.["continue-on-error"]).toBe(true);
      expect(download?.with).toEqual({
        name: `api-agent-bake-${arch}-\${{ github.sha }}`,
        path: `\${{ runner.temp }}/api-agent-bake/${arch}`,
      });
    }
    const stage = apiSteps.find(
      (step) => step.name === "Stage verified unsigned canary agent bakes",
    );
    expect(stage?.if).toBe(mainPush);
    expect(stage?.["continue-on-error"]).toBeUndefined();
    // The verbose listing is captured before grep, so grep exiting early can
    // never SIGPIPE tar into a pipefail "no match".
    expect(stage?.run).toContain('listing="$(tar -tvf "$archive")"');
    expect(stage?.run).toContain("grep -qv '^-' <<<\"$listing\"");
    expect(stage?.run).not.toMatch(/tar -tvf "\$archive" \|/);
    expect(stage?.env).toEqual({
      BAKE_ARCHIVE_DIR: "${{ runner.temp }}/api-agent-bake",
      BAKE_SHA256_X86_64: "${{ needs.api-agent-bake.outputs.bake_sha256_x86_64 }}",
      BAKE_SHA256_AARCH64: "${{ needs.api-agent-bake.outputs.bake_sha256_aarch64 }}",
    });
    expect(apiSteps.some((step) => step.run === "scripts/bake-agent.sh build")).toBe(false);
    const tools = apiSteps.find((step) => step.name === "Install pinned canary agent signing tool");
    expect(tools?.if).toBe(mainPush);
    expect(tools?.env).toBeUndefined();
    expect(tools?.run).toBe("scripts/install-agent-build-tools.sh rsign");
    const sign = apiSteps.find((step) => step.name === "Sign exact-SHA canary agent");
    expect(sign?.if).toBe(mainPush);
    expect(sign?.env).toEqual({
      OPENGENI_AGENT_MINISIGN_KEY: "${{ secrets.OPENGENI_AGENT_MINISIGN_KEY }}",
    });
    expect(sign?.run).toBe("scripts/bake-agent.sh sign");
    expect(apiSteps.indexOf(stage!)).toBeLessThan(apiSteps.indexOf(tools!));
    expect(apiSteps.indexOf(tools!)).toBeLessThan(apiSteps.indexOf(sign!));
    const requireBake = apiSteps.find(
      (step) => step.name === "Require complete exact-SHA canary agent bake",
    );
    expect(requireBake?.if).toBe(
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
    );
    expect(requireBake?.run).toContain("x86_64-unknown-linux-musl aarch64-unknown-linux-musl");
    expect(requireBake?.run).toContain('test -s "$asset.minisig"');
    expect(apiSteps.indexOf(sign!)).toBeLessThan(apiSteps.indexOf(requireBake!));
    expect(apiSteps.indexOf(requireBake!)).toBeLessThan(
      apiSteps.findIndex((step) => step.name === "Build API image"),
    );
    // Only the complete signed cohort is kept for later bakes of the same
    // inputs, each target under the digest its own bake leg reported.
    for (const arch of ["x86_64", "aarch64"]) {
      const save = apiSteps.find(
        (step) => step.name === `Save the signed ${arch} canary agent bake`,
      );
      expect(save?.if).toBe(
        `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && needs.api-agent-bake.outputs.bake_inputs_${arch} != '' }}`,
      );
      expect(save?.with).toEqual({
        path: `\${{ runner.temp }}/agent-bake-reuse/${arch}-unknown-linux-musl`,
        key: `opengeni-agent-bake-${arch}-unknown-linux-musl-\${{ needs.api-agent-bake.outputs.bake_inputs_${arch} }}`,
      });
      expect(apiSteps.indexOf(requireBake!)).toBeLessThan(apiSteps.indexOf(save!));
    }
    expect(images).toContain("Require every workload image build");
    expect(images).toContain(
      "API_IMAGE_RESULT: ${{ startsWith(github.ref, 'refs/heads/batch/') && needs.batch-api-image.result || needs.api-image.result }}",
    );
    expect(images).toContain("WORKER_IMAGE_RESULT: ${{ needs.worker-image.result }}");
    expect(images).toContain("WEB_IMAGE_RESULT: ${{ needs.web-image.result }}");
    expect(images).toContain(
      "ARTIFACT_MATERIALIZER_IMAGE_RESULT: ${{ needs.artifact-materializer-image.result }}",
    );
    expect(images).toContain(
      "ARTIFACT_OUTBOX_DISPATCHER_IMAGE_RESULT: ${{ needs.artifact-outbox-dispatcher-image.result }}",
    );
    expect(images).toContain("APP_RUNTIME_IMAGE_RESULT: ${{ needs.app-runtime-image.result }}");
    expect(images).toContain("RELAY_IMAGE_RESULT: ${{ needs.relay-image.result }}");
    expect(images).toContain("SANDBOX_IMAGE_RESULT: ${{ needs.sandbox-image.result }}");
    expect(images).toContain("DESKTOP_IMAGE_RESULT: ${{ needs.desktop-image.result }}");
    const aggregate = parsed.jobs.images?.steps?.find(
      (step) => step.name === "Require every workload image build",
    );
    expect(aggregate?.env).toEqual({
      API_IMAGE_RESULT:
        "${{ startsWith(github.ref, 'refs/heads/batch/') && needs.batch-api-image.result || needs.api-image.result }}",
      WORKER_IMAGE_RESULT: "${{ needs.worker-image.result }}",
      WEB_IMAGE_RESULT: "${{ needs.web-image.result }}",
      ARTIFACT_MATERIALIZER_IMAGE_RESULT: "${{ needs.artifact-materializer-image.result }}",
      ARTIFACT_OUTBOX_DISPATCHER_IMAGE_RESULT:
        "${{ needs.artifact-outbox-dispatcher-image.result }}",
      APP_RUNTIME_IMAGE_RESULT: "${{ needs.app-runtime-image.result }}",
      RELAY_IMAGE_RESULT: "${{ needs.relay-image.result }}",
      SANDBOX_IMAGE_RESULT: "${{ needs.sandbox-image.result }}",
      DESKTOP_IMAGE_RESULT: "${{ needs.desktop-image.result }}",
    });
    const aggregateResult = (...results: string[]) =>
      Bun.spawnSync(["bash", "-c", aggregate?.run ?? "exit 1"], {
        env: {
          ...process.env,
          API_IMAGE_RESULT: results[0],
          WORKER_IMAGE_RESULT: results[1],
          WEB_IMAGE_RESULT: results[2],
          ARTIFACT_MATERIALIZER_IMAGE_RESULT: results[3],
          ARTIFACT_OUTBOX_DISPATCHER_IMAGE_RESULT: results[4],
          APP_RUNTIME_IMAGE_RESULT: results[5],
          RELAY_IMAGE_RESULT: results[6],
          SANDBOX_IMAGE_RESULT: results[7],
          DESKTOP_IMAGE_RESULT: results[8],
        },
      }).exitCode;
    expect(aggregateResult(...(Array(9).fill("success") as string[]))).toBe(0);
    for (const result of ["failure", "skipped", "cancelled", ""]) {
      for (let index = 0; index < 9; index += 1) {
        const results = Array(9).fill("success") as string[];
        results[index] = result;
        expect(aggregateResult(...results)).not.toBe(0);
      }
    }
    expect(
      images.match(
        /push: \$\{\{ github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' \}\}/g,
      ),
    ).toHaveLength(9);
    // The app runtime smoke test runs the pushed canary by digest, and the
    // materializer's launcher start-up check runs its pushed canary.
    expect(images.match(/:canary-sha-\{0\}', github\.sha\)/g)).toHaveLength(10);
    expect(images).not.toMatch(/format\('ghcr\.io\/cloudgeni-ai\/opengeni-[^']+:sha-\{0\}'/);
    // Nine roles plus the never-pushed batch API image.
    expect(images.split(`org.opencontainers.image.revision=${exactCiSource}`).length - 1).toBe(10);
    expect(
      images.match(
        /org\.opencontainers\.image\.source=https:\/\/github\.com\/\$\{\{ github\.repository \}\}/g,
      ),
    ).toHaveLength(10);
    expect(images.split(`OPENGENI_SERVER_VERSION=sha-${exactCiSource}`).length - 1).toBe(6);
    expect(images).toContain(`OPENGENI_DEPLOYMENT_REVISION=${exactCiSource}`);
    expect(images).toContain("Write exact-main-SHA canary receipt");
    expect(images).toContain("Upload exact-main-SHA canary receipt");
    expect(images).toContain("API_DIGEST: ${{ needs.api-image.outputs.api_digest }}");
    expect(images).toContain("WORKER_DIGEST: ${{ needs.worker-image.outputs.worker_digest }}");
    expect(images).toContain("WEB_DIGEST: ${{ needs.web-image.outputs.web_digest }}");
    expect(images).toContain("RELAY_DIGEST: ${{ needs.relay-image.outputs.relay_digest }}");
    expect(images).toContain("SANDBOX_DIGEST: ${{ needs.sandbox-image.outputs.sandbox_digest }}");
    expect(images).toContain(
      "ARTIFACT_MATERIALIZER_DIGEST: ${{ needs.artifact-materializer-image.outputs.artifact_materializer_digest }}",
    );
    expect(images).toContain(
      "ARTIFACT_OUTBOX_DISPATCHER_DIGEST: ${{ needs.artifact-outbox-dispatcher-image.outputs.artifact_outbox_dispatcher_digest }}",
    );
    expect(images).toContain(
      "APP_RUNTIME_DIGEST: ${{ needs.app-runtime-image.outputs.app_runtime_digest }}",
    );
    expect(images).toContain(
      '"app-runtime": { repository: "ghcr.io/cloudgeni-ai/opengeni-app-runtime", digest: $appRuntimeDigest }',
    );
    expect(images).toContain("DESKTOP_DIGEST: ${{ needs.desktop-image.outputs.desktop_digest }}");
    expect(images).toContain(
      'desktop: { repository: "ghcr.io/cloudgeni-ai/opengeni-desktop", digest: $desktopDigest }',
    );
    expect(images).toContain('--arg tag "canary-sha-${GITHUB_SHA}"');
    expect(images).not.toContain('--arg tag "sha-${GITHUB_SHA}"');
    expect(images).toContain("canary-images-${{ github.sha }}");
    expect(images).toContain("canary-images.sha256");
    expect(images).toContain("'^sha256:[0-9a-f]{64}$'");
    expect(images).not.toMatch(/:latest(?:['"}\s]|$)/);
  });

  test("api-image stages only exact regular-file agent bakes and explains a missing one", async () => {
    const parsed = Bun.YAML.parse(await workflow("ci.yml")) as ParsedWorkflow;
    const stage = (parsed.jobs["api-image"]?.steps ?? []).find(
      (step) => step.name === "Stage verified unsigned canary agent bakes",
    );
    expect(stage?.run).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "api-agent-bake-stage-"));
    try {
      const script = join(dir, "stage.sh");
      writeFileSync(script, stage!.run!);
      // One archive per arch; `link` makes the checksum a symlink instead of
      // a regular file, with otherwise identical names.
      const stageWith = (
        options: { link?: boolean; missing?: boolean; tampered?: boolean } = {},
      ) => {
        const work = mkdtempSync(join(dir, "run-"));
        const bakes = join(work, "bakes");
        mkdirSync(join(work, "agent/install/baked"), { recursive: true });
        const env: Record<string, string> = { BAKE_ARCHIVE_DIR: bakes };
        for (const arch of ["x86_64", "aarch64"]) {
          const asset = `opengeni-agent-${arch}-unknown-linux-musl`;
          const src = join(work, `src-${arch}`);
          mkdirSync(src);
          mkdirSync(join(bakes, arch), { recursive: true });
          writeFileSync(join(src, asset), `agent ${arch}\n`);
          const sum = createHash("sha256").update(`agent ${arch}\n`).digest("hex");
          if (options.link) {
            writeFileSync(join(src, "real.sha256"), `${sum}  ${asset}\n`);
            spawnSync("ln", ["-s", "real.sha256", `${asset}.sha256`], { cwd: src });
          } else {
            writeFileSync(join(src, `${asset}.sha256`), `${sum}  ${asset}\n`);
          }
          const archive = join(bakes, arch, `agent-${arch}.tar`);
          spawnSync("tar", ["-cf", archive, "-C", src, asset, `${asset}.sha256`]);
          const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
          env[`BAKE_SHA256_${arch.toUpperCase()}`] = digest;
          if (options.missing && arch === "aarch64") rmSync(archive);
          // Replaced after api-agent-bake reported its digest.
          if (options.tampered && arch === "x86_64") writeFileSync(archive, "tampered");
        }
        return spawnSync("bash", ["-e", "-o", "pipefail", script], {
          cwd: work,
          env: { PATH: process.env.PATH ?? "", ...env },
          encoding: "utf8",
        });
      };
      const good = stageWith();
      expect(good.stderr + good.stdout).toContain(
        "Staged unsigned opengeni-agent-aarch64-unknown-linux-musl",
      );
      expect(good.status).toBe(0);
      const linked = stageWith({ link: true });
      expect(linked.status).not.toBe(0);
      expect(linked.stdout).toContain(
        "the x86_64 bake archive must hold exactly opengeni-agent-x86_64-unknown-linux-musl and its checksum as regular files",
      );
      const missing = stageWith({ missing: true });
      expect(missing.status).not.toBe(0);
      const tampered = stageWith({ tampered: true });
      expect(tampered.status).not.toBe(0);
      expect(tampered.stdout).toContain("refusing to sign it");
      expect(missing.stdout).toContain(
        "the unsigned aarch64 bake from this run is missing or expired, or its download step above failed; if that download failed, re-run failed jobs, otherwise re-run all jobs",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("final release promotes accepted manifests and has no image build boundary", async () => {
    const release = await workflow("release.yml");
    const publicationAdmission = await workflow("release-publication-admission.yml");
    const finalJob = release.slice(release.indexOf("\n  images:\n"));

    expect(release).toContain("uses: ./.github/workflows/release-publication-admission.yml");
    expect(release).toContain("candidate_run_id: ${{ inputs.candidate_run_id }}");
    expect(release).toContain("acceptance_run_id: ${{ inputs.acceptance_run_id }}");
    expect(publicationAdmission).toContain(
      'expected_ref="refs/tags/opengeni-release-head-$CONTROLLER_SHA"',
    );
    expect(publicationAdmission).toContain(
      'git -C .release/source merge-base --is-ancestor "$SOURCE_SHA" origin/production',
    );
    expect(publicationAdmission).toContain("--kind candidate");
    expect(publicationAdmission).toContain("--kind acceptance");
    expect(publicationAdmission).toContain('--controller-sha "$CONTROLLER_SHA"');
    expect(publicationAdmission).not.toContain("verify-approved-merge");
    expect(release).not.toContain("inputs.expected_packages");
    expect(release).toContain("steps.acceptance-bundle.outputs.expected_packages");
    expect(release).toContain('map(.name + "@" + .version)');
    expect(release).toContain("map({name, version})");
    expect(finalJob).toContain("Promote exact accepted manifests");
    expect(finalJob).toContain("docker buildx imagetools create");
    expect(finalJob).toContain("--prefer-index=false");
    expect(finalJob).toContain("evidence/release-candidate.json");
    expect(finalJob).toContain("bun scripts/release-bom.ts");
    expect(finalJob).toContain('export OPENGENI_RELEASE_BOM_SOURCE_SHA="$SOURCE_SHA"');
    expect(finalJob).not.toMatch(/OPENGENI_RELEASE_BOM_CHART=.*\\\n\s*\(cd /);
    expect(finalJob).toContain("release_version=\"$(jq -er '.releaseVersion'");
    expect(finalJob).toContain(
      'source_release_version="$(cd .release/controller && bun scripts/release-version.ts "$GITHUB_WORKSPACE/deploy/helm/opengeni/Chart.yaml")"',
    );
    expect(finalJob).not.toContain("PUBLISHED_PACKAGES:");
    expect(finalJob).toContain("Reconcile existing product image aliases before mutation");
    expect(
      finalJob.indexOf("Reconcile existing product image aliases before mutation"),
    ).toBeLessThan(finalJob.indexOf("Publish or reconcile the exact accepted Helm chart"));
    expect(finalJob).toContain("Verify official images support anonymous pull");
    expect(finalJob).toContain('docker logout "$REGISTRY"');
    expect(finalJob).toContain("docker buildx imagetools inspect");
    expect(release).toContain("OPENGENI_RELEASE_OCI_PREFIX");
    expect(release).toContain("OPENGENI_RELEASE_REGISTRY_AUTH");
    expect(finalJob).not.toContain("--method PATCH");
    expect(finalJob).not.toContain("docker/build-push-action");
    expect(finalJob).not.toContain("docker build ");
    expect(finalJob).not.toContain("bake-agent.sh");
    expect(finalJob).not.toContain("helm package");
    expect(finalJob).toContain("Publish or reconcile the exact accepted Helm chart");
    expect(finalJob).toContain("helm push");
    expect(finalJob).toContain(
      'chart_ref="${OPENGENI_RELEASE_OCI_PREFIX}/charts/opengeni/opengeni:${RELEASE_VERSION}"',
    );
    expect(finalJob).toContain('chart_pull_oci="${chart_oci}/opengeni"');
    expect(finalJob).toContain('helm pull "$chart_pull_oci"');
    expect(finalJob).toContain(
      'helm pull "oci://${OPENGENI_RELEASE_OCI_PREFIX}/charts/opengeni/opengeni"',
    );
    expect(finalJob).toContain('helm push "$chart_path" "$chart_oci"');
    expect(finalJob).toContain('--arg reference "$chart_pull_oci"');
    expect(finalJob).toContain("for attempt in $(seq 1 10)");
    expect(finalJob).toContain(
      'resolved_manifest="$(cd .release/controller && bun scripts/resolve-optional-oci-manifest.ts "$chart_ref")"',
    );
    expect(finalJob).toContain("name: production-release");
    expect(finalJob.indexOf("Compare existing immutable BOM before aliases")).toBeLessThan(
      finalJob.indexOf("Promote exact accepted manifests"),
    );
    expect(finalJob).toContain("bun scripts/resolve-github-release-state.ts");
    expect(finalJob).not.toContain('gh release view "$tag"');
    expect(finalJob).not.toContain('existing_tag_sha="$(gh api');
    expect(release).toContain("candidate_run_id:");
    expect(release).toContain("controller_sha:");
    expect(release).toContain('--controller-sha "$CONTROLLER_SHA"');
    expect(
      release.match(/bun scripts\/verify-release-provenance\.ts/gu)?.length,
    ).toBeGreaterThanOrEqual(2);
    expect(release).toContain("acceptance_run_id:");
    for (const forbidden of [
      "candidate_receipt_url:",
      "candidate_receipt_sha256:",
      "acceptance_bundle_url:",
      "acceptance_bundle_sha256:",
      "staging_evidence_url:",
      "production_evidence_url:",
    ]) {
      expect(release).not.toContain(forbidden);
    }
  });

  test("every built release image and the official chart get a keyless provenance attestation by exact digest", async () => {
    const attest = "actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8";
    type PermissionedWorkflow = {
      jobs: Record<string, { permissions?: Record<string, string>; steps?: WorkflowStep[] }>;
    };

    const candidate = Bun.YAML.parse(
      await workflow("release-candidate.yml"),
    ) as PermissionedWorkflow;
    const candidateSteps = candidate.jobs.candidate?.steps ?? [];
    const anonymous = stepIndex(
      candidate,
      "candidate",
      "Verify candidate images support anonymous pull",
    );
    const receipt = stepIndex(candidate, "candidate", "Write immutable candidate receipt");
    // Image attestations name a digest; the main CI promotion record is a file.
    const attestations = candidateSteps.filter(
      (step) => step.uses === attest && step.with?.["subject-digest"] !== undefined,
    );
    const roles = [
      "api",
      "worker",
      "web",
      "sandbox",
      "relay",
      "artifact-materializer",
      "artifact-outbox-dispatcher",
      "app-runtime",
      "desktop",
    ];
    // Promoted main CI images keep main CI's provenance.
    const promoted = new Set(["sandbox", "relay", "desktop"]);
    expect(attestations).toHaveLength(roles.length);
    for (const role of roles) {
      const key = role.replaceAll("-", "_");
      const step = attestations.find(
        (candidateStep) =>
          candidateStep.with?.["subject-name"] ===
          `\${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/opengeni-${role}`,
      );
      expect(step, role).toBeDefined();
      expect(step!.with).toEqual({
        "subject-name": `\${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/opengeni-${role}`,
        "subject-digest": `\${{ steps.${role}.outputs.digest }}`,
        "push-to-registry": true,
      });
      // Reused hotfix digests were built, and attested, by an earlier run.
      let condition = `steps.reuse.outputs.${key} != 'true'`;
      if (promoted.has(role)) condition += ` && steps.main-promoted.outputs.${key} != 'true'`;
      if (role === "app-runtime") condition += ` && steps.app-runtime.outputs.digest != ''`;
      expect(step!.if, role).toBe(`\${{ ${condition} }}`);
      const index = candidateSteps.indexOf(step!);
      expect(index, role).toBeGreaterThan(candidateSteps.findIndex((s) => s.id === role));
      // Before the publishing credential is dropped and before any receipt exists.
      expect(index, role).toBeLessThan(anonymous);
      expect(index, role).toBeLessThan(receipt);
    }
    expect(candidate.jobs.candidate?.permissions).toMatchObject({
      attestations: "write",
      "id-token": "write",
    });

    for (const [file, job, firstWrite] of [
      ["release.yml", "images", "Write expected release BOM before alias mutation"],
      ["release-embedded.yml", "release", "Write complete source-bound BOM"],
    ] as const) {
      const parsed = Bun.YAML.parse(await workflow(file)) as PermissionedWorkflow;
      const steps = parsed.jobs[job]?.steps ?? [];
      const chartAttestations = steps.filter((step) => step.uses === attest);
      expect(chartAttestations, file).toHaveLength(1);
      expect(chartAttestations[0]!.with, file).toEqual({
        "subject-name": "${{ env.OPENGENI_RELEASE_OCI_PREFIX }}/charts/opengeni/opengeni",
        "subject-digest": "${{ steps.release-chart.outputs.manifest_digest }}",
        "push-to-registry": true,
      });
      const index = steps.indexOf(chartAttestations[0]!);
      expect(index, file).toBeGreaterThan(steps.findIndex((step) => step.id === "release-chart"));
      expect(index, file).toBeLessThan(stepIndex(parsed, job, firstWrite));
      expect(parsed.jobs[job]?.permissions, file).toMatchObject({
        attestations: "write",
        "id-token": "write",
      });
    }
  });

  test("acceptance imports only an exact protected operator artifact", async () => {
    const acceptance = await workflow("release-acceptance.yml");
    expect(acceptance).toContain(".github/workflows/release-acceptance.yml");
    expect(acceptance).toContain("name: production-acceptance");
    expect(acceptance).toContain("operator_run_id:");
    expect(acceptance).toContain("controller_sha:");
    expect(acceptance).toContain('--controller-sha "$CONTROLLER_SHA"');
    expect(acceptance).toContain("ref: ${{ inputs.controller_sha }}");
    expect(acceptance).toContain('expected_ref="refs/tags/opengeni-release-head-$CONTROLLER_SHA"');
    expect(acceptance).toContain('[ "$GITHUB_WORKFLOW_SHA" = "$CONTROLLER_SHA" ]');
    expect(acceptance).toContain("bun scripts/verify-release-provenance.ts");
    expect(acceptance).toContain("bun scripts/verify-operator-acceptance-provenance.ts");
    expect(acceptance).toContain("bun scripts/assemble-release-acceptance.ts");
    expect(acceptance).toContain("cd .release/controller");
    expect(acceptance).toContain("RELEASE_ACCEPTANCE_OPERATOR_REPOSITORY");
    expect(acceptance).toContain("RELEASE_ACCEPTANCE_OPERATOR_WORKFLOW_PATH");
    expect(acceptance).toContain("RELEASE_ACCEPTANCE_OPERATOR_TOKEN");
    expect(acceptance).toContain("verify-operator-acceptance-provenance.ts");
    expect(acceptance).toContain("assemble-release-acceptance.ts");
    expect(acceptance).toContain("OPERATOR_ARTIFACT_DIGEST#sha256:");
    expect(acceptance).toContain('git merge-base --is-ancestor "$SOURCE_SHA" origin/production');
    expect(acceptance).not.toContain('[ "$(git rev-parse origin/production)" = "$SOURCE_SHA" ]');
    expect(acceptance).not.toContain("operator_artifact_url:");
    expect(acceptance).not.toContain("operator_artifact_sha256:");
    expect(acceptance).toContain("release-acceptance-${{ inputs.source_sha }}");
    expect(acceptance).toContain('"workbench-acceptance.json"');
    expect(acceptance).not.toContain('"evidence/workbench-acceptance.json"');
    const release = await workflow("release.yml");
    expect(release).toContain(".release/acceptance-artifact/files/workbench-acceptance.json");
    expect(release).not.toContain(
      ".release/acceptance-artifact/files/evidence/workbench-acceptance.json",
    );
  });

  test("embedded release publishes only a verified candidate without hosted acceptance claims", async () => {
    const release = await workflow("release-embedded.yml");
    const candidateAdmission = release.indexOf("Admit the candidate before source execution");
    const candidateReceipt = release.indexOf(
      "Download and validate the admitted candidate receipt",
    );
    const sourceInstall = release.indexOf("Install admitted source dependencies");
    const sourceControllerRestore = release.indexOf(
      "Restore the controller after source verification",
    );
    const packagePreparation = release.indexOf("Prepare admitted package bytes for publication");
    const packageControllerRestore = release.indexOf(
      "Restore the controller after package preparation",
    );
    const registryReconcile = release.indexOf("Reconcile npm package identity");
    const runtimeInputs = release.indexOf(
      "Download and verify source-bound artifact runtime inputs",
    );
    const existingReleasePreflight = release.indexOf(
      "Compare an existing immutable distribution before image mutation",
    );
    const imagePromotion = release.indexOf("Promote exact candidate manifests");
    const packageProvenance = release.indexOf("Resolve trusted package publication provenance");
    const packagePublication = release.indexOf("Publish source-bound packages");

    expect(release).toContain("candidate_run_id:");
    expect(release).toContain("controller_sha:");
    expect(release).toContain("ref: ${{ inputs.controller_sha }}");
    expect(release).toContain('--controller-sha "$CONTROLLER_SHA"');
    expect(release).toContain("package_source_sha:");
    expect(release).toContain("package_run_id:");
    expect(release).toContain("bun scripts/verify-release-provenance.ts");
    expect(release).toContain("cd .release/controller");
    expect(release).toContain("needs: source-verification");
    expect(candidateAdmission).toBeGreaterThan(-1);
    expect(candidateReceipt).toBeGreaterThan(candidateAdmission);
    expect(sourceInstall).toBeGreaterThan(candidateReceipt);
    expect(sourceControllerRestore).toBeGreaterThan(sourceInstall);
    expect(packageControllerRestore).toBeGreaterThan(packagePreparation);
    expect(runtimeInputs).toBeGreaterThan(packagePreparation);
    expect(packageControllerRestore).toBeGreaterThan(runtimeInputs);
    expect(existingReleasePreflight).toBeGreaterThan(runtimeInputs);
    expect(release).toContain('artifact_name="artifact-runtime-containers-${SOURCE_SHA}"');
    expect(release).toContain('gh run download "$CANDIDATE_RUN_ID"');
    expect(release).toContain('--source-sha "$SOURCE_SHA"');
    expect(release).toContain("for architecture in amd64 arm64");
    expect(release).toContain("opengeni-artifact-runtime-${SOURCE_SHA}.tgz");
    expect(release).toContain("--sort=name --mtime='UTC 1970-01-01'");
    expect(release).toContain('"$(basename "$archive")"');
    expect(release).toContain("release-bom.json \\");
    expect(release).toContain("--kind package");
    expect(release).toContain("CANDIDATE_ARTIFACT_ID:");
    expect(release).toContain("CANDIDATE_ARTIFACT_DIGEST:");
    expect(release).toContain("CANDIDATE_SOURCE_TREE_SHA:");
    expect(release).toContain("PACKAGE_ARTIFACT_ID:");
    expect(release).toContain("PACKAGE_ARTIFACT_DIGEST:");
    expect(release).toContain("evidence/package-publication-verified.json");
    expect(release).toContain("evidence/package-provenance.json");
    expect(release).toContain("OPENGENI_RELEASE_PACKAGE_BOM_RECEIPT:");
    expect(release).toContain("OPENGENI_RELEASE_PACKAGE_BOM_SOURCE_SHA:");
    expect(release).toContain("OPENGENI_RELEASE_PACKAGE_CLOSURE_ROOT:");
    expect(release).toContain("bun scripts/verify-release-packages.ts");
    expect(release).toContain("bun scripts/release-candidate.ts");
    expect(release).toContain('if [ -n "$EXPECTED_PACKAGES" ]; then');
    expect(release).toContain('candidate_verify_args+=(--expected-packages "$EXPECTED_PACKAGES")');
    expect(release).toContain('bun scripts/release-candidate.ts "${candidate_verify_args[@]}"');
    expect(
      release.match(/--verify "\$GITHUB_WORKSPACE\/evidence\/release-candidate\.json"/g),
    ).toHaveLength(2);
    expect(release).not.toContain("--verify evidence/release-candidate.json");
    expect(release).toContain(
      'bun scripts/release-version.ts "$GITHUB_WORKSPACE/deploy/helm/opengeni/Chart.yaml"',
    );
    expect(release).not.toContain('map(select(.name == "@opengeni/sdk"))');
    expect(release).toContain("bun run test:runtime-embedding-consumer");
    expect(release).toContain("bun run test:publish-consumer");
    expect(release).toContain("uses: changesets/action@");
    expect(release).toContain("OPENGENI_RELEASE_PACKAGE_PHASE: verify");
    expect(release).not.toContain("OPENGENI_RELEASE_PACKAGE_DERIVE_EXPECTED");
    expect(release).toContain("Publish or reconcile the exact candidate chart");
    expect(release).toContain('expected_ref="refs/tags/opengeni-release-head-$CONTROLLER_SHA"');
    expect(release).not.toContain('[ "$GITHUB_SHA" = "$SOURCE_SHA" ]');
    expect(release).toContain(
      'chart_ref="${OPENGENI_RELEASE_OCI_PREFIX}/charts/opengeni/opengeni:${RELEASE_VERSION}"',
    );
    expect(release).toContain('chart_pull_oci="${chart_oci}/opengeni"');
    expect(release).toContain('helm pull "$chart_pull_oci"');
    expect(release).toContain(
      'helm pull "oci://${OPENGENI_RELEASE_OCI_PREFIX}/charts/opengeni/opengeni"',
    );
    expect(release).toContain('helm push "$chart_path" "$chart_oci"');
    expect(release).toContain('--arg reference "$chart_pull_oci"');
    expect(release).toContain("for attempt in $(seq 1 10)");
    expect(release).toContain(
      'resolved_manifest="$(cd .release/controller && bun scripts/resolve-optional-oci-manifest.ts "$chart_ref")"',
    );
    expect(release).toContain('OPENGENI_RELEASE_BOM_CHART="$RELEASE_CHART"');
    expect(release).toContain("bun scripts/resolve-github-release-state.ts");
    expect(release).not.toContain('gh release view "$tag"');
    expect(release).toContain("bun scripts/release-bom.ts");
    expect(release).toContain('export OPENGENI_RELEASE_BOM_SOURCE_SHA="$SOURCE_SHA"');
    expect(release).not.toMatch(/OPENGENI_RELEASE_BOM_CHART=.*\\\n\s*\(cd /);
    expect(release).toContain("evidence/release-bom.json");
    expect(release).toContain('docker logout "$REGISTRY"');
    expect(registryReconcile).toBeGreaterThan(-1);
    expect(packageProvenance).toBeGreaterThan(-1);
    expect(packagePublication).toBeGreaterThan(packageProvenance);
    expect(existingReleasePreflight).toBeGreaterThan(registryReconcile);
    expect(imagePromotion).toBeGreaterThan(registryReconcile);
    expect(imagePromotion).toBeGreaterThan(existingReleasePreflight);
    expect(release.slice(0, imagePromotion)).toContain(
      "Reconcile existing distribution aliases before publication",
    );
    expect(release.slice(0, imagePromotion)).toContain(
      "Reconcile an existing distribution chart before publication",
    );
    expect(release.slice(imagePromotion)).toContain('--tag "${name}:${RELEASE_VERSION}"');
    expect(release.slice(imagePromotion)).toContain('--tag "${name}:sha-${SOURCE_SHA}"');
    expect(release.slice(imagePromotion)).not.toContain('--tag "${name}:latest"');
    expect(release).not.toContain("candidate_receipt_url:");
    expect(release).not.toContain("candidate_receipt_sha256:");
    expect(release).not.toContain("staging_evidence_url");
    expect(release).not.toContain("production_canary_evidence_url");
    expect(release).not.toContain("docker/build-push-action");
    expect(release).not.toContain("docker build ");
    expect(release).not.toContain('--tag "${name}:latest"');
  });

  test("package-only publication is exact-source, CI-gated, and evidence-bound", async () => {
    const publish = await workflow("publish-packages.yml");
    const sourceGate = publish.indexOf("Require successful protected source CI");
    const plan = publish.indexOf("Plan exact package publication");
    const retainedPlan = publish.indexOf("Retain pre-publication package plan");
    const mutation = publish.indexOf("Publish unpublished package versions");
    const reconciliation = publish.indexOf("Reconcile exact registry package identity");

    expect(publish).toContain("expected_packages:");
    expect(publish).not.toContain("OPENGENI_RELEASE_PACKAGE_DERIVE_EXPECTED");
    expect(publish).toContain("checks: read");
    expect(publish).toContain('-f check_name="$name" -f filter=latest');
    expect(publish).not.toContain("check-runs?filter=latest&per_page=100");
    expect(publish).toContain('test "$GITHUB_REF" = "refs/heads/main"');
    expect(publish).toContain('git merge-base --is-ancestor "$SOURCE_SHA" origin/production');
    expect(publish).not.toContain('test "$(git rev-parse origin/production)" = "$SOURCE_SHA"');
    expect(publish).toContain("else max_by(.id)");
    expect(publish).toContain(
      'select(.name == $name and .app.slug == "github-actions" and .conclusion != "skipped")',
    );
    expect(publish).toContain('.status == "completed" and .conclusion == "success"');
    expect(publish).not.toContain("| length == 1");
    for (const required of [
      "Typecheck and unit tests",
      "Deployment artifacts",
      "Workload image builds",
    ]) {
      expect(publish).toContain(required);
    }
    expect(publish).toContain("OPENGENI_RELEASE_PACKAGE_PHASE: plan");
    expect(publish).toContain("OPENGENI_RELEASE_PACKAGE_PHASE: verify");
    expect(publish).toContain("bun scripts/verify-release-packages.ts");
    expect(publish).toContain("actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1");
    expect(publish).toContain("oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6");
    expect(publish).toContain("actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1");
    expect(publish).not.toMatch(/actions\/(?:checkout|setup-node)@v[0-9]/);
    expect(publish).not.toMatch(/oven-sh\/setup-bun@v[0-9]/);
    expect(sourceGate).toBeGreaterThan(-1);
    expect(plan).toBeGreaterThan(sourceGate);
    expect(retainedPlan).toBeGreaterThan(plan);
    expect(mutation).toBeGreaterThan(retainedPlan);
    expect(reconciliation).toBeGreaterThan(mutation);
  });

  test("public registry authentication is portable, short-lived, and version-bound", async () => {
    const candidate = await workflow("release-candidate.yml");
    const release = await workflow("release.yml");
    const embedded = await workflow("release-embedded.yml");
    const login = await action("public-oci-login");
    const loginManifest = Bun.YAML.parse(login) as {
      name?: unknown;
      runs?: { using?: unknown; steps?: unknown };
    };

    expect(candidate).toContain("uses: ./.release/controller/.github/actions/public-oci-login");
    expect(release).toContain("uses: ./.release/controller/.github/actions/public-oci-login");
    expect(embedded).toContain("uses: ./.release/controller/.github/actions/public-oci-login");
    for (const source of [candidate, release, embedded]) {
      expect(source).toContain("OPENGENI_RELEASE_OCI_PREFIX");
      expect(source).toContain("OPENGENI_RELEASE_REGISTRY_AUTH");
      expect(source).toContain("id-token: write");
    }
    expect(loginManifest.name).toBe("Public OCI registry login");
    expect(loginManifest.runs?.using).toBe("composite");
    expect(Array.isArray(loginManifest.runs?.steps)).toBe(true);
    expect(login).toContain('controller_root="$(cd "$GITHUB_ACTION_PATH/../../.." && pwd)"');
    expect(login).toContain(
      'identity="$(cd "$controller_root" && bun scripts/release-registry.ts)"',
    );
    expect(login).toContain("azure-oidc");
    expect(login).toContain("github");
    expect(login).toContain("azure/login@532459ea530d8321f2fb9bb10d1e0bcf23869a43");
    expect(login).toContain("azure/cli@9eb25b8360668fb0ecbafa808d40e2197b2f5f52");
    expect(login).toContain("azcliversion: 2.88.0");
    expect(login).toContain('[ "$actual_version" = "2.88.0" ]');
    expect(login).toContain("--expose-token");
    expect(login).not.toContain("client-secret");
    expect(login).not.toContain("admin-password");
  });

  test("agent publication pins a new release tag to the built source on manual dispatch", async () => {
    const parsed = Bun.YAML.parse(await workflow("agent-release.yml")) as ParsedWorkflow;
    const publish = parsed.jobs.publish!.steps!.find((step) =>
      step.uses?.startsWith("softprops/action-gh-release@"),
    );

    expect(publish).toBeDefined();
    expect(publish!.with?.target_commitish).toBe("${{ github.sha }}");
    expect(publish!.with?.tag_name).toBe("agent-v${{ needs.guard.outputs.version }}");
  });

  test("every agent version that lands on main is published without a hand-pushed tag", async () => {
    // Deployments serve and update Connected Machines to their own build's
    // agent version, so an unpublished version leaves machines behind.
    const parsed = Bun.YAML.parse(await workflow("agent-release.yml")) as {
      on: { push: { branches?: string[]; paths?: string[]; tags?: string[] } };
      concurrency: { "cancel-in-progress"?: boolean; queue?: string };
      jobs: Record<
        string,
        { if?: string; outputs?: Record<string, string>; steps?: WorkflowStep[] }
      >;
    };
    expect(parsed.on.push.branches).toEqual(["main"]);
    expect(parsed.on.push.paths).toEqual(["agent/Cargo.toml"]);
    expect(parsed.on.push.tags).toEqual(["agent-v*"]);
    // A later push waits instead of replacing an earlier pending run.
    expect(parsed.concurrency["cancel-in-progress"]).toBe(false);
    expect(parsed.concurrency.queue).toBe("max");
    expect(parsed.jobs.guard!.outputs?.publish).toBe("${{ steps.v.outputs.publish }}");
    for (const job of ["build", "publish"]) {
      expect(parsed.jobs[job]!.if).toBe("${{ needs.guard.outputs.publish == 'true' }}");
    }

    const guardStep = parsed.jobs.guard!.steps!.find(
      (step) => step.name === "Resolve + verify the version",
    )!;
    const guard = guardStep.run!;
    // Event values reach the script through the environment, never inline.
    expect(guard).not.toContain("${{");
    expect(guardStep.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      REF_TYPE: "${{ github.ref_type }}",
      DISPATCH_VERSION: "${{ github.event.inputs.version }}",
      GH_TOKEN: "${{ github.token }}",
    });
    const directory = mkdtempSync(join(tmpdir(), "agent-release-guard-"));
    try {
      mkdirSync(join(directory, "agent"));
      mkdirSync(join(directory, "bin"));
      writeFileSync(
        join(directory, "agent", "Cargo.toml"),
        '[workspace.package]\nversion = "0.1.158"\n',
      );
      // The stubs record their arguments and answer like `git ls-remote
      // --exit-code` and the releases API for the tag they are asked about.
      writeFileSync(
        join(directory, "bin", "git"),
        '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$FIXTURE_CALLS"\nexit "$FIXTURE_LS_REMOTE_STATUS"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        join(directory, "bin", "curl"),
        '#!/usr/bin/env bash\nprintf \'curl %s\\n\' "${@: -1}" >> "$FIXTURE_CALLS"\n[ "$FIXTURE_RELEASE_STATUS" = fail ] && exit 7\nprintf \'%s\' "$FIXTURE_RELEASE_STATUS"\n',
        { mode: 0o755 },
      );
      let runs = 0;
      const run = (
        event: "push" | "workflow_dispatch",
        refType: "branch" | "tag",
        refName: string,
        lsRemote: number,
        release: "200" | "404" | "500" | "fail" = "404",
      ) => {
        runs += 1;
        const output = join(directory, `output-${runs}`);
        const calls = join(directory, `calls-${runs}`);
        writeFileSync(output, "");
        writeFileSync(calls, "");
        const result = spawnSync("bash", ["-c", guard], {
          cwd: directory,
          encoding: "utf8",
          env: {
            PATH: `${join(directory, "bin")}:${process.env.PATH}`,
            GITHUB_OUTPUT: output,
            GITHUB_REF_NAME: refName,
            GITHUB_API_URL: "https://api.github.test",
            GITHUB_REPOSITORY: "owner/repo",
            EVENT_NAME: event,
            REF_TYPE: refType,
            DISPATCH_VERSION: "0.1.158",
            GH_TOKEN: "fixture-token",
            FIXTURE_CALLS: calls,
            FIXTURE_LS_REMOTE_STATUS: String(lsRemote),
            FIXTURE_RELEASE_STATUS: release,
          },
        });
        return {
          status: result.status,
          stderr: result.stderr,
          outputs: readFileSync(output, "utf8"),
          calls: readFileSync(calls, "utf8"),
        };
      };
      const releaseLookup =
        "curl https://api.github.test/repos/owner/repo/releases/tags/agent-v0.1.158\n";
      const tagLookup = "ls-remote --exit-code --tags origin refs/tags/agent-v0.1.158\n";
      // A main push whose version has no release and no tag publishes it.
      expect(run("push", "branch", "main", 2, "404")).toMatchObject({
        status: 0,
        outputs: "version=0.1.158\npublish=true\n",
        calls: releaseLookup + tagLookup,
      });
      // An already released version is left alone.
      expect(run("push", "branch", "main", 0, "200")).toMatchObject({
        status: 0,
        outputs: "version=0.1.158\npublish=false\n",
        calls: releaseLookup,
      });
      // A tag whose own run never released it fails loudly instead of skipping.
      const orphanTag = run("push", "branch", "main", 0, "404");
      expect(orphanTag.status).not.toBe(0);
      expect(orphanTag.outputs).toBe("");
      expect(orphanTag.stderr).toContain("exists without a release");
      // Lookups that fail are not mistaken for a missing release.
      for (const [lsRemote, release] of [
        [128, "404"],
        [2, "500"],
        [2, "fail"],
      ] as const) {
        const failed = run("push", "branch", "main", lsRemote, release);
        expect(failed.status).not.toBe(0);
        expect(failed.outputs).toBe("");
      }
      // Tag pushes and manual dispatch keep their exact-version check.
      expect(run("push", "tag", "agent-v0.1.158", 2)).toMatchObject({
        status: 0,
        outputs: "version=0.1.158\npublish=true\n",
      });
      expect(run("push", "tag", "agent-v0.1.159", 2).status).not.toBe(0);
      expect(run("workflow_dispatch", "branch", "main", 2)).toMatchObject({
        status: 0,
        outputs: "version=0.1.158\npublish=true\n",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("standalone macOS agent signing keeps the same stable identity as the app", async () => {
    const parsed = Bun.YAML.parse(await workflow("agent-release.yml")) as ParsedWorkflow;
    const steps = parsed.jobs.build!.steps!;
    for (const name of [
      "macOS codesign + notarize (if creds present)",
      "macOS assemble + sign + notarize .app bundle (if creds present)",
    ]) {
      const step = steps.find((candidate) => candidate.name === name);
      expect(step?.run).toContain("--binary-identifier ai.opengeni.agent");
    }
    // The LaunchAgent names this bundle in AssociatedBundleIdentifiers so macOS
    // attributes the background item to the app, not the signing developer.
    const bundle = steps.find(
      (candidate) =>
        candidate.name === "macOS assemble + sign + notarize .app bundle (if creds present)",
    );
    expect(bundle?.run).toContain(
      "<key>CFBundleIdentifier</key><string>ai.opengeni.agent</string>",
    );
    const launchd = await readFile(
      resolve(root, "agent/crates/opengeni-agent-platform/src/service.rs"),
      "utf8",
    );
    expect(launchd).toContain('pub const MACOS_APP_BUNDLE_ID: &str = "ai.opengeni.agent";');
  });

  test("agent publication creates only immutable-compatible versioned releases", async () => {
    const agentRelease = await workflow("agent-release.yml");

    expect(agentRelease).toContain("https://app.opengeni.ai/install.sh");
    expect(agentRelease).toContain("https://app.opengeni.ai/install.ps1");
    expect(agentRelease).not.toContain("https://get.opengeni.ai/install.");

    expect(agentRelease).toContain(
      "uses: softprops/action-gh-release@8a0cd651e5b2365bd640854a3fa5dfc70e4875f3",
    );
    expect(agentRelease).not.toContain("softprops/action-gh-release@v2");
    expect(agentRelease).toContain("tag_name: agent-v${{ needs.guard.outputs.version }}");
    expect(agentRelease).toContain("OPENGENI_AGENT_STABLE_VERSION");
    expect(agentRelease).toContain("Build and sign the stable update manifest");
    expect(agentRelease).toContain("dist/manifest.json.minisig");
    expect(agentRelease).toContain("rollout_percent 100");
    expect(agentRelease).toContain("Require the release signing key");
    expect(agentRelease).toContain('NOTARY_ARCHIVE="${{ matrix.asset }}.notary.zip"');
    expect(agentRelease).toContain(
      'ditto -c -k --keepParent "${{ matrix.asset }}" "$NOTARY_ARCHIVE"',
    );
    // Submits once, asks again after a failed status request, and passes only
    // what Apple accepted (scripts/notarize-apple-archive.test.ts).
    for (const archive of ['"$NOTARY_ARCHIVE"', '"OpenGeni-Agent.app.zip"']) {
      expect(agentRelease).toContain(
        `bash scripts/notarize-apple-archive.sh /tmp/asc.json ${archive}`,
      );
    }
    expect(agentRelease).not.toContain(
      'notarize-apple-archive.sh /tmp/asc.json "${{ matrix.asset }}"',
    );
    expect(agentRelease).not.toContain("rcodesign notary-");
    const macHelperBuild = agentRelease.slice(
      agentRelease.indexOf("Build interaction helpers (macOS universal)"),
      agentRelease.indexOf("Intel cargo test (macOS coverage)"),
    );
    const armCompile = macHelperBuild.indexOf("bun build --compile --target=bun-darwin-arm64");
    const armSign = macHelperBuild.indexOf("codesign --force --sign - opengeni-browserd-arm64");
    const armVerify = macHelperBuild.indexOf("codesign --verify --strict opengeni-browserd-arm64");
    const universalBrowserd = macHelperBuild.indexOf(
      "lipo -create opengeni-browserd-x64 opengeni-browserd-arm64",
    );
    const armEmbed = macHelperBuild.indexOf(
      'OPENGENI_EMBEDDED_BROWSERD="$GITHUB_WORKSPACE/opengeni-browserd-arm64"',
    );
    expect(armCompile).toBeGreaterThan(-1);
    expect(armSign).toBeGreaterThan(armCompile);
    expect(armVerify).toBeGreaterThan(armSign);
    expect(universalBrowserd).toBeGreaterThan(armVerify);
    expect(armEmbed).toBeGreaterThan(armVerify);
    const finalBundleArchive = agentRelease.lastIndexOf(
      'ditto -c -k --keepParent "$APP" "OpenGeni-Agent.app.zip"',
    );
    const finalBundleValidation = agentRelease.indexOf(
      'ditto -x -k "OpenGeni-Agent.app.zip" "$VERIFY_DIR"',
      finalBundleArchive,
    );
    expect(finalBundleArchive).toBeGreaterThan(-1);
    expect(finalBundleValidation).toBeGreaterThan(finalBundleArchive);
    for (const executable of [
      "Contents/MacOS/opengeni-agent",
      "Contents/Helpers/opengeni-browserd",
      "Contents/Helpers/opengeni-computer-native",
    ]) {
      expect(agentRelease.slice(finalBundleValidation)).toContain(executable);
    }
    expect(agentRelease.slice(finalBundleValidation)).toContain(
      "Contents/Resources/OpenGeni-Agent.icns",
    );
    expect(agentRelease).toContain(
      "<key>CFBundleIconFile</key><string>OpenGeni-Agent.icns</string>",
    );
    expect(agentRelease.slice(finalBundleValidation)).toContain(
      'codesign --verify --deep --strict "$VERIFY_DIR/$APP"',
    );
    expect(agentRelease).not.toContain("manifest publish is wired via");
    expect(agentRelease).not.toContain("gh release delete");
    expect(agentRelease).not.toContain("gh release create agent-latest");
    expect(agentRelease).not.toContain("releases/download/agent-latest");
  });

  test("linux agent release embeds a glibc browserd sidecar", async () => {
    const agentRelease = await workflow("agent-release.yml");

    expect(agentRelease).toContain("Build interaction helpers (Linux glibc)");
    expect(agentRelease).toContain("bun_target=bun-linux-x64;");
    expect(agentRelease).toContain("bun_target=bun-linux-arm64;");
    expect(agentRelease).toContain("linux browserd must use the glibc dynamic linker");
    expect(agentRelease).not.toContain("bun-linux-x64-musl");
    expect(agentRelease).not.toContain("bun-linux-arm64-musl");
    expect(agentRelease).not.toContain("OPENGENI_BROWSERD_TARGET_MUSL=true");
    expect(agentRelease).not.toContain("Build interaction helpers (Linux musl)");
  });

  test("Windows ARM64 is built natively before signing, and unsigned artifacts are never published", async () => {
    const release = Bun.YAML.parse(await workflow("agent-release.yml")) as ParsedWorkflow;
    const native = Bun.YAML.parse(await workflow("agent-windows-arm64.yml")) as ParsedWorkflow;
    const signingDownload = release.jobs.build!.steps!.find(
      (step) => step.name === "Download the native Windows ARM64 build for signing",
    );
    const publishDownload = release.jobs.publish!.steps!.find(
      (step) => step.name === "Download all artifacts",
    );
    expect(signingDownload?.with?.["artifact-ids"]).toBe(
      "${{ needs.windows-arm64.outputs.artifact-id }}",
    );
    expect(publishDownload?.with?.pattern).toBe("opengeni-agent-*");
    const steps = native.jobs.build!.steps!;
    const smoke = steps.findIndex(
      (step) => step.name === "Start the runtime from the standalone agent",
    );
    const upload = steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact@"));
    expect(smoke).toBeGreaterThanOrEqual(0);
    expect(upload).toBeGreaterThan(smoke);
    expect(steps[upload]?.with?.name).toStartWith("agent-windows-arm64-unsigned-");
  });

  test("release-state parsing accepts a valid absent release without weakening type checks", async () => {
    const candidate = await workflow("release-candidate.yml");
    const release = await workflow("release.yml");
    const embedded = await workflow("release-embedded.yml");
    const parser =
      `release_exists="$(jq -er '.releaseExists | if type == "boolean" ` +
      `then tostring else error("releaseExists must be boolean") end' <<<"$state")"`;

    expect(candidate.match(/release_exists=/g)).toHaveLength(2);
    expect(release.match(/release_exists=/g)).toHaveLength(2);
    expect(embedded.match(/release_exists=/g)).toHaveLength(1);
    for (const source of [candidate, release, embedded]) {
      expect(source).toContain(parser);
      expect(source).not.toContain("jq -er .releaseExists");
    }

    const falseResult = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
state='{"releaseExists":false}'
${parser}
test "$release_exists" = "false"`,
      ],
      { encoding: "utf8" },
    );
    expect(falseResult.status, falseResult.stderr).toBe(0);

    const invalidResult = spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail
state='{"releaseExists":"false"}'
${parser}`,
      ],
      { encoding: "utf8" },
    );
    expect(invalidResult.status).not.toBe(0);
  });

  test("ordinary CI builds the same eight physical image roles", async () => {
    const ci = await workflow("ci.yml");
    const parsed = Bun.YAML.parse(ci) as { jobs: Record<string, { steps: Array<unknown> }> };
    const imagesJob = ci.slice(ci.indexOf("\n  api-image:\n"));

    for (const identity of [
      "target: api",
      "target: worker",
      "target: web",
      "target: artifact-materializer",
      "target: artifact-outbox-dispatcher",
      "file: docker/sandbox.Dockerfile",
      "file: agent/crates/opengeni-relay/Dockerfile",
      "file: docker/app-runtime.Dockerfile",
    ]) {
      expect(imagesJob).toContain(identity);
    }
    expect(imagesJob).toContain("docker/setup-qemu-action@");
    // Every role is published for both architectures from a main push. Batch
    // and PR builds may build an emulation-heavy role for amd64 only, but only
    // behind the exact main-push condition that restores both platforms.
    const bothPlatforms =
      /platforms: (?:linux\/amd64,linux\/arm64|\$\{\{ github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && 'linux\/amd64,linux\/arm64' \|\| 'linux\/amd64' \}\})\n/g;
    // Eight roles, plus the sandbox image's runtime-independent warm build.
    expect(imagesJob.match(bothPlatforms)).toHaveLength(9);

    const imageSteps = [
      "api-image",
      "worker-image",
      "web-image",
      "artifact-materializer-image",
      "artifact-outbox-dispatcher-image",
      "app-runtime-image",
      "relay-image",
      "sandbox-image",
    ].flatMap((jobName) =>
      parsed.jobs[jobName]!.steps.filter(
        (step): step is { name: string; uses: string; with: Record<string, string> } =>
          typeof step === "object" &&
          step !== null &&
          "uses" in step &&
          step.uses === "./.github/actions/docker-build-retry" &&
          // Warm builds export nothing; asserted separately below.
          (step as { with: Record<string, string> }).with.outputs !== "type=cacheonly",
      ).map((step) => ({
        jobName,
        name: step.name,
        step,
        fingerprint: createHash("sha256").update(JSON.stringify(step)).digest("hex"),
      })),
    );
    expect(imageSteps.map(({ step: _step, ...identity }) => identity)).toEqual([
      {
        jobName: "api-image",
        name: "Build API image",
        fingerprint: "bbe389aea6a778c1bde3bb8199ae41448d2534b89056468ed8d19aaebdefa020",
      },
      {
        jobName: "worker-image",
        name: "Build worker image",
        fingerprint: "babcb4ccc8e913886b06a4466e6621d5db8b96ed463d90e2a0dae79f7975d389",
      },
      {
        jobName: "web-image",
        name: "Build web image",
        fingerprint: "d37125364ee0158b27625122a7572776289a8750531324e86360b42ea039242e",
      },
      {
        jobName: "artifact-materializer-image",
        name: "Build artifact materializer image",
        fingerprint: "455cdc5a5b4540aa1f630f7170387ac39c142f4c93327b39bb89fcde1d59e71f",
      },
      {
        jobName: "artifact-outbox-dispatcher-image",
        name: "Build artifact outbox dispatcher image",
        fingerprint: "3d945a5aed73e7c4461e8fc92a7b725eb85925a8933d270ab8c9618afbf15318",
      },
      {
        jobName: "app-runtime-image",
        name: "Build app runtime image",
        fingerprint: "225da07a50ce4420f5684f97e60b01f32fcf66c4deff230dcaa7942968c99bce",
      },
      {
        jobName: "relay-image",
        name: "Build relay image",
        fingerprint: "35c0c7574eb22b5b48262b4fc562316b9d91b48ca2c86cd1ef0246700b537d54",
      },
      {
        jobName: "sandbox-image",
        name: "Build headless sandbox image",
        fingerprint: "429a234263c44d6b89dacd4ee71a2a9589241c245b3725b928fd52af0376f021",
      },
    ]);

    // The sandbox images' warm builds must hit for every layer the runtime
    // inputs do not change: the same Dockerfile, platforms, build arguments,
    // context and cache, without the runtime inputs context and exporting
    // nothing. The final build alone adds the verified runtime inputs.
    for (const [jobName, finalId] of [
      ["sandbox-image", "sandbox_image"],
      ["desktop-image", "desktop_image"],
    ] as const) {
      const steps = parsed.jobs[jobName]!.steps as Array<{
        id?: string;
        name?: string;
        uses?: string;
        run?: string;
        env?: Record<string, string>;
        with?: Record<string, string>;
      }>;
      const finalBuild = steps.find((step) => step.id === finalId)!;
      const warmBuilds = steps.filter((step) => step.with?.outputs === "type=cacheonly");
      expect(warmBuilds).toHaveLength(1);
      const warm = warmBuilds[0]!;
      expect(warm.uses).toBe(finalBuild.uses);
      for (const key of ["context", "file", "platforms", "cache-from"])
        expect(warm.with?.[key], `${jobName} ${key}`).toBe(finalBuild.with?.[key]);
      // The final build also requires the runtime inputs it downloaded, so
      // missing inputs fail it instead of yielding an image without the
      // runtime. The Dockerfiles declare that argument only for the runtime
      // layer, which the warm build cannot reuse anyway.
      const buildArgs = (step: typeof warm) =>
        String(step.with?.["build-args"]).trim().split(/\r?\n/);
      expect(buildArgs(finalBuild), jobName).toEqual([
        ...buildArgs(warm),
        "OPENGENI_REQUIRE_ARTIFACT_RUNTIME=true",
      ]);
      expect(warm.with?.push).toBeUndefined();
      expect(warm.with?.["cache-to"]).toBeUndefined();
      expect(warm.with?.["build-contexts"]).toBeUndefined();
      expect(finalBuild.with?.["build-contexts"]).toBe(
        "artifact-runtime-inputs=${{ runner.temp }}/artifact-runtime",
      );
      const wait = steps.find((step) => step.id === "runtime_inputs")!;
      const order = [warm, wait, finalBuild].map((step) => steps.indexOf(step));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(wait.run).toEndWith('--path "$RUNNER_TEMP/artifact-runtime"');
    }

    // Layer caches live in each role's public GHCR package, written only by a
    // main push, so they never count against the repository's Actions cache.
    const expectedCachePackages = new Map([
      ["Build API image", "opengeni-api"],
      ["Build worker image", "opengeni-worker"],
      ["Build artifact materializer image", "opengeni-artifact-materializer"],
      ["Build artifact outbox dispatcher image", "opengeni-artifact-outbox-dispatcher"],
      ["Build app runtime image", "opengeni-app-runtime"],
      ["Build web image", "opengeni-web"],
      ["Build relay image", "opengeni-relay"],
      ["Build headless sandbox image", "opengeni-sandbox"],
    ]);
    const hasCompleteCacheContract = (
      steps: Array<{ name: string; step: { with: Record<string, string> } }>,
    ) =>
      steps.every(({ name, step }) => {
        const pkg = expectedCachePackages.get(name);
        const ref = `ghcr.io/cloudgeni-ai/${pkg}:ci-buildcache`;
        return (
          pkg !== undefined &&
          step.with["cache-from"] === `type=registry,ref=${ref}` &&
          step.with["cache-to"] ===
            `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && 'type=registry,ref=${ref},mode=min,image-manifest=true,oci-mediatypes=true,ignore-error=true' || '' }}`
        );
      });

    expect(hasCompleteCacheContract(imageSteps)).toBe(true);
    const missingExporter = structuredClone(imageSteps);
    delete missingExporter[0]!.step.with["cache-to"];
    expect(hasCompleteCacheContract(missingExporter)).toBe(false);
    const unconditionalPullRequestExporter = structuredClone(imageSteps);
    unconditionalPullRequestExporter[0]!.step.with["cache-to"] =
      "type=registry,ref=ghcr.io/cloudgeni-ai/opengeni-api:ci-buildcache,mode=min,image-manifest=true,oci-mediatypes=true,ignore-error=true";
    expect(hasCompleteCacheContract(unconditionalPullRequestExporter)).toBe(false);
    // No workflow image build may return to the Actions cache.
    expect(ci).not.toContain("type=gha");
    // Only a main push holds GHCR credentials in the image jobs, so no other
    // ref can write the shared layer caches or the canary images.
    for (const imageJob of [
      ...new Set(imageSteps.map(({ jobName }) => jobName)),
      "desktop-image",
    ]) {
      const logins = (parsed.jobs[imageJob]!.steps as Array<{ uses?: string; if?: string }>).filter(
        (step) => step.uses?.startsWith("docker/login-action@"),
      );
      expect(logins, imageJob).toHaveLength(1);
      expect(logins[0]!.if, imageJob).toBe(
        "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
      );
    }
  });
});
