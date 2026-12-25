import { spawn, type ChildProcess } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

/**
 * Runs a script in its own process, in its own private directory, within
 * limits this process enforces from outside. Work on an untrusted file can
 * then run out of time, memory or disk, or crash, without taking this process
 * down. It is a resource boundary, not a sandbox: the script runs as the same
 * user.
 */

export type IsolatedProcessLimits = {
  /** Wall-clock time for the whole process group. */
  milliseconds: number;
  /**
   * Private memory of the whole process group, sampled several times a second,
   * so a very fast allocation can pass it briefly. Enforced on Linux only.
   */
  memoryBytes?: number;
  /** Everything in the private directory, input files included. */
  directoryBytes?: number;
  /** What the script may write as its result. */
  resultBytes: number;
};

export type IsolatedProcessInput = {
  /**
   * An ES module whose default export does the work:
   * `export default async ({ args, write }) => { ... }`. It runs with the
   * private directory as its working directory, holding `files`, and calls
   * `write(text or bytes)` to append to the result. Import dependencies by
   * absolute file URL, passed in `args`.
   */
  script: string;
  /** JSON the script receives as `args`. */
  args?: unknown;
  files?: Readonly<Record<string, Uint8Array>>;
  /** Variables to add. Nothing is inherited; HOME and TMPDIR are the private directory. */
  env?: Readonly<Record<string, string | undefined>>;
  limits: IsolatedProcessLimits;
  /** Ends the process group; the call then rejects with the signal's reason. */
  signal?: AbortSignal | undefined;
  /** Prepares the private directory further before the process starts. */
  prepare?: (directory: string) => Promise<void>;
};

export type IsolatedProcessLimit = "time" | "memory" | "disk" | "result";

/** The work went over a limit; the same input will again. */
export class IsolatedProcessLimitError extends Error {
  constructor(readonly limit: IsolatedProcessLimit) {
    super(`The isolated process went over its ${limit} limit`);
    this.name = "IsolatedProcessLimitError";
  }
}

/** The process ended without an answer: it crashed, or something else ended it. */
export class IsolatedProcessStoppedError extends Error {
  constructor(options?: ErrorOptions) {
    super("The isolated process stopped unexpectedly", options);
    this.name = "IsolatedProcessStoppedError";
  }
}

const DIRECTORY_PREFIX = "opengeni-isolated-";
/** Longer than any run, so only a dead process's directory qualifies. */
const STALE_DIRECTORY_MS = 2 * 60 * 60 * 1000;
const MEMORY_SAMPLE_MS = 200;
const DIRECTORY_SAMPLE_MS = 1_000;
const MAX_OUTCOME_BYTES = 64 * 1024;

const RUNNER_FILE = "opengeni-runner.mjs";
const SCRIPT_FILE = "opengeni-script.mjs";
const RESULT_FILE = "opengeni-result";
const OUTCOME_FILE = "opengeni-outcome.json";

// Standard input stays open for as long as the parent lives. When it closes,
// the parent is gone, and the process ends itself and everything it started. A
// thread watches it, because the script may keep the main one busy.
const WATCHER = `
const { readSync } = require("node:fs");
const pause = new Int32Array(new SharedArrayBuffer(4));
const byte = new Uint8Array(1);
for (;;) {
  try {
    if (readSync(0, byte) === 0) break;
  } catch (error) {
    if (error.code !== "EAGAIN") break;
  }
  Atomics.wait(pause, 0, 0, 250);
}
process.kill(-process.pid, "SIGKILL");
`;

const RUNNER = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { Worker } from "node:worker_threads";
// Node waits for the watching thread before it exits, and that thread is
// blocked reading. So the process ends itself outright, here and when a script
// exits on its own; what counts as success is the outcome file, not the exit
// code.
const end = () => process.kill(process.pid, "SIGKILL");
process.on("exit", end);
if (process.platform === "win32") {
  const stop = () => process.exit(1);
  process.stdin.on("end", stop).on("error", stop).resume();
} else {
  new Worker(${JSON.stringify(WATCHER)}, { eval: true }).unref();
}
try { setPriority(10); } catch {}
// If the host runs out of memory, this process should go first, not its parent.
try { writeFileSync("/proc/self/oom_score_adj", "1000"); } catch {}
const { args, resultBytes } = JSON.parse(readFileSync("opengeni-args.json", "utf8"));
const overLimit = new Error("result limit");
let written = 0;
const write = (value) => {
  const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  written += bytes.byteLength;
  if (written > resultBytes) throw overLimit;
  appendFileSync("${RESULT_FILE}", bytes);
};
let outcome;
try {
  writeFileSync("${RESULT_FILE}", "");
  const { default: run } = await import("./${SCRIPT_FILE}");
  await run({ args, write });
  outcome = { done: true };
} catch (error) {
  outcome = written > resultBytes
    ? { limit: "result" }
    : { message: String(error instanceof Error ? error.message : error).slice(0, 4000) };
}
writeFileSync("${OUTCOME_FILE}", JSON.stringify(outcome));
end();
`;

/** Whether this process's own executable can run a script file (Bun or Node). */
export function isolatedProcessAvailable(executable = process.execPath): boolean {
  return /^(?:bun|node)(?:\.exe)?$/iu.test(basename(executable));
}

/**
 * Runs `input.script` and returns what it wrote. An error the script throws is
 * thrown here with the same message. The private directory and every process
 * the script started are gone when this settles.
 */
export async function runIsolatedProcess(input: IsolatedProcessInput): Promise<Uint8Array> {
  input.signal?.throwIfAborted();
  await sweepStaleDirectories();
  // Created for this user only (0700).
  const directory = await mkdtemp(join(await realpath(tmpdir()), DIRECTORY_PREFIX));
  try {
    await mkdir(join(directory, "tmp"), { mode: 0o700 });
    for (const [name, bytes] of Object.entries(input.files ?? {})) {
      if (basename(name) !== name) throw new TypeError("Isolated file names cannot hold a path");
      await writeFile(join(directory, name), bytes, { flag: "wx", mode: 0o600 });
    }
    const { resultBytes } = input.limits;
    for (const [name, text] of [
      [RUNNER_FILE, RUNNER],
      [SCRIPT_FILE, input.script],
      ["opengeni-args.json", JSON.stringify({ args: input.args ?? null, resultBytes })],
    ] as const) {
      await writeFile(join(directory, name), text, { flag: "wx", mode: 0o600 });
    }
    await input.prepare?.(directory);
    await runToExit(directory, input);
    return await readResult(directory, resultBytes);
  } finally {
    // A directory that can't be removed now goes with the next sweep.
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

async function runToExit(directory: string, input: IsolatedProcessInput): Promise<void> {
  const { limits, signal } = input;
  signal?.throwIfAborted();
  const child = spawn(process.execPath, [join(directory, RUNNER_FILE)], {
    cwd: directory,
    detached: process.platform !== "win32",
    env: environment(directory, input.env),
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  child.stdin?.on("error", () => undefined);
  const ended = new Promise<{ error?: unknown }>((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", () => resolve({}));
  });
  let exceeded: IsolatedProcessLimit | null = null;
  const exceed = (limit: IsolatedProcessLimit) => {
    exceeded ??= limit;
    killGroup(child);
  };
  const timer = setTimeout(() => exceed("time"), limits.milliseconds);
  const onAbort = () => killGroup(child);
  signal?.addEventListener("abort", onAbort, { once: true });
  const samples: Array<() => void> = [];
  const { memoryBytes, directoryBytes } = limits;
  if (memoryBytes !== undefined && child.pid !== undefined && process.platform === "linux") {
    const group = child.pid;
    samples.push(
      sample(MEMORY_SAMPLE_MS, async () => {
        if ((await processGroupMemoryBytes(group)) > memoryBytes) exceed("memory");
      }),
    );
  }
  if (directoryBytes !== undefined) {
    samples.push(
      sample(DIRECTORY_SAMPLE_MS, async () => {
        if ((await directorySizeBytes(directory)) > directoryBytes) exceed("disk");
      }),
    );
  }
  try {
    const end = await ended;
    signal?.throwIfAborted();
    if (exceeded) throw new IsolatedProcessLimitError(exceeded);
    if ("error" in end) throw new IsolatedProcessStoppedError({ cause: end.error });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    for (const stop of samples) stop();
    // Anything the script started and left running.
    killGroup(child);
  }
}

async function readResult(directory: string, resultBytes: number): Promise<Uint8Array> {
  const read = async (name: string, maxBytes: number) => {
    const path = join(directory, name);
    const info = await lstat(path);
    if (!info.isFile() || info.size > maxBytes) throw new IsolatedProcessStoppedError();
    return await readFile(path);
  };
  let outcome: { done?: boolean; limit?: string; message?: string };
  try {
    outcome = JSON.parse((await read(OUTCOME_FILE, MAX_OUTCOME_BYTES)).toString("utf8"));
  } catch (error) {
    throw new IsolatedProcessStoppedError({ cause: error });
  }
  if (outcome.limit === "result") throw new IsolatedProcessLimitError("result");
  if (typeof outcome.message === "string") throw new Error(outcome.message);
  if (outcome.done !== true) throw new IsolatedProcessStoppedError();
  return await read(RESULT_FILE, resultBytes);
}

function environment(
  directory: string,
  extra: IsolatedProcessInput["env"],
): Record<string, string> {
  const temporary = join(directory, "tmp");
  const values: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    // Windows starts no process without it.
    SystemRoot: process.platform === "win32" ? process.env.SystemRoot : undefined,
    LANG: "C.UTF-8",
    HOME: directory,
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    ...extra,
  };
  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") child.kill("SIGKILL");
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Repeats `check` until stopped. The pause grows with the time a check takes,
 * so a host with very many processes or files never spends itself on checking.
 */
function sample(everyMs: number, check: () => Promise<void>): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const next = (delay: number) => {
    timer = setTimeout(async () => {
      const started = performance.now();
      await check().catch(() => undefined);
      if (!stopped) next(Math.max(everyMs, 10 * (performance.now() - started)));
    }, delay);
  };
  next(everyMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

/** Private memory of every process in a group: what ending them would free. */
async function processGroupMemoryBytes(group: number): Promise<number> {
  let total = 0;
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = await readFile(`/proc/${entry}/stat`, "utf8");
      // After the parenthesised command name: state, parent, process group.
      if (Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]) !== group) continue;
      const status = await readFile(`/proc/${entry}/status`, "utf8");
      const kilobytes = (name: string) =>
        Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "mu").exec(status)?.[1] ?? Number.NaN);
      const own = kilobytes("RssAnon") + kilobytes("RssShmem");
      total += (Number.isNaN(own) ? kilobytes("VmRSS") || 0 : own) * 1024;
    } catch {
      // It ended while being read.
    }
  }
  return total;
}

async function directorySizeBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) total += await directorySizeBytes(path);
    else total += (await lstat(path).catch(() => null))?.size ?? 0;
  }
  return total;
}

let lastSweep = Number.NEGATIVE_INFINITY;

/** Removes directories that a killed process left behind. */
async function sweepStaleDirectories(): Promise<void> {
  if (performance.now() - lastSweep < STALE_DIRECTORY_MS) return;
  lastSweep = performance.now();
  const root = tmpdir();
  for (const name of await readdir(root).catch(() => [])) {
    if (!name.startsWith(DIRECTORY_PREFIX)) continue;
    const path = join(root, name);
    try {
      const info = await lstat(path);
      if (!info.isDirectory() || Date.now() - info.mtimeMs < STALE_DIRECTORY_MS) continue;
      await rm(path, { recursive: true, force: true });
    } catch {
      // Another user's, or another process removed it first.
    }
  }
}
