import { describe, expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { YAML } from "bun";

const root = resolve(import.meta.dir, "..");
const signingKey = "synthetic-signing-key";
const targets = ["x86_64-unknown-linux-musl", "aarch64-unknown-linux-musl"];
// Only the agent is baked: it embeds browserd and computer-native.
const components = ["opengeni-agent"];
const assets = targets.flatMap((target) => components.map((component) => component + "-" + target));
const files = assets.flatMap((asset) =>
  ["", ".sha256", ".minisig"].map((suffix) => asset + suffix),
);
const installer = await readFile(join(root, "scripts/install-agent-build-tools.sh"), "utf8");
const pin = (name: string) => new RegExp(`^${name}=(\\S+)$`, "m").exec(installer)![1]!;
const pins = {
  zigbuild: pin("CARGO_ZIGBUILD_VERSION"),
  rsign: pin("RSIGN2_VERSION"),
  zig: pin("ZIGLANG_VERSION"),
};

type ToolCall = {
  tool: string;
  args: string[];
  buildId?: string;
  embedded: Record<string, string | undefined>;
  shellTools?: string;
  /** The signing key was in the tool's environment. */
  keyInEnv: boolean;
  /** A file under the bake's temporary directory held the signing key. */
  keyOnDisk: boolean;
};

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "agent-bake-fixture-"));
  for (const path of ["scripts", "agent", "tools", "tmp", "packages/browserd/src", "apps/api"]) {
    await mkdir(join(directory, path), { recursive: true });
  }
  for (const script of ["bake-agent.sh", "install-agent-build-tools.sh"]) {
    await copyFile(join(root, "scripts", script), join(directory, "scripts", script));
  }
  // A committed source tree: the bake's identity is the digest of its inputs.
  await writeFile(join(directory, "agent/Cargo.toml"), "[workspace]\n");
  await writeFile(join(directory, "packages/browserd/src/main.ts"), "export {};\n");
  await writeFile(join(directory, "apps/api/index.ts"), "export {};\n");
  await writeFile(join(directory, "bun.lock"), "{}\n");
  await writeFile(
    join(directory, ".gitignore"),
    [
      "/tools/",
      "/node_modules/",
      "/tmp/",
      "/calls.jsonl",
      "/crates",
      "/zig",
      "/reuse/",
      "target/",
      "/agent/install/baked/",
    ].join("\n") + "\n",
  );
  const git = async (...args: string[]) => {
    const child = Bun.spawn(
      ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    );
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (exit !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  };
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-q", "-m", "fixture");
  const program = String.raw`
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const embedded = Object.fromEntries(["OPENGENI_EMBEDDED_BROWSERD", "OPENGENI_EMBEDDED_COMPUTER_NATIVE"].map(name => [name, process.env[name]]));
async function holdsKey(path) {
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    const child = join(path, entry.name);
    if (entry.isDirectory() ? await holdsKey(child) : (await readFile(child, "utf8").catch(() => "")).includes(process.env.BAKE_FIXTURE_KEY)) return true;
  }
  return false;
}
await appendFile(process.env.BAKE_FIXTURE_LOG, JSON.stringify({tool, args, buildId:process.env.OPENGENI_RUNTIME_BUILD_ID, embedded, shellTools:process.env.OPENGENI_EMBEDDED_SHELL_TOOLS, keyInEnv: Object.entries(process.env).some(([name, value]) => name !== "BAKE_FIXTURE_KEY" && value?.includes(process.env.BAKE_FIXTURE_KEY)), keyOnDisk: await holdsKey(process.env.TMPDIR)}) + "\n");
async function output(path, bytes) {
  await mkdir(dirname(path), {recursive:true});
  await writeFile(path, bytes);
}
const installed = join(process.env.BAKE_FIXTURE_STATE, "crates");
const zig = join(process.env.BAKE_FIXTURE_STATE, "zig");
if (tool === "rustc") {
  if (args[0] !== "-Vv") throw Error("unexpected rustc command");
  console.log("rustc " + (process.env.BAKE_FIXTURE_RUSTC ?? "1.0.0") + "\nhost: fixture");
} else if (tool === "cargo" && args[0] === "-V") {
  console.log("cargo 1.0.0");
} else if (tool === "cargo" && args[0] === "install") {
  if (args[1] === "--list") {
    process.stdout.write(await readFile(installed, "utf8").catch(() => ""));
  } else {
    if (args[1] !== "--locked" || args[2] !== "--version" || args.length !== 5) throw Error("unpinned cargo install");
    await appendFile(installed, args[4] + " v" + args[3] + ":\n    " + (args[4] === "rsign2" ? "rsign" : args[4]) + "\n");
  }
} else if (tool === "cargo") {
  if (args[0] !== "zigbuild") throw Error("unexpected Cargo command");
  // cargo-zigbuild accepts a glibc version suffix (x86_64-unknown-linux-gnu.2.28)
  // but writes to the plain target directory.
  const target = args[args.indexOf("--target") + 1].replace(/\.\d+\.\d+$/, "");
  const name = args[args.indexOf("-p") + 1];
  const bundle = {};
  for (const [key, path] of Object.entries(embedded)) if (path) bundle[key] = await readFile(path, "utf8");
  const shellTools = process.env.OPENGENI_EMBEDDED_SHELL_TOOLS;
  if (name === "opengeni-agent" && shellTools && process.env.BAKE_FIXTURE_SKIP !== "shell-tools") {
    bundle.OPENGENI_EMBEDDED_SHELL_TOOLS_NOTICES = await readFile(join(shellTools, "THIRD-PARTY-NOTICES.txt"), "utf8");
  }
  await output(join(process.cwd(), "target", target, "release", name), JSON.stringify({name, buildId:process.env.OPENGENI_RUNTIME_BUILD_ID, bundle}));
} else if (tool === "python3") {
  if (args.join(" ") === "-m ziglang version") {
    const version = await readFile(zig, "utf8").catch(() => "");
    if (!version) process.exit(1);
    console.log(version);
  } else if (args[0] === "-m" && args[1] === "pip" && args[2] === "install") {
    if (!args.includes("--require-hashes") || !args.includes("--only-binary=:all:")) throw Error("unverified pip install");
    const requirements = await readFile(args[args.indexOf("-r") + 1], "utf8");
    const version = /^ziglang==(\S+)/.exec(requirements)[1];
    if (!/--hash=sha256:[0-9a-f]{64}/.test(requirements)) throw Error("no wheel hash");
    await writeFile(zig, version);
  } else throw Error("unexpected Python command");
} else if (tool === "bun") {
  if (args[0] === "--revision") {
    console.log(process.env.BAKE_FIXTURE_BUN ?? "1.0.0+fixture");
  } else if (args[0] === "install") {
    await mkdir(join(process.cwd(), "node_modules"), {recursive:true});
  } else if (args[0] === "build" && args.includes("--outdir")) {
    // The bundle the digest covers: the entry and the one module it imports.
    if (process.env.BAKE_FIXTURE_SKIP === "bundle") process.exit(1);
    const read = (path) => readFile(join(process.cwd(), path), "utf8").catch(() => "");
    await output(join(args[args.indexOf("--outdir") + 1], "main.js"), await read("packages/browserd/src/main.ts") + await read("packages/contracts/src/used.ts"));
  } else if (args[0] === "build") {
    if (process.env.BAKE_FIXTURE_SKIP !== "browserd") await output(args[args.indexOf("--outfile") + 1], "browserd " + process.env.OPENGENI_RUNTIME_BUILD_ID);
  } else if (args[0] === "scripts/verify-baked-agent.ts") {
    // Stands in for the release-key check (scripts/verify-baked-agent.test.ts
    // covers the real one): the fixture signer's signature, a matching
    // checksum, and the input digest inside the binary.
    const [directory, asset, digest] = args.slice(1);
    const read = (name) => readFile(join(directory, name), "utf8").catch(() => "");
    const bytes = await read(asset);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const valid = (await read(asset + ".minisig")).includes("synthetic fixture") &&
      (await read(asset + ".sha256")) === sha256 + "  " + asset + "\n" &&
      bytes.includes(digest);
    if (!valid) process.exit(1);
  } else if (args[0] === "scripts/fetch-shell-tools.ts") {
    // The pinned rg/jq fetch is covered by scripts/fetch-shell-tools.test.ts.
    await output(join(args[args.indexOf("--out") + 1], "THIRD-PARTY-NOTICES.txt"), "Third-party notices for the shell tools Opengeni ships\n");
  } else if (args[0] === "docker/distrust-embedded-roots.ts") {
    // The fixture binaries carry no root list; the call itself is asserted.
  } else throw Error("unexpected Bun command");
} else if (tool === "rsign") {
  await output(args[args.indexOf("-x") + 1], "untrusted comment: synthetic fixture\nSIG\n");
} else if (tool === "readelf" && args[0] === "-l") {
  console.log("      [Requesting program interpreter: " + (process.env.BAKE_FIXTURE_INTERPRETER ?? (args[1].includes("aarch64") ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2")) + "]");
} else if (!["cargo-zigbuild", "rustup", "readelf"].includes(tool)) throw Error("unexpected tool");
`;
  for (const tool of [
    "bun",
    "cargo",
    "cargo-zigbuild",
    "python3",
    "rustc",
    "rustup",
    "rsign",
    "readelf",
  ]) {
    const path = join(directory, "tools", tool);
    await writeFile(
      path,
      "#!" + process.execPath + "\nconst tool = " + JSON.stringify(tool) + ";\n" + program,
    );
    await chmod(path, 0o755);
  }
  const log = join(directory, "calls.jsonl");
  const baked = join(directory, "agent/install/baked");
  return {
    directory,
    baked,
    git,
    async run(command: string[], overrides: Record<string, string | undefined> = {}) {
      await writeFile(log, "");
      const child = Bun.spawn(
        ["bash", ...command.map((part, index) => (index === 0 ? join(directory, part) : part))],
        {
          cwd: directory,
          env: {
            ...process.env,
            PATH: join(directory, "tools") + ":" + process.env.PATH,
            TMPDIR: join(directory, "tmp"),
            OGE_BAKE_TARGETS: targets.join(" "),
            OPENGENI_RUNTIME_BUILD_ID: undefined,
            OGE_BAKE_REUSE_DIR: undefined,
            BAKE_FIXTURE_LOG: log,
            BAKE_FIXTURE_STATE: directory,
            BAKE_FIXTURE_KEY: signingKey,
            ...overrides,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const calls = (await readFile(log, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ToolCall);
      return { exit, stdout, stderr, calls };
    },
    /** The digest `bake-agent.sh inputs` reports for the committed tree. */
    async inputs(overrides: Record<string, string | undefined> = {}) {
      const result = await this.run(["scripts/bake-agent.sh", "inputs"], overrides);
      expect(result.exit, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^[0-9a-f]{64}\n$/u);
      return result.stdout.trim();
    },
    /** Offers the signed cohort in agent/install/baked as an earlier bake. */
    async offer(target: string) {
      const asset = "opengeni-agent-" + target;
      const reuse = join(directory, "reuse", target);
      await mkdir(reuse, { recursive: true });
      for (const suffix of ["", ".sha256", ".minisig"]) {
        await copyFile(join(baked, asset + suffix), join(reuse, asset + suffix));
      }
      return join(directory, "reuse");
    },
    /** The release steps in order: install the pinned tools, build, sign. */
    async release(overrides: Record<string, string | undefined> = {}) {
      const install = await this.run(["scripts/install-agent-build-tools.sh", "zigbuild", "rsign"]);
      const build = await this.run(["scripts/bake-agent.sh", "build"]);
      const sign = await this.run(["scripts/bake-agent.sh", "sign"], {
        OPENGENI_AGENT_MINISIGN_KEY: signingKey,
        ...overrides,
      });
      return { install, build, sign };
    },
    async bakedAssets() {
      return (await readdir(baked).catch(() => [] as string[]))
        .filter((name) => name.startsWith("opengeni-"))
        .sort();
    },
    async close() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

describe("exact-source canary interaction bundle", () => {
  test("builds the complete embedded runtime with its input digest as identity, then signs it", async () => {
    const value = await fixture();
    try {
      const sourceId = await value.inputs();
      const { install, build, sign } = await value.release();
      expect(install.exit).toBe(0);
      expect(build.exit).toBe(0);
      expect(sign.exit).toBe(0);
      expect(await value.bakedAssets()).toEqual([...files].sort());
      expect(
        (await value.bakedAssets()).filter((name) => !name.startsWith("opengeni-agent-")),
      ).toEqual([]);
      const fetch = build.calls.find(
        (call) => call.tool === "bun" && call.args[0] === "scripts/fetch-shell-tools.ts",
      );
      expect(fetch?.args).toEqual([
        "scripts/fetch-shell-tools.ts",
        "--out",
        expect.stringMatching(/\/shell-tools$/u),
        "--target",
        "x86_64-unknown-linux-musl",
        "--target",
        "aarch64-unknown-linux-musl",
      ]);
      const agentBuilds = build.calls.filter(
        (call) => call.tool === "cargo" && call.args.at(-1) === "opengeni-agent",
      );
      expect(agentBuilds).toHaveLength(targets.length);
      for (const agentBuild of agentBuilds) expect(agentBuild.shellTools).toBe(fetch?.args[2]);
      for (const target of targets) {
        const agent = JSON.parse(
          await readFile(join(value.baked, "opengeni-agent-" + target), "utf8"),
        );
        expect(agent.buildId).toBe(sourceId);
        expect(agent.bundle.OPENGENI_EMBEDDED_BROWSERD).toBe("browserd " + sourceId);
        expect(JSON.parse(agent.bundle.OPENGENI_EMBEDDED_COMPUTER_NATIVE).buildId).toBe(sourceId);
      }
      for (const asset of assets) {
        const bytes = await readFile(join(value.baked, asset));
        expect(await readFile(join(value.baked, asset + ".sha256"), "utf8")).toStartWith(
          new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
        );
        expect(await readFile(join(value.baked, asset + ".minisig"), "utf8")).toContain(
          "synthetic fixture",
        );
      }
      const compiles = build.calls.filter(
        (call) =>
          (call.tool === "cargo" && call.args[0] === "zigbuild") ||
          (call.tool === "bun" && call.args.includes("--compile")),
      );
      expect(compiles).toHaveLength(6);
      expect(compiles.every((call) => call.buildId === sourceId)).toBe(true);
      for (const compile of compiles.filter((call) => call.tool === "bun")) {
        expect(compile.args).toContain('process.env.OPENGENI_RUNTIME_BUILD_ID="' + sourceId + '"');
        const outfile = compile.args[compile.args.indexOf("--outfile") + 1]!;
        expect(compile.args).toContain(
          outfile.endsWith("aarch64-unknown-linux-musl")
            ? "--target=bun-linux-arm64"
            : "--target=bun-linux-x64",
        );
        const distrust = build.calls
          .filter(
            (call) => call.tool === "bun" && call.args[0] === "docker/distrust-embedded-roots.ts",
          )
          .filter((call) => call.args.at(-1) === outfile)
          .map((call) => call.args.slice(1, -1));
        expect(distrust).toEqual([
          ["docker/distrusted-roots.pem"],
          ["--check", "docker/distrusted-roots.pem"],
        ]);
      }
    } finally {
      await value.close();
    }
  });

  test("no install or build tool ever sees the signing key; signing runs only the pinned signer", async () => {
    const value = await fixture();
    try {
      const { install, build, sign } = await value.release();
      expect(sign.exit).toBe(0);
      for (const call of [...install.calls, ...build.calls]) {
        expect(call.keyInEnv || call.keyOnDisk).toBe(false);
      }
      // Signing installs and compiles nothing: it confirms the pinned signer
      // and runs it, with the key in a file and never in the environment.
      expect(sign.calls.map((call) => [call.tool, ...call.args.slice(0, 2)])).toEqual([
        ["cargo", "install", "--list"],
        ...assets.map(() => ["rsign", "sign", "-W"]),
      ]);
      expect(sign.calls.every((call) => !call.keyInEnv)).toBe(true);
      expect(
        sign.calls.filter((call) => call.tool === "rsign").every((call) => call.keyOnDisk),
      ).toBe(true);
      expect(sign.calls[0]!.keyOnDisk).toBe(false);
      // The key file is gone afterwards.
      expect(await readdir(join(value.directory, "tmp"))).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("the build refuses to run with the signing key present", async () => {
    const value = await fixture();
    try {
      await value.run(["scripts/install-agent-build-tools.sh", "zigbuild", "rsign"]);
      for (const command of [["scripts/bake-agent.sh"], ["scripts/bake-agent.sh", "build"]]) {
        const result = await value.run(command, { OPENGENI_AGENT_MINISIGN_KEY: signingKey });
        expect(result.exit).not.toBe(0);
        expect(result.calls).toEqual([]);
      }
      expect(await value.bakedAssets()).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("tools install only at their exact pinned versions, verified, and once", async () => {
    const value = await fixture();
    try {
      // A different version already present is replaced by the pinned one.
      await writeFile(
        join(value.directory, "crates"),
        "cargo-zigbuild v0.0.1:\n    cargo-zigbuild\n",
      );
      const first = await value.run(["scripts/install-agent-build-tools.sh", "zigbuild", "rsign"]);
      expect(first.exit).toBe(0);
      const installs = first.calls.filter(
        (call) =>
          (call.tool === "cargo" && call.args[1] !== "--list") ||
          (call.tool === "python3" && call.args[1] === "pip"),
      );
      expect(installs.map((call) => [call.tool, ...call.args.slice(0, 5)])).toEqual([
        ["cargo", "install", "--locked", "--version", pins.zigbuild, "cargo-zigbuild"],
        ["python3", "-m", "pip", "install", "--disable-pip-version-check", "--no-deps"],
        ["cargo", "install", "--locked", "--version", pins.rsign, "rsign2"],
      ]);
      expect(await readFile(join(value.directory, "zig"), "utf8")).toBe(pins.zig);
      const again = await value.run(["scripts/install-agent-build-tools.sh", "zigbuild", "rsign"]);
      expect(again.exit).toBe(0);
      expect(
        again.calls.filter((call) => call.args.includes("--locked") || call.args[1] === "pip"),
      ).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("signing never installs a missing signer", async () => {
    const value = await fixture();
    try {
      await value.run(["scripts/install-agent-build-tools.sh", "zigbuild"]);
      expect((await value.run(["scripts/bake-agent.sh", "build"])).exit).toBe(0);
      const sign = await value.run(["scripts/bake-agent.sh", "sign"], {
        OPENGENI_AGENT_MINISIGN_KEY: signingKey,
      });
      expect(sign.exit).not.toBe(0);
      expect(sign.calls.map((call) => [call.tool, ...call.args.slice(0, 2)])).toEqual([
        ["cargo", "install", "--list"],
      ]);
      expect(sign.calls.every((call) => !call.keyInEnv && !call.keyOnDisk)).toBe(true);
      expect((await value.bakedAssets()).some((name) => name.endsWith(".minisig"))).toBe(false);
    } finally {
      await value.close();
    }
  });

  test("signing refuses a cohort that is incomplete or no longer matches its checksums", async () => {
    const value = await fixture();
    try {
      await value.run(["scripts/install-agent-build-tools.sh", "zigbuild", "rsign"]);
      expect((await value.run(["scripts/bake-agent.sh", "build"])).exit).toBe(0);
      await writeFile(join(value.baked, assets[1]!), "replaced after the build");
      const altered = await value.run(["scripts/bake-agent.sh", "sign"], {
        OPENGENI_AGENT_MINISIGN_KEY: signingKey,
      });
      expect(altered.exit).not.toBe(0);
      await rm(join(value.baked, assets[1]!));
      const missing = await value.run(["scripts/bake-agent.sh", "sign"], {
        OPENGENI_AGENT_MINISIGN_KEY: signingKey,
      });
      expect(missing.exit).not.toBe(0);
      for (const result of [altered, missing]) {
        expect(result.calls.some((call) => call.tool === "rsign")).toBe(false);
      }
      expect((await value.bakedAssets()).some((name) => name.endsWith(".minisig"))).toBe(false);
    } finally {
      await value.close();
    }
  });

  test("signing without the key fails loudly unless an unsigned bake is allowed", async () => {
    const value = await fixture();
    try {
      const refused = await value.release({ OPENGENI_AGENT_MINISIGN_KEY: undefined });
      expect(refused.sign.exit).not.toBe(0);
      const allowed = await value.run(["scripts/bake-agent.sh", "sign"], {
        OGE_BAKE_ALLOW_UNSIGNED: "1",
      });
      expect(allowed.exit).toBe(0);
      expect(await value.bakedAssets()).toEqual(
        files.filter((name) => !name.endsWith(".minisig")).sort(),
      );
    } finally {
      await value.close();
    }
  });

  test("a new build drops the signatures of the previous one", async () => {
    const value = await fixture();
    try {
      expect((await value.release()).sign.exit).toBe(0);
      expect((await value.run(["scripts/bake-agent.sh", "build"])).exit).toBe(0);
      expect((await value.bakedAssets()).some((name) => name.endsWith(".minisig"))).toBe(false);
    } finally {
      await value.close();
    }
  });

  test.each(["development", "2222222222222222222222222222222222222222", "3".repeat(64)])(
    "refuses a preset build identity %s that is not the input digest, before building",
    async (buildId) => {
      const value = await fixture();
      try {
        const result = await value.run(["scripts/bake-agent.sh", "build"], {
          OPENGENI_RUNTIME_BUILD_ID: buildId,
        });
        expect(result.exit).not.toBe(0);
        expect(result.stderr).toContain("derived from the agent's inputs");
        expect(
          result.calls.every(
            (call) =>
              (["rustc", "cargo", "bun"].includes(call.tool) && call.args.length === 1) ||
              (call.tool === "bun" && ["install", "build"].includes(call.args[0]!)),
          ),
        ).toBe(true);
      } finally {
        await value.close();
      }
    },
  );

  test("a preset build identity equal to the input digest is accepted", async () => {
    const value = await fixture();
    try {
      const digest = await value.inputs();
      const result = await value.run(["scripts/bake-agent.sh", "build"], {
        OPENGENI_RUNTIME_BUILD_ID: digest,
      });
      expect(result.exit, result.stderr).toBe(0);
    } finally {
      await value.close();
    }
  });

  test("the input digest covers every input and nothing else, browserd by its bundled program", async () => {
    const value = await fixture();
    try {
      const base = await value.inputs();
      // Stable, and independent of the targets (each cache key adds its own).
      expect(await value.inputs()).toBe(base);
      expect(await value.inputs({ OGE_BAKE_TARGETS: "x86_64-unknown-linux-musl" })).toBe(base);
      // A commit outside the inputs keeps the digest.
      await writeFile(join(value.directory, "apps/api/index.ts"), "export const changed = 1;\n");
      await value.git("commit", "-qam", "outside");
      expect(await value.inputs()).toBe(base);
      // The toolchain and compile-affecting environment are inputs.
      const toolchain = new Set([
        base,
        await value.inputs({ BAKE_FIXTURE_RUSTC: "1.0.1" }),
        await value.inputs({ BAKE_FIXTURE_BUN: "1.0.1+fixture" }),
        await value.inputs({ RUSTFLAGS: "-C opt-level=1" }),
        await value.inputs({ CARGO_PROFILE_RELEASE_LTO: "false" }),
        await value.inputs({ CC_aarch64_unknown_linux_musl: "cc" }),
      ]);
      expect(toolchain.size).toBe(6);
      // Every committed input path changes it.
      const seen = new Set([base]);
      for (const [path, body] of [
        ["agent/Cargo.toml", "[workspace]\nmembers = []\n"],
        ["packages/browserd/src/main.ts", "export const changed = 1;\n"],
        ["packages/contracts/src/used.ts", "export {};\n"],
        ["docker/distrusted-roots.pem", "pem\n"],
      ] as const) {
        await mkdir(join(value.directory, path, ".."), { recursive: true });
        await writeFile(join(value.directory, path), body);
        await value.git("add", "-A");
        await value.git("commit", "-qm", path);
        const digest = await value.inputs();
        expect(seen.has(digest), path).toBe(false);
        seen.add(digest);
      }
      // What browserd's bundle leaves out does not: other shared modules and
      // tests, and changes to dependencies it does not use.
      const before = await value.inputs();
      for (const [path, body] of [
        ["packages/contracts/src/other.ts", "export {};\n"],
        ["packages/browserd/test/main.test.ts", "export {};\n"],
        ["package.json", '{"version":"2.0.0"}\n'],
        ["bun.lock", "{ }\n"],
        ["patches/fixture.patch", "patch\n"],
      ] as const) {
        await mkdir(join(value.directory, path, ".."), { recursive: true });
        await writeFile(join(value.directory, path), body);
        await value.git("add", "-A");
        await value.git("commit", "-qm", path);
        expect(await value.inputs(), path).toBe(before);
      }
      // No digest without the bundle.
      const failed = await value.run(["scripts/bake-agent.sh", "inputs"], {
        BAKE_FIXTURE_SKIP: "bundle",
      });
      expect(failed.exit).not.toBe(0);
      expect(failed.stdout).toBe("");
    } finally {
      await value.close();
    }
  });

  test("uncommitted or untracked input changes are refused before anything compiles", async () => {
    const value = await fixture();
    try {
      await writeFile(join(value.directory, "agent/Cargo.toml"), "[workspace]\n# edited\n");
      const edited = await value.run(["scripts/bake-agent.sh", "build"]);
      expect(edited.exit).not.toBe(0);
      expect(edited.stderr).toContain("uncommitted changes");
      expect((await value.run(["scripts/bake-agent.sh", "inputs"])).exit).not.toBe(0);
      await value.git("checkout", "--", "agent/Cargo.toml");
      await writeFile(join(value.directory, "packages/browserd/src/new.ts"), "export {};\n");
      const untracked = await value.run(["scripts/bake-agent.sh", "build"]);
      expect(untracked.exit).not.toBe(0);
      for (const result of [edited, untracked]) {
        expect(
          result.calls.some((call) => call.tool === "cargo" && call.args[0] === "zigbuild"),
        ).toBe(false);
      }
      expect(await value.bakedAssets()).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("a signed bake of the same inputs is staged byte-for-byte instead of compiled", async () => {
    const value = await fixture();
    try {
      expect((await value.release()).sign.exit).toBe(0);
      const before = await Promise.all(
        assets
          .flatMap((asset) => [asset, asset + ".sha256"])
          .map((name) => readFile(join(value.baked, name))),
      );
      let reuse = "";
      for (const target of targets) reuse = await value.offer(target);
      await rm(value.baked, { recursive: true, force: true });
      const build = await value.run(["scripts/bake-agent.sh", "build"], {
        OGE_BAKE_REUSE_DIR: reuse,
      });
      expect(build.exit, build.stderr).toBe(0);
      // Nothing compiled, fetched or installed: each target was proven and reused.
      expect(
        build.calls.filter(
          (call) =>
            (call.tool === "cargo" && call.args[0] !== "-V") ||
            call.tool === "python3" ||
            (call.tool === "bun" &&
              // The digest bundles browserd; nothing is compiled.
              !call.args.includes("--outdir") &&
              !["--revision", "install", "scripts/verify-baked-agent.ts"].includes(call.args[0]!)),
        ),
      ).toEqual([]);
      expect(
        build.calls.filter(
          (call) => call.tool === "bun" && call.args[0] === "scripts/verify-baked-agent.ts",
        ),
      ).toHaveLength(targets.length);
      const after = await Promise.all(
        assets
          .flatMap((asset) => [asset, asset + ".sha256"])
          .map((name) => readFile(join(value.baked, name))),
      );
      expect(after).toEqual(before);
      // The signature is the signing step's to write, as for a compiled bake.
      expect((await value.bakedAssets()).some((name) => name.endsWith(".minisig"))).toBe(false);
      const sign = await value.run(["scripts/bake-agent.sh", "sign"], {
        OPENGENI_AGENT_MINISIGN_KEY: signingKey,
      });
      expect(sign.exit).toBe(0);
      expect(await value.bakedAssets()).toEqual([...files].sort());
    } finally {
      await value.close();
    }
  });

  test("an offered bake that does not prove itself is compiled again", async () => {
    const value = await fixture();
    try {
      expect((await value.release()).sign.exit).toBe(0);
      const [first, second] = targets as [string, string];
      const reuse = await value.offer(first);
      await value.offer(second);
      // Unsigned by the release key: the first target compiles, the second is reused.
      await writeFile(
        join(reuse, first, `opengeni-agent-${first}.minisig`),
        "untrusted comment: other key\nSIG\n",
      );
      const unsigned = await value.run(["scripts/bake-agent.sh", "build"], {
        OGE_BAKE_REUSE_DIR: reuse,
      });
      expect(unsigned.exit, unsigned.stderr).toBe(0);
      const compiled = (result: typeof unsigned) =>
        result.calls
          .filter((call) => call.tool === "cargo" && call.args.at(-1) === "opengeni-agent")
          .map((call) => call.args[call.args.indexOf("--target") + 1]);
      expect(compiled(unsigned)).toEqual([first]);
      const fetch = unsigned.calls.find(
        (call) => call.tool === "bun" && call.args[0] === "scripts/fetch-shell-tools.ts",
      );
      expect(fetch?.args.slice(3)).toEqual(["--target", first]);
      // A bake of other inputs never stands in, even when signed.
      await writeFile(join(value.directory, "agent/Cargo.toml"), "[workspace]\n# next\n");
      await value.git("commit", "-qam", "next");
      const stale = await value.run(["scripts/bake-agent.sh", "build"], {
        OGE_BAKE_REUSE_DIR: reuse,
      });
      expect(stale.exit, stale.stderr).toBe(0);
      expect(compiled(stale)).toEqual(targets);
      const digest = await value.inputs();
      for (const target of targets) {
        const agent = JSON.parse(
          await readFile(join(value.baked, "opengeni-agent-" + target), "utf8"),
        );
        expect(agent.buildId).toBe(digest);
      }
    } finally {
      await value.close();
    }
  });

  test("a missing helper cannot publish a thin or partial agent cohort", async () => {
    const value = await fixture();
    try {
      const result = await value.run(["scripts/bake-agent.sh", "build"], {
        BAKE_FIXTURE_SKIP: "browserd",
      });
      expect(result.exit).not.toBe(0);
      expect(await value.bakedAssets()).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("an agent without the pinned rg and jq cannot publish a cohort", async () => {
    const value = await fixture();
    try {
      const result = await value.run(["scripts/bake-agent.sh", "build"], {
        BAKE_FIXTURE_SKIP: "shell-tools",
      });
      expect(result.exit).not.toBe(0);
      expect(result.stderr).toContain("does not carry the pinned rg and jq");
      expect(await value.bakedAssets()).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("a helper from the wrong architecture cannot publish a cohort", async () => {
    const value = await fixture();
    try {
      const result = await value.run(["scripts/bake-agent.sh", "build"], {
        BAKE_FIXTURE_INTERPRETER: "/lib64/ld-linux-x86-64.so.2",
      });
      expect(result.exit).not.toBe(0);
      expect(await value.bakedAssets()).toEqual([]);
    } finally {
      await value.close();
    }
  });

  test("the image completeness gate rejects every missing cohort asset or sidecar", async () => {
    const workflow = YAML.parse(await readFile(join(root, ".github/workflows/ci.yml"), "utf8"));
    const step = workflow.jobs["api-image"].steps.find(
      (entry: { name?: string }) => entry.name === "Require complete exact-SHA canary agent bake",
    );
    const directory = await mkdtemp(join(tmpdir(), "agent-cohort-gate-"));
    const baked = join(directory, "agent/install/baked");
    try {
      await mkdir(baked, { recursive: true });
      for (const file of files) await writeFile(join(baked, file), "synthetic artifact");
      async function gate() {
        const child = Bun.spawn(["bash", "-c", step.run], {
          cwd: directory,
          stdout: "pipe",
          stderr: "pipe",
        });
        await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return child.exited;
      }
      expect(await gate()).toBe(0);
      for (const file of files) {
        await rm(join(baked, file));
        expect(await gate()).not.toBe(0);
        await writeFile(join(baked, file), "synthetic artifact");
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("the approved API job stages only the exact unsigned bakes built before approval", async () => {
    const workflow = YAML.parse(await readFile(join(root, ".github/workflows/ci.yml"), "utf8"));
    const pack = workflow.jobs["api-agent-bake"].steps.find(
      (entry: { id?: string }) => entry.id === "pack",
    );
    const stage = workflow.jobs["api-image"].steps.find(
      (entry: { name?: string }) => entry.name === "Stage verified unsigned canary agent bakes",
    );
    const directory = await mkdtemp(join(tmpdir(), "agent-bake-handoff-"));
    const run = async (script: string, cwd: string, env: Record<string, string>) => {
      const child = Bun.spawn(["bash", "-c", script], {
        cwd,
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exit: await child.exited, output: stdout + stderr };
    };
    try {
      const archives = join(directory, "runner-temp/api-agent-bake");
      const outputs = join(directory, "github-output");
      await writeFile(outputs, "");
      const digests: Record<string, string> = {};
      for (const arch of ["x86_64", "aarch64"]) {
        // Each leg packs its own unsigned bake from its own checkout.
        const leg = join(directory, `leg-${arch}`);
        const baked = join(leg, "agent/install/baked");
        const asset = `opengeni-agent-${arch}-unknown-linux-musl`;
        await mkdir(baked, { recursive: true });
        await writeFile(join(baked, asset), `synthetic ${arch} agent`);
        await chmod(join(baked, asset), 0o755);
        expect((await run(`sha256sum ${asset} > ${asset}.sha256`, baked, {})).exit).toBe(0);
        const packed = await run(pack.run, leg, {
          ARCH: arch,
          BAKE_ARCHIVE_DIR: join(archives, arch),
          GITHUB_OUTPUT: outputs,
        });
        expect(packed.exit, packed.output).toBe(0);
        digests[arch] = new RegExp(`^bake_sha256_${arch}=([0-9a-f]{64})$`, "m").exec(
          await readFile(outputs, "utf8"),
        )![1]!;
        // A signature in the build job would mean it held the key.
        await writeFile(join(baked, `${asset}.minisig`), "signature");
        expect(
          (
            await run(pack.run, leg, {
              ARCH: arch,
              BAKE_ARCHIVE_DIR: join(directory, "refused"),
              GITHUB_OUTPUT: outputs,
            })
          ).exit,
        ).not.toBe(0);
      }
      const signer = join(directory, "signer");
      const stageWith = async (env: Record<string, string>) => {
        await rm(signer, { recursive: true, force: true });
        await mkdir(join(signer, "agent/install/baked"), { recursive: true });
        return run(stage.run, signer, {
          BAKE_ARCHIVE_DIR: archives,
          BAKE_SHA256_X86_64: digests.x86_64!,
          BAKE_SHA256_AARCH64: digests.aarch64!,
          ...env,
        });
      };
      const staged = await stageWith({});
      expect(staged.exit, staged.output).toBe(0);
      expect((await readdir(join(signer, "agent/install/baked"))).sort()).toEqual(
        [
          "opengeni-agent-aarch64-unknown-linux-musl",
          "opengeni-agent-aarch64-unknown-linux-musl.sha256",
          "opengeni-agent-x86_64-unknown-linux-musl",
          "opengeni-agent-x86_64-unknown-linux-musl.sha256",
        ].sort(),
      );
      // A missing, malformed or different digest fails closed.
      for (const [name, other] of [
        ["BAKE_SHA256_X86_64", digests.aarch64!],
        ["BAKE_SHA256_AARCH64", digests.x86_64!],
      ] as const) {
        for (const value of ["", "not-a-digest", "0".repeat(64), other]) {
          expect((await stageWith({ [name]: value })).exit, `${name}=${value}`).not.toBe(0);
        }
      }
      // A malformed archive is refused even when its digest is the one
      // reported, and each refusal comes from the check meant for it.
      const x86Archive = join(archives, "x86_64/agent-x86_64.tar");
      const forged = async (name: string, build: string) => {
        const source = join(directory, `forged-${name}`);
        await mkdir(source, { recursive: true });
        const archive = join(directory, `forged-${name}.tar`);
        const asset = "opengeni-agent-x86_64-unknown-linux-musl";
        const made = await run(build, source, { ASSET: asset, ARCHIVE: archive });
        expect(made.exit, made.output).toBe(0);
        await copyFile(archive, x86Archive);
        const digest = (await run(`sha256sum "${archive}"`, directory, {})).output.slice(0, 64);
        return stageWith({ BAKE_SHA256_X86_64: digest });
      };
      const wellFormed = `printf agent > "$ASSET" && sha256sum "$ASSET" > "$ASSET.sha256"`;
      const control = await forged(
        "control",
        `${wellFormed} && tar -cf "$ARCHIVE" "$ASSET" "$ASSET.sha256"`,
      );
      expect(control.exit, control.output).toBe(0);
      for (const [name, build, message] of [
        [
          "extra-member",
          `${wellFormed} && printf sig > "$ASSET.minisig" && tar -cf "$ARCHIVE" "$ASSET" "$ASSET.sha256" "$ASSET.minisig"`,
          "must hold exactly",
        ],
        [
          "symlink",
          `ln -s /etc/hostname "$ASSET" && sha256sum "$ASSET" > "$ASSET.sha256" && tar -cf "$ARCHIVE" "$ASSET" "$ASSET.sha256"`,
          "as regular files",
        ],
        [
          "wrong-inner-checksum",
          `printf agent > "$ASSET" && printf '%064d  %s\\n' 0 "$ASSET" > "$ASSET.sha256" && tar -cf "$ARCHIVE" "$ASSET" "$ASSET.sha256"`,
          "does not match the checksum",
        ],
      ] as const) {
        const refused = await forged(name, build);
        expect(refused.exit, name).not.toBe(0);
        expect(refused.output, name).toContain(message);
      }
      await rm(x86Archive);
      const missing = await stageWith({});
      expect(missing.exit).not.toBe(0);
      expect(missing.output).toContain("missing or expired");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
