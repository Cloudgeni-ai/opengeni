import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const exactCiSource =
  "${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}";

type CiStep = Readonly<{
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Readonly<Record<string, string>>;
  "continue-on-error"?: boolean;
  with?: Readonly<Record<string, unknown>>;
}>;

type CiJob = Readonly<{
  if?: string;
  steps?: readonly CiStep[];
  with?: Readonly<Record<string, unknown>>;
}>;

describe("artifact runtime workflow contract", () => {
  test("required package contracts prepare the real report runtime and fail closed on PostgreSQL", async () => {
    const source = await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8");
    const parsed = Bun.YAML.parse(source) as { jobs: Record<string, CiJob> };
    const job = parsed.jobs["package-contracts"]!;
    expect(job.if).toContain("needs.plan.outputs.build_count != '0'");
    const steps = job.steps!;
    const toolchain = steps.findIndex(
      (step) => step.run === "bun scripts/artifact-kernel-rust.ts ensure",
    );
    const delivery = steps.findIndex((step) => step.name === "Native report delivery contracts");
    expect(toolchain).toBeGreaterThanOrEqual(0);
    expect(delivery).toBeGreaterThan(toolchain);
    const step = steps[delivery]!;
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
    expect(step.env).toEqual({
      NODE_ENV: "development",
      OPENGENI_REQUIRE_REAL_DB: "1",
      OPENGENI_MIGRATION_APPLICATION_DATABASE_ROLES: "opengeni_app",
      OPENGENI_ARTIFACT_DEVELOPMENT_RUNTIME_MANIFEST:
        "${{ github.workspace }}/.opengeni/artifact-runtime-report-ci/installation.development.json",
      OPENGENI_ARTIFACT_TOOL_ENTRY:
        "${{ github.workspace }}/.opengeni/artifact-runtime-report-ci/skill-facade-entry.mjs",
    });
    expect(step.run).toBe(`set -euo pipefail
bun scripts/prepare-development-artifact-runtime.ts \\
  --repository-root "$GITHUB_WORKSPACE" \\
  --output "$GITHUB_WORKSPACE/.opengeni/artifact-runtime-report-ci"
bun test --timeout 30000 ./apps/api/test/native-report-delivery.test.ts \\
  ./apps/api/test/native-spreadsheet-transaction-order.test.ts
`);
    const unitSteps = parsed.jobs["unit-shards"]!.steps!;
    expect(unitSteps.some((candidate) => candidate.run?.includes("artifact-kernel-rust"))).toBe(
      false,
    );
    expect(
      unitSteps.some((candidate) =>
        candidate.run?.includes("prepare-development-artifact-runtime"),
      ),
    ).toBe(false);
  });

  test("keeps byte-hashed kernel sources identical on every checkout platform", async () => {
    const attributes = await readFile(resolve(root, ".gitattributes"), "utf8");
    expect(attributes.split(/\r?\n/u)).toContain(
      "packages/artifact-tool/kernel/** text=auto eol=lf",
    );
  });

  test("keeps Cargo output outside the read-only canonical source mount", async () => {
    const [wrapper, build] = await Promise.all([
      readFile(resolve(root, "scripts/rebuild-artifact-kernel-wasm-packages.ts"), "utf8"),
      readFile(
        resolve(root, "packages/artifact-tool/kernel/bindings/wasm/scripts/build.sh"),
        "utf8",
      ),
    ]);
    expect(wrapper).toContain('const canonicalTarget = "/tmp/opengeni-artifact-wasm-target-v1"');
    expect(wrapper).toContain("`CARGO_TARGET_DIR=${canonicalTarget}`");
    expect(build).toContain('cargo_target_dir=${CARGO_TARGET_DIR:-"$crate_dir/target"}');
    expect(build).toContain(
      'wasm_path="$cargo_target_dir/wasm32-unknown-unknown/release/opengeni_artifact_kernel_wasm.wasm"',
    );
  });

  test("retains canonical mismatch diagnostics without bypassing the required byte gate", async () => {
    const source = await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8");
    const parsed = Bun.YAML.parse(source) as { permissions: unknown; jobs: Record<string, CiJob> };
    const steps = parsed.jobs["package-contracts"]!.steps!;
    const rebuildIndex = steps.findIndex(
      (step) => step.name === "Reproduce committed modality WASM packages from clean Rust sources",
    );
    const rebuild = steps[rebuildIndex]!;
    expect(rebuild.id).toBe("modality-wasm-rebuild");
    expect(rebuild.run).toContain("scripts/rebuild-artifact-kernel-wasm-packages.ts --check");
    expect(rebuild.run).toContain("--diagnostic-output .opengeni/ci-canonical-modality-wasm");
    expect(rebuild["continue-on-error"]).toBeUndefined();
    expect(rebuild.if).toBeUndefined();
    const upload = steps[rebuildIndex + 1]!;
    expect(upload.name).toBe("Retain failed canonical modality WASM rebuild");
    expect(upload.if).toBe("${{ failure() && steps.modality-wasm-rebuild.outcome == 'failure' }}");
    expect(upload.uses).toBe("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
    expect(upload.with?.path).toBe(".opengeni/ci-canonical-modality-wasm");
    expect(upload.with?.["include-hidden-files"]).toBe(true);
    expect(upload.with?.["retention-days"]).toBe(3);
    expect(upload.with?.name).toContain("github.event.pull_request.head.sha");
  });

  test("aggregates only eight OS-smoked targets and proves both OCI architectures", async () => {
    const source = await readFile(resolve(root, ".github/workflows/artifact-runtime.yml"), "utf8");
    const parsed = Bun.YAML.parse(source) as {
      permissions: Record<string, string>;
      jobs: Record<
        string,
        {
          needs?: string[];
          "runs-on"?: string;
          strategy?: { failFast?: boolean; matrix?: { target?: string } };
        }
      >;
    };

    expect(parsed.permissions).toEqual({ contents: "read" });
    expect(source).not.toContain("secrets.");
    expect(source).not.toContain("pull_request_target");
    // Only a batch passes files reused from main (scripts/ci/reuse-mac-runtime.ts),
    // and only the two macOS builds may be left out for them.
    const linuxAndWindows = '"linux-x64-gnu","linux-arm64-gnu","win32-x64-msvc"';
    expect(parsed.jobs.native?.strategy?.matrix?.target).toBe(
      `\${{ fromJSON(inputs.reused_mac_artifact == '' && '["darwin-x64","darwin-arm64",${linuxAndWindows}]' || '[${linuxAndWindows}]') }}`,
    );
    const runners = /fromJSON\('(.+)'\)\[matrix\.target\]/u.exec(
      parsed.jobs.native?.["runs-on"] ?? "",
    );
    expect(JSON.parse(runners![1]!)).toEqual({
      "darwin-x64": "macos-26-intel",
      "darwin-arm64": "macos-26",
      "linux-x64-gnu": "ubuntu-24.04",
      "linux-arm64-gnu": "ubuntu-24.04-arm",
      "win32-x64-msvc": "windows-latest",
    });
    expect(source.match(/target: linux-[a-z0-9]+-musl$/gmu)).toHaveLength(2);
    expect(source).toContain("bun scripts/build-artifact-runtime-target.ts --target wasm-web");
    expect(source).toContain('--target "$TARGET" --output /output/runtime');
    expect(source).toContain("path: ${{ runner.temp }}/artifact-runtime-assets/runtime");
    expect(source).toContain('artifact-kernel-build-receipt.json -type f | wc -l)" -eq 8');
    expect(source).toContain("--target all");
    expect(source).toContain("--platform linux/amd64,linux/arm64");
    expect(source).toContain("--target artifact-runtime-base");
    expect(source).toContain("runtime-cli-entry.ts doctor --json");
    expect(source).toContain("retention-days: 3");
    expect(source).toContain("include-hidden-files: true");
    expect(parsed.jobs.aggregate?.needs).toEqual(["native", "musl", "wasm"]);
  });

  test("CI and immutable candidate consume only the run-local verified bundle", async () => {
    const [ci, candidate, browserAcceptance] = await Promise.all([
      readFile(resolve(root, ".github/workflows/ci.yml"), "utf8"),
      readFile(resolve(root, ".github/workflows/release-candidate.yml"), "utf8"),
      // Batch's browser acceptance job, which ci.yml and pr-ci.yml both call.
      readFile(resolve(root, ".github/workflows/ci-browser-acceptance.yml"), "utf8"),
    ]);
    for (const source of [ci, candidate]) {
      expect(source).toContain("uses: ./.github/workflows/artifact-runtime.yml");
      expect(source).toContain("needs.artifact-runtime.outputs.artifact_name");
      expect(source).toContain("path: .release/artifact-runtime");
    }
    expect(candidate).toContain("cancel-in-progress: false");
    expect(ci).toContain("github.event_name != 'workflow_dispatch'");
    expect(ci).toContain("uses: ./.github/workflows/ci-browser-acceptance.yml");
    expect(browserAcceptance).toContain(
      "browsers: ${{ matrix.lane == 'workbench' && 'chromium firefox webkit' || matrix.lane == 'accounts' && matrix.engine || 'chromium' }}",
    );
    for (const suite of [
      "artifact-spreadsheet-canvas.browser.e2e.ts",
      "artifact-spreadsheet-scroll.browser.e2e.ts",
      "artifact-static-renderer.browser.e2e.ts",
      "editable-artifacts.browser.e2e.ts",
    ]) {
      expect(browserAcceptance).toContain(suite);
    }
  });

  test("pins PR runtime production and every runtime consumer to the exact head", async () => {
    const source = await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8");
    const parsed = Bun.YAML.parse(source) as { jobs: Record<string, CiJob> };

    expect(parsed.jobs["artifact-runtime"]?.with?.source_sha).toBe(exactCiSource);

    const runtimeConsumers = [
      parsed.jobs["api-image"],
      parsed.jobs["batch-api-image"],
      parsed.jobs["artifact-materializer-image"],
    ];
    for (const job of runtimeConsumers) {
      expect(job?.steps?.find((step) => step.name === "Check out repository")?.with?.ref).toBe(
        exactCiSource,
      );
      expect(
        job?.steps?.find((step) => step.name === "Download exact artifact runtime inputs")?.with
          ?.name,
      ).toBe("${{ needs.artifact-runtime.outputs.artifact_name }}");
    }
    // The sandbox images start before artifact-runtime finishes and wait in
    // the job for the artifact it uploads, by its exact name, in this run.
    const runtimeWorkflow = Bun.YAML.parse(
      await readFile(resolve(root, ".github/workflows/artifact-runtime.yml"), "utf8"),
    ) as { jobs: Record<string, CiJob> };
    const upload = runtimeWorkflow.jobs.aggregate?.steps?.find(
      (step) => step.name === "Upload verified runtime inputs",
    );
    expect(upload?.with?.name).toBe("artifact-runtime-containers-${{ inputs.source_sha }}");
    for (const jobName of ["sandbox-image", "desktop-image"]) {
      const job = parsed.jobs[jobName];
      expect(job?.steps?.find((step) => step.name === "Check out repository")?.with?.ref).toBe(
        exactCiSource,
      );
      const wait = job?.steps?.find(
        (step) => step.name === "Wait for and download exact artifact runtime inputs",
      );
      expect(wait?.env?.SOURCE_SHA).toBe(exactCiSource);
      // The wait itself downloads the artifact into the directory the image
      // build reads: the run's listing can show it before a lookup by name,
      // such as actions/download-artifact's, finds it.
      expect(wait?.run).toBe(
        `bun scripts/ci/wait-for-run-artifact.ts --name "artifact-runtime-containers-$SOURCE_SHA" --producer "${parsed.jobs["artifact-runtime"]?.name}" --path "$RUNNER_TEMP/artifact-runtime"`,
      );
      expect(
        job?.steps?.some((step) => step.uses?.startsWith("actions/download-artifact@")),
        jobName,
      ).toBe(false);
    }

    const serverBuilds = [
      ["api-image", "api_image"],
      ["worker-image", "worker_image"],
      ["web-image", "web_image"],
      ["artifact-materializer-image", "artifact_materializer_image"],
      ["artifact-outbox-dispatcher-image", "artifact_outbox_dispatcher_image"],
    ].map(([jobName, stepId]) =>
      parsed.jobs[jobName]?.steps?.find(
        (step) => step.uses === "./.github/actions/docker-build-retry" && step.id === stepId,
      ),
    );
    expect(serverBuilds.map((step) => step?.id)).toEqual([
      "api_image",
      "worker_image",
      "web_image",
      "artifact_materializer_image",
      "artifact_outbox_dispatcher_image",
    ]);
    for (const step of serverBuilds) {
      const buildArgs = step?.with?.["build-args"];
      expect(typeof buildArgs).toBe("string");
      expect(buildArgs).toContain(`OPENGENI_SERVER_VERSION=sha-${exactCiSource}`);
    }
    expect(serverBuilds.find((step) => step?.id === "web_image")?.with?.["build-args"]).toContain(
      `OPENGENI_DEPLOYMENT_REVISION=${exactCiSource}`,
    );

    const sandboxBuild = parsed.jobs["sandbox-image"]?.steps?.find(
      (step) => step.id === "sandbox_image",
    );
    // The exact source, and missing runtime inputs fail the build.
    const exactRuntimeBuildArgs = `OPENGENI_SOURCE_SHA=${exactCiSource}\nOPENGENI_REQUIRE_ARTIFACT_RUNTIME=true\n`;
    expect(sandboxBuild?.with?.["build-args"]).toBe(exactRuntimeBuildArgs);
    const desktopBuild = parsed.jobs["desktop-image"]?.steps?.find(
      (step) => step.id === "desktop_image",
    );
    expect(desktopBuild?.with?.["build-args"]).toBe(exactRuntimeBuildArgs);
  });

  test("desktop publish consumes the same verified runtime bundle as the headless sandbox", async () => {
    const source = await readFile(
      resolve(root, ".github/workflows/publish-desktop-image.yml"),
      "utf8",
    );
    const parsed = Bun.YAML.parse(source) as {
      jobs: Record<
        string,
        {
          needs?: string | string[];
          uses?: string;
          with?: Readonly<Record<string, unknown>>;
          steps?: readonly CiStep[];
        }
      >;
    };

    expect(parsed.jobs["artifact-runtime"]?.uses).toBe("./.github/workflows/artifact-runtime.yml");
    expect(parsed.jobs["artifact-runtime"]?.with?.source_sha).toBe("${{ github.sha }}");
    expect(parsed.jobs["desktop-image"]?.needs).toBe("artifact-runtime");
    expect(
      parsed.jobs["desktop-image"]?.steps?.find(
        (step) => step.name === "Download exact artifact runtime inputs",
      )?.with?.name,
    ).toBe("${{ needs.artifact-runtime.outputs.artifact_name }}");
    expect(
      parsed.jobs["desktop-image"]?.steps?.find(
        (step) => step.name === "Download exact artifact runtime inputs",
      )?.with?.path,
    ).toBe(".release/artifact-runtime");
    expect(
      parsed.jobs["desktop-image"]?.steps?.find((step) => step.id === "desktop_image")?.with?.[
        "build-args"
      ],
    ).toBe("OPENGENI_SOURCE_SHA=${{ github.sha }}");
    const desktopBuild = parsed.jobs["desktop-image"]?.steps?.find(
      (step) => step.id === "desktop_image",
    );
    expect(desktopBuild?.with?.labels).toContain(
      "org.opencontainers.image.revision=${{ github.sha }}",
    );
    expect(desktopBuild?.with?.labels).toContain(
      "org.opencontainers.image.source=https://github.com/${{ github.repository }}",
    );
  });
});
