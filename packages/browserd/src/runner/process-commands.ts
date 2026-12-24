import { spawn } from "node:child_process";
import { readFile, readlink, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { AgentBrowserCommandError } from "./types";
import { DAEMON_STOP_TIMEOUT_MS } from "./values";

const PROCESS_QUERY_TIMEOUT_MS = 2_000;

const MAX_PROCESS_QUERY_BYTES = 8 * 1024;

export async function processInScope(pid: number, unit: string): Promise<boolean> {
  try {
    const cgroup = await readFile(`/proc/${pid}/cgroup`, "utf8");
    return cgroup
      .split("\n")
      .some((line) => line.startsWith("0::") && line.split("/").includes(unit));
  } catch {
    return false;
  }
}

export async function processSucceeds(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<boolean> {
  const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  timer.unref?.();
  try {
    const code = await new Promise<number | null>((resolveExit) => {
      child.once("error", () => resolveExit(null));
      child.once("close", resolveExit);
    });
    return code === 0;
  } finally {
    clearTimeout(timer);
  }
}

export async function sameExecutable(pid: number, expectedPath: string): Promise<boolean> {
  const expected = await realpath(expectedPath);
  if (process.platform === "linux") {
    try {
      return (await realpath(await readlink(`/proc/${pid}/exe`))) === expected;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  if (process.platform === "darwin") {
    const command = (
      await boundedProcessOutput("/bin/ps", ["-p", String(pid), "-o", "comm="])
    ).trim();
    if (!command) return false;
    try {
      return (await realpath(command)) === expected;
    } catch {
      return false;
    }
  }
  if (process.platform === "win32") {
    const output = await boundedProcessOutput("tasklist.exe", [
      "/FI",
      `PID eq ${pid}`,
      "/FO",
      "CSV",
      "/NH",
    ]);
    return output
      .toLocaleLowerCase("en-US")
      .includes(`"${basename(expected).toLocaleLowerCase("en-US")}"`);
  }
  return false;
}

export async function processRunning(pid: number): Promise<boolean> {
  if (process.platform === "linux") {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const commandEnd = stat.lastIndexOf(")");
      if (commandEnd < 0 || !/^[A-Z]$/u.test(stat.slice(commandEnd + 2, commandEnd + 3))) {
        throw new AgentBrowserCommandError("process_failed", "process liveness is unproven");
      }
      return stat.slice(commandEnd + 2, commandEnd + 3) !== "Z";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return false;
      throw error;
    }
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export async function waitForProcessStop(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (!(await processRunning(pid))) return true;
    await new Promise((done) => setTimeout(done, 25));
  } while (Date.now() < deadline);
  return !(await processRunning(pid));
}

export async function boundedProcessOutput(
  command: string,
  args: readonly string[],
  limits: { maxBytes: number; timeoutMs: number } = {
    maxBytes: MAX_PROCESS_QUERY_BYTES,
    timeoutMs: PROCESS_QUERY_TIMEOUT_MS,
  },
): Promise<string> {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  let overflow = false;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.byteLength;
    if (bytes <= limits.maxBytes) chunks.push(chunk);
    else {
      overflow = true;
      child.kill("SIGKILL");
    }
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), limits.timeoutMs);
  timer.unref?.();
  const code = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("close", resolveExit);
  }).finally(() => clearTimeout(timer));
  if (overflow || code !== 0) return "";
  return Buffer.concat(chunks).toString("utf8");
}

export async function processBirth(pid: number): Promise<string> {
  if (process.platform === "linux") {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat
      .slice(stat.lastIndexOf(")") + 2)
      .trim()
      .split(/\s+/u);
    const startTime = fields[19];
    const bootId = await currentBootId();
    if (!startTime || !/^[0-9]+$/u.test(startTime)) {
      throw new AgentBrowserCommandError("process_failed", "owned browser birth is unavailable");
    }
    return `${bootId}:${startTime}`;
  }
  const birth = (
    await boundedProcessOutput("/bin/ps", ["-p", String(pid), "-o", "lstart="])
  ).trim();
  if (!birth || birth.length > 128)
    throw new AgentBrowserCommandError("process_failed", "owned browser birth is unavailable");
  return birth;
}

async function currentBootId(): Promise<string> {
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  if (!/^[0-9a-f-]{36}$/iu.test(bootId)) {
    throw new AgentBrowserCommandError("process_failed", "owned browser birth is unavailable");
  }
  return bootId;
}

/** True only when a Linux birth record names a boot other than the current one. */
export async function bornInEarlierBoot(birth: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  const recorded = /^([0-9a-f-]{36}):[0-9]+$/iu.exec(birth);
  if (!recorded) return false;
  return recorded[1]!.toLowerCase() !== (await currentBootId()).toLowerCase();
}

export function browserLineageUnavailable(): AgentBrowserCommandError {
  return new AgentBrowserCommandError("process_failed", "owned browser lineage is unproven");
}

export async function processParentPid(pid: number): Promise<number> {
  const raw =
    process.platform === "linux"
      ? (await readFile(`/proc/${pid}/stat`, "utf8")).split(/\) /u).at(-1)!.trim().split(/\s+/u)[1]
      : (await boundedProcessOutput("/bin/ps", ["-p", String(pid), "-o", "ppid="])).trim();
  const parent = Number(raw);
  if (
    !raw ||
    !/^[1-9][0-9]{0,9}$/u.test(raw) ||
    !Number.isSafeInteger(parent) ||
    parent < 2 ||
    parent > 2_147_483_647
  )
    throw browserLineageUnavailable();
  return parent;
}

export async function processExecutablePath(pid: number): Promise<string> {
  const path =
    process.platform === "linux"
      ? await readlink(`/proc/${pid}/exe`)
      : (await boundedProcessOutput("/bin/ps", ["-p", String(pid), "-o", "comm="])).trim();
  if (!path || !path.startsWith("/")) throw browserLineageUnavailable();
  return await realpath(path);
}

/** The file name of a process's executable, including one an upgrade has
 * since removed (Linux reports it with a " (deleted)" suffix). */
export async function processExecutableName(pid: number): Promise<string> {
  const path =
    process.platform === "linux"
      ? (await readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/u, "")
      : (await boundedProcessOutput("/bin/ps", ["-p", String(pid), "-o", "comm="])).trim();
  return basename(path);
}

export async function stopIdentifiedProcess(pid: number): Promise<void> {
  signalProcess(pid, "SIGTERM");
  if (await waitForProcessStop(pid, DAEMON_STOP_TIMEOUT_MS)) return;
  signalProcess(pid, "SIGKILL");
  if (!(await waitForProcessStop(pid, DAEMON_STOP_TIMEOUT_MS))) {
    throw new AgentBrowserCommandError("process_failed", "owned browser did not terminate");
  }
}
