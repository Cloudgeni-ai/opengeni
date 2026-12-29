import { execFile, spawnSync } from "node:child_process";
import { closeSync, openSync, writeSync } from "node:fs";
import { win32 } from "node:path";
import type { AgentPlatform } from "../agent-cli";

export interface RunResult {
  code: number;
  output: string;
  /** Killed for running past its time limit. */
  timedOut: boolean;
}

/** Marks the agent as the app's helper: the app asks for permissions and restarts it. */
export const HOST_ENV = { OPENGENI_AGENT_HOST: "desktop-app" };

export function run(
  file: string,
  args: readonly string[],
  options: { env?: Record<string, string>; timeoutMs: number },
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env: { ...process.env, ...HOST_ENV, ...options.env },
        timeout: options.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        const timedOut = Boolean(error?.killed);
        resolve({ code, output: `${stdout}\n${stderr}`, timedOut });
      },
    );
  });
}

/** How long an agent on Windows gets to say goodbye before it is ended. */
export const WINDOWS_GOODBYE_MS = 2_000;

/** The config directory of a Windows agent with this environment, as the agent resolves it. */
export function windowsConfigDir(env: Record<string, string | undefined>): string | null {
  if (env.OPENGENI_CONFIG_DIR) return env.OPENGENI_CONFIG_DIR;
  if (env.XDG_CONFIG_HOME) return win32.join(env.XDG_CONFIG_HOME, "opengeni", "agent");
  const home = env.HOME || env.USERPROFILE;
  return home ? win32.join(home, ".config", "opengeni", "agent") : null;
}

/** The pipe a running Windows agent takes stop requests on (the agent's `windows_control`). */
export function windowsStopPipe(configDir: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(configDir.toLowerCase(), "utf8")) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return `\\\\.\\pipe\\opengeni-agent-stop-${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Asks a Windows agent to stop, so it can tell the server it is leaving. A
 * process that just disappears keeps this computer's connection for a while,
 * and the next one has to wait for it. False when no agent takes the request.
 */
export function askWindowsAgentToStop(configDir: string | null): boolean {
  if (configDir === null) return false;
  try {
    const pipe = openSync(windowsStopPipe(configDir), "r+");
    try {
      writeSync(pipe, "stop");
    } finally {
      closeSync(pipe);
    }
    return true;
  } catch {
    return false;
  }
}

/** Blocks until the process is gone, or the time is up. True when it is gone. */
export function waitForExit(pid: number, timeoutMs: number): boolean {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() >= until) return false;
    Atomics.wait(cell, 0, 0, 25);
  }
}

export function killTree(pid: number, platform: AgentPlatform, force: boolean, now = false): void {
  try {
    if (platform === "win32") {
      // A console-less Windows program gets no signal; end it with its helpers.
      const args = ["/PID", String(pid), "/T", "/F"];
      if (now) spawnSync("taskkill", args, { windowsHide: true, timeout: 5_000 });
      else execFile("taskkill", args, { windowsHide: true }, () => undefined);
    } else {
      process.kill(pid, force ? "SIGKILL" : "SIGTERM");
    }
  } catch {
    // Already gone.
  }
}
