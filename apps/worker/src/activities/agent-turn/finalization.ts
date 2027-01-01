import {
  commitSessionAttemptQuiescence,
  createTurnEndGoalContinuation,
  createTurnEndNextTurnProbe,
  type SessionAttemptQuiescenceCommit,
  type TurnEndSettlingAttempt,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced, publishDurableSessionEvents } from "@opengeni/events";
import { sandboxLeaseTelemetryKey } from "@opengeni/observability";
import {
  clearRunCredentialsForAttempt,
  materializeBackgroundRunCredentials,
} from "@opengeni/runtime";
import type { Settings } from "@opengeni/config";

import type { currentActivityContext } from "../streaming";
import { turnFailureOriginMetricFields } from "./failure-attribution";
import { startTurnFinalizationMonitor } from "./finalization-monitor";
import type { CodemodeTokenRenewalController } from "../codemode-token-renewal";
import type { RunCredentialRenewalController } from "../run-credential-renewal";
import type {
  MaybeContinueGoalInput,
  MaybeContinueGoalResult,
  RunAgentTurnInput,
  SessionAttemptQuiescenceProof,
  TurnActivityServices as ActivityServices,
} from "../types";
import {
  captureWhileIdle,
  captureWorkspaceRevision,
  openFreshWorkspaceCaptureSession,
} from "../workspace-capture";
import { type ChannelASession } from "@opengeni/runtime/sandbox";
import { createModelCheckpointMemoryCollector } from "../../model-checkpoint-memory-collector";
import {
  makeMachineOpObserver,
  runtimeMetricsHooksForObservability,
} from "../../observability-metrics/runtime-hooks";
import { recordSessionEventAppendPhase } from "../../observability-metrics/session-events";
import { turnLifecycleMetricsFor } from "../../observability-metrics/turn-lifecycle";
import { maybePersistWarmWorkspaceSnapshot } from "../../sandbox-resume/workspace-snapshot";
import { waitForWarmSnapshot } from "../../sandbox-resume/readiness";
import { type ResumedTurnSandbox } from "../../sandbox-resume/services";
import { createTurnCredentialLeases, stopTurnLeaseRenewals } from "./credential-leases";
import { coreCodexModelCallCompletedAt, finalizeCoreCodexUsage } from "./codex-core-settlement";
import { finalizeCoreSubscriptionTurn } from "./subscription-core-settlement";
import { XAI_CORE_REFUSAL } from "./xai-core";
import { ANTIGRAVITY_CORE_REFUSAL } from "./antigravity-core";
import { CURSOR_CORE_REFUSAL } from "./cursor-core";
import { wakeSubscriptionCoreCodexWaitersAndDeliver } from "../subscription-core-codex-waits";
import { finalizeCoreClaudeTurn } from "./claude-core";
import { drainPhysicalSandboxResumes } from "./sandbox-provision";
import { keepChildResultReportedOnce, reportChildResultAtTurnEnd } from "./turn-end-child-result";
import {
  isWorkerShutdownCancellation,
  safeErrorDiagnostic,
  safeErrorForTelemetry,
} from "./errors/diagnostics";
import { handOffCloudIdentitiesToBackgroundCommands } from "./background-credential-handoff";
import { CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS } from "../run-credentials";
import {
  assertPhysicalToolQuiescenceForCancellation,
  assertSessionAttemptQuiescenceRecoveryDurable,
  clearAttemptCredentialsWithSettledFence,
  runAttemptCredentialWriteWithSettledFence,
  drainAttemptOwnedSandboxWriters,
  persistOrSignalSessionAttemptQuiescence,
  releaseTurnSandboxAfterWriterDrain,
  shouldRunTurnEndWorkspacePersistence,
  turnFinalizerCancellationSignal,
  waitForTurnFinalizerStep,
} from "./quiescence";
import type {
  AttemptIdentityState,
  EventingState,
  ProviderTurnState,
  RenewalState,
  SandboxRuntimeState,
  TurnControlState,
  WorkspaceRefState,
} from "./turn-context";

export type TurnFinalizationDeps = {
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  wakeSessionWorkflow: ActivityServices["wakeSessionWorkflow"];
  signalSessionAttemptQuiesced: ActivityServices["signalSessionAttemptQuiesced"];
  signalCodexCapacityWorkflow: ActivityServices["signalCodexCapacityWorkflow"];
  startBackgroundCommandCredentialRenewal?: ActivityServices["startBackgroundCommandCredentialRenewal"];
  requestWorkerDrain: ActivityServices["requestWorkerDrain"];
  turnFinalizationTimeoutMs: ActivityServices["turnFinalizationTimeoutMs"];
  /** The session workflow's goal step, run at turn end when only an armed
   * goal continuation is left (`createTurnEndGoalContinuation`). */
  continueGoal?: (
    input: MaybeContinueGoalInput,
  ) => Promise<MaybeContinueGoalResult & { notBefore?: Date }>;
  cancellationSignal: AbortSignal | undefined;
  sandboxResumeController: AbortController;
  activityContext: ReturnType<typeof currentActivityContext>;
  activityStarted: number;
  activitySpan: ReturnType<ActivityServices["observability"]["startSpan"]>;
  dispatchId: string;
  noteCancellationRequested: () => void;
  machineOpObserver: ReturnType<typeof makeMachineOpObserver>;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  sandboxState: SandboxRuntimeState;
  renewals: RenewalState;
  eventing: EventingState;
  providerTurn: ProviderTurnState;
  workspaceRefs: WorkspaceRefState;
  runWorkspaceMutationForSandbox: <T>(
    sandbox: ResumedTurnSandbox,
    operation: string,
    mutation: () => Promise<T>,
  ) => Promise<T>;
  requireResolvedSandboxForMutation: (message: string) => ResumedTurnSandbox;
  stopLeaseHeartbeat: () => void;
  turnCompletionMemoryCollector: ReturnType<typeof createModelCheckpointMemoryCollector>;
};

export async function finalizeTurnAttempt(deps: TurnFinalizationDeps): Promise<void> {
  try {
    await finalizeMonitoredTurnAttempt(deps);
  } finally {
    // However finalization ends, nothing of this attempt renews its model
    // account again: a renewal that outlives it holds the account from the
    // turn's next attempt for as long as this worker runs.
    stopTurnLeaseRenewals(deps.leases);
  }
}

async function finalizeMonitoredTurnAttempt(deps: TurnFinalizationDeps): Promise<void> {
  const details = deps.eventing.heartbeatDetails ?? {
    sessionId: deps.input.sessionId,
    turnId: deps.attempt.turnId,
    opAcks: {},
  };
  // A claim that failed after choosing its turn left only its "claiming"
  // details, which name no turn yet.
  if (details.turnId === undefined && deps.attempt.turnId) details.turnId = deps.attempt.turnId;
  deps.eventing.heartbeatDetails = details;
  // Keep one heartbeat owner through all physical cleanup, with the same op
  // acknowledgements used during execution. It must no longer say "running".
  deps.eventing.heartbeat.run(details);
  const monitor = startTurnFinalizationMonitor({
    observability: deps.observability,
    ...(deps.turnFinalizationTimeoutMs === undefined
      ? {}
      : { timeoutMs: deps.turnFinalizationTimeoutMs }),
    details,
    heartbeat: (value) => {
      try {
        deps.activityContext?.heartbeat({ ...value, at: new Date().toISOString() });
      } catch {
        // A closed Temporal transport is not proof of physical quiescence.
      }
    },
    requestWorkerDrain: deps.requestWorkerDrain,
    // Nothing heartbeats again, so the engine recovers the attempt.
    releaseAttempt: () => deps.eventing.heartbeat.close(),
    snapshotProgress: () => deps.sandboxState.snapshotInFlight?.tarProgress,
    outstandingWriters: () =>
      deps.eventing.toolCancellationFenceRef.current?.outstandingWriters?.() ?? [],
    execution: {
      workspaceId: deps.input.workspaceId,
      sessionId: deps.input.sessionId,
      attemptId: deps.input.attemptId,
    },
  });
  try {
    monitor.enter("tool_writers");
    // Startup progress receipts still in flight finish before cleanup, so no
    // append of this attempt outlives it. They never reject.
    await deps.eventing.backgroundEventsSettled?.();
    await finalizeTurnAttemptSteps(deps, monitor);
  } finally {
    monitor.stop();
    deps.eventing.heartbeat.close();
  }
}

async function finalizeTurnAttemptSteps(
  deps: TurnFinalizationDeps,
  monitor: ReturnType<typeof startTurnFinalizationMonitor>,
): Promise<void> {
  const {
    input,
    settings,
    db,
    bus,
    objectStorage,
    observability,
    wakeSessionWorkflow,
    signalSessionAttemptQuiesced,
    signalCodexCapacityWorkflow,
    cancellationSignal,
    sandboxResumeController,
    activityContext,
    activityStarted,
    activitySpan,
    dispatchId,
    noteCancellationRequested,
    machineOpObserver,
    leases,
    control,
    attempt,
    sandboxState,
    renewals,
    eventing,
    providerTurn,
    workspaceRefs,
    runWorkspaceMutationForSandbox,
    requireResolvedSandboxForMutation,
    stopLeaseHeartbeat,
    turnCompletionMemoryCollector,
  } = deps;
  // This is the logical ownership boundary. Abort before any fallible
  // housekeeping so a still-pending provider establish releases its private
  // holder/timer even when Temporal itself never delivered cancellation.
  if (sandboxState.resolvedSandbox === null && !sandboxResumeController.signal.aborted) {
    sandboxResumeController.abort(
      cancellationSignal?.reason ?? new Error("TURN_ATTEMPT_FINALIZED"),
    );
  }
  const finalizationStarted = performance.now();
  let finalizationError: unknown;
  // A child result reported before the turn-end work, kept to one report
  // once that work appended its last events.
  let childResultEpisodeKey = null as string | null;
  let deferredCheckpoint:
    | {
        owner: ResumedTurnSandbox;
        start: () => ReturnType<typeof maybePersistWarmWorkspaceSnapshot>;
      }
    | undefined;
  let physicalToolQuiescenceConfirmed = !control.acknowledgeQuiescence;
  let quiescenceReceiptOrProofDurable = !control.acknowledgeQuiescence;
  const finalizerSignal = turnFinalizerCancellationSignal(
    cancellationSignal,
    control.activityStatus,
  );
  const drainInFlightWarmSnapshot = async (): Promise<void> => {
    const snapshot = sandboxState.snapshotInFlight;
    if (!snapshot) return;
    // This is physical quiescence, not optional turn-end persistence. The
    // provider capture SDK is not cancellable, so an aborted finalizer signal
    // must not detach this wait and release the holder while the continuation
    // is still reading or publishing the exact workspace generation.
    await snapshot.catch((error) => {
      console.error(
        "in-flight workspace snapshot settlement failed (turn outcome unaffected)",
        safeErrorDiagnostic(error),
      );
    });
    if (sandboxState.snapshotInFlight === snapshot) {
      sandboxState.snapshotInFlight = null;
    }
  };
  let providerLeasesSettled = false;
  let toolWritersSettled = false;
  /**
   * The attempt's last use of its model account: the usage and quota writes
   * that need the lease, then the end of its renewal and its release. Runs
   * once. A lease that is not released expires on its own, but only once
   * nothing renews it, so every path ends the renewal.
   */
  const settleProviderLeases = async ({ release = true } = {}): Promise<void> => {
    if (providerLeasesSettled) return;
    providerLeasesSettled = true;
    monitor.enter("provider_leases");
    try {
      // Multi-account P4: flush the serving account's free per-turn caches ONCE,
      // best-effort (same discipline as today's usage write). Both writers skip
      // version/updatedAt, so neither can race the token-refresh CAS.
      const coreCodex = providerTurn.codexSubscriptionCore;
      if (coreCodex) {
        // Shared-core turn: usage headers become a quota observation on the
        // leased connection and a completed model call advances the binding's
        // cache clock. The legacy Codex usage cache never sees a core id.
        if (attempt.turnId && leases.codex.held) {
          const finalized = await waitForTurnFinalizerStep(
            finalizeCoreCodexUsage({
              db,
              core: coreCodex,
              lease: leases.codex,
              usage: providerTurn.latestCodexUsage,
              credentialVersion: providerTurn.effectiveCodexCredentialVersion,
              modelCallCompletedAt: coreCodexModelCallCompletedAt(providerTurn),
            }).catch(() => undefined),
            finalizerSignal,
          );
          // An observation that ended a stored exhaustion is a capacity change
          // for every core waiter of the account (EP-T10).
          if (finalized?.capacityRecovered) {
            await waitForTurnFinalizerStep(
              wakeSubscriptionCoreCodexWaitersAndDeliver(
                { db, signalCodexCapacityWorkflow },
                { accountId: input.accountId, reason: "quota_observed_available" },
              ),
              finalizerSignal,
            ).catch(() => undefined);
          }
        }
      }
      leases.codex.stopHeartbeat();
      if (
        release &&
        leases.codex.held &&
        attempt.turnId &&
        leases.codex.holderId &&
        leases.codex.generation !== null
      ) {
        await waitForTurnFinalizerStep(
          leases.codex.releaseCurrent().catch(() => false),
          finalizerSignal,
        );
        leases.codex.held = false;
      }
      // A completed conversation call advances the binding's cache clock before
      // release. None of these providers has usage-header writes to join.
      for (const [core, lease, binding] of [
        [providerTurn.xaiSubscriptionCore, leases.xai, XAI_CORE_REFUSAL],
        [providerTurn.antigravitySubscriptionCore, leases.antigravity, ANTIGRAVITY_CORE_REFUSAL],
        [providerTurn.cursorSubscriptionCore, leases.cursor, CURSOR_CORE_REFUSAL],
      ] as const) {
        if (!core || !lease.held || !attempt.turnId) continue;
        await waitForTurnFinalizerStep(
          finalizeCoreSubscriptionTurn({
            db,
            provider: binding.provider,
            core,
            lease,
          }).catch(() => undefined),
          finalizerSignal,
        );
        lease.stopHeartbeat();
        if (!release) continue;
        await waitForTurnFinalizerStep(
          lease.releaseCurrent().catch(() => false),
          finalizerSignal,
        );
        lease.held = false;
      }
      // The same for a Claude turn (always core-placed: the legacy Claude
      // runtime, its usage receipts and its lease release are deleted).
      if (providerTurn.claudeSubscriptionCore && leases.claude.held && attempt.turnId) {
        // Queued quota writes still need this lease's fence. Cancellation and
        // housekeeping timeouts may detach only the wake, never that write join.
        // The provider_leases stage monitor contains a genuinely stuck join by
        // requesting host drain; it must not manufacture completion/release.
        await finalizeCoreClaudeTurn({
          db,
          signalCodexCapacityWorkflow,
          core: providerTurn.claudeSubscriptionCore,
          lease: leases.claude,
          signal: finalizerSignal,
        }).catch(() => undefined);
        leases.claude.stopHeartbeat();
        if (release) {
          await waitForTurnFinalizerStep(
            leases.claude.releaseCurrent().catch(() => false),
            finalizerSignal,
          );
          leases.claude.held = false;
        }
      }
    } finally {
      stopTurnLeaseRenewals(leases);
    }
  };
  // A child with nothing left to do reports its result before anything of its
  // turn end that waits on its sandbox (credential cleanup, the workspace
  // review), so a parent waiting on it is not held by that work, nor by a
  // sandbox that no longer answers.
  const reportChildResult = async (): Promise<void> => {
    if (
      childResultEpisodeKey !== null ||
      control.activityStatus !== "idle" ||
      !attempt.turnId ||
      !shouldRunTurnEndWorkspacePersistence({
        activityStatus: control.activityStatus,
        cancellationRequested: finalizerSignal?.aborted === true,
        deadlineRotationRequested: sandboxState.deadlineRotationRequested,
      })
    ) {
      return;
    }
    monitor.enter("event_flush");
    childResultEpisodeKey = await reportChildResultAtTurnEnd(
      {
        db,
        bus,
        settings,
        observability,
        wakeSessionWorkflow: wakeSessionWorkflow ?? null,
      },
      {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
      },
    ).catch((error: unknown) => {
      observability.info("turn-end child result failed; it is reported later", {
        "opengeni.session_id": input.sessionId,
        "opengeni.attempt_id": input.attemptId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    });
  };
  try {
    const toolCancellationFence = eventing.toolCancellationFenceRef.current;
    // Every renewal controller is an attempt-owned sandbox writer. Capture
    // and close all of them before the tool/run-writer drain and before the
    // quiescence receipt; none may start another admitted write afterward.
    renewals.gitCredentialRenewalClosed = true;
    const gitRenewalsToStop = renewals.gitCredentialRenewals;
    renewals.gitCredentialRenewals = [];
    renewals.codemodeTokenRenewalClosed = true;
    const codemodeRenewalToStop =
      renewals.codemodeTokenRenewal as CodemodeTokenRenewalController | null;
    renewals.codemodeTokenRenewal = null;
    renewals.runCredentialRenewalClosed = true;
    renewals.runMcpCredentials?.close();
    delete renewals.runMcpCredentials;
    const runRenewalToStop = renewals.runCredentialRenewal as RunCredentialRenewalController | null;
    renewals.runCredentialRenewal = null;

    // Capture the attempt-qualified credential target before draining the
    // controllers that can still write a newer generation.
    const credentialSessionToClear = renewals.runCredentialSession;
    renewals.runCredentialSession = null;
    await drainAttemptOwnedSandboxWriters({
      // Normal turn completion owns the same process boundary as
      // Pause/Steer: yielded provider shells must be terminated, polled,
      // and durably settled before workspace capture. Only receipt
      // publication remains conditional on acknowledgeQuiescence.
      toolCancellationFence,
      onStage: monitor.enter,
      // A paused turn makes no more model calls, and its answer resumes it as
      // a new attempt that needs the same model account. Hand the account over
      // before waiting for anything on the sandbox.
      onWritersCancelled: async () => {
        if (control.activityStatus !== "requires_action") return;
        await settleProviderLeases();
        monitor.enter("tool_writers");
      },
      onToolWritersSettled: async () => {
        toolWritersSettled = true;
        // Again below when this one could not report yet.
        await reportChildResult();
      },
      cancellationReason: cancellationSignal?.reason ?? new Error("TURN_ATTEMPT_FINALIZED"),
      handOffRemoteOperations: isWorkerShutdownCancellation(cancellationSignal?.reason),
      gitCredentialRenewals: gitRenewalsToStop,
      codemodeTokenRenewal: codemodeRenewalToStop,
      runCredentialRenewal: runRenewalToStop,
    });
    // Secret files live outside the workspace in an attempt-private directory;
    // a successor never reads them. Start their best-effort deletion after the
    // writers drain, but do not make provider availability a prerequisite for
    // quiescence, lease release, or activity completion. The cleanup targets the
    // original backend, never a newly resolved route. Run-credential pointer
    // deletion below is different: it remains a mandatory workspace write.
    if (toolCancellationFence?.clearSecretFiles) {
      const reportSecretCleanupFailure = (error: unknown) => {
        try {
          observability.warn("attempt secret file cleanup failed", {
            "opengeni.session_id": input.sessionId,
            "opengeni.attempt_id": input.attemptId,
            "error.type": error instanceof Error ? error.name : "unknown",
          });
        } catch {
          // Neither a late provider rejection nor diagnostics owns the turn.
        }
      };
      try {
        void toolCancellationFence.clearSecretFiles().catch(reportSecretCleanupFailure);
      } catch (error) {
        reportSecretCleanupFailure(error);
      }
    }
    // Attempt-qualified credential deletion is also a real workspace write,
    // but it must not be submitted behind the very command being cancelled.
    // Drain tool processes and credential renewals first, then delete only this
    // attempt's generation before publishing physical quiescence. A failure
    // deliberately keeps the receipt closed.
    // Background commands still running on the box keep this attempt's
    // renewable cloud identity files, renewed after the turn until none runs.
    const backgroundTarget = sandboxState.resolvedSandbox;
    if (credentialSessionToClear) monitor.enter("credential_cleanup");
    const handedOffToBackgroundCommands =
      credentialSessionToClear !== null &&
      backgroundTarget !== null &&
      sandboxState.sandboxGroupId !== null &&
      attempt.turnId !== undefined &&
      (await handOffCloudIdentitiesToBackgroundCommands({
        db,
        start: deps.startBackgroundCommandCredentialRenewal,
        background: renewals.backgroundCloudIdentities,
        target: {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          attemptId: input.attemptId,
          executionGeneration: attempt.executionGeneration,
          sandboxGroupId: sandboxState.sandboxGroupId,
          leaseEpoch: backgroundTarget.leaseEpoch,
          providerInstanceId: backgroundTarget.established.instanceId,
          sdkBackendId: backgroundTarget.established.backendId,
          sessionState: backgroundTarget.established.sessionState,
        },
        write: async (material, { keepLiveDirectories, onKept, boxDeadlineSeconds }) => {
          const writeExact = async () =>
            await materializeBackgroundRunCredentials(credentialSessionToClear, material, {
              sessionId: input.sessionId,
              attemptId: input.attemptId,
              executionGeneration: attempt.executionGeneration,
              boxDeadlineSeconds,
              ...(keepLiveDirectories.length > 0
                ? {
                    keepLiveDirectories,
                    keepLiveMinRemainingSeconds: CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS,
                    onKept,
                  }
                : {}),
            });
          return await runAttemptCredentialWriteWithSettledFence({
            activityStatus: control.activityStatus,
            runWorkspaceFenced: async () =>
              await runWorkspaceMutationForSandbox(
                backgroundTarget,
                "runCredentialBackgroundHandoff",
                writeExact,
              ),
            runExactAttempt: writeExact,
            onSettledAttemptFence: () => undefined,
          });
        },
        onFailure: (stage, error) => {
          observability.warn("run credentials could not be kept for background commands", {
            "opengeni.session_id": input.sessionId,
            "opengeni.attempt_id": input.attemptId,
            stage,
            "error.type": error instanceof Error ? error.name : "unknown",
          });
        },
      }));
    if (credentialSessionToClear && !handedOffToBackgroundCommands) {
      monitor.credentialOperation("clear_admission");
      const clearAttemptCredentials = async (): Promise<void> => {
        monitor.credentialOperation("clear_command");
        try {
          await clearRunCredentialsForAttempt(credentialSessionToClear, {
            sessionId: input.sessionId,
            attemptId: input.attemptId,
            executionGeneration: attempt.executionGeneration,
          });
        } finally {
          monitor.credentialOperation("clear_settlement");
        }
      };
      await clearAttemptCredentialsWithSettledFence({
        activityStatus: control.activityStatus,
        runWorkspaceFencedClear: async () =>
          await runWorkspaceMutationForSandbox(
            requireResolvedSandboxForMutation(
              "Run credential cleanup has no exact sandbox lease target",
            ),
            "runCredentialAttemptClear",
            clearAttemptCredentials,
          ),
        clearExactAttempt: clearAttemptCredentials,
        onSettledAttemptFence: () => {
          // Terminal settlement closes the active attempt before this finally
          // runs, so the ordinary workspace admission correctly rejects it.
          // The attempt-qualified delete is nevertheless successor-safe: it
          // removes only this attempt/generation and clears the pointer only
          // when it still names that exact generation. Finish that cleanup
          // directly so a successful turn can continue into workspace capture,
          // tool teardown, and lease release.
          observability.info("retrying exact run credential cleanup after turn settlement", {
            "opengeni.session_id": input.sessionId,
            "opengeni.turn_id": attempt.turnId ?? "",
            "opengeni.attempt_id": input.attemptId,
          });
        },
      });
    }
    // The drain above cancelled and quiesced this exact fence. Platform setup
    // writes only through it, so a setup still waiting on something else (a
    // read, an unanswered agent) cannot write any more either.
    sandboxState.drainedCommandFence = toolCancellationFence ?? null;
    sandboxState.attemptWritersDrained = true;
    if (control.acknowledgeQuiescence) {
      // A cancellation before sandbox-backed capabilities exist still has
      // no tool controller to drain. Sandbox agent construction fails closed
      // when a backend exists but no controller was installed. Renewal
      // writers, when present, were drained above in either case.
      physicalToolQuiescenceConfirmed = true;
    }
    if (control.acknowledgeQuiescence && physicalToolQuiescenceConfirmed) {
      // This receipt is part of the hard cancellation boundary, not
      // housekeeping. Persist it immediately after the sandbox/tool fence
      // and before lease, cache, recording, or provider cleanup. Its
      // transaction also enqueues the exact workflow wake that will admit
      // the replacement; Temporal activity terminalization does neither.
      monitor.enter("quiescence_receipt");
      const proof: SessionAttemptQuiescenceProof = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        workflowId: input.workflowId,
        workflowRunId: input.workflowRunId,
        activityId: dispatchId,
      };
      const recoveryMode = await persistOrSignalSessionAttemptQuiescence({
        proof,
        persistReceipt: async () =>
          await commitSessionAttemptQuiescence(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            attemptId: input.attemptId,
            temporalWorkflowId: input.workflowId,
            temporalWorkflowRunId: input.workflowRunId,
            temporalActivityId: dispatchId,
            allowUninterrupted: true,
          }),
        ...(wakeSessionWorkflow
          ? {
              deliverWorkflowWake: async (
                wake: NonNullable<SessionAttemptQuiescenceCommit["workflowWake"]>,
              ) =>
                await wakeSessionWorkflow({
                  accountId: wake.accountId,
                  workspaceId: wake.workspaceId,
                  sessionId: wake.sessionId,
                  workflowId: wake.temporalWorkflowId,
                  wakeRevision: wake.wakeRevision,
                  interruptionRequested: wake.interruptionRequested,
                }),
            }
          : {}),
        publishEvents: async (events) => {
          await waitForTurnFinalizerStep(
            publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events),
            finalizerSignal,
          );
        },
        signalProof: signalSessionAttemptQuiesced,
        heartbeat: (deliveryAttempt, retryMs) => {
          if (monitor.released) return;
          activityContext?.heartbeat({
            ...eventing.heartbeatDetails,
            phase: "quiescence-proof-delivery",
            sessionId: input.sessionId,
            attemptId: input.attemptId,
            deliveryAttempt,
            retryMs,
            at: new Date().toISOString(),
          });
        },
        onReceiptFailure: (error) => {
          console.error(
            "agent turn quiescence receipt exhausted; signalling proof",
            safeErrorDiagnostic(error),
          );
        },
        onWakeFailure: (error) => {
          console.error(
            "agent turn quiescence immediate workflow wake failed; outbox repair retained",
            safeErrorDiagnostic(error),
          );
        },
        onPublishFailure: (error) => {
          console.error("agent turn quiescence event fanout failed", safeErrorDiagnostic(error));
        },
        onSignalFailure: (error, deliveryAttempt, retryMs) => {
          console.error("agent turn quiescence proof signal failed; retrying", {
            error: safeErrorDiagnostic(error),
            attempt: deliveryAttempt,
            retryMs,
          });
        },
      });
      quiescenceReceiptOrProofDurable = true;
      if (recoveryMode === "signal") {
        observability.info("agent turn quiescence proof handed to workflow recovery", {
          "opengeni.session_id": input.sessionId,
          "opengeni.attempt_id": input.attemptId,
          "opengeni.workflow_run_id": input.workflowRunId,
          "opengeni.activity_id": dispatchId,
        });
      }
    }
    // Drain the buffered Connected Machine op events (infra failures + healed
    // recoveries) to durable session events — awaited, best-effort, never blocking
    // the turn. Sync observer → buffer → single awaited append here (no unawaited
    // DB write inside the activity). Scoped to this turn; skipped if no turnId
    // (the op ran under a turn, so on the normal path turnId is set).
    monitor.enter("event_flush");
    const machineOpEvents = machineOpObserver.drainEvents();
    if (machineOpEvents.length > 0 && attempt.turnId && attempt.executionGeneration > 0) {
      await waitForTurnFinalizerStep(
        appendAndPublishTurnEventsFenced(
          db,
          bus,
          input.workspaceId,
          input.sessionId,
          attempt.turnId,
          attempt.executionGeneration,
          input.attemptId,
          machineOpEvents.map((event) => ({
            ...event,
            turnId: attempt.turnId ?? null,
          })),
          {
            onAppendPhase: (observation) =>
              recordSessionEventAppendPhase(observability, observation),
          },
        ).catch(() => undefined),
        finalizerSignal,
      );
    }
    await settleProviderLeases();
    // Workbench v2 turn-end workspace capture — runs FIRST in
    // the turn-end finally, while the box is MAXIMALLY ALIVE. The agent's last
    // tool ran before this finally, so /workspace is already final; capture is
    // FS-equivalent to the warm snapshot (neither mutates workspace files).
    // Running it here — BEFORE preparedTools.close() tears down tools —
    // gives capture the full live-box margin instead of racing the teardown
    // tail, which was dropping 100% of captures on real Modal desktop boxes
    // ("request cancelled due to container exiting", 0 rows). External module:
    // self-capped at 120s, best-effort (never throws past its boundary),
    // epoch-fenced, and it NEVER closes the box. The emitted
    // workspace.revision.captured event is ANNOUNCE-ONLY (metadata, never
    // content).
    if (process.env.OPENGENI_TEST_SCENARIO === "sandbox") {
      console.log(
        `[sandbox-e2e] capture preflight ownership=${settings.sandboxOwnershipEnabled} enabled=${settings.workspaceCaptureEnabled} resolved=${Boolean(sandboxState.resolvedSandbox)} session=${Boolean(sandboxState.setupBoxSession)} group=${Boolean(sandboxState.sandboxGroupId)} storage=${Boolean(objectStorage)}`,
      );
    }
    const runTurnEndPersistence = shouldRunTurnEndWorkspacePersistence({
      activityStatus: control.activityStatus,
      cancellationRequested: finalizerSignal?.aborted === true,
      deadlineRotationRequested: sandboxState.deadlineRotationRequested,
    });
    // One gate for the optional turn-end work (review capture, recovery
    // snapshot): it gives way when the session workflow, peeking after this
    // activity, would start the next turn. A turn that ended idle with only
    // an armed goal continuation left runs the workflow's goal step here, so
    // that continuation does not wait for this work either.
    const settledTurnForGate = attempt.turnId;
    const turnEndGoal =
      deps.continueGoal && control.activityStatus === "idle" && runTurnEndPersistence
        ? createTurnEndGoalContinuation(
            async () =>
              await deps.continueGoal!({
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                workflowId: input.workflowId,
              }),
            (error) =>
              observability.info("turn-end goal continuation failed; the workflow runs it", {
                "opengeni.session_id": input.sessionId,
                "opengeni.attempt_id": input.attemptId,
                error: error instanceof Error ? error.message : String(error),
              }),
          )
        : undefined;
    const nextTurnProbe = (
      writers: TurnEndSettlingAttempt["writers"],
      options: { compaction?: boolean } = {},
    ) => {
      // The quiesced release below settles the turn's own outcome-unknown
      // writes on its box once the writer drain covers every in-process
      // mutation, so those writes do not hold the next turn.
      const ownTurnWritesSettleIn =
        sandboxState.attemptWritersDrained &&
        sandboxState.resolvedSandbox &&
        sandboxState.sandboxGroupId &&
        sandboxState.writerDrainCoversInternalMutations?.() === true
          ? sandboxState.sandboxGroupId
          : undefined;
      return createTurnEndNextTurnProbe(
        db,
        input.workspaceId,
        input.sessionId,
        { turnId: settledTurnForGate ?? "", attemptId: input.attemptId },
        {
          writers,
          ...options,
          ...(ownTurnWritesSettleIn ? { ownTurnWritesSettleIn } : {}),
          ...(turnEndGoal ? { goal: turnEndGoal } : {}),
        },
      );
    };
    // Reported already, unless the first try found work still settling or failed.
    await reportChildResult();
    let runTurnEndCapture:
      | ((writers: TurnEndSettlingAttempt["writers"]) => Promise<boolean>)
      | null = null;
    let turnEndCaptureYielded = false;
    if (
      settings.workspaceCaptureEnabled &&
      runTurnEndPersistence &&
      attempt.turnId &&
      sandboxState.resolvedSandbox &&
      sandboxState.setupBoxSession &&
      sandboxState.sandboxGroupId
    ) {
      // Review reads yield when the session peek would start the next turn (a
      // queued message, a child result, an agent message, a command result
      // for a held wait, an answer to this turn's question), not to input that
      // only waits. The turn is already settled here; the attempt's own open
      // processes are closed with its tools after the capture, so the peek
      // ignores them (and only them).
      // Recovery snapshots have their own physical-settlement requirement and
      // are drained later in finalization.
      monitor.enter("workspace_capture");
      sandboxState.turnEndCaptureInProgress = true;
      const captureSandbox = sandboxState.resolvedSandbox;
      const captureSession = sandboxState.setupBoxSession as ChannelASession;
      const captureGroupId = sandboxState.sandboxGroupId;
      const captureTurnId = attempt.turnId;
      runTurnEndCapture = async (writers) => {
        const { yielded } = await captureWhileIdle({
          ...(finalizerSignal ? { signal: finalizerSignal } : {}),
          hasPendingWork: nextTurnProbe(writers),
          onCheckError: (error) =>
            observability.info("turn-end capture stopped: its next-turn check failed", {
              "opengeni.session_id": input.sessionId,
              "opengeni.attempt_id": input.attemptId,
              error: error instanceof Error ? error.message : String(error),
            }),
          capture: async (signal) => {
            if (sandboxState.snapshotInFlight) {
              await waitForWarmSnapshot(
                sandboxState.snapshotInFlight,
                settings.sandboxSnapshotTimeoutMs,
                signal,
              );
            }
            if (signal.aborted) return;
            await captureWorkspaceRevision({
              db,
              objectStorage,
              settings,
              publish: async (events) =>
                publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events),
              session: captureSession,
              openReadSession: async () =>
                openFreshWorkspaceCaptureSession({
                  backendId: captureSandbox.established.backendId,
                  client: captureSandbox.established.client,
                  session: captureSession,
                  expectedInstanceId: captureSandbox.established.instanceId,
                }),
              leaseEpoch: captureSandbox.leaseEpoch,
              sandboxGroupId: captureGroupId,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: captureTurnId,
              attemptId: input.attemptId,
              observability,
              signal,
            });
          },
        });
        return yielded;
      };
      turnEndCaptureYielded = await runTurnEndCapture("settling");
    }
    monitor.enter("tool_close");
    eventing.toolPreparationClosing = true;
    if (eventing.codemodeDispatcher) {
      await waitForTurnFinalizerStep(
        eventing.codemodeDispatcher.close().catch(() => undefined),
        finalizerSignal,
      );
      eventing.codemodeDispatcher = null;
    }
    if (eventing.preparedTools) {
      await waitForTurnFinalizerStep(
        eventing.preparedTools.close().catch(() => undefined),
        finalizerSignal,
      );
    }
    // Closing owns the never-started case as well as joining active setup.
    // The closing flag above prevents completion from starting a dispatcher.
    if (eventing.toolPreparationReady) {
      await waitForTurnFinalizerStep(
        eventing.toolPreparationReady.catch(() => undefined),
        finalizerSignal,
      );
    }
    if (turnEndCaptureYielded && runTurnEndCapture && finalizerSignal?.aborted !== true) {
      // The capture gave way to a next turn while ignoring this attempt's
      // open processes. If one outlived the close above, that turn still
      // waits for it: capture again, now giving way only to a turn that
      // really starts, so no review revision is lost to the wait.
      monitor.enter("workspace_capture");
      await runTurnEndCapture("strict");
    }
    monitor.enter("sandbox_provisioning");
    if (sandboxState.turnSandboxProvisioner?.hasStarted()) {
      await waitForTurnFinalizerStep(
        sandboxState.turnSandboxProvisioner.waitForSettled(30_000),
        finalizerSignal,
      );
    } else if (sandboxState.prefetchedManagedBox) {
      // Create finished (or was aborted) before get()/setup. Join so a
      // successful prefetch cannot leak a holder after this attempt ends.
      await waitForTurnFinalizerStep(
        sandboxState.prefetchedManagedBox.then(
          (box) => {
            sandboxState.prefetchedManagedBoxResult = box;
          },
          () => undefined,
        ),
        finalizerSignal,
      );
    }
    // P1.2: stop the lease-TTL refresh, release the turn holder (idempotent
    // delete-my-row; refcount-- and warm->draining if it hit 0 with no turns),
    // and DROP the in-memory handle. Release NEVER stops the box — the reaper
    // (P1.3) issues the provider stop() past the drain grace at refcount 0; the
    // box rides the provider idle-timeout in the meantime. Best-effort: a
    // release failure must never mask the turn's real outcome.
    if (sandboxState.leaseHeartbeatTimer) {
      stopLeaseHeartbeat();
    }
    monitor.enter("sandbox_rotation");
    if (sandboxState.rotationPreemptionInFlight) {
      await sandboxState.rotationPreemptionInFlight.catch(() => undefined);
    }
    // No heartbeat can register another capture after this point. Join the
    // actual provider continuation before either starting a turn-end capture
    // or entering the proof-bearing holder release.
    monitor.enter("workspace_snapshot");
    await drainInFlightWarmSnapshot();
    if (sandboxState.resolvedSandbox) {
      // TURN-END mid-session snapshot (sandbox-file-persistence): fold the
      // turn's finished /workspace onto the lease before releasing the holder,
      // so the work this turn just produced survives any unclean box death in
      // the idle window ahead. Throttled by the same interval as the heartbeat
      // tick (a short turn right after a snapshot skips — bounded-loss contract
      // is the interval, not per-turn). Best-effort and time-capped by the
      // helper's own failure discipline; never delays release on failure.
      const settledTurnId = attempt.turnId;
      // A runnable successor normally holds the same box and continues the
      // periodic checkpoints. Keep the ordinary fenced snapshot available
      // until release in case that handoff fails. An in-flight
      // periodic snapshot was already drained above. A turn that only
      // compacts the context never takes the box, so it keeps the snapshot.
      const nextTurnStarts =
        runTurnEndPersistence &&
        settledTurnId !== undefined &&
        (await nextTurnProbe("strict", { compaction: false })().catch(() => false));
      if (nextTurnStarts) {
        observability.info("turn-end snapshot skipped: the next turn starts now", {
          "opengeni.session_id": input.sessionId,
          "opengeni.attempt_id": input.attemptId,
        });
      }
      if (
        runTurnEndPersistence &&
        sandboxState.setupBoxSession &&
        sandboxState.sandboxGroupId &&
        settledTurnId
      ) {
        const owner = sandboxState.resolvedSandbox;
        const { setupBoxSession, sandboxGroupId } = sandboxState;
        const start = () =>
          maybePersistWarmWorkspaceSnapshot(
            {
              db,
              settings,
              objectStorage,
              sandboxMetrics: runtimeMetricsHooksForObservability(observability),
              observability,
            },
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: settledTurnId,
              attemptId: input.attemptId,
              sandboxGroupId,
            },
            setupBoxSession,
            owner.leaseEpoch,
            finalizerSignal,
          );
        if (nextTurnStarts) {
          deferredCheckpoint = { owner, start };
        } else {
          const snapshot = start();
          sandboxState.snapshotInFlight = snapshot.settled;
          const persisted = await snapshot;
          if (persisted && eventing.publish) {
            await eventing
              .publish([
                {
                  type: "sandbox.box.snapshot",
                  payload: { trigger: "turn-end" },
                },
              ])
              .catch(() => undefined);
          }
        }
        // NB workspace capture no longer runs here — it moved to
        // the TOP of this finally (before preparedTools.close) so it completes
        // while the box is still solidly alive, instead of racing the turn-end
        // teardown that was killing 100% of captures on real Modal desktop boxes.
      }
    }
  } catch (error) {
    finalizationError ??= error;
    console.error(
      "agent turn finalization failed (turn outcome unaffected)",
      safeErrorDiagnostic(error),
    );
  } finally {
    // The writer drain is the only authority that licenses settling an
    // abandoned turn admission. Keep this second-stage release outside all
    // later housekeeping so an event/cache/capture/recording failure cannot
    // strand a null-outcome admission forever. Do not race it against
    // Temporal cancellation: the eager listener may already have dropped
    // the holder, and this idempotent proof-bearing pass still must run.
    stopLeaseHeartbeat();
    // A failed cleanup skips the step above. Without the attempt's tools ended
    // one of them may still call the provider, so the lease then only expires.
    await settleProviderLeases({ release: toolWritersSettled }).catch((error: unknown) => {
      finalizationError ??= error;
      console.error("model account release failed", safeErrorDiagnostic(error));
    });
    monitor.enter("sandbox_rotation");
    if (sandboxState.rotationPreemptionInFlight) {
      await sandboxState.rotationPreemptionInFlight.catch(() => undefined);
    }
    monitor.enter("workspace_snapshot");
    await drainInFlightWarmSnapshot();
    // Join any provider establish still running behind a cancelled wrapper
    // (finalization already aborted provisioning when no box resolved). Its
    // own exact cleanup (roll an unpublished box back to cold, or keep a
    // published box and drop its holder) must commit before this activity can
    // let a shutting-down worker exit. A late success is routed through
    // releaseLateSandbox before the release targets are collected below.
    monitor.enter("sandbox_provisioning");
    if (sandboxState.inFlightSandboxResumes.size > 0) {
      const drained = await drainPhysicalSandboxResumes(sandboxState.inFlightSandboxResumes);
      if (drained === "timed_out") {
        console.error(
          "in-flight sandbox establish did not settle before finalization; the lease reaper owns its warming row",
        );
      }
    }
    monitor.enter("sandbox_release");
    const sandboxReleaseTargets = new Set(sandboxState.lateSandboxesAwaitingWriterDrain);
    sandboxState.lateSandboxesAwaitingWriterDrain.clear();
    if (sandboxState.resolvedSandbox) {
      sandboxReleaseTargets.add(sandboxState.resolvedSandbox);
      sandboxState.resolvedSandbox = null;
    } else if (sandboxState.prefetchedManagedBoxResult) {
      sandboxReleaseTargets.add(sandboxState.prefetchedManagedBoxResult);
    }
    sandboxState.prefetchedManagedBoxResult = null;
    if (sandboxState.attemptWritersDrained) {
      for (const sandboxToRelease of sandboxReleaseTargets) {
        try {
          const checkpoint = deferredCheckpoint;
          await releaseTurnSandboxAfterWriterDrain(
            sandboxToRelease,
            checkpoint?.owner === sandboxToRelease
              ? {
                  deferredSnapshot: () => {
                    monitor.enter("workspace_snapshot");
                    const capture = checkpoint.start();
                    sandboxState.snapshotInFlight = capture.settled;
                    return capture;
                  },
                }
              : undefined,
          );
        } catch (releaseError) {
          finalizationError ??= releaseError;
          console.error(
            "sandbox lease quiesced release failed (turn outcome unaffected)",
            safeErrorDiagnostic(releaseError),
          );
        }
      }
    } else {
      // No proof exists. Ensure every late result still receives the eager
      // leak-prevention release while preserving its admissions as a
      // fail-closed archive-capture fence.
      for (const sandboxToRelease of sandboxReleaseTargets) {
        await sandboxToRelease.release().catch(() => undefined);
      }
    }
    // Close provisioning after consuming the currently known targets. A
    // provider result that races in later is routed through releaseLateSandbox;
    // targets already released above synchronously removed their listener.
    if (!sandboxResumeController.signal.aborted) {
      sandboxResumeController.abort(
        cancellationSignal?.reason ?? new Error("TURN_ATTEMPT_FINALIZED"),
      );
    }
    cancellationSignal?.removeEventListener("abort", noteCancellationRequested);
    if (childResultEpisodeKey !== null) {
      // The turn-end work appended its events after the child result was
      // reported; keep the workflow's idle settlement from reporting it again.
      await keepChildResultReportedOnce(
        { db },
        {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          episodeKey: childResultEpisodeKey,
        },
      ).catch((error: unknown) => {
        console.error(
          "turn-end child result could not be kept to one report",
          safeErrorDiagnostic(error),
        );
      });
    }
    const completedAt = performance.now();
    const durationSeconds = (completedAt - activityStarted) / 1000;
    const finalizationDurationSeconds = (completedAt - finalizationStarted) / 1000;
    observability.observeHistogram({
      name: "opengeni_turn_finalization_duration_seconds",
      help: "Agent turn finalization duration, including workspace housekeeping and lease release.",
      labels: {
        cancellation_requested: String(control.cancellationRequestedAt !== null),
      },
      value: finalizationDurationSeconds,
    });
    if (control.cancellationRequestedAt !== null) {
      const physicalCancellationDurationSeconds =
        (completedAt - control.cancellationRequestedAt) / 1000;
      observability.observeHistogram({
        name: "opengeni_turn_physical_cancellation_duration_seconds",
        help: "Time from Temporal cancellation delivery until the activity physically stops.",
        value: physicalCancellationDurationSeconds,
      });
      observability.info("agent turn physical cancellation completed", {
        durationMs: Math.round(physicalCancellationDurationSeconds * 1000),
        ...(sandboxState.sandboxGroupId
          ? {
              sandboxLeaseKey: sandboxLeaseTelemetryKey(
                input.workspaceId,
                sandboxState.sandboxGroupId,
              ),
            }
          : {}),
      });
    }
    observability.recordWorkerActivity({
      activity: "runAgentTurn",
      status: finalizationError ? "cleanup_failed" : control.activityStatus,
      durationSeconds,
    });
    if (attempt.turnId) {
      // This registry describes physical activity ownership, not durable turn
      // settlement. Always clear the exact attempt when its activity unwinds,
      // even when failure settlement could not classify an outcome. Otherwise
      // a recovered successor can make progress while the predecessor leaves a
      // process-local false stuck-turn alert behind.
      turnLifecycleMetricsFor(observability).finish({
        attemptId: input.attemptId,
        outcome: control.turnMetricOutcome,
        recoveryCause: control.turnRecoveryCause,
        ...turnFailureOriginMetricFields(control),
        durationSeconds,
      });
    }
    activitySpan.end({
      attributes: {
        "opengeni.turn_id": attempt.turnId ?? "",
        "opengeni.status": control.activityStatus,
        "opengeni.rig_id": workspaceRefs.rigId,
        "opengeni.rig_version_id": workspaceRefs.rigVersionId,
        "opengeni.codex_credential_id": providerTurn.effectiveCodexCredentialId ?? "",
        "opengeni.duration_ms": Math.round(durationSeconds * 1000),
        "opengeni.finalization_duration_ms": Math.round(finalizationDurationSeconds * 1000),
      },
      error:
        finalizationError || control.activityError
          ? safeErrorForTelemetry(finalizationError ?? control.activityError)
          : undefined,
    });
    // This timer runs only after the activity promise and its full turn
    // stack unwind. Checkpoint collection alone cannot reclaim objects that
    // remain strongly reachable until this terminal boundary.
    turnCompletionMemoryCollector.schedule(observability);
    assertPhysicalToolQuiescenceForCancellation({
      acknowledgeQuiescence: control.acknowledgeQuiescence,
      physicalToolQuiescenceConfirmed,
      failure: finalizationError,
    });
    assertSessionAttemptQuiescenceRecoveryDurable({
      acknowledgeQuiescence: control.acknowledgeQuiescence,
      physicalToolQuiescenceConfirmed,
      receiptOrProofDurable: quiescenceReceiptOrProofDurable,
      failure: finalizationError,
    });
  }
}
