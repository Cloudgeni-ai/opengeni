import { execFile, spawnSync } from "node:child_process";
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
