import type { BrowserTarget } from "@opengeni/contracts";
import type { BrowserRuntimeSnapshot } from "../cdp-driver/types";
import type { Runtime } from "./types";

export const BROWSER_DRIVER_ID = "opengeni.cdp.v1";

export const BROWSER_DRIVER_SCHEMA_VERSION = 1;

export const MAX_STATE_AAD_BYTES = 16 * 1024;

export const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export function aggregateFailure(
  errors: readonly unknown[],
  message: string,
  cause: unknown,
): AggregateError {
  return new AggregateError(errors, message, { cause });
}

/** Managed browsers stop after this long unused. The profile, tabs and
 * downloads stay on disk, and the next request relaunches the browser on them,
 * so an idle browser costs no memory or CPU while waiting. */
export const BROWSER_IDLE_RELEASE_MS = 10 * 60_000;

export function snapshotWithTargets(
  snapshot: BrowserRuntimeSnapshot,
  targets: readonly BrowserTarget[],
): BrowserRuntimeSnapshot {
  return {
    ...snapshot,
    tabs: targets
      .filter((target) => target.kind === "page" || target.kind === "popup")
      .map((target) => ({ url: target.url, selected: target.selected })),
  };
}

/** Graceful shutdown keeps this owned browser running and its next causal
 * request reattaches it from the completed working-runtime launch receipt. */
export function hasPreservableWorkingRuntime(runtime: Runtime): boolean {
  return (
    runtime.lifecycle === "active" &&
    !runtime.driver.isTerminal?.() &&
    runtime.workingJournal !== null &&
    runtime.workingReceipt?.intent === "launch" &&
    runtime.workingReceipt.state === "completed" &&
    runtime.workingReceipt.process !== null &&
    runtime.workingReceipt.directoryLaunchAllowed
  );
}
