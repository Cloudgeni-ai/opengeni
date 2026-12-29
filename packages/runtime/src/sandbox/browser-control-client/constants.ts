import { INTERACTION_ACTION_DEADLINE_MAX_MS } from "@opengeni/contracts";
import type { BrowserControlPlacementSession } from "./types";

export const CLIENT_ROOT = "/tmp/opengeni-private/browser-control-client";

const MANAGED_PLACEMENT_CONTROLLER_WORKDIR = "/workspace";

const NATIVE_PLACEMENT_CONTROLLER_WORKDIR = "/tmp";

export const BROWSER_CONTROL_ADMIN_TOKEN_FILE = "/tmp/opengeni-browserd/authority/admin-token";

export const COMMAND_OK = "OPENGENI_BROWSER_CONTROL_CLIENT_OK";

export const TOKEN_PATTERN = /^[A-Za-z0-9._~-]{32,2048}$/u;

export const MAX_REQUEST_TIMEOUT_MS = INTERACTION_ACTION_DEADLINE_MAX_MS;

export const BROWSER_STATE_TRANSFER_TIMEOUT_MS = 20 * 60_000;

/** Stopping writes the recording's bundle (up to 200 MB) to local disk. */
export const BROWSER_RECORDING_STOP_TIMEOUT_MS = 2 * 60_000;

/** How long one staging request waits for workspace files to finish copying
 * to the browser before it reports progress and asks again. */
export const BROWSER_STAGING_WAIT_MS = 45_000;

/** Staging that reports no new byte for this long has stopped. */
export const BROWSER_STAGING_STALL_MS = 5 * 60_000;

/** Slack for the controller to answer after its bounded upload wait. */
export const BROWSER_UPLOAD_RESPONSE_MARGIN_MS = 15_000;

export const PRIVATE_READ_CHUNK_BYTES = 512 * 1024;

export const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

// Connected-machine browserd binds an OS-assigned loopback port. The agent
// owns that endpoint, so the API must never fall back to the image port merely
// because a fresh request constructed a fresh client. Cache the negotiated
// endpoint by its physical authority fence; a transport failure invalidates it
// and performs one idempotent ensure/retry below.
export const nativeControllerPorts = new Map<string, number>();

/** Controller I/O uses absolute private paths under /tmp, so its cwd carries
 * no data authority. Connected Machines need a native /tmp cwd because their
 * session directory may disappear; managed sandboxes must use /workspace
 * because provider exec confines workdir to the workspace root. */
export function placementControllerWorkdir(session: BrowserControlPlacementSession): string {
  if (!session.ensureBrowserControl) return MANAGED_PLACEMENT_CONTROLLER_WORKDIR;
  // A Windows machine has no /tmp. The relative "." resolves to its reported
  // workspace root, which exists for the connection's lifetime.
  return session.controllerHostOs?.() === "windows" ? "." : NATIVE_PLACEMENT_CONTROLLER_WORKDIR;
}
