#!/usr/bin/env bun
/**
 * Publish ONLY the unscoped `opengeni` package to npm
 * (`.github/workflows/publish-cli.yml`): the command and the library entry
 * (`import { runCli } from "opengeni"`).
 *
 * The `opengeni` bin (`packages/cli/dist/bin/opengeni.cjs`) is one Bun bundle
 * with every dependency inlined. The library imports `@opengeni/contracts` at
 * the same lockstep version, which only the full stable release publishes. This
 * path therefore bundles the contract code into `dist/index.js`, ships the
 * contract declarations the public types need under `dist/contracts`, and
 * depends only on the third-party packages both use. It never touches any
 * `@opengeni/*` package or dist-tag.
 *
 *   bun scripts/publish-cli-only.ts stage <out-dir>    build, stage, pack, smoke-test
 *   bun scripts/publish-cli-only.ts publish <out-dir>  npm publish the staged package (latest)
 *   bun scripts/publish-cli-only.ts verify <out-dir>   wait until npm serves it as latest
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  declarationModuleSpecifiers,
  packageOfSpecifier,
  reachableDeclarationFiles,
  runtimeModuleSpecifiers,
} from "./publish-closure-imports";

export const CLI_PACKAGE_NAME = "opengeni";
const repoRoot = resolve(import.meta.dir, "..");
const cliDir = join(repoRoot, "packages/cli");
const contractsDir = join(repoRoot, "packages/contracts");
const CONTRACTS = "@opengeni/contracts";

type Manifest = Record<string, unknown> & { name: string; version: string };

/**
 * The published manifest: the command and the library entry, with the contracts
 * package replaced by the third-party dependencies its bundled code uses.
 */
export function publishedManifest(source: Manifest, contracts: Manifest): Manifest {
  if (source.name !== CLI_PACKAGE_NAME)
    throw new Error(`expected ${CLI_PACKAGE_NAME}, got ${source.name}`);
  if (!/^\d+\.\d+\.\d+$/.test(source.version))
    throw new Error(`not a stable version: ${source.version}`);
  const bin = source.bin as Record<string, string> | undefined;
  if (bin?.[CLI_PACKAGE_NAME] !== "./dist/bin/opengeni.cjs")
    throw new Error("unexpected bin entry");
  if (JSON.stringify(Object.keys(source.exports as object)) !== '["."]')
    throw new Error("unexpected library entries: this script ships only the root entry");
  const { [CONTRACTS]: _bundled, ...own } = source.dependencies as Record<string, string>;
  const zod = (contracts.dependencies as Record<string, string>).zod;
  if (!zod) throw new Error(`${CONTRACTS} no longer depends on zod`);
  const dependencies = { ...own, zod };
  for (const [name, range] of Object.entries(dependencies))
    if (name.startsWith("@opengeni/") || range.startsWith("workspace:"))
      throw new Error(`${name}@${range} is not published with the CLI`);
  return {
    name: source.name,
    version: source.version,
    description: source.description,
    license: source.license,
    repository: source.repository,
    bin: { [CLI_PACKAGE_NAME]: "./dist/bin/opengeni.cjs" },
    files: ["dist", "schemas"],
    type: "module",
    sideEffects: false,
    main: "./dist/index.js",
    module: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
    dependencies,
    engines: source.engines,
    publishConfig: { access: "public", provenance: true },
  };
}

/** Point `@opengeni/contracts/<entry>` in one declaration file at its shipped copy. */
export function rewriteContractSpecifiers(source: string, contractsPath: string): string {
  return source.replace(
    /(["'])@opengeni\/contracts\/([^"']+)\1/gu,
    (_match, quote: string, entry: string) => `${quote}${contractsPath}/${entry}.js${quote}`,
  );
}

/** Copy the declarations the library entry reaches, with the contract ones beside them. */
function stageDeclarations(outDir: string): void {
  const cliDist = join(cliDir, "dist");
  const contractsDist = join(contractsDir, "dist");
  const contractEntries = new Set<string>();
  const copy = (from: string, to: string, rewrite = (text: string) => text) => {
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, rewrite(readFileSync(from, "utf8")));
  };
  for (const file of reachableDeclarationFiles([join(cliDist, "index.d.ts")])) {
    for (const specifier of declarationModuleSpecifiers(readFileSync(file, "utf8"), file)) {
      if (packageOfSpecifier(specifier) !== CONTRACTS) continue;
      const entry = join(contractsDist, `${specifier.slice(CONTRACTS.length + 1)}.d.ts`);
      if (!existsSync(entry)) throw new Error(`no declarations for ${specifier}`);
      contractEntries.add(entry);
    }
    const target = join(outDir, relative(cliDist, file));
    const toContracts = relative(dirname(target), join(outDir, "contracts"));
    copy(file, target, (text) =>
      rewriteContractSpecifiers(
        text,
        toContracts.startsWith(".") ? toContracts : `./${toContracts}`,
      ),
    );
  }
  for (const file of reachableDeclarationFiles(contractEntries))
    copy(file, join(outDir, "contracts", relative(contractsDist, file)));
}

/** Bundle the library entry, keeping only its published dependencies external. */
async function stageLibrary(outDir: string, dependencies: string[]): Promise<void> {
  const build = await Bun.build({
    entrypoints: [join(cliDir, "src/index.ts")],
    outdir: outDir,
    naming: "index.js",
    format: "esm",
    target: "node",
    external: dependencies,
    sourcemap: "none",
    minify: false,
  });
  if (!build.success) throw new AggregateError(build.logs, "opengeni library bundle failed");
}

/** Every package the shipped library names must be a dependency of the manifest. */
async function assertDependenciesDeclared(packageDir: string, allowed: string[]): Promise<void> {
  const library = join(packageDir, "dist/index.js");
  const specifiers = await runtimeModuleSpecifiers(readFileSync(library, "utf8"), "js");
  for (const file of reachableDeclarationFiles([join(packageDir, "dist/index.d.ts")]))
    specifiers.push(...declarationModuleSpecifiers(readFileSync(file, "utf8"), file));
  const undeclared = specifiers.filter((specifier) => {
    const name = packageOfSpecifier(specifier);
    return name !== null && !allowed.includes(name);
  });
  if (undeclared.length > 0)
    throw new Error(`library imports undeclared packages: ${[...new Set(undeclared)].join(", ")}`);
}

/** Import the installed library on Node: same exports and same results as the source. */
async function smokeTestLibrary(consumer: string, version: string): Promise<void> {
  const source = (await import(
    join(cliDir, "src/index.ts")
  )) as typeof import("../packages/cli/src/index");
  cpSync(join(cliDir, "test/fixtures/agents"), join(consumer, "agents"), { recursive: true });
  writeFileSync(
    join(consumer, "library.mjs"),
    `import * as cli from "opengeni";
let output = "";
const io = { stdout: (text) => (output += text), stderr: (text) => (output += text) };
const exitCode = await cli.runCli(["--version"], io);
const unknown = await cli.runCli(["nope"], io);
const agents = cli.loadAgentDirectory("agents");
console.log(JSON.stringify({ exports: Object.keys(cli).sort(), exitCode, unknown,
  version: output.split("\\n")[0], agents }));
`,
  );
  const actual = JSON.parse(run("node", ["library.mjs"], consumer));
  const agents = source.loadAgentDirectory(join(consumer, "agents"), { cwd: consumer });
  if (agents.agents.length === 0 || agents.errors.length > 0)
    throw new Error(`the agent fixtures do not load: ${agents.errors.join("; ")}`);
  const expected = JSON.parse(
    JSON.stringify({
      exports: Object.keys(source).sort(),
      exitCode: source.CLI_EXIT.ok,
      unknown: source.CLI_EXIT.usage,
      version,
      agents,
    }),
  );
  if (!Bun.deepEquals(actual, expected, true))
    throw new Error(
      `installed library differs from the source:\n${JSON.stringify(actual)}\n${JSON.stringify(expected)}`,
    );

  // Strict NodeNext consumers (with @types/node) must resolve every type, and none may be `any`.
  writeFileSync(
    join(consumer, "types.mts"),
    `import { loadAgentFile, renderAgentFile, runCli } from "opengeni";
import type { CliIo, ConnectClient, ConnectDeps, DeployResult, FetchLike, LoadedAgentFile } from "opengeni";
export type Shipped = [CliIo, ConnectClient, ConnectDeps, FetchLike];
export const exitCode: Promise<number> = runCli(["--version"]);
const agent: LoadedAgentFile | undefined = loadAgentFile("support.yaml").agent;
if (agent) renderAgentFile(agent.key, agent.definition).yaml.trim();
// @ts-expect-error a definition is an object
export const definition: LoadedAgentFile["definition"] = 1;
// @ts-expect-error a response is an object
export const response: Extract<DeployResult, { ok: true }>["response"] = 1;
`,
  );
  const compiler = join(repoRoot, "node_modules/tsrs/bin/tsrs");
  const flags = "--noEmit --strict --module nodenext --target es2022 --lib es2023,dom --types node";
  const typeRoots = ["--typeRoots", join(repoRoot, "apps/web/node_modules/@types")];
  run("node", [compiler, ...flags.split(" "), ...typeRoots, "types.mts"], consumer);
}

function run(command: string, args: string[], cwd: string, env = process.env): string {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    throw new Error(`${command} ${args.join(" ")} exited ${result.status ?? result.signal}`);
  }
  return result.stdout;
}

function stagedManifest(outDir: string): Manifest {
  return JSON.parse(readFileSync(join(outDir, "package/package.json"), "utf8")) as Manifest;
}

/** Pack a package directory without running its scripts; returns the tarball path. */
function packed(directory: string, destination: string): string {
  const args = ["pack", "--json", "--ignore-scripts", "--pack-destination", destination];
  const [{ filename }] = JSON.parse(run("npm", args, directory)) as [{ filename: string }];
  return join(destination, filename);
}

async function stage(outDir: string): Promise<void> {
  run("bun", ["run", "build"], contractsDir);
  run("bun", ["run", "build"], cliDir);
  rmSync(outDir, { recursive: true, force: true });
  const packageDir = join(outDir, "package");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  cpSync(join(cliDir, "dist/bin"), join(packageDir, "dist/bin"), { recursive: true });
  cpSync(join(cliDir, "schemas"), join(packageDir, "schemas"), { recursive: true });
  for (const file of ["README.md", "LICENSE"])
    copyFileSync(join(cliDir, file), join(packageDir, file));
  const [cli, contracts] = [cliDir, contractsDir].map(
    (directory) => JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest,
  );
  const manifest = publishedManifest(cli!, contracts!);
  const dependencies = Object.keys(manifest.dependencies as object);
  writeFileSync(join(packageDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);

  await stageLibrary(join(packageDir, "dist"), dependencies);
  stageDeclarations(join(packageDir, "dist"));
  await assertDependenciesDeclared(packageDir, dependencies);

  // The command must not require anything outside Node built-ins.
  const bundle = readFileSync(join(packageDir, "dist/bin/opengeni.cjs"), "utf8");
  const external = [...bundle.matchAll(/require\(["']([^"']+)["']\)/g)]
    .map((match) => match[1]!)
    .filter((name) => !name.startsWith("node:") && !BUILTINS.has(name.split("/")[0]!));
  if (external.length > 0)
    throw new Error(`bin requires non-builtin modules: ${[...new Set(external)].join(", ")}`);

  const tarball = packed(packageDir, outDir);
  writeFileSync(join(outDir, "tarball"), `${tarball}\n`);

  // Install the exact tarball into an empty project, offline, and use it on
  // Node. This runs in the publishing job, so it must not run newly downloaded
  // code: the dependencies are the copies the frozen lockfile installed.
  const consumer = mkdtempSync(join(tmpdir(), "opengeni-cli-consumer-"));
  try {
    writeFileSync(join(consumer, "package.json"), '{"name":"consumer","private":true}\n');
    const locked = dependencies.map((name) => {
      const owner = [cliDir, contractsDir].find((directory) =>
        existsSync(join(directory, "node_modules", name)),
      );
      if (!owner) throw new Error(`${name} is not installed in the CLI or contracts package`);
      return packed(realpathSync(join(owner, "node_modules", name)), consumer);
    });
    run(
      "npm",
      ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tarball, ...locked],
      consumer,
    );
    const bin = join(consumer, "node_modules/.bin/opengeni");
    const version = run(bin, ["--version"], consumer).trim();
    if (!version.includes(manifest.version)) throw new Error(`--version printed ${version}`);
    const help = run(bin, ["connect", "--help"], consumer);
    if (!help.includes("connect")) throw new Error("connect --help did not describe connect");
    await smokeTestLibrary(consumer, manifest.version);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
  console.log(`staged ${manifest.name}@${manifest.version} at ${tarball}`);
}

function publishedVersion(version: string): boolean {
  const result = spawnSync("npm", ["view", `${CLI_PACKAGE_NAME}@${version}`, "version"], {
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === version;
}

/** The current `latest`, or null while the package doesn't exist. */
function currentLatest(): string | null {
  const result = spawnSync(
    "npm",
    ["view", CLI_PACKAGE_NAME, "dist-tags.latest", "--prefer-online"],
    { encoding: "utf8" },
  );
  if (result.status === 0) return result.stdout.trim() || null;
  if (`${result.stdout}${result.stderr}`.includes("E404")) return null;
  throw new Error(`npm view ${CLI_PACKAGE_NAME} failed: ${result.stderr}`);
}

/** Whether stable `version` is newer than stable `latest`. */
export function isNewer(version: string, latest: string | null): boolean {
  if (latest === null) return true;
  const a = version.split(".").map(Number);
  const b = latest.split("-")[0]!.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

function publish(outDir: string): void {
  const { version } = stagedManifest(outDir);
  if (publishedVersion(version)) {
    console.log(`${CLI_PACKAGE_NAME}@${version} is already published; nothing to do`);
    return;
  }
  const latest = currentLatest();
  if (!isNewer(version, latest)) {
    throw new Error(
      `${CLI_PACKAGE_NAME}@${version} is not newer than latest ${latest}; refusing to move latest back`,
    );
  }
  const tarball = readFileSync(join(outDir, "tarball"), "utf8").trim();
  run("npm", ["publish", tarball, "--access", "public", "--provenance", "--tag", "latest"], outDir);
  console.log(`published ${CLI_PACKAGE_NAME}@${version}`);
}

async function verify(outDir: string): Promise<void> {
  const { version } = stagedManifest(outDir);
  for (let attempt = 0; attempt < 60; attempt++) {
    const latest = currentLatest();
    if (latest === version) {
      console.log(`npm serves ${CLI_PACKAGE_NAME}@${version} as latest`);
      return;
    }
    if (latest !== null && isNewer(latest, version)) {
      throw new Error(`latest is ${latest}, newer than ${CLI_PACKAGE_NAME}@${version}`);
    }
    await Bun.sleep(10_000);
  }
  throw new Error(`npm does not serve ${CLI_PACKAGE_NAME}@${version} as latest after 10 minutes`);
}

const BUILTINS = new Set(
  (await import("node:module")).builtinModules.map(
    (name) => name.replace(/^node:/, "").split("/")[0]!,
  ),
);

if (import.meta.main) {
  const [phase, outDir] = process.argv.slice(2);
  if (!outDir) throw new Error("usage: publish-cli-only.ts <stage|publish|verify> <out-dir>");
  const directory = resolve(outDir);
  if (phase === "stage") await stage(directory);
  else if (phase === "publish") publish(directory);
  else if (phase === "verify") await verify(directory);
  else throw new Error(`unknown phase ${phase}`);
}
