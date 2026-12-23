import type { FailureOrigin } from "@opengeni/observability";
import { recordSettledTurnFailureOrigin, settlingTurnFailureOrigin } from "./failure-attribution";
import { assertTurnServingPolicyMatchesConfigV1 } from "@opengeni/config";
import { claimServingAttempt, type ServingAttempt } from "./subscription-serving-claim";
import { servingTurnProviders } from "./subscription-serving-providers";
import {
  AGENT_INSTRUCTIONS_PROTOCOL,
  FILESYSTEM_DISCONTINUITY_PROTOCOL,
  ORG_AGENT_PROTOCOL,
} from "./recovery-warning";
import { measureClaimDatabaseScopes } from "./claim-database-timing";
import { readSubscriptionLeaseBusyChain } from "./codex-core-claim";
import {
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  convertSessionToPortableCompactionForModelSwitch,
  getSessionEvent,
  getHumanInputResumeForEvent,
  getInteractionInterventionResumeForEvent,
  installOrReadTurnExecutionPolicyForAttempt,
  loadModelProviderExecutionInputs,
  readCommittedTurnFinalAnswer,
  recordUsageEvent,
  requestSessionTurnRecovery,
  requireSession,
  readCodexCapacityRecovery,
  sandboxCapacityWaitFromMetadata,
  subscriptionCapacityReleaseFromMetadata,
  type ApiIntegrationRuntime,
  type CanonicalTurnStartupMilestoneReceipt,
  type ClaimSessionWorkForAttemptInput,
  type SessionTurnForExecution,
} from "@opengeni/db";
import { appendAndPublishTurnEventsFenced, publishDurableSessionEvents } from "@opengeni/events";
import { linkCurrentSpanToAdmission, turnExecutionTelemetryKey } from "@opengeni/observability";
import { SLOW_TURN_SETTLEMENT_MS } from "./phase-timer";
import { deliverChildRequiresActionToParent } from "../parent-wake";
import {
  assertTurnExecutionPolicyMatchesConfigV1,
  environmentsEncryptionKeyBytes,
  settingsForAcceptedSubscriptionTurn,
  resolveTurnExecutionPolicyV1,
  withCurrentSandboxBackend,
  type Settings,
} from "@opengeni/config";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities";
import { validateIncidentTelemetrySystemUpdateAuthority } from "../incident-telemetry-authority";
import {
  resolveCatalogSettings,
  resolveCodexAppsDesignationForRun,
  resolveContinuedConnectionAccounts,
  recordSessionUsageLimitEvent,
  sessionNeedsPortableModelSwitch,
  settingsWithModelProviderCredentials,
} from "@opengeni/core";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import { currentActivityContext } from "../streaming";
import { subscriptionTurnLeaseHolderId } from "./subscription-lease";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import { makeTurnOpJournal, type TurnHeartbeatDetails } from "../../op-journal";
import {
  recordSessionEventAppendLatency,
  recordSessionEventAppendPhase,
  recordSessionEventPublishLatency,
} from "../../observability-metrics/session-events";
import {
  recordTurnStartupPhase,
  measureTurnStartupPhase,
  recordTurnStartupMilestone,
} from "../../observability-metrics/turn-startup";
import { recordRefusedUpdate } from "../../observability-metrics/refused-updates";
import { turnLifecycleMetricsFor } from "../../observability-metrics/turn-lifecycle";
import { createTurnCredentialLeases } from "./credential-leases";
import { createTurnMediaArtifacts } from "./media-artifacts";
import { readTurnExecutionPolicyV1 } from "@opengeni/contracts";
import { turnCredentialRestriction } from "./credential-restriction";
import { readProviderRecoveryObservation } from "./provider-recovery-metrics";
import { dependencyWaitStartedAt, readProviderRecoveryStartedAt } from "./provider-recovery-policy";

import {
  credentialSubjectIdForTurnInitiator,
  turnExecutionPolicyBillingIdentity,
  turnExecutionPolicyOwnFunding,
  legacyTurnExecutionPolicyInput,
  ensureRunAllowed,
  AllowanceExhaustedError,
  SessionUsageLimitReachedError,
  TurnAdmissionRefusedError,
  HostEntitlementDeniedError,
  sessionUsageLimitStopEvents,
  type AllowanceRefusal,
} from "./admission";
import {
  SESSION_USAGE_CUSTODY_PENDING,
  SESSION_USAGE_CUSTODY_RECHECK_MS,
  sessionUsageCustodyPending,
} from "./session-usage-custody";
import { providerRecoveryCountFromMetadata } from "./errors/provider-recovery";
import { isWorkerShutdownCancellation } from "./errors/diagnostics";
import {
  throwIfTurnOperationCancelled,
  TurnOperationCancelledError,
  waitForTurnOperation,
} from "./sandbox-provision";
import { sessionForAttempt } from "./unattended";
import type { SessionUsageLimitReachedRefusal, TurnExecutionPolicyV1 } from "@opengeni/contracts";
import type {
  AttemptIdentityState,
  BillingState,
  ClaimedResult,
  EventingState,
  SandboxRuntimeState,
  TurnControlState,
  TurnSettleFn,
  TurnSettleInput,
} from "./turn-context";
import type { TurnEventPublisher } from "./model-usage/events";
import { createTurnEventPublisher } from "./turn-event-lane";

export type ClaimTurnDeps = {
  /** Optional read-only hint; run owns its promise even if admission later exits. */
  startCodexEntitlementPreparation?: (turn: SessionTurnForExecution) => void;
  input: RunAgentTurnInput;
  settings: Settings;
  catalogSourceSettings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  runtime: ActivityServices["runtime"];
  observability: ActivityServices["observability"];
  entitlements: ActivityServices["entitlements"];
  wakeSessionWorkflow: ActivityServices["wakeSessionWorkflow"];
  cancellationSignal: AbortSignal | undefined;
  activityContext: ReturnType<typeof currentActivityContext>;
  dispatchId: string;
  activityStarted: number;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  sandboxState: SandboxRuntimeState;
  eventing: EventingState;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  claimedResult: ClaimedResult;
  acknowledgeLostAttemptOwnership: () => void;
};

export type ClaimTurnOk = {
  turn: SessionTurnForExecution;
  session: Awaited<ReturnType<typeof requireSession>>;
  installedApiIntegrations: readonly ApiIntegrationRuntime[];
  /** Catalog categories of the turn's capability MCP servers, by server ID. */
  capabilityServerCategories?: ReadonlyMap<string, string>;
  credentialSubjectId: string | undefined;
  fileAuthoritySubjectId: string | null;
  capabilitySettings: Settings;
  /** The core Codex Apps designation. */
  codexAppsCoreConnectionId?: string | null;
  turnExecutionPolicy: TurnExecutionPolicyV1;
  /**
   * This turn moves a Codex remote_v2 chat to another model and Codex's
   * checkpoint still has to be rebuilt in portable form before the first
   * model call, whatever triggered the turn.
   */
  portableModelSwitchPending: boolean;
  servingAttempt?: ServingAttempt;
  trigger: NonNullable<Awaited<ReturnType<typeof getSessionEvent>>>;
  humanInputResume: Awaited<ReturnType<typeof getHumanInputResumeForEvent>>;
  interactionInterventionResume: Awaited<
    ReturnType<typeof getInteractionInterventionResumeForEvent>
  >;
  attachPendingUpdatesAfterOpenSuffix: () => Promise<boolean>;
  throwIfWorkerShuttingDown: () => void;
  throwIfTurnCancelled: () => void;
  opJournal: ReturnType<typeof makeTurnOpJournal>;
  modelUsageDispatchId: string;
  claimedModelUsageSourceKeys: Set<string>;
  emittedModelUsageSourceKeys: Set<string>;
};

/**
 * Stable for Temporal retries of one scheduled turn attempt, but unique across
 * workflow runs. Temporal activity ids restart at `1` after continue-as-new or
 * workflow restart, so they are not safe durable producer identities by
 * themselves.
 */
export function turnAttemptProducerId(
  input: Pick<RunAgentTurnInput, "workflowId" | "attemptId">,
  turnId: string,
): string {
  return `${input.workflowId}:${turnId}:${input.attemptId}`;
}

/**
 * Durable Codex lease holder for one accepted turn attempt. Temporal activity
 * ids may repeat after workflow restart or continue-as-new, so they are not
 * owner identity. The attempt id is generated by the workflow for each
 * redispatch and remains stable when the same activity input is retried.
 */
export function codexCredentialLeaseHolderId(
  input: Pick<RunAgentTurnInput, "workflowId" | "attemptId">,
  turnId: string,
): string {
  return subscriptionTurnLeaseHolderId("codex", "Codex", input, turnId);
}

export type ClaimTurnOutcome = { exit: RunAgentTurnResult } | { ok: ClaimTurnOk };

type VerifiedTurnExecutionPolicy = ReturnType<typeof assertTurnExecutionPolicyMatchesConfigV1>;

/** How a turn is paid for. Billing state and run admission read these same facts. */
function turnFunding(verified: VerifiedTurnExecutionPolicy) {
  const identity = turnExecutionPolicyBillingIdentity(verified.policy);
  const chargesOpenGeniCredits = verified.model.cost === "credits";
  const own = turnExecutionPolicyOwnFunding(verified.policy, {
    chargesOpenGeniCredits,
    providerKind: verified.provider.kind,
  });
  return {
    identity,
    externallyBilled: identity.externallyBilled,
    chargesOpenGeniCredits,
    countsTowardTokenCap: identity.countsTowardTokenCap,
    isByokTurn: own.isByokTurn,
    isOwnSubscriptionTurn: own.isOwnSubscriptionTurn,
  };
}

export async function claimTurnAttempt(deps: ClaimTurnDeps): Promise<ClaimTurnOutcome> {
  const {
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
  } = deps;

  const deploymentCatalogSettings = (
    await measureTurnStartupPhase(
      observability,
      {
        phase: "claim_catalog_read",
        provider: "unresolved",
        backend: "unresolved",
      },
      () => resolveCatalogSettings(db, catalogSourceSettings),
    )
  ).settings;

  const validatePendingSystemUpdateAuthority: NonNullable<
    ClaimSessionWorkForAttemptInput["validatePendingSystemUpdateAuthority"]
  > = async (tx, update) =>
    await measureTurnStartupPhase(
      observability,
      {
        phase: "claim_update_authority",
        provider: "unresolved",
        backend: "unresolved",
      },
      () =>
        validateIncidentTelemetrySystemUpdateAuthority({
          db: tx,
          settings: deploymentCatalogSettings,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          update,
        }),
    );
  // Work that continues a person's turn resolves that person's current
  // accounts again inside the claim, as their next message would.
  const resolveContinuedAccounts: NonNullable<
    ClaimSessionWorkForAttemptInput["resolveContinuedConnectionAccounts"]
  > = async (tx, { sessionId, intent, session }) =>
    await measureTurnStartupPhase(
      observability,
      {
        phase: "claim_continued_accounts",
        provider: "unresolved",
        backend: "unresolved",
      },
      () =>
        resolveContinuedConnectionAccounts({
          db: tx,
          settings: deploymentCatalogSettings,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId,
          intent,
          claimedSession: session,
        }),
    );
  const claim = await measureTurnStartupPhase(
    observability,
    {
      phase: "claim_atomic",
      provider: "unresolved",
      backend: "unresolved",
    },
    () =>
      measureClaimDatabaseScopes(observability, () =>
        claimSessionWorkForAttempt(db, input.workspaceId, {
          filesystemDiscontinuityProtocol: FILESYSTEM_DISCONTINUITY_PROTOCOL,
          agentInstructionsProtocol: AGENT_INSTRUCTIONS_PROTOCOL,
          orgAgentProtocol: ORG_AGENT_PROTOCOL,
          sessionId: input.sessionId,
          workflowId: input.workflowId,
          workflowRunId: input.workflowRunId,
          attemptId: input.attemptId,
          dispatchId,
          trigger: input.trigger,
          validatePendingSystemUpdateAuthority,
          resolveContinuedConnectionAccounts: resolveContinuedAccounts,
        }),
      ),
  );
  if (claim.action === "unclaimed") {
    control.activityStatus = "unclaimed";
    return { exit: { status: "unclaimed", reason: claim.reason } };
  }
  // A turn or session stored on a removed backend (OpenSandbox) continues on
  // this deployment's backend. Its old box is gone; the lease path restores the
  // saved /workspace into the new box.
  const turn = withCurrentSandboxBackend(settings, claim.turn);
  attempt.turnId = turn.id;
  // A compaction runs without connection accounts when they could not be
  // resolved; its request then carries fewer tools and misses the cache.
  const unresolvedAccounts =
    turn.source === "compaction" ? turn.metadata?.connectionAccountsUnresolved : undefined;
  if (unresolvedAccounts && typeof unresolvedAccounts === "object") {
    const { reason, errorName, sqlState } = unresolvedAccounts as Record<string, unknown>;
    observability.warn("Compaction turn runs without connection accounts", {
      sessionId: input.sessionId,
      turnId: turn.id,
      reason: typeof reason === "string" ? reason : "unknown",
      ...(typeof errorName === "string" ? { errorName } : {}),
      ...(typeof sqlState === "string" ? { sqlState } : {}),
    });
  }
  attempt.dispatchId = dispatchId;
  attempt.executionGeneration = turn.executionGeneration;
  attempt.providerRecoveryCount = providerRecoveryCountFromMetadata(turn.metadata);
  attempt.providerRecoveryPolicyCode =
    typeof turn.metadata.providerRecoveryReason === "string"
      ? turn.metadata.providerRecoveryReason
      : undefined;
  attempt.providerRecoveryObservation = readProviderRecoveryObservation(turn.metadata ?? {});
  attempt.providerRecoveryStartedAt = readProviderRecoveryStartedAt(turn.metadata);
  attempt.dependencyWaitStartedAt = dependencyWaitStartedAt(turn.metadata ?? {});
  attempt.triggerEventId = turn.triggerEventId;
  attempt.subscriptionLeaseBusy = readSubscriptionLeaseBusyChain(turn.metadata);
  attempt.sandboxCapacityWait = sandboxCapacityWaitFromMetadata(turn.metadata) ?? undefined;
  attempt.subscriptionCapacityRelease =
    subscriptionCapacityReleaseFromMetadata(turn.metadata) ?? undefined;
  // The durable attempt UUID is stable for a Temporal retry of this activity
  // input and freshly generated for worker-death redispatch/continue-as-new.
  // Keep dispatchId separate: it remains the Temporal activity identity used
  // by attempt fencing, audit, and observability.
  leases.codex.holderId = codexCredentialLeaseHolderId(input, turn.id);
  attempt.redispatchesAtDispatch = Number(
    (turn.metadata as { workerDeathRedispatches?: number } | null)?.workerDeathRedispatches ?? 0,
  );
  const claimedPolicy = readTurnExecutionPolicyV1(turn.metadata);
  if (
    claimedPolicy.kind === "valid" &&
    turnExecutionPolicyBillingIdentity(claimedPolicy.policy).codexSubscription &&
    !settings.subscriptionCrossProviderFailoverEnabled &&
    turn.source !== "compaction"
  ) {
    deps.startCodexEntitlementPreparation?.(turn);
  }
  // Establish durable attempt ownership before any later read can fail.
  // Therefore every failure with no turnId came from the one atomic claim
  // transaction and can be classified without conflating ordinary runtime
  // or transport failures with admission failures.
  let installedApiIntegrations: readonly ApiIntegrationRuntime[] = [];
  const capabilityServerCategories = new Map<string, string>();
  const credentialSubjectId = credentialSubjectIdForTurnInitiator(turn);
  const fileAuthoritySubjectId = turn.initiatingHumanSubjectId ?? null;
  // The core Apps designation is rechecked by the database on every request.
  // The organization is known here, so it is not read again.
  const codexAppsDesignationRead = deploymentCatalogSettings.codexConnectedAppsEnabled
    ? resolveCodexAppsDesignationForRun(db, input.workspaceId, { accountId: input.accountId })
    : Promise.resolve(null);
  void codexAppsDesignationRead.catch(() => undefined);
  // Independent root-pool scopes, only after durable claim ownership. A valid
  // accepted policy needs no mutable session/catalog input, but still passes
  // the exact live attempt fence. Legacy policy installation stays below.
  // Join every scope before failure handling so no policy operation outlives
  // preparation. No transaction-local RLS scopes overlap on one connection.
  // Two reads depend on one of these only, so each starts when its input
  // resolves: provider credentials on the capability settings, and the
  // human-input and intervention resumes on the trigger. Each failure is
  // still raised at its original position below, after every earlier one.
  let sessionReadFailed = false;
  const sessionRead = measureTurnStartupPhase(
    observability,
    {
      phase: "claim_session_read",
      provider: "unresolved",
      backend: turn.sandboxBackend,
    },
    () => requireSession(db, input.workspaceId, input.sessionId),
  );
  void sessionRead.catch(() => {
    sessionReadFailed = true;
  });
  const capabilitiesRead = measureTurnStartupPhase(
    observability,
    {
      phase: "claim_capability_settings",
      provider: "unresolved",
      backend: turn.sandboxBackend,
    },
    () =>
      settingsWithEnabledCapabilityMcpServers(db, input.workspaceId, deploymentCatalogSettings, {
        accountId: input.accountId,
        ...(credentialSubjectId
          ? { subjectId: credentialSubjectId }
          : {
              personalConnectionDelegations: turn.personalConnectionDelegations,
            }),
        onResolvedApiIntegrations: (integrations) => {
          installedApiIntegrations = integrations;
        },
        onResolvedCapabilityServers: (servers) => {
          for (const server of servers)
            if (server.category) capabilityServerCategories.set(server.id, server.category);
        },
        codexApps: codexAppsDesignationRead,
      }),
  );
  // The provider catalog's database inputs depend on no capability setting,
  // so they load alongside the capability settings and join with the other
  // reads below. The overlay still applies to the capability settings, and
  // reads its inputs again when the settings it derives would read different
  // ones.
  // A turn parked on exhausted API credits rechecks the exhausted keys.
  const recheckExhaustedAnthropicKeys = readCodexCapacityRecovery(turn.metadata).apiKeyRecheck;
  const providerInputsRead = loadModelProviderExecutionInputs(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    claudeSubscriptionEnabled: deploymentCatalogSettings.claudeSubscriptionEnabled,
    loadOrganizationCredentials: environmentsEncryptionKeyBytes(deploymentCatalogSettings) !== null,
    ...(recheckExhaustedAnthropicKeys ? { recheckExhaustedAnthropicKeys: true } : {}),
  });
  void providerInputsRead.catch(() => undefined);
  const providerRead = capabilitiesRead.then((mcpSettings) => {
    // The claim already fails with the session error; skip the credentials.
    if (sessionReadFailed) return null;
    // Read the active-credential flag once for the runtime capability overlay.
    // Accepted billing/provider identity comes from the turn policy below,
    // never from this mutable health snapshot.
    // Shared-core placement decides accepted-turn availability; the catalog
    // overlay is installed for every turn model.
    return measureTurnStartupPhase(
      observability,
      { phase: "claim_provider_settings", provider: "unresolved", backend: turn.sandboxBackend },
      () =>
        settingsWithModelProviderCredentials(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          settings: mcpSettings,
          productModelId:
            claimedPolicy.kind === "valid" ? claimedPolicy.policy.productModelId : turn.model,
          codexSubscriptionActive: mcpSettings.codexSubscriptionEnabled,
          preparedInputs: providerInputsRead,
          ...(recheckExhaustedAnthropicKeys ? { recheckExhaustedAnthropicKeys: true } : {}),
        }),
    );
  });
  const policyRead =
    claimedPolicy.kind === "valid"
      ? installOrReadTurnExecutionPolicyForAttempt(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
          executionGeneration: turn.executionGeneration,
          attemptId: input.attemptId,
          policyForAbsent: claimedPolicy.policy,
        })
      : Promise.resolve(null);
  const acceptedPolicyExpectation = {
    modelId: turn.model,
    reasoningEffort: turn.reasoningEffort,
    latencyMode: turn.latencyMode,
  };
  const acceptedTurnSettings = (base: Settings, policy: TurnExecutionPolicyV1): Settings => ({
    ...settingsForAcceptedSubscriptionTurn(base, policy, acceptedPolicyExpectation),
    // The durable same-turn recovery lane owns provider retries. Hidden SDK
    // retries multiply that budget and keep the UI looking active during
    // backoff. Apply before configuring/resolving clients so main, compaction
    // and title requests all share this policy; standalone runtime consumers
    // keep theirs.
    openaiMaxRetries: 0,
  });
  const checkRunAllowed = (runSettings: Settings, verified: VerifiedTurnExecutionPolicy) => {
    const funding = turnFunding(verified);
    return ensureRunAllowed(
      runSettings,
      db,
      input.accountId,
      input.workspaceId,
      funding.externallyBilled,
      entitlements,
      funding.chargesOpenGeniCredits,
      funding.countsTowardTokenCap,
      turn.initiatingHumanSubjectId,
      verified.policy.productModelId,
      input.sessionId,
      turn.billingOrigin,
      funding.isByokTurn,
      funding.isOwnSubscriptionTurn,
    );
  };
  const triggerRead = getSessionEvent(db, input.workspaceId, turn.triggerEventId);
  // Run admission (task usage limit, funding, allowance, static limits) needs
  // the accepted policy and the provider settings, not the session. With the
  // policy frozen at acceptance it starts once those and the trigger are read,
  // alongside the session read, and the reads join below waits for it, so it
  // never outlives a failed claim. Its outcome is raised at its usual place,
  // and only when that place resolves these very settings and policy objects;
  // otherwise (a legacy policy install, a failure while deriving them) the
  // check runs there as before. A serving revision re-derives both, so with
  // failover on admission keeps its usual place.
  const earlyRunAdmission =
    claimedPolicy.kind === "valid"
      ? Promise.all([providerRead, policyRead, triggerRead]).then(
          async ([providerSettings, policy, trigger]) => {
            if (!providerSettings || !policy?.accepted || !trigger) return null;
            if (providerSettings.subscriptionCrossProviderFailoverEnabled) return null;
            const accepted = acceptedTurnSettings(providerSettings, policy.policy);
            const verified = assertTurnExecutionPolicyMatchesConfigV1(
              accepted,
              policy.policy,
              acceptedPolicyExpectation,
            );
            const allowed = await checkRunAllowed(accepted, verified).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            );
            return { providerSettings, policy, settings: accepted, verified, allowed };
          },
        )
      : Promise.resolve(null);
  void earlyRunAdmission.catch(() => undefined);
  const resumeReads = triggerRead.then(async (event) => {
    if (!event) return null;
    const humanInputResume = await getHumanInputResumeForEvent(
      db,
      input.workspaceId,
      input.sessionId,
      event,
    );
    const interactionInterventionResume = await getInteractionInterventionResumeForEvent(
      db,
      input.workspaceId,
      input.sessionId,
      event,
    );
    return { humanInputResume, interactionInterventionResume };
  });
  // The capability settings reach the claim only through provider settings.
  const [loadedSession, , preparedPolicy, trigger, providerSettingsRead, resumeRead, earlyRead] =
    await Promise.allSettled([
      sessionRead,
      capabilitiesRead,
      policyRead,
      triggerRead,
      providerRead,
      resumeReads,
      // A stop or shutdown stops waiting for it, as at its usual place.
      waitForTurnOperation(earlyRunAdmission, cancellationSignal, undefined),
      providerInputsRead,
    ]).then(([session, capabilities, policy, triggerEvent, provider, resumes, early]) => {
      if (session.status === "rejected") throw session.reason;
      if (capabilities.status === "rejected") throw capabilities.reason;
      if (policy.status === "rejected") throw policy.reason;
      if (triggerEvent.status === "rejected") throw triggerEvent.reason;
      return [
        session.value,
        capabilities.value,
        policy.value,
        triggerEvent.value,
        provider,
        resumes,
        early,
      ] as const;
    });
  let session = withCurrentSandboxBackend(settings, loadedSession);
  if (providerSettingsRead.status === "rejected") throw providerSettingsRead.reason;
  // Started once the capability settings resolved and the session read had
  // not failed; both succeeded to reach here.
  let capabilitySettings = providerSettingsRead.value!;
  // Reuse the exact core designation already resolved above.
  const codexAppsDesignation = capabilitySettings.codexConnectedAppsEnabled
    ? await codexAppsDesignationRead
    : null;
  const codexAppsCoreConnectionId =
    codexAppsDesignation?.source === "core" ? codexAppsDesignation.connectionId : null;
  const candidatePolicy =
    claimedPolicy.kind === "valid"
      ? claimedPolicy.policy
      : resolveTurnExecutionPolicyV1(capabilitySettings, legacyTurnExecutionPolicyInput(turn));
  // This context is frozen by the accepted-turn writer from the exact source
  // turn. Its reserved restriction field cannot come from public service JSON.
  const credentialRestriction =
    claimedPolicy.kind === "absent"
      ? turn.initiatorContext?.credentialRestriction === "developer_setup"
        ? "developer_setup"
        : turnCredentialRestriction(candidatePolicy, session.metadata)
      : undefined;
  const policyForAbsent = credentialRestriction
    ? { ...candidatePolicy, credentialRestriction }
    : candidatePolicy;
  const installedPolicy =
    preparedPolicy ??
    (await installOrReadTurnExecutionPolicyForAttempt(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: attempt.turnId,
      executionGeneration: attempt.executionGeneration,
      attemptId: input.attemptId,
      policyForAbsent,
    }));
  if (!installedPolicy.accepted) {
    throw new TurnAttemptFencedError(`turn execution policy was fenced: ${installedPolicy.reason}`);
  }
  // A Codex remote_v2 chat may switch to any other model. This turn runs with
  // portable compaction. Codex's opaque checkpoint is unreadable elsewhere, so
  // when one is active the forced pre-turn compaction requested here rebuilds
  // a portable summary from the stored transcript before the first model call
  // and switches the stored session mode with it.
  let storedCompactionMode = session.codexCompactionMode;
  if (sessionNeedsPortableModelSwitch(session, installedPolicy.policy.productModelId)) {
    const converted = await convertSessionToPortableCompactionForModelSwitch(
      db,
      input.workspaceId,
      input.sessionId,
      {
        turnId: attempt.turnId,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      },
    );
    if (converted === "fenced") {
      throw new TurnAttemptFencedError("turn attempt was fenced while switching compaction mode");
    }
    if (converted) storedCompactionMode = converted.codexCompactionMode;
    session = {
      ...session,
      codexCompactionMode: "portable",
      ...(converted ? { compactRequested: converted.compactRequested } : {}),
    };
  }
  // The early admission applies only to the exact objects derived here: the
  // same pure derivation from the same settings and policy.
  const earlyAdmission =
    earlyRead.status === "fulfilled" &&
    earlyRead.value?.policy === installedPolicy &&
    earlyRead.value.providerSettings === capabilitySettings
      ? earlyRead.value
      : null;
  capabilitySettings =
    earlyAdmission?.settings ?? acceptedTurnSettings(capabilitySettings, installedPolicy.policy);
  const verifiedAcceptedPolicy =
    earlyAdmission?.verified ??
    assertTurnExecutionPolicyMatchesConfigV1(
      capabilitySettings,
      installedPolicy.policy,
      acceptedPolicyExpectation,
    );
  const servingAttempt = await claimServingAttempt({
    db,
    settings: capabilitySettings,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    attemptId: input.attemptId,
    executionGeneration: attempt.executionGeneration,
    compactionMode: storedCompactionMode,
    source: turn.source,
    acceptedPolicy: installedPolicy.policy,
    providerIds: servingTurnProviders().map((provider) => provider.id),
  });
  const verifiedExecutionPolicy = servingAttempt?.revision
    ? assertTurnServingPolicyMatchesConfigV1(
        capabilitySettings,
        servingAttempt.revision,
        installedPolicy.policy,
      )
    : verifiedAcceptedPolicy;
  const turnExecutionPolicy = verifiedExecutionPolicy.policy;
  if (servingAttempt?.revision)
    capabilitySettings = settingsForAcceptedSubscriptionTurn(
      capabilitySettings,
      turnExecutionPolicy,
      {
        modelId: turnExecutionPolicy.productModelId,
        reasoningEffort: turnExecutionPolicy.reasoningEffort,
        latencyMode: turnExecutionPolicy.latencyMode,
      },
    );
  runtime.configure(capabilitySettings);
  attempt.modelMetricRoute = {
    provider: turnExecutionPolicy.providerId,
    model: turnExecutionPolicy.productModelId,
  };
  attempt.modelRoutePresentation = {
    model: installedPolicy.policy.productModelId,
    modelLabel: verifiedAcceptedPolicy.model.label,
    providerLabel: verifiedAcceptedPolicy.model.providerLabel,
  };
  const funding = turnFunding(verifiedExecutionPolicy);
  const billingIdentity = funding.identity;
  billingState.isExternallyBilledTurn = funding.externallyBilled;
  billingState.chargesOpenGeniCredits = funding.chargesOpenGeniCredits;
  billingState.countsTowardTokenCap = funding.countsTowardTokenCap;
  billingState.billingOrigin = turn.billingOrigin;
  // The person's own API key pays the platform fee; their own subscription
  // pays none and needs a paid plan instead.
  billingState.isByokTurn = funding.isByokTurn;
  billingState.isOwnSubscriptionTurn = funding.isOwnSubscriptionTurn;
  billingState.isCodexTurn = billingIdentity.codexSubscription;
  billingState.isXaiTurn = billingIdentity.xaiSubscription;
  billingState.isAntigravityTurn =
    verifiedExecutionPolicy.provider.kind === "antigravity-subscription";
  billingState.isClaudeTurn =
    verifiedExecutionPolicy.provider.kind === "claude-subscription-workspace" ||
    verifiedExecutionPolicy.provider.kind === "claude-subscription-organization" ||
    verifiedExecutionPolicy.provider.kind === "claude-subscription";
  if (!trigger) {
    throw new Error(`Trigger event not found: ${attempt.triggerEventId}`);
  }
  if (trigger.type === "user.message") linkCurrentSpanToAdmission(trigger.id);
  if (resumeRead.status === "rejected") throw resumeRead.reason;
  const { humanInputResume, interactionInterventionResume } = resumeRead.value!;
  attempt.triggerType = trigger.type;
  const attachPendingUpdatesAfterOpenSuffix = async (): Promise<boolean> => {
    const attached = await claimSessionWorkForAttempt(db, input.workspaceId, {
      filesystemDiscontinuityProtocol: FILESYSTEM_DISCONTINUITY_PROTOCOL,
      agentInstructionsProtocol: AGENT_INSTRUCTIONS_PROTOCOL,
      orgAgentProtocol: ORG_AGENT_PROTOCOL,
      sessionId: input.sessionId,
      workflowId: input.workflowId,
      workflowRunId: input.workflowRunId,
      attemptId: input.attemptId,
      dispatchId,
      trigger: input.trigger,
      validatePendingSystemUpdateAuthority,
      resolveContinuedConnectionAccounts: resolveContinuedAccounts,
      attachPendingUpdatesToRunningAttempt: true,
    });
    for (const refused of attached.action === "claimed" ? (attached.refusedUpdates ?? []) : [])
      recordRefusedUpdate(observability, input, refused);
    return attached.action === "claimed" && attached.turn.id === turn.id;
  };
  turnLifecycleMetricsFor(observability).start({ attemptId: input.attemptId });
  // §7.5 P3 — pass the accepted billing attribution (externally funded turns
  // bypass Opengeni credit/token gates)
  // AND the optional host `entitlements` port (when bound, its admitRun replaces
  // the local credit read). Unset port → today's local-ledger path.
  const runAdmission = (): Promise<number | undefined> => {
    if (
      earlyAdmission &&
      earlyAdmission.settings === capabilitySettings &&
      earlyAdmission.verified === verifiedExecutionPolicy
    )
      return earlyAdmission.allowed.ok
        ? Promise.resolve(earlyAdmission.allowed.value)
        : Promise.reject(earlyAdmission.allowed.error);
    // A stop during the early admission ends the claim here, where this wait
    // would have ended it.
    if (earlyRead.status === "rejected" && earlyRead.reason instanceof TurnOperationCancelledError)
      return Promise.reject(earlyRead.reason);
    return checkRunAllowed(capabilitySettings, verifiedExecutionPolicy);
  };
  let allowanceRefusal: AllowanceRefusal | null = null;
  let sessionUsageLimitRefusal: SessionUsageLimitReachedRefusal | null = null;
  let creditsRefusal: string | null = null;
  let sessionUsageCustodyWait = false;
  try {
    await waitForTurnOperation(runAdmission(), cancellationSignal, undefined);
  } catch (error) {
    if (error instanceof SessionUsageLimitReachedError) {
      sessionUsageLimitRefusal = error.refusal;
      recordSessionUsageLimitEvent(observability, "claim", "reached");
    } else if (error instanceof AllowanceExhaustedError) {
      allowanceRefusal = error.refusal;
    } else if (
      (error instanceof TurnAdmissionRefusedError && error.stopsAsBudgetLimit) ||
      error instanceof HostEntitlementDeniedError
    ) {
      creditsRefusal = error.message;
    } else if (sessionUsageCustodyPending(error)) {
      // An earlier single call's receipt is still owed: wait, not a failure.
      sessionUsageCustodyWait = true;
      recordSessionUsageLimitEvent(observability, "claim", "unavailable");
    } else {
      throw error;
    }
  }
  // Setup (variableSet load, MCP connects, sandbox restore) does not
  // stream and so never observes cancellation on its own; these explicit
  // checks let a graceful shutdown checkpoint the turn before the worker is
  // force-killed instead of riding the setup to a heartbeat timeout.
  const throwIfWorkerShuttingDown = () => {
    const reason = activityContext?.cancellationSignal.reason;
    if (isWorkerShutdownCancellation(reason)) {
      throw reason;
    }
  };
  const throwIfTurnCancelled = () => throwIfTurnOperationCancelled(cancellationSignal);
  // ONE shared details object for every heartbeat this activity sends (each
  // site spreads it + its own phase), so cross-site fields — the op-stream
  // settled roster in particular — survive last-write-wins instead of being
  // clobbered by whichever site heartbeated most recently.
  // runClaimedTurn owns the heartbeat timer from the activity's start; this
  // keeps its details object and only says the claim is done. A claim
  // abandoned at shutdown can return after cleanup took the details over.
  const heartbeatDetails: TurnHeartbeatDetails = Object.assign(
    eventing.heartbeatDetails ?? { opAcks: {} },
    { sessionId: input.sessionId, turnId: attempt.turnId },
  );
  if (heartbeatDetails.finalizationStage === undefined) heartbeatDetails.phase = "running";
  eventing.heartbeatDetails = heartbeatDetails;
  const opJournal = makeTurnOpJournal(activityContext, heartbeatDetails);
  let producerSeq = 0;
  // One producer per scheduled turn attempt, not per turn. A turn can run
  // again after Pause/Steer/recovery, and each attempt restarts producerSeq at
  // 1. `attemptId` is stable across a genuine Temporal activity retry and
  // unique across workflow runs; `activityId` is not, because Temporal resets
  // it after continue-as-new or a new workflow execution.
  const producerId = turnAttemptProducerId(input, attempt.turnId);
  // Fold the same durable attempt identity into positional usage source keys.
  // A retry dedupes; a re-dispatch cannot collide with the prior attempt.
  const modelUsageDispatchId = input.attemptId;
  const claimedModelUsageSourceKeys = new Set<string>();
  const emittedModelUsageSourceKeys = new Set<string>();
  const recordCanonicalStartupMilestones = (
    receipts: CanonicalTurnStartupMilestoneReceipt[],
    origin?: FailureOrigin,
  ): void => {
    for (const receipt of receipts) {
      recordTurnStartupMilestone(observability, {
        milestone: receipt.milestone,
        provider: turnExecutionPolicy.providerId,
        backend: sandboxState.startupMilestoneBackend ?? turn.sandboxBackend,
        outcome: receipt.outcome,
        ...(origin ? { failureOrigin: origin } : {}),
        durationSeconds: receipt.durationMs / 1_000,
        // The receipt is returned right after the checkpoint commits, so this
        // attempt's own monotonic clock measures claim, preparation and (for
        // first_byte) provider latency, without queue, capacity or recovery waits.
        sinceAttemptStartSeconds: (performance.now() - activityStarted) / 1_000,
      });
    }
  };
  const append: TurnEventPublisher = async (events, _immediate = false, mutate, project) => {
    const inputs = events.map((event) => ({
      ...event,
      payload: event.payload,
      turnId: attempt.turnId!,
      producerId,
      producerSeq: ++producerSeq,
    }));
    const appended = await appendAndPublishTurnEventsFenced(
      db,
      bus,
      input.workspaceId,
      input.sessionId,
      attempt.turnId!,
      attempt.executionGeneration,
      input.attemptId,
      inputs,
      {
        onAppend: ({ durationSeconds }) =>
          recordSessionEventAppendLatency(observability, {
            durationSeconds,
          }),
        onAppendPhase: (observation) => recordSessionEventAppendPhase(observability, observation),
        onPublish: ({ durationSeconds }) =>
          recordSessionEventPublishLatency(observability, {
            durationSeconds,
          }),
      },
      mutate || project
        ? {
            rowProjection: "event",
            mutate: mutate ?? (async () => true),
            ...(project ? { project } : {}),
          }
        : undefined,
    );
    if (inputs.length > 0 && !appended.accepted) {
      throw new TurnAttemptFencedError("turn execution generation was fenced");
    }
    recordCanonicalStartupMilestones(appended.canonicalStartupMilestones);
    if (inputs.length > 0) {
      turnLifecycleMetricsFor(observability).progress({ attemptId: input.attemptId });
    }
    if (!eventing.heartbeatsReleased) {
      activityContext?.heartbeat({
        ...heartbeatDetails,
        phase: "events_published",
        producerSeq,
      });
    }
    // The durable append and fan-out above already yielded to I/O. Returning
    // their acknowledgement needs no additional event-loop timer.
    return appended;
  };
  // Progress receipts go out in the background; awaited appends and the
  // settlement start after the receipts issued before them.
  const publisher = createTurnEventPublisher(append);
  eventing.publish = publisher.publish;
  eventing.publishInBackground = publisher.publishInBackground;
  eventing.backgroundEventsSettled = publisher.backgroundSettled;
  const settle = async (
    inputSettlement: TurnSettleInput & { requirePendingSteer?: boolean },
  ): Promise<boolean | "pending_steer_withdrawn"> => {
    const compactionRequestFailure = inputSettlement.consumeRequestedCompactionFailure
      ? {
          reason: "summarization_failed" as const,
          producerId,
          producerSeq: ++producerSeq,
        }
      : undefined;
    const dropProactiveCompactionRequest = inputSettlement.dropProactiveCompactionRequest
      ? { producerId, producerSeq: ++producerSeq }
      : undefined;
    // A failed turn records who its failure belongs to on its `turn.failed`
    // payload (per-turn failure analytics); settlement adds its `recoveryHint`.
    // The terminal turn metric keeps this same value once the settlement wins.
    const origin = settlingTurnFailureOrigin(
      control,
      turnExecutionPolicy.billing,
      inputSettlement.turnStatus,
      inputSettlement.events,
    );
    const settledFailureOrigin = inputSettlement.turnStatus === "failed" ? origin : null;
    const inputs = inputSettlement.events.map((event) => ({
      ...event,
      payload:
        settledFailureOrigin &&
        event.type === "turn.failed" &&
        event.payload !== null &&
        typeof event.payload === "object"
          ? { ...(event.payload as object), failureOrigin: settledFailureOrigin }
          : event.payload,
      turnId: attempt.turnId!,
      producerId,
      producerSeq: ++producerSeq,
    }));
    const runState = inputSettlement.runState
      ? {
          ...inputSettlement.runState,
          serializedRunState: media.compactMediaRunState(
            inputSettlement.runState.serializedRunState,
          ),
        }
      : undefined;
    const result = await applySessionTurnSettlement(
      db,
      input.workspaceId,
      {
        sessionId: input.sessionId,
        turnId: attempt.turnId!,
        triggerEventId: attempt.triggerEventId!,
        attemptId: input.attemptId,
        turnStatus: inputSettlement.turnStatus,
        sessionStatus: inputSettlement.sessionStatus,
        activeTurnId: inputSettlement.activeTurnId,
        ...(inputSettlement.suppressGoalContinuation !== undefined
          ? { suppressGoalContinuation: inputSettlement.suppressGoalContinuation }
          : {}),
        ...(inputSettlement.allowanceGoalPause
          ? { allowanceGoalPause: inputSettlement.allowanceGoalPause }
          : {}),
        events: inputs,
        ...(runState ? { runState } : {}),
        ...(compactionRequestFailure ? { compactionRequestFailure } : {}),
        ...(dropProactiveCompactionRequest ? { dropProactiveCompactionRequest } : {}),
        ...(inputSettlement.notStartedToolCallIds?.length
          ? { notStartedToolCallIds: inputSettlement.notStartedToolCallIds }
          : {}),
        ...(inputSettlement.requirePendingSteer ? { requirePendingSteer: true } : {}),
        ...(inputSettlement.inputWaitReply
          ? { inputWaitReply: inputSettlement.inputWaitReply }
          : {}),
      },
      {
        onTiming: (timing) => {
          if (timing.totalMs < SLOW_TURN_SETTLEMENT_MS) return;
          observability.warn("slow turn settlement", {
            sessionId: input.sessionId,
            turnId: attempt.turnId,
            attemptId: input.attemptId,
            turnStatus: inputSettlement.turnStatus,
            ...timing,
          });
        },
      },
    );
    if (result.action === "pending_steer_withdrawn") return "pending_steer_withdrawn";
    if (result.action === "stale") {
      // The terminal write can lose to a control transaction before the
      // workflow delivers Temporal cancellation. That control may settle
      // the already-closed attempt as rejected_stale, so returning without
      // this flag would strand its replacement behind quiesced_at forever.
      // Enter the same hard tool-fence/receipt path as an explicit
      // TurnAttemptFencedError. If ownership was lost for an unrelated
      // reason, allowUninterrupted makes the receipt transaction a no-op.
      acknowledgeLostAttemptOwnership();
      control.activityStatus = "cancelled";
      control.turnMetricOutcome = "cancelled";
      return false;
    }
    recordSettledTurnFailureOrigin(control, origin);
    recordCanonicalStartupMilestones(result.canonicalStartupMilestones, origin);
    turnLifecycleMetricsFor(observability).progress({ attemptId: input.attemptId });
    await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, result.events);
    if (inputSettlement.turnStatus === "requires_action") {
      // The settlement transaction committed the parent's child_requires_action
      // outbox row (when this session has a parent and notices are enabled).
      // Deliver it right away; the reaper covers a crash between the two.
      await deliverChildRequiresActionToParent(
        { db, bus, settings, observability, wakeSessionWorkflow },
        input.workspaceId,
        input.sessionId,
        { turnId: attempt.turnId!, turnGeneration: attempt.executionGeneration },
      );
    }
    if (!eventing.heartbeatsReleased) {
      activityContext?.heartbeat({
        ...heartbeatDetails,
        phase: "events_published",
        producerSeq,
      });
    }
    return true;
  };
  // The settlement's events follow the progress receipts issued before it.
  eventing.settle = ((inputSettlement: Parameters<typeof settle>[0]) =>
    publisher.run(() => settle(inputSettlement))) as TurnSettleFn;
  activityContext?.heartbeat({
    ...heartbeatDetails,
    phase: "turn_started",
  });

  // A shutdown that landed during claim/billing setup stops before the turn
  // visibly starts: nothing ran yet, so the same inference starts cleanly
  // on a healthy worker.
  throwIfWorkerShuttingDown();
  throwIfTurnCancelled();
  recordTurnStartupPhase(observability, {
    phase: "claim_and_policy",
    executionCorrelationId: turnExecutionTelemetryKey(
      input.workspaceId,
      input.sessionId,
      input.attemptId,
    ),
    provider: turnExecutionPolicy.providerId,
    backend: turn.sandboxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - activityStarted) / 1_000,
  });
  const turnStartSettlementStartedAt = performance.now();
  // A recovered turn whose answer is already committed settles with it. The
  // interrupted attempt committed the reply (conversation history and the
  // shown `agent.message.completed`) and lost the turn before it settled (a
  // Pause, a lost lease, a worker death, a database restart). Running the
  // model again from that history would answer the person a second time.
  // A turn whose answer did not commit, or that has newer input, runs again.
  const committedAnswer =
    turn.executionGeneration > 1 &&
    turn.source !== "compaction" &&
    !humanInputResume &&
    !interactionInterventionResume
      ? await readCommittedTurnFinalAnswer(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: attempt.turnId!,
        })
      : null;
  if (committedAnswer !== null) {
    if (
      !(await eventing.settle({
        events: [
          { type: "turn.completed", payload: { output: committedAnswer } },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return { exit: claimedResult({ status: "cancelled" }) };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    await recordUsageEvent(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      eventType: "agent_run.completed",
      quantity: 1,
      unit: "run",
      sourceResourceType: "session_turn",
      sourceResourceId: attempt.turnId!,
      sessionId: input.sessionId,
      turnId: attempt.turnId!,
      turnAttemptId: input.attemptId,
      idempotencyKey: `usage:agent_run.completed:${attempt.turnId!}`,
    });
    return { exit: claimedResult({ status: "idle" }) };
  }
  if (sessionUsageLimitRefusal) {
    // The task's usage limit is reached before any provider or sandbox work:
    // a typed non-failure stop that leaves the session usable and pauses an
    // active goal with its own reason (never credits or a monthly budget).
    if (
      !(await eventing.settle({
        events: sessionUsageLimitStopEvents(sessionUsageLimitRefusal),
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        allowanceGoalPause: {
          rationale: sessionUsageLimitRefusal.message,
          reason: "session_usage_limit",
        },
      }))
    ) {
      return { exit: claimedResult({ status: "cancelled" }) };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }
  if (allowanceRefusal) {
    // Claim has frozen the exact human, but no provider or sandbox has started.
    // Use the same terminal valve as a post-response stop, retaining a usable
    // session and a visible typed refusal instead of manufacturing a failure.
    if (
      !(await eventing.settle({
        events: [
          { type: "usage.exhausted", payload: allowanceRefusal },
          {
            type: "turn.completed",
            payload: {
              output: "",
              segmentLimit: "budget_exhausted",
              ...allowanceRefusal,
            },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
        allowanceGoalPause: { rationale: allowanceRefusal.message },
      }))
    ) {
      return { exit: claimedResult({ status: "cancelled" }) };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }
  if (creditsRefusal) {
    // Out of credits before any provider or sandbox work: the same stop as
    // running out between model calls. The session stays usable (a failed
    // session would end a parent's work and hide the credits notice), and an
    // active goal pauses for limits at the next continuation evaluation.
    if (
      !(await eventing.settle({
        events: [
          {
            type: "turn.completed",
            payload: { output: "", segmentLimit: "budget_exhausted", detail: creditsRefusal },
          },
          { type: "session.status.changed", payload: { status: "idle" } },
        ],
        turnStatus: "completed",
        sessionStatus: "idle",
        activeTurnId: null,
      }))
    ) {
      return { exit: claimedResult({ status: "cancelled" }) };
    }
    control.turnMetricOutcome = "completed";
    control.activityStatus = "idle";
    return { exit: claimedResult({ status: "idle" }) };
  }
  if (sessionUsageCustodyWait) {
    // Nothing has run in this attempt. Park the same turn as recovering so
    // its replacement attempt re-checks admission after a bounded delay; the
    // turn, its history and an active goal are unchanged, and no request
    // was sent, so nothing can be replayed.
    const recovery = await requestSessionTurnRecovery(db, input.workspaceId, {
      sessionId: input.sessionId,
      turnId: attempt.turnId!,
      triggerEventId: attempt.triggerEventId!,
      attemptId: input.attemptId,
      reason: SESSION_USAGE_CUSTODY_PENDING,
      retryAfterMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
      detail: {
        code: SESSION_USAGE_CUSTODY_PENDING,
        retryable: true,
        continueDelayMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
      },
    });
    if (recovery.action !== "recovering") {
      return { exit: claimedResult({ status: "cancelled" }) };
    }
    await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, recovery.events);
    control.turnMetricOutcome = "recovering";
    control.turnRecoveryCause = "control";
    control.activityStatus = "recovering";
    return {
      exit: claimedResult({
        status: "recovering",
        continueDelayMs: SESSION_USAGE_CUSTODY_RECHECK_MS,
      }),
    };
  }
  if (
    !(await eventing.settle({
      events: [
        { type: "session.status.changed", payload: { status: "running" } },
        {
          type: "turn.started",
          payload: { triggerEventId: attempt.triggerEventId },
        },
      ],
      turnStatus: "running",
      sessionStatus: "running",
      activeTurnId: attempt.turnId,
    }))
  ) {
    return { exit: claimedResult({ status: "cancelled" }) };
  }
  recordTurnStartupPhase(observability, {
    phase: "turn_start_settlement",
    provider: turnExecutionPolicy.providerId,
    backend: turn.sandboxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - turnStartSettlementStartedAt) / 1_000,
    count: 2,
  });
  eventing.turnStartedPublished = true;

  return {
    ok: {
      turn,
      session: sessionForAttempt(
        session,
        Boolean(humanInputResume || interactionInterventionResume),
      ),
      installedApiIntegrations,
      capabilityServerCategories,
      credentialSubjectId,
      fileAuthoritySubjectId,
      capabilitySettings,
      codexAppsCoreConnectionId,
      turnExecutionPolicy,
      portableModelSwitchPending:
        storedCompactionMode === "remote_v2" && session.codexCompactionMode === "portable",
      ...(servingAttempt ? { servingAttempt } : {}),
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
    },
  };
}
