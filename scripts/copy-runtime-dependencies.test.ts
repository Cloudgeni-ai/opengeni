import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { copyRuntimeDependencies, detectRuntimeLibc } from "./copy-runtime-dependencies";

test("copies only frozen runtime dependencies, preserving aliases, versions and optional peers", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-runtime-closure-"));
  const root = join(fixture, "source");
  const output = join(fixture, "runtime");
  async function pkg(name: string, version: string, extra: Record<string, unknown> = {}) {
    const path = join(root, "node_modules/.bun", `${name}@${version}`, "node_modules", name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, "package.json"), JSON.stringify({ name, version, ...extra }));
    await writeFile(join(path, "native.node"), version);
    return path;
  }
  async function alias(path: string, target: string) {
    await mkdir(dirname(path), { recursive: true });
    await symlink(relative(dirname(path), target), path);
  }
  try {
    const leaf1 = await pkg("leaf", "1");
    const leaf2 = await pkg("leaf", "2");
    const dev = await pkg("compiler", "1");
    const a = await pkg("a", "1", {
      dependencies: { leaf: "1", b: "1" },
      devDependencies: { compiler: "1" },
      optionalDependencies: { absentPlatform: "1" },
      peerDependencies: { leaf: "1", absentPeer: "1" },
      peerDependenciesMeta: { absentPeer: { optional: true } },
    });
    const b = await pkg("b", "1", { dependencies: { leaf: "2", a: "1" } });
    await alias(join(root, "apps/api/node_modules/a"), a);
    await alias(join(dirname(a), "leaf"), leaf1);
    await alias(join(dirname(a), "b"), b);
    await alias(join(dirname(a), "compiler"), dev);
    await alias(join(dirname(b), "leaf"), leaf2);
    await alias(join(dirname(b), "a"), a);

    const packages = await copyRuntimeDependencies(root, output, "apps/api", ["a"]);
    expect(packages).toHaveLength(4);
    expect(packages.some((path) => path.includes("compiler"))).toBe(false);
    const outA = await realpath(join(output, "apps/api/node_modules/a"));
    const outB = await realpath(join(dirname(outA), "b"));
    expect(await readFile(join(dirname(outA), "leaf/native.node"), "utf8")).toBe("1");
    expect(await readFile(join(dirname(outB), "leaf/native.node"), "utf8")).toBe("2");
    expect(await realpath(join(dirname(outB), "a"))).toBe(outA);
    await rm(root, { recursive: true });
    expect(await readFile(join(outA, "native.node"), "utf8")).toBe("1");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("keeps only the image libc build of native optional packages and drops type-only packages", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-runtime-closure-libc-"));
  try {
    const root = join(fixture, "source");
    const store = join(root, "node_modules/.bun");
    async function pkg(name: string, extra: Record<string, unknown> = {}) {
      const path = join(store, `${name.replace("/", "+")}@1`, "node_modules", name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "package.json"), JSON.stringify({ name, version: "1", ...extra }));
      return path;
    }
    const gnu = await pkg("native-linux-x64-gnu", { libc: ["glibc"] });
    const musl = await pkg("native-linux-x64-musl", { libc: ["musl"] });
    const portable = await pkg("native-wasm");
    const types = await pkg("@types/node");
    const bunTypes = await pkg("bun-types");
    const native = await pkg("native", {
      dependencies: { "@types/node": "1", "bun-types": "1" },
      optionalDependencies: {
        "native-linux-x64-gnu": "1",
        "native-linux-x64-musl": "1",
        "native-wasm": "1",
      },
    });
    for (const [name, target] of [
      ["native-linux-x64-gnu", gnu],
      ["native-linux-x64-musl", musl],
      ["native-wasm", portable],
      ["@types/node", types],
      ["bun-types", bunTypes],
    ] as const) {
      const link = join(dirname(native), name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(relative(dirname(link), target), link);
    }
    await mkdir(join(root, "apps/worker/node_modules"), { recursive: true });
    await symlink(
      relative(join(root, "apps/worker/node_modules"), native),
      join(root, "apps/worker/node_modules/native"),
    );

    const glibc = await copyRuntimeDependencies(
      root,
      join(fixture, "glibc"),
      "apps/worker",
      ["native"],
      {
        libc: "glibc",
      },
    );
    expect(glibc.map((path) => path.split("/").at(-1)).sort()).toEqual([
      "native",
      "native-linux-x64-gnu",
      "native-wasm",
    ]);
    const copiedNative = join(fixture, "glibc", relative(root, native));
    expect((await readdir(dirname(copiedNative))).sort()).toEqual([
      "native",
      "native-linux-x64-gnu",
      "native-wasm",
    ]);

    const muslOnly = await copyRuntimeDependencies(
      root,
      join(fixture, "musl"),
      "apps/worker",
      ["native"],
      {
        libc: "musl",
      },
    );
    expect(muslOnly.map((path) => path.split("/").at(-1)).sort()).toEqual([
      "native",
      "native-linux-x64-musl",
      "native-wasm",
    ]);
    expect(["glibc", "musl"]).toContain(detectRuntimeLibc());
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("refuses to guess the libc when the runtime reports neither", () => {
  const report = process.report;
  const getReport = report.getReport;
  report.getReport = (() => ({ header: {} })) as typeof report.getReport;
  try {
    const musl =
      existsSync("/lib") && readdirSync("/lib").some((name) => name.startsWith("ld-musl-"));
    if (musl) expect(detectRuntimeLibc()).toBe("musl");
    else expect(() => detectRuntimeLibc()).toThrow("Cannot detect the C library");
  } finally {
    report.getReport = getReport;
  }
});

test("fails closed for missing required packages or links outside the frozen install", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-runtime-closure-invalid-"));
  try {
    const root = join(fixture, "source");
    const outside = join(fixture, "outside");
    await mkdir(join(root, "apps/api/node_modules"), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "package.json"), '{"name":"external"}');
    await symlink(outside, join(root, "apps/api/node_modules/external"));
    await expect(
      copyRuntimeDependencies(root, join(fixture, "missing"), "apps/api", ["missing"]),
    ).rejects.toThrow("Missing frozen runtime dependency");
    await expect(
      copyRuntimeDependencies(root, join(fixture, "escaped"), "apps/api", ["external"]),
    ).rejects.toThrow("escaped the frozen install");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Temporal bridge closure retains only the loader-selected native target and runtime files", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-native-runtime-closure-"));
  try {
    const root = join(fixture, "source");
    const bridge = join(root, "apps/worker/node_modules/@temporalio/core-bridge");
    for (const directory of ["releases/selected", "releases/foreign", "sdk-core", "lib"]) {
      await mkdir(join(bridge, directory), { recursive: true });
      await writeFile(join(bridge, directory, "index.node"), directory);
    }
    await writeFile(join(bridge, "package.json"), '{"name":"@temporalio/core-bridge"}');
    await writeFile(
      join(bridge, "common.js"),
      "exports.getPrebuiltPath = () => require('node:path').join(__dirname, 'releases/selected/index.node');",
    );
    await writeFile(join(bridge, "Cargo.toml"), "build-only");
    const output = join(fixture, "runtime");
    await copyRuntimeDependencies(root, output, "apps/worker", ["@temporalio/core-bridge"]);
    const copy = join(output, "apps/worker/node_modules/@temporalio/core-bridge");
    expect(await readdir(join(copy, "releases"))).toEqual(["selected"]);
    expect(await readFile(join(copy, "lib/index.node"), "utf8")).toBe("lib");
    expect(await readdir(copy)).not.toContain("sdk-core");
    expect(await readdir(copy)).not.toContain("Cargo.toml");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("workspace runtime closure keeps published source and kernel assets without checkout tests", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-workspace-runtime-closure-"));
  try {
    const root = join(fixture, "source");
    const workspace = join(root, "packages/example");
    for (const directory of ["src", "dist", "kernel", "tests"]) {
      await mkdir(join(workspace, directory), { recursive: true });
      await writeFile(join(workspace, directory, "asset"), directory);
    }
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({ name: "@opengeni/example", files: ["src", "dist"] }),
    );
    await mkdir(join(root, "node_modules/@opengeni"), { recursive: true });
    await symlink("../../packages/example", join(root, "node_modules/@opengeni/example"));
    const output = join(fixture, "runtime");
    await copyRuntimeDependencies(root, output, ".", ["@opengeni/example"]);
    expect((await readdir(join(output, "packages/example"))).sort()).toEqual([
      "dist",
      "kernel",
      "package.json",
      "src",
    ]);
    expect(
      await readFile(join(output, "node_modules/@opengeni/example/kernel/asset"), "utf8"),
    ).toBe("kernel");
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("the unscoped opengeni CLI workspace link keeps only its published files", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-cli-runtime-closure-"));
  try {
    const root = join(fixture, "source");
    const workspace = join(root, "packages/cli");
    for (const directory of ["src", "dist", "test"]) {
      await mkdir(join(workspace, directory), { recursive: true });
      await writeFile(join(workspace, directory, "asset"), directory);
    }
    await writeFile(
      join(workspace, "package.json"),
      JSON.stringify({ name: "opengeni", files: ["src", "dist"] }),
    );
    await mkdir(join(root, "node_modules"), { recursive: true });
    await symlink("../packages/cli", join(root, "node_modules/opengeni"));
    const output = join(fixture, "runtime");
    await copyRuntimeDependencies(root, output, ".", ["opengeni"]);
    expect((await readdir(join(output, "packages/cli"))).sort()).toEqual([
      "dist",
      "package.json",
      "src",
    ]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("leaves out dependencies and files the runtime never loads, keeping shared packages", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-runtime-closure-unloaded-"));
  try {
    const root = join(fixture, "source");
    const store = join(root, "node_modules/.bun");
    async function pkg(name: string, extra: Record<string, unknown> = {}) {
      const path = join(store, `${name.replace("/", "+")}@1`, "node_modules", name);
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "package.json"), JSON.stringify({ name, version: "1", ...extra }));
      return path;
    }
    const host = await pkg("host", { dependencies: { compiler: "1", shared: "1" } });
    const compiler = await pkg("compiler", { dependencies: { "compiler-only": "1", shared: "1" } });
    const compilerOnly = await pkg("compiler-only");
    const shared = await pkg("shared");
    const parser = await pkg("parser");
    await writeFile(join(parser, "fallback.linux-x64-gnu.node"), "x");
    await writeFile(join(parser, "libfallback.so"), "x");
    await mkdir(join(parser, "dist"));
    await writeFile(join(parser, "dist/lib.js"), "export {}");
    await writeFile(join(parser, "dist/kept.node"), "x");
    // Never read by a running server, in any third-party package.
    for (const name of ["lib.js.map", "lib.d.ts", "lib.d.ts.map", "lib.d.mts", "lib.d.cts"]) {
      await writeFile(join(parser, "dist", name), "x");
    }
    // Look-alikes a package may load.
    for (const name of ["source.ts", "tiles.map", "map.js"]) {
      await writeFile(join(parser, "dist", name), "x");
    }
    for (const [from, name, target] of [
      [host, "compiler", compiler],
      [host, "shared", shared],
      [compiler, "compiler-only", compilerOnly],
      [compiler, "shared", shared],
    ] as const) {
      await mkdir(dirname(from), { recursive: true });
      await symlink(relative(dirname(from), target), join(dirname(from), name));
    }
    await mkdir(join(root, "apps/worker/node_modules"), { recursive: true });
    await symlink(
      relative(join(root, "apps/worker/node_modules"), host),
      join(root, "apps/worker/node_modules/host"),
    );
    await symlink(
      relative(join(root, "apps/worker/node_modules"), parser),
      join(root, "apps/worker/node_modules/parser"),
    );

    const output = join(fixture, "runtime");
    const packages = await copyRuntimeDependencies(
      root,
      output,
      "apps/worker",
      ["host", "parser"],
      {
        libc: "glibc",
        unloadedDependencies: { host: ["compiler"] },
        unloadedFiles: { parser: (path) => !path.includes("/") && /\.(?:node|so)$/u.test(path) },
      },
    );
    expect(packages.map((path) => path.split("/").at(-1)).sort()).toEqual([
      "host",
      "parser",
      "shared",
    ]);
    expect(existsSync(join(output, relative(root, compiler)))).toBe(false);
    expect(existsSync(join(output, relative(root, compilerOnly)))).toBe(false);
    const outParser = join(output, relative(root, parser));
    expect((await readdir(outParser)).sort()).toEqual(["dist", "package.json"]);
    expect((await readdir(join(outParser, "dist"))).sort()).toEqual([
      "kept.node",
      "lib.js",
      "map.js",
      "source.ts",
      "tiles.map",
    ]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
