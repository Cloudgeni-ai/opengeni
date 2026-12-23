import { InteractionControllerError, InteractionDefiniteDriverError } from "@opengeni/interaction";
import { AgentBrowserCommandError } from "../runner/types";
import { boundedFailureCode } from "../working-runtime-journal";

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);
}

/** Bounded, content-free cause for a launch receipt; never page data or secrets. */
export function launchFailureCode(error: unknown): string {
  if (error instanceof InteractionControllerError) return boundedFailureCode(error.code);
  if (error instanceof AggregateError) return "cleanup_failed";
  const code = (error as { code?: unknown } | null)?.code;
  return boundedFailureCode(typeof code === "string" ? code : "internal");
}

const BROWSER_LAUNCH_REASON_MAX_CHARS = 1_000;

const BROWSER_MISSING_PATH_MAX_CHARS = 500;

/** Ends both missing-browser messages: the browser tool only finds a browser
 * installed system-wide, so one unpacked into a project folder never helps it
 * and clutters the user's project. */
const BROWSER_NOT_IN_PROJECT = "Do not install a browser or its libraries inside a project folder.";

/** A browser that cannot start says why, so the caller can act on it instead
 * of retrying an opaque failure. The driver's own launch message (a missing
 * Chrome, a crash on startup with its stderr) is already bounded to one line;
 * every other failure keeps its original type and contract. */
export function browserLaunchFailure(error: unknown): unknown {
  if (!(error instanceof AgentBrowserCommandError) || !error.driverMessage) return error;
  if (/^Chrome not found\b/u.test(error.driverMessage)) {
    // "Chrome not found at <path>." names the executable this machine resolved
    // or was configured with, which vanished before launch.
    const missingPath = /^Chrome not found at (.+?)\.?$/u
      .exec(error.driverMessage)?.[1]
      ?.slice(0, BROWSER_MISSING_PATH_MAX_CHARS);
    return new InteractionDefiniteDriverError(
      "unsupported",
      missingPath
        ? `The browser this machine is set up to use (${missingPath}) is missing, so a browser cannot start here. Reinstall it there, or open the browser on another placement. ${BROWSER_NOT_IN_PROJECT}`
        : `No Google Chrome or Chromium is installed on this machine, so a browser cannot start here. Install Google Chrome or Chromium system-wide in its standard location, with the official installer or the system package manager, and open the browser again, or open it on another placement. ${BROWSER_NOT_IN_PROJECT}`,
    );
  }
  const reason = error.driverMessage.slice(0, BROWSER_LAUNCH_REASON_MAX_CHARS);
  return new InteractionDefiniteDriverError(
    "driver_failed",
    `The browser could not start on this machine: ${reason}`,
  );
}
