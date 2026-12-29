import { constants } from "node:fs";
import { access, readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import { MACOS_BROWSER_EXECUTABLES, firstExecutable, linuxChromeExecutable } from "./executables";
import { validateOwnedCdpEndpoint } from "./managed-processes";
import { signalProcess } from "./process-commands";
import {
  AgentBrowserCommandError,
  type LaunchedBrowser,
  type ManagedBrowserRunnerOptions,
} from "./types";
import { DAEMON_STOP_TIMEOUT_MS } from "./values";

/** Chrome refuses to start on a smaller /dev/shm unless told to use disk. */
const MIN_DEV_SHM_AVAILABLE_BYTES = 256 * 1024 * 1024;

export async function chromeSandboxUnavailable(): Promise<boolean> {
  if (process.platform === "win32") return false;
  if (process.getuid?.() === 0) return true;
  if (process.platform !== "linux") return false;
  for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
    try {
      await access(marker, constants.F_OK);
      return true;
    } catch {
      // Not this container runtime.
    }
  }
  try {
    return /docker|kubepods|lxc/u.test(await readFile("/proc/1/cgroup", "utf8"));
  } catch {
    return false;
  }
}

export async function sharedMemoryTooSmall(): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    const stats = await statfs("/dev/shm");
    return stats.bavail * stats.bsize < MIN_DEV_SHM_AVAILABLE_BYTES;
  } catch {
    return false;
  }
}

function windowsChromeExecutables(): string[] {
  return [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]
    .filter((base): base is string => Boolean(base))
    .flatMap((base) => [
      join(base, "Google", "Chrome", "Application", "chrome.exe"),
      join(base, "Chromium", "Application", "chrome.exe"),
    ]);
}

/** The machine's own Chrome when no launch wrapper or configured executable
 * names one. */
export async function defaultChromeExecutable(): Promise<string | undefined> {
  if (process.platform === "linux") return await linuxChromeExecutable();
  if (process.platform === "darwin") return await firstExecutable(MACOS_BROWSER_EXECUTABLES);
  if (process.platform === "win32") return await firstExecutable(windowsChromeExecutables());
  return undefined;
}

/** The CDP endpoint Chrome records in its profile once DevTools listens, or
 * null while the file is absent or still being written. */
export async function readDevToolsEndpoint(path: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const [port, browserPath] = raw.trim().split("\n");
  if (
    !port ||
    !/^[1-9][0-9]{0,4}$/u.test(port) ||
    !/^\/devtools\/browser\/[0-9a-f-]{36}$/u.test(browserPath ?? "")
  )
    return null;
  const endpoint = `ws://127.0.0.1:${port}${browserPath}`;
  validateOwnedCdpEndpoint(endpoint);
  return endpoint;
}

export async function stopLaunchedBrowser(launched: LaunchedBrowser): Promise<void> {
  const stopped = async (): Promise<boolean> => {
    if (launched.exited !== null) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        launched.exit.then(() => true),
        new Promise<false>((done) => {
          timer = setTimeout(done, DAEMON_STOP_TIMEOUT_MS, false);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  if (launched.exited !== null || launched.pid <= 0) return;
  signalProcess(launched.pid, "SIGTERM");
  if (await stopped()) return;
  stopLaunchedProcessGroup(launched.pid);
  if (!(await stopped())) {
    throw new AgentBrowserCommandError("process_failed", "managed browser did not terminate");
  }
}

export function stopLaunchedProcessGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(process.platform === "win32" ? pid : -pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Wait until a file exists, for at most timeoutMs. */
export async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(path);
      return;
    } catch {}
    if (Date.now() >= deadline) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

/** Whether this managed browser opens a native window. */
export function windowedBrowser(
  options: Pick<ManagedBrowserRunnerOptions, "headed" | "offscreen">,
): boolean {
  return options.headed && options.offscreen !== true;
}

/** Where a headed managed browser is shown. */
export type ManagedBrowserDisplay = "window" | "offscreen";

/** The display a launch with these options gets: the same choice that adds
 * or leaves out --headless=new in managedChromeArguments. */
export function managedBrowserDisplay(
  options: Pick<ManagedBrowserRunnerOptions, "headed" | "offscreen">,
): ManagedBrowserDisplay | null {
  if (!options.headed) return null;
  return windowedBrowser(options) ? "window" : "offscreen";
}
