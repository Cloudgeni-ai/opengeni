import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dockerfile = await readFile(
  new URL("../docker/opengeni.Dockerfile", import.meta.url),
  "utf8",
);
const sourceBase = dockerfile
  .split("FROM oven/bun:${BUN_VERSION} AS source-base\n")[1]!
  .split("\nFROM ")[0]!;
const sourceLines = sourceBase.split("\n");
const attemptLimit = "timeout --kill-after=10 180 bun install --frozen-lockfile";
const runIndex = sourceLines.findIndex((line) => line.startsWith(`RUN ${attemptLimit} `));
if (runIndex < 0) throw new Error("source-base install instruction is missing");
const runLines = [sourceLines[runIndex]!.slice(4)];
for (let index = runIndex; sourceLines[index]!.endsWith("\\"); index += 1) {
  runLines.push(sourceLines[index + 1]!);
}
// Execute the actual Docker RUN recipe with its default POSIX shell. Only Bun
// and sleep are replaced; timeout, mktemp and shell control flow remain real.
const installRecipe = runLines.join("\n");
const retryNotice =
  /^bun install (exited with status \d+|did not finish within 180 seconds|was killed \(180-second limit or out of memory\)); retrying with a fresh cache$/;
const finalNotice = /^bun install failed 3 times; last status \d+$/;
// Install statuses that hang instead of exiting, as the install has under
// ARM64 emulation; the second one also ignores SIGTERM.
const stalled = -1;
const stalledIgnoringTerm = -2;
// The recipe needs GNU timeout, which stock macOS lacks.
const hasTimeout = Bun.which("timeout") !== null;

type Trace = { installs: Array<{ args: string[]; cache: string | null }>; sleeps: string[][] };

// attemptSeconds shortens the recipe's per-attempt limit (and its kill grace)
// for the stalled cases.
async function executeInstall(statuses: number[], sleepStatus = 0, attemptSeconds = 180) {
  const fixture = await mkdtemp(join(tmpdir(), "opengeni-frozen-install-"));
  const bin = join(fixture, "bin");
  const existingCache = join(fixture, "existing-cache");
  const tracePath = join(fixture, "trace.json");
  try {
    await mkdir(bin);
    await mkdir(existingCache);
    await writeFile(join(existingCache, "preserve"), "existing cache survives");
    await writeFile(tracePath, JSON.stringify({ installs: [], sleeps: [] }));
    const stub = `#!${process.execPath}
const path = process.env.OPENGENI_INSTALL_TEST_TRACE;
const trace = await Bun.file(path).json();
const command = process.argv[1].split('/').at(-1);
let status;
if (command === 'bun') {
  const statuses = JSON.parse(process.env.OPENGENI_INSTALL_TEST_STATUSES);
  const index = trace.installs.length;
  trace.installs.push({args: process.argv.slice(2), cache: process.env.BUN_INSTALL_CACHE_DIR ?? null});
  status = statuses[Math.min(index, statuses.length - 1)];
} else {
  trace.sleeps.push(process.argv.slice(2));
  status = Number(process.env.OPENGENI_INSTALL_TEST_SLEEP_STATUS);
}
if (status === ${stalledIgnoringTerm}) process.on("SIGTERM", () => {});
await Bun.write(path, JSON.stringify(trace));
if (status === ${stalled} || status === ${stalledIgnoringTerm}) await Bun.sleep(600_000);
process.exit(status);
`;
    for (const command of ["bun", "sleep"]) {
      await writeFile(join(bin, command), stub);
      await chmod(join(bin, command), 0o755);
    }
    const recipe = installRecipe.replaceAll(
      attemptLimit,
      attemptSeconds === 180
        ? attemptLimit
        : attemptLimit.replace("--kill-after=10 180 ", `--kill-after=1 ${attemptSeconds} `),
    );
    const child = Bun.spawn(["/bin/sh", "-c", recipe], {
      cwd: fixture,
      env: {
        PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        TMPDIR: fixture,
        BUN_INSTALL_CACHE_DIR: existingCache,
        OPENGENI_INSTALL_TEST_TRACE: tracePath,
        OPENGENI_INSTALL_TEST_STATUSES: JSON.stringify(statuses),
        OPENGENI_INSTALL_TEST_SLEEP_STATUS: String(sleepStatus),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await child.exited;
    const stderr = await new Response(child.stderr).text();
    const trace = JSON.parse(await readFile(tracePath, "utf8")) as Trace;
    // The shell itself reports an attempt that timeout had to SIGKILL.
    const notices = stderr.split("\n").filter((line) => line && line !== "Killed");
    const retries = exitCode !== 0 && trace.installs.length === 3 ? notices.slice(0, -1) : notices;
    for (const notice of retries) expect(notice).toMatch(retryNotice);
    expect(retries).toHaveLength(trace.sleeps.length);
    if (retries !== notices) expect(notices.at(-1)).toMatch(finalNotice);
    for (const call of trace.installs) expect(call.args).toEqual(["install", "--frozen-lockfile"]);
    expect(trace.installs[0]!.cache).toBe(existingCache);
    expect(await readFile(join(existingCache, "preserve"), "utf8")).toBe("existing cache survives");
    const retryCaches = trace.installs.slice(1).map((call) => call.cache);
    expect(new Set(retryCaches).size).toBe(retryCaches.length);
    for (const cache of retryCaches) {
      expect(cache).not.toBe(existingCache);
      expect(cache!.startsWith(`${fixture}/`)).toBe(true);
      expect((await stat(cache!)).mode & 0o777).toBe(0o700);
    }
    return { exitCode, trace, notices };
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
}

describe.skipIf(!hasTimeout)("workload source-base frozen install recovery", () => {
  test("successful first install exits immediately without retry or delay", async () => {
    const { exitCode, trace } = await executeInstall([0]);
    expect(exitCode).toBe(0);
    expect(trace.installs).toHaveLength(1);
    expect(trace.sleeps).toEqual([]);
  });

  test("recovers on the second frozen attempt with a private cache", async () => {
    const { exitCode, trace } = await executeInstall([1, 0]);
    expect(exitCode).toBe(0);
    expect(trace.installs).toHaveLength(2);
    expect(trace.sleeps).toEqual([["5"]]);
  });

  test("recovers on the third and final attempt", async () => {
    const { exitCode, trace } = await executeInstall([1, 7, 0]);
    expect(exitCode).toBe(0);
    expect(trace.installs).toHaveLength(3);
    expect(trace.sleeps).toEqual([["5"], ["10"]]);
  });

  test("persistent failure stops after three attempts and preserves terminal status", async () => {
    const { exitCode, trace, notices } = await executeInstall([1, 7, 42, 0]);
    expect(exitCode).toBe(42);
    expect(notices.at(-1)).toBe("bun install failed 3 times; last status 42");
    expect(trace.installs).toHaveLength(3);
    expect(trace.sleeps).toEqual([["5"], ["10"]]);
  });

  test("a stalled install is stopped at its limit and retried with a private cache", async () => {
    const { exitCode, trace, notices } = await executeInstall([stalled, 0], 0, 1);
    expect(exitCode).toBe(0);
    expect(trace.installs).toHaveLength(2);
    expect(trace.sleeps).toEqual([["5"]]);
    expect(notices).toEqual([
      "bun install did not finish within 180 seconds; retrying with a fresh cache",
    ]);
  });

  test("a stalled install that ignores SIGTERM is killed and retried", async () => {
    const { exitCode, trace, notices } = await executeInstall([stalledIgnoringTerm, 0], 0, 1);
    expect(exitCode).toBe(0);
    expect(trace.installs).toHaveLength(2);
    expect(notices).toEqual([
      "bun install was killed (180-second limit or out of memory); retrying with a fresh cache",
    ]);
  });

  test("a failed backoff fails closed before another install", async () => {
    const { exitCode, trace } = await executeInstall([1, 0], 19);
    expect(exitCode).toBe(19);
    expect(trace.installs).toHaveLength(1);
    expect(trace.sleeps).toEqual([["5"]]);
  });
});
