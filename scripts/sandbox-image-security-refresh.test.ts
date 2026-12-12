import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The stock sandbox and desktop images take security fixes from their pins
// and from Debian, so a CVE refresh is a pin bump plus a rebuild.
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

  test("give the desktop's Node 20 the npm of the pinned Node 22 release", async () => {
    const { desktop } = await readDockerfiles();
    const stage = finalStage(desktop);
    // The exclude is removed in the same step: NodeSource's nodejs package
    // deletes /usr/lib/node_modules/npm before every install, so a kept
    // exclude would leave a later in-box nodejs install without any npm.
    const nodeStep = runInstructions(stage).find((step) =>
      step.includes("apt-get install -y --no-install-recommends nodejs"),
    );
    expect(nodeStep).toContain(
      "printf '%s\\n' 'path-exclude=/usr/lib/node_modules/npm/*' > /etc/dpkg/dpkg.cfg.d/opengeni-no-node-npm;",
    );
    expect(nodeStep).toContain("rm /etc/dpkg/dpkg.cfg.d/opengeni-no-node-npm;");
    expect(stage).toContain("test ! -e /usr/lib/node_modules/npm/package.json;");
    const copy = stage.indexOf(
      "COPY --from=node-target /usr/local/lib/node_modules/npm /usr/lib/node_modules/npm\n",
    );
    expect(copy).toBeGreaterThan(
      stage.indexOf("apt-get install -y --no-install-recommends nodejs"),
    );
    // Late in the image, so a Node bump leaves the stable layers cached.
    expect(copy).toBeGreaterThan(stage.indexOf("uv pip install --system"));
    expect(stage.slice(copy)).toMatch(
      /^COPY [^\n]+\nRUN set -eux; \\\n {4}npm --version; \\\n {4}npx --version\n/u,
    );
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
