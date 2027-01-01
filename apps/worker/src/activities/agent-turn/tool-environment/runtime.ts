import {
  type Settings,
  allowedFirstPartyMcpToolsForSession,
  resolveSessionFirstPartyMcpTools,
  retainedImageWorkspaceQuotaBytes,
  sessionArchiveMaxIdleDays,
} from "@opengeni/config";
import {
  AGENT_SETUP_METADATA_KEY,
  type AgentLearningDefaults,
  type RecordingMediaToolName,
  type ResourceRef,
  TOOL_RESULT_READ_TOOL_NAME,
  type ToolAuthNeededPayload,
  bundledSkillSelectionForAgentConfig,
  connectionCardNotice,
  messageDictationIds,
  resolveAgentToolFamilies,
  sessionSlackAgent,
  toolResultReaderInEveryRequest,
} from "@opengeni/contracts";
import {
  addSessionLink,
  agentSetupCanUseRuleSets,
  agentToolPermissionSetsForEnforcement,
  buildApiIntegrationMcpServers,
  connectedCommandOutputLook,
  connectionNeedsReauthNoticeKey,
  createWebSearchBilling,
  listConnectionsNeedingReconnect,
  loadWorkspaceModelSelectionInput,
  mcpAccountsNeedingReconnect,
  nangoBackendsFor,
  postConnectionNeedsReauthNotice,
  resolveCatalogSettings,
  resolveWorkspaceModelSelection,
  scheduledTurnFirstPartyMcpTools,
  scheduledTurnMcpServerIds,
  serviceConnectionCredentialReferences,
  sessionListsDecisionCards,
  withFrozenPersonalConnectionDelegations,
} from "@opengeni/core";
import {
  beginConnectorActionExecution,
  beginConnectorActionWait,
  buildSlackApiRateLimiter,
  completeConnectorActionExecution,
  finishConnectorActionWait,
  listApprovedConnectorActionWaits,
  openConnectorActionWait,
  authorizeExternalLinkTurnSnapshot,
  getSessionCanUseChain,
  getSessionChainRoot,
  getSessionRepositoryMembershipForAuthority,
  getSessionTitleOperation,
  getSessionTurnForAttempt,
  namedSubjectHasLiveWorkspaceAuthority,
  persistAttemptToolCatalog,
  prepareConnectorActionApproval,
  readApprovedConnectorActionEdits,
  previewConnectorActionApproval,
  readPreparedBotMessage,
  type PrivateSubjectId,
  readRecordingMediaIndex,
  recordNangoUsageEvent,
  recordUsageEvent,
  resolveAttemptConnectorToolDecision,
  retryDatabaseConnectionLoss,
  resolveInitiatingHuman,
  getSessionAccessDefault,
  resolveSessionAppActionAuthority,
  workspaceAccessCheckHolds,
  sessionRepositoryRemoved,
  settleSessionFirstRequestToolsRevision,
  subscriptionCoreCodexAppsRequestAuth,
  updateSessionTitleWithEvent,
} from "@opengeni/db";
import {
  resolveAppActionTargets,
  savedAppActionApprovalCard,
} from "@opengeni/db/app-action-targets";
import { createMcpOperationPersistence } from "@opengeni/db/mcp-operations";
import { publishDurableSessionEvents } from "@opengeni/events";
import {
  type ConnectorActionPolicyHooks,
  type ConnectorAttachmentMaterializationRequest,
  type OpenGeniRuntime,
  PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES,
  type RunMcpCredentials,
  type StoredToolResultReaders,
  createFirstPartyInteractionAttemptToolDefinitions,
  createFirstPartyInteractionRequestTargetReader,
  mcpToolDisplayMetadata,
  processMcpToolListCache,
  selectedSessionRemoteMcpTargets,
  sideFeatureRouteRunnable,
  skillInstructionsBody,
  toolFamilyForCatalogIdentity,
} from "@opengeni/runtime";
import { SandboxChannelAService } from "@opengeni/runtime/sandbox";
import { buildGitHubRestMcpForTurn } from "../../../github-rest-mcp";
import {
  recordMcpToolListCacheLookup,
  recordMcpToolListFailure,
  recordToolPreparationPhase,
} from "../../../observability-metrics/tool-preparation";
import { recordSkillCheckout, recordSkillRead } from "../../../observability-metrics/skills";
import { recordTurnStartupPhase } from "../../../observability-metrics/turn-startup";
import { CodemodeAttemptDispatcher } from "../../codemode-dispatcher";
import { mergeResourceRefs } from "../../common";
import { materializeConnectorAttachmentsInChannel } from "../../connector-attachments";
import {
  materializeConnectorFile,
  materializeGmailFile,
  readGmailFileFromChannel,
} from "../../gmail-files";
import type { withFirstPartyTools } from "../../goals";
import {
  accountRouteAuthNeededPayload,
  apiIntegrationAccountLabels,
  expandApiIntegrationAccountRoutes,
  expandMcpAccountRoutes,
} from "../../mcp-account-routes";
import { connectionTokenResolverForTurn } from "../../mcp-credentials";
import { createMcpOperationObserverResolver } from "../../mcp-operation-observer";
import { readMcpOperation } from "../../mcp-operation-reader";
import { createMcpOperationReadStore } from "../../mcp-operation-store";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../../types";
import {
  createToolAuthNeededCardLedger,
  rollingSafeToolAuthNeededPayload,
  shouldPublishToolAuthNeededForTurn,
} from "../admission";
import { agentCanUseFor, withAgentCanUse } from "../agent-can-use";
import { withAppActionConfirmation } from "../app-action-confirmation";
import { cardRequiredEventPoster } from "../card-required-event";
import type { ClaimTurnOk } from "../claim";
import { codeSearchToolDefinitions, codeSearchWorkspaceFromChannel } from "../code-search";
import { turnCredentialRestriction } from "../credential-restriction";
import { safeErrorDiagnostic } from "../errors/diagnostics";
import {
  type UnavailableMcpConnector,
  unavailableMcpConnectorReasonText,
  unavailableMcpOperationalContext,
} from "../errors/mcp-connectors";
import { objectStorageForSandboxDownloads } from "../file-resources";
import type { GovernanceModelOk } from "../governance-model";
import { createListModelsAttemptToolDefinition } from "../list-models";
import { createOperationReadAttemptToolDefinition } from "../mcp-operation-read-tool";
import type { createTurnMediaArtifacts } from "../media-artifacts";
import { publishStartupProgress } from "../model-usage/events";
import {
  createPrivacyFactsAttemptToolDefinition,
  loadPrivacyFactsLive,
  privacyFactsRouteForTurn,
} from "../privacy-facts";
import { promptToolAvailabilityForTurn } from "../prompt-tool-availability";
import {
  recordingMediaToolOfferForTurn,
  recordingMediaToolOfferForWorkspace,
} from "../recording-media-policy";
import {
  createRecordingMediaToolDefinitions,
  retainRecordingExcerpts,
} from "../recording-media-tools";
import { createRefreshCredentialsAttemptToolDefinition } from "../refresh-credentials";
import {
  githubRepositoryAttachUri,
  withRepositoryAttachApproval,
} from "../repository-attach-approval";
import { withFirstRequestTaskTools } from "../agent-task-tools";
import { questionToolKnowsCards } from "../question-tool-cards";
import { repositorySkillReaderMode } from "../repository-skill-reader";
import { waitForTurnOperation } from "../sandbox-provision";
import type { sandboxArtifactRuntimeAdmission } from "../sandbox-route";
import type { SandboxTurnRuntime } from "../sandbox-runtime";
import { attemptSecretOutputRedaction } from "../secret-output-redaction";
import { type AttemptVaultAccess, attemptSecretResolver } from "../secret-resolver";
import {
  createSessionTitleAttemptToolDefinition,
  routeAllowsSessionTitleRequests,
  sessionTitleToolPlan,
  shouldRequestMissingSessionTitle,
} from "../session-title";
import { decisionModelProcessingResidency, videoGenerationRoute } from "../side-feature-gates";
import { loadConfiguredBundledSkills } from "../skill-selection";
import {
  createWorkspaceSkillTools,
  selectedSkillContentDigest,
  sessionShadowedSkillNames,
  withoutSessionShadowedSkills,
} from "../skill-tools";
import { guardSkillFilesystem } from "../skill-transfer";
import {
  PERSONAL_SLACK_SEND_TOOL_NAME,
  personalSlackSendTargets,
  slackBotSendHasPerson,
  strictestDecision,
  withSlackBotSendApproval,
} from "../slack-bot-send-approval";
import { shouldDeferNonEagerToolPreparation } from "../tool-policy";
import { createToolResultReadAttemptToolDefinition } from "../tool-result-read-tool";
import type { ToolResultStore } from "../tool-result-store";
import { turnToolRouterExpected } from "../tool-router-expectation";
import type {
  AttemptIdentityState,
  EventingState,
  RenewalState,
  SandboxRuntimeState,
} from "../turn-context";
import { resolveTurnSandboxAccess } from "../turn-sandbox-access";
import {
  firstPartyToolsForAttendance,
  sessionStartedUnattended,
  sessionUnattendedNow,
} from "../unattended";
import { sessionOffersVideoSkill, type TurnStartReads } from "../turn-start-reads";
import { userSetupCardPoster } from "../user-setup-card";
import { createWaitingEmails, waitingEmailApproval } from "../waiting-emails";
import { turnWebSearchPlan, webSearchToolDefinitions } from "../web-search";
import { withTaskToolsForTurn } from "./agent-tasks";
import {
  type PrepareTurnToolPolicyOk,
  connectedMcpConnectors,
  linkedTurnFirstPartyPermissions,
} from "./policy";
import { recordingMediaContextForTurn } from "./recording-context";

export type PrepareTurnToolRuntimeDeps = {
  independentSessionTitles?: boolean;
  /** Connected-vault providers and the shared read budget for this attempt. */
  vaultAccess: AttemptVaultAccess;
  input: RunAgentTurnInput;
  catalogSourceSettings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  runtime: ActivityServices["runtime"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  eventing: EventingState;
  attempt: AttemptIdentityState;
  sandboxState: SandboxRuntimeState;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  toolResultStore: ToolResultStore;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  /** Whose personal Skills the turn's Skill index may list; null once that person left. */
  privateSubject: PrivateSubjectId | null;
  capabilitySettings: ClaimTurnOk["capabilitySettings"];
  installedApiIntegrations: ClaimTurnOk["installedApiIntegrations"];
  capabilityServerCategories?: ClaimTurnOk["capabilityServerCategories"];
  codexAppsCoreConnectionId?: ClaimTurnOk["codexAppsCoreConnectionId"];
  turnExecutionPolicy: ClaimTurnOk["turnExecutionPolicy"];
  trigger: ClaimTurnOk["trigger"];
  runSettings: GovernanceModelOk["runSettings"];
  resolvedModel: GovernanceModelOk["resolvedModel"];
  lazyToolTransport: GovernanceModelOk["lazyToolTransport"];
  /** The workspace allows Opengeni credits; paid web tools are omitted when not. */
  workspaceCreditModelsAllowed: GovernanceModelOk["workspaceCreditModelsAllowed"];
  /** Hosted paid tools would run on Opengeni's bill; provider web tools replace hosted search. */
  hostedToolsBillCredits: GovernanceModelOk["hostedToolsBillCredits"];
  /** The workspace's recording audio retention: whether call media is kept, and for how long. */
  recordingMediaRetention: GovernanceModelOk["recordingMediaRetention"];
  turnTools: ReturnType<typeof withFirstPartyTools>;
  /** Configured connectors the tool policy already left out of this turn. */
  unavailableMcpConnectors: PrepareTurnToolPolicyOk["unavailableMcpConnectors"];
  connectionScope: { accountId: string; workspaceId: string };
  sandboxArtifactRuntime: ReturnType<typeof sandboxArtifactRuntimeAdmission>;
  activeSandboxBackend: Settings["sandboxBackend"] | undefined;
  groupBoxBackend: Settings["sandboxBackend"];
  routingOn: boolean;
  runtimeCancellationSignal: AbortSignal | undefined;
  credentialSubjectId: ClaimTurnOk["credentialSubjectId"];
  interactionInterventionResume: ClaimTurnOk["interactionInterventionResume"];
  runWorkspaceMutationForSandbox: SandboxTurnRuntime["runWorkspaceMutationForSandbox"];
  /** Deployment and workspace allow the Jev-backed code_search tool. */
  codeSearchEnabled: boolean;
  /**
   * False for an optional repository that sits this turn out after losing
   * access (dropUnavailableOptionalRepositories), so no tool surface offers it.
   */
  retainsOptionalRepository?: (resource: ResourceRef) => boolean;
  throwIfWorkerShuttingDown: () => void;
  throwIfTurnCancelled: () => void;
  /** Present when this turn resolves host-managed run credentials. */
  runCredentialRenewals?: RenewalState | undefined;
  runMcpCredentials?: RunMcpCredentials;
  turnStartReads: TurnStartReads;
  workspaceSettings: GovernanceModelOk["workspaceSettings"];
  /** The accepted turn's frozen effective learning modes (instructions rendering only). */
  learningModes?: AgentLearningDefaults | undefined;
};

export async function prepareTurnToolRuntime(deps: PrepareTurnToolRuntimeDeps) {
  const {
    input,
    catalogSourceSettings,
    db,
    bus,
    runtime,
    observability,
    cancellationSignal,
    eventing,
    attempt,
    sandboxState,
    media,
    toolResultStore,
    turn,
    session,
    installedApiIntegrations,
    capabilityServerCategories,
    codexAppsCoreConnectionId,
    turnExecutionPolicy,
    trigger,
    runSettings: canonicalRunSettings,
    resolvedModel,
    lazyToolTransport,
    workspaceCreditModelsAllowed,
    hostedToolsBillCredits,
    recordingMediaRetention,
    turnTools: canonicalTurnTools,
    sandboxArtifactRuntime,
    activeSandboxBackend,
    groupBoxBackend,
    routingOn,
    credentialSubjectId,
    interactionInterventionResume,
    runWorkspaceMutationForSandbox,
    codeSearchEnabled,
    retainsOptionalRepository,
    throwIfWorkerShuttingDown,
    throwIfTurnCancelled,
    turnStartReads,
    workspaceSettings,
  } = deps;
  // One reader per command for the whole attempt: each look continues from
  // the last instead of replaying everything again.
  const lookAtLedgerCommand = bus
    ? connectedCommandOutputLook(db, bus, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      })
    : undefined;

  const accountRoutes = expandMcpAccountRoutes({
    settings: canonicalRunSettings,
    tools: canonicalTurnTools,
    bindings: turn.mcpAccountBindings,
    ...(capabilityServerCategories ? { categories: capabilityServerCategories } : {}),
  });
  const runSettings = accountRoutes.settings;
  const turnTools = accountRoutes.tools;
  // Every configured connector this turn runs without, named with its reason:
  // the policy's registry gaps, and connectors with no usable accepted account.
  const unavailableMcpConnectors: UnavailableMcpConnector[] = [
    ...deps.unavailableMcpConnectors.connectors,
    ...accountRoutes.unavailable,
  ];
  // Accounts of this chat's connectors that were connected but stopped
  // working, so the model can say so plainly and offer to reconnect them.
  const connectionBackedServers = canonicalRunSettings.mcpServers.filter(
    (server) => server.connectionRef,
  );
  const apiIntegrations = expandApiIntegrationAccountRoutes({
    integrations: installedApiIntegrations,
    bindings: turn.mcpAccountBindings,
    tools: turnTools,
  });
  const brokenConnections =
    connectionBackedServers.length === 0 &&
    !apiIntegrations.some((integration) => integration.connectionRef?.connectionId)
      ? []
      : await listConnectionsNeedingReconnect(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: turn.initiatingHumanSubjectId ?? null,
          integrationBackends: await nangoBackendsFor(db, runSettings),
        }).catch((error: unknown) => {
          observability.warn("Connections needing reconnect were not read", {
            error: error instanceof Error ? error.message : String(error),
          });
          return [];
        });
  const needsReconnect =
    connectionBackedServers.length === 0
      ? []
      : mcpAccountsNeedingReconnect(connectionBackedServers, brokenConnections);
  // Tool discovery reports the same connectors beside runtime failures.
  const preparationUnavailableMcpServers = new Map(
    unavailableMcpConnectors.map((connector) => [
      connector.id,
      `not loaded this turn: ${unavailableMcpConnectorReasonText(connector.reason)}`,
    ]),
  );
  const credentialRestriction = turnCredentialRestriction(turnExecutionPolicy, session.metadata);
  const toolContextPreparationStartedAt = performance.now();
  throwIfWorkerShuttingDown();
  throwIfTurnCancelled();
  // Connection credentials and the optional Apps credential are resolved
  // independently. Inference auth is never an Apps fallback.
  // Accounts this turn told the person stopped working (see below).
  const reauthNoticed = new Set<string>();
  const rawResolveCredential = connectionTokenResolverForTurn({
    db,
    settings: runSettings,
    canonicalMcpServerIds: canonicalRunSettings.mcpServers
      .filter((server) => server.connectionRef)
      .map((server) => server.id),
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    turn,
    // The owner hears once, on their inbox and phone, that it stopped working.
    onConnectionNeedsReauth: (broken) => {
      if (broken.use?.sessionId === input.sessionId) reauthNoticed.add(broken.connectionId);
      return postConnectionNeedsReauthNotice({ db, bus, observability }, broken);
    },
    // A shared service connection's key resolves with the connection's own
    // vault reach, never the turn's or its person's.
    resolveCredentialReferences: (() => {
      // Hosts without vault access wiring resolve from hosted vaults only.
      const serviceProviders = (deps.vaultAccess as AttemptVaultAccess | undefined)
        ?.serviceProviders;
      return serviceConnectionCredentialReferences({
        db,
        settings: runSettings,
        ...(serviceProviders ? { providers: () => serviceProviders } : {}),
      });
    })(),
  });
  const personalConnectionDelegations = turn.personalConnectionDelegations;
  const delegatedMembershipChecks = new Map<string, Promise<boolean>>();
  // The canonical live-authority resolver, not a bare `workspace_memberships`
  // join: a managed human's personal workspace deliberately has no membership
  // row (migration 0219), so the bare join would revoke the owner's own frozen
  // personal connections for every turn that runs in their private workspace.
  const delegatedOwnerHasMembership = async (subjectId: string): Promise<boolean> => {
    const existing = delegatedMembershipChecks.get(subjectId);
    if (existing) return await existing;
    const check = namedSubjectHasLiveWorkspaceAuthority(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId,
    });
    delegatedMembershipChecks.set(subjectId, check);
    return await check;
  };
  const resolveCredential: typeof rawResolveCredential = withFrozenPersonalConnectionDelegations({
    resolveCredential: rawResolveCredential,
    settings: runSettings,
    personalConnectionDelegations,
    ownerHasWorkspaceMembership: delegatedOwnerHasMembership,
  });
  const connectorActionIdentity = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    attemptId: input.attemptId,
    executionGeneration: attempt.executionGeneration,
    initiator: {
      kind: turn.initiator.kind,
      subjectId: turn.initiator.subjectId,
    },
  } as const;
  // One card per missing access in a turn: repeats reuse the posted card.
  const authNeededCards = createToolAuthNeededCardLedger();
  const publishToolAuthNeeded = async (payload: ToolAuthNeededPayload): Promise<void> => {
    if (!shouldPublishToolAuthNeededForTurn(payload, trigger, turn)) {
      return;
    }
    await authNeededCards.post(payload, async () => {
      const card = rollingSafeToolAuthNeededPayload(
        accountRouteAuthNeededPayload(payload, turn.mcpAccountBindings),
      );
      // The person is needed, as for an approval: inbox, phone and chat list.
      const notice = connectionCardNotice(card);
      // The card's notice stands in for this chat's "needs reconnecting" one
      // about the same account, so the person has one item to act on.
      const superseded =
        notice && card.connectionId && reauthNoticed.has(card.connectionId)
          ? connectionNeedsReauthNoticeKey(card.connectionId)
          : null;
      await eventing.publish!(
        [
          { type: "tool.auth_needed", payload: card },
          ...(notice ? [{ type: "session.notification.posted" as const, payload: notice }] : []),
          ...(superseded
            ? [{ type: "session.notification.withdrawn" as const, payload: { key: superseded } }]
            : []),
        ],
        true,
      );
    });
  };
  const apiIntegrationMcpServers = buildApiIntegrationMcpServers({
    settings: runSettings,
    integrations: apiIntegrations,
    authority: {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      rootSessionId: session.rootSessionId,
      turnId: turn.id,
      attemptId: input.attemptId,
      ...(credentialSubjectId ? { initiatingSubjectId: credentialSubjectId } : {}),
    },
    resolveCredential,
    onAuthNeeded: publishToolAuthNeeded,
  });
  // The chat's newest prompt epoch on this model (after a compaction, the
  // previous history's until the new one's first request), read alongside
  // the rest of preparation. It decides how repository_skill_read is offered
  // (repository-skill-reader.ts). A failed read lists the reader, as every
  // request did before.
  const promptEpochsRead = turnStartReads.promptEpochs.take().catch((error: unknown) => {
    observability.warn("Prompt epoch read failed; repository_skill_read stays listed", {
      sessionId: input.sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  });
  const promptEpochRead = promptEpochsRead.then((epochs) => epochs?.latest ?? null);
  const githubRestMcp = await buildGitHubRestMcpForTurn({
    db,
    settings: runSettings,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
    turn,
    resources: mergeResourceRefs(session.resources, turn.resources).filter(
      (resource) => retainsOptionalRepository?.(resource) ?? true,
    ),
    tools: turnTools,
    resolveCredential,
    warn: (message, attributes) => observability.warn(message, attributes),
    // A pull request the chat opens shows in its Linked panel.
    onPullRequestCreated: async (pullRequest) => {
      await addSessionLink(
        { db, bus },
        {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          url: pullRequest.url,
          title: pullRequest.title,
          addedBy: "automatic",
        },
      );
    },
  });
  const localMcpServers = [...apiIntegrationMcpServers, ...githubRestMcp.localMcpServers];
  // Apps authorization is the exact core designation resolved at claim.
  const codexAppsAuth = codexAppsCoreConnectionId
    ? subscriptionCoreCodexAppsRequestAuth(db, runSettings, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        connectionId: codexAppsCoreConnectionId,
      })
    : undefined;
  const linkedAuthority = await authorizeExternalLinkTurnSnapshot(
    db,
    await turnStartReads.externalLink.take(),
  );
  if (linkedAuthority && !linkedAuthority.authorized)
    throw new Error("Native identity link was revoked");
  const effectiveFirstPartyPermissions = linkedTurnFirstPartyPermissions(
    session.firstPartyMcpPermissions,
    linkedAuthority,
  );
  // Background-command tools need compute: the effective route of this turn,
  // a managed sandbox or an attached Connected Machine, not the durable home.
  // Goal tools never follow the session's goal state: a session's first goal
  // would otherwise change the tool list and system prompt under every earlier
  // request and re-read the whole history uncached.
  const toolFamilies = resolveAgentToolFamilies(session.agent, {
    sandboxAttached: (activeSandboxBackend ?? groupBoxBackend) !== "none",
  });
  const bundledSkillIds = bundledSkillSelectionForAgentConfig(
    session.bundledSkillIds,
    session.agent,
  );
  const videoSkillSelected = sessionOffersVideoSkill(session);
  // The tools follow how the chat started, so its tool list never changes
  // under earlier requests; refusing what would wait follows the current setting.
  const startedUnattended = sessionStartedUnattended(session);
  const unattended = sessionUnattendedNow(session);
  // These are independent metadata reads on separate pool scopes, after the
  // linked-identity guard. No selection, credential or authority is cached.
  // Join every scope before proceeding or failing; executable preparation and
  // the ordered, fenced history writes still happen at their original boundary.
  // The agent chain and the tool-router history fact read nothing the steps
  // between here and their use write, so they start with the metadata instead
  // of each waiting for the step before it. Each is used, and its failure
  // raised, where it was read before: an earlier step's failure still wins.
  // The initiating human is not started here. It is read under the turn's
  // cancellation wait further down, and started early it could take the last
  // free pool connection ahead of a read this join waits for, which would
  // hold Stop behind a join that cannot be cancelled.
  const canUseChainRead =
    session.agentId ||
    session.rootSessionId !== session.id ||
    sessionSlackAgent(session.metadata) !== null ||
    session.metadata?.[AGENT_SETUP_METADATA_KEY] !== undefined
      ? getSessionCanUseChain(db, {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        })
      : Promise.resolve({ agents: [], setups: [] });
  const toolRouterHistoryRead = session.agent
    ? turnStartReads.toolRouterHistory.take()
    : Promise.resolve(false);
  // Frozen per session, recorded before its first model request: whether
  // list_models and privacy_facts are searchable rather than in every request.
  const firstRequestToolsRevisionRead = settleSessionFirstRequestToolsRevision(db, {
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    attemptId: input.attemptId,
  });
  const [skillConfigurationResult, sharedSkillsResult] = await Promise.allSettled([
    toolFamilies.skills === false || !videoSkillSelected
      ? Promise.resolve(null)
      : turnStartReads.videoGenerationPolicy.take(),
    toolFamilies.skills === false ? Promise.resolve([]) : turnStartReads.skillDescriptors.take(),
    canUseChainRead,
    toolRouterHistoryRead,
    firstRequestToolsRevisionRead,
  ]);
  if (skillConfigurationResult.status === "rejected") throw skillConfigurationResult.reason;
  if (sharedSkillsResult.status === "rejected") throw sharedSkillsResult.reason;
  const skillConfiguration = skillConfigurationResult.value;
  const sharedSkillDescriptors = sharedSkillsResult.value;
  // A session that started unattended has no tool that waits for a person to act.
  const selectedFirstPartyMcpTools = await withTaskToolsForTurn(
    { db, settings: runSettings, session, workspaceSettings },
    firstPartyToolsForAttendance(
      toolFamilies.firstPartyTools(
        scheduledTurnMcpServerIds(turn) !== null
          ? allowedFirstPartyMcpToolsForSession(
              runSettings,
              scheduledTurnFirstPartyMcpTools(turn) ?? session.firstPartyMcpTools,
            )
          : resolveSessionFirstPartyMcpTools(runSettings, session, workspaceSettings),
      ),
      startedUnattended,
    ),
  );
  const turnToolRefs = withFirstRequestTaskTools(githubRestMcp.tools, {
    listed: selectedFirstPartyMcpTools,
    epoch: (await promptEpochsRead)?.current,
  });
  // Written after the selection, which its reconnect guidance follows.
  const mcpAvailabilityNote = unavailableMcpOperationalContext({
    connectors: unavailableMcpConnectors,
    omittedCount: deps.unavailableMcpConnectors.omittedCount,
    needsReconnect,
    connected: connectedMcpConnectors({
      servers: canonicalRunSettings.mcpServers,
      tools: [...canonicalTurnTools, ...turnTools],
      unavailableIds: preparationUnavailableMcpServers.keys(),
      bindings: turn.mcpAccountBindings,
      apiIntegrations,
      brokenConnectionIds: new Set(brokenConnections.map((connection) => connection.connectionId)),
    }),
    // Reconnect guidance names only the setup tools this turn's agent has.
    setupTools: {
      catalog: selectedFirstPartyMcpTools.includes("capability_catalog_search"),
      card: selectedFirstPartyMcpTools.includes("capability_authorization_request"),
    },
  });
  // Frozen with the selection and ceiling above; instructions only.
  const promptToolAvailability = promptToolAvailabilityForTurn({
    agentConfig: session.agent,
    selectedFirstPartyMcpTools,
    firstPartyPermissions: effectiveFirstPartyPermissions,
    nestedAgentDepth: session.nestedAgentDepth,
    effectiveMaxNestedAgentDepth: session.effectiveMaxNestedAgentDepth,
    learning: deps.learningModes,
  });
  const needsTitle = shouldRequestMissingSessionTitle({
    agentConfig: session.agent,
    title: session.title,
    titleSource: session.titleSource,
    firstPartyMcpTools: selectedFirstPartyMcpTools,
    firstPartyMcpPermissions: effectiveFirstPartyPermissions,
  });
  const activeTitle =
    deps.independentSessionTitles && needsTitle
      ? await getSessionTitleOperation(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        })
      : null;
  const titleToolPlan = sessionTitleToolPlan({
    agentConfig: session.agent,
    tools: turnTools,
    selectedFirstPartyMcpTools,
    shouldRequestTitle: needsTitle && (!activeTitle || activeTitle.sourceTurnId === turn.id),
    parallelGenerationAvailable: typeof runtime.generateSessionTitle === "function",
    routeAllowsTitleRequests: routeAllowsSessionTitleRequests(resolvedModel),
  });
  const attemptConnectorActionBindings = [...githubRestMcp.connectorBindings];
  // The agents this chat runs under (its own, and each chat above it with
  // one), and the floor of an agent's guided setup chat among them:
  // the strictest of their Can use rules raises every connector call's
  // decision, whatever the connection type. Read once per attempt; a
  // top-level chat without an agent (its own, or a Slack agent's) or a
  // setup has none.
  const canUseChain = await canUseChainRead;
  const agentCanUse = agentCanUseFor({
    ruleSets: [
      ...canUseChain.agents.flatMap((agent) =>
        agentToolPermissionSetsForEnforcement(agent).map((rules) => ({
          agent: { id: agent.id, name: agent.name },
          rules,
        })),
      ),
      ...agentSetupCanUseRuleSets(canUseChain.setups),
    ],
    bindings: turn.mcpAccountBindings,
    servers: canonicalRunSettings.mcpServers,
  });
  const appActionPolicy: ConnectorActionPolicyHooks = withAppActionConfirmation(
    {
      preview: async (call) =>
        await previewConnectorActionApproval(
          db,
          connectorActionIdentity,
          withAgentCanUse(agentCanUse, call),
        ),
      prepare: async (rawCall) => {
        const call = withAgentCanUse(agentCanUse, rawCall);
        // Nobody can answer an approval here, so an Ask opens no request for
        // one: the call is refused (see the runtime) and nothing waits on it.
        if (unattended) {
          const preview = await previewConnectorActionApproval(db, connectorActionIdentity, call);
          if (preview.managed && preview.decision === "ask" && !preview.requestId) return preview;
        }
        return await prepareConnectorActionApproval(db, connectorActionIdentity, call);
      },
      approvedEdits: async (call) =>
        await readApprovedConnectorActionEdits(db, connectorActionIdentity, call),
      begin: async (call) =>
        await beginConnectorActionExecution(
          db,
          connectorActionIdentity,
          withAgentCanUse(agentCanUse, call),
        ),
      complete: async ({ requestId, outcome }) => {
        try {
          await retryDatabaseConnectionLoss(() =>
            completeConnectorActionExecution(db, {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              requestId,
              attemptId: input.attemptId,
              outcome,
            }),
          );
        } catch (error) {
          observability.warn("Connector action outcome was not saved", {
            requestId,
            outcome,
            ...safeErrorDiagnostic(error),
          });
          throw error;
        }
      },
    },
    {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      settings: runSettings,
      // Live per change, the same check the API makes before running it.
      authority: async () => {
        const authority = await resolveSessionAppActionAuthority(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
        });
        return {
          kind: authority.kind,
          ...("subjectId" in authority ? { subjectId: authority.subjectId } : {}),
          ...("canConfirm" in authority ? { canConfirm: authority.canConfirm } : {}),
        };
      },
      interactive: async () => await chatInteractive(),
      newChatsGetAccess: async (whose) =>
        (await getSessionAccessDefault(db, { accountId: input.accountId, ...whose }))
          .workspaceAccess,
      // The API reads the same before it runs the call.
      holds: async (check, reader) =>
        await workspaceAccessCheckHolds(
          db,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: reader.subjectId,
            sessionId: input.sessionId,
          },
          check,
        ),
      // Names what a confirmed change touches, read as the person it asks.
      targets: async (args, reader) =>
        await resolveAppActionTargets(
          db,
          {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: reader.subjectId,
            onLookupError: (error, parameter) =>
              console.warn("app action target lookup failed", {
                parameter,
                error: error instanceof Error ? error.message : String(error),
              }),
          },
          args,
        ),
      saved: async (approvalId, toolName) =>
        await savedAppActionApprovalCard(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
          approvalId,
          toolName,
        }),
      cards: eventing.appActionApprovalCards,
    },
  );
  // Whether a person can answer an approval in this chat: not in a scheduled
  // or unattended run, or a worker of one. Read once per attempt.
  let chatHasPerson: Promise<boolean> | undefined;
  const chatInteractive = () =>
    (chatHasPerson ??= slackBotSendHasPerson({
      scheduled: scheduledTurnMcpServerIds(turn) !== null,
      unattended,
      chainRoot: async () => {
        const root = await getSessionChainRoot(db, input.workspaceId, input.sessionId);
        return root
          ? {
              rootUnattended: root.rootUnattended,
              rootTurnScheduled:
                root.rootTurnMetadata !== null &&
                scheduledTurnMcpServerIds({ metadata: root.rootTurnMetadata }) !== null,
            }
          : null;
      },
    }));
  // A bot send where a person can answer follows the person's own Slack send
  // permission; scheduled and unattended runs, and workers of them, keep
  // sending at once.
  const slackBotSendPolicy: ConnectorActionPolicyHooks = withSlackBotSendApproval(appActionPolicy, {
    interactive: chatInteractive,
    personalSlackSendDecision: async () =>
      strictestDecision(
        await Promise.all(
          personalSlackSendTargets(turn.personalConnectionDelegations, runSettings).map(
            async (target) =>
              await resolveAttemptConnectorToolDecision(db, connectorActionIdentity, {
                ...target,
                toolName: PERSONAL_SLACK_SEND_TOOL_NAME,
              }),
          ),
        ),
      ),
    preparedMessage: async (messageId) =>
      await readPreparedBotMessage(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        id: messageId,
      }),
  });
  // An agent's request to attach a repository to this chat always waits for
  // a person; where nobody can answer it is refused.
  const attachPolicy: ConnectorActionPolicyHooks = withRepositoryAttachApproval(
    slackBotSendPolicy,
    {
      interactive: chatInteractive,
      removedEarlier: async (repository) => {
        const uri = githubRepositoryAttachUri(repository);
        if (!uri) return false;
        const membership = await getSessionRepositoryMembershipForAuthority(
          db,
          input.workspaceId,
          input.sessionId,
        );
        return membership !== null && sessionRepositoryRemoved(membership, { uris: [uri] });
      },
    },
  );
  // Where the person has decision cards, an email waits on its own card while
  // the agent goes on. Elsewhere it holds the turn, as every approval does.
  const waitingEmails = sessionListsDecisionCards({
    parentSessionId: session.parentSessionId,
    workspaceSettings,
  })
    ? createWaitingEmails({
        ledger: {
          open: async (requestId, call) => {
            const { waits, events } = await openConnectorActionWait(
              db,
              connectorActionIdentity,
              requestId,
              waitingEmailApproval(eventing.preparedTools?.mcpServers ?? [], call),
            );
            await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events);
            return waits;
          },
          list: async () => await listApprovedConnectorActionWaits(db, connectorActionIdentity),
          begin: async (requestId) =>
            await beginConnectorActionWait(db, connectorActionIdentity, requestId),
          finish: async (outcome) =>
            await retryDatabaseConnectionLoss(() =>
              finishConnectorActionWait(
                db,
                {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                },
                outcome,
              ),
            ),
        },
        available: async () => !unattended && (await chatInteractive()),
        environment: async () => {
          const prepared = eventing.preparedTools;
          prepared?.startDeferredPreparation?.();
          return ((await prepared?.ready) ?? prepared)?.attemptToolEnvironment;
        },
        subjectId: `sandbox:${input.attemptId}`,
        signal: cancellationSignal,
        publish: async (events) =>
          await publishDurableSessionEvents(bus, input.workspaceId, input.sessionId, events),
        warn: (text, attributes) => observability.warn(text, attributes),
      })
    : undefined;
  const connectorActionPolicy = waitingEmails?.withWaitingEmails(attachPolicy) ?? attachPolicy;
  eventing.sendApprovedEmails = waitingEmails?.sendApproved;
  const bundledSkills =
    toolFamilies.skills === false
      ? []
      : loadConfiguredBundledSkills({
          // Rows that could not freeze the "none" default at create (scheduled
          // generated sessions, pre-existing rows) get the same rule here.
          bundledSkillIds,
          firstPartyTools: selectedFirstPartyMcpTools,
          videoGenerationEnabled:
            skillConfiguration !== null &&
            skillConfiguration.defaultModelId !== null &&
            skillConfiguration.enabledModelIds.length > 0 &&
            sideFeatureRouteRunnable(
              runSettings,
              videoGenerationRoute(skillConfiguration.fundingSource),
            ),
        });
  const selectedSkills = [
    ...bundledSkills,
    ...session.skills.map((skill) => ({
      id: `session:${session.id}:${skill.name}`,
      artifact: skill,
    })),
  ];
  const skillCatalog =
    toolFamilies.skills === false
      ? []
      : [
          ...withoutSessionShadowedSkills(
            sharedSkillDescriptors.filter((entry) => entry.activationMode === "workspace_managed"),
            sessionShadowedSkillNames(selectedSkills),
          ).map((entry) => {
            // A short personal Skill (a standing preference) is shown in full,
            // within the index's inline bounds, so it applies without a read.
            const instructions = entry.personalSkillMarkdown
              ? skillInstructionsBody(entry.personalSkillMarkdown)
              : null;
            return {
              id: entry.id,
              name: entry.title,
              description: entry.description,
              ...(instructions ? { instructions } : {}),
              version: entry.revisionId,
            };
          }),
          ...selectedSkills.map((entry) => {
            const digest = selectedSkillContentDigest(entry.artifact);
            return {
              id: entry.id,
              name: entry.artifact.name,
              description: entry.artifact.description || entry.artifact.name,
              ...(digest ? { version: digest } : {}),
            };
          }),
        ];
  const skillTools = createWorkspaceSkillTools({
    db,
    settings: runSettings,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    actor: {
      kind: "agent",
      sessionId: input.sessionId,
      turnId: turn.id,
      attemptId: input.attemptId,
      executionGeneration: attempt.executionGeneration,
    },
    selected: selectedSkills,
    modelToolOutputTruncationTokens: () =>
      eventing.modelRunSettings.modelToolOutputTruncationTokens,
    onSkillReadHistoryLookupFailed: () =>
      observability.warn("skill_read history lookup failed; returning the full Skill text", {
        errorCode: "skill_read_history_lookup_failed",
        origin: "worker",
      }),
    skillReadTelemetry: {
      // Set once agent build freezes this turn's model-visible Skill index.
      indexedSkillIds: () => eventing.modelVisibleSkillIds,
      observe: (observation) => recordSkillRead(observability, observation),
    },
    observeSkillCheckout: (observation) => recordSkillCheckout(observability, observation),
    filesystem: async () => {
      throwIfWorkerShuttingDown();
      throwIfTurnCancelled();
      const access = await resolveTurnSandboxAccess(
        sandboxState,
        media.sdkOwnedSandboxSession,
        "Skill checkout/publish requires a sandbox or Connected Machine.",
      );
      const machineRoot = sandboxState.machinePrimarySession?.workspaceRoot;
      const channel = new SandboxChannelAService({
        session: access.session,
        commandRunner: async (commandSession, args) => {
          const fence = eventing.toolCancellationFenceRef.current;
          if (!fence)
            throw new Error(
              "Skill filesystem execution requires the active turn cancellation controller.",
            );
          return await fence.runSandboxCommandSynchronous(commandSession, args);
        },
        workspaceRoot: machineRoot ?? "/workspace",
        ...(machineRoot ? { providerPathMode: "workspace-relative" as const } : {}),
        leaseEpoch: access.leaseEpoch,
        emit: async (events) => {
          await eventing.publish?.(events, true);
        },
      });
      return guardSkillFilesystem(channel, {
        assertActive: () => {
          throwIfWorkerShuttingDown();
          throwIfTurnCancelled();
        },
        runMutation: async (mutation) =>
          access.sandbox && !routingOn
            ? runWorkspaceMutationForSandbox(access.sandbox, "skillCheckout", mutation)
            : mutation(),
      });
    },
  });
  const operationRecoveryEnabled = githubRestMcp.settings.mcpServers.some(
    (server) =>
      server.operationRecovery &&
      Object.keys(server.operationRecovery).length > 0 &&
      githubRestMcp.tools.some((tool) => tool.kind === "mcp" && tool.id === server.id),
  );
  const operationAttempt = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    attemptId: input.attemptId,
    executionGeneration: attempt.executionGeneration,
  };
  const operationPersistence = operationRecoveryEnabled
    ? createMcpOperationPersistence(db, operationAttempt)
    : undefined;
  const operationReadStore = operationRecoveryEnabled
    ? createMcpOperationReadStore(db, operationAttempt)
    : undefined;
  const operationObserver = createMcpOperationObserverResolver({
    settings: githubRestMcp.settings,
    workspaceId: input.workspaceId,
    ...(credentialSubjectId ? { credentialSubjectId } : {}),
    resolveCredential,
    assertAttempt: async () => {
      throwIfWorkerShuttingDown();
      throwIfTurnCancelled();
      const current = await getSessionTurnForAttempt(
        db,
        input.workspaceId,
        input.sessionId,
        input.attemptId,
      );
      if (
        !current ||
        current.id !== turn.id ||
        current.executionGeneration !== attempt.executionGeneration
      ) {
        throw new Error("MCP operation reader no longer owns the executing attempt");
      }
    },
    getEnvironment: async () => {
      const prepared = eventing.preparedTools;
      if (!prepared) return null;
      prepared.startDeferredPreparation?.();
      return ((await prepared.ready) ?? prepared).attemptToolEnvironment;
    },
  });
  const codeSearchTools = codeSearchToolDefinitions({
    enabled: codeSearchEnabled,
    settings: runSettings,
    backend: activeSandboxBackend ?? groupBoxBackend,
    machineWorkspaceRoot: sandboxState.machinePrimarySession?.workspaceRoot ?? null,
    observability,
    // The deployment's decision-model account pays whatever model billing the
    // workspace uses; record them per workspace so the cost stays visible.
    recordUsage: async (usage) => {
      const shared = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sourceResourceType: "code_search",
        sourceResourceId: usage.operationId,
        sessionId: input.sessionId,
        turnId: turn.id,
        turnAttemptId: input.attemptId,
        processingResidency: decisionModelProcessingResidency(runSettings, true),
      };
      if (usage.decisionInputTokens !== null)
        await recordUsageEvent(db, {
          ...shared,
          eventType: "code_search.decision_input_tokens",
          quantity: usage.decisionInputTokens,
          unit: "tokens",
          idempotencyKey: `usage:code_search.decision_input_tokens:${input.attemptId}:${usage.operationId}`,
        });
      const costEvent = usage.costSources.includes("estimate")
        ? "decision_estimated_cost"
        : "decision_cost";
      if (usage.decisionCostUsd !== null)
        await recordUsageEvent(db, {
          ...shared,
          eventType: `code_search.${costEvent}`,
          quantity: Math.round(usage.decisionCostUsd * 1_000_000),
          unit: "usd_micros",
          idempotencyKey: `usage:code_search.${costEvent}:${input.attemptId}:${usage.operationId}`,
        });
    },
    workspace: async () => {
      throwIfWorkerShuttingDown();
      throwIfTurnCancelled();
      const access = await resolveTurnSandboxAccess(
        sandboxState,
        media.sdkOwnedSandboxSession,
        "code_search requires a sandbox or Connected Machine.",
      );
      const machineRoot = sandboxState.machinePrimarySession?.workspaceRoot;
      return codeSearchWorkspaceFromChannel(
        new SandboxChannelAService({
          session: access.session,
          workspaceRoot: machineRoot ?? "/workspace",
          ...(machineRoot ? { providerPathMode: "workspace-relative" as const } : {}),
          leaseEpoch: access.leaseEpoch,
        }),
      );
    },
  });
  const attemptToolFamilies = resolveAgentToolFamilies(session.agent, {
    hasSkills: skillCatalog.length > 0,
  });
  // Provider web search: only where the turn has no hosted search (or the
  // operator chose `replace`, or hosted search would run on Opengeni's bill),
  // only when a provider is configured, and only when the session's agent
  // configuration allows web search (filtered below).
  const webSearchTools = webSearchToolDefinitions({
    settings: runSettings,
    tools: turnWebSearchPlan(
      resolvedModel,
      runSettings,
      workspaceCreditModelsAllowed,
      hostedToolsBillCredits,
    ).providerTools,
    scope: {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      attemptId: input.attemptId,
      // A turn whose paid hosted tools bill credits pays its web tools from
      // the plan and grants covering its model first, like its Gateway images.
      ...(hostedToolsBillCredits ? { creditUsageModelId: turnExecutionPolicy.productModelId } : {}),
    },
    billing: createWebSearchBilling({ db, settings: runSettings }),
    observability,
  });
  const firstPartyInteractionInput = {
    settings: runSettings,
    ...(credentialRestriction ? { credentialRestriction } : {}),
    scope: {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      attemptId: input.attemptId,
      executionGeneration: attempt.executionGeneration,
    },
    ...(effectiveFirstPartyPermissions ? { permissions: effectiveFirstPartyPermissions } : {}),
    selectedTools: selectedFirstPartyMcpTools,
    subjectId: "worker:first-party-mcp",
    subjectLabel: "Opengeni worker",
  };
  // A person-handoff request that leaves its generations out records the
  // target as it is when the turn pauses.
  eventing.interactionRequestTargetReader = createFirstPartyInteractionRequestTargetReader(
    firstPartyInteractionInput,
  );
  const attemptToolDefinitions = [
    ...(operationReadStore
      ? [
          createOperationReadAttemptToolDefinition({
            read: async (selector) =>
              await readMcpOperation(selector, {
                ...operationReadStore,
                resolveObserver: operationObserver,
              }),
          }),
        ]
      : []),
    ...skillTools,
    ...(deps.runCredentialRenewals
      ? [
          createRefreshCredentialsAttemptToolDefinition({
            refresh: async () => {
              const renewals = deps.runCredentialRenewals!;
              const controller = renewals.runCredentialRenewal;
              if (!controller) return "not_provisioned";
              renewals.runCredentialRenewalOutcome = null;
              await controller.refreshNow();
              return renewals.runCredentialRenewalOutcome ?? "completed";
            },
          }),
        ]
      : []),
    createListModelsAttemptToolDefinition({
      currentModelId: turnExecutionPolicy.productModelId,
      load: async () => {
        const currentCatalog = await resolveCatalogSettings(db, catalogSourceSettings);
        const currentSettings = currentCatalog.settings;
        const selectionInput = await loadWorkspaceModelSelectionInput(db, currentSettings, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: turn.initiatingHumanSubjectId ?? credentialSubjectId ?? "worker:model-access",
        });
        return {
          selections: resolveWorkspaceModelSelection(selectionInput),
          modelNotes: currentCatalog.modelNotes,
        };
      },
    }),
    createPrivacyFactsAttemptToolDefinition({
      route: privacyFactsRouteForTurn({
        settings: runSettings,
        policy: turnExecutionPolicy,
        resolved: resolvedModel,
      }),
      deployment: {
        privacyPolicyUrl: runSettings.legalPrivacyPolicyUrl ?? null,
        termsOfServiceUrl: runSettings.legalTermsOfServiceUrl ?? null,
        supportEmail: runSettings.supportEmail ?? null,
        subprocessorsUrl: runSettings.legalSubprocessorsUrl ?? null,
        dataHostingLocation: runSettings.dataHostingLocation ?? null,
        sandboxes: {
          backend: runSettings.sandboxBackend,
          regions: runSettings.modalRegions ?? null,
        },
        preservesProviderItemIds: runSettings.openaiProviderItemIds === "preserve",
      },
      loadLive: async () =>
        await loadPrivacyFactsLive({
          db,
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          deploymentEuOnly: runSettings.requiredModelGeography === "eu",
          // Archiving needs object storage; without it the worker never archives.
          sessionArchive:
            runSettings.sessionArchiveEnabled && deps.objectStorage
              ? {
                  idleDays: runSettings.sessionArchiveIdleDays,
                  maxIdleDays: sessionArchiveMaxIdleDays(runSettings),
                }
              : null,
          workspaceSettings,
        }),
    }),
    ...(titleToolPlan.promoteTitleTool
      ? [
          createSessionTitleAttemptToolDefinition({
            updateTitle: async (title) => {
              const result = await updateSessionTitleWithEvent(db, {
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                title,
                source: "agent",
              });
              await publishDurableSessionEvents(
                bus,
                input.workspaceId,
                input.sessionId,
                result.events,
              );
              return result;
            },
          }),
        ]
      : []),
    ...createFirstPartyInteractionAttemptToolDefinitions({
      ...firstPartyInteractionInput,
      ...(interactionInterventionResume
        ? { interventionResume: interactionInterventionResume }
        : {}),
      postSetupCard: userSetupCardPoster({
        db,
        bus,
        connectedMachinesEnabled: runSettings.sandboxSelfhostedEnabled,
        webBaseUrl: runSettings.webBaseUrl ?? runSettings.publicBaseUrl,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: turn.id,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      }),
      postCardRequired: cardRequiredEventPoster({
        db,
        bus,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: turn.id,
        executionGeneration: attempt.executionGeneration,
        attemptId: input.attemptId,
      }),
    }),
    ...codeSearchTools,
    ...webSearchTools,
  ].filter((tool) => attemptToolFamilies.allowsFunctionTool(tool.modelName));
  // Frozen per turn: router history, the prepared refs, the first-party
  // selection and the function tools. Decides whether anything is deferred.
  const toolRouterInHistory = await toolRouterHistoryRead;
  const firstRequestToolsRevision = await firstRequestToolsRevisionRead;
  const toolRouterExpected = turnToolRouterExpected({
    agentConfig: session.agent,
    routerInHistory: toolRouterInHistory,
    toolRefs: turnToolRefs,
    mcpServers: githubRestMcp.settings.mcpServers,
    remoteFirstPartyTools: titleToolPlan.remoteFirstPartyMcpTools,
    functionToolNames: attemptToolDefinitions.map((tool) => tool.modelName),
    preparationIndependentToolNames: titleToolPlan.preparationIndependentToolNames,
    mediaTools: toolFamilies.media,
  });
  // With nothing else deferred, the deferred title tool alone would bring the
  // search router back on every titled turn; Opengeni titles the session itself.
  // Without a router to install the title tool sits in the request for free.
  const routerInstallable =
    toolRouterInHistory ||
    (lazyToolTransport === "codex_native"
      ? runSettings.codexToolSearchEnabled
      : runSettings.lazyToolSearchEnabled);
  const remoteFirstPartyMcpTools =
    toolRouterExpected || !routerInstallable
      ? titleToolPlan.remoteFirstPartyMcpTools
      : titleToolPlan.remoteFirstPartyMcpTools.filter((tool) => tool !== "set_session_title");
  // `tool_result_read` reads tool results too large to show whole. A session
  // of first-request tools revision 2 or later (frozen before its first model
  // request) carries it in every request, with or without a router, so the
  // note on a cut result names a call the model can make at once and its tool
  // list never changes within the chat. Earlier sessions never carried it, so
  // for them it stays a deferred tool behind the turn's search router, loaded
  // by exact name; a turn of theirs without a router has no reader: the shell
  // copy, when a sandbox runs, is then its reader, otherwise the note says to
  // narrow the call. The router decision above never counts the reader.
  const searchRouterPresent =
    toolRouterExpected &&
    routerInstallable &&
    (lazyToolTransport !== undefined || (Boolean(session.agent) && toolRouterInHistory));
  const repositorySkillReader = repositorySkillReaderMode({
    epoch: await promptEpochRead,
    searchRouterPresent,
  });
  const readerAllowed = attemptToolFamilies.allowsFunctionTool(TOOL_RESULT_READ_TOOL_NAME);
  const toolResultReader: StoredToolResultReaders["reader"] = !readerAllowed
    ? "none"
    : toolResultReaderInEveryRequest(firstRequestToolsRevision)
      ? "listed"
      : searchRouterPresent
        ? "searchable"
        : "none";
  toolResultStore.setReaders({
    reader: toolResultReader,
    shell: (activeSandboxBackend ?? groupBoxBackend) !== "none",
  });
  // The recording tools: deferred behind the router and never listed, so a
  // chat that never fetches a recording pays nothing for them. Without a
  // router neither is offered (and the turn's notice names neither). Like
  // the reader, they never count toward the router decision above.
  // A workspace that keeps no recording audio gets neither tool and no
  // reference; excerpts it once kept still replay where the model takes them.
  const recordingSubjectId = turn.initiatingHumanSubjectId;
  const modelRecordingOffer = recordingMediaToolOfferForTurn(resolvedModel ?? null);
  const recordingOffer = recordingMediaToolOfferForWorkspace(
    modelRecordingOffer,
    recordingMediaRetention,
  );
  const recordingMediaTools =
    searchRouterPresent && recordingSubjectId
      ? createRecordingMediaToolDefinitions({
          offer: recordingOffer,
          readIndex: async (recordingId) =>
            await readRecordingMediaIndex(db, {
              workspaceId: input.workspaceId,
              subjectId: recordingSubjectId,
              sessionId: input.sessionId,
              recordingId,
            }),
          storage: deps.objectStorage,
          ffmpegPath: runSettings.voiceInputFfmpegPath,
          retain: async (callId, excerpts) => {
            // An excerpt that could not be kept stays inline in history.
            const receipts = await retainRecordingExcerpts({
              db,
              objectStorage: deps.objectStorage,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
              callId,
              excerpts,
              workspaceQuotaBytes: retainedImageWorkspaceQuotaBytes(runSettings, input.workspaceId),
              retentionMs: recordingMediaRetention.excerptRetentionMilliseconds,
            });
            if (receipts.some((receipt) => receipt !== null)) {
              media.retainedScreenshotReceiptsByCallId.set(callId, receipts);
            }
          },
        }).filter((tool) => attemptToolFamilies.allowsFunctionTool(tool.modelName))
      : [];
  const recordingMediaToolNames = recordingMediaTools.map(
    (tool) => tool.modelName as RecordingMediaToolName,
  );
  const recordingMediaContext =
    recordingSubjectId && recordingMediaToolNames.length > 0
      ? async (context: { trigger: { occurredAt: string }; earlierTexts: readonly string[] }) =>
          await recordingMediaContextForTurn({
            db,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            subjectId: recordingSubjectId,
            turnId: turn.id,
            realtimeId: realtimeDelegationId(turn.metadata),
            callClockMs: realtimeDelegationCallClockMs(turn.metadata),
            dictationRecordingIds: messageDictationIds(turn.metadata),
            sentAt: new Date(context.trigger.occurredAt),
            tools: recordingMediaToolNames,
            earlierTexts: context.earlierTexts,
          })
      : undefined;
  const attemptToolDefinitionsWithReader = [
    ...attemptToolDefinitions,
    ...(toolResultReader === "none"
      ? []
      : [
          createToolResultReadAttemptToolDefinition({
            read: toolResultStore.readBytes,
            inlineMaxBytes: toolResultStore.inlineMaxBytes,
          }),
        ]),
    ...recordingMediaTools,
  ];
  recordTurnStartupPhase(observability, {
    phase: "tool_context_preparation",
    provider: turnExecutionPolicy.providerId,
    backend: activeSandboxBackend ?? groupBoxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - toolContextPreparationStartedAt) / 1_000,
    count: githubRestMcp.tools.length,
  });
  await publishStartupProgress(eventing, [
    {
      type: "turn.startup.phase.started",
      payload: { phase: "tools" },
    },
  ]);
  const toolPreparationStartedAt = performance.now();
  let toolPreparationOutcome: "completed" | "failed" = "completed";
  const progressiveDisclosureEnabled =
    lazyToolTransport === "codex_native"
      ? runSettings.codexToolSearchEnabled
      : runSettings.lazyToolSearchEnabled;
  const deferNonEagerToolPreparation = shouldDeferNonEagerToolPreparation({
    lazyToolTransport,
    progressiveDisclosureEnabled,
    artifactRuntimeAvailable: sandboxArtifactRuntime.available,
    triggerKind: input.trigger.kind,
    triggerType: trigger.type,
  });
  const materializeConnectorAttachments = async (
    request: ConnectorAttachmentMaterializationRequest,
  ) => {
    throwIfWorkerShuttingDown();
    throwIfTurnCancelled();
    const sandboxAccess = await resolveTurnSandboxAccess(
      sandboxState,
      media.sdkOwnedSandboxSession,
      "Connector attachment sandbox is unavailable",
    );
    const sandbox = sandboxAccess.sandbox;
    const machineRoot = sandboxState.machinePrimarySession?.workspaceRoot;
    const channel = new SandboxChannelAService({
      session: sandboxAccess.session,
      workspaceRoot: machineRoot ?? "/workspace",
      ...(machineRoot ? { providerPathMode: "workspace-relative" as const } : {}),
      leaseEpoch: sandboxAccess.leaseEpoch,
      emit: async (events) => {
        await eventing.publish?.(events, true);
      },
    });
    return await materializeConnectorAttachmentsInChannel(channel, request, {
      runMutation: async (mutation) => {
        if (sandbox && !routingOn) {
          return await runWorkspaceMutationForSandbox(
            sandbox,
            "connectorAttachmentMaterialization",
            mutation,
          );
        }
        return await mutation();
      },
    });
  };
  const connectorFileStaging = () => {
    if (!deps.objectStorage) throw new Error("Connector file delivery requires object storage");
    return {
      workspaceId: input.workspaceId,
      storage: deps.objectStorage,
      downloadStorage: objectStorageForSandboxDownloads(
        runSettings,
        deps.objectStorage,
        deps.activeSandboxBackend ?? deps.groupBoxBackend,
      ),
      materialize: materializeConnectorAttachments,
      onCleanupFailure: (key: string) =>
        console.warn("[connector-files] Temporary transfer cleanup requires operator retry", {
          objectKey: key,
        }),
    };
  };
  // Who MCP servers are told a call is for: nobody once the person has left. A
  // server can answer with that person's own data from their id alone.
  const namedHumanSubjectId =
    deps.privateSubject === null ? null : (turn.initiatingHumanSubjectId ?? null);
  const initiatingHuman = await waitForTurnOperation(
    resolveInitiatingHuman(db, deps.connectionScope, namedHumanSubjectId, turn.id),
    cancellationSignal,
    undefined,
  );
  // Read once per attempt: a backend flip reaches the next attempt, never a
  // tool call already in flight.
  const nangoIntegrationDefinitions = new Map(
    [...(await nangoBackendsFor(db, runSettings))].map(
      ([key, integration]) => [key, integration.definition] as const,
    ),
  );
  const secretOutputRedaction = attemptSecretOutputRedaction(eventing, db, input);
  try {
    eventing.preparedTools = await waitForTurnOperation(
      runtime.prepareTools(githubRestMcp.settings, turnToolRefs, {
        // A connect still running when the turn is cancelled is counted and
        // logged as cancelled, never as a failing server.
        ...(cancellationSignal ? { cancellationSignal } : {}),
        ...(credentialRestriction ? { credentialRestriction } : {}),
        inputWaitReplyGuard: async (request) =>
          (await eventing.inputWaitReplyGuard?.(request)) ?? null,
        // Integration routes are labelled like connector routes, so every
        // connected account names its connector to the model and in reviews.
        mcpAccountLabels: new Map([
          ...accountRoutes.accountLabels,
          ...apiIntegrationAccountLabels({
            integrations: installedApiIntegrations,
            bindings: turn.mcpAccountBindings,
            tools: turnTools,
          }),
        ]),
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        // Sign the calling turn into the first-party token so tools classify
        // the caller by its own identity (sacred-pause guard), not the racy
        // live active pointer.
        ...(attempt.turnId ? { turnId: attempt.turnId } : {}),
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration,
        subjectId: "worker:first-party-mcp",
        secretResolver: secretOutputRedaction.wrapResolver(
          attemptSecretResolver({
            db,
            bus,
            settings: githubRestMcp.settings,
            agentConfig: session.agent,
            vaultAccess: deps.vaultAccess,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            attemptId: input.attemptId,
            executionGeneration: attempt.executionGeneration,
          }),
        ),
        toolOutputSecretRedaction: secretOutputRedaction,
        subjectLabel: "Opengeni worker",
        ...(credentialSubjectId ? { credentialSubjectId } : {}),
        initiatingHumanSubjectId: namedHumanSubjectId,
        initiatingHumanExternalIdentity: initiatingHuman?.externalIdentity ?? null,
        sessionAttachedRemoteMcpTargets: selectedSessionRemoteMcpTargets(
          githubRestMcp.settings,
          session.mcpServers ?? [],
          githubRestMcp.tools,
          localMcpServers,
        ),
        ...(deps.runMcpCredentials ? { runMcpCredentials: deps.runMcpCredentials } : {}),
        ...(codexAppsAuth ? { codexAppsAuth } : {}),
        resolveCredential,
        slackRateLimit: buildSlackApiRateLimiter(db, githubRestMcp.settings),
        ...(operationPersistence ? { mcpOperationPersistence: operationPersistence } : {}),
        ...(linkedAuthority
          ? {
              authorizeAttemptExecution: async () => {
                const current = await getSessionTurnForAttempt(
                  db,
                  input.workspaceId,
                  input.sessionId,
                  input.attemptId,
                );
                if (
                  !current ||
                  current.id !== turn.id ||
                  current.executionGeneration !== attempt.executionGeneration
                )
                  throw new Error("The linked agent attempt is no longer authorized");
              },
            }
          : {}),
        onAuthNeeded: publishToolAuthNeeded,
        nangoIntegrationDefinitions,
        recordNangoUsage: (report) =>
          recordNangoUsageEvent(db, {
            ...report,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: credentialSubjectId ?? turn.initiatingHumanSubjectId ?? null,
          }),
        materializeConnectorAttachments,
        materializeGmailFile: async (request) => {
          throwIfWorkerShuttingDown();
          throwIfTurnCancelled();
          return await materializeGmailFile(request, connectorFileStaging());
        },
        materializeConnectorFile: async (request) => {
          throwIfWorkerShuttingDown();
          throwIfTurnCancelled();
          return await materializeConnectorFile(request, connectorFileStaging());
        },
        readGmailFile: async (request) => {
          throwIfWorkerShuttingDown();
          throwIfTurnCancelled();
          const access = await resolveTurnSandboxAccess(
            sandboxState,
            media.sdkOwnedSandboxSession,
            "Gmail attachment filesystem is unavailable",
          );
          const machineRoot = sandboxState.machinePrimarySession?.workspaceRoot;
          const channel = new SandboxChannelAService({
            session: access.session,
            workspaceRoot: machineRoot ?? "/workspace",
            ...(machineRoot ? { providerPathMode: "workspace-relative" as const } : {}),
            leaseEpoch: access.leaseEpoch,
          });
          return await readGmailFileFromChannel(channel, request);
        },
        refreshOwnedCommand: async (commandId) => {
          throwIfWorkerShuttingDown();
          throwIfTurnCancelled();
          // Read only the existing attempt-owned object. A retained read must
          // not provision a sandbox or follow an active-pointer change.
          const owned = (sandboxState.lazyOwnedSandbox?.session ??
            sandboxState.resolvedSandbox?.established.session ??
            media.sdkOwnedSandboxSession) as {
            refreshOwnedCommand?: (id: string) => Promise<boolean>;
          } | null;
          if (await owned?.refreshOwnedCommand?.(commandId)) return true;
          // A Connected Machine command this attempt did not start (an earlier
          // turn's, or one from before the session moved to another machine)
          // is read from the machine its ledger names, never the current one.
          return (await lookAtLedgerCommand?.(commandId)) ?? false;
        },
        modelToolResultStore: toolResultStore,
        modelToolOutputTruncationTokens: () =>
          eventing.modelRunSettings.modelToolOutputTruncationTokens,
        localMcpServers,
        ...(preparationUnavailableMcpServers.size > 0 ? { preparationUnavailableMcpServers } : {}),
        ...(deferNonEagerToolPreparation
          ? {
              deferNonEagerUntilToolDemand: true,
              deferredPreparationStart: "provider-dispatch" as const,
              // Eager tool lists overlap the post-tool work; buildTurnAgent
              // joins them before the Agent is built.
              eagerToolListing: "host-joins" as const,
            }
          : {}),
        onPreparationPhase: (measurement) => {
          recordToolPreparationPhase(observability, {
            ...measurement,
            provider: turnExecutionPolicy.providerId,
            backend: activeSandboxBackend ?? groupBoxBackend,
          });
        },
        // Remote servers' tool lists are kept across this worker's turns.
        mcpToolListCache: processMcpToolListCache,
        onMcpToolListCacheLookup: (outcome) => recordMcpToolListCacheLookup(observability, outcome),
        onMcpToolListFailure: (failure) =>
          recordMcpToolListFailure(
            observability,
            { workspaceId: input.workspaceId, sessionId: input.sessionId, turnId: turn.id },
            failure,
          ),
        onAttemptToolCatalog: async (catalog) => {
          await persistAttemptToolCatalog(db, catalog);
        },
        // Manager-style sessions carry a creation-validated permission set
        // for their first-party MCP token; null keeps the fixed default.
        ...(effectiveFirstPartyPermissions
          ? { firstPartyPermissions: effectiveFirstPartyPermissions }
          : {}),
        firstPartyTools: remoteFirstPartyMcpTools,
        nestedAgentDepth: session.nestedAgentDepth,
        effectiveMaxNestedAgentDepth: session.effectiveMaxNestedAgentDepth,
        attemptToolDefinitions: attemptToolDefinitionsWithReader,
        connectorActionPolicy,
        attemptConnectorActionBindings,
      }),
      cancellationSignal,
      async (latePreparedTools) => await latePreparedTools.close().catch(() => undefined),
    );
  } catch (error) {
    toolPreparationOutcome = "failed";
    throw error;
  } finally {
    const toolPreparationDurationMs = performance.now() - toolPreparationStartedAt;
    recordTurnStartupPhase(observability, {
      phase: "tool_preparation",
      provider: turnExecutionPolicy.providerId,
      backend: activeSandboxBackend ?? groupBoxBackend,
      outcome: toolPreparationOutcome,
      durationSeconds: toolPreparationDurationMs / 1_000,
      count: githubRestMcp.tools.length,
    });
    // While the eager tool lists are still in flight, buildTurnAgent settles
    // this step when it joins them.
    if (toolPreparationOutcome === "failed" || !eventing.preparedTools?.eagerToolsListed) {
      await publishStartupProgress(eventing, [
        {
          type:
            toolPreparationOutcome === "completed"
              ? "turn.startup.phase.completed"
              : "turn.startup.phase.failed",
          payload: {
            phase: "tools",
            durationMs: Math.max(0, Math.round(toolPreparationDurationMs)),
          },
        },
      ]);
    }
  }
  const postToolPreparationStartedAt = performance.now();
  const activatePreparedToolEnvironment = (
    tools: Awaited<ReturnType<OpenGeniRuntime["prepareTools"]>>,
  ): void => {
    if (
      eventing.toolPreparationClosing ||
      !attempt.turnId ||
      !tools.attemptToolEnvironment ||
      eventing.codemodeDispatcher
    ) {
      return;
    }
    eventing.codemodeDispatcher = new CodemodeAttemptDispatcher(
      db,
      bus,
      tools.attemptToolEnvironment,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        turnId: attempt.turnId,
        attemptId: input.attemptId,
        executionGeneration: attempt.executionGeneration,
      },
      cancellationSignal,
      undefined,
      {},
      (name) => mcpToolDisplayMetadata(tools.mcpServers, name),
      (entry) => toolFamilyForCatalogIdentity(entry, runSettings.mcpServers),
      tools.inputWaitYield,
      // Nobody answers an approval here: a call that needs one is refused.
      unattended,
      // The timeline's copy hides saved secret values; the program reads the real result.
      async (output, operation) =>
        await secretOutputRedaction.redact(output, {
          toolName: operation.identity.toolName,
          input: operation.arguments,
        }),
    );
    eventing.codemodeDispatcher.start();
  };
  if (eventing.preparedTools.ready) {
    const toolPreparationReady = eventing.preparedTools.ready.then((tools) => {
      activatePreparedToolEnvironment(tools);
    });
    // The lazy runtime awaits and rethrows this exact failure when a model
    // attempts to use tools. Attach a handler immediately so an early MCP
    // rejection cannot become a process-level unhandled rejection first.
    void toolPreparationReady.catch(() => undefined);
    eventing.toolPreparationReady = toolPreparationReady;
  } else {
    activatePreparedToolEnvironment(eventing.preparedTools);
  }
  const postsDecisionCards =
    selectedFirstPartyMcpTools.includes("decision_card") &&
    sessionListsDecisionCards({ parentSessionId: session.parentSessionId, workspaceSettings });
  return {
    attemptConnectorActionBindings,
    connectorActionPolicy,
    mcpServers: runSettings.mcpServers,
    mcpAvailabilityNote,
    selectsAppActions: selectedFirstPartyMcpTools.includes("admin_action_call"),
    postsDecisionCards,
    questionToolKnowsCards: questionToolKnowsCards({
      // A failed read was warned of above.
      epoch: await turnStartReads.promptEpochs.take().then(
        (epochs) => epochs.current,
        () => null,
      ),
      postsDecisionCards,
    }),
    generateSessionTitleInParallel: titleToolPlan.generateTitleInParallel,
    postToolPreparationStartedAt,
    // Set when buildTurnAgent reports the "tools" step at the eager list join.
    toolsStepStartedAt: eventing.preparedTools.eagerToolsListed ? toolPreparationStartedAt : null,
    preparationIndependentToolNames: [
      ...titleToolPlan.preparationIndependentToolNames,
      "skill_read",
      ...PREPARATION_INDEPENDENT_SANDBOX_TOOL_NAMES,
    ],
    codeSearchAvailable: codeSearchTools.length > 0,
    promptToolAvailability:
      promptToolAvailability && !toolRouterExpected
        ? { ...promptToolAvailability, toolSearchAbsent: true as const }
        : promptToolAvailability,
    toolRouterInHistory,
    toolRouterExpected,
    firstRequestToolsRevision,
    repositorySkillReader,
    skillCatalog,
    /** The recording tools this turn offers by exact name; the notice names exactly these. */
    recordingMediaToolNames,
    /** The turn's recording references and once-per-chat notice, as one new item. */
    recordingMediaContext,
  };
}

/**
 * The voice call a turn was handed off from: a delegation during the call,
 * or the transcript tail sent when the call ended.
 */
export function realtimeDelegationId(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["realtimeDelegation", "realtimeTailFlush"]) {
    const handoff = (metadata as Record<string, unknown>)[key];
    if (!handoff || typeof handoff !== "object") continue;
    const realtimeId = (handoff as Record<string, unknown>).realtimeId;
    if (typeof realtimeId === "string" && realtimeId.length > 0) return realtimeId;
  }
  return null;
}

/**
 * Where on the call's clock a voice hand-off fell, as the caller's client
 * stamped it (`callClockMs` in the hand-off's metadata), or null.
 */
export function realtimeDelegationCallClockMs(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== "object") return null;
  for (const key of ["realtimeDelegation", "realtimeTailFlush"]) {
    const handoff = (metadata as Record<string, unknown>)[key];
    if (!handoff || typeof handoff !== "object") continue;
    const at = (handoff as Record<string, unknown>).callClockMs;
    return typeof at === "number" && Number.isFinite(at) && at >= 0 ? Math.floor(at) : null;
  }
  return null;
}
