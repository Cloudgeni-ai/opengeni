import {
  codexRequestStorage,
  createResponsesTurn,
  withResponsesConversation,
} from "@opengeni/codex";
import { promptEpochModelKey } from "@opengeni/contracts";
import { agentPrivateFileOwnerSubjectId, unboundGitHubRepositoryResources } from "@opengeni/core";
import {
  freezeAgentLearningPolicy,
  getTurnAuthorityProjection,
  getSessionResourcesForAuthority,
  getSlackPrivateSessionOwnerSubjectId,
  getWorkspaceCredentialProvider,
  markSessionTurnModelTransportHttpOnly,
  readActiveSandbox,
  recoverLegacyKnowledgeConfirmations,
  setSessionLastInputTokensForTurnAttempt,
  withSessionRlsActorContext,
  withSharedReads,
} from "@opengeni/db";
import {
  sandboxOperationMetricObserver,
  turnExecutionTelemetryKey,
  withMcpTelemetry,
  withTraceContext,
} from "@opengeni/observability";
import {
  awaitModelCallAdmission,
  bindAgentGitCredentialSession,
  warmCodexResponsesWebSocket,
  warmOpenAIResponsesWebSocket,
  withInferenceResidency,
} from "@opengeni/runtime";
import { createHash, randomUUID } from "node:crypto";
import { createModelCheckpointMemoryCollector } from "../../model-checkpoint-memory-collector";
import { summarizeCompanyBrainContributions } from "../../model-context-contributions";
import {
  makeMachineOpObserver,
  runtimeMetricsHooksForObservability,
} from "../../observability-metrics/runtime-hooks";
import {
  measureTurnStartupPhase,
  recordTurnStartupPhase,
} from "../../observability-metrics/turn-startup";
import { recordCompanyBrainContributions } from "../../observability-metrics/model-usage";
import { recordResponsesTransportDiagnostic } from "../../observability-metrics/model-requests";
import { lazyProvisionEnabled } from "../../sandbox-routing/enablement";
import { routingEnabled } from "../../sandbox-routing/wrap-turn-box";
import { gitTokensMintedByOpengeni } from "../../standalone-git-credentials";
import { createTurnEndGoalStep } from "../goals";
import { shareSessionLiveEvents, type SessionLiveEvents } from "../session-live-events";
import { currentActivityContext } from "../streaming";
import { createTurnHeartbeat, type TurnHeartbeat } from "../turn-heartbeat";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import { turnPersonWhoLeft } from "../host-credential-identity";
import type {
  RunAgentTurnInput,
  RunAgentTurnResult,
  ClaimedTurnEnd,
  TurnActivityServices as ActivityServices,
} from "../types";
import { type BuildTurnAgentOk, buildTurnAgent } from "./agent-build";
import { antigravityRequestContexts, selectAntigravityTurnCapacity } from "./antigravity-core";
import { claimTurnAttempt } from "./claim";
import {
  type ClaudeCoreRequestAuthorization,
  buildClaudeCoreRequestAuthorization,
  claudeCoreSettingsCredential,
  claudeSubscriptionUpstreamModelIds,
  selectClaudeTurnCapacity,
  withClaudeCoreConnectionCredential,
} from "./claude-core";
import { codexWorkspaceMetricKey } from "./codex";
import { type CapacityPhaseDeps, selectCodexTurnCapacity } from "./codex-capacity";
import { assertTurnModelConnection, prepareCoreCodexTurnEntitlements } from "./codex-core-capacity";
import { providerRequestIdPrefix } from "./codex-core-requests";
import { prepareCompaction, runPostAgentCompaction } from "./compaction-prep";
import { createTurnCredentialLeases } from "./credential-leases";
import { safeErrorDiagnostic } from "./errors/diagnostics";
import { assertProviderOverloadRecoveryActive } from "./errors/provider-recovery";
import { sandboxRouteTransitionCode } from "./errors/sandbox-failures";
import { settleTurnFailure } from "./failure-settlement/settle";
import { finalizeTurnAttempt } from "./finalization";
import { applyTurnGitHubRepositoryBindings } from "./github-repository-bindings";
import { prepareGovernanceAndModel } from "./governance-model";
import { createTurnHistorySink } from "./history-sink";
import { settingsWithTurnInferenceResidency } from "./inference-residency-gate";
import { createTurnMediaArtifacts } from "./media-artifacts";
import type { TurnEventPublisher } from "./model-usage/events";
import { dropUnavailableOptionalRepositories } from "./optional-repositories";
import { orgAgentEndUserSubject, resolveOrgAgentToolLogins } from "./org-agent-tool-logins";
import { createEagerOwnedSandboxSetup, hasEagerOwnedSandboxSetup } from "./owned-sandbox-setup";
import { settledInOrder } from "./early-reads";
import { createPromptEpochBinding, promptEpochSkillVersions } from "./prompt-epoch";
import { startStoredWorkReads, startTurnStartReads } from "./turn-start-reads";
import {
  ActiveRouteDispatchBoundary,
  activeRouteSessionForBoundary,
  checkpointHistoryBeforeProviderDispatch,
} from "./provider-dispatch-barrier";
import { createCodexRequestContext } from "./provider-requests/codex";
import { createProviderRequestLanes } from "./provider-requests/lanes";
import { createXaiCoreAuthorization } from "./provider-requests/xai";
import { createReplacedRunWaitNotice } from "./replaced-run-wait-notice";
import { prepareRunCredentials } from "./run-credentials";
import { createSameTurnRepositoryAttach } from "./same-turn-repository-attach";
import {
  bindLazySandboxProvisioner,
  establishTurnSandbox,
  resolveSandboxRoute,
} from "./sandbox-establish";
import { collectSandboxFileDownloads, deliverSandboxFiles } from "./sandbox-file-delivery";
import { waitForTurnOperation } from "./sandbox-provision";
import { assertTurnSandboxBackendServed, shouldDeferRepositorySkillIndex } from "./sandbox-route";
import { createSandboxTurnRuntime } from "./sandbox-runtime";
import { createAttemptVaultAccess } from "./secret-resolver";
import { sessionTitlePromptFor } from "./session-title";
import { runTurnStreamAttempt } from "./stream-attempt";
import { selectServingTurnCapacity } from "./subscription-serving-capacity";
import { prepareTurnToolPolicy } from "./tool-environment/policy";
import { prepareTurnToolRuntime } from "./tool-environment/runtime";
import { ToolResultStore } from "./tool-result-store";
import { type EventingState, createTurnContext } from "./turn-context";
import { attendanceChangeNote, sessionUnattendedNow } from "./unattended";
import { untilWorkerShutdown } from "./worker-shutdown-handoff";
import { selectXaiTurnCapacity } from "./xai-core";

export { sessionTitleCodexRequestContext } from "./provider-requests/codex";
export {
  xaiModelRequestEventPayload,
  sessionTitleXaiRequestContext,
} from "./provider-requests/xai";

/** How long a claim may heartbeat before it is taken for stuck. Claims took
 * about two minutes on a saturated database (staging, 2026-12-19); this is
 * the bound the two-minute heartbeat timeout gave claims before they
 * heartbeated, made generous. */
export const TURN_CLAIM_STALL_MS = 10 * 60_000;

/** Lifecycle orchestrator: claim → capacity → governance → sandbox → tools → stream. */
export function createRunAgentTurnActivity(services: () => Promise<ActivityServices>) {
  const modelCheckpointMemoryCollector = createModelCheckpointMemoryCollector();
  // The session workflow's goal step, run at a turn's end (finalization).
  const turnEndGoalStep = createTurnEndGoalStep(services);
  // Keep a distinct cooldown for terminal collection. A collection at the
  // final model checkpoint happens while the activity still owns its complete
  // turn graph and must not suppress collection after that graph is released.
  const turnCompletionMemoryCollector = createModelCheckpointMemoryCollector();
  const runAgentTurn = async (
    input: RunAgentTurnInput,
    resolvedServices: ActivityServices,
    activitySpan: ReturnType<ActivityServices["observability"]["startSpan"]>,
    /** Time this activity already spent before the claim (services start). */
    startupMs = 0,
    heartbeat: TurnHeartbeat = createTurnHeartbeat(null),
    liveEvents?: SessionLiveEvents,
  ): Promise<RunAgentTurnResult> => {
    const {
      settings,
      catalogSourceSettings = settings,
      db,
      bus,
      runtime,
      summarizeContextForCompaction,
      requestWorkerDrain,
      turnFinalizationTimeoutMs,
      turnClaimStallMs = TURN_CLAIM_STALL_MS,
      objectStorage,
      observability,
      wakeSessionWorkflow,
      signalSessionAttemptQuiesced,
      signalCodexCapacityWorkflow,
      entitlements,
      connectionCredentials,
      personalGitHubCredentials,
      startVideoGenerationWorkflow,
      startSessionTitleWorkflow,
      startRigProviderImageRefresh,
      startBackgroundCommandCredentialRenewal,
    } = resolvedServices;
    const activityContext = currentActivityContext();
    const cancellationSignal = activityContext?.cancellationSignal;
    let codexEntitlementPreparation: Promise<number> | undefined;
    // Set once cleanup owns the attempt: a claim abandoned at shutdown that
    // returns later must not start heartbeating again.
    let finalizationStarted = false;
    // Temporal cancellation is not the only way an activity loses ownership:
    // a database attempt fence or workflow abandonment can finalize the logical
    // turn while the SDK cancellation signal remains open. Bind sandbox
    // provisioning to both lifetimes so an uninterruptible, late provider
    // promise cannot resurrect a holder after this activity has finalized.
    const sandboxResumeController = new AbortController();
    const sandboxResumeSignal = cancellationSignal
      ? AbortSignal.any([cancellationSignal, sandboxResumeController.signal])
      : sandboxResumeController.signal;
    const sandboxRotationController = new AbortController();
    const runtimeCancellationSignal = cancellationSignal
      ? AbortSignal.any([cancellationSignal, sandboxRotationController.signal])
      : sandboxRotationController.signal;

    const {
      control,
      attempt,
      billingState,
      sandboxState,
      renewals,
      eventing,
      workspaceRefs,
      providerTurn,
    } = createTurnContext({
      settings,
      cancellationRequestedAt: cancellationSignal?.aborted ? performance.now() : null,
      heartbeat,
      ...(liveEvents ? { liveEvents } : {}),
    });
    const noteCancellationRequested = (): void => {
      control.cancellationRequestedAt ??= performance.now();
      // Found by a refused write, before the engine's own cancellation.
      if (!cancellationSignal?.aborted) heartbeat.expectCancellation();
    };
    cancellationSignal?.addEventListener("abort", noteCancellationRequested, {
      once: true,
    });
    const dispatchId = activityContext?.info.activityId ?? randomUUID();
    const requestIdPrefix = providerRequestIdPrefix({
      turnAttemptId: input.attemptId,
      activityId: dispatchId,
      activityAttempt: activityContext?.info.attempt ?? 1,
    });
    const activityStarted = performance.now();
    const acknowledgeLostAttemptOwnership = (): void => {
      // A stale terminal/recovery settlement can lose either to a benign
      // successor or to Pause/Steer closing this exact attempt. Only the
      // receipt transaction can distinguish those cases after the hard tool
      // fence: allowUninterrupted makes the benign case an event-free no-op.
      control.acknowledgeQuiescence = true;
      noteCancellationRequested();
    };
    const acknowledgeRecoveryQuiescence = (): void => {
      // requestSessionTurnRecovery closed this exact attempt and durably
      // recorded the replacement cause. The activity still owns the physical
      // tool/credential boundary until finally drains it and publishes the
      // exact quiescence receipt; a workflow result alone is never that proof.
      control.acknowledgeQuiescence = true;
      noteCancellationRequested();
    };
    const claimedResult = (result: ClaimedTurnEnd): RunAgentTurnResult => {
      if (!attempt.turnId)
        throw new Error("Claimed activity result produced before turn admission");
      if (result.status === "cancelled") {
        observability.info("Turn attempt ended without settling its turn", {
          exitReason: result.exitReason,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          attemptId: input.attemptId,
        });
      }
      return {
        ...result,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
      };
    };
    // The Connected Machine op observer for this turn: meters every op AND buffers
    // the eventable ones (infra failures + healed recoveries) as machine.op.* session
    // events, drained (awaited) at turn end in the finally below. ONE instance shared
    // by the machine-primary establish + both routing wraps.
    const machineOpObserver = makeMachineOpObserver(
      runtimeMetricsHooksForObservability(observability),
    );
    const sandboxOperationObserver = sandboxOperationMetricObserver(observability);
    // Still required by credential-loss/capacity settlements, whose own
    // recovery transactions fence against worker-death redispatches.
    const setLastInputTokensFenced = async (lastInputTokens: number | null): Promise<void> => {
      if (!attempt.turnId || attempt.executionGeneration <= 0) {
        throw new Error("Turn attempt was not initialized before token accounting");
      }
      if (
        !(await setSessionLastInputTokensForTurnAttempt(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId,
          expectedExecutionGeneration: attempt.executionGeneration,
          expectedAttemptId: input.attemptId,
          lastInputTokens,
        }))
      ) {
        throw new TurnAttemptFencedError("turn attempt was fenced while recording input tokens");
      }
    };
    const codexWorkspaceKey = codexWorkspaceMetricKey(input.workspaceId);
    const leases = createTurnCredentialLeases({
      db,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      codexWorkspaceKey,
      getTurnId: () => attempt.turnId,
      getSessionId: () => input.sessionId,
    });

    const sandboxRuntime = createSandboxTurnRuntime({
      input,
      settings,
      db,
      objectStorage,
      observability,
      cancellationSignal,
      activityContext,
      sandboxRotationController,
      sandboxState,
      eventing,
      attempt,
    });
    const {
      requireResolvedSandboxForMutation,
      runWorkspaceMutationForSandbox,
      stopLeaseHeartbeat,
      flushRuntimeBatcher,
      finalizeTurnOpStreamOps,
    } = sandboxRuntime;

    const media = createTurnMediaArtifacts({
      db,
      objectStorage,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      getTurnId: () => attempt.turnId,
      getModelRunSettings: () => eventing.modelRunSettings,
      getPublish: () => eventing.publish,
      toolCancellationFenceRef: eventing.toolCancellationFenceRef,
      getResolvedSandbox: () => sandboxState.resolvedSandbox,
      getSetupBoxSession: () => sandboxState.setupBoxSession,
      getSandboxGroupId: () => sandboxState.sandboxGroupId,
      runWorkspaceMutation: runWorkspaceMutationForSandbox,
    });
    const videoGenerationAcceptancesByCallId = new Map<
      string,
      { operationId: string; requestDigest: string }
    >();
    const requiredGeneratedVideoFiles: Array<{
      operationId: string;
      artifactId: string;
      fileId: string;
      objectKey: string;
      sizeBytes: number;
      sha256: string;
      filename: string;
    }> = [];
    const toolResultStore = new ToolResultStore({
      db,
      objectStorage,
      observability,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      attemptId: input.attemptId,
      getModelRunSettings: () => eventing.modelRunSettings,
      getSandboxFileDownloadBackend: () => media.sandboxFileDownloadBackend,
      getPublish: () => {
        const current = eventing.publish;
        if (!current) return null;
        return async (events, immediate) =>
          await current(events as Parameters<TurnEventPublisher>[0], immediate);
      },
      toolCancellationFenceRef: eventing.toolCancellationFenceRef,
      getResolvedSandbox: () => sandboxState.resolvedSandbox,
      getSetupBoxSession: () => sandboxState.setupBoxSession,
      getSdkOwnedSandboxSession: () => media.sdkOwnedSandboxSession,
      getSandboxGroupId: () => sandboxState.sandboxGroupId,
      runWorkspaceMutation: runWorkspaceMutationForSandbox,
    });
    const historySink = createTurnHistorySink({
      db,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      attemptId: input.attemptId,
      media,
      getTurnId: () => attempt.turnId,
      getStream: () => eventing.stream,
      getModelRunSettings: () => eventing.modelRunSettings,
      getExecutionGeneration: () => attempt.executionGeneration,
    });
    const assertRecoveryWindow = () =>
      assertProviderOverloadRecoveryActive({
        failureCode: attempt.providerRecoveryPolicyCode,
        providerRecoveryCount: attempt.providerRecoveryCount,
        recoveryStartedAt: attempt.providerRecoveryStartedAt,
      });
    const activeRoute = new ActiveRouteDispatchBoundary({
      session: () => activeRouteSessionForBoundary(sandboxState),
      isRouteTransition: (error) => sandboxRouteTransitionCode(error) !== null,
    });
    const checkpointBeforeProviderDispatch = async () => {
      assertRecoveryWindow();
      await awaitModelCallAdmission();
      await checkpointHistoryBeforeProviderDispatch(historySink, {
        effectiveSandboxBackend: eventing.modelRunSettings.sandboxBackend,
        routingEnabled: routingEnabled(settings),
        readActiveSandbox: () => readActiveSandbox(db, input.workspaceId, input.sessionId),
        activeRoute,
      });
      assertRecoveryWindow();
    };

    const replacedRunWaitNotice = createReplacedRunWaitNotice({
      db,
      bus,
      observability,
      workspaceId: input.workspaceId,
    });
    const runClaimedTurn = async (): Promise<RunAgentTurnResult> => {
      // A heartbeat timeout tells the engine this worker is gone. The claim
      // reads and writes the database many times, so under a saturated
      // database it can outlast that timeout on a healthy worker, which then
      // lost the attempt and spent a worker-death redispatch. Heartbeat from
      // the start, as every later phase does; finalization stops it.
      const claimDetails = (eventing.heartbeatDetails ??= {
        phase: "claiming",
        sessionId: input.sessionId,
        opAcks: {},
      });
      heartbeat.run(claimDetails);
      // A claim blocked in the database (behind a held row lock, say) would
      // otherwise heartbeat for the activity's whole lifetime. Past a deadline
      // far above slow claims it stops heartbeating, so the engine recovers the
      // attempt as it did before; a claim that still returns heartbeats again,
      // which is how the engine's cancellation reaches it.
      let claimStalled = false;
      const claimStall = setTimeout(
        () => {
          if (finalizationStarted) return;
          claimStalled = true;
          heartbeat.stop();
          try {
            observability.error("turn claim stalled; releasing attempt to recovery", {
              surface: "turn_claim",
              outcome: "released",
              correlationId: turnExecutionTelemetryKey(
                input.workspaceId,
                input.sessionId,
                input.attemptId,
              ),
            });
          } catch {
            // Diagnostics never affect the release.
          }
        },
        Math.max(0, turnClaimStallMs - startupMs),
      );
      claimStall.unref?.();
      const claimed = await claimTurnAttempt({
        input,
        settings,
        catalogSourceSettings,
        db,
        bus,
        runtime,
        observability,
        entitlements,
        wakeSessionWorkflow,
        cancellationSignal,
        activityContext,
        dispatchId,
        activityStarted,
        control,
        attempt,
        billingState,
        sandboxState,
        eventing,
        leases,
        media,
        claimedResult,
        acknowledgeLostAttemptOwnership,
        startCodexEntitlementPreparation: (turn) => {
          if (cancellationSignal?.aborted) return;
          codexEntitlementPreparation ??= prepareCoreCodexTurnEntitlements({
            db,
            settings,
            input,
            turn,
            observability,
          });
          // This is a hint. The original placement-stage read remains the
          // authority and retries if this preparation could not finish.
          void codexEntitlementPreparation.catch(() => undefined);
        },
      }).finally(() => {
        clearTimeout(claimStall);
        // Returned or threw after the deadline: heartbeat again, through
        // failure settlement too, until cleanup takes the timer over.
        if (claimStalled && !finalizationStarted) {
          heartbeat.run(claimDetails);
        }
      });
      if ("exit" in claimed) return claimed.exit;
      if (!eventing.publish || !eventing.settle) {
        throw new Error("turn eventing was not wired during claim");
      }
      assertRecoveryWindow();
      // Same object, narrowed type: every post-claim phase mutates this exact
      // context, so this must stay an assertion and never become a copy.
      const wiredEventing = eventing as EventingState & {
        publish: NonNullable<EventingState["publish"]>;
        settle: NonNullable<EventingState["settle"]>;
      };
      const {
        turn,
        session,
        installedApiIntegrations,
        capabilityServerCategories,
        credentialSubjectId,
        fileAuthoritySubjectId,
        capabilitySettings: claimedCapabilitySettings,
        codexAppsCoreConnectionId,
        turnExecutionPolicy,
        portableModelSwitchPending,
        trigger,
        humanInputResume,
        interactionInterventionResume,
        attachPendingUpdatesAfterOpenSuffix,
        throwIfWorkerShuttingDown,
        throwIfTurnCancelled,
        opJournal,
        modelUsageDispatchId,
        claimedModelUsageSourceKeys,
        emittedModelUsageSourceKeys,
      } = claimed.ok;
      replacedRunWaitNotice.runId = turn.scheduledTaskRunId;
      // A stored session (or a shared-box child inheriting its parent's backend)
      // may name a host backend this deployment does not serve. Refuse it here,
      // against the worker's own settings, before any phase below can build a
      // box, run a clone/setup/Rig/hydration hook or materialize credentials.
      assertTurnSandboxBackendServed(settings, turn.sandboxBackend);
      if (!attempt.turnId) {
        throw new Error("Turn id was not initialized");
      }
      const learningActor = {
        kind: "agent" as const,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration,
      };
      // All three use the accepted attempt, but none depends on another. All
      // finish before the file-access context below is installed; the policy
      // write must not outlive this stage if an independent read fails.
      const [capabilitySettings, learning, attachment] = await settledInOrder([
        // EU-ONLY INFERENCE — read the workspace's setting again on every
        // attempt, before any model call: a setting turned on after the claim
        // still applies. Every later phase uses these settings, so resolution,
        // run settings and every client carry the requirement, and this
        // attempt's transport context is bound to it (never widened).
        settingsWithTurnInferenceResidency({
          db,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          settings: claimedCapabilitySettings,
        }),
        measureTurnStartupPhase(
          observability,
          {
            phase: "learning_policy_freeze",
            provider: turnExecutionPolicy.providerId,
            backend: turn.sandboxBackend,
          },
          () =>
            freezeAgentLearningPolicy(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              actor: learningActor,
            }),
        ),
        measureTurnStartupPhase(
          observability,
          {
            phase: "attachment_authority_projection",
            provider: turnExecutionPolicy.providerId,
            backend: turn.sandboxBackend,
          },
          () =>
            Promise.all([
              getTurnAuthorityProjection(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                initiatingHumanSubjectId: turn.initiatingHumanSubjectId ?? null,
              }),
              getSlackPrivateSessionOwnerSubjectId(db, input.workspaceId, input.sessionId),
            ]),
        ),
      ]);
      const [turnAuthority, slackPrivateOwnerSubjectId] = attachment;
      if (!turnAuthority) throw new Error("Session attachment authority unavailable");
      const { authority: attachmentAuthority, privateSubject } = turnAuthority;
      return await withSessionRlsActorContext(
        {
          sessionAttachmentReadAccess: {
            sessionId: input.sessionId,
            authorityEpoch: attachmentAuthority.authorityEpoch,
            actor: {
              kind: "agent_attempt",
              subjectId: "service:agent-turn",
              callerSessionId: input.sessionId,
              turnId: attempt.turnId,
              attemptId: input.attemptId,
              executionGeneration: attempt.executionGeneration,
            },
          },
          subjectId: "service:agent-turn",
          // The claim and canonical projection above establish this root. Site
          // guests have no initiating human, so their worker reads need the
          // same root-scoped audience as native attempt-authorized tool reads.
          agentRootSessionId: attachmentAuthority.rootSessionId,
          initiatingHumanSubjectId: fileAuthoritySubjectId,
          // A private Slack session is its owner's, like an Only-me session.
          privateFileOwnerSubjectId: agentPrivateFileOwnerSubjectId(
            learning,
            slackPrivateOwnerSubjectId,
          ),
        },
        async () => {
          if (!leases.codex.holderId) {
            throw new Error("Codex lease holder was not initialized");
          }
          const workerPreparationStartedAt = performance.now();

          // Multi-account (P1): resolve the effective Codex account for this turn
          // (session-pin > workspace active) and stamp it on the session so the
          // in-session "Running on:" indicator reflects reality. Emit a switch event
          // when it changed from the prior run's account so the pill flips live.
          // Gated on the codex-billed predicate — non-codex turns never touch this.
          {
            const capacityDeps: CapacityPhaseDeps = {
              codexEntitlementPreparation,
              input,
              settings,
              db,
              bus,
              observability,
              wakeSessionWorkflow,
              signalCodexCapacityWorkflow,
              cancellationSignal,
              dispatchId,
              control,
              attempt,
              billingState,
              eventing: wiredEventing,
              providerTurn,
              leases,
              claimedResult,
              acknowledgeLostAttemptOwnership,
              acknowledgeRecoveryQuiescence,
              setLastInputTokensFenced,
              turn,
              session,
              turnExecutionPolicy,
              trigger,
              codexWorkspaceKey,
            };
            if (claimed.ok.servingAttempt) {
              const servingCapacity = await selectServingTurnCapacity(
                { ...capacityDeps, settings: capabilitySettings },
                claimed.ok.servingAttempt,
              );
              if ("exit" in servingCapacity) return servingCapacity.exit;
            } else {
              const codexCapacity = await selectCodexTurnCapacity(capacityDeps);
              if ("exit" in codexCapacity) return codexCapacity.exit;
              const xaiCapacity = await selectXaiTurnCapacity(capacityDeps);
              if ("exit" in xaiCapacity) return xaiCapacity.exit;
              const antigravityCapacity = await selectAntigravityTurnCapacity(capacityDeps);
              if ("exit" in antigravityCapacity) return antigravityCapacity.exit;
              const claudeCapacity = await selectClaudeTurnCapacity(capacityDeps);
              if ("exit" in claudeCapacity) return claudeCapacity.exit;
            }
          }

          // A turn on an API key can still wait for its provider later on.
          if (billingState.isExternallyBilledTurn) await replacedRunWaitNotice.clear();

          let selectedCapabilitySettings = capabilitySettings;
          let claudeCoreAuthorization: ClaudeCoreRequestAuthorization | null = null;
          const claudeCore = billingState.isClaudeTurn ? providerTurn.claudeSubscriptionCore : null;
          if (claudeCore) {
            // On the shared core the bearer, refresh and request custody come
            // from the core placement; the scope is the accepted model's.
            claudeCoreAuthorization = buildClaudeCoreRequestAuthorization({
              db,
              settings,
              core: claudeCore,
              lease: leases.claude,
              execution: {
                attemptId: input.attemptId,
                executionGeneration: attempt.executionGeneration!,
              },
              upstreamModelIds: claudeSubscriptionUpstreamModelIds(capabilitySettings),
            });
            const token = await claudeCoreAuthorization.getToken();
            // The settings carry the account identity but never the live
            // bearer: every core request gets it from its custody, so a
            // request outside a custody wrapper fails closed upstream.
            selectedCapabilitySettings = withClaudeCoreConnectionCredential(
              capabilitySettings,
              claudeCoreSettingsCredential(token, claudeCore.connectionId),
              { connectionId: claudeCore.connectionId, credentialVersion: token.credentialVersion },
            );
          } else if (billingState.isClaudeTurn) {
            // The legacy Claude runtime is deleted: a Claude turn is placed
            // by the shared core or failed by its route before this point.
            throw new Error("Claude turn was not placed on the shared subscription core");
          }
          const turnStartReads = startTurnStartReads({
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            session,
            turnId: attempt.turnId!,
            executionGeneration: attempt.executionGeneration!,
            attemptId: input.attemptId,
            modelKey: promptEpochModelKey(turnExecutionPolicy),
            privateSubject,
          });
          const governance = await prepareGovernanceAndModel({
            learningPolicy: learning,
            input,
            db,
            observability,
            runtime,
            objectStorage,
            eventing,
            workspaceRefs,
            media,
            turn,
            session,
            capabilitySettings: selectedCapabilitySettings,
            fileAuthoritySubjectId,
            privateSubject,
            humanInputResume,
            turnExecutionPolicy,
            chargesOpenGeniCredits: billingState.chargesOpenGeniCredits,
            requiredGeneratedVideoFiles,
            startRigProviderImageRefresh: startRigProviderImageRefresh ?? null,
          });
          if ("exit" in governance) return governance.exit;
          await assertTurnModelConnection(db, providerTurn, {
            workspaceId: input.workspaceId,
            subjectId: turn.initiatingHumanSubjectId ?? "worker:model-access",
            modelId: turnExecutionPolicy.productModelId,
            codexCredentialId: providerTurn.effectiveCodexCredentialId,
          });
          const {
            runtimePreparationStartedAt,
            rigVersion,
            rigName,
            agentHumanInputEnabled,
            codeSearchEnabled,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            workspaceGovernance,
            personalInstructions,
            structuredWorkspacePolicyActive,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            recordingMediaRetention,
            workspaceSettings,
            workspaceMemory,
            buildCompanyBrainContributionReceiptFor,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runSettings,
            resolvedModel,
            modelRouteFallback,
            providerApi,
            nativeImageProviderBinding,
            lazyToolTransport,
            modelInputPolicy,
            supportsImageInput,
            modelHistoryProjector,
            generatedImageHistoryProjector,
            compactionModelHistoryProjector,
            searchRecords,
          } = governance.ok;

          // A codex-subscription turn resolves the bearer for THIS turn's effective
          // codex account (effectiveCodexCredentialId; pin > workspace-active) at
          // model-call time — multi-account P1 means a workspace can hold N accounts,
          // so the bearer is per-account, not per-workspace. codexSubscriptionFetch
          // (on the provider's OpenAI client) reads this AsyncLocalStorage context.
          // Build it once and wrap BOTH the compaction summarizer (a separate model
          // call on the same codex client) and the main run; otherwise the summarizer
          // would hit the codex backend unauthenticated.
          // Read when a request starts: the tools and the sandbox route are settled later in preparation.
          const startupSurface = () => ({
            backend: activeSandboxBackend ?? groupBoxBackend,
            toolCount: turnTools.length,
          });
          const { codexContext } = createCodexRequestContext({
            input,
            db,
            observability,
            signalCodexCapacityWorkflow,
            attempt,
            sandboxState,
            eventing,
            providerTurn,
            dispatchId,
            requestIdPrefix,
            leases,
            checkpointBeforeProviderDispatch,
            session,
            turnExecutionPolicy,
            runSettings,
            resolvedModel,
            startupSurface,
          });
          providerTurn.persistentModelTransportHttpOnly =
            turn.metadata?.persistentModelTransportHttpOnly === true;
          const responsesTurn = createResponsesTurn(
            input.sessionId,
            (event) =>
              recordResponsesTransportDiagnostic(
                observability,
                turnExecutionPolicy.providerId,
                event,
              ),
            {
              httpOnly: providerTurn.persistentModelTransportHttpOnly,
              onFallback: async () => {
                providerTurn.persistentModelTransportHttpOnly = true;
                const persisted = await markSessionTurnModelTransportHttpOnly(db, {
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: turn.id,
                  executionGeneration: turn.executionGeneration,
                  attemptId: input.attemptId,
                });
                if (!persisted)
                  throw new TurnAttemptFencedError("Model transport fallback lost turn ownership");
              },
            },
          );
          if (codexContext && runSettings.codexResponsesWebSocketEnabled) {
            // Open this conversation's Responses WebSocket now, so its
            // handshake overlaps the rest of turn preparation instead of
            // delaying the first model response. No model request is sent.
            void withResponsesConversation(responsesTurn, () =>
              codexRequestStorage.run(codexContext, () =>
                warmCodexResponsesWebSocket(resolvedModel?.provider.baseUrl),
              ),
            );
          }
          if (resolvedModel && !codexContext) {
            // The same for OpenAI and Azure OpenAI: the first request of every
            // turn otherwise waits for its own socket handshake.
            void withResponsesConversation(responsesTurn, () =>
              warmOpenAIResponsesWebSocket(
                {
                  provider: resolvedModel.provider,
                  client: resolvedModel.client,
                  upstreamModelId: resolvedModel.configured.upstreamModelId,
                },
                runSettings,
                (reason, error) =>
                  observability[reason === "failed" ? "warn" : "info"](
                    "model socket warm-up skipped",
                    {
                      sessionId: input.sessionId,
                      provider: resolvedModel.provider.id,
                      reason,
                      ...(error instanceof Error ? { error: error.message } : {}),
                    },
                  ),
              ),
            );
          }
          if (
            billingState.isAntigravityTurn !==
            (resolvedModel?.provider.kind === "antigravity-subscription")
          )
            throw new Error("Antigravity subscription route does not match the accepted turn");
          const antigravity = billingState.isAntigravityTurn
            ? antigravityRequestContexts({
                db,
                settings: runSettings,
                core: providerTurn.antigravitySubscriptionCore,
                lease: leases.antigravity,
                execution: {
                  attemptId: input.attemptId,
                  executionGeneration: attempt.executionGeneration!,
                },
                requestIdPrefix,
              })
            : null;
          const { xaiCoreAuthorization } = createXaiCoreAuthorization({
            input,
            db,
            observability,
            attempt,
            sandboxState,
            eventing,
            providerTurn,
            dispatchId,
            requestIdPrefix,
            leases,
            checkpointBeforeProviderDispatch,
            turn,
            session,
            turnExecutionPolicy,
            runSettings,
            resolvedModel,
            startupSurface,
          });
          const {
            withProviderRequestContext,
            withSessionTitleProviderRequestContext,
            withCodexRemoteCompaction,
          } = createProviderRequestLanes({
            input,
            db,
            observability,
            providerTurn,
            requestIdPrefix,
            turn,
            claudeCoreAuthorization,
            claudeCore,
            runSettings,
            codexContext,
            responsesTurn,
            antigravity,
            xaiCoreAuthorization,
          });
          // The agent revision in this chat's system prompt, read once so every
          // compaction and the turn itself use the same instructions. The
          // turn's first attempt records it, so retries build the same prompt.
          // The organization agent version this chat runs, frozen for every
          // attempt of the turn (null for every other chat).
          const orgAgentVersion = await turnStartReads.orgAgentVersion.take();
          const agentPrompt = await turnStartReads.agentPrompt.take();
          const compactionPrep = await prepareCompaction({
            entitlements,
            input,
            settings: capabilitySettings,
            db,
            bus,
            observability,
            cancellationSignal,
            control,
            attempt,
            billingState,
            eventing: wiredEventing,
            providerTurn,
            leases,
            media,
            claimedResult,
            claimedModelUsageSourceKeys,
            emittedModelUsageSourceKeys,
            modelUsageDispatchId,
            turn,
            session,
            agentPrompt,
            turnExecutionPolicy,
            portableModelSwitchPending,
            resolvedModel,
            modelRouteFallback,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            structuredWorkspacePolicyActive,
            workspaceMemory,
            lazyToolTransport,
            rigVersion,
            rigName,
            compactionModelHistoryProjector,
            summarizeContextForCompaction,
            withProviderRequestContext,
            withCodexRemoteCompaction,
          });
          if ("exit" in compactionPrep) return compactionPrep.exit;
          const {
            promptCacheKey,
            remotePrefix,
            remoteCompactionRequester,
            publishCompactionLiveEvents,
            publishCompactionOutcomeEvents,
            compactionModeOptions,
            compactionOnlyTurn,
            compactionSummarizerFor,
            settleDeferredSteerAfterCompaction,
          } = compactionPrep.ok;

          // An already-answered pre-cutover confirmation is human-authorized
          // protocol recovery, independent of new tool selection or learning mode,
          // so it runs beside the tool policy; its receipts are published after it.
          const knowledgeRecovery = recoverLegacyKnowledgeConfirmations(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            actor: {
              kind: "agent",
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
              executionGeneration: attempt.executionGeneration,
            },
          });
          knowledgeRecovery.catch(() => undefined);
          const toolPolicy = await prepareTurnToolPolicy({
            input,
            db,
            cancellationSignal,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            runSettings,
            rigVersion,
          });
          const {
            turnResources: claimedTurnResources,
            runtimeResources: claimedRuntimeResources,
            repositoryRemoval,
            unavailableMcpConnectors,
            turnTools,
            connectionScope,
          } = toolPolicy;

          let knowledgeRecoveryNote: string | undefined;
          try {
            const recovered = await knowledgeRecovery;
            if (
              recovered.receipts.length ||
              recovered.instructionReceipts.length ||
              recovered.unavailable
            ) {
              knowledgeRecoveryNote = `[Opengeni legacy confirmation recovery]\n${JSON.stringify(recovered)}\nThese are publication receipts for the human's earlier answer. Do not call the retired remember tools or duplicate these entries. Unavailable confirmations were not published. Inspect the current Knowledge or instruction review before taking further action.`;
              for (const receipt of recovered.instructionReceipts) {
                await eventing.publish!(
                  [{ type: "instruction.confirmation.recovered", payload: { receipt } }],
                  true,
                );
              }
              for (const receipt of recovered.receipts) {
                await eventing.publish!(
                  [{ type: "knowledge.confirmation.recovered", payload: { receipt } }],
                  true,
                );
              }
            }
          } catch {
            cancellationSignal?.throwIfAborted();
            knowledgeRecoveryNote =
              "[Opengeni confirmation recovery unavailable] Do not assume an earlier remember confirmation was published. Inspect the current Knowledge or instruction review.";
          }
          const knowledgeSourcePreparationNote = knowledgeRecoveryNote;

          const sandboxRoute = await resolveSandboxRoute({
            input,
            turn,
            settings,
            db,
            eventing,
            sandboxState,
            media,
            fileAuthoritySubjectId,
            runSettings,
            logicalSandboxSettings,
          });
          const {
            routingOn,
            activeSandboxBackend,
            machinePrimary,
            groupBoxBackend,
            sandboxCreationBackend,
            effectiveRunCredentialBackend,
          } = sandboxRoute;

          // A bare github.com repository URI (API caller, older session, or an
          // agent-spawned child inheriting its parent's resources) resolves to
          // the workspace's GitHub App binding here, before credential minting
          // and the runtime clone plan derive binding ids from the same resource
          // set. A Connected Machine receives no platform Git credential, so its
          // resources stay exactly as stored. Resolution never fails the turn;
          // an unusable bound repository stays bare and is reported visibly.
          const hasCredentialProvider =
            activeSandboxBackend !== "selfhosted" &&
            // This flag only controls inferred bindings for bare GitHub
            // repositories. No matching resource means no consumer of the
            // provider configuration; actual credential minting keeps its
            // own live provider/authority checks below.
            unboundGitHubRepositoryResources(claimedTurnResources).length > 0 &&
            (
              await waitForTurnOperation(
                getWorkspaceCredentialProvider(db, {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                }),
                cancellationSignal,
                undefined,
              )
            )?.enabled === true;
          const boundResources = await waitForTurnOperation(
            applyTurnGitHubRepositoryBindings({
              db,
              settings: runSettings,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              activeSandboxBackend,
              hasCredentialProvider,
              claimedTurnResources,
              claimedRuntimeResources,
              publish: async (events) => {
                await eventing.publish!(events, true);
              },
              warn: (message, fields) => observability.warn(message, fields),
            }),
            cancellationSignal,
            undefined,
          );
          // An automatically attached (optional) repository that lost its
          // allowlist entry or its GitHub App access since the session started
          // sits this turn out with a warning, before the strict allowlist
          // recheck and token mint below would fail the whole turn for it.
          const {
            turnResources,
            runtimeResources,
            retainsResource: retainsOptionalRepository,
          } = await waitForTurnOperation(
            dropUnavailableOptionalRepositories({
              db,
              ...(cancellationSignal ? { signal: cancellationSignal } : {}),
              settings: runSettings,
              workspaceId: input.workspaceId,
              activeSandboxBackend,
              hostMintsGitCredentials: Boolean(connectionCredentials?.gitCredentials),
              turnResources: boundResources.turnResources,
              runtimeResources: boundResources.runtimeResources,
              publish: async (events) => {
                await eventing.publish!(events, true);
              },
              warn: (message, fields) => observability.warn(message, fields),
            }),
            cancellationSignal,
            undefined,
          );

          const runCredentials = await prepareRunCredentials({
            turnTools,
            localMcpServerIds: installedApiIntegrations.map((integration) => integration.serverId),
            input,
            settings,
            db,
            observability,
            cancellationSignal,
            connectionCredentials,
            personalGitHubCredentials,
            eventing,
            attempt,
            renewals,
            sandboxState,
            sandboxRuntime,
            turn,
            session,
            turnExecutionPolicy,
            fileAuthoritySubjectId,
            personWhoLeft: turnPersonWhoLeft(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              initiatingHumanSubjectId: turn.initiatingHumanSubjectId ?? null,
              privateSubject,
            }),
            runSettings,
            turnResources,
            requiredGeneratedVideoFiles,
            machinePrimary,
            activeSandboxBackend,
            groupBoxBackend,
            sandboxCreationBackend,
            effectiveRunCredentialBackend,
            connectionScope,
            runWorkspaceMutationForSandbox,
          });
          const {
            runCredentialResolver,
            runMcpCredentials,
            establishPolicy,
            initialRunCredentialMaterial,
            runCredentialsNote,
            codemodeAuthority,
            sandboxArtifactRuntime,
            sandboxEnvironment,
            sandboxGitToken,
            sandboxGitTokens,
            sandboxGitCredentialBindings,
            sandboxCodemodeToken,
            sandboxCodemodeTokenExpiresAt,
            transientExecEnvironment,
            initialGitCredentials,
            startRunGitCredentialsMint,
            attachGitCredentialRenewal,
            mintGitCredentialsForAttachedRepository,
            prepareCodemodeTokenSeed,
            attachCodemodeTokenRenewal,
            attachRunCredentialRenewal,
          } = runCredentials;
          // An organization agent's tool servers get their logins (credential
          // provider, the end user's stored login, the chat's headers, or the
          // shared key); one without a login is attached as unavailable.
          const orgAgentLogins = await resolveOrgAgentToolLogins({
            db,
            settings,
            observability,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            orgAgent: orgAgentVersion,
            endUserSubjectId: orgAgentEndUserSubject(
              session.scopeSubjectId,
              turn.initiatingHumanSubjectId,
            ),
            chat: {
              sessionId: input.sessionId,
              turnStarterSubjectId: turn.initiatingHumanSubjectId,
              turnInitiatorSubjectId: turn.initiator.subjectId,
            },
            mcpServers: runSettings.mcpServers,
            turnTools,
            providerManaged: (serverId) => runMcpCredentials?.has(serverId) ?? false,
            publishUnavailable: async (payload) => {
              await eventing.publish!([{ type: "session.tool_server.unavailable", payload }], true);
            },
          });
          if (orgAgentLogins) {
            runSettings.mcpServers = orgAgentLogins.mcpServers;
            turnTools.splice(0, turnTools.length, ...orgAgentLogins.turnTools);
            unavailableMcpConnectors.connectors.push(...orgAgentLogins.unavailableMcpConnectors);
          }

          await establishTurnSandbox({
            ...sandboxRoute,
            input,
            settings,
            db,
            bus,
            wakeSessionWorkflow,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            sandboxResumeSignal,
            activityContext,
            opJournal,
            sandboxState,
            eventing,
            attempt,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runtimePreparationStartedAt,
            establishPolicy,
            sandboxEnvironment,
            startRunGitCredentialsMint,
            machineOpObserver,
            sandboxOperationObserver,
            sandboxRuntime,
            transientExecEnvironment,
            rigVersion,
            turnResources,
          });

          const { fileResourceDownloads } = await collectSandboxFileDownloads({
            input,
            db,
            objectStorage,
            observability,
            cancellationSignal,
            eventing,
            media,
            requiredGeneratedVideoFiles,
            turn,
            fileAuthoritySubjectId,
            turnExecutionPolicy,
            runSettings,
            activeSandboxBackend,
            groupBoxBackend,
          });
          // Connected vaults (1Password, host) resolve under the acting human;
          // one provider read budget covers every resolver of this attempt.
          const vaultAccess = createAttemptVaultAccess({
            db,
            settings,
            workspaceId: input.workspaceId,
            subjectId: turn.initiatingHumanSubjectId ?? credentialSubjectId ?? null,
            hostVaultProvider: connectionCredentials?.vaultProvider,
            onePasswordVaultProvider: resolvedServices.onePasswordVaultProvider,
            externalVaultProviders: resolvedServices.externalVaultProviders ?? null,
            executionContext: {
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
            },
          });
          const toolRuntime = await prepareTurnToolRuntime({
            turnStartReads,
            workspaceSettings,
            independentSessionTitles: !!startSessionTitleWorkflow,
            learningModes: learning.effective,
            vaultAccess,
            runCredentialRenewals: runCredentialResolver ? renewals : undefined,
            runMcpCredentials,
            input,
            catalogSourceSettings,
            db,
            bus,
            runtime,
            objectStorage,
            observability,
            cancellationSignal,
            eventing,
            attempt,
            sandboxState,
            media,
            toolResultStore,
            turn,
            session,
            privateSubject,
            capabilitySettings,
            installedApiIntegrations,
            ...(capabilityServerCategories ? { capabilityServerCategories } : {}),
            codexAppsCoreConnectionId,
            turnExecutionPolicy,
            trigger,
            runSettings,
            resolvedModel,
            lazyToolTransport,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            recordingMediaRetention,
            turnTools,
            unavailableMcpConnectors,
            connectionScope,
            sandboxArtifactRuntime,
            activeSandboxBackend,
            groupBoxBackend,
            routingOn,
            runtimeCancellationSignal,
            credentialSubjectId,
            interactionInterventionResume,
            runWorkspaceMutationForSandbox,
            codeSearchEnabled,
            retainsOptionalRepository,
            throwIfWorkerShuttingDown,
            throwIfTurnCancelled,
          });
          const {
            attemptConnectorActionBindings,
            connectorActionPolicy,
            generateSessionTitleInParallel,
            postToolPreparationStartedAt,
            preparationIndependentToolNames,
            mcpAvailabilityNote,
          } = toolRuntime;

          // A repository a person approves attaching mid-turn is cloned into
          // this turn's sandbox once the attach tool returns.
          let sameTurnAttachAgent: BuildTurnAgentOk["agent"] | null = null;
          const sameTurnRepositoryAttach = createSameTurnRepositoryAttach({
            sessionId: input.sessionId,
            liveResources: () =>
              getSessionResourcesForAuthority(db, input.workspaceId, input.sessionId),
            agent: () => sameTurnAttachAgent,
            sandbox: () => sandboxState.resolvedSandbox,
            startingSandbox: () => {
              const provisioner = sandboxState.turnSandboxProvisioner;
              return provisioner?.hasStarted() ? provisioner.get().catch(() => null) : null;
            },
            setupSession: (sandbox) =>
              (!sandboxState.lazyOwnedSandbox && sandboxState.setupBoxSession) ||
              sandbox.established.session,
            sandboxEnvironment,
            commandFence: () => eventing.toolCancellationFenceRef.current,
            mintGitCredentials: mintGitCredentialsForAttachedRepository,
            attachGitCredentialRenewal,
            runWorkspaceMutationForSandbox,
            publish: async (event) => {
              await eventing.publish?.([{ type: event.type, payload: event.payload }], true);
            },
            warn: (message, fields) => observability.warn(message, fields),
          });
          const storedWorkReads = startStoredWorkReads({
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: attempt.turnId!,
          });
          const builtAgent = await buildTurnAgent({
            turnStartReads,
            toolResultFollowUp: sameTurnRepositoryAttach,
            vaultAccess,
            skillCatalog: toolRuntime.skillCatalog,
            mcpServers: toolRuntime.mcpServers,
            input,
            db,
            bus,
            runtime,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            eventing,
            attempt,
            sandboxState,
            providerTurn,
            media,
            toolResultStore,
            leases,
            turn,
            session,
            agentPrompt,
            fileAuthoritySubjectId,
            capabilitySettings,
            humanInputResume,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            resolvedModel,
            nativeImageProviderBinding,
            lazyToolTransport,
            modelInputPolicy,
            supportsImageInput,
            agentHumanInputEnabled,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            workspaceGovernance,
            personalInstructions,
            structuredWorkspacePolicyActive,
            workspaceCreditModelsAllowed,
            hostedToolsBillCredits,
            workspaceMemory,
            rigVersion,
            rigName,
            buildCompanyBrainContributionReceiptFor,
            promptCacheKey,
            runtimeResources,
            // Revoke a removed repository's dedicated token only when
            // Opengeni's own GitHub App minted it, never a token a host
            // credential callback supplied.
            repositoryRemoval: repositoryRemoval
              ? {
                  ...repositoryRemoval,
                  revokeDedicatedGitHubAppTokens: gitTokensMintedByOpengeni(connectionCredentials),
                }
              : null,
            sandboxEnvironment,
            sandboxArtifactRuntime,
            sandboxGitToken,
            sandboxGitTokens,
            sandboxGitCredentialBindings,
            sandboxCodemodeToken,
            fileResourceDownloads,
            attemptConnectorActionBindings,
            connectorActionPolicy,
            trigger,
            preparationIndependentToolNames,
            codeSearchAvailable: toolRuntime.codeSearchAvailable,
            promptToolAvailability: toolRuntime.promptToolAvailability,
            toolRouterInHistory: toolRuntime.toolRouterInHistory,
            toolRouterExpected: toolRuntime.toolRouterExpected,
            firstRequestToolsRevision: toolRuntime.firstRequestToolsRevision,
            repositorySkillReader: toolRuntime.repositorySkillReader,
            videoGenerationAcceptancesByCallId,
            activeSandboxBackend,
            groupBoxBackend,
            deferRepositorySkillIndex: shouldDeferRepositorySkillIndex({
              lazyEnabled: lazyProvisionEnabled(settings),
              machinePrimary,
              groupBoxBackend,
              hasRepositoryResources: turnResources.some(
                (resource) => resource.kind === "repository",
              ),
            }),
            postToolPreparationStartedAt,
            codexContext,
            toolsStepStartedAt: toolRuntime.toolsStepStartedAt,
          });
          const { agent, modelVisibleSkillCatalogText, postAgentPreparationStartedAt } = builtAgent;
          sameTurnAttachAgent = agent;
          // Every model request of this attempt sends the session's prompt
          // epoch: the system prompt and tool texts its live history started
          // with (docs/prompt-epochs.md).
          const promptEpoch = createPromptEpochBinding({
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            executionGeneration: turn.executionGeneration,
            attemptId: input.attemptId,
            modelKey: promptEpochModelKey(turnExecutionPolicy),
            sessionInstructions: session.instructions?.trim() ?? "",
            skills: promptEpochSkillVersions(toolRuntime.skillCatalog),
            read: async () => (await turnStartReads.promptEpochs.take()).current,
            onError: (error) =>
              observability.warn("Prompt epoch unavailable; sending the request as rendered", {
                sessionId: input.sessionId,
                error: error instanceof Error ? error.message : String(error),
              }),
          });
          // Each chat sharing a managed box uses its own Git credential files.
          if (activeSandboxBackend !== "selfhosted") {
            bindAgentGitCredentialSession(agent, input.sessionId);
          }

          await bindLazySandboxProvisioner({
            ...sandboxRoute,
            input,
            settings,
            db,
            bus,
            wakeSessionWorkflow,
            objectStorage,
            observability,
            cancellationSignal,
            runtimeCancellationSignal,
            sandboxResumeSignal,
            activityContext,
            opJournal,
            sandboxState,
            eventing,
            attempt,
            turn,
            session,
            fileAuthoritySubjectId,
            capabilitySettings,
            turnExecutionPolicy,
            runSettings,
            logicalSandboxSettings,
            verifiedRigProviderImageId,
            runtimePreparationStartedAt,
            establishPolicy,
            sandboxEnvironment,
            startRunGitCredentialsMint,
            machineOpObserver,
            sandboxOperationObserver,
            sandboxRuntime,
            transientExecEnvironment,
            agent,
            attachRunCredentialRenewal,
            attachGitCredentialRenewal,
            attachCodemodeTokenRenewal,
            throwIfWorkerShuttingDown,
            throwIfTurnCancelled,
            initialRunCredentialMaterial,
            sandboxCodemodeToken,
            media,
            connectionScope,
            codemodeAuthority,
            rigVersion,
            turnResources,
          });

          let companyBrainContributionReceiptRecorded = false;
          const recordCompanyBrainContributionReceiptOnce = (): void => {
            if (companyBrainContributionReceiptRecorded) return;
            companyBrainContributionReceiptRecorded = true;
            try {
              const companyBrainContributionReceipt = buildCompanyBrainContributionReceiptFor(
                modelVisibleSkillCatalogText,
              );
              eventing.companyBrainContextContributions = summarizeCompanyBrainContributions(
                companyBrainContributionReceipt,
              );
              recordCompanyBrainContributions(observability, companyBrainContributionReceipt);
              observability.info("model context contribution receipt", {
                attemptId: companyBrainContributionReceipt.attemptId,
                turnId: companyBrainContributionReceipt.turnId,
                contextSelectionReceiptId:
                  companyBrainContributionReceipt.contextSelectionReceiptId,
                sessionRole: companyBrainContributionReceipt.sessionRole,
                memoryPromptMode: companyBrainContributionReceipt.memoryPromptMode,
                instructionPolicySnapshotId:
                  companyBrainContributionReceipt.instructionPolicySnapshotId,
                preferenceSnapshotId: companyBrainContributionReceipt.preferenceSnapshotId,
                companyProfileSnapshotId: companyBrainContributionReceipt.companyProfileSnapshotId,
                contributions: JSON.stringify(companyBrainContributionReceipt.contributions),
              });
            } catch {
              // Observability must never change model execution semantics.
            }
          };
          const postAgentCompaction = await runPostAgentCompaction({
            input,
            settings: capabilitySettings,
            db,
            bus,
            observability,
            cancellationSignal,
            control,
            attempt,
            billingState,
            eventing: wiredEventing,
            providerTurn,
            leases,
            media,
            claimedResult,
            claimedModelUsageSourceKeys,
            emittedModelUsageSourceKeys,
            modelUsageDispatchId,
            turn,
            session,
            agentPrompt,
            turnExecutionPolicy,
            resolvedModel,
            modelRouteFallback,
            workspaceAgentInstructions,
            workspaceAgentIdentity,
            structuredWorkspacePolicyActive,
            workspaceMemory,
            lazyToolTransport,
            rigVersion,
            rigName,
            compactionModelHistoryProjector,
            summarizeContextForCompaction,
            withProviderRequestContext,
            withCodexRemoteCompaction,
            remotePrefix,
            portableModelSwitchPending,
            remoteCompactionRequester,
            publishCompactionLiveEvents,
            publishCompactionOutcomeEvents,
            compactionModeOptions,
            compactionOnlyTurn,
            compactionSummarizerFor,
            settleDeferredSteerAfterCompaction,
            agent,
            promptEpoch,
            compactionRequest: turnStartReads.compactionRequest,
          });
          if ("exit" in postAgentCompaction) return postAgentCompaction.exit;
          const { compactSummarizer } = postAgentCompaction.ok;

          recordTurnStartupPhase(observability, {
            phase: "post_agent_preparation",
            provider: turnExecutionPolicy.providerId,
            backend: activeSandboxBackend ?? groupBoxBackend,
            outcome: "completed",
            durationSeconds: (performance.now() - postAgentPreparationStartedAt) / 1_000,
          });
          // Platform setup (rig setup, credential hooks, repository clones)
          // needs nothing from file delivery or the model input, so it starts
          // now and the first model stream joins it. When the runtime delivers
          // files itself, setup must wait for the prepared input it annotates.
          const workerDeliversFiles = Boolean(
            sandboxState.resolvedSandbox &&
            sandboxState.setupBoxSession &&
            fileResourceDownloads.length > 0,
          );
          const eagerOwnedSandboxSetup = createEagerOwnedSandboxSetup(
            {
              input,
              attempt,
              db,
              observability,
              runtimeCancellationSignal,
              sandboxState,
              eventing: wiredEventing,
              leases,
              runWorkspaceMutationForSandbox,
              attachGitCredentialRenewal,
              prepareCodemodeTokenSeed,
              attachCodemodeTokenRenewal,
              attachRunCredentialRenewal,
              activeSandboxBackend,
              groupBoxBackend,
              turnExecutionPolicy,
              agent,
              runSettings,
              initialRunCredentialMaterial,
              initialGitCredentials,
              sandboxEnvironment,
              fileResourceDownloads,
            },
            hasEagerOwnedSandboxSetup(sandboxState) &&
              (workerDeliversFiles || fileResourceDownloads.length === 0)
              ? { fileDownloadsMaterialized: workerDeliversFiles }
              : undefined,
          );
          try {
            const {
              fileDownloadsMaterializedForRun,
              deliveredFileDirectories,
              unavailableSandboxFilesNote,
            } = await deliverSandboxFiles({
              input,
              db,
              observability,
              sandboxState,
              eventing,
              runWorkspaceMutationForSandbox,
              requiredGeneratedVideoFiles,
              session,
              turnExecutionPolicy,
              activeSandboxBackend,
              groupBoxBackend,
              fileResourceDownloads,
            });
            return await runTurnStreamAttempt({
              input,
              settings: capabilitySettings,
              db,
              bus,
              runtime,
              objectStorage,
              observability,
              entitlements,
              startVideoGenerationWorkflow,
              startSessionTitleWorkflow,
              sessionTitleExpectedCurrent: { title: session.title, source: session.titleSource },
              cancellationSignal,
              runtimeCancellationSignal,
              activityContext,
              dispatchId,
              control,
              attempt,
              billingState,
              sandboxState,
              eventing: wiredEventing,
              providerTurn,
              leases,
              historySink,
              checkpointBeforeProviderDispatch,
              media,
              claimedResult,
              flushRuntimeBatcher,
              finalizeTurnOpStreamOps,
              runWorkspaceMutationForSandbox,
              throwIfWorkerShuttingDown,
              throwIfTurnCancelled,
              setLastInputTokensFenced,
              attachGitCredentialRenewal,
              prepareCodemodeTokenSeed,
              attachCodemodeTokenRenewal,
              attachRunCredentialRenewal,
              withProviderRequestContext,
              withSessionTitleProviderRequestContext,
              publishCompactionLiveEvents,
              publishCompactionOutcomeEvents,
              recordCompanyBrainContributionReceiptOnce,
              modelCheckpointMemoryCollector,
              claimedModelUsageSourceKeys,
              emittedModelUsageSourceKeys,
              modelUsageDispatchId,
              workerPreparationStartedAt,
              fileDownloadsMaterializedForRun,
              ...(deliveredFileDirectories ? { deliveredFileDirectories } : {}),
              eagerOwnedSandboxSetup,
              unavailableSandboxFilesNote,
              runCredentialsNote,
              mcpAvailabilityNote,
              attendanceNote: attendanceChangeNote(session),
              // As the first-party server lists them: in a chat a person started.
              offersAppActions:
                toolRuntime.selectsAppActions &&
                session.createdBy.kind === "subject" &&
                session.parentSessionId === null,
              unattended: sessionUnattendedNow(session),
              knowledgeSourcePreparationNote,
              fileAuthoritySubjectId,
              activeSandboxBackend,
              groupBoxBackend,
              ...(session.sandboxSize === "large"
                ? { largeSandboxGroupId: session.sandboxGroupId }
                : {}),
              turnExecutionPolicy,
              turn,
              trigger,
              humanInputResume,
              attachPendingUpdatesAfterOpenSuffix,
              agent,
              promptEpoch,
              storedWorkReads,
              resolvedModel,
              modelRouteFallback,
              providerApi,
              runSettings,
              turnTools,
              generateSessionTitleInParallel,
              sessionTitlePrompt: sessionTitlePromptFor(session.initialMessage, turn.prompt),
              sessionTitleInstructions: session.agent?.titleInstructions,
              compactSummarizer,
              settleDeferredSteerAfterCompaction,
              compactionModelHistoryProjector,
              generatedImageHistoryProjector,
              modelHistoryProjector,
              searchRecords,
              compactionModeOptions,
              initialRunCredentialMaterial,
              initialGitCredentials,
              sandboxEnvironment,
              sandboxCodemodeToken,
              sandboxCodemodeTokenExpiresAt,
              fileResourceDownloads,
              runCredentialResolver,
              videoGenerationAcceptancesByCallId,
              ...(toolRuntime.recordingMediaContext
                ? { recordingMediaContext: toolRuntime.recordingMediaContext }
                : {}),
            });
          } finally {
            // Never leave a started setup's workspace admission running past
            // this attempt, including exits before the first model stream.
            await eagerOwnedSandboxSetup.settled();
          }
        },
      );
    };
    try {
      // A worker shutdown hands the attempt off even when the run is parked in
      // a wait that never observes cancellation; see untilWorkerShutdown.
      return await replacedRunWaitNotice.settle(
        await untilWorkerShutdown(cancellationSignal, runClaimedTurn()),
      );
    } catch (error) {
      // Stop new external wait mutations before asynchronous failure
      // persistence. Do not drain here: the original failure/cancellation and
      // durable attempt fence retain authority over already-running calls.
      eventing.preparedTools?.inputWaitYield?.closeAdmission();
      return await settleTurnFailure({
        error,
        input,
        settings,
        db,
        bus,
        observability,
        wakeSessionWorkflow,
        signalCodexCapacityWorkflow,
        cancellationSignal,
        sandboxRotationController,
        noteCancellationRequested,
        codexWorkspaceKey,
        control,
        attempt,
        billingState,
        eventing,
        providerTurn,
        leases,
        historySink,
        claimedResult,
        flushRuntimeBatcher,
        acknowledgeLostAttemptOwnership,
        acknowledgeRecoveryQuiescence,
      }).then(replacedRunWaitNotice.settle);
    } finally {
      finalizationStarted = true;
      if (codexEntitlementPreparation) await Promise.allSettled([codexEntitlementPreparation]);
      await finalizeTurnAttempt({
        turnFinalizationTimeoutMs,
        requestWorkerDrain,
        continueGoal: turnEndGoalStep,
        input,
        settings,
        db,
        bus,
        objectStorage,
        observability,
        wakeSessionWorkflow,
        signalSessionAttemptQuiesced,
        signalCodexCapacityWorkflow,
        startBackgroundCommandCredentialRenewal,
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
      });
    }
  };
  return async (input: RunAgentTurnInput): Promise<RunAgentTurnResult> => {
    const servicesStartedAt = performance.now();
    // A new worker's first turns wait here while its services start against
    // the database, and the engine's heartbeat timeout already runs.
    const heartbeat = createTurnHeartbeat(currentActivityContext());
    heartbeat.run({
      phase: "starting",
      sessionId: input.sessionId,
      opAcks: {},
    });
    // The claim's deadline counts from here. Services that never come up stop
    // heartbeating at it too, and the engine recovers the attempt elsewhere.
    const startupStall = setTimeout(() => heartbeat.stop(), TURN_CLAIM_STALL_MS);
    startupStall.unref?.();
    try {
      const resolvedServices = await services();
      clearTimeout(startupStall);
      return await runWithServices(input, resolvedServices, heartbeat, servicesStartedAt);
    } finally {
      clearTimeout(startupStall);
      heartbeat.close();
    }
  };

  async function runWithServices(
    input: RunAgentTurnInput,
    resolvedServices: ActivityServices,
    heartbeat: TurnHeartbeat,
    servicesStartedAt: number,
  ): Promise<RunAgentTurnResult> {
    const servicesDurationSeconds = (performance.now() - servicesStartedAt) / 1_000;
    const liveEvents = shareSessionLiveEvents(
      resolvedServices.bus,
      input.workspaceId,
      input.sessionId,
    );
    // Until this subscribes, and if it cannot, the turn keeps the fast rate.
    void heartbeat.listen(liveEvents, input.attemptId).catch((error: unknown) => {
      resolvedServices.observability.warn("turn heartbeat has no live events", {
        sessionId: input.sessionId,
        ...safeErrorDiagnostic(error),
      });
    });
    const correlationId = turnExecutionTelemetryKey(
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    );
    const span = resolvedServices.observability.startSpan(
      "worker.run_agent_segment",
      {
        "opengeni.trigger_kind": input.trigger.kind,
        correlationId,
      },
      {
        parent: null,
        ...(sampleSegmentDatabaseSpans(input.attemptId)
          ? { childSpanLimit: SEGMENT_DATABASE_CHILD_SPAN_LIMIT }
          : {}),
      },
    );
    try {
      return await withMcpTelemetry(resolvedServices.observability, correlationId, () =>
        withTraceContext(span, () => {
          try {
            recordTurnStartupPhase(resolvedServices.observability, {
              phase: "services_initialization",
              provider: "unresolved",
              backend: "unresolved",
              outcome: "completed",
              durationSeconds: servicesDurationSeconds,
            });
          } catch {
            // Service initialization telemetry never gates a claimed attempt.
          }
          try {
            resolvedServices.observability.info("worker execution started", { correlationId });
          } catch {
            // Correlation diagnostics never affect execution or admission.
          }
          // EU-only inference: model requests are refused until the claim
          // binds this context to the turn's settings.
          // Its reads of a few rows share transactions (see shared-reads.ts).
          return withInferenceResidency(null, () =>
            withSharedReads(() =>
              runAgentTurn(
                input,
                resolvedServices,
                span,
                servicesDurationSeconds * 1_000,
                heartbeat,
                liveEvents,
              ),
            ),
          );
        }),
      );
    } catch (error) {
      span.end({ error });
      throw error;
    } finally {
      span.end();
    }
  }
}

/**
 * Child (database) spans for a deterministic sample of segments: the same
 * statement names the API's request spans export, so heavy queries map to the
 * worker code path that ran them. Only exported when OTLP is configured.
 */
const SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT = 5;

const SEGMENT_DATABASE_CHILD_SPAN_LIMIT = 2_048;

export function sampleSegmentDatabaseSpans(attemptId: string): boolean {
  const bucket = createHash("sha256").update(attemptId).digest().readUInt16BE(0) % 100;
  return bucket < SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT;
}
