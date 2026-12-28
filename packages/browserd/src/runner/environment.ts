import { resolve } from "node:path";
import { supportedTimezone } from "./proxy-authority";
import type { ManagedBrowserRunnerOptions } from "./types";
import type { ManagedBrowserLaunch } from "./values";

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000;

/** Chrome's environment: only the machine basics a browser needs, the
 * caller's explicit additions, and the route's timezone. */
export function launchEnvironment(
  options: ManagedBrowserRunnerOptions,
  browserLaunch: ManagedBrowserLaunch | undefined,
  browserPidFile: string,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENVIRONMENT_KEYS) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  Object.assign(environment, options.environment);
  if (options.timezone) environment.TZ = supportedTimezone(options.timezone);
  // The desktop image's browser wrapper adds a default profile of its own
  // unless this names one. A wrapper from an image older than its fix adds it
  // even next to the controller's own --user-data-dir, and a sandbox keeps the
  // image it was created from, so name the controller's profile: every
  // profile switch then names the same directory and the browser stays
  // provably this controller's.
  environment.OPENGENI_BROWSER_PROFILE = resolve(options.profileDirectory);
  if (browserLaunch?.backgroundBrowserExecutable) {
    environment.OPENGENI_BACKGROUND_BROWSER_EXECUTABLE = browserLaunch.backgroundBrowserExecutable;
    environment.OPENGENI_BACKGROUND_BROWSER_PID_FILE = browserPidFile;
  }
  return environment;
}

const PASSTHROUGH_ENVIRONMENT_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "SYSTEMROOT",
  "COMSPEC",
] as const;

export function boundedTimeout(value: number | undefined): number {
  const timeout = value ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_COMMAND_TIMEOUT_MS) {
    throw new Error("browser command timeout must be a positive bounded integer");
  }
  return timeout;
}

export function boundedDriverMessage(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.replace(/[\r\n\t]+/gu, " ").trim();
  return normalized.slice(0, 2_048) || null;
}
