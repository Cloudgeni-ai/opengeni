import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The stock sandbox and desktop images take security fixes from their pins
// and from Debian: a pin's fix needs a pin bump, and the next build after
// Debian publishes a fix ships it (the package plans key the apt steps).
const root = resolve(import.meta.dir, "..");

async function readDockerfiles() {
  const [sandbox, desktop] = await Promise.all([
    readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8"),
    readFile(resolve(root, "docker/desktop.Dockerfile"), "utf8"),
  ]);
  return { sandbox, desktop };
}

function finalStage(dockerfile: string): string {
  const start = dockerfile.lastIndexOf("\nFROM ");
  expect(start).toBeGreaterThan(-1);
  return dockerfile.slice(start);
}

function runInstructions(stage: string): string[] {
  return stage.split(/\n(?=RUN |COPY |FROM |ARG |ENV )/u).filter((step) => step.startsWith("RUN "));
}

function argDefault(dockerfile: string, name: string): string[] {
  return [...dockerfile.matchAll(new RegExp(`^ARG ${name}=(.+)$`, "gmu"))].map((match) =>
    match[1]!.replace(/^"|"$/gu, ""),
  );
}

/** Each build stage's text, from its FROM line to the next. */
function stages(dockerfile: string): string[] {
  const starts = [...dockerfile.matchAll(/^FROM /gmu)].map((match) => match.index!);
  return starts.map((start, index) => dockerfile.slice(start, starts[index + 1]));
}

/** The named stage's text, from its FROM line to the next. */
function namedStage(dockerfile: string, name: string): string {
  return stages(dockerfile).find((stage) => stage.split("\n", 1)[0]!.endsWith(` AS ${name}`)) ?? "";
}

/** The words of a shell list such as `packages="…"`, line continuations removed. */
function words(list: string): string[] {
  return list.split(/[\s\\]+/u).filter(Boolean);
}

// The desktop copies Node in its own layers, so a rebuild below them reuses it.
const desktopNodeCopy = "COPY --link --from=node-runtime /out/node /usr/local/bin/node\n";

describe("sandbox and desktop image security refresh", () => {
  test("upgrade the base image's own Debian packages in their first apt step", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      const firstApt = runInstructions(finalStage(dockerfile)).find((step) =>
        step.includes("apt-get install"),
      );
      expect(firstApt).toBeDefined();
      expect(firstApt).toMatch(/export DEBIAN_FRONTEND=noninteractive\b/u);
      const upgrade = firstApt!.lastIndexOf("apt-get upgrade -y --with-new-pkgs");
      // apt-get update succeeds when an index fails to download, so a missing
      // trixie-security index must fail the attempt, or the step could succeed,
      // and be cached, without the upgrades. Only that index is required: the
      // snapshot source may be down while live trixie-security serves all. A
      // timed-out download can leave a matching file in lists/partial/, so
      // only finished top-level index files count.
      const securityIndexCheck = firstApt!.indexOf(
        "&& test -n \"$(find /var/lib/apt/lists -maxdepth 1 -type f -name 'deb.debian.org_debian-security_dists_trixie-security_main_binary-*_Packages*' -print -quit)\"",
      );
      expect(securityIndexCheck).toBeGreaterThan(firstApt!.indexOf("apt-get update"));
      expect(upgrade).toBeGreaterThan(securityIndexCheck);
      expect(firstApt).not.toContain("--error-on=any");
      expect(upgrade).toBeLessThan(firstApt!.lastIndexOf("apt-get install"));
      // The base image's docker-clean dpkg hook deletes downloaded packages
      // whenever dpkg runs, so the upgrade happens inside the retried download
      // loop, never between it and the final install.
      expect(firstApt!.slice(firstApt!.indexOf("done;"))).not.toContain("apt-get upgrade");
      // Every Debian source stays on trixie.
      for (const source of dockerfile.matchAll(/\bdeb \[[^\]]*\] (\S+) (\S+)/gu)) {
        if (source[1]!.includes("debian")) expect(source[2]).toMatch(/^trixie(?:-security)?$/u);
      }
    }
  });

  test("accept only a finished top-level trixie-security index", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      const guard = dockerfile.match(/test -n "\$\(find \/var\/lib\/apt\/lists [^"]*\)"/u)?.[0];
      expect(guard).toBeDefined();
      const lists = await mkdtemp(join(tmpdir(), "apt-lists-"));
      try {
        const run = () =>
          Bun.spawnSync(["sh", "-c", guard!.replaceAll("/var/lib/apt/lists", lists)]).exitCode;
        const index =
          "deb.debian.org_debian-security_dists_trixie-security_main_binary-amd64_Packages.lz4";
        // Only another source's index: fail.
        await writeFile(
          join(
            lists,
            "snapshot.debian.org_archive_debian-security_20261210T000000Z_dists_trixie-security_main_binary-amd64_Packages.lz4",
          ),
          "",
        );
        expect(run()).not.toBe(0);
        // Only an unfinished download in partial/: fail.
        await mkdir(join(lists, "partial"));
        await writeFile(join(lists, "partial", index), "");
        await writeFile(join(lists, "partial", `${index}.FAILED`), "");
        expect(run()).not.toBe(0);
        // The finished index: pass.
        await writeFile(join(lists, index), "");
        expect(run()).toBe(0);
      } finally {
        await rm(lists, { recursive: true, force: true });
      }
    }
  });

  test("ship npm 11.21.3 from its checksum-pinned registry release in both images", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      // npm 11.21.3 bundles the 2026-12-11 fixes (sigstore 4.1.1,
      // @sigstore/core 3.2.1, pacote 21.5.2, picomatch 4.0.4,
      // brace-expansion 5.0.12, ip-address 10.7.5, postcss-selector-parser
      // 7.1.6). It is also the npm Node 24.24.0 bundles, but it stays its own
      // pin so an npm fix never waits for a Node release.
      expect(argDefault(dockerfile, "NPM_VERSION")).toEqual(["11.21.3"]);
      expect(dockerfile).toContain(
        "FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS npm-runtime\n" +
          "ARG NPM_VERSION\n" +
          "ADD --checksum=sha256:ee5fc68e724c4bdba38db9d96d9c661d4e736e4be7001ae44d2fbbaa52159514 https://registry.npmjs.org/npm/-/npm-${NPM_VERSION}.tgz /tmp/npm.tgz\n",
      );
      const stage = finalStage(dockerfile);
      expect(stage).toMatch(
        /ARG NPM_VERSION\nCOPY (?:--link )?--from=npm-runtime \/out\/npm \/usr\/local\/lib\/node_modules\/npm\n/u,
      );
      expect(stage).toContain('test "$(npm --version)" = "${NPM_VERSION}";');
      // npm's own node_modules are never edited or taken from the Node release.
      expect(dockerfile).not.toMatch(/node_modules\/npm\/node_modules/u);
      expect(dockerfile).not.toContain("COPY --from=node-target /usr/local/lib/node_modules/npm");
    }
  });

  test("pin both images to Node 24.24.0 (LTS) once, and check it wherever Node is used", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      // Projects increasingly require Node 24 (engines, ESLint 9 configs); a
      // customer's chat on an older Node could not run their linters.
      expect(argDefault(dockerfile, "NODE_VERSION")).toEqual(["24.24.0"]);
      expect(dockerfile.indexOf("ARG NODE_VERSION=")).toBeLessThan(dockerfile.indexOf("\nFROM "));
      expect(dockerfile).toContain("FROM node:${NODE_VERSION}-bookworm-slim AS node-target\n");
      expect(dockerfile).not.toMatch(/\bv?2[0-9]\.[0-9]+\.[0-9]+-bookworm|"v2[0-9]\./u);
      // A stage that reads the pin declares it; otherwise the check compares
      // against an empty version and fails the build.
      for (const stage of stages(dockerfile)) {
        const use = stage.indexOf('"v${NODE_VERSION}"');
        if (use === -1) continue;
        const declared = stage.search(/^ARG NODE_VERSION$/mu);
        expect({
          stage: stage.split("\n", 1)[0],
          declared: declared > -1 && declared < use,
        }).toEqual({
          stage: stage.split("\n", 1)[0],
          declared: true,
        });
      }
      // The image's own Node and the artifact runtime's build both check it.
      expect(finalStage(dockerfile)).toContain('test "$(node --version)" = "v${NODE_VERSION}";');
      expect(
        dockerfile.match(/test "\$\(node --version\)" = "v\$\{NODE_VERSION\}";/gu),
      ).toHaveLength(2);
    }
  });

  test("give the desktop the headless image's Node, not NodeSource's Node 20", async () => {
    const { desktop } = await readDockerfiles();
    const stage = finalStage(desktop);
    expect(desktop).not.toMatch(/nodesource|\bNODE_MAJOR\b/iu);
    expect(stage).not.toMatch(/apt-get install[^\n]*\bnodejs\b/u);
    // The same Node binary as the headless image, with the distrusted
    // compiled-in roots removed (node-runtime runs distrust-embedded-roots.ts).
    expect(desktop).toContain(
      "FROM node:${NODE_VERSION}-bookworm-slim AS node-target\n" +
        "FROM --platform=$BUILDPLATFORM oven/bun:${BUN_VERSION} AS node-runtime\n" +
        "COPY --from=node-target /usr/local/bin/node /out/node\n" +
        "RUN --mount=type=bind,source=docker,target=/opt/opengeni-docker \\\n" +
        "  bun /opt/opengeni-docker/distrust-embedded-roots.ts /opt/opengeni-docker/distrusted-roots.pem /out/node\n",
    );
    expect(stage).not.toContain("COPY --from=node-target /usr/local/bin/node");
    const copy = stage.indexOf(desktopNodeCopy);
    expect(copy).toBeGreaterThan(-1);
    // Late in the image, so a Node bump leaves the stable layers cached.
    expect(copy).toBeGreaterThan(stage.indexOf("uv pip install --system"));
    expect(copy).toBeLessThan(
      stage.indexOf("COPY --from=artifact-runtime-builder /opt/opengeni/artifact-runtime"),
    );
    const step = stage.slice(copy);
    expect(step).toContain(
      "COPY --link --from=node-target /usr/local/lib/node_modules/corepack /usr/local/lib/node_modules/corepack\n",
    );
    expect(step).toContain('test "$(node --version)" = "v${NODE_VERSION}";');
    for (const tool of ["npm", "npx", "corepack"]) {
      expect(step).toMatch(
        new RegExp(`ln -s \\.\\./lib/node_modules/\\S+ /usr/local/bin/${tool};`, "u"),
      );
    }
    // Earlier desktop images had node, nodejs, npm, npx and corepack in /usr/bin.
    expect(step).toContain(
      'for tool in node npm npx corepack; do ln -s "/usr/local/bin/$tool" "/usr/bin/$tool"; done;',
    );
    expect(step).toContain("ln -s /usr/local/bin/node /usr/bin/nodejs;");
    expect(step).toContain('test "$(npm prefix -g)" = /usr/local;');
  });

  test("let the desktop compile native add-ons for its own Node", async () => {
    const { desktop } = await readDockerfiles();
    const stage = finalStage(desktop);
    // A workspace restored onto this image can hold add-ons built for an older
    // Node; `npm rebuild` compiles those that have no prebuilt binary.
    const toolchain = runInstructions(stage).find((step) => step.includes("toolchain_packages="));
    expect(toolchain).toBeDefined();
    for (const pkg of [
      "build-essential",
      "pkgconf",
      "libcairo2-dev",
      "libpango1.0-dev",
      "libjpeg-dev",
      "libgif-dev",
      "librsvg2-dev",
    ]) {
      expect(toolchain).toMatch(
        new RegExp(`toolchain_packages="[^"]*\\s${pkg.replace(".", "\\.")}\\s`, "u"),
      );
    }
    expect(toolchain).toContain("pkg-config --exists cairo pangocairo libjpeg librsvg-2.0");
    // The libraries link, and only glibc's static archives (which -lpthread
    // and -ldl resolve to) ship; node-gyp links shared libraries.
    expect(toolchain).toContain(
      "cc /tmp/link-probe.c $(pkg-config --cflags --libs pangocairo librsvg-2.0 libjpeg) -lgif -lpthread -ldl -o /tmp/link-probe;",
    );
    expect(toolchain).toContain(
      'case "$(dpkg -S "$archive" | cut -d: -f1)" in \\\n            libc6-dev) ;; \\\n            *) if [ -e "${archive%.a}.so" ]; then rm -f "$archive"; fi ;; \\\n        esac;',
    );
    expect(toolchain).toContain('test -e "/usr/lib/${multiarch}/libsysprof-capture-4.a";');
    expect(toolchain).toContain('test -e "/usr/lib/${multiarch}/libpthread.a";');
    expect(toolchain).toContain(
      "find \"/usr/lib/${multiarch}\" -maxdepth 1 -name 'lib*.a' -xtype l -delete;",
    );
    expect(toolchain).toContain('test ! -e "/usr/lib/${multiarch}/libicudata.a";');
    // Before the late Node layer, so a Node bump keeps the toolchain cached.
    expect(stage.indexOf("toolchain_packages=")).toBeLessThan(stage.indexOf(desktopNodeCopy));
    // node-gyp keeps stock behaviour: no nodedir override in the image, which
    // would also beat a project's own --nodedir or Electron target.
    const step = stage.slice(stage.indexOf(desktopNodeCopy));
    expect(stage).not.toMatch(/npmrc|npm_config_nodedir|node_gyp_nodedir/iu);
    // npm prints no config warnings.
    expect(step).toContain('test -z "$(npm prefix -g 2>&1 >/dev/null)";');
    // The /usr/bin names earlier desktop images used still run this Node.
    expect(step).toContain(
      'for tool in node nodejs; do test "$("/usr/bin/$tool" --version)" = "v${NODE_VERSION}"; done;',
    );
    // The headers the probe compiles against are this Node's.
    expect(step).toContain(
      'grep -q "^#define NODE_MAJOR_VERSION ${NODE_VERSION%%.*}\\$" /opt/opengeni-node-headers/include/node/node_version.h;',
    );
    expect(step).toContain('test "$(/usr/bin/npm --version)" = "${NPM_VERSION}";');
    // With no network, node-gyp compiles a C++ add-on bound to this Node's ABI
    // (node.h and V8, like canvas 2 and better-sqlite3) against this release's
    // headers, mounted only for the build, and it loads.
    expect(step).toContain(
      "RUN --network=none \\\n    --mount=type=bind,from=node-target,source=/usr/local/include/node,target=/opt/opengeni-node-headers/include/node \\\n",
    );
    expect(step).toContain("'#include <node.h>'");
    expect(step).toContain("'NODE_MODULE_INIT() {'");
    expect(step).toContain(
      'HOME="$probe/npm-home" npm run build -- --nodedir=/opt/opengeni-node-headers',
    );
    expect(step).toContain(
      "node -e 'if (require(\"./build/Release/probe.node\").abi !== Number(process.versions.modules)) process.exit(1)'",
    );
    expect(step).toContain('test ! -e "$probe/npm-home/.cache/node-gyp";');
    // No build leftovers or Node headers ship.
    expect(stage).toContain(`ARG NODE_DISABLE_COMPILE_CACHE=1\n${desktopNodeCopy}`);
    expect(stage).not.toMatch(/^ENV NODE_DISABLE_COMPILE_CACHE/mu);
    expect(step).toContain('rm -rf "$probe" /root/.npm;');
    expect(step).toContain("test ! -e /tmp/node-compile-cache;");
    expect(step).toContain("test ! -e /usr/local/include/node\n");
  });

  test("install pip only through the agent toolchain on the desktop", async () => {
    const { desktop } = await readDockerfiles();
    expect(desktop).not.toMatch(/base_packages="[^"]*\bpython3-pip\b[^"]*"/u);
  });

  test("verify the pinned Terraform release for every architecture in both images", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    const version = argDefault(sandbox, "TERRAFORM_VERSION");
    expect(version).toHaveLength(1);
    expect(argDefault(desktop, "TERRAFORM_VERSION")).toEqual(version);
    for (const dockerfile of [sandbox, desktop]) {
      expect(dockerfile).toMatch(
        /amd64\) [a-z_]+="amd64"; expected="[0-9a-f]{64}" ;; \\\n\s+arm64\|aarch64\) [a-z_]+="arm64"; expected="[0-9a-f]{64}" ;; \\\n[^\n]*\n[^\n]*\n[^\n]*releases\.hashicorp\.com\/terraform\/\$\{TERRAFORM_VERSION\}[^\n]*\n\s+echo "\$expected  \/tmp\/terraform\.zip" \| sha256sum -c -;/u,
      );
      expect(dockerfile).toContain(
        'test "$(terraform version -json | jq -r .terraform_version)" = "${TERRAFORM_VERSION}"',
      );
    }
  });

  test("pin the same GitLab CLI release in both images", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    const version = argDefault(sandbox, "GLAB_VERSION");
    expect(version).toHaveLength(1);
    expect(argDefault(desktop, "GLAB_VERSION")).toEqual(version);
    // The same release has the same archive for each architecture, so a bump
    // that updates one image's checksums but not the other's fails here.
    const checksums = (dockerfile: string) =>
      [...dockerfile.matchAll(/glab_arch="(amd64|arm64)"; expected="([0-9a-f]{64})"/gu)].map(
        (match) => `${match[1]} ${match[2]}`,
      );
    expect(checksums(sandbox)).toHaveLength(2);
    expect(checksums(desktop)).toEqual(checksums(sandbox));
  });

  test("bring checkov's own pip to the agent toolchain's pip release", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      const pip = argDefault(dockerfile, "OPENGENI_PIP_VERSION");
      expect(pip).toHaveLength(1);
      const packages = argDefault(dockerfile, "OPENGENI_PYTHON_PACKAGES");
      expect(packages).toHaveLength(1);
      expect(packages[0]!.split(" ")).toContain(`pip==${pip[0]}`);
      const upgrade = dockerfile.indexOf(
        '/opt/checkov/bin/pip install --no-cache-dir "pip==${OPENGENI_PIP_VERSION}"; \\\n' +
          '    /opt/checkov/bin/pip install --no-cache-dir "checkov==${CHECKOV_VERSION}";',
      );
      expect(upgrade).toBeGreaterThan(dockerfile.indexOf("-m venv /opt/checkov"));
    }
  });
});

describe("sandbox and desktop package steps follow Debian's archives", () => {
  const plansOf = { sandbox: "sandbox-package-plans", desktop: "desktop-package-plans" } as const;
  // The step each plan keys, by the list variable that step installs. The gh
  // step installs from GitHub's own repository, not Debian's.
  const lists = {
    sandbox: { base: "packages", docker: "packages" },
    desktop: {
      base: "base_packages",
      desktop: "desktop_packages",
      toolchain: "toolchain_packages",
      browser: null,
      docker: "packages",
    },
  } as const;
  const chromium =
    "chromium=${OPENGENI_CHROMIUM_VERSION} chromium-common=${OPENGENI_CHROMIUM_VERSION}";

  test("fetch the archive state on every build, unless a builder turns it off", async () => {
    const files = await readDockerfiles();
    for (const image of ["sandbox", "desktop"] as const) {
      const dockerfile = files[image];
      expect(dockerfile.indexOf("ARG OPENGENI_ARCHIVE_STATE=fetch\n")).toBeLessThan(
        dockerfile.indexOf("\nFROM "),
      );
      expect(namedStage(dockerfile, "debian-archives-fetch")).toBe(
        "FROM scratch AS debian-archives-fetch\n" +
          "ADD https://deb.debian.org/debian/dists/trixie/InRelease /debian/InRelease\n" +
          "ADD https://deb.debian.org/debian/dists/trixie-updates/InRelease /debian-updates/InRelease\n" +
          "ADD https://deb.debian.org/debian-security/dists/trixie-security/InRelease /debian-security/InRelease\n" +
          "COPY docker/apt-update-current.sh /apt-update-current.sh\n",
      );
      expect(namedStage(dockerfile, "debian-archives-off")).toBe(
        "FROM scratch AS debian-archives-off\nCOPY docker/apt-update-current.sh /apt-update-current.sh\n",
      );
      const plans = plansOf[image];
      for (const name of ["debian-archives", plans]) {
        expect(dockerfile).toContain(`\nFROM ${name}-\${OPENGENI_ARCHIVE_STATE} AS ${name}\n`);
      }
      // The plan resolves natively for the target architecture against the
      // archive state, from the base image the box starts from.
      const fetch = namedStage(dockerfile, `${plans}-fetch`);
      expect(fetch).toStartWith(
        `FROM --platform=$BUILDPLATFORM python:3.12-slim AS ${plans}-fetch\nARG TARGETARCH\n`,
      );
      expect(fetch).toContain(
        "--mount=type=bind,from=debian-archives,target=/run/opengeni-debian-archives",
      );
      expect(fetch).toContain(`COPY --from=${image}-target /var/lib/dpkg/status `);
      const base = finalStage(dockerfile)
        .trimStart()
        .split("\n", 1)[0]!
        .replace(/^FROM /u, "");
      expect(namedStage(dockerfile, `${image}-target`)).toBe(`FROM ${base} AS ${image}-target\n`);
      // The plan's apt has the image's Chromium snapshot source.
      expect(fetch).toContain(
        '"deb [check-valid-until=no signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] https://snapshot.debian.org/archive/debian-security/${OPENGENI_DEBIAN_SECURITY_SNAPSHOT} trixie-security main"',
      );
      // Off: every plan exists and is empty.
      const names = Object.keys(lists[image]);
      expect(namedStage(dockerfile, `${plans}-off`)).toContain(
        `RUN mkdir /out && touch ${names.map((name) => `/out/${name}`).join(" ")}\n`,
      );
    }
  });

  test("each apt step binds its own plan, which names exactly what the step installs", async () => {
    const files = await readDockerfiles();
    for (const image of ["sandbox", "desktop"] as const) {
      const dockerfile = files[image];
      const plans = plansOf[image];
      const fetch = namedStage(dockerfile, `${plans}-fetch`);
      const planned = new Map(
        [...fetch.matchAll(/^ {4}"([a-z]+)=([^"]*)"/gmu)].map((match) => [match[1]!, match[2]!]),
      );
      expect([...planned.keys()]).toEqual(Object.keys(lists[image]));
      const steps = runInstructions(finalStage(dockerfile));
      for (const [name, variable] of Object.entries(lists[image])) {
        const bind = `--mount=type=bind,from=${plans},source=/out/${name},target=/run/opengeni-package-plan`;
        const bound = steps.filter((step) => step.includes(bind));
        expect({ image, name, steps: bound.length }).toEqual({ image, name, steps: 1 });
        const step = bound[0]!;
        expect(step).toContain(
          "--mount=type=bind,from=package-plan-scripts,target=/run/opengeni-package-plan-scripts",
        );
        // The check runs after the step's last install.
        const check = step.indexOf(
          "sh /run/opengeni-package-plan-scripts/check-package-plan.sh --installed /run/opengeni-package-plan;",
        );
        expect(check).toBeGreaterThan(step.lastIndexOf("apt-get install"));
        let plan = planned.get(name)!;
        if (name === "base") {
          // The first step upgrades every package of the base image.
          expect(plan).toStartWith("$installed ");
          plan = plan.slice("$installed ".length);
        }
        if (variable === null) {
          // Google Chrome's pinned package on amd64, Debian's Chromium elsewhere.
          expect(plan).toBe("$browser");
          expect(fetch).toContain('amd64) browser="/tmp/google-chrome-stable.deb" ;;');
          expect(fetch).toContain(`*) browser="${chromium}" ;;`);
          // The step's two installs (amd64, then every other architecture)
          // name exactly what the plan's two branches name.
          const installs = [
            ...step.matchAll(/apt-get install -y --no-install-recommends ([^;]*?)&& break;/gu),
          ].map((match) => words(match[1]!).map((word) => word.replace(/^"|"$/gu, "")));
          expect(installs).toEqual([["/tmp/google-chrome-stable.deb"], words(chromium)]);
          continue;
        }
        const list = new RegExp(`\\b${variable}="([^"]*)"`, "u").exec(step);
        expect(list).not.toBeNull();
        const expected = new Set(words(list![1]!));
        if (image === "sandbox" && name === "base") {
          for (const pin of words(chromium)) expected.add(pin);
          expect(step).toContain('"chromium-common=${OPENGENI_CHROMIUM_VERSION}"');
        }
        expect({ image, name, packages: [...new Set(words(plan))].sort() }).toEqual({
          image,
          name,
          packages: [...expected].sort(),
        });
      }
      // Every other step that installs packages takes them from GitHub's
      // repository (gh), not Debian's.
      for (const step of steps.filter((run) => /apt-get install/u.test(run))) {
        if (step.includes(`from=${plans},source=/out/`)) continue;
        expect(step).toContain("https://cli.github.com/packages stable main");
      }
    }
  });

  test.skipIf(Bun.spawnSync(["sh", "-c", "command -v dpkg-query"]).exitCode !== 0)(
    "the check fails on an older installed version, and --installed skips what the step did not install",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "opengeni-check-package-plan-"));
      try {
        const check = async (lines: string[], ...flags: string[]) => {
          await writeFile(join(dir, "plan"), `${lines.join("\n")}\n`);
          return Bun.spawnSync([
            "sh",
            resolve(root, "docker/check-package-plan.sh"),
            ...flags,
            join(dir, "plan"),
          ]).exitCode;
        };
        // dpkg itself is installed wherever dpkg-query is.
        expect(await check(["dpkg 0"])).toBe(0);
        expect(await check(["dpkg 0"], "--installed")).toBe(0);
        expect(await check(["dpkg 99999"], "--installed")).not.toBe(0);
        expect(await check(["dpkg 0", "opengeni-not-a-package 1.0"])).not.toBe(0);
        expect(await check(["dpkg 0", "opengeni-not-a-package 1.0"], "--installed")).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});
