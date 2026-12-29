import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import type { Observability } from "@opengeni/observability";
import {
  ComputeSandboxSession,
  type ComputeTurnDeps,
  type EstablishedSandboxSession,
  type RuntimeMetricsHooks,
  type establishSandboxSessionFromEnvelope,
} from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import type { WakeSessionWorkflowSignal } from "../activities/types";
import type { FreshSandboxReadinessReplacementBudget } from "./readiness";

/**
 * The durable identity of a turn holding a shared sandbox lease.
 *
 * Temporal activity ids cannot satisfy this type: they are workflow-local
 * sequence numbers and collide across sessions that share a sandbox group.
 */
export type TurnSandboxLeaseHolderId = `turn-attempt:${string}`;

export function sandboxLeaseHolderIdForAttempt(attemptId: string): TurnSandboxLeaseHolderId {
  const normalized = attemptId.trim();
  if (!normalized) {
    throw new Error("Sandbox lease holder requires a turn attempt id");
  }
  return `turn-attempt:${normalized}`;
}

export function isRetryableDegradedRestore(restore: {
  status: string;
  retryable?: boolean;
}): boolean {
  return restore.status === "degraded" && restore.retryable === true;
}

/** The minimal services surface resumeBoxForTurn needs. A subset of
 *  ActivityServices so a test (and the API later) can pass a lean bag. */
export type SandboxResumeServices = {
  db: Database;
  settings: Settings;
  objectStorage?: ObjectStorage | null;

  logicalFallbackSettings?: Settings;
  sandboxMetrics?: RuntimeMetricsHooks;
  /** Structured logger for lifecycle decisions (holder release reasons). Falls
   * back to the console when a lean caller passes none. */
  observability?: Pick<Observability, "info" | "warn">;
  /** Test seam only: cadence of the private holder-liveness loop (default 10 s).
   * Production keeps the default; the dead-worker reap horizon assumes it. */
  holderLivenessIntervalMs?: number;
  /**
   * The logical turn-attempt lifetime, not merely the provider request lifetime.
   * Some provider SDK calls cannot be interrupted. Aborting this signal still
   * releases the durable holder immediately and fences any late provider result.
   */
  cancellationSignal?: AbortSignal;
  /** Test seam for the attached/resumed path. Production uses the one runtime
   * resume primitive; callers must not use this to create a replacement box. */
  establishAttachedSandbox?: typeof establishSandboxSessionFromEnvelope;
  /** Test seam for the bounded command-readiness proof performed before an
   * attached provider box is handed to the agent. */
  verifyAttachedSandboxReadiness?: (established: EstablishedSandboxSession) => Promise<void>;
  /** Test seam for the bounded command-readiness proof the elected spawner runs
   * on its freshly created box before publishing the lease warm. Production
   * uses {@link waitForSandboxExecReadiness} with the shared 60 s budget. */
  verifySpawnedSandboxReadiness?: (
    established: EstablishedSandboxSession,
    identity: { sandboxGroupId: string },
  ) => Promise<void>;
  /** Test seam for the jittered pause before the single fresh-box readiness
   * replacement. Production uses {@link freshSandboxReadinessReplacementDelayMs}.
   * It may be async so a test can observe the rolled-back lease in between. */
  freshSandboxReadinessReplacementDelayMs?: () => number | Promise<number>;
  /** Test seam: runs immediately after the elected spawner published its box
   * warm, before the final cancellation check. */
  onSpawnedSandboxPublished?: () => void | Promise<void>;
  /**
   * The turn attempt's fresh-box readiness replacement budget. The lazy
   * provisioner may call resumeBoxForTurn again after a typed lease
   * supersession, so the turn creates the budget once and shares it with every
   * call. Absent, the call gets its own single replacement.
   */
  freshSandboxReadinessReplacementBudget?: FreshSandboxReadinessReplacementBudget;
  /** Live fanout for background commands a provider loss settled. */
  bus?: EventBus | null;
  /** Wakes a session waiting on a background command this resume settles as
   * lost. Absent: the periodic wake dispatcher delivers the committed wake. */
  wakeSessionWorkflow?: WakeSessionWorkflowSignal | null | undefined;
  /** One turn's journal, background-command ledger and metering, bound onto a
   * compute box's agent session before the turn receives it. Other backends
   * ignore it. */
  computeTurn?: ComputeTurnDeps;
  /** Called only by the observer that wins the exact warm->cold loss CAS. */
  onSandboxLost?: (input: {
    sandboxGroupId: string;
    instanceId: string;
    leaseEpoch: number;
  }) => Promise<void>;
};

/** A compute box's agent session, bound with the turn's own deps. The binding
 * shares the box's live state; only the turn-scoped hooks differ. */
export function bindComputeTurn(
  established: EstablishedSandboxSession,
  turn: ComputeTurnDeps | undefined,
): EstablishedSandboxSession {
  if (!turn || !(established.session instanceof ComputeSandboxSession)) return established;
  return { ...established, session: established.session.bindTurn(turn) as never };
}

export type ResumeBoxIds = {
  accountId: string;
  workspaceId: string;
  /** The human who started the turn (`user:<id>`), when one did. */
  actingSubjectId?: string | null;
  sandboxGroupId: string;
  /** The attributing session within the group (holders carry session_id for
   *  disclosure/attribution). For a singleton group this == sandboxGroupId. */
  sessionId: string;
  /** The backend the box runs on (sessions.sandbox_backend). */
  backend: Settings["sandboxBackend"];
  /** The OS axis (sessions.sandbox_os); default 'linux'. */
  os?: string;
  /** The size the session asked for (sessions.sandbox_size). A new box is
   *  created at it where the backend has it; a live box keeps its own. */
  sandboxSize?: "large";
  /**
   * The FULL environment the agent will declare for this run (the SAME object
   * passed to runtime.buildAgent's `sandboxEnvironment`). The box's manifest is
   * created with this environment so the agent's manifest describes this
   * NON-OWNED provided session (lazy directory recording needs them equal). The
   * SDK no longer refuses a run over an environment difference; a live box keeps
   * its own. Omitted → the leaf falls back to collectSandboxEnvironment(settings)
   * (the legacy default; only the resume/spawn-without-an-agent callers rely on it).
   */
  environment?: Record<string, string>;
  /**
   * IMAGE IS SHARED STATE (B3): the container image this run resolves (Modal image ref
   * / docker image). Threaded to acquireLease, which stamps it on the cold-create and
   * conflicts on a live box already running a DIFFERENT image (a solo holder requests
   * capture-and-drain rotation; N-holders throw SandboxImageConflictError). Omitted ->
   * image is not enforced (the selfhosted path never passes it; a legacy/null-image box
   * never conflicts).
   */
  image?: string;
  /** Deployment/workspace image pins apply only to new creates; an existing
   * group keeps its image. Omission preserves explicit image matching (B3). */
  imagePolicy?: "require_match" | "new_creates_only";
  /**
   * RIG IS SHARED STATE (M3): the frozen rig version this run rides. Threaded to
   * acquireLease, which stamps it on the cold-create and conflicts on a live box
   * set up under a DIFFERENT rig version (a solo holder requests capture-and-drain
   * rotation; N-holders throw SandboxRigConflictError). Omitted for a rig-less
   * session -> rig is never stamped or enforced (shares exactly as today).
   */
  rigVersionId?: string;
};

/** What resumeBoxForTurn returns: the live NON-OWNED session to inject, the
 *  fence token (lease_epoch) it was established under, and a release function
 *  the caller invokes in `finally` (idempotent delete-my-holder-row). */
export type ResumedTurnSandbox = {
  /** The live, externally-owned session — inject {client, session, sessionState}
   *  NON-OWNED into runStream's `ownedSandbox`; the SDK never reaps it. */
  established: EstablishedSandboxSession;
  /** The lease_epoch this turn holds; the heartbeat/fence token. */
  leaseEpoch: number;
  /** Staged idempotent release. The ordinary form immediately prevents a
   * holder/timer leak. The quiesced form may be called later—even after the
   * ordinary form—to repair null-outcome admissions only after every exact
   * attempt-owned workspace writer has physically drained. NEVER stops the box. */
  release: (options?: { workspaceWritersQuiesced?: boolean }) => Promise<void>;
};
