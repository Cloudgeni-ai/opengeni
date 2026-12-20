import type {
  AccessGrant,
  Rig,
  RigChange,
  RigCheck,
  RigProviderImage,
  RigVersion,
  SandboxBackend,
} from "@opengeni/contracts";
import {
  sandboxComputePolicy,
  sandboxPlanLimitForStanding,
  sandboxLifecycleTransitionWaitMs,
  sandboxPlanLimits,
  settingsForSandboxPlanTier,
} from "@opengeni/config";
import {
  appendRigSetupCommand,
  recordRigAuditEvent,
  classifyRigVerificationOutcome,
  promoteSetupAppendChange,
  rigProviderImageBuildRequestId,
  rigProviderImageContentHash,
  rigProviderImageProviderBindingKeyHash,
  rigProviderImageSetupHash,
  type RigProviderImageDefinition,
} from "@opengeni/core";
import {
  acquireLease,
  beginRigChangeVerificationAttempt,
  claimRigVersionProviderImageBuild,
  commitWarmingToWarm,
  failWarmingToCold,
  finalizeRigVersionProviderImageBuild,
  getRig,
  getRigChange,
  getRigVersionById,
  markWarmLeaseInstanceLost,
  markSandboxCheckpointArtifactDeletePending,
  recordWarmingSandboxCreated,
  registerSandboxCheckpointArtifact,
  releaseLeaseHolder,
  resolveSandboxComputeStanding,
  sandboxOrganizationBoxLimitMessage,
  touchLeaseHolder,
  updateRigChangeStatus,
  SandboxCheckpointArtifactRegistrationConflictError,
  type Database,
} from "@opengeni/db";
import {
  buildImmutableProviderImage,
  createTurnToolCancellationController,
  deleteComputeTemplate,
  deleteModalCheckpointSnapshot,
  describeNativeSnapshotArchive,
  encodeNativeSnapshotRef,
  establishSandboxSessionFromEnvelope,
  sandboxCommandExitCode,
  sandboxCommandOutput,
  serializeEstablishedSandboxEnvelope,
  providerSupportsImmutableImageBuild,
  tagModalSandbox,
  terminateManagedSandboxSession,
  verifySandboxExecReadiness,
  type EstablishedSandboxSession,
  type TurnSandboxCommandArgs,
  type TurnSandboxCommandSession,
} from "@opengeni/runtime/sandbox";
import { ApplicationFailure, type Context } from "@temporalio/activity";
import type { ControlActivityServices } from "./types";
import {
  rigProviderImageBuildSupported,
  rigProviderImageContentSourceImage,
  rigProviderImageSourceImage,
  settingsWithProviderImageId,
} from "@opengeni/core";
import { currentActivityContext } from "./streaming";
import { errorMessage } from "@opengeni/contracts/values";

type RigSetupHook = typeof import("@opengeni/runtime").runRigSetupHook;
let rigSetupHookPromise: Promise<RigSetupHook> | null = null;

async function runRigSetupHook(...args: Parameters<RigSetupHook>): Promise<void> {
  rigSetupHookPromise ??= import("@opengeni/runtime").then((runtime) => runtime.runRigSetupHook);
  const hook = await rigSetupHookPromise;
  await hook(...args);
}

type SandboxLifecycleCommandRunner = (
  session: TurnSandboxCommandSession,
  args: TurnSandboxCommandArgs,
) => Promise<unknown>;

export type RigVerificationWorkflowInput =
  | { workspaceId: string; changeId: string; versionId?: never }
  | { workspaceId: string; versionId: string; changeId?: never };

type CommandResult = {
  exitCode: number | null;
  output: string;
};

export type RigPlatformCheckResult = CommandResult & RigCheck;

/**
 * Platform-owned checks run after Rig setup and independently of user-declared
 * checks. They prove that a Rig layered on the deployment image did not remove
 * or replace the Browser, Terminal, or Computer/Desktop services. The commands
 * start each enabled service on its canonical loopback port, wait for its own
 * readiness contract, probe it, and tear it down before provider snapshotting.
 */
export function rigPlatformChecksForSettings(
  settings: ControlActivityServices["settings"],
): RigCheck[] {
  const backend = settings.sandboxBackend as SandboxBackend;
  if (!rigProviderImageSourceImage(settings, backend)) return [];

  const checks: RigCheck[] = [
    {
      name: "opengeni-platform-browser",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-browserd",
        "test -x /usr/local/bin/opengeni-browserd-up",
        "test -x /usr/local/bin/opengeni-browserd-down",
        "test -r /etc/opengeni/browser-engine",
        '__og_browser_engine="$(head -n 1 /etc/opengeni/browser-engine)"',
        'test -n "$__og_browser_engine"',
        'test -x "$__og_browser_engine"',
        '__og_browser_token="$(mktemp)"',
        "trap 'opengeni-browserd-down >/dev/null 2>&1 || true; rm -f \"$__og_browser_token\"' EXIT",
        "__og_browser_token_value=\"$(od -An -N32 -tx1 /dev/urandom | tr -d '[:space:]')\"",
        'test "${#__og_browser_token_value}" -eq 64',
        'printf \'%s\\n\' "$__og_browser_token_value" > "$__og_browser_token"',
        'chmod 0600 "$__og_browser_token"',
        'OPENGENI_BROWSERD_ADMIN_TOKEN_FILE="$__og_browser_token" OPENGENI_BROWSERD_PORT=7682 OPENGENI_BROWSERD_ALLOWED_ORIGINS= opengeni-browserd-up',
        "curl --noproxy '*' -fsS http://127.0.0.1:7682/healthz >/dev/null",
        "curl --noproxy '*' -fsS -H \"Authorization: Bearer $__og_browser_token_value\" http://127.0.0.1:7682/v1/browser-sessions >/dev/null",
      ].join("\n"),
    },
  ];

  if (settings.sandboxTerminalEnabled) {
    checks.push({
      name: "opengeni-platform-terminal",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-terminal-up",
        "test -x /usr/local/bin/opengeni-terminal-down",
        "command -v ttyd >/dev/null",
        "trap 'opengeni-terminal-down >/dev/null 2>&1 || true' EXIT",
        "TERMINAL_PORT=7681 opengeni-terminal-up",
        "curl --noproxy '*' -fsS http://127.0.0.1:7681/ >/dev/null",
      ].join("\n"),
    });
  }

  if (settings.sandboxDesktopEnabled) {
    checks.push({
      name: "opengeni-platform-computer-desktop",
      command: [
        "set -eu",
        "test -x /usr/local/bin/opengeni-desktop-up",
        "test -x /usr/local/bin/opengeni-desktop-down",
        "command -v Xvfb >/dev/null",
        "command -v x11vnc >/dev/null",
        "test -x /opt/noVNC/utils/novnc_proxy",
        "command -v scrot >/dev/null",
        "command -v xdotool >/dev/null",
        '__og_desktop_home="$(mktemp -d)"',
        "trap 'opengeni-desktop-down >/dev/null 2>&1 || true; rm -rf \"$__og_desktop_home\"' EXIT",
        'HOME="$__og_desktop_home" STREAM_PORT=6080 DESKTOP_W=1280 DESKTOP_H=800 opengeni-desktop-up',
        "curl --noproxy '*' -fsS http://127.0.0.1:6080/vnc.html >/dev/null",
        "nc -z 127.0.0.1 5900",
      ].join("\n"),
    });
  }

  return checks;
}

const RIG_VERIFICATION_CLEANUP_RESERVE_MAX_MS = 2 * 60_000;
const RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS = 60_000;
const RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS = 10_000;
const RIG_VERIFICATION_HEARTBEAT_MIN_INTERVAL_MS = 250;
// The Temporal activity has a 15-minute start-to-close timeout. Keep ownership
// through that complete contract plus five minutes for cancellation delivery
// and finally cleanup; a dead process then becomes sweep-eligible without any
// lease-holder fiction or manual recovery.
export const RIG_VERIFICATION_OWNER_TTL_MS = 20 * 60_000;
export const RIG_VERIFICATION_OWNERS_DISABLED_MESSAGE =
  "Sandbox Environment verification lease ownership is disabled; refusing to create an unowned verifier sandbox";
const RIG_VERIFICATION_HOLDER_TOUCH_INTERVAL_MS = 10_000;
const RIG_VERIFICATION_RELEASE_GRACE_MS = 1;

export class RigVerificationActivityDeadlineError extends Error {
  readonly name = "RigVerificationActivityDeadlineError";

  constructor(
    readonly startToCloseTimeoutMs: number,
    readonly cleanupReserveMs: number,
  ) {
    super(
      `Sandbox Environment verification activity-local deadline reached with ${cleanupReserveMs}ms reserved for cleanup before the ${startToCloseTimeoutMs}ms Temporal start-to-close timeout`,
    );
  }
}

export type RigVerificationActivityLifecycle = {
  signal: AbortSignal;
  /** Absolute wall-clock boundary before which immediate cleanup may wait. */
  cleanupDeadlineAtMs: number | null;
  dispose(): void;
};

function computeCleanupReserveMs(startToCloseTimeoutMs: number): number {
  return Math.min(
    RIG_VERIFICATION_CLEANUP_RESERVE_MAX_MS,
    Math.max(100, Math.floor(startToCloseTimeoutMs / 4)),
    Math.max(1, startToCloseTimeoutMs - 1),
  );
}

/**
 * Start the verifier's real Temporal liveness/cancellation contract.
 *
 * The activity-local deadline is deliberately earlier than start-to-close. In
 * production a 15-minute server deadline becomes a 13-minute work deadline,
 * retaining two minutes for command quiescence, exact deactivation, and
 * provider termination. Short integration-test deadlines use the same bounded
 * one-quarter rule instead of a production-only magic value.
 */
export function createRigVerificationActivityLifecycle(
  context: Context | null = currentActivityContext(),
): RigVerificationActivityLifecycle {
  const controller = new AbortController();
  const temporalSignal = context?.cancellationSignal;
  const forwardTemporalCancellation = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(
        temporalSignal?.reason ?? new Error("Sandbox Environment verification cancelled"),
      );
    }
  };
  if (temporalSignal?.aborted) {
    forwardTemporalCancellation();
  } else {
    temporalSignal?.addEventListener("abort", forwardTemporalCancellation, { once: true });
  }

  const startedAtMs = Date.now();
  const startToCloseTimeoutMs = context?.info.startToCloseTimeoutMs;
  const reserveMs =
    typeof startToCloseTimeoutMs === "number" && startToCloseTimeoutMs > 0
      ? computeCleanupReserveMs(startToCloseTimeoutMs)
      : null;
  const serverDeadlineAtMs =
    reserveMs === null || startToCloseTimeoutMs === undefined
      ? null
      : startedAtMs + startToCloseTimeoutMs;
  // Keep an additional margin after our bounded cleanup waits. If a DB or
  // provider promise remains unresolved, the activity must still report its
  // local deadline before Temporal imposes the hard timeout.
  const serverReportingMarginMs =
    reserveMs === null ? 0 : Math.min(30_000, Math.max(1, Math.floor(reserveMs / 4)));
  const cleanupDeadlineAtMs =
    serverDeadlineAtMs === null ? null : serverDeadlineAtMs - serverReportingMarginMs;

  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  if (reserveMs !== null && startToCloseTimeoutMs !== undefined && !controller.signal.aborted) {
    deadlineTimer = setTimeout(
      () => {
        if (!controller.signal.aborted) {
          controller.abort(
            new RigVerificationActivityDeadlineError(startToCloseTimeoutMs, reserveMs),
          );
        }
      },
      Math.max(1, startToCloseTimeoutMs - reserveMs),
    );
  }

  const heartbeat = (): void => {
    if (!context) return;
    try {
      context.heartbeat({
        activity: "rig_verification",
        at: new Date().toISOString(),
        cleanup: controller.signal.aborted,
        cleanupDeadlineAt: cleanupDeadlineAtMs ? new Date(cleanupDeadlineAtMs).toISOString() : null,
      });
    } catch (error) {
      // Context.heartbeat reports delivered cancellation synchronously on some
      // SDK paths. Feed that failure into the same cooperative abort fence, but
      // keep the interval alive through bounded cleanup: the abort signal stops
      // verifier work, not the activity's liveness reporting.
      if (!controller.signal.aborted) controller.abort(error);
    }
  };
  heartbeat();
  const heartbeatTimeoutMs = context?.info.heartbeatTimeoutMs;
  const heartbeatIntervalMs =
    typeof heartbeatTimeoutMs === "number" && heartbeatTimeoutMs > 0
      ? Math.min(
          RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS,
          Math.max(RIG_VERIFICATION_HEARTBEAT_MIN_INTERVAL_MS, Math.floor(heartbeatTimeoutMs / 3)),
        )
      : RIG_VERIFICATION_HEARTBEAT_MAX_INTERVAL_MS;
  const heartbeatTimer = context ? setInterval(heartbeat, heartbeatIntervalMs) : null;
  if (heartbeatTimer && "unref" in heartbeatTimer && typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  return {
    signal: controller.signal,
    cleanupDeadlineAtMs,
    dispose: () => {
      temporalSignal?.removeEventListener("abort", forwardTemporalCancellation);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      deadlineTimer = null;
    },
  };
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("Sandbox Environment verification cancelled");
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

async function waitForAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  let removeAbortListener = (): void => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(abortReason(signal));
    removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cancellation]);
  } finally {
    removeAbortListener();
  }
}

type BoundedSettlement<T> = { status: "completed"; value: T } | { status: "timed_out" };

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<BoundedSettlement<T>> {
  if (timeoutMs <= 0) return { status: "timed_out" };
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ status: "completed" as const, value })),
      new Promise<{ status: "timed_out" }>((resolve) => {
        timer = setTimeout(() => resolve({ status: "timed_out" }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cleanupWaitMs(lifecycle: RigVerificationActivityLifecycle | undefined): number {
  if (lifecycle?.cleanupDeadlineAtMs == null) {
    return RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS;
  }
  return Math.max(
    0,
    Math.min(RIG_VERIFICATION_CLEANUP_OPERATION_MAX_MS, lifecycle.cleanupDeadlineAtMs - Date.now()),
  );
}

function systemGrant(rig: Rig): AccessGrant {
  return {
    accountId: rig.accountId,
    workspaceId: rig.workspaceId,
    subjectId: "system:rig-verification",
    permissions: ["rigs:use", "rigs:manage"],
  };
}

async function terminateThrowaway(established: EstablishedSandboxSession | null): Promise<boolean> {
  if (!established) return true;
  try {
    await terminateManagedSandboxSession(
      established.client,
      established.sessionState,
      established.session,
    );
    return true;
  } catch {
    return false;
  }
}

export type RigVerificationOwnershipDependencies = {
  acquire: typeof acquireLease;
  establish: typeof establishSandboxSessionFromEnvelope;
  recordCreated: typeof recordWarmingSandboxCreated;
  commitWarm: typeof commitWarmingToWarm;
  touchHolder: typeof touchLeaseHolder;
  releaseHolder: typeof releaseLeaseHolder;
  failWarming: typeof failWarmingToCold;
  markWarmLost: typeof markWarmLeaseInstanceLost;
  serialize: typeof serializeEstablishedSandboxEnvelope;
  tag: typeof tagModalSandbox;
  terminate: typeof terminateThrowaway;
  createCancellationController: typeof createTurnToolCancellationController;
  randomUUID: () => string;
};

const defaultOwnershipDependencies: RigVerificationOwnershipDependencies = {
  acquire: acquireLease,
  establish: establishSandboxSessionFromEnvelope,
  recordCreated: recordWarmingSandboxCreated,
  commitWarm: commitWarmingToWarm,
  touchHolder: touchLeaseHolder,
  releaseHolder: releaseLeaseHolder,
  failWarming: failWarmingToCold,
  markWarmLost: markWarmLeaseInstanceLost,
  serialize: serializeEstablishedSandboxEnvelope,
  tag: tagModalSandbox,
  terminate: terminateThrowaway,
  createCancellationController: createTurnToolCancellationController,
  randomUUID: () => crypto.randomUUID(),
};

export type RigVerificationSandboxRunContext = {
  signal: AbortSignal;
  commandRunner: SandboxLifecycleCommandRunner;
  ownership: {
    leaseId: string;
    leaseEpoch: number;
    workspaceGeneration: number;
    instanceId: string;
  };
};

/** The organization's plan, standing or fleet bounds left no sandbox for a
 * verification. The message is person-facing. */
export class RigVerificationComputeUnavailableError extends Error {
  readonly name = "RigVerificationComputeUnavailableError";
}

/**
 * Refuse a verification before any work when the organization's plan or
 * standing allows it no sandbox at all (a held or denied organization that
 * has not paid, including one restricted through its person). The lease
 * admission enforces the same bound again; a failed standing read admits
 * here and leaves the decision to it.
 */
export async function assertRigVerificationComputeAdmitted(
  db: Database,
  settings: ControlActivityServices["settings"],
  accountId: string,
  resolveStanding: typeof resolveSandboxComputeStanding = resolveSandboxComputeStanding,
): Promise<void> {
  if (settings.sandboxBackend === "selfhosted") return;
  const limits = sandboxPlanLimits(settings);
  const plans = { subscriptionPlansEnabled: settings.subscriptionPlansEnabled };
  let closed = false;
  try {
    const standing = await resolveStanding(db, { accountId, limits, ...plans });
    const limit = sandboxPlanLimitForStanding(limits, standing, plans);
    closed = limit.runningBoxesPerOrganization === 0;
  } catch {
    return;
  }
  if (closed) {
    throw new RigVerificationComputeUnavailableError(
      sandboxOrganizationBoxLimitMessage("closed", 0),
    );
  }
}

export class RigVerificationLeaseUnavailableError extends Error {
  readonly name = "RigVerificationLeaseUnavailableError";

  constructor(
    readonly sandboxGroupId: string,
    readonly role: "attached" | "blocked" | "rearmed" | "fenced",
  ) {
    super(
      `Sandbox Environment verification requires a new clean sandbox, but lease ${sandboxGroupId} was ${role}`,
    );
  }
}

/**
 * Run one verifier against one exactly attributed standalone sandbox.
 *
 * Every run owns a brand-new lease group. A verification must prove a clean
 * box, so it can never reuse an earlier run's lease: keying the lease by the
 * change, version or build request left a cold lease behind after the first
 * run, and every later verification of the same target then failed at once
 * as `rearmed`/`attached` instead of creating a fresh sandbox.
 *
 * Ordering is deliberate and source-of-truth safe:
 *   acquire spawner -> create callback -> warming instance record -> warm commit
 *   -> setup/checks. The canonical sandbox lease, not provider tags, is durable
 * ownership. Every exact create callback is retained before its DB write so an
 * ambiguous acknowledgement can still be terminated in finally. Provider
 * termination precedes clearing that exact durable pointer; when termination
 * fails the pointer is retained and the holder is released with a one-millisecond
 * drain grace so the normal reaper retries. Temporal cancellation first drains
 * every verifier command. Cleanup waits are bounded inside the server reserve;
 * lease expiry and the provider reaper remain the hard-worker-loss backstops.
 */
export async function runWithOwnedRigVerificationSandbox<T>(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    rigVersionId: string;
    sessionIdPrefix: string;
    lifecycle?: RigVerificationActivityLifecycle;
  },
  run: (
    established: EstablishedSandboxSession,
    context: RigVerificationSandboxRunContext,
  ) => Promise<T>,
  dependencies: RigVerificationOwnershipDependencies = defaultOwnershipDependencies,
): Promise<T> {
  // Phase B must remain inert throughout its code rollout. A disabled or
  // omitted flag rejects before establish() can invoke any provider create;
  // falling back to the legacy unowned verifier is never safe.
  if (!input.settings.rigVerificationLeaseOwnershipEnabled) {
    throw new Error(RIG_VERIFICATION_OWNERS_DISABLED_MESSAGE);
  }

  const holderId = `rig-verification:${dependencies.randomUUID()}`;
  const sandboxGroupId = dependencies.randomUUID();
  const fallbackController = new AbortController();
  const signal = input.lifecycle?.signal ?? fallbackController.signal;
  // Fired only when cleanup stops waiting for command quiescence: from then on
  // the controller's drain stops retrying instead of calling the provider
  // forever for a box this activity is about to terminate.
  const commandAbandonment = new AbortController();
  const commandController = dependencies.createCancellationController(signal, {
    abandonSignal: commandAbandonment.signal,
  });
  const commandRunner = commandController.runSandboxCommand.bind(commandController);
  let cleanupTarget: EstablishedSandboxSession | null = null;
  let acquired = false;
  let ownsWarmingEpoch = false;
  let expectedEpoch: number | null = null;
  let holderLivenessTimer: ReturnType<typeof setInterval> | null = null;
  let establishmentSettled = false;
  let establishmentPromise: Promise<EstablishedSandboxSession> | null = null;

  const warnCleanupTimeout = (operation: string, instanceId: string | null): void => {
    input.observability.warn("sandbox environment verifier: ownership cleanup timed out", {
      holderId,
      instanceId,
      operation,
      error:
        "cleanup did not settle inside the activity reserve; exact owner expiry and the global provider reaper are the bounded delayed backstop",
    });
  };

  const warnCleanupFailure = (
    operation: string,
    instanceId: string | null,
    error: unknown,
  ): void => {
    input.observability.warn("sandbox environment verifier: ownership cleanup failed", {
      holderId,
      instanceId,
      operation,
      error: errorMessage(error),
    });
  };

  const clearTerminatedLeasePointer = async (instanceId: string): Promise<void> => {
    if (expectedEpoch === null) return;
    const cleanupEpoch = expectedEpoch;
    // Exactly one transition can match. Running both covers a commit whose DB
    // acknowledgement was lost: expectedEpoch is still warming, while
    // expectedEpoch+1 is the only possible committed warm epoch.
    const results = await Promise.allSettled([
      Promise.resolve().then(() =>
        dependencies.markWarmLost(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          expectedEpoch: cleanupEpoch + 1,
          expectedInstanceId: instanceId,
        }),
      ),
      Promise.resolve().then(() =>
        dependencies.failWarming(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          expectedEpoch: cleanupEpoch,
        }),
      ),
    ]);
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        warnCleanupFailure(
          index === 0 ? "mark_warm_lost" : "fail_warming",
          instanceId,
          result.reason,
        );
      }
    }
  };

  const terminateAndClear = async (created: EstablishedSandboxSession): Promise<boolean> => {
    let terminated = false;
    try {
      terminated = await dependencies.terminate(created);
    } catch (error) {
      warnCleanupFailure("terminate", created.instanceId, error);
    }
    if (!terminated) {
      warnCleanupFailure(
        "terminate",
        created.instanceId,
        new Error("provider termination was not confirmed; durable lease cleanup remains pending"),
      );
      return false;
    }
    await clearTerminatedLeasePointer(created.instanceId);
    return true;
  };

  try {
    throwIfAborted(signal);
    const lease = await dependencies.acquire(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId,
      kind: "turn",
      holderId,
      subjectId: null,
      backend: input.settings.sandboxBackend,
      image: rigProviderImageSourceImage(input.settings, input.settings.sandboxBackend),
      rigVersionId: input.rigVersionId,
      leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
      warmingLeaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
      captureWaitMs: sandboxLifecycleTransitionWaitMs(input.settings),
      waitSignal: signal,
      // A verification box is a box of the organization like any other: the
      // plan, standing and fleet bounds apply (a held or denied organization
      // gets none, Free shares its running boxes).
      computePolicy: sandboxComputePolicy(input.settings),
    });
    // The organization already runs as many boxes as its plan allows. No
    // holder exists and no box was created; the run fails with a clear
    // reason (verification is never retried in a loop).
    if (lease.role === "fenced" && lease.reason === "organization_sandbox_capacity") {
      throw new RigVerificationComputeUnavailableError(
        `Sandbox Environment verification needs a sandbox, and this organization already runs the ${
          lease.organizationBoxLimit ?? 0
        } its plan allows. Stop a running sandbox and verify again, or add credit or choose a paid plan.`,
      );
    }
    acquired = true;
    expectedEpoch = lease.lease.leaseEpoch;
    holderLivenessTimer = setInterval(() => {
      void dependencies
        .touchHolder(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          kind: "turn",
          holderId,
        })
        .catch(() => undefined);
    }, RIG_VERIFICATION_HOLDER_TOUCH_INTERVAL_MS);
    if ("unref" in holderLivenessTimer && typeof holderLivenessTimer.unref === "function") {
      holderLivenessTimer.unref();
    }
    if (lease.role !== "spawner") {
      throw new RigVerificationLeaseUnavailableError(sandboxGroupId, lease.role);
    }
    ownsWarmingEpoch = true;
    // A Free or unpaid organization's verification box gets the unpaid
    // resource ceilings, like its other boxes.
    const boxSettings = settingsForSandboxPlanTier(input.settings, lease.sandboxPlanTier, {
      paidHistory: lease.sandboxPaidHistory,
    });

    establishmentPromise = Promise.resolve().then(() =>
      dependencies.establish(boxSettings, null, {
        sessionId: `${input.sessionIdPrefix}-${holderId}`,
        recovery: "create-or-restore",
        admission: lease.createAdmission,
        environment: {},
        onSandboxCreated: async (created) => {
          // Retain the exact handle before the durable write. If registration
          // throws after commit, finally still has the provider identity.
          cleanupTarget = created;
          const resumeState =
            created.backendId === "modal" ? null : await dependencies.serialize(created);
          const recorded = await dependencies.recordCreated(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId,
            expectedEpoch: lease.lease.leaseEpoch,
            instanceId: created.instanceId,
            resumeBackendId: created.backendId,
            resumeState,
            leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
            warmingLeaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
          });
          if (!recorded.recorded) {
            throw new RigVerificationLeaseUnavailableError(sandboxGroupId, "fenced");
          }

          if (created.backendId === "modal" && !signal.aborted) {
            try {
              await waitForAbortable(
                dependencies.tag(input.settings, created.instanceId, {
                  leaseId: lease.lease.id,
                  workspaceId: input.workspaceId,
                  sandboxGroupId,
                }),
                signal,
              );
            } catch (error) {
              if (!signal.aborted) {
                input.observability.warn(
                  "sandbox environment verifier: Modal ownership tag failed",
                  {
                    holderId,
                    instanceId: created.instanceId,
                    error: errorMessage(error),
                  },
                );
              }
            }
          }

          // Provider create is not abortable. If it returns after cancellation
          // won the outer race, the callback owns an independent exact cleanup
          // path before it throws and triggers the runtime's fail-closed delete.
          if (signal.aborted) {
            await terminateAndClear(created);
            throw abortReason(signal);
          }
        },
      }),
    );
    void establishmentPromise.then(
      () => {
        establishmentSettled = true;
      },
      () => {
        establishmentSettled = true;
      },
    );
    // The losing provider promise retains the callback above and a rejection
    // handler, so a late create can still deactivate/terminate without an
    // unhandled rejection after the activity has reported cancellation.
    void establishmentPromise.catch(() => undefined);
    const established = await waitForAbortable(establishmentPromise, signal);
    cleanupTarget = established;
    await waitForAbortable(verifySandboxExecReadiness(established), signal);
    const resumeState =
      established.backendId === "modal" ? null : await dependencies.serialize(established);
    const committed = await dependencies.commitWarm(input.db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sandboxGroupId,
      expectedEpoch: lease.lease.leaseEpoch,
      instanceId: established.instanceId,
      dataPlaneUrl: null,
      resumeBackendId: established.backendId,
      resumeState,
      leaseTtlMs: RIG_VERIFICATION_OWNER_TTL_MS,
    });
    if (!committed.committed || !committed.lease) {
      throw new RigVerificationLeaseUnavailableError(sandboxGroupId, "fenced");
    }
    const result = await run(established, {
      signal,
      commandRunner,
      ownership: {
        leaseId: committed.lease.id,
        leaseEpoch: committed.lease.leaseEpoch,
        workspaceGeneration: committed.lease.workspaceGeneration,
        instanceId: established.instanceId,
      },
    });
    throwIfAborted(signal);
    return result;
  } catch (error) {
    if (signal.aborted) throw abortReason(signal);
    throw error;
  } finally {
    if (signal.aborted && establishmentPromise && !establishmentSettled) {
      const lateEstablishment = await settleWithin(
        Promise.allSettled([establishmentPromise]),
        cleanupWaitMs(input.lifecycle),
      );
      if (lateEstablishment.status === "timed_out") {
        warnCleanupTimeout("establish_after_abort", cleanupTarget?.instanceId ?? null);
      }
    }

    if (holderLivenessTimer) {
      clearInterval(holderLivenessTimer);
      holderLivenessTimer = null;
    }

    // Physical command quiescence precedes provider teardown. If the provider
    // control plane itself hangs, bound the wait so termination still starts
    // inside the server reserve; terminating the throwaway box is then the
    // stronger final process fence.
    commandController.cancel(signal.aborted ? abortReason(signal) : new Error("Verifier complete"));
    const quiescence = commandController.waitForQuiescence();
    void quiescence.catch(() => undefined);
    const quiescenceResult = await settleWithin(quiescence, cleanupWaitMs(input.lifecycle));
    if (quiescenceResult.status === "timed_out") {
      // Terminating the throwaway box below is the final process fence. Stop
      // the drain first so it does not keep retrying against that box with
      // no owner left to wait for it.
      commandAbandonment.abort(
        new Error("rig verification stopped waiting for command quiescence"),
      );
      warnCleanupTimeout("command_quiescence", cleanupTarget?.instanceId ?? null);
    }

    const providerCleanup = Promise.resolve().then(async () => {
      if (!cleanupTarget) {
        // A provider create that rejects before onSandboxCreated leaves no box
        // pointer to terminate. Roll back only our exact warming epoch so the
        // next verification does not wait for the 20-minute death reaper. If a
        // non-abortable create returns after this transition, its callback is
        // fenced and the runtime's create-failure path terminates that box.
        if (ownsWarmingEpoch && expectedEpoch !== null) {
          await dependencies.failWarming(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sandboxGroupId,
            expectedEpoch,
          });
        }
        return true;
      }
      return await terminateAndClear(cleanupTarget);
    });
    void providerCleanup.catch(() => undefined);
    const providerSettlement = await settleWithin(
      Promise.allSettled([providerCleanup]),
      cleanupWaitMs(input.lifecycle),
    );
    if (providerSettlement.status === "timed_out") {
      warnCleanupTimeout("terminate_and_clear", cleanupTarget?.instanceId ?? null);
    } else if (providerSettlement.value[0]?.status === "rejected") {
      warnCleanupFailure(
        "terminate_and_clear",
        cleanupTarget?.instanceId ?? null,
        providerSettlement.value[0].reason,
      );
    }

    // Release is independent from provider/DB cleanup. A failed direct
    // termination therefore leaves the exact pointer intact and immediately
    // makes the zero-holder lease eligible for the normal drain/reaper path.
    if (acquired) {
      const release = Promise.resolve().then(() =>
        dependencies.releaseHolder(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sandboxGroupId,
          kind: "turn",
          holderId,
          idleGraceMs: RIG_VERIFICATION_RELEASE_GRACE_MS,
        }),
      );
      void release.catch(() => undefined);
      const released = await settleWithin(
        Promise.allSettled([release]),
        cleanupWaitMs(input.lifecycle),
      );
      if (released.status === "timed_out") {
        warnCleanupTimeout("release_holder", cleanupTarget?.instanceId ?? null);
      } else if (released.value[0]?.status === "rejected") {
        warnCleanupFailure(
          "release_holder",
          cleanupTarget?.instanceId ?? null,
          released.value[0].reason,
        );
      }
    }
    // Cancellation may be delivered by a heartbeat while finally is already
    // draining. WAIT_CANCELLATION_COMPLETED must observe cancellation only
    // after cleanup, but it must not turn that late cancellation into success.
    throwIfAborted(signal);
  }
}

async function runCommand(
  session: TurnSandboxCommandSession,
  command: string,
  timeoutMs: number,
  commandRunner: SandboxLifecycleCommandRunner,
): Promise<CommandResult> {
  const args = {
    cmd: command,
    workdir: "/workspace",
    runAs: "root",
    yieldTimeMs: timeoutMs,
    maxOutputTokens: 40_000,
  };
  const result = await commandRunner(session, args);
  return {
    exitCode: sandboxCommandExitCode(result),
    output: sandboxCommandOutput(result),
  };
}

async function runRigChecks(
  session: TurnSandboxCommandSession,
  checks: readonly RigCheck[],
  timeoutMs: number,
  commandRunner: SandboxLifecycleCommandRunner,
): Promise<RigPlatformCheckResult[]> {
  const results: RigPlatformCheckResult[] = [];
  for (const check of checks) {
    results.push({
      name: check.name,
      command: check.command,
      ...(await runCommand(session, check.command, timeoutMs, commandRunner)),
    });
  }
  return results;
}

function setupAppendCommand(change: RigChange): string | null {
  if (change.kind !== "setup_append") {
    return null;
  }
  const command = (change.payload as { command?: unknown }).command;
  return typeof command === "string" ? command : null;
}

function candidateVersionForChange(baseVersion: RigVersion, change: RigChange): RigVersion {
  if (change.kind !== "definition_edit") {
    return { ...baseVersion, image: null, providerImages: {} };
  }
  const payload = change.payload as {
    setupScript?: unknown;
    checks?: unknown;
    credentialHooks?: unknown;
    changelog?: unknown;
  };
  return {
    ...baseVersion,
    image: null,
    setupScript:
      payload.setupScript === undefined
        ? baseVersion.setupScript
        : (payload.setupScript as string | null),
    checks: Array.isArray(payload.checks)
      ? (payload.checks as RigVersion["checks"])
      : baseVersion.checks,
    credentialHooks: Array.isArray(payload.credentialHooks)
      ? (payload.credentialHooks as string[])
      : baseVersion.credentialHooks,
    changelog: typeof payload.changelog === "string" ? payload.changelog : baseVersion.changelog,
    providerImages: {},
  };
}

function providerImageDefinitionForChange(
  baseVersion: RigVersion,
  change: RigChange,
  candidateVersion: RigVersion,
): RigProviderImageDefinition {
  if (change.kind !== "setup_append") return candidateVersion;
  const command = setupAppendCommand(change);
  return {
    setupScript: command
      ? appendRigSetupCommand(baseVersion.setupScript, command)
      : baseVersion.setupScript,
    checks: baseVersion.checks,
    credentialHooks: baseVersion.credentialHooks,
  };
}

export function rigProviderImageContentMarkerCommand(
  contentHash: string,
  markerRoot = "/var/opengeni",
): string {
  const { marker, normalizedRoot } = rigProviderImageContentMarker(contentHash, markerRoot);
  return `mkdir -p '${normalizedRoot}' && touch '${marker}'`;
}

function rigProviderImageContentMarker(
  contentHash: string,
  markerRoot = "/var/opengeni",
): { marker: string; normalizedRoot: string } {
  if (!/^sha256:[0-9a-f]{64}$/u.test(contentHash)) {
    throw new Error(
      "Sandbox Environment provider image content marker requires a canonical SHA-256 value",
    );
  }
  if (!/^\/[A-Za-z0-9._/-]+$/u.test(markerRoot)) {
    throw new Error("Sandbox Environment provider image marker root must be a safe absolute path");
  }
  const normalizedRoot = markerRoot.replace(/\/+$/u, "") || "/";
  const marker = `${normalizedRoot === "/" ? "" : normalizedRoot}/rig-setup-content-${contentHash.slice("sha256:".length)}.done`;
  return { marker, normalizedRoot };
}

export type RigProviderImageColdBootDependencies = {
  runOwnedSandbox: typeof runWithOwnedRigVerificationSandbox;
  now: () => Date;
};

const defaultRigProviderImageColdBootDependencies: RigProviderImageColdBootDependencies = {
  runOwnedSandbox: runWithOwnedRigVerificationSandbox,
  now: () => new Date(),
};

/** Prove a provider image from a second clean sandbox before runtime selection. */
export async function verifyRigProviderImageColdBoot(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    rigVersionId: string;
    sessionIdPrefix: string;
    imageId: string;
    contentHash: string;
    checks: RigProviderImageDefinition["checks"];
    lifecycle: RigVerificationActivityLifecycle;
  },
  dependencies: RigProviderImageColdBootDependencies = defaultRigProviderImageColdBootDependencies,
): Promise<string> {
  const { marker } = rigProviderImageContentMarker(input.contentHash);
  const backend = input.settings.sandboxBackend as SandboxBackend;
  await dependencies.runOwnedSandbox(
    {
      settings:
        backend === "modal"
          ? {
              ...input.settings,
              modalImageId: input.imageId,
              // The full-machine provider image is the immutable rig base. Any future
              // workspace recovery must layer /workspace onto it, never replace it.
              modalWorkspacePersistence: "snapshot_directory",
            }
          : settingsWithProviderImageId(input.settings, backend, input.imageId),
      db: input.db,
      observability: input.observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      rigVersionId: input.rigVersionId,
      sessionIdPrefix: input.sessionIdPrefix,
      lifecycle: input.lifecycle,
    },
    async (established, runContext) => {
      const markerResult = await runCommand(
        established.session as TurnSandboxCommandSession,
        `test -f '${marker}'`,
        input.settings.rigSetupTimeoutMs,
        runContext.commandRunner,
      );
      if (markerResult.exitCode !== 0) {
        throw new Error(
          "built provider image is missing its exact sandbox environment-content marker",
        );
      }
      for (const check of rigPlatformChecksForSettings(input.settings)) {
        const result = await runCommand(
          established.session as TurnSandboxCommandSession,
          check.command,
          input.settings.rigSetupTimeoutMs,
          runContext.commandRunner,
        );
        if (result.exitCode !== 0) {
          throw new Error(
            `built provider image failed mandatory platform check ${JSON.stringify(check.name)}: ${result.output.slice(-2000)}`,
          );
        }
      }
      for (const check of input.checks) {
        const result = await runCommand(
          established.session as TurnSandboxCommandSession,
          check.command,
          input.settings.rigSetupTimeoutMs,
          runContext.commandRunner,
        );
        if (result.exitCode !== 0) {
          throw new Error(
            `built provider image failed check ${JSON.stringify(check.name)}: ${result.output.slice(-2000)}`,
          );
        }
      }
    },
  );
  return dependencies.now().toISOString();
}

export type BuildVerifiedRigProviderImageDependencies = {
  buildImage: typeof buildImmutableProviderImage;
  verifyColdBoot: typeof verifyRigProviderImageColdBoot;
  claim: typeof claimRigVersionProviderImageBuild;
  finalize: typeof finalizeRigVersionProviderImageBuild;
  /** The version's current record for the backend, as stored now. */
  currentImage: (
    db: Database,
    workspaceId: string,
    versionId: string,
    backend: SandboxBackend,
  ) => Promise<RigProviderImage | null>;
  deleteComputeTemplate: typeof deleteComputeTemplate;
};

const defaultBuildVerifiedRigProviderImageDependencies: BuildVerifiedRigProviderImageDependencies =
  {
    buildImage: buildImmutableProviderImage,
    verifyColdBoot: verifyRigProviderImageColdBoot,
    claim: claimRigVersionProviderImageBuild,
    finalize: finalizeRigVersionProviderImageBuild,
    currentImage: async (db, workspaceId, versionId, backend) =>
      (await getRigVersionById(db, workspaceId, versionId))?.providerImages[backend] ?? null,
    deleteComputeTemplate,
  };

export async function buildVerifiedRigProviderImage(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    accountId: string;
    workspaceId: string;
    existingVersionId?: string;
    definition: RigProviderImageDefinition;
    target: { kind: "change" | "version"; id: string };
    established: EstablishedSandboxSession;
    ownership: RigVerificationSandboxRunContext["ownership"];
    lifecycle: RigVerificationActivityLifecycle;
    signal: AbortSignal;
  },
  dependencies: BuildVerifiedRigProviderImageDependencies = defaultBuildVerifiedRigProviderImageDependencies,
): Promise<RigProviderImage> {
  const backend = input.settings.sandboxBackend as SandboxBackend;
  // A compute template only saves the setup script's work, and a sandbox
  // from a template boots cold, so an environment without setup is not
  // captured.
  const computeWithoutSetup = backend === "compute" && !(input.definition.setupScript ?? "").trim();
  const providerSupportsBuild =
    providerSupportsImmutableImageBuild(backend) &&
    rigProviderImageBuildSupported(input.settings, backend) &&
    !computeWithoutSetup;
  const sourceImage = rigProviderImageContentSourceImage(input.settings, backend);
  const contentHash = rigProviderImageContentHash({
    backend,
    sourceImage,
    definition: input.definition,
  });
  const startedAt = new Date().toISOString();
  let building: RigProviderImage = {
    backend,
    provider: backend,
    status: "building",
    contentHash,
    setupHash: rigProviderImageSetupHash(input.definition),
    sourceImage,
    buildRequestId: rigProviderImageBuildRequestId({
      targetId: input.target.id,
      backend,
      contentHash,
    }),
    imageId: null,
    imageDigest: null,
    artifactId: null,
    providerBindingKeyHash: null,
    provenance: {
      kind: "rig_verification",
      targetKind: input.target.kind,
      targetId: input.target.id,
    },
    startedAt,
    finishedAt: null,
    error: null,
  };

  let replaced: RigProviderImage | null = null;
  if (input.existingVersionId) {
    const claim = await dependencies.claim(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.existingVersionId,
      image: building,
      staleAfterMs: RIG_VERIFICATION_OWNER_TTL_MS,
      retryUnsupported: providerSupportsBuild,
    });
    if (
      claim.status === "ready" ||
      claim.status === "in_progress" ||
      claim.status === "unsupported"
    ) {
      return claim.image;
    }
    if (claim.status === "conflict") {
      return {
        ...building,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: {
          code: "provider_image_content_conflict",
          message:
            "this exact sandbox environment version already records a provider image for different effective content; mint and verify a new version",
          retryable: false,
        },
      };
    }
    building = claim.image;
    if (claim.status === "claimed") replaced = claim.replaced;
  }

  const finalize = async (image: RigProviderImage): Promise<RigProviderImage> => {
    if (input.existingVersionId) {
      const persisted = await dependencies.finalize(input.db, {
        workspaceId: input.workspaceId,
        versionId: input.existingVersionId,
        image,
      });
      if (!persisted) {
        if (image.artifactId) {
          await markSandboxCheckpointArtifactDeletePending(input.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            artifactId: image.artifactId,
            reason: "rig_provider_image_publication_fenced",
          }).catch(() => false);
        }
        return {
          ...image,
          status: "failed",
          imageId: null,
          imageDigest: null,
          artifactId: null,
          providerBindingKeyHash: null,
          finishedAt: new Date().toISOString(),
          error: {
            code: "provider_image_publication_fenced",
            message: "provider image ownership changed before this build could be published",
            retryable: true,
          },
        };
      }
    }
    return image;
  };

  if (!providerSupportsBuild) {
    const unsupported = await finalize({
      ...building,
      status: "unsupported",
      finishedAt: new Date().toISOString(),
      error: {
        code: "provider_image_build_unsupported",
        message: computeWithoutSetup
          ? "compute builds only Sandbox Environments with a setup script"
          : backend === "compute"
            ? "compute builds need a configured compute image and a deployment revision that identifies it"
            : `sandbox backend ${backend} does not support immutable provider image builds`,
        retryable: false,
      },
    });
    if (
      unsupported.status === "unsupported" &&
      replaced?.backend === "compute" &&
      replaced.status === "ready" &&
      replaced.imageId
    ) {
      // The record no longer names the template it replaced.
      const template = replaced.imageId;
      await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
        input.observability.warn("replaced compute environment template was not deleted", {
          template,
          error: errorMessage(error),
        });
      });
    }
    return unsupported;
  }

  throwIfAborted(input.signal);
  let builtIdentity: {
    imageId: string;
    providerBindingKey: string;
  } | null = null;
  // Whether this build made its compute template. A template found under
  // the build's name is an earlier or concurrent build's, and stays.
  let builtCreated = false;
  let artifactId: string | null = null;
  let coldBootValidatedAt: string | null = null;
  /**
   * Delete the compute template this build made, unless another build of the
   * same name now owns it: a build that took over a stale claim captures
   * under the same name and reuses the template, and may already have
   * published it. When the record cannot be read, the template stays; the
   * next build of the same content reuses it.
   */
  const releaseOwnComputeTemplate = async (): Promise<void> => {
    if (backend !== "compute" || !builtIdentity || !builtCreated) return;
    const template = builtIdentity.imageId;
    if (input.existingVersionId) {
      let current: RigProviderImage | null;
      try {
        current = await dependencies.currentImage(
          input.db,
          input.workspaceId,
          input.existingVersionId,
          backend,
        );
      } catch {
        return;
      }
      if (current?.imageId === template) return;
      if (
        current?.buildRequestId === building.buildRequestId &&
        current.startedAt !== building.startedAt
      ) {
        return;
      }
    }
    await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
      input.observability.warn("unused compute environment template was not deleted", {
        template,
        error: errorMessage(error),
      });
    });
  };
  // Only a snapshot that ran out of time is worth an automatic rebuild; every
  // other failure (an incomplete identity, a failed cold boot, a provider
  // refusal) would fail the same way again.
  let snapshotting = false;
  try {
    snapshotting = true;
    const built = await dependencies.buildImage({
      backend,
      settings: input.settings,
      session: input.established.session,
      requestId: building.buildRequestId,
      timeoutMs: input.settings.rigProviderImageSnapshotTimeoutMs,
      signal: input.signal,
    });
    snapshotting = false;
    if (!built || (!built.imageId && !built.imageDigest)) {
      throw new Error("provider image builder returned no immutable image identity");
    }
    if (backend === "modal") {
      if (!built.imageId || !built.providerBindingKey || !built.providerBinding) {
        throw new Error("Modal provider image build returned incomplete ownership identity");
      }
      builtIdentity = {
        imageId: built.imageId,
        providerBindingKey: built.providerBindingKey,
      };
      const archiveBytes = encodeNativeSnapshotRef({
        provider: "modal_snapshot_filesystem",
        snapshotId: built.imageId,
        workspacePersistence: "snapshot_filesystem",
      });
      const descriptor = describeNativeSnapshotArchive(archiveBytes);
      if (!descriptor) {
        throw new Error("Modal provider image build returned an invalid snapshot identity");
      }
      const artifact = await registerSandboxCheckpointArtifact(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sandboxGroupId: input.target.id,
        sourceLeaseId: input.ownership.leaseId,
        sourceLeaseEpoch: input.ownership.leaseEpoch,
        sourceInstanceId: input.ownership.instanceId,
        sourceWorkspaceGeneration: input.ownership.workspaceGeneration,
        providerBindingKey: built.providerBindingKey,
        providerBinding: built.providerBinding,
        workspaceArchive: Buffer.from(archiveBytes).toString("base64"),
        workspaceArchiveMeta: descriptor,
        registrationIdentity: "provider_object",
      });
      artifactId = artifact.id;

      // A snapshot receipt is not proof that the artifact can cold-start. Boot
      // a second, independently owned sandbox from the exact image before it
      // can become runtime-selectable.
      coldBootValidatedAt = await dependencies.verifyColdBoot({
        settings: input.settings,
        db: input.db,
        observability: input.observability,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        rigVersionId: input.target.id,
        sessionIdPrefix: `rig-provider-image-${input.target.id}`,
        imageId: built.imageId,
        contentHash,
        checks: input.definition.checks,
        lifecycle: input.lifecycle,
      });
    } else if (backend === "compute") {
      if (!built.imageId || !built.providerBindingKey) {
        throw new Error("compute template build returned incomplete ownership identity");
      }
      builtIdentity = {
        imageId: built.imageId,
        providerBindingKey: built.providerBindingKey,
      };
      builtCreated = built.created !== false;
      // A captured template is not proof that it boots. Start a second,
      // independently owned sandbox from it before runtime can select it.
      coldBootValidatedAt = await dependencies.verifyColdBoot({
        settings: input.settings,
        db: input.db,
        observability: input.observability,
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        rigVersionId: input.target.id,
        sessionIdPrefix: `rig-provider-image-${input.target.id}`,
        imageId: built.imageId,
        contentHash,
        checks: input.definition.checks,
        lifecycle: input.lifecycle,
      });
    }
    if (!coldBootValidatedAt) {
      throw new Error(`${backend} provider image build has no independent cold-boot validator`);
    }
    if (input.signal.aborted) {
      if (artifactId) {
        await markSandboxCheckpointArtifactDeletePending(input.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          artifactId,
          reason: "rig_provider_image_build_cancelled",
        }).catch(() => false);
      }
      throw abortReason(input.signal);
    }
    const published = await finalize({
      ...building,
      provider: built.provider,
      status: "ready",
      imageId: built.imageId,
      imageDigest: built.imageDigest,
      artifactId,
      providerBindingKeyHash: built.providerBindingKey
        ? rigProviderImageProviderBindingKeyHash(built.providerBindingKey)
        : null,
      coldBootValidation: {
        version: 1,
        checkedAt: coldBootValidatedAt,
      },
      finishedAt: new Date().toISOString(),
      error: null,
    });
    if (backend === "compute" && published.status !== "ready") {
      // Fenced: another build owns the record now.
      await releaseOwnComputeTemplate();
    } else if (backend === "compute") {
      if (
        replaced?.backend === "compute" &&
        replaced.imageId &&
        replaced.imageId !== published.imageId
      ) {
        // Nothing references the template this rebuild replaced. Sandboxes
        // already started from it keep running; a create racing the delete
        // boots the plain image and runs setup.
        await dependencies
          .deleteComputeTemplate(input.settings, replaced.imageId)
          .catch((error: unknown) => {
            input.observability.warn("replaced compute environment template was not deleted", {
              template: replaced!.imageId,
              error: errorMessage(error),
            });
          });
      }
    }
    return published;
  } catch (error) {
    if (input.signal.aborted) {
      await releaseOwnComputeTemplate();
      throw abortReason(input.signal);
    }
    if (artifactId) {
      await markSandboxCheckpointArtifactDeletePending(input.db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        artifactId,
        reason: "rig_provider_image_build_failed",
      }).catch(() => false);
    } else if (
      backend === "modal" &&
      builtIdentity &&
      !(error instanceof SandboxCheckpointArtifactRegistrationConflictError)
    ) {
      await deleteModalCheckpointSnapshot(
        input.settings,
        builtIdentity.providerBindingKey,
        builtIdentity.imageId,
      ).catch(() => "not_found" as const);
    } else if (backend === "compute") {
      await releaseOwnComputeTemplate();
    }
    const message = errorMessage(error).slice(0, 2000);
    return await finalize({
      ...building,
      status: "failed",
      artifactId: null,
      finishedAt: new Date().toISOString(),
      error: {
        code: "provider_image_build_failed",
        message: message || "provider image build failed",
        retryable: snapshotting && isProviderTimeoutError(error),
      },
    });
  }
}

/** A provider call that ran out of its time budget (transient by nature). */
function isProviderTimeoutError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== "object") return false;
    const { name, code, message } = current as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
    };
    if (name === "TimeoutError" || code === "DEADLINE_EXCEEDED" || code === "ETIMEDOUT")
      return true;
    if (
      typeof message === "string" &&
      /\b(timeout expired|timed out|deadline exceeded)\b/i.test(message)
    ) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Record that a compute Sandbox Environment version could not be built for
 * its current content because its verification failed before any build. A
 * turn then sees a failed build of this exact content, which it does not ask
 * to rebuild, instead of an unbuilt version, which it would ask to verify
 * again every day. The content changes with each release, so a release gets
 * one more attempt. A ready template for older content that the record
 * replaces is deleted. Best effort: a failure here leaves the version as it
 * was.
 */
export async function recordComputeEnvironmentVerificationFailure(
  input: {
    settings: ControlActivityServices["settings"];
    db: Database;
    observability: ControlActivityServices["observability"];
    workspaceId: string;
    version: RigProviderImageDefinition & { id: string };
    message: string;
  },
  dependencies: Pick<
    BuildVerifiedRigProviderImageDependencies,
    "claim" | "finalize" | "deleteComputeTemplate"
  > = defaultBuildVerifiedRigProviderImageDependencies,
): Promise<boolean> {
  const backend = input.settings.sandboxBackend as SandboxBackend;
  if (
    backend !== "compute" ||
    !rigProviderImageBuildSupported(input.settings, backend) ||
    !(input.version.setupScript ?? "").trim()
  ) {
    return false;
  }
  try {
    const sourceImage = rigProviderImageContentSourceImage(input.settings, backend);
    const contentHash = rigProviderImageContentHash({
      backend,
      sourceImage,
      definition: input.version,
    });
    const claim = await dependencies.claim(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.version.id,
      image: {
        backend,
        provider: backend,
        status: "building",
        contentHash,
        setupHash: rigProviderImageSetupHash(input.version),
        sourceImage,
        buildRequestId: rigProviderImageBuildRequestId({
          targetId: input.version.id,
          backend,
          contentHash,
        }),
        imageId: null,
        imageDigest: null,
        artifactId: null,
        providerBindingKeyHash: null,
        provenance: { kind: "rig_verification", targetKind: "version", targetId: input.version.id },
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
      },
      staleAfterMs: RIG_VERIFICATION_OWNER_TTL_MS,
      retryUnsupported: true,
    });
    if (claim.status !== "claimed") return false;
    const recorded = await dependencies.finalize(input.db, {
      workspaceId: input.workspaceId,
      versionId: input.version.id,
      image: {
        ...claim.image,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: {
          code: "provider_image_verification_failed",
          message: input.message.slice(0, 2000) || "Sandbox Environment verification failed",
          retryable: true,
        },
      },
    });
    const stale = claim.replaced;
    if (recorded && stale?.backend === "compute" && stale.status === "ready" && stale.imageId) {
      const template = stale.imageId;
      await dependencies.deleteComputeTemplate(input.settings, template).catch((error: unknown) => {
        input.observability.warn("replaced compute environment template was not deleted", {
          template,
          error: errorMessage(error),
        });
      });
    }
    return recorded;
  } catch (error) {
    input.observability.warn("compute environment verification failure was not recorded", {
      versionId: input.version.id,
      error: errorMessage(error),
    });
    return false;
  }
}

export function settingsForRigVerification(
  settings: ControlActivityServices["settings"],
  rigImage: string | null,
): ControlActivityServices["settings"] {
  // Rig verification must prove setup and provider-image materialization on
  // the deployment-owned platform base. Historical Rig image values are ignored.
  void rigImage;
  return settings;
}

async function loadChangeTarget(
  db: Database,
  workspaceId: string,
  changeId: string,
): Promise<{ rig: Rig; baseVersion: RigVersion; change: RigChange }> {
  const change = await getRigChange(db, workspaceId, changeId);
  if (!change) {
    throw rigVerificationTargetNotFound(`Sandbox Environment change not found: ${changeId}`);
  }
  const rig = await getRig(db, workspaceId, change.rigId);
  if (!rig) {
    throw rigVerificationTargetNotFound(
      `Sandbox Environment not found for change: ${change.rigId}`,
    );
  }
  if (!change.baseVersionId) {
    throw new Error(`Sandbox Environment change ${change.id} has no base version`);
  }
  const baseVersion = await getRigVersionById(db, workspaceId, change.baseVersionId);
  if (!baseVersion || baseVersion.rigId !== rig.id) {
    throw rigVerificationTargetNotFound(
      `Base sandbox environment version not found: ${change.baseVersionId}`,
    );
  }
  return { rig, baseVersion, change };
}

/**
 * A verification's change or version, or its rig, is not in the workspace the
 * verification was started for. Nothing there can be verified or recorded,
 * and another attempt finds the same, so it fails once without a retry. The
 * message is code-authored with only ids, so the logs keep its wording.
 */
export class RigVerificationTargetNotFoundError extends Error {
  readonly name = "RigVerificationTargetNotFoundError";
}

function rigVerificationTargetNotFound(message: string): ApplicationFailure {
  return ApplicationFailure.create({
    message,
    type: "RigVerificationTargetNotFoundError",
    nonRetryable: true,
    cause: new RigVerificationTargetNotFoundError(message),
  });
}

async function loadVersionTarget(
  db: Database,
  workspaceId: string,
  versionId: string,
): Promise<{ rig: Rig; version: RigVersion }> {
  const version = await getRigVersionById(db, workspaceId, versionId);
  if (!version) {
    throw rigVerificationTargetNotFound(`Sandbox Environment version not found: ${versionId}`);
  }
  const rig = await getRig(db, workspaceId, version.rigId);
  if (!rig) {
    throw rigVerificationTargetNotFound(
      `Sandbox Environment not found for version: ${version.rigId}`,
    );
  }
  return { rig, version };
}

async function withRigVerificationActivityLifecycle<T>(
  run: (lifecycle: RigVerificationActivityLifecycle) => Promise<T>,
): Promise<T> {
  // Context.current() and the immediate heartbeat happen before lazy service
  // construction, so Temporal can deliver cancellation even while the worker
  // is opening its first database/provider dependencies.
  const lifecycle = createRigVerificationActivityLifecycle();
  try {
    throwIfAborted(lifecycle.signal);
    return await run(lifecycle);
  } finally {
    lifecycle.dispose();
  }
}

export function createRigVerificationActivities(services: () => Promise<ControlActivityServices>) {
  return {
    verifyRigChange: (input: { workspaceId: string; changeId: string }) =>
      withRigVerificationActivityLifecycle(async (lifecycle) => {
        const { settings, db, observability } = await services();
        throwIfAborted(lifecycle.signal);
        const { rig, baseVersion, change } = await loadChangeTarget(
          db,
          input.workspaceId,
          input.changeId,
        );
        const grant = systemGrant(rig);
        const startedAt = new Date().toISOString();
        await beginRigChangeVerificationAttempt(db, input.workspaceId, change.id, {
          startedAt,
          allowAlreadyVerifying: true,
        });
        await recordRigAuditEvent(db, {
          grant,
          action: "rig.verification.started",
          rigId: rig.id,
          metadata: { changeId: change.id },
        });

        const verification: Record<string, unknown> = { startedAt, checkResults: [] };
        try {
          await assertRigVerificationComputeAdmitted(db, settings, rig.accountId);
          const candidateVersion = candidateVersionForChange(baseVersion, change);
          const providerImageDefinition = providerImageDefinitionForChange(
            baseVersion,
            change,
            candidateVersion,
          );
          const runSettings = settingsForRigVerification(settings, candidateVersion.image);
          const providerImageContentHash = rigProviderImageContentHash({
            backend: runSettings.sandboxBackend,
            sourceImage: rigProviderImageContentSourceImage(
              runSettings,
              runSettings.sandboxBackend,
            ),
            definition: providerImageDefinition,
          });
          return await runWithOwnedRigVerificationSandbox(
            {
              settings: runSettings,
              db,
              observability,
              accountId: rig.accountId,
              workspaceId: input.workspaceId,
              rigVersionId: candidateVersion.id,
              sessionIdPrefix: `rig-verification-${change.id}`,
              lifecycle,
            },
            async (established, runContext) => {
              if ((candidateVersion.setupScript ?? "").trim()) {
                await runRigSetupHook(established.session as never, {
                  environment: {},
                  runAs: "root",
                  commandRunner: runContext.commandRunner,
                  rigSetup: {
                    rigId: rig.id,
                    rigName: rig.name,
                    versionId: candidateVersion.id,
                    script: candidateVersion.setupScript ?? "",
                    timeoutMs: settings.rigSetupTimeoutMs,
                    contentHash: providerImageContentHash,
                  },
                });
                verification.setupResult = { exitCode: 0, output: "" };
              }
              const command = setupAppendCommand(change);
              if (command) {
                const commandResult = await runCommand(
                  established.session as TurnSandboxCommandSession,
                  command,
                  settings.rigSetupTimeoutMs,
                  runContext.commandRunner,
                );
                verification.commandResult = commandResult;
                if (commandResult.exitCode !== 0) {
                  verification.finishedAt = new Date().toISOString();
                  verification.passed = false;
                  const updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
                    status: "rejected",
                    verification,
                  });
                  await recordRigAuditEvent(db, {
                    grant,
                    action: "rig.verification.failed",
                    rigId: rig.id,
                    metadata: { changeId: change.id, status: "rejected" },
                  });
                  await recordRigAuditEvent(db, {
                    grant,
                    action: "rig.change.rejected",
                    rigId: rig.id,
                    metadata: { changeId: change.id },
                  });
                  return updated;
                }
              }
              const markerResult = await runCommand(
                established.session as TurnSandboxCommandSession,
                rigProviderImageContentMarkerCommand(providerImageContentHash),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              if (markerResult.exitCode !== 0) {
                throw new Error(
                  `Failed to seal sandbox environment provider image content marker: ${markerResult.output.slice(-2000)}`,
                );
              }
              const platformCheckResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                rigPlatformChecksForSettings(runSettings),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              verification.platformCheckResults = platformCheckResults;
              const checkResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                candidateVersion.checks,
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              verification.checkResults = checkResults;
              const passed =
                platformCheckResults.every((result) => result.exitCode === 0) &&
                checkResults.every((result) => result.exitCode === 0);
              if (passed) {
                verification.providerImage = await buildVerifiedRigProviderImage({
                  settings: runSettings,
                  db,
                  observability,
                  accountId: rig.accountId,
                  workspaceId: input.workspaceId,
                  definition: providerImageDefinition,
                  target: { kind: "change", id: change.id },
                  established,
                  ownership: runContext.ownership,
                  lifecycle,
                  signal: runContext.signal,
                });
              }
              verification.finishedAt = new Date().toISOString();
              verification.passed = passed;
              const classified = classifyRigVerificationOutcome({ kind: change.kind, passed });
              if (classified.action === "auto_promote") {
                // Keep the change `verifying` (NOT `proposed`) across the write→promote
                // gap: promoteSetupAppendChange accepts `verifying`, and leaving it
                // `verifying` keeps beginRigChangeVerificationAttempt blocking a
                // concurrent /verify — resetting to `proposed` would reopen that race
                // (a second run could reject a change whose first verification passed).
                await updateRigChangeStatus(db, input.workspaceId, change.id, {
                  status: "verifying",
                  verification,
                });
                const { change: merged } = await promoteSetupAppendChange({ db }, grant, rig, {
                  ...change,
                  verification,
                });
                await recordRigAuditEvent(db, {
                  grant,
                  action: "rig.verification.passed",
                  rigId: rig.id,
                  metadata: { changeId: change.id },
                });
                return merged;
              }
              const updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
                status: classified.status,
                verification,
              });
              await recordRigAuditEvent(db, {
                grant,
                action: passed ? "rig.verification.passed" : "rig.verification.failed",
                rigId: rig.id,
                metadata: { changeId: change.id, status: classified.status },
              });
              if (!passed) {
                await recordRigAuditEvent(db, {
                  grant,
                  action: "rig.change.rejected",
                  rigId: rig.id,
                  metadata: { changeId: change.id },
                });
              }
              return updated;
            },
          );
        } catch (error) {
          verification.finishedAt = new Date().toISOString();
          verification.passed = false;
          verification.error = errorMessage(error);
          const updated = await updateRigChangeStatus(db, input.workspaceId, change.id, {
            status: "failed",
            verification,
          });
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.verification.failed",
            rigId: rig.id,
            metadata: { changeId: change.id, status: "failed" },
          });
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.change.failed",
            rigId: rig.id,
            metadata: { changeId: change.id },
          });
          if (lifecycle.signal.aborted) throw abortReason(lifecycle.signal);
          return updated;
        }
      }),

    verifyRigVersion: (input: { workspaceId: string; versionId: string }) =>
      withRigVerificationActivityLifecycle(async (lifecycle) => {
        const { settings, db, observability } = await services();
        throwIfAborted(lifecycle.signal);
        const { rig, version } = await loadVersionTarget(db, input.workspaceId, input.versionId);
        const grant = systemGrant(rig);
        const startedAt = new Date().toISOString();
        await recordRigAuditEvent(db, {
          grant,
          action: "rig.verification.started",
          rigId: rig.id,
          metadata: { versionId: version.id },
        });
        try {
          await assertRigVerificationComputeAdmitted(db, settings, rig.accountId);
          const runSettings = settingsForRigVerification(settings, version.image);
          const providerImageContentHash = rigProviderImageContentHash({
            backend: runSettings.sandboxBackend,
            sourceImage: rigProviderImageContentSourceImage(
              runSettings,
              runSettings.sandboxBackend,
            ),
            definition: version,
          });
          return await runWithOwnedRigVerificationSandbox(
            {
              settings: runSettings,
              db,
              observability,
              accountId: rig.accountId,
              workspaceId: input.workspaceId,
              rigVersionId: version.id,
              sessionIdPrefix: `rig-version-verification-${version.id}`,
              lifecycle,
            },
            async (established, runContext) => {
              if ((version.setupScript ?? "").trim()) {
                await runRigSetupHook(established.session as never, {
                  environment: {},
                  runAs: "root",
                  commandRunner: runContext.commandRunner,
                  rigSetup: {
                    rigId: rig.id,
                    rigName: rig.name,
                    versionId: version.id,
                    script: version.setupScript ?? "",
                    timeoutMs: settings.rigSetupTimeoutMs,
                    contentHash: providerImageContentHash,
                  },
                });
              }
              const markerResult = await runCommand(
                established.session as TurnSandboxCommandSession,
                rigProviderImageContentMarkerCommand(providerImageContentHash),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              if (markerResult.exitCode !== 0) {
                throw new Error(
                  `Failed to seal sandbox environment provider image content marker: ${markerResult.output.slice(-2000)}`,
                );
              }
              const platformCheckResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                rigPlatformChecksForSettings(runSettings),
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              const checkResults = await runRigChecks(
                established.session as TurnSandboxCommandSession,
                version.checks,
                settings.rigSetupTimeoutMs,
                runContext.commandRunner,
              );
              const passed =
                platformCheckResults.every((result) => result.exitCode === 0) &&
                checkResults.every((result) => result.exitCode === 0);
              if (!passed) {
                await recordComputeEnvironmentVerificationFailure({
                  settings: runSettings,
                  db,
                  observability,
                  workspaceId: input.workspaceId,
                  version,
                  message: "Sandbox Environment checks failed",
                });
              }
              const providerImage = passed
                ? await buildVerifiedRigProviderImage({
                    settings: runSettings,
                    db,
                    observability,
                    accountId: rig.accountId,
                    workspaceId: input.workspaceId,
                    existingVersionId: version.id,
                    definition: version,
                    target: { kind: "version", id: version.id },
                    established,
                    ownership: runContext.ownership,
                    lifecycle,
                    signal: runContext.signal,
                  })
                : null;
              await recordRigAuditEvent(db, {
                grant,
                action: passed ? "rig.verification.passed" : "rig.verification.failed",
                rigId: rig.id,
                metadata: {
                  versionId: version.id,
                  startedAt,
                  finishedAt: new Date().toISOString(),
                  passed,
                  platformCheckResults,
                  checkResults,
                  providerImage,
                },
              });
              return {
                versionId: version.id,
                passed,
                platformCheckResults,
                checkResults,
                providerImage,
              };
            },
          );
        } catch (error) {
          // Infra failure (sandbox establish / setup / check exec threw) — record
          // rig.verification.failed so activeVersionHealth reflects the failed
          // re-run instead of staying stale, symmetric to verifyRigChange. Then
          // rethrow so the Temporal activity still surfaces the failure.
          const detail = errorMessage(error);
          if (!lifecycle.signal.aborted) {
            // A cancelled run leaves the version for the next attempt; any
            // other failure is recorded so turns stop asking for a rebuild of
            // this exact content.
            await recordComputeEnvironmentVerificationFailure({
              settings: settingsForRigVerification(settings, version.image),
              db,
              observability,
              workspaceId: input.workspaceId,
              version,
              message: detail,
            });
          }
          await recordRigAuditEvent(db, {
            grant,
            action: "rig.verification.failed",
            rigId: rig.id,
            metadata: {
              versionId: version.id,
              startedAt,
              finishedAt: new Date().toISOString(),
              passed: false,
              error: detail,
            },
          });
          throw error;
        }
      }),
  };
}
