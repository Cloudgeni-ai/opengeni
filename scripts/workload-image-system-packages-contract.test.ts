import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
    sourceBase.includes("RUN timeout --kill-after=10 180 bun install --frozen-lockfile") &&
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
      "apt-get install -y --no-install-recommends ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tesseract-ocr-nor tini",
    ) &&
    worker.includes('ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]') &&
    worker.includes("TESSDATA_PREFIX=/opt/opengeni/tessdata") &&
    worker.includes("apt-get install -y --no-install-recommends docker-ce-cli") &&
    worker.includes("/usr/bin/python3 -c 'import pty'") &&
    aptTransactions(materializer) === 1 &&
    materializer.includes(
      "apt-get install -y --no-install-recommends bubblewrap ca-certificates util-linux tini",
    ) &&
    // Bun as PID 1 never reaps the bubblewrap init each sandboxed child orphans.
    materializer.includes(
      'ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]',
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
    // The console and /office/ builds share many identical files. They are
    // linked once built, so the image carries each of them once.
    expect(builder).toMatch(
      /USER bun\nRUN bun run --cwd apps\/web build \\\n\s+&& bun scripts\/link-identical-files\.ts apps\/web\/dist /u,
    );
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

  // Debian rebuilds its base images only every few weeks; the server images
  // carry its current security updates as one layer built on the build
  // machine, so the base stays free of target-architecture steps.
  test("server images take Debian's current updates without a target-architecture step", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    const updates = stage(dockerfile, "debian-updates");
    expect(stage(dockerfile, "debian-target")).toStartWith(
      "FROM debian:${DEBIAN_RELEASE}-slim AS debian-target",
    );
    expect(updates).toStartWith("FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim");
    expect(updates).toContain("ARG TARGETARCH\n");
    expect(updates).toContain("COPY --from=debian-target / /target/\n");
    expect(updates).toContain('sh /mnt/debian-updates.sh /target /out "$TARGETARCH"');
    // A release can still ship when Debian publishes an update the script refuses.
    expect(updates).toContain("ARG OPENGENI_DEBIAN_UPDATES=apply\n");
    expect(updates).toContain('if [ "$OPENGENI_DEBIAN_UPDATES" = skip ]; then mkdir /out;');
    // Every CI and release build of these images takes the switch from the
    // repository variable, so skipping needs no code change during an incident.
    for (const path of [".github/workflows/ci.yml", ".github/workflows/release-candidate.yml"]) {
      const workflow = await readFile(resolve(root, path), "utf8");
      const builds = workflow.split("file: docker/opengeni.Dockerfile").length - 1;
      expect(builds).toBeGreaterThan(0);
      expect(
        workflow.split("OPENGENI_DEBIAN_UPDATES=${{ vars.OPENGENI_DEBIAN_UPDATES || 'apply' }}")
          .length - 1,
      ).toBe(builds);
    }
    // First, so the bun account files copied after it stay authoritative.
    expect(stage(dockerfile, "server-runtime-base")).toContain(
      "AS server-runtime-base\nCOPY --link --from=debian-updates /out/ /\n",
    );
    // Upgrades come from the shared layer, not one-off package lists per image.
    expect(dockerfile).not.toContain("--only-upgrade");

    const script = await readFile(resolve(root, "docker/debian-updates.sh"), "utf8");
    expect(script).toContain('"APT::Architecture=$arch"');
    expect(script).toContain("--force-script-chrootless");
    // Fails rather than ship an image that silently misses a fix: an index
    // that cannot be fetched, a held-back or removed package, a half-configured
    // package. Keeps the base image's linker cache (this machine's ldconfig
    // cannot read another architecture's libraries).
    expect(script).toContain("update -qq --error-on=any");
    expect(script).toContain("' 0 to remove and 0 not upgraded\\.$'");
    expect(script).toContain('dpkg --root="$root" --audit');
    // A layer cannot delete files, so an update that deletes one fails instead.
    expect(script).toContain('comm -23 "$work/before" "$work/after"');
    expect(script).toContain("! -path ./etc/ld.so.cache");
    // The layer is byte-reproducible: build-time time stamps become the epoch.
    expect(script).toContain('find "$out" -newermt "@$started" -exec touch -h -d @0 {} +');
  });

  // A build cache (main CI's registry cache, a developer's builder) replayed
  // every apt step until something else it depended on changed, so canary
  // images kept packages Debian had already fixed (worker GStreamer, December
  // 2026). Steps that install from the archives are keyed on their live state.
  test("steps that install Debian packages never replay a cache older than the archives", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");
    const indexes = {
      "debian-archives-fetch": [
        "https://deb.debian.org/debian/dists/${DEBIAN_RELEASE}/InRelease",
        "https://deb.debian.org/debian/dists/${DEBIAN_RELEASE}-updates/InRelease",
        "https://deb.debian.org/debian-security/dists/${DEBIAN_RELEASE}-security/InRelease",
      ],
      "docker-archive": [
        "https://download.docker.com/linux/debian/dists/${DEBIAN_RELEASE}/InRelease",
      ],
    };
    for (const [name, urls] of Object.entries(indexes)) {
      const archive = stage(dockerfile, name);
      expect(archive, name).toStartWith(`FROM scratch AS ${name}\nARG DEBIAN_RELEASE\n`);
      for (const url of urls) {
        expect(archive).toMatch(new RegExp(`^ADD ${RegExp.escape(url)} /`, "mu"));
      }
    }
    const bindsDebian =
      "--mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives";
    // The native steps that fetch from the archives themselves bind their state;
    // only the plan, which resolves docker-ce-cli, needs Docker's.
    for (const name of ["debian-updates", "trust-store", "server-package-plans-fetch"]) {
      expect(stage(dockerfile, name), name).toContain(bindsDebian);
    }
    expect(stage(dockerfile, "server-package-plans-fetch")).toContain(
      "--mount=type=bind,from=docker-archive,target=/run/opengeni-docker-archive",
    );
    expect(dockerfile.split("from=docker-archive")).toHaveLength(2);
    // A builder that cannot reach the archives itself turns the check off and
    // fetches nothing: empty archive state and empty plans.
    expect(dockerfile).toMatch(/^ARG OPENGENI_ARCHIVE_STATE=fetch$/mu);
    expect(stage(dockerfile, "debian-archives-off")).toBe(
      "FROM scratch AS debian-archives-off\nCOPY docker/apt-update-current.sh /apt-update-current.sh\n",
    );
    expect(stage(dockerfile, "server-package-plans-off")).toContain(
      "RUN mkdir /out && touch /out/worker /out/api /out/artifact-materializer\n",
    );
    for (const name of ["debian-archives", "server-package-plans"]) {
      expect(dockerfile).toContain(`\nFROM ${name}-\${OPENGENI_ARCHIVE_STATE} AS ${name}\n`);
    }
    // Every other step that installs from the archives belongs to a stage no
    // published image ships (the northstar example, the speakers' toolchain).
    const buildOnly = new Set(["base", "speakers-build"]);
    for (const [, name] of dockerfile.matchAll(/^FROM\s+.+\s+AS\s+(\S+)$/gmu)) {
      const body = stage(dockerfile, name!);
      const installs = (body.match(/^RUN\b(?:[^\n]*\\\n)*[^\n]*/gmu) ?? []).filter((run) =>
        /apt-get (?:install|upgrade)|debian-updates\.sh/u.test(run),
      );
      if (buildOnly.has(name!)) continue;
      for (const run of installs) {
        expect(
          run.includes(bindsDebian) || run.includes("from=server-package-plans,source=/out/"),
          name,
        ).toBe(true);
      }
    }
    // The same certificates give the same bytes, whenever the store is rebuilt.
    expect(stage(dockerfile, "trust-store")).toContain(
      "&& find /out-certs -exec touch -h -d @0 {} +",
    );

    // Each image's install step binds its own plan, and the plan names
    // exactly the packages the step installs.
    const plans = stage(dockerfile, "server-package-plans-fetch");
    expect(plans).toStartWith(
      "FROM --platform=$BUILDPLATFORM debian:${DEBIAN_RELEASE}-slim AS server-package-plans-fetch\n",
    );
    expect(plans).toContain("COPY --from=server-runtime-base /var/lib/dpkg/status ");
    expect(plans).toContain('sh /mnt/debian-package-plan.sh /target /out "$TARGETARCH"');
    const planned = new Map(
      [...plans.matchAll(/^ {4}"([a-z-]+)=([^"]+)"/gmu)].map((match) => [
        match[1]!,
        match[2]!.split(" ").sort(),
      ]),
    );
    expect([...planned.keys()].sort()).toEqual(["api", "artifact-materializer", "worker"]);
    for (const [name, packages] of planned) {
      const body = stage(dockerfile, name);
      expect(body, name).toContain(
        `--mount=type=bind,from=server-package-plans,source=/out/${name},target=/run/opengeni-package-plan`,
      );
      const installed = [
        ...body.matchAll(/apt-get install -y --no-install-recommends ([^\n\\]+?) *(?:\\\n|\n|$)/gu),
      ].flatMap((match) => match[1]!.split(" "));
      expect(installed.sort(), name).toEqual(packages);
      // A layer is never cached under a plan it is behind.
      expect(body, name).toContain(
        "&& sh /mnt/check-package-plan.sh /run/opengeni-package-plan \\\n",
      );
    }

    // The plan resolves for the target architecture, and an index that cannot
    // be fetched or a plan line it cannot read fails rather than leave a plan
    // that misses a package.
    const script = await readFile(resolve(root, "docker/debian-package-plan.sh"), "utf8");
    expect(script).toContain("-o APT::Architecture=$arch -o APT::Architectures::=$arch");
    expect(script).toContain("-- $apt_target update -qq --error-on=any\n");
    expect(script).toContain(
      `"$(grep -c '^Inst ' "$work/plan" || true)" -ne "$(wc -l <"$out/$name")"`,
    );
    expect(stage(dockerfile, "system-layer-normalizer")).toContain(
      "COPY docker/check-package-plan.sh /check-package-plan.sh\n",
    );
  });

  // BuildKit's fetch of the archive state and apt's own update can reach
  // mirrors in different states right after a publish; a step whose apt saw
  // the older index would be cached under the newer state. The script runs in
  // Debian and needs GNU date, so this skips where `date -d` is missing.
  test.skipIf(Bun.spawnSync(["date", "-d", "@0"]).exitCode !== 0)(
    "apt updates until its indexes are no older than the archive state",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "opengeni-apt-update-current-"));
      try {
        const release = (suite: string, date: string) =>
          `-----BEGIN PGP SIGNED MESSAGE-----\nHash: SHA512\n\nOrigin: Debian\nSuite: ${suite}\nDate: ${date}\nSHA256:\n 00 1 main/Release\n`;
        const state = join(dir, "state");
        const lists = join(dir, "lists");
        mkdirSync(join(state, "debian-security"), { recursive: true });
        mkdirSync(lists);
        const newer = "Tue, 15 Dec 2026 08:12:38 UTC";
        const older = "Tue, 15 Dec 2026 07:53:21 UTC";
        writeFileSync(
          join(state, "debian-security", "InRelease"),
          release("stable-security", newer),
        );
        writeFileSync(join(dir, "fresh"), release("stable-security", newer));
        const run = (update: string, extra: Record<string, string> = {}) =>
          Bun.spawnSync(
            ["sh", resolve(root, "docker/apt-update-current.sh"), lists, state, "--"].concat([
              "sh",
              "-c",
              update,
            ]),
            { cwd: dir, env: { ...process.env, OPENGENI_APT_UPDATE_DELAY: "0", ...extra } },
          );
        const listed = join(
          lists,
          "deb.debian.org_debian-security_dists_trixie-security_InRelease",
        );

        // apt never catches up (or never fetched that archive): the step fails.
        let result = run("true", { OPENGENI_APT_UPDATE_ATTEMPTS: "2" });
        expect(result.exitCode).toBe(1);
        expect(result.stderr.toString()).toContain(
          "still older than the archive state for: Debian/stable-security",
        );
        writeFileSync(listed, release("stable-security", older));
        result = run("true", { OPENGENI_APT_UPDATE_ATTEMPTS: "2" });
        expect(result.exitCode).toBe(1);

        // apt sees the older index first, then catches up: the update runs again.
        result = run(`if [ -f tried ]; then cp fresh '${listed}'; fi; touch tried`);
        expect(result.exitCode).toBe(0);
        expect(result.stderr.toString()).toContain("updating again");

        // Up to date, or a state without InRelease files (OPENGENI_ARCHIVE_STATE=off).
        expect(run("true").exitCode).toBe(0);
        // A pinned snapshot of the same archive beside the live one (the
        // sandbox images' Chromium source) never holds the step back: the
        // newest list counts, whichever name sorts last.
        const snapshot = join(
          lists,
          "snapshot.debian.org_archive_debian-security_20261211T003600Z_dists_trixie-security_InRelease",
        );
        writeFileSync(snapshot, release("stable-security", older));
        expect(run("true", { OPENGENI_APT_UPDATE_ATTEMPTS: "1" }).exitCode).toBe(0);
        rmSync(snapshot);
        rmSync(join(state, "debian-security"), { recursive: true });
        writeFileSync(listed, release("stable-security", older));
        expect(run("true").exitCode).toBe(0);
        // A failing update, or an archive state without a Date, fails the step.
        expect(run("exit 3").exitCode).not.toBe(0);
        mkdirSync(join(state, "debian-security"));
        writeFileSync(
          join(state, "debian-security", "InRelease"),
          release("stable-security", newer).replace(/^Date: .*\n/mu, ""),
        );
        expect(run("true").exitCode).not.toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("the backup image takes Debian's updates and ships only what it runs", async () => {
    const backup = await readFile(resolve(root, "docker/backup.Dockerfile"), "utf8");
    expect(backup).toMatch(/^FROM postgres:\$\{POSTGRES_MAJOR\}-bookworm$/mu);
    expect(backup).toContain("apt-get upgrade -y --with-new-pkgs");
    expect(backup).toContain("grep -q ' 0 not upgraded\\.$'");
    expect(backup).toContain("rm /usr/local/bin/gosu");
    const restic = /^ARG RESTIC_VERSION=(\d+)\.(\d+)\.(\d+)$/mu.exec(backup);
    expect(restic).not.toBeNull();
    expect(Number(restic?.[1]) * 1000 + Number(restic?.[2])).toBeGreaterThanOrEqual(20);
    // A module the script imports but the image lacks stops every command.
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const needed = new Set(["scripts/backup.ts"]);
    for (const file of needed) {
      const source = (await readFile(resolve(root, file), "utf8")).replace(/^#!.*/u, "");
      for (const { path } of transpiler.scanImports(source))
        if (path.startsWith(".")) needed.add(`${join(dirname(file), path)}.ts`);
    }
    const shipped = [...backup.matchAll(/^COPY (scripts\/.*) \S+$/gmu)].flatMap((copy) =>
      copy[1]!.split(" "),
    );
    expect(shipped.toSorted()).toEqual([...needed].toSorted());
  });

  test("the local engines image takes Debian's updates and ships only what it runs", async () => {
    const image = await readFile(resolve(root, "docker/local-engines.Dockerfile"), "utf8");
    expect(image).toContain("apt-get upgrade -y --with-new-pkgs");
    expect(image).toContain("grep -q ' 0 not upgraded\\.$'");
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const needed = new Set(["scripts/local-engines/start.ts", "scripts/local-engines/mcp.ts"]);
    for (const file of needed)
      for (const { path } of transpiler.scanImports(await readFile(resolve(root, file), "utf8")))
        if (path.startsWith(".")) needed.add(join(dirname(file), path));
    const shipped = [...image.matchAll(/^COPY ((?:scripts|packages)\/.*) \S+$/gmu)]
      .flatMap((copy) => copy[1]!.split(" "))
      .filter((file) => file.endsWith(".ts"));
    expect(shipped.toSorted()).toEqual([...needed].toSorted());
  });

  test("the static control and relay images use the maintained distroless release", async () => {
    for (const path of [
      "compute/docker/control.Dockerfile",
      "agent/crates/opengeni-relay/Dockerfile",
    ]) {
      const dockerfile = await readFile(resolve(root, path), "utf8");
      expect(dockerfile).toContain("FROM gcr.io/distroless/static-debian13:nonroot");
      expect(dockerfile).not.toContain("debian12");
    }
  });

  test("coalesces specialized workload packages without weakening their runtime base", async () => {
    const dockerfile = await readFile(resolve(root, "docker/opengeni.Dockerfile"), "utf8");

    expect(keepsSpecializedWorkloadPackagesCoalesced(dockerfile)).toBe(true);

    const inheritedCommonInstall = dockerfile.replace(
      "FROM source-base AS artifact-runtime-base",
      "FROM base AS artifact-runtime-base",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(inheritedCommonInstall)).toBe(false);

    const missingApiRuntimeTools = dockerfile.replaceAll(
      "ca-certificates curl ffmpeg fonts-liberation fonts-noto-color-emoji git gnupg openssh-client",
      "ffmpeg",
    );
    expect(keepsSpecializedWorkloadPackagesCoalesced(missingApiRuntimeTools)).toBe(false);

    const duplicatedConverters = dockerfile.replaceAll(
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

    const missingWorkerSourceControlTools = dockerfile.replaceAll(
      "ca-certificates curl ffmpeg fonts-liberation git gnupg libreoffice-calc libreoffice-impress libreoffice-writer openssh-client python3 tesseract-ocr-eng tesseract-ocr-nor tini",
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
