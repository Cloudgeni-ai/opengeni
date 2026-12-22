import { errorMessage } from "@opengeni/contracts/values";
import { type LeaseSnapshot, type ReapDrainable, listMeterableWarmLeases } from "@opengeni/db";
import {
  createSandboxClientForBackend,
  deserializeSandboxSessionStateEnvelope,
  isProviderSandboxNotFoundError,
  resumeExactSandboxSession,
  sandboxBackendForSdkBackendId,
  sandboxProviderInstanceIdFromEnvelope,
} from "@opengeni/runtime/sandbox";
import { CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES } from "../../concurrency";
import type { SandboxDrainSkipReason } from "../../observability-metrics/sandbox-drains";
import type { SandboxDrainActivityInput } from "../../sandbox-reaper-contract";
import { drainClosedComputeOrganizations } from "../sandbox-compute-bounds";
import type { ControlActivityServices as ActivityServices } from "../types";
import {
  RETAINED_PROCESS_PROBE_TIMEOUT,
  type RetainedProcessProbeClient,
  withRetainedProcessProbeTimeout,
} from "./probe-session";
import { SANDBOX_MAINTENANCE_ITEM_CONCURRENCY } from "./sweep-support";

export type SandboxLeaseSweepPlan = {
  drainable: ReapDrainable[];
  timeoutClass: SandboxDrainActivityInput["timeoutClass"];
  snapshotTimeoutMs: number;
  captureTimeoutMs: number;
  /** Deadline rotations admitted immediately before inventory, so zero-holder
   * boxes enter the same sweep instead of paying another schedule period. */
  rotationsRequested: number;
};

export type SandboxIdleCheckpointActivityResult = {
  status: "checkpointed" | "skipped";
  reason?: string;
};

/** Children per sweep; the next sweep continues with the least recently tried
 * boxes (each box is tried at most once per snapshot interval). Half the
 * lifecycle worker's activity slots, so a burst of captures never queues the
 * drains that stop idle boxes behind it. */
export const SANDBOX_IDLE_CHECKPOINT_BATCH = Math.max(
  1,
  Math.floor(CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES / 2),
);

export type SandboxLeaseSweepMaintenanceResult = {
  metered: number;
  forceDrained: number;
  rotationsRequested: number;
  modalOrphansTerminated: number;
};

export type SandboxDrainActivityResult =
  | { status: "terminated" }
  | { status: "skipped"; reason?: SandboxDrainSkipReason };

/** Why `terminateDrainableBox` returned false, filled in before each return. */
export type SandboxDrainSkip = {
  reason: SandboxDrainSkipReason | null;
  backend: string | null;
  /** Diagnostic only: what an open-request wait is waiting for. */
  blocker?: "supervised_command" | "open_request" | "retired_backend_box";
  admissionIds?: string[];
};

/** Resume the exact warm box by id for an idle checkpoint, with no cold
 * restore and no replacement. Returns null when the provider no longer has
 * it; the ordinary loss paths own that box. The session is not closed: the
 * box keeps running its commands. */
export async function resumeIdleCheckpointSessionAtProvider(
  settings: ActivityServices["settings"],
  lease: LeaseSnapshot,
): Promise<unknown | null> {
  const durableBackendId = (lease.resumeBackendId ?? lease.backend) as string;
  const backend = sandboxBackendForSdkBackendId(durableBackendId) ?? durableBackendId;
  if (backend !== "modal" || !lease.instanceId || !lease.resumeState) {
    throw new Error(`sandbox backend ${backend} has no resumable idle checkpoint box`);
  }
  if (sandboxProviderInstanceIdFromEnvelope(lease.resumeState) !== lease.instanceId) {
    throw new Error("idle checkpoint lease envelope does not name its provider instance");
  }
  const client = createSandboxClientForBackend(backend as never, settings) as
    | RetainedProcessProbeClient
    | undefined;
  if (!client?.resume) {
    throw new Error(`sandbox backend ${backend} cannot resume an idle checkpoint box`);
  }
  try {
    const envelopeSessionState =
      (lease.resumeState as { sessionState?: unknown }).sessionState ?? lease.resumeState;
    const resumedState = await deserializeSandboxSessionStateEnvelope(
      client as never,
      envelopeSessionState,
      lease.instanceId,
    );
    if (resumedState === undefined) {
      throw new Error(`sandbox backend ${backend} returned no resumable provider state`);
    }
    const resumed = await withRetainedProcessProbeTimeout(
      resumeExactSandboxSession(client, backend, resumedState, lease.instanceId),
    );
    return resumed.session;
  } catch (error) {
    if (error === RETAINED_PROCESS_PROBE_TIMEOUT) {
      throw new Error("idle checkpoint provider resume timed out", { cause: error });
    }
    if (isProviderSandboxNotFoundError(client.backendId, error)) return null;
    throw error;
  }
}

/** The sweep's closed-organization drain may take this long before the
 * inventory goes on without waiting for it (its drains still land). */
export const SANDBOX_CLOSED_COMPUTE_DRAIN_BUDGET_MS = 15_000;

export async function drainClosedComputeOrganizationsBounded(
  services: Parameters<typeof drainClosedComputeOrganizations>[0],
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pass = (async () => {
    const leases = await listMeterableWarmLeases(services.db);
    return await drainClosedComputeOrganizations(services, leases, {
      concurrency: SANDBOX_MAINTENANCE_ITEM_CONCURRENCY,
    });
  })().catch((error: unknown) => {
    services.observability.warn("sandbox reaper: closed compute drain failed", {
      error: errorMessage(error),
    });
    return null;
  });
  try {
    await Promise.race([
      pass,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SANDBOX_CLOSED_COMPUTE_DRAIN_BUDGET_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
