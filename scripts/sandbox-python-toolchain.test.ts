import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const BLOCK_START = "# Agent Python toolchain";
const BLOCK_END = "rm -rf /root/.cache /var/cache/pip /var/cache/uv\n";
const PREINSTALLED = [
  "certifi",
  "matplotlib",
  "numpy",
  "openpyxl",
  "pandas",
  "pip",
  "psycopg",
  "psycopg-binary",
  "pypdf",
  "pytest",
  "python-docx",
  "python-pptx",
  "reportlab",
  "requests",
];
const OFFICE_SMOKE = "docker/office-export-smoke.py";

async function readDockerfiles() {
  const [sandbox, desktop] = await Promise.all([
    readFile(resolve(root, "docker/sandbox.Dockerfile"), "utf8"),
    readFile(resolve(root, "docker/desktop.Dockerfile"), "utf8"),
  ]);
  return { sandbox, desktop };
}

function toolchainBlock(dockerfile: string): string {
  const start = dockerfile.indexOf(BLOCK_START);
  expect(start).toBeGreaterThan(-1);
  const end = dockerfile.indexOf(BLOCK_END, start);
  expect(end).toBeGreaterThan(start);
  return dockerfile.slice(start, end + BLOCK_END.length);
}

function finalStage(dockerfile: string): string {
  const start = dockerfile.lastIndexOf("\nFROM ");
  expect(start).toBeGreaterThan(-1);
  return dockerfile.slice(start);
}

function argDefault(dockerfile: string, name: string): string {
  const matches = [...dockerfile.matchAll(new RegExp(`^ARG ${name}=(.+)$`, "gmu"))];
  expect(matches).toHaveLength(1);
  return matches[0]![1]!.replace(/^"|"$/gu, "");
}

describe("sandbox Python toolchain", () => {
  test("ships one identical, exactly pinned toolchain in both stock images", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    expect(toolchainBlock(sandbox)).toBe(toolchainBlock(desktop));

    const uvVersion = argDefault(sandbox, "UV_VERSION");
    expect(uvVersion).toMatch(/^\d+\.\d+\.\d+$/u);
    expect(argDefault(desktop, "UV_VERSION")).toBe(uvVersion);

    const packages = argDefault(sandbox, "OPENGENI_PYTHON_PACKAGES");
    expect(argDefault(desktop, "OPENGENI_PYTHON_PACKAGES")).toBe(packages);
    const pins = packages.split(" ");
    for (const pin of pins) expect(pin).toMatch(/^[a-z][a-z0-9-]*==\d+(\.\d+)+$/u);
    expect(pins.map((pin) => pin.split("==")[0]).sort()).toEqual(PREINSTALLED);

    // The top-level pins do not fix the transitive closure (urllib3, pillow,
    // ...). One shared PyPI cutoff does, so both images resolve it identically.
    const excludeNewer = argDefault(sandbox, "OPENGENI_PYTHON_EXCLUDE_NEWER");
    expect(excludeNewer).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u);
    expect(argDefault(desktop, "OPENGENI_PYTHON_EXCLUDE_NEWER")).toBe(excludeNewer);
  });

  test("pins psycopg with its matching bundled-libpq binary wheel", async () => {
    const { sandbox } = await readDockerfiles();
    const versions = new Map(
      argDefault(sandbox, "OPENGENI_PYTHON_PACKAGES")
        .split(" ")
        .map((pin) => pin.split("==") as [string, string]),
    );
    // `psycopg[binary]` resolves to exactly these two distributions on
    // CPython, and its binary extra requires the identical version. Two plain
    // pins keep the unquoted shell word list free of glob brackets.
    expect(versions.get("psycopg")).toBeDefined();
    expect(versions.get("psycopg-binary")).toBe(versions.get("psycopg"));

    const block = toolchainBlock(sandbox);
    expect(block).toContain(
      `python3 -c 'import psycopg; assert psycopg.pq.__impl__ == "binary", psycopg.pq.__impl__'`,
    );
  });

  test("installs the PostgreSQL client in both stock images", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    expect(finalStage(sandbox)).toMatch(/\bpackages="[^"]*\bpostgresql-client\b[^"]*"/u);
    expect(finalStage(desktop)).toMatch(/base_packages="[^"]*\bpostgresql-client\b[^"]*"/u);
    for (const dockerfile of [sandbox, desktop]) {
      expect(finalStage(dockerfile)).toContain("psql --version");
    }
  });

  test("keeps pip and uv caches out of the snapshotted workspace", async () => {
    const block = toolchainBlock((await readDockerfiles()).desktop);
    expect(block).toContain('test "$(uv cache dir)" = /var/cache/uv');
    expect(block).toContain('test "$(python3 -m pip cache dir)" = /var/cache/pip');
  });

  test("gives the desktop image a python command like the headless image", async () => {
    const { desktop } = await readDockerfiles();
    expect(desktop).toMatch(/base_packages="[^"]*\bpython-is-python3\b[^"]*"/u);
  });

  test("lets a bare pip or uv install reach the system interpreter", async () => {
    const block = toolchainBlock((await readDockerfiles()).desktop);
    expect(block).toContain(
      "printf '[global]\\nbreak-system-packages = true\\nroot-user-action = ignore\\ncache-dir = /var/cache/pip\\n' > /etc/pip.conf",
    );
    expect(block).toContain(
      `printf 'cache-dir = "/var/cache/uv"\\nsystem-certs = true\\n\\n[pip]\\nbreak-system-packages = true\\n' > /etc/uv/uv.toml`,
    );
    // No command-line override: the build install itself proves the global
    // configuration, exactly as an agent's bare `pip install` would hit it.
    expect(block).not.toContain("--break-system-packages");
    expect(block).not.toContain("PIP_BREAK_SYSTEM_PACKAGES");
    expect(block).toContain(
      "uv pip install --system --no-cache --compile-bytecode --only-binary :all: \\\n" +
        '      --exclude-newer "${OPENGENI_PYTHON_EXCLUDE_NEWER}" \\\n' +
        "      --exclude-newer-package certifi=2026-10-21T00:00:00Z \\\n" +
        "      --exclude-newer-package pypdf=2026-10-29T00:00:00Z \\\n" +
        "      --exclude-newer-package pip=2026-12-11T00:00:00Z ${OPENGENI_PYTHON_PACKAGES};",
    );
    expect(block).toContain(
      "python3 -m pip install --no-cache-dir --no-index --dry-run ${OPENGENI_PYTHON_PACKAGES}",
    );
    expect(block).toContain(
      `python3 -c 'import matplotlib; matplotlib.use("Agg"); import matplotlib.pyplot, numpy, pandas, psycopg, pytest, requests'`,
    );
  });

  test("builds both images only if they can write and read back DOCX, XLSX, PPTX and PDF", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      const block = toolchainBlock(dockerfile);
      expect(block).toContain(
        `RUN --mount=type=bind,source=${OFFICE_SMOKE},target=/tmp/office-export-smoke.py \\\n    set -eux;`,
      );
      // After the install, so the smoke proves the installed closure.
      expect(block.indexOf("python3 /tmp/office-export-smoke.py;")).toBeGreaterThan(
        block.indexOf("${OPENGENI_PYTHON_PACKAGES};"),
      );
    }
    const smoke = await readFile(resolve(root, OFFICE_SMOKE), "utf8");
    for (const library of ["docx", "openpyxl", "pptx", "pypdf", "reportlab"]) {
      expect(smoke).toMatch(new RegExp(`^(?:import|from) ${library}\\b`, "mu"));
    }
    for (const format of ["docx", "xlsx", "pptx", "pdf"])
      expect(smoke).toContain(`"smoke.${format}"`);
  });

  test("verifies the pinned uv release for every supported architecture", async () => {
    const block = toolchainBlock((await readDockerfiles()).desktop);
    expect(block).toMatch(/amd64\) uv_arch="x86_64"; expected="[0-9a-f]{64}"/u);
    expect(block).toMatch(/arm64\|aarch64\) uv_arch="aarch64"; expected="[0-9a-f]{64}"/u);
    expect(block).toContain(
      '"https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${uv_dir}.tar.gz"',
    );
    expect(block).toContain('echo "$expected  $archive" | sha256sum -c -');
    expect(block).toContain('test "$(uv --version | cut -d\' \' -f2)" = "${UV_VERSION}"');
    expect(block).not.toContain("astral.sh/uv/install.sh");
  });

  test("ships a uv whose rustls carries the 2026-12-11 fixes", async () => {
    const { sandbox } = await readDockerfiles();
    // uv 0.13.14 is the first release built with rustls 0.23.46
    // (GHSA-c8m5-c952-6cm4, GHSA-h2v8-394m-p7vv, GHSA-vp88-798v-h67f,
    // GHSA-w44r-93j7-qv28); every 0.12.x release has rustls 0.23.45.
    const [major, minor, patch] = argDefault(sandbox, "UV_VERSION").split(".").map(Number) as [
      number,
      number,
      number,
    ];
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(13_014);
  });

  test("keeps the image's own python3 as uv's default when nothing is pinned", async () => {
    // uv 0.13 downloads Python 3.15 instead of 3.14 when it has to download
    // one. With nothing pinned it must still pick the image's python3 (3.12
    // headless, 3.13 desktop) and never download, so agents see no change.
    const { sandbox, desktop } = await readDockerfiles();
    const block = toolchainBlock(desktop);
    expect(block).toContain('test -z "${UV_PYTHON:-}";');
    expect(block).toContain('test "$(uv python find)" -ef "$(command -v python3)";');
    expect(block.indexOf('test "$(uv python find)"')).toBeLessThan(
      block.indexOf("uv pip install --system"),
    );
    expect(block).not.toMatch(/\.python-version/u);
    // `uv python find` ignores UV_PYTHON but `uv venv` and `uv run` honour it,
    // so no stage of either image may set it.
    for (const dockerfile of [sandbox, desktop]) {
      const instructions = dockerfile
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("#"))
        .join("\n");
      expect(instructions).not.toMatch(/\bUV_PYTHON\b(?!:-)/u);
    }
  });

  test("stays in the source-invariant toolchain ahead of the exact artifact runtime", async () => {
    const { sandbox, desktop } = await readDockerfiles();
    for (const dockerfile of [sandbox, desktop]) {
      const finalStageStart = dockerfile.lastIndexOf("\nFROM ");
      const toolchain = dockerfile.indexOf(BLOCK_START);
      expect(toolchain).toBeGreaterThan(finalStageStart);
      expect(toolchain).toBeLessThan(
        dockerfile.indexOf("COPY --from=artifact-runtime-builder /opt/opengeni/artifact-runtime"),
      );
    }
  });
});
