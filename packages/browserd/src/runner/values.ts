import type { LinuxBrowserScope } from "./browser-scope";

export const DAEMON_STOP_TIMEOUT_MS = 3_000;

/** A whole-host process listing (every process with its command line) is far
 * larger than a single-process query and may take longer on a busy host. */
export const PROCESS_INVENTORY_LIMITS = { maxBytes: 32 * 1024 * 1024, timeoutMs: 10_000 } as const;

export type ManagedBrowserLaunch = {
  executablePath: string;
  actualExecutablePath?: string | null;
  backgroundBrowserExecutable?: string;
  cleanupPaths?: readonly string[];
  /** Where the launch wrapper keeps Chrome's last stderr bytes. */
  stderrLog?: string;
  /** Created once the wrapper has finished writing stderrLog for a launch. */
  stderrDone?: string;
  scope?: LinuxBrowserScope | null;
  networkNotice?: string | null;
  /** The wrapper starts the browser's lease guard (see process-lease.ts). */
  guarded?: boolean;
};
