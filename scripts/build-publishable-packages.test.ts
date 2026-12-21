import { afterEach, expect, test as bunTest } from "bun:test";
import { quarantineTest } from "@opengeni/testing/quarantine";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

// Tests listed in packages/testing/quarantine.json still run but do not fail the lane.
const test = quarantineTest(bunTest, import.meta.path);

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const fixtureRoots = new Set<string>();

type BuilderResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

type BuilderHandle = {
  child: ChildProcess;
  result: Promise<BuilderResult>;
};

function createFixture(options: { preserveDistDirectory?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "opengeni-build-cache-"));
  fixtureRoots.add(root);

  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".changeset"), { recursive: true });
  mkdirSync(join(root, "packages", "demo"), { recursive: true });
  writeFileSync(join(root, "bun.lock"), "lockfileVersion = 1\n");
  writeFileSync(join(root, "package.json"), '{"name":"fixture","private":true}\n');
  writeFileSync(join(root, "tsconfig.base.json"), "{}\n");
  writeFileSync(join(root, ".changeset", "config.json"), '{"ignore":[]}\n');
  writeFileSync(
    join(root, "scripts", "build-publishable-packages.ts"),
    readFileSync(join(scriptDirectory, "build-publishable-packages.ts")),
  );
  writeFileSync(
    join(root, "scripts", "publishable-workspaces.ts"),
    readFileSync(join(scriptDirectory, "publishable-workspaces.ts")),
  );
  writeFileSync(
    join(root, "packages", "demo", "package.json"),
    JSON.stringify(
      {
        name: "@opengeni/demo",
        version: "1.0.0",
        scripts: { build: `${process.execPath} build-fixture.ts` },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(join(root, "packages", "demo", "target-a.txt"), "A\n");
  writeFileSync(join(root, "packages", "demo", "target-b.txt"), "B\n");
  writeFileSync(join(root, "packages", "demo", "mode-input.txt"), "mode\n");
  chmodSync(join(root, "packages", "demo", "mode-input.txt"), 0o644);
  symlinkSync("target-a.txt", join(root, "packages", "demo", "input-link.txt"));
  writeFileSync(
    join(root, "packages", "demo", "build-fixture.ts"),
    `import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const packageRoot = import.meta.dir;
const dist = join(packageRoot, "dist");
const variant = process.env.OPENGENI_BUILD_VARIANT ?? "BASE";
const heldVariant = process.env.BUILD_FIXTURE_HOLD_VARIANT;
const gate = process.env.BUILD_FIXTURE_GATE;
const countPath = process.env.BUILD_FIXTURE_COUNT;
const orphanProbe = process.env.BUILD_FIXTURE_ORPHAN;
const marker = (name: string): string => join(gate ?? packageRoot, name);
const linkedInput = readFileSync(join(packageRoot, "input-link.txt"), "utf8").trim();
const modeInput = (lstatSync(join(packageRoot, "mode-input.txt")).mode & 0o7777).toString(8);

if (countPath) {
  appendFileSync(countPath, variant + "\\n");
}
if (variant === "B" && gate) {
  writeFileSync(marker("b-started"), "started\\n");
}
if (variant === "A" && gate) {
  writeFileSync(marker(orphanProbe ? "a-child-started" : "a-started"), "started\\n");
}
if (variant === "A" && gate) {
  while (!existsSync(marker("release"))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  if (orphanProbe) {
    writeFileSync(marker("a-finished"), "finished\\n");
  }
}
if (variant === heldVariant && variant !== "A" && gate) {
  writeFileSync(marker(variant.toLowerCase() + "-held"), "held\\n");
  while (!existsSync(marker("release"))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
${
  options.preserveDistDirectory
    ? "mkdirSync(dist, { recursive: true });"
    : "rmSync(dist, { recursive: true, force: true });\nmkdirSync(dist, { recursive: true });"
}
writeFileSync(join(dist, "artifact.txt"), variant + "|" + linkedInput + "|" + modeInput + "\\n");
if (variant === "B" && gate) {
  writeFileSync(marker("b-built"), "built\\n");
}
`,
  );

  return root;
}

function startBuilder(root: string, environment: Record<string, string> = {}): BuilderHandle {
  const child = spawn(process.execPath, ["scripts/build-publishable-packages.ts"], {
    cwd: root,
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const result = new Promise<BuilderResult>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
  return { child, result };
}

function runBuilder(
  root: string,
  environment: Record<string, string> = {},
): Promise<BuilderResult> {
  return startBuilder(root, environment).result;
}

async function waitForPath(path: string, timeoutMilliseconds = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return existsSync(path);
}

async function waitForStoppedProcess(pid: number, timeoutMilliseconds = 2_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
      encoding: "utf8",
    }).stdout.trim();
    if (state.startsWith("T")) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}

function outputPath(root: string): string {
  return join(root, "packages", "demo", "dist", "artifact.txt");
}

afterEach(() => {
  for (const root of fixtureRoots) {
    rmSync(root, { recursive: true, force: true });
  }
  fixtureRoots.clear();
});

test("invalidates warm builds for complete nested and non-regular dist entries", async () => {
  const root = createFixture();
  const baseEnvironment = { OPENGENI_BUILD_VARIANT: "BASE" };

  const cold = await runBuilder(root, baseEnvironment);
  expect(cold.code).toBe(0);
  expect(cold.stdout).not.toContain("cached");

  const warm = await runBuilder(root, baseEnvironment);
  expect(warm.code).toBe(0);
  expect(warm.stdout).toContain("cached @opengeni/demo");

  const dist = join(root, "packages", "demo", "dist");
  for (const directory of ["dist", "node_modules", ".opengeni"]) {
    mkdirSync(join(dist, directory), { recursive: true });
    writeFileSync(join(dist, directory, "reviewer-stale.txt"), "stale\n");
  }
  const nestedExtra = await runBuilder(root, baseEnvironment);
  expect(nestedExtra.code).toBe(0);
  expect(nestedExtra.stdout).not.toContain("cached");
  expect(existsSync(join(dist, "dist", "reviewer-stale.txt"))).toBe(false);

  await runBuilder(root, baseEnvironment);
  symlinkSync("artifact.txt", join(dist, "reviewer-link"));
  const symlinkExtra = await runBuilder(root, baseEnvironment);
  expect(symlinkExtra.code).toBe(0);
  expect(symlinkExtra.stdout).not.toContain("cached");
  expect(existsSync(join(dist, "reviewer-link"))).toBe(false);

  await runBuilder(root, baseEnvironment);
  chmodSync(outputPath(root), 0o755);
  const modeChange = await runBuilder(root, baseEnvironment);
  expect(modeChange.code).toBe(0);
  expect(modeChange.stdout).not.toContain("cached");
});

test("rejects unattributed watcher notifications even when snapshots look stable", async () => {
  const root = createFixture();
  const environment = {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_INJECT_UNATTRIBUTED_EVENT: "1",
  };

  const result = await runBuilder(root, environment);
  expect(result.code).toBe(1);
  expect(result.stdout).toContain(
    "source changed during @opengeni/demo (watch:unattributed-notification)",
  );
  expect(result.stderr).toContain(
    "Build inputs changed during @opengeni/demo build (watch:unattributed-notification)",
  );
});

test("tolerates an excluded directory removed between readdir and lstat", async () => {
  const root = createFixture();
  const dist = join(root, "packages", "demo", "dist");
  const pausePath = join(root, "excluded-entry-stat-pause");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "stale.txt"), "stale\n");

  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_BEFORE_EXCLUDED_ENTRY_STAT: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`, 5_000)).toBe(true);
  rmSync(dist, { recursive: true, force: true });
  writeFileSync(`${pausePath}.release`, "release\n");

  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("source changed during @opengeni/demo");
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("tolerates an excluded tsup config file removed between readdir and lstat", async () => {
  const root = createFixture();
  const generated = join(root, "packages", "demo", "tsup.config.bundled_fixture.mjs");
  const pausePath = join(root, "excluded-file-stat-pause");
  writeFileSync(generated, "export default {};\n");

  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_BEFORE_EXCLUDED_ENTRY_STAT: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`, 5_000)).toBe(true);
  rmSync(generated);
  writeFileSync(`${pausePath}.release`, "release\n");

  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("source changed during @opengeni/demo");
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("tolerates excluded tsup config removal during input monitoring", async () => {
  const root = createFixture();
  const generated = join(root, "packages", "demo", "tsup.config.bundled_fixture.mjs");
  const monitorPause = join(root, "input-monitor-pause");
  const statPause = join(root, "excluded-file-stat-pause");
  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_INPUT_MONITOR_START: monitorPause,
    OPENGENI_BUILD_CACHE_PAUSE_BEFORE_EXCLUDED_ENTRY_STAT: statPause,
  });
  expect(await waitForPath(`${monitorPause}.ready`, 5_000)).toBe(true);
  writeFileSync(generated, "export default {};\n");
  writeFileSync(`${monitorPause}.release`, "release\n");
  expect(await waitForPath(`${statPause}.ready`, 5_000)).toBe(true);
  rmSync(generated);
  writeFileSync(`${statPause}.release`, "release\n");

  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(result.stdout).not.toContain("source changed during @opengeni/demo");
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("keeps directories matching excluded tsup config names in package input hashes", async () => {
  const root = createFixture();
  const directory = join(root, "packages", "demo", "tsup.config.bundled_fixture.mjs");
  mkdirSync(directory);
  const source = join(directory, "source.ts");
  writeFileSync(source, 'export const value = "one";\n');

  const cold = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(cold.code).toBe(0);
  writeFileSync(source, 'export const value = "two";\n');
  const changed = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(changed.code).toBe(0);
  expect(changed.stdout).not.toContain("cached");
});

test("ignores Cargo target output in package input hashes", async () => {
  const root = createFixture();
  const kernel = join(root, "packages", "demo", "kernel");
  mkdirSync(kernel, { recursive: true });
  writeFileSync(
    join(kernel, "Cargo.toml"),
    '[package]\nname = "fixture-kernel"\nversion = "0.0.0"\n',
  );
  const target = join(kernel, "target", "debug", "incremental");
  mkdirSync(target, { recursive: true });
  const generated = join(target, "compiler-state.bin");
  writeFileSync(generated, "generation one\n");

  const cold = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(cold.code).toBe(0);
  expect(cold.stdout).not.toContain("cached");

  writeFileSync(generated, "generation two\n");
  const warm = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(warm.code).toBe(0);
  expect(warm.stdout).toContain("cached @opengeni/demo");
});

test("keeps non-Cargo target directories in package input hashes", async () => {
  const root = createFixture();
  const target = join(root, "packages", "demo", "src", "target");
  mkdirSync(target, { recursive: true });
  const source = join(target, "domain-source.ts");
  writeFileSync(source, 'export const value = "one";\n');

  const cold = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(cold.code).toBe(0);

  writeFileSync(source, 'export const value = "two";\n');
  const changed = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(changed.code).toBe(0);
  expect(changed.stdout).not.toContain("cached");
});

test("serializes concurrent builders and keeps environment keys bound to their bytes", async () => {
  const root = createFixture();
  const gate = join(root, "build-gate");
  mkdirSync(gate);
  const a = startBuilder(root, { OPENGENI_BUILD_VARIANT: "A", BUILD_FIXTURE_GATE: gate });
  expect(await waitForPath(join(gate, "a-started"))).toBe(true);

  const b = startBuilder(root, { OPENGENI_BUILD_VARIANT: "B", BUILD_FIXTURE_GATE: gate });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(existsSync(join(gate, "b-started"))).toBe(false);
  writeFileSync(join(gate, "release"), "release\n");

  const [aResult, bResult] = await Promise.all([a.result, b.result]);
  expect(aResult.code).toBe(0);
  expect(bResult.code).toBe(0);

  const aAfterRace = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "A" });
  expect(aAfterRace.code).toBe(0);
  expect(aAfterRace.stdout).not.toContain("cached");
  expect(readFileSync(outputPath(root), "utf8")).toBe("A|A|644\n");

  const aWarm = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "A" });
  expect(aWarm.code).toBe(0);
  expect(aWarm.stdout).toContain("cached @opengeni/demo");
});

test("does not expose an ownerless lock while initializer publication is paused", async () => {
  const root = createFixture();
  const pausePath = join(root, "initializer-pause");
  const countPath = join(root, "initializer-count.txt");
  const first = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_CANDIDATE: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`)).toBe(true);

  const successor = await runBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    BUILD_FIXTURE_COUNT: countPath,
  });
  expect(successor.code).toBe(0);
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["BASE"]);

  writeFileSync(`${pausePath}.release`, "release\n");
  const firstResult = await first.result;
  expect(firstResult.code).toBe(0);
  expect(firstResult.stdout).toContain("[build:packages] @opengeni/demo");
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["BASE"]);
});

test("keeps the supervisor alive through atomic lock publication", async () => {
  const root = createFixture();
  const pausePath = join(root, "supervisor-publication-pause");
  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_SUPERVISOR_SPAWN: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`)).toBe(true);

  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  expect(existsSync(lockPath)).toBe(false);

  writeFileSync(`${pausePath}.release`, "release\n");
  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("keeps a pending supervisor alive while another generation holds the lock", async () => {
  const root = createFixture();
  const pausePath = join(root, "supervisor-publication-pause");
  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "BASE",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_SUPERVISOR_SPAWN: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`)).toBe(true);

  // While the requester's candidate is still unpublished, another live
  // generation owns the shared lock and then releases it. The requester then
  // publishes its candidate, so its supervisor must still be there to build.
  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(
    join(lockPath, "owner"),
    `${JSON.stringify({
      token: "other-generation",
      pid: process.pid,
      requesterPid: process.pid,
      buildPid: null,
      processGroupId: null,
      state: "building",
      createdAt: Date.now(),
    })}\n`,
  );
  // Give the supervisor time to start and observe the other owner.
  await new Promise((resolve) => setTimeout(resolve, 750));
  rmSync(lockPath, { recursive: true, force: true });

  writeFileSync(`${pausePath}.release`, "release\n");
  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("rejects a paused A-B-A mutation when watch delivery is dropped", async () => {
  const root = createFixture();
  const fixturePath = join(root, "packages", "demo", "build-fixture.ts");
  let fixture = readFileSync(fixturePath, "utf8");
  fixture = fixture
    .replace(
      'if (variant === "A" && gate) {\n  while (!existsSync(marker("release"))) {',
      'if (variant === "A" && gate) {\n  while (!existsSync(marker("source-release"))) {',
    )
    .replace(
      "rmSync(dist, { recursive: true, force: true });",
      'const lateInput = readFileSync(join(packageRoot, "target-a.txt"), "utf8").trim();\nif (variant === "A" && gate) {\n  writeFileSync(marker("source-read"), "read\\n");\n  while (!existsSync(marker("release"))) {\n    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);\n  }\n}\nrmSync(dist, { recursive: true, force: true });',
    )
    .replace(
      'variant + "|" + linkedInput + "|" + modeInput',
      'variant + "|" + lateInput + "|" + modeInput',
    );
  writeFileSync(fixturePath, fixture);

  const gate = join(root, "aba-gate");
  const monitorReady = join(root, "monitor-ready");
  mkdirSync(gate);
  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "A",
    BUILD_FIXTURE_GATE: gate,
    OPENGENI_BUILD_CACHE_DROP_INPUT_WATCH_EVENTS: "1",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_INPUT_MONITOR_START: monitorReady,
  });
  expect(await waitForPath(`${monitorReady}.ready`)).toBe(true);
  writeFileSync(`${monitorReady}.release`, "release\n");
  expect(await waitForPath(join(gate, "a-started"))).toBe(true);
  const wrapperPid = builder.child.pid;
  if (!wrapperPid) {
    throw new Error("build wrapper has no PID");
  }
  let wrapperStopped = false;
  try {
    process.kill(wrapperPid, "SIGSTOP");
    wrapperStopped = true;
    expect(await waitForStoppedProcess(wrapperPid)).toBe(true);
    writeFileSync(join(root, "packages", "demo", "target-a.txt"), "B\n");
    writeFileSync(join(gate, "source-release"), "release\n");
    expect(await waitForPath(join(gate, "source-read"))).toBe(true);
    writeFileSync(join(root, "packages", "demo", "target-a.txt"), "A\n");
    writeFileSync(join(gate, "release"), "release\n");
    expect(await waitForPath(outputPath(root))).toBe(true);
    expect(readFileSync(outputPath(root), "utf8")).toBe("A|B|644\n");
  } finally {
    if (wrapperStopped) {
      try {
        process.kill(wrapperPid, "SIGCONT");
      } catch {
        // A failed assertion must not leave a stopped wrapper behind.
      }
    }
  }

  const result = await builder.result;
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("source changed during @opengeni/demo");
  expect(readFileSync(outputPath(root), "utf8")).toBe("A|A|644\n");

  const warm = await runBuilder(root, {
    OPENGENI_BUILD_VARIANT: "A",
    OPENGENI_BUILD_CACHE_DROP_INPUT_WATCH_EVENTS: "1",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_INPUT_MONITOR_START: monitorReady,
  });
  expect(warm.code).toBe(0);
  expect(warm.stdout).toContain("cached @opengeni/demo");
  expect(readFileSync(outputPath(root), "utf8")).toBe("A|A|644\n");
});

test("invalidates warm builds when an input symlink retargets or a mode changes", async () => {
  const root = createFixture();
  const environment = { OPENGENI_BUILD_VARIANT: "BASE" };

  const cold = await runBuilder(root, environment);
  expect(cold.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
  const warm = await runBuilder(root, environment);
  expect(warm.stdout).toContain("cached @opengeni/demo");

  rmSync(join(root, "packages", "demo", "input-link.txt"));
  symlinkSync("target-b.txt", join(root, "packages", "demo", "input-link.txt"));
  const retargeted = await runBuilder(root, environment);
  expect(retargeted.code).toBe(0);
  expect(retargeted.stdout).not.toContain("cached");
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|B|644\n");

  chmodSync(join(root, "packages", "demo", "mode-input.txt"), 0o755);
  const modeChanged = await runBuilder(root, environment);
  expect(modeChanged.code).toBe(0);
  expect(modeChanged.stdout).not.toContain("cached");
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|B|755\n");
});

test("reclaims an ownerless stale lock without waiting for the lock deadline", async () => {
  const root = createFixture();
  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  mkdirSync(lockPath, { recursive: true });
  const staleReclaimerPath = join(lockPath, "reclaim");
  mkdirSync(staleReclaimerPath);
  const staleTime = new Date(Date.now() - 2_000);
  utimesSync(lockPath, staleTime, staleTime);
  utimesSync(staleReclaimerPath, staleTime, staleTime);

  const startedAt = Date.now();
  const result = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  expect(result.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("reclaims a stale lock with malformed owner metadata", async () => {
  const root = createFixture();
  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, "owner"), "{");
  const staleTime = new Date(Date.now() - 2_000);
  utimesSync(lockPath, staleTime, staleTime);

  const startedAt = Date.now();
  const result = await runBuilder(root, { OPENGENI_BUILD_VARIANT: "BASE" });
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  expect(result.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("admits one builder when many waiters reclaim a dead-owner lock", async () => {
  const root = createFixture();
  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(
    join(lockPath, "owner"),
    `${JSON.stringify({
      token: "dead-owner",
      pid: 2_147_483_647,
      buildPid: null,
      processGroupId: null,
      state: "building",
      createdAt: Date.now() - 60_000,
    })}\n`,
  );
  const countPath = join(root, "build-count.txt");
  const environment = {
    OPENGENI_BUILD_VARIANT: "BASE",
    BUILD_FIXTURE_COUNT: countPath,
  };

  const builders = Array.from({ length: 24 }, () => runBuilder(root, environment));
  const results = await Promise.all(builders);
  expect(results.filter((result) => result.code !== 0)).toEqual([]);
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["BASE"]);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("does not reclaim a live requester after its build supervisor exits", async () => {
  const root = createFixture();
  const pausePath = join(root, "requester-publish-pause");
  const countPath = join(root, "build-count.txt");
  const environment = {
    OPENGENI_BUILD_VARIANT: "BASE",
    BUILD_FIXTURE_COUNT: countPath,
    OPENGENI_BUILD_CACHE_PAUSE_BEFORE_REQUESTER_PUBLISH: pausePath,
  };
  const owner = startBuilder(root, environment);
  expect(await waitForPath(`${pausePath}.ready`)).toBe(true);

  const waiters = Array.from({ length: 12 }, () => runBuilder(root, environment));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["BASE"]);

  writeFileSync(`${pausePath}.release`, "release\n");
  const results = await Promise.all([owner.result, ...waiters]);
  expect(results.filter((result) => result.code !== 0)).toEqual([]);
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["BASE"]);
  expect(readFileSync(outputPath(root), "utf8")).toBe("BASE|A|644\n");
});

test("drains a killed builder's detached child before admitting its successor", async () => {
  const root = createFixture();
  const gate = join(root, "orphan-gate");
  mkdirSync(gate);
  const a = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "A",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_ORPHAN: "1",
  });
  expect(await waitForPath(join(gate, "a-child-started"))).toBe(true);

  const b = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "B",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_ORPHAN: "1",
  });
  expect(a.child.kill("SIGKILL")).toBe(true);

  const aResult = await a.result;
  const bResult = await b.result;
  expect(aResult.code).not.toBe(0);
  expect(bResult.code).toBe(0);
  expect(existsSync(join(gate, "b-built"))).toBe(true);

  writeFileSync(join(gate, "release"), "release\n");
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(existsSync(join(gate, "a-finished"))).toBe(false);
  expect(readFileSync(outputPath(root), "utf8")).toBe("B|A|644\n");
});

test("keeps active B authoritative against stale A and interposing C", async () => {
  // Keep excluded output-directory events out of the input monitor's ambiguous
  // parent-directory path while this test exercises concurrent lock generations.
  const root = createFixture({ preserveDistDirectory: true });
  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(
    join(lockPath, "owner"),
    `${JSON.stringify({
      token: "dead-owner",
      pid: 2_147_483_647,
      buildPid: null,
      processGroupId: null,
      state: "building",
      createdAt: Date.now() - 60_000,
    })}\n`,
  );

  const gate = join(root, "generation-gate");
  const countPath = join(root, "generation-count.txt");
  const staleObservation = join(root, "stale-observation");
  const staleRevalidation = join(root, "stale-revalidation");
  const releaseQuarantine = join(root, "release-quarantine");
  mkdirSync(gate);

  const staleA = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "B",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_COUNT: countPath,
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_STALE_OBSERVATION: staleObservation,
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_RECLAIM_REVALIDATION: staleRevalidation,
  });
  expect(await waitForPath(`${staleObservation}.ready`)).toBe(true);

  const activeB = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "B",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_COUNT: countPath,
    BUILD_FIXTURE_HOLD_VARIANT: "B",
    OPENGENI_BUILD_CACHE_PAUSE_BEFORE_RELEASE_QUARANTINE: releaseQuarantine,
  });
  expect(await waitForPath(join(gate, "b-held"))).toBe(true);
  const activeOwner = JSON.parse(readFileSync(join(lockPath, "owner"), "utf8")) as {
    token: string;
  };

  const contenderObservation = join(root, "contender-observation");
  const interposingC = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "B",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_COUNT: countPath,
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_LIVE_LOCK_OBSERVATION: contenderObservation,
  });
  expect(await waitForPath(`${contenderObservation}.ready`)).toBe(true);

  writeFileSync(`${staleObservation}.release`, "release\n");
  expect(await waitForPath(`${staleRevalidation}.ready`)).toBe(true);
  expect(JSON.parse(readFileSync(join(lockPath, "owner"), "utf8"))).toMatchObject({
    token: activeOwner.token,
  });
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["B"]);

  writeFileSync(`${staleRevalidation}.release`, "release\n");
  writeFileSync(`${contenderObservation}.release`, "release\n");
  writeFileSync(join(gate, "release"), "release\n");
  expect(await waitForPath(`${releaseQuarantine}.ready`)).toBe(true);
  expect(JSON.parse(readFileSync(join(lockPath, "owner"), "utf8"))).toMatchObject({
    token: activeOwner.token,
  });
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["B"]);
  writeFileSync(`${releaseQuarantine}.release`, "release\n");

  const results = await Promise.all([staleA.result, activeB.result, interposingC.result]);
  expect(results.filter((result) => result.code !== 0)).toEqual([]);
  expect(readFileSync(countPath, "utf8").trim().split("\n")).toEqual(["B", "B", "B"]);
  expect(readFileSync(outputPath(root), "utf8")).toBe("B|A|644\n");
});

test("drains the build group when the wrapper dies during supervisor spawn publication", async () => {
  const root = createFixture();
  const gate = join(root, "spawn-window-gate");
  const pausePath = join(root, "spawn-window-pause");
  mkdirSync(gate);
  const builder = startBuilder(root, {
    OPENGENI_BUILD_VARIANT: "A",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_ORPHAN: "1",
    OPENGENI_BUILD_CACHE_PAUSE_AFTER_BUILD_SPAWN: pausePath,
  });
  expect(await waitForPath(`${pausePath}.ready`)).toBe(true);

  const lockPath = join(root, ".opengeni", "build-cache", "packages", "_opengeni_demo.json.lock");
  const owner = JSON.parse(readFileSync(join(lockPath, "owner"), "utf8"));
  expect(owner.buildPid).toBeNull();
  expect(owner.processGroupId).toBe(owner.pid);
  expect(builder.child.kill("SIGKILL")).toBe(true);
  writeFileSync(`${pausePath}.release`, "release\n");
  const deadWrapper = await builder.result;
  expect(deadWrapper.code).not.toBe(0);

  const successor = await runBuilder(root, {
    OPENGENI_BUILD_VARIANT: "B",
    BUILD_FIXTURE_GATE: gate,
    BUILD_FIXTURE_ORPHAN: "1",
  });
  expect(successor.code).toBe(0);
  expect(readFileSync(outputPath(root), "utf8")).toBe("B|A|644\n");
});
