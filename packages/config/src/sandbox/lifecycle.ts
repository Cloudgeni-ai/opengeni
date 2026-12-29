import {
  CAPABILITY_DESCRIPTORS,
  type SandboxBackend,
  isRetiredSandboxBackend,
} from "@opengeni/contracts";
import type { z } from "zod";
import type { Settings } from "../settings/schema";
import {
  SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
  SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS,
  SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS,
  SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS,
  SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS,
  SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS,
} from "./lifecycle-bounds";

/**
 * The Modal sandbox idle timeout (seconds) the provider actually passes as
 * idleTimeoutMs (sandbox-file-persistence). When the operator did not pin
 * OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS we DEFAULT it to the hard lifetime
 * (modalTimeoutSeconds): Opengeni's reaper owns box lifecycle, so Modal's
 * built-in idle-reap (which would otherwise fire on its short server default and
 * kill the box BEFORE the reaper can snapshot /workspace) is pushed out to the
 * hard backstop. An explicit smaller value is honoured (the boot invariant keeps
 * it above reaperPeriod + idleGrace so a drained box still survives long enough
 * to be persisted).
 */
export function effectiveModalIdleTimeoutSeconds(settings: Settings): number {
  return settings.modalIdleTimeoutSeconds ?? settings.modalTimeoutSeconds;
}

export type EffectiveSandboxLifecycle = {
  hardLifetimeMs: number | null;
  renewableTtlSeconds: number | null;
  providerIdleTimeoutMs: number | null;
  rotationLeadMs: number | null;
};

/**
 * The longest an OpenSandbox box could outlive the last renewal of its TTL: the
 * largest box TTL Opengeni's OpenSandbox setting ever allowed. Nothing
 * renews a box once its backend is removed, so after this a box left behind
 * by an older version can no longer be running.
 */
export const RETIRED_OPENSANDBOX_MAX_TTL_SECONDS = 86_400;

/** Resolve provider lifecycle clocks without teaching generic callers Modal
 * field names. Modal's returned values are exactly the pre-existing
 * hard/idle/rotation values; a retired OpenSandbox box exposes only the
 * renewable TTL it could still have left. */
export function effectiveSandboxLifecycle(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend> = settings.sandboxBackend,
): EffectiveSandboxLifecycle {
  if (backend === "modal") {
    return {
      hardLifetimeMs: settings.modalTimeoutSeconds * 1000,
      renewableTtlSeconds: null,
      providerIdleTimeoutMs: effectiveModalIdleTimeoutSeconds(settings) * 1000,
      rotationLeadMs: settings.sandboxRotationLeadMs,
    };
  }
  if (isRetiredSandboxBackend(backend)) {
    return {
      hardLifetimeMs: null,
      renewableTtlSeconds: RETIRED_OPENSANDBOX_MAX_TTL_SECONDS,
      providerIdleTimeoutMs: null,
      rotationLeadMs: null,
    };
  }
  return {
    hardLifetimeMs: CAPABILITY_DESCRIPTORS[backend].lifetime.hardLifetimeMs ?? null,
    renewableTtlSeconds: null,
    providerIdleTimeoutMs: null,
    rotationLeadMs: null,
  };
}

/** How long a box reported missing could still be running anywhere: its hard
 * lifetime, or the renewable TTL nobody renews once the box is lost. Null when
 * the backend has no such bound (its loss needs other proof). */
export function sandboxProviderMaxRemainingLifetimeMs(
  settings: Settings,
  backend: z.infer<typeof SandboxBackend>,
): number | null {
  const lifecycle = effectiveSandboxLifecycle(settings, backend);
  if (lifecycle.hardLifetimeMs !== null) return lifecycle.hardLifetimeMs;
  return lifecycle.renewableTtlSeconds !== null ? lifecycle.renewableTtlSeconds * 1000 : null;
}

/**
 * One shared upper bound for the durable provider-capture claim and for command
 * admission waiting behind it. The SDK request itself is bounded by
 * sandboxSnapshotTimeoutMs (a warm host-backed spool capture is stopped there);
 * the extra window lets a non-cancellable provider response settle and release
 * its exact claim without turning a normal checkpoint into a visible command
 * failure. Database validation caps both consumers at one hour.
 */
export function sandboxArchiveCaptureTimeoutMs(
  settings: Pick<Settings, "sandboxSnapshotTimeoutMs">,
): number {
  return Math.min(
    SANDBOX_ARCHIVE_CAPTURE_MAX_TIMEOUT_MS,
    settings.sandboxSnapshotTimeoutMs + SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS,
  );
}

/** Provider operation budget used only by zero-holder drain/rotation capture.
 * Unset preserves the historical shared snapshot budget exactly. */
export function effectiveSandboxDrainSnapshotTimeoutMs(
  settings: Pick<Settings, "sandboxSnapshotTimeoutMs" | "sandboxDrainSnapshotTimeoutMs">,
): number {
  return settings.sandboxDrainSnapshotTimeoutMs ?? settings.sandboxSnapshotTimeoutMs;
}

/** Hard provider-side timeout for one zero-holder drain snapshot: the
 * configured budget, and at least twice the drain wait, so the wait (not the
 * provider) is what ends an attempt and a slow but finite snapshot keeps
 * running and publishes late under its claim. Only a wait at the maximum
 * snapshot timeout leaves the two equal. `drainWaitMs` is the wait the durable
 * drain child froze. */
export function effectiveSandboxDrainProviderSnapshotTimeoutMs(
  settings: Pick<Settings, "sandboxDrainProviderSnapshotTimeoutMs">,
  drainWaitMs: number,
): number {
  return Math.min(
    SANDBOX_SNAPSHOT_MAX_TIMEOUT_MS,
    Math.max(settings.sandboxDrainProviderSnapshotTimeoutMs, 2 * drainWaitMs),
  );
}

/**
 * How long before a finite provider deadline the deadline save stops waiting
 * for an orderly shutdown and becomes mandatory. Past this point the
 * reaper captures and terminates the box around anything that cannot finish in
 * time (pending owner quiescence, sibling attempts that do not hold the box,
 * in-flight requests whose holders are gone, commands that ignored their stop
 * request) instead of letting the provider kill it uncaptured. It leaves the
 * legacy command stop grace, the full provider-side drain snapshot budget (a
 * slow snapshot keeps running past one attempt's wait and publishes late, so
 * the wait alone is not how long a save may need), its settlement grace and
 * two reaper periods before the deadline, and never exceeds the rotation lead.
 */
export function sandboxDeadlineMandatoryCaptureLeadMs(
  settings: Pick<
    Settings,
    | "sandboxRotationLeadMs"
    | "sandboxSnapshotTimeoutMs"
    | "sandboxDrainSnapshotTimeoutMs"
    | "sandboxDrainProviderSnapshotTimeoutMs"
    | "sandboxLeaseReaperPeriodMs"
  >,
): number {
  return Math.min(
    settings.sandboxRotationLeadMs,
    SANDBOX_DEADLINE_COMMAND_STOP_GRACE_MS +
      Math.max(
        sandboxArchiveCaptureTimeoutMs({
          sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
        }),
        effectiveSandboxDrainProviderSnapshotTimeoutMs(
          settings,
          settings.sandboxSnapshotTimeoutMs,
        ) + SANDBOX_ARCHIVE_CAPTURE_SETTLEMENT_GRACE_MS,
      ) +
      2 * settings.sandboxLeaseReaperPeriodMs,
  );
}

export function sandboxLifecycleTransitionWaitMs(
  settings: Pick<
    Settings,
    "sandboxSnapshotTimeoutMs" | "sandboxDrainSnapshotTimeoutMs" | "sandboxLeaseReaperPeriodMs"
  >,
): number {
  const captureTimeoutMs = sandboxArchiveCaptureTimeoutMs({
    sandboxSnapshotTimeoutMs: effectiveSandboxDrainSnapshotTimeoutMs(settings),
  });
  return Math.min(
    SANDBOX_LIFECYCLE_TRANSITION_MAX_WAIT_MS,
    settings.sandboxLeaseReaperPeriodMs +
      captureTimeoutMs +
      SANDBOX_LIFECYCLE_RETRY_HANDOFF_GRACE_MS,
  );
}
