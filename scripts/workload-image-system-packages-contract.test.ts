import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function stage(source: string, name: string): string {
  const marker = new RegExp(`^FROM\\s+.+\\s+AS\\s+${name}$`, "mu");
  const match = marker.exec(source);
  if (!match) return "";
  const next = source.slice(match.index + match[0].length).search(/^FROM\s+/mu);
  return next < 0
    ? source.slice(match.index)
    : source.slice(match.index, match.index + match[0].length + next);
}

function aptTransactions(source: string): number {
  // One RUN instruction (with its continuation lines) that runs apt-get update.
  const runs = source.match(/^RUN\b(?:[^\n]*\\\n)*[^\n]*/gmu) ?? [];
  return runs.filter((run) => run.includes("apt-get update")).length;
}

function keepsSpecializedWorkloadPackagesCoalesced(source: string): boolean {
  const sourceBase = stage(source, "source-base");
  const base = stage(source, "base");
  const artifactRuntimeBase = stage(source, "artifact-runtime-base");
  const api = stage(source, "api");
  const worker = stage(source, "worker");
  const materializer = stage(source, "artifact-materializer");

  return (
    sourceBase.startsWith("FROM oven/bun:${BUN_VERSION} AS source-base") &&
    sourceBase.includes("RUN bun install --frozen-lockfile") &&
    aptTransactions(sourceBase) === 0 &&
    base.startsWith("FROM source-base AS base") &&
    aptTransactions(base) === 1 &&
    base.includes(
      "apt-get install -y --no-install-recommends ca-certificates git openssh-client",
    ) &&
    artifactRuntimeBase.startsWith("FROM source-base AS artifact-runtime-base") &&
    aptTransactions(artifactRuntimeBase) === 0 &&
    artifactRuntimeBase.includes(
      "RUN bun packages/artifact-tool/src/runtime-cli-entry.ts doctor --json",
    ) &&
    aptTransactions(api) === 1 &&
    api.includes(
      "apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client",
    ) &&
    !api.includes("libreoffice-") &&
    !api.includes("tesseract-") &&
    !api.includes("TESSDATA_PREFIX=") &&
    api.includes("apt-get install -y --no-install-recommends docker-ce-cli") &&
    api.includes("docker --version") &&
    worker.startsWith("FROM server-runtime-base AS worker") &&
    aptTransactions(worker) === 1 &&
    worker.includes(
      "apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tini",
    ) &&
    worker.includes('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]') &&
    worker.includes("TESSDATA_PREFIX=/opt/opengeni/tessdata") &&
    worker.includes("apt-get install -y --no-install-recommends docker-ce-cli") &&
    worker.includes("/usr/bin/python3 -c 'import pty'") &&
    aptTransactions(materializer) === 1 &&
    materializer.includes(
      "apt-get install -y --no-install-recommends bubblewrap ca-certificates util-linux",
    )
  );
}

describe("workload image system package contract", () => {
  test("builds web assets natively and assembles either runtime architecture without execution", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    const builder = stage(dockerfile, "web-build");
    const runtime = stage(dockerfile, "web");
    expect(builder).toStartWith("FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION}");
    expect(builder).toContain("COPY --from=workspace-manifests / /app/");
    expect(builder).toContain("bun run --cwd apps/web build");
    expect(builder).toContain("bun build apps/web/src/server.ts --target=bun");
    expect(runtime).toStartWith("FROM server-runtime-base AS web");
    // Web inherits its whole runtime base, which must not need emulation either.
    expect(stage(dockerfile, "server-runtime-base")).not.toMatch(/^RUN\s/mu);
    expect(runtime).not.toMatch(/^RUN\s/mu);
    expect(runtime).not.toContain("node_modules");
    expect(runtime).toContain("/app/apps/web/dist ./apps/web/dist");
    expect(runtime).toContain("/app/web-server/server.ts ./apps/web/src/server.ts");
    expect(runtime).toContain("USER bun");
    const ci = await readFile(resolve(root, ".github/workflows/ci.yml"), "utf8");
    const webJob = ci.slice(
      ci.indexOf("  web-image:"),
      ci.indexOf("  artifact-materializer-image:"),
    );
    expect(webJob).toContain("platforms: linux/amd64,linux/arm64");
    expect(webJob).not.toContain("setup-qemu-action");
  });

  test("coalesces specialized workload packages without weakening their runtime base", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");

    expect(keepsSpecializedWorkloadPackagesCoalesced(dockerfile)).toBe(true);

    const inheritedCommonInstall = dockerfile.replace(
      "FROM source-base AS artifact-runtime-base",
      "FROM base AS artifact-runtime-base",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(inheritedCommonInstall)).toBe(false);

    const missingApiRuntimeTools = dockerfile.replace(
      "ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client",
      "ffmpeg",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(missingApiRuntimeTools)).toBe(false);

    const duplicatedConverters = dockerfile.replace(
      "ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client",
      "ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client libreoffice-calc tesseract-ocr-eng",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(duplicatedConverters)).toBe(false);

    const missingApiDockerCli = dockerfile.replace(
      "apt-get install -y --no-install-recommends docker-ce-cli",
      "true",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(missingApiDockerCli)).toBe(false);

    const duplicateApiTransaction = dockerfile.replace(
      "FROM server-runtime-base AS api\n",
      "FROM server-runtime-base AS api\nRUN apt-get update && rm -rf /var/lib/apt/lists/*\n",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(duplicateApiTransaction)).toBe(false);

    const inheritedWorkerCommonInstall = dockerfile.replace(
      "FROM server-runtime-base AS worker\n",
      "FROM base AS worker\n",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(inheritedWorkerCommonInstall)).toBe(false);

    const missingWorkerSourceControlTools = dockerfile.replace(
      "ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tini",
      "ca-certificates curl ffmpeg gnupg python3",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(missingWorkerSourceControlTools)).toBe(false);

    // Without an init, LibreOffice's orphaned helpers stay zombies under Bun.
    const workerWithoutInit = dockerfile.replace(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]\n',
      "",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(workerWithoutInit)).toBe(false);

    const duplicateWorkerTransaction = dockerfile.replace(
      "FROM server-runtime-base AS worker\n",
      "FROM server-runtime-base AS worker\nRUN apt-get update && rm -rf /var/lib/apt/lists/*\n",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(duplicateWorkerTransaction)).toBe(false);
  });

  test("keeps upload conversion on the existing control worker and voice decoding local", async () => {
    const api = await readFile(resolve(root, "apps/api/src/index.ts"), "utf8");
    const workflowStarts = await readFile(
      resolve(root, "apps/api/src/orchestrator/workflow-starts.ts"),
      "utf8",
    );
    expect(workflowStarts).toContain('temporal.workflow.start("documentIndexWorkflow"');
    expect(api).toContain("documentIndexer: traceClientCalls(workflowClient.documentIndexer,");
    const control = await readFile(resolve(root, "apps/worker/src/activities-control.ts"), "utf8");
    expect(control).toContain("createDocumentActivities(services, resolveDocumentServices)");
    const segmenter = await readFile(
      resolve(root, "packages/core/src/transcription-service/segmenter.ts"),
      "utf8",
    );
    expect(segmenter).toContain("input.ffmpegPath");
    expect(segmenter).toContain("spawn(");
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    expect(stage(dockerfile, "api")).toContain("curl ffmpeg fonts-liberation");
    expect(stage(dockerfile, "worker")).toContain("curl ffmpeg fonts-liberation");
    expect(stage(dockerfile, "worker")).toContain("TESSDATA_PREFIX=/opt/opengeni/tessdata");
  });
});
