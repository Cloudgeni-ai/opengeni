import { resolveTurnExecutionPolicyV1 } from "@opengeni/config";
import {
  type AccessGrant,
  type BillingOrigin,
  type ComposerDraft,
  type McpConnectionAccountSelection,
  type PersonalResourceAttachmentIntent,
  type ReasoningEffort,
  type ResourceRef,
  type SessionCommandReceipt,
  type SessionEvent,
  type SessionMcpCredentialUpdateInput,
  type SessionPromptRouting,
  type SessionTurn,
  type SessionTurnSurface,
  type SubmittedTimelineAnnotation,
  messageSentByPerson,
  normalizeMessageTimeZone,
  stableJson,
} from "@opengeni/contracts";
import {
  type Database,
  type SessionCommandActor,
  type TeamsConversationProof,
  assertSessionIsNotImported,
  canonicalSessionCommandHash,
  endSessionUnattendedDefault,
  frozenInitiatorForCommandActor,
  getComposerDraftInTransaction,
  getSessionTurn,
  getSessionTurnInitiatingHumanSubjectId,
  getSessionTurnPersonalConnectionDelegations,
  recordTurnAppActionGrant,
  replaySubmittedHumanPromptFromBoundaryReceipt,
  requireSession,
  requireWorkspace,
  sameTurnSender,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { type AccessGrantAuthorization, workspaceSettingsAuthorized } from "../../access";
import { turnAppActionGrant } from "../../app-action-turn-grant";
import { prepareExternalLinkTurnAdmission } from "../../application/external-link-work-admission";
import { authorizeTeamsConversationAdmission } from "../../application/teams-private-session";
import { resolveTurnBillingOrigin } from "../../billing-origin";
import { requireLimit } from "../../billing/limits";
import type { AcceptSessionUserMessageDependencies } from "../../dependencies";
import { withDeveloperSetupCredentialRestriction } from "../../developer-setup-credential-ceiling";
import { recordUserMessageAccepted } from "../../product-usage-metrics";
import { requireSessionAuthorization } from "../../session-authorization";
import { requireSessionUsageLimitAllows } from "../../session-usage-limits";
import { resolveTurnSurface } from "../../turn-surface";
import { settingsWithEnabledCapabilityMcpServers } from "../capabilities/runtime-servers";
import { reportOmittedConnectionAccounts } from "../connections-needing-reconnect";
import {
  fileOwnerContextForAccess,
  fileOwnerContextForAgent,
  inProcessFileOwnerContext,
} from "../file-owner";
import { messageNamedRepositoryResources } from "../message-named-repositories";
import {
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
} from "../personal-connection-delegations";
import { lapsedPersonalCarriedConnectors } from "../personal-workspace-connectors";
import {
  isOptionalGitHubAppRepositoryResource,
  normalizeResources,
  validateFileResources,
  validateGitHubRepositorySelection,
} from "../resources";
import { workspaceSessionToolPolicyDefaultServerIdsFor } from "../session-tool-policy";
import { validateSubmittedTimelineAnnotations } from "../timeline-annotations";
import {
  assertOwnLapsedConnectorPicks,
  connectionAccountGaps,
  lapsedAsOmitted,
  sessionToolsForConnectionAccounts,
  withLapsedConnectorPicks,
} from "./connector-picks";
import { creationInitiatorForGrant, initiatingHumanForAllowance } from "./initiator";
import {
  settingsWithSessionMcpServerMetadata,
  validateSessionMcpCredentialUpdates,
} from "./mcp-servers";
import {
  assertWorkspaceModelPolicyAllows,
  canonicalConfiguredModel,
  requiresAcceptedSubscriptionFunding,
  resolveWorkspaceModelBoundarySettings,
} from "./model-policy";
import { type MessageDelivery, requireAtomicPersonalResourceAttachment } from "./request-values";
import { finalizePostUserMessageTurn, postUserMessageTurn } from "./user-message";

/** `add_or_send` is a Send with a mark: it shares Send's permission, receipt and limits. */
const deliveryIsSend = (delivery: MessageDelivery): boolean =>
  delivery === "send" || delivery === "add_or_send";

function sessionPromptBoundaryRequestHash(input: {
  delivery: MessageDelivery;
  controlEtag: string | null;
  expectedDraftRevision: number | null;
  text: string;
  annotations: SubmittedTimelineAnnotation[];
  modelContext: string | null;
  resources: ResourceRef[];
  composerDraftResources?: ResourceRef[];
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  latencyMode: "standard" | "priority" | "fast" | "ultrafast" | null;
  source: "user" | "api";
  mcpCredentialUpdates: SessionMcpCredentialUpdateInput[];
  connectionAccounts?: McpConnectionAccountSelection[];
  personalResourceAttachment?: PersonalResourceAttachmentIntent;
  commandActor: SessionCommandActor;
}): string {
  return `prompt-boundary-v1:${canonicalSessionCommandHash({
    delivery: input.delivery,
    controlEtag: input.controlEtag,
    expectedDraftRevision: input.expectedDraftRevision,
    text: input.text,
    annotations: input.annotations,
    modelContext: input.modelContext,
    resources: input.resources,
    composerDraftResourcesProvided: input.composerDraftResources !== undefined,
    composerDraftResources: input.composerDraftResources ?? [],
    model: input.model,
    reasoningEffort: input.reasoningEffort,
    latencyMode: input.latencyMode,
    source: input.source,
    mcpCredentialUpdates: input.mcpCredentialUpdates,
    connectionAccounts: input.connectionAccounts ?? [],
    personalResourceAttachment: input.personalResourceAttachment ?? null,
    ...(input.commandActor.type === "service"
      ? {
          serviceInitiator: {
            subjectId: input.commandActor.subjectId,
            subjectLabel: input.commandActor.subjectLabel ?? null,
            context: input.commandActor.context ?? {},
          },
        }
      : {}),
  })}`;
}

/**
 * Full accept-user-message flow shared by the `user.message` branch of
 * `POST /sessions/:id/events` and the first-party MCP `session_queue_message`
 * tool: resource/tool validation, usage limits, the locked append + turn
 * enqueue, and usage recording. `toolsProvided: false` durably preserves an
 * Tool selection is durable session state and never rides a follow-up prompt.
 */
async function acceptSessionUserMessageInFileScope(
  deps: AcceptSessionUserMessageDependencies,
  grant: AccessGrant,
  workspaceId: string,
  sessionId: string,
  input: {
    text: string;
    annotations?: SubmittedTimelineAnnotation[];
    modelContext?: string | null;
    resources?: ResourceRef[];
    /** Actor-owned resources used only for the exact durable-draft fence. */
    composerDraftResources?: ResourceRef[];
    model?: string | null;
    reasoningEffort?: ReasoningEffort | null;
    latencyMode?: "standard" | "priority" | "fast" | "ultrafast" | null;
    clientEventId?: string;
    mcpCredentialUpdates?: SessionMcpCredentialUpdateInput[];
    connectionAccounts?: McpConnectionAccountSelection[];
    delivery?: MessageDelivery;
    /** The sender's IANA zone as the client reported it; unresolvable names are ignored. */
    timeZone?: string | null;
    /** The dictations the sender's composer took into this chat for this message. */
    dictationRecordingIds?: readonly string[] | null;
    origin?: "human" | "operator";
    /**
     * Product surface when the entry point knows it (for example Slack or an
     * in-process embedding host). Omitted derives it from the grant.
     */
    surface?: SessionTurnSurface;
    /** Who pays, when the entry point knows it (see resolveTurnBillingOrigin). */
    billingOrigin?: BillingOrigin;
    controlEtag?: string | null;
    expectedDraftRevision?: number | null;
    personalResourceAttachment?: PersonalResourceAttachmentIntent;
    authorization?: AccessGrantAuthorization;
    /** Trusted Teams inbox reference; never populated from public JSON. */
    teamsConversation?: TeamsConversationProof;
  },
): Promise<{
  accepted: SessionEvent;
  turn: SessionTurn;
  draft: ComposerDraft | null;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  waitsForMachineOwner: boolean;
  replay: boolean;
}> {
  const { db, bus, workflowClient, objectStorage } = deps;
  const teamsCommitAuthorizer = input.teamsConversation
    ? await authorizeTeamsConversationAdmission(deps, grant, {
        workspaceId,
        sessionId,
        initialMessage: input.text,
        proof: input.teamsConversation,
      })
    : undefined;

  // Who pays for this message's work, frozen on its turn.
  const billingOrigin = await resolveTurnBillingOrigin(db, {
    grant,
    authorization: input.authorization,
    // A Teams conversation is a bot set up in the app.
    requestedOrigin: input.billingOrigin ?? (input.teamsConversation ? "app" : undefined),
    requestedSurface: input.surface,
  });
  const promptInitiator = creationInitiatorForGrant(grant);
  const delegatedServiceInitiator =
    promptInitiator.initiator?.kind === "service"
      ? { initiator: promptInitiator.initiator, context: promptInitiator.context ?? {} }
      : null;
  const delivery = input.delivery ?? "send";
  const source = delegatedServiceInitiator || input.origin === "operator" ? "api" : "user";
  const commandActor: SessionCommandActor = delegatedServiceInitiator
    ? {
        type: "service",
        subjectId: delegatedServiceInitiator.initiator.subjectId,
        ...(delegatedServiceInitiator.initiator.label
          ? { subjectLabel: delegatedServiceInitiator.initiator.label }
          : {}),
        context: delegatedServiceInitiator.context,
      }
    : (promptInitiator.actor ?? { type: "human", subjectId: grant.subjectId });
  // `steer_or_send` may steer, so it needs Steer authority. `add_or_send`
  // never steers: it needs exactly what a Send needs.
  await requireSessionAuthorization(deps, grant, {
    sessionId,
    operation: deliveryIsSend(delivery) ? "session.append" : "session.steer",
    surface: "core",
  });
  const requestedResources = normalizeResources(input.resources ?? []);
  const composerDraftResources = input.composerDraftResources
    ? normalizeResources(input.composerDraftResources)
    : undefined;
  const timeZone = normalizeMessageTimeZone(input.timeZone);
  const boundaryRequestHash = input.clientEventId
    ? sessionPromptBoundaryRequestHash({
        delivery,
        controlEtag: input.controlEtag ?? null,
        expectedDraftRevision: input.expectedDraftRevision ?? null,
        text: input.text,
        annotations: input.annotations ?? [],
        modelContext: input.modelContext ?? null,
        resources: requestedResources,
        ...(composerDraftResources ? { composerDraftResources } : {}),
        model: input.model ?? null,
        reasoningEffort: input.reasoningEffort ?? null,
        latencyMode: input.latencyMode ?? null,
        source,
        mcpCredentialUpdates: input.mcpCredentialUpdates ?? [],
        ...(input.connectionAccounts ? { connectionAccounts: input.connectionAccounts } : {}),
        ...(input.personalResourceAttachment
          ? { personalResourceAttachment: input.personalResourceAttachment }
          : {}),
        // The sender's zone is deliberately not part of the request identity:
        // a retry that names another zone (or none) replays the original turn.
        commandActor,
      })
    : null;
  if (input.clientEventId && boundaryRequestHash) {
    const replay = await withWorkspaceSubjectSessionActivityRls(
      db,
      workspaceId,
      grant.subjectId,
      async (scopedDb) =>
        await replaySubmittedHumanPromptFromBoundaryReceipt(scopedDb, {
          workspaceId,
          sessionId,
          subjectId: grant.subjectId,
          actor: commandActor,
          operationKey: input.clientEventId!,
          delivery,
          boundaryRequestHash,
          expectedDraftRevision: input.expectedDraftRevision ?? null,
        }),
    );
    if (replay) {
      return finalizePostUserMessageTurn(
        {
          db,
          bus,
          workflowClient,
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          delivery,
          ...(deps.schedulePromptPostCommit
            ? { schedulePostCommit: deps.schedulePromptPostCommit }
            : {}),
        },
        replay,
      );
    }
  }
  try {
    await requireAtomicPersonalResourceAttachment(
      deps,
      input.authorization,
      workspaceId,
      input.personalResourceAttachment,
      true,
    );
    // Hoisted above requireLimit so the codex-billed predicate can resolve the
    // turn's effective model (a follow-up turn inherits the session's model). A
    // pure read with no side effects.
    const existingSession = await requireSession(db, workspaceId, sessionId);
    assertSessionIsNotImported(existingSession);
    // a reached task usage limit refuses a fresh Send/Steer here,
    // after exact replays returned above and before any queue/interrupt write.
    await requireSessionUsageLimitAllows(
      db,
      { accountId: grant.accountId, workspaceId, sessionId, runtime: true },
      { sink: deps.observability, boundary: deliveryIsSend(delivery) ? "send" : "steer" },
    );
    const settings = await resolveWorkspaceModelBoundarySettings(
      deps,
      grant,
      workspaceId,
      [input.model ?? existingSession.model],
      existingSession.model,
    );
    if (settings !== deps.settings) {
      deps = {
        ...deps,
        catalogSourceSettings: deps.catalogSourceSettings ?? deps.settings,
        settings,
      };
    }
    const requestedModel = canonicalConfiguredModel(settings, input.model ?? null) ?? null;
    const effectiveModel =
      canonicalConfiguredModel(settings, requestedModel ?? existingSession.model) ?? null;
    if (effectiveModel === null) {
      throw new Error("effective follow-up model unexpectedly resolved to null");
    }
    await assertWorkspaceModelPolicyAllows(db, settings, workspaceId, requestedModel);
    const sessionReasoningEffort = existingSession.reasoningEffort;
    const effectiveReasoningEffort = input.reasoningEffort ?? sessionReasoningEffort;
    const sessionLatencyMode = existingSession.latencyMode;
    const effectiveLatencyMode = input.latencyMode ?? sessionLatencyMode;
    const turnExecutionPolicy = withDeveloperSetupCredentialRestriction(
      resolveTurnExecutionPolicyV1(settings, {
        modelId: effectiveModel,
        requestedModelId: input.model ?? null,
        modelSource: input.model == null ? "session" : "explicit",
        reasoningEffort: effectiveReasoningEffort,
        reasoningSource: input.reasoningEffort == null ? "session" : "explicit",
        latencyMode: effectiveLatencyMode,
        latencyModeSource: input.latencyMode == null ? "session" : "explicit",
      }),
      { grant, authorization: input.authorization, trustedMetadata: [existingSession.metadata] },
    );
    if (composerDraftResources) {
      const acceptedResources = new Set(requestedResources.map((resource) => stableJson(resource)));
      const unacceptedDraftResource = composerDraftResources.find(
        (resource) => !acceptedResources.has(stableJson(resource)),
      );
      if (unacceptedDraftResource) {
        throw new HTTPException(422, {
          message: "composer draft resources must be included in the accepted resource set",
        });
      }
    }
    // Repositories the message names are attached with it, as if picked
    // (see messageNamedRepositoryResources). The request's identity and its
    // draft fence stay what was submitted.
    const messageNamedResources = await messageNamedRepositoryResources(deps, {
      grant,
      workspaceId,
      text: input.text,
      attached: [...existingSession.resources, ...requestedResources],
      removed: existingSession.removedRepositories,
    });
    const admittedResources = messageNamedResources.length
      ? normalizeResources([...requestedResources, ...messageNamedResources])
      : requestedResources;
    const admittedDraftResources =
      composerDraftResources ?? (messageNamedResources.length ? requestedResources : undefined);
    const annotations = await validateSubmittedTimelineAnnotations(
      db,
      workspaceId,
      sessionId,
      input.annotations ?? [],
    );
    const admissionActor = commandActor;
    let frozenAdmissionInitiator = await withWorkspaceSessionActivityRls(
      db,
      workspaceId,
      (scopedDb) =>
        frozenInitiatorForCommandActor(scopedDb, workspaceId, admissionActor, grant.subjectLabel),
    );
    // Re-submitting a checked-out queue edit retains the original turn's
    // causal human when its own sender resubmits it, just as the locked
    // prompt transaction does. Anyone else's edit is their own message.
    // A queue edit resubmitted with `steer_or_send` is always a Send.
    if (delivery !== "steer" && input.expectedDraftRevision != null) {
      const draft = await withWorkspaceSubjectSessionActivityRls(
        db,
        workspaceId,
        grant.subjectId,
        async (scopedDb) =>
          await getComposerDraftInTransaction(scopedDb, {
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
          }),
      );
      if (draft?.revision === input.expectedDraftRevision && draft.sourceTurnId) {
        const sourceTurn = await getSessionTurn(db, workspaceId, draft.sourceTurnId);
        if (sourceTurn?.sessionId === sessionId) {
          const sourceInitiator = {
            initiator: sourceTurn.initiator,
            context: sourceTurn.initiatorContext,
            initiatingHumanSubjectId: await getSessionTurnInitiatingHumanSubjectId(
              db,
              workspaceId,
              sourceTurn.id,
            ),
          };
          if (sameTurnSender(sourceInitiator, frozenAdmissionInitiator)) {
            frozenAdmissionInitiator = sourceInitiator;
          }
        }
      }
    }
    if (!requiresAcceptedSubscriptionFunding(effectiveModel)) {
      await requireLimit(deps, {
        accountId: grant.accountId,
        workspaceId,
        initiatingHumanSubjectId: initiatingHumanForAllowance(frozenAdmissionInitiator),
        action: "agent_run:create",
        quantity: 1,
        model: effectiveModel,
        billingOrigin,
      });
    }
    if (requestedResources.some((resource) => resource.kind === "file") && !objectStorage) {
      throw new HTTPException(503, {
        message: "object storage is not configured",
      });
    }
    const attachmentOwnerContext = input.authorization
      ? await fileOwnerContextForAccess({ db }, input.authorization, "sessions:control")
      : grant.principalKind === "agent_attempt"
        ? await fileOwnerContextForAgent({ db }, grant, "sessions:control")
        : await inProcessFileOwnerContext({ db }, grant, sessionId, requestedResources);
    await validateFileResources(
      db,
      grant.accountId,
      workspaceId,
      grant.subjectId,
      requestedResources,
      attachmentOwnerContext,
    );
    // The chat's automatically attached repositories that later lose access
    // (the installation is removed, or the repository is taken out of it)
    // must not refuse every later message: the worker drops each one for
    // the turn and reports it as skipped. Repositories this message adds and
    // ones the person attached explicitly are still checked here.
    await validateGitHubRepositorySelection(db, workspaceId, [
      ...existingSession.resources.filter(
        (resource) => !isOptionalGitHubAppRepositoryResource(resource),
      ),
      ...admittedResources,
    ]);
    const mcpCredentialUpdates = validateSessionMcpCredentialUpdates({
      settings,
      grant,
      session: existingSession,
      updates: input.mcpCredentialUpdates ?? [],
    });
    const connectionDelegationSource = personalConnectionDelegationSourceForGrant(grant);
    const inheritedPersonalConnectionDelegations =
      connectionDelegationSource.kind === "turn"
        ? await getSessionTurnPersonalConnectionDelegations(
            db,
            workspaceId,
            connectionDelegationSource.sessionId,
            connectionDelegationSource.turnId,
          )
        : null;
    const capabilityRuntimeSettings = await settingsWithEnabledCapabilityMcpServers(
      db,
      workspaceId,
      settings,
      inheritedPersonalConnectionDelegations
        ? {
            personalConnectionDelegations: inheritedPersonalConnectionDelegations,
          }
        : { subjectId: grant.subjectId },
    );
    const runtimeSettings = settingsWithSessionMcpServerMetadata(
      capabilityRuntimeSettings,
      existingSession.mcpServers,
    );
    // A `workspace_default` session stores only its creation-time tool
    // snapshot and resolves the current workspace defaults at run time, so the
    // raw column is not the connector allow-list this follow-up executes with.
    // Freeze accounts against the same resolved list the composer and the
    // worker see.
    const connectionWorkspace = await requireWorkspace(db, workspaceId);
    const connectionAccountTools = sessionToolsForConnectionAccounts({
      session: existingSession,
      runtimeMcpServers: runtimeSettings.mcpServers,
      defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
        capabilityRuntimeSettings.mcpServers,
        connectionWorkspace.settings,
      ),
    });
    // A pick for the person's own carried connector whose account stopped
    // working (so this turn doesn't run it) is left out like the connector,
    // not refused, and kept in the intent (see withLapsedConnectorPicks).
    const lapsedPickOmissions =
      input.connectionAccounts?.length && connectionDelegationSource.kind === "subject"
        ? await lapsedPersonalCarriedConnectors(db, {
            workspaceId,
            subjectId: grant.subjectId,
            accountId: grant.accountId,
            serverIds: [
              ...new Set(
                input.connectionAccounts.flatMap((pick) =>
                  !connectionAccountTools.some(
                    (tool) => tool.kind === "mcp" && tool.id === pick.serverId,
                  ) &&
                  (existingSession.toolPolicy.mode === "workspace_default" ||
                    existingSession.tools.some(
                      (tool) => tool.kind === "mcp" && tool.id === pick.serverId,
                    ))
                    ? [pick.serverId]
                    : [],
                ),
              ),
            ],
            ownServers: runtimeSettings.mcpServers,
          })
        : [];
    assertOwnLapsedConnectorPicks(input.connectionAccounts, lapsedPickOmissions);
    const frozen = await freezeConnectionAccounts({
      db,
      accountId: grant.accountId,
      workspaceId,
      settings: runtimeSettings,
      tools: connectionAccountTools,
      resources: [...existingSession.resources, ...admittedResources],
      source: connectionDelegationSource,
      targetSessionId: sessionId,
      ...(input.connectionAccounts
        ? {
            authoritySelections: lapsedPickOmissions.length
              ? input.connectionAccounts.filter(
                  (pick) =>
                    !lapsedPickOmissions.some((omitted) => omitted.serverId === pick.serverId),
                )
              : input.connectionAccounts,
          }
        : {}),
      autoConnect: { settings: deps.settings },
      // The composer's account list is loaded when the chat opens, so a
      // picked account may have stopped working since (its sign-in
      // expired). Send without it instead of refusing the message; its
      // connector gets no other account, and the turn says it needs
      // reconnecting.
      unusableSelections: "omit",
    });
    const { personalConnectionDelegations, mcpAccountBindings } = frozen;
    const connectionAccountIntent = withLapsedConnectorPicks(
      frozen.connectionAccountIntent,
      input.connectionAccounts,
      lapsedPickOmissions,
    );
    const omittedSelections = [
      ...lapsedAsOmitted(lapsedPickOmissions),
      ...frozen.omittedSelections,
    ];

    // Every message of an organization holds its membership fence shared: it
    // only reads membership state (the linked recheck below reads in shared
    // mode too), so messages stay ordered against every membership change
    // without queueing behind each other.
    const captureLinkedAuthority = prepareExternalLinkTurnAdmission(input.authorization, {
      membershipFence: "shared",
    });
    const surface = resolveTurnSurface({
      grant,
      authorization: input.authorization,
      requested: input.surface,
    });
    // What this message may do through app actions, frozen with its turn.
    const appActionGrant = turnAppActionGrant({
      grant,
      authorization: input.authorization,
      delegatedSignInChangesEnabled: deps.settings.delegatedSignInAppActionChangesEnabled === true,
      workspaceSettings:
        input.authorization !== undefined &&
        (await workspaceSettingsAuthorized(deps, input.authorization, workspaceId)),
    });
    // A person writing in a chat an automation started is there to answer:
    // its unattended default ends before this turn can be claimed. An
    // explicit choice (the chat's switch or the API) stays.
    if (existingSession.unattended === true && messageSentByPerson({ source, surface })) {
      await endSessionUnattendedDefault(db, { workspaceId, sessionId: existingSession.id });
    }
    const {
      accepted,
      turn,
      draft,
      receipt,
      routing,
      interruptionCount,
      waitsForMachineOwner,
      replay,
    } = await postUserMessageTurn({
      db,
      bus,
      workflowClient,
      settings,
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      text: input.text,
      annotations,
      modelContext: input.modelContext ?? null,
      resources: admittedResources,
      ...(admittedDraftResources ? { composerDraftResources: admittedDraftResources } : {}),
      model: input.model ?? null,
      reasoningEffort: input.reasoningEffort ?? null,
      latencyMode: input.latencyMode ?? null,
      reasoningEffortFallback: sessionReasoningEffort,
      turnExecutionPolicy,
      mcpCredentialUpdates,
      personalConnectionDelegations,
      mcpAccountBindings,
      connectionAccountIntent,
      ...(omittedSelections.length
        ? { connectionAccountGaps: connectionAccountGaps(omittedSelections) }
        : {}),
      ...(timeZone ? { timeZone } : {}),
      ...(input.dictationRecordingIds?.length
        ? { dictationRecordingIds: input.dictationRecordingIds }
        : {}),

      organizationMembershipFence: "shared",
      captureTurnAuthority: async (tx: Database, turnId: string) => {
        await teamsCommitAuthorizer?.(tx);
        await captureLinkedAuthority?.(tx, sessionId, turnId);
        if (appActionGrant)
          await recordTurnAppActionGrant(tx, {
            accountId: grant.accountId,
            workspaceId,
            turnId,
            grant: appActionGrant,
          });
        // The prompt transaction has frozen the exact authority at this
        // point. A refusal rolls back both prompt and receipt atomically.
        if (requiresAcceptedSubscriptionFunding(effectiveModel))
          await requireLimit(
            { ...deps, db: tx },
            {
              accountId: grant.accountId,
              workspaceId,
              initiatingHumanSubjectId: initiatingHumanForAllowance(frozenAdmissionInitiator),
              action: "agent_run:create",
              quantity: 1,
              model: effectiveModel,
              billingOrigin,
              acceptedTurn: { sessionId, turnId },
            },
          );
      },
      ...(input.personalResourceAttachment
        ? { personalResourceAttachment: input.personalResourceAttachment }
        : {}),
      delivery,
      origin: source === "api" ? "operator" : "human",
      surface,
      billingOrigin,
      actor: grant.subjectId,
      ...(grant.subjectLabel ? { actorLabel: grant.subjectLabel } : {}),
      commandActor,
      ...(boundaryRequestHash ? { boundaryRequestHash } : {}),
      ...(input.controlEtag !== undefined ? { controlEtag: input.controlEtag } : {}),
      ...(input.expectedDraftRevision !== undefined
        ? { expectedDraftRevision: input.expectedDraftRevision }
        : {}),
      ...(input.clientEventId ? { clientEventId: input.clientEventId } : {}),
      recordAgentRunUsage: true,
      ...(deps.schedulePromptPostCommit
        ? { schedulePostCommit: deps.schedulePromptPostCommit }
        : {}),
    });
    if (!replay) recordUserMessageAccepted(deps.observability, { surface });
    if (!replay && omittedSelections.length > 0)
      await reportOmittedConnectionAccounts(deps, {
        workspaceId,
        sessionId,
        turnId: turn.id,
        turnGeneration: turn.executionGeneration,
        omitted: omittedSelections,
      });
    return {
      accepted,
      turn,
      draft,
      receipt,
      routing,
      interruptionCount,
      waitsForMachineOwner,
      replay,
    };
  } catch (error) {
    if (input.clientEventId && boundaryRequestHash) {
      const replay = await withWorkspaceSubjectSessionActivityRls(
        db,
        workspaceId,
        grant.subjectId,
        async (scopedDb) =>
          await replaySubmittedHumanPromptFromBoundaryReceipt(scopedDb, {
            workspaceId,
            sessionId,
            subjectId: grant.subjectId,
            actor: commandActor,
            operationKey: input.clientEventId!,
            delivery,
            boundaryRequestHash,
            expectedDraftRevision: input.expectedDraftRevision ?? null,
            serializeOperation: true,
          }),
      );
      if (replay) {
        return finalizePostUserMessageTurn(
          {
            db,
            bus,
            workflowClient,
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            delivery,
            ...(deps.schedulePromptPostCommit
              ? { schedulePostCommit: deps.schedulePromptPostCommit }
              : {}),
          },
          replay,
        );
      }
    }
    throw error;
  }
}

/** Backward-compatible entity-returning path used by existing REST callers. */
export async function acceptSessionUserMessage(
  deps: Parameters<typeof acceptSessionUserMessageWithOutcome>[0],
  grant: Parameters<typeof acceptSessionUserMessageWithOutcome>[1],
  workspaceId: Parameters<typeof acceptSessionUserMessageWithOutcome>[2],
  sessionId: Parameters<typeof acceptSessionUserMessageWithOutcome>[3],
  input: Parameters<typeof acceptSessionUserMessageWithOutcome>[4],
): Promise<{
  accepted: SessionEvent;
  turn: SessionTurn;
  receipt: SessionCommandReceipt;
  routing: SessionPromptRouting;
  interruptionCount: number;
  waitsForMachineOwner: boolean;
  replay: boolean;
}> {
  const { accepted, turn, receipt, routing, interruptionCount, waitsForMachineOwner, replay } =
    await acceptSessionUserMessageWithOutcome(deps, grant, workspaceId, sessionId, input);
  return { accepted, turn, receipt, routing, interruptionCount, waitsForMachineOwner, replay };
}

export async function acceptSessionUserMessageWithOutcome(
  ...args: Parameters<typeof acceptSessionUserMessageInFileScope>
): ReturnType<typeof acceptSessionUserMessageInFileScope> {
  const [deps, grant, , sessionId, input] = args;
  const actor = input.authorization
    ? await fileOwnerContextForAccess(deps, input.authorization, "sessions:control")
    : grant.principalKind === "agent_attempt"
      ? await fileOwnerContextForAgent(deps, grant, "sessions:control")
      : ((await inProcessFileOwnerContext(deps, grant, sessionId, input.resources)) ?? {
          subjectId: grant.subjectId,
          privateFileOwnerSubjectId: null,
        });
  return withSessionRlsActorContext(actor, () => acceptSessionUserMessageInFileScope(...args));
}
