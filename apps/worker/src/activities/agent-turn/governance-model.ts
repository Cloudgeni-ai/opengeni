import {
  materializeRigVersionForAttempt,
  getWorkspaceModelPolicy,
  getOrganizationModelDefaults,
  getFilesForSubject,
  getWorkspace,
  resolveCompanyBrainContextSelection,
  getGeneratedVideoArtifact,
  listSessionSystemUpdatesForTurn,
  getOrCreateCompanyProfileSnapshot,
  getOrCreatePreferenceRegistrySnapshot,
  getOrCreateWorkspaceInstructionPolicySnapshot,
  getOrCreateOrganizationInstructionPolicySnapshot,
  PreferenceRegistryInitiatorError,
  resolveSessionAttemptPersonalResources,
  freezeAgentLearningPolicy,
  pinSessionPromptWorkspacePersona,
  pinHistoryPasteProjections,
  readPersonalInstructionsForPrompt,
  type PrivateSubjectId,
} from "@opengeni/db";
import {
  restoreGenericDispatchHistoryItems,
  projectModelInputForCapabilities,
  hasActiveWorkspaceInstructionPolicy,
  renderWorkspaceGovernanceContext,
  renderPromptPersonaChangeNote,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import {
  codeSearchDeploymentPolicy,
  contextInputBudgetTokens,
  modelSpendsCredits,
  policyChargesCreditsForModel,
  policyPredecessorIdsForModel,
  settingsWithResolvedModelContext,
  workspaceCreditSwitchAllows,
  type Settings,
} from "@opengeni/config";
import { projectReasoningConfigurations, supportsReasoningConfiguration } from "@opengeni/codex";
import { settingsWithSessionMcpServersForRun } from "../capabilities";
import {
  resolveRigProviderImageForRun,
  rigProviderImageContentSourceImage,
  settingsWithWorkspaceSandboxImage,
} from "@opengeni/core";
import { requestStaleRigProviderImageRefresh } from "../rig-provider-image-refresh";
import type { StartRigProviderImageRefresh } from "../types";
import { createModelHistoryAttachmentProjector } from "../run-input";
import { RetainedObjectMissingError } from "../retained-image-unavailable";
import { TurnAttemptFencedError } from "../turn-attempt-fenced";
import {
  loadTurnSearchRecords,
  projectTurnHistoryForProvider,
  type TurnSearchRecords,
} from "../search-record-form";
import type {
  TurnActivityServices as ActivityServices,
  RunAgentTurnInput,
  RunAgentTurnResult,
} from "../types";
import {
  buildCompanyBrainContributionReceipt,
  summarizeCompanyBrainContributions,
} from "../../model-context-contributions";
import {
  collectGeneratedImageReceipts,
  projectGeneratedImageHistoryForModel,
} from "../generated-images";
import { createTurnMediaArtifacts } from "./media-artifacts";
import {
  modelInputFileMediaTypesForTurn,
  recordingAudioReplayForTurn,
} from "./recording-media-policy";
import { retryWhileMissing } from "@opengeni/storage";
import { measureTurnStartupPhase } from "../../observability-metrics/turn-startup";
import { WorkspaceModelPolicyBlockedError } from "@opengeni/runtime";
import { assertTurnModelInferenceResidency } from "./inference-residency-gate";
import {
  evaluateWorkspaceModelPolicy,
  recordingMediaRetention,
  resolveWorkspaceAgentHumanInputEnabled,
  type RecordingMediaRetention,
  type MediaGenerationResult,
} from "@opengeni/contracts";
import { codeSearchEnabledForTurn } from "@opengeni/contracts/code-search";

import { assertWorkspaceHumanInputAllowed } from "./admission";
import {
  hostedToolsBillCreditsForTurn,
  lazyToolTransportForTurn,
  openAiHostedImageProviderBindingForTurn,
  modelAttachmentInputPolicyForTurn,
  resolveAcceptedTurnModel,
} from "./tool-policy";

import type { ClaimTurnOk } from "./claim";
import { prepareTurnModelRouteFallback, type TurnModelRouteFallback } from "./model-route-fallback";
import { settledInOrder } from "./early-reads";
import type { EventingState, WorkspaceRefState } from "./turn-context";

export type GovernanceModelDeps = {
  learningPolicy: Awaited<ReturnType<typeof freezeAgentLearningPolicy>>;
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  runtime: ActivityServices["runtime"];
  objectStorage: ActivityServices["objectStorage"];
  eventing: EventingState;
  workspaceRefs: WorkspaceRefState;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  capabilitySettings: ClaimTurnOk["capabilitySettings"];
  fileAuthoritySubjectId: ClaimTurnOk["fileAuthoritySubjectId"];
  /** Whose private things this turn's start may read; null once that person left. */
  privateSubject: PrivateSubjectId | null;
  humanInputResume: ClaimTurnOk["humanInputResume"];
  turnExecutionPolicy: ClaimTurnOk["turnExecutionPolicy"];
  /** The claim's billing class: the accepted model is billed in Opengeni credits. */
  chargesOpenGeniCredits: boolean;
  requiredGeneratedVideoFiles: Array<{
    operationId: string;
    artifactId: string;
    fileId: string;
    objectKey: string;
    sizeBytes: number;
    sha256: string;
    filename: string;
  }>;
  /** Optional background rebuild of a stale sandbox environment image. */
  startRigProviderImageRefresh?: StartRigProviderImageRefresh | null;
};

export type GovernanceModelOk = {
  runtimePreparationStartedAt: number;
  rigVersion:
    | NonNullable<Awaited<ReturnType<typeof materializeRigVersionForAttempt>>>["version"]
    | null;
  rigName: string | null;
  agentHumanInputEnabled: boolean;
  /** Deployment and workspace allow the Jev-backed code_search tool. */
  codeSearchEnabled: boolean;
  workspaceAgentInstructions: string | null | undefined;
  /**
   * Modular composer identity tier, as this chat pinned it on its first turn.
   * The workspace agent identity is retired, so only a chat that started
   * before the retirement still carries one (only read for sessions with an
   * agent configuration).
   */
  workspaceAgentIdentity: string | null;
  workspaceGovernance: ReturnType<typeof renderWorkspaceGovernanceContext>;
  /**
   * The personal instructions of the person this turn works for (its own
   * history channel, so the governance item does not depend on who starts a
   * turn); null when there are none.
   */
  personalInstructions: string | null;
  structuredWorkspacePolicyActive: boolean;
  /** False when the workspace turned Opengeni credits off (model policy). */
  workspaceCreditModelsAllowed: boolean;
  /**
   * Provider-hosted paid tools would run on Opengeni's bill this turn
   * ({@link hostedToolsBillCreditsForTurn}); tool preparation and agent
   * construction both read this one value.
   */
  hostedToolsBillCredits: boolean;
  /**
   * What the workspace's recording audio retention allows for call media and
   * recording excerpts this turn (see `recordingMediaRetention`).
   */
  recordingMediaRetention: RecordingMediaRetention;
  /** The workspace's settings as every step of this attempt's preparation reads them. */
  workspaceSettings: NonNullable<Awaited<ReturnType<typeof getWorkspace>>>["settings"];
  workspaceMemory: string | null | undefined;
  buildCompanyBrainContributionReceiptFor: (
    skillCatalogText: string,
  ) => ReturnType<typeof buildCompanyBrainContributionReceipt>;
  logicalSandboxSettings: Settings;
  verifiedRigProviderImageId: string | undefined;
  runSettings: Settings;
  resolvedModel: ReturnType<OpenGeniRuntime["resolveTurnModel"]>;
  /** The turn's route fallback for an exhausted provider account, if any. */
  modelRouteFallback: TurnModelRouteFallback | null;
  providerApi:
    | NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["provider"]["api"]
    | "responses";
  nativeImageProviderBinding: ReturnType<typeof openAiHostedImageProviderBindingForTurn>;
  lazyToolTransport: ReturnType<typeof lazyToolTransportForTurn>;
  modelInputPolicy: ReturnType<typeof modelAttachmentInputPolicyForTurn>;
  supportsImageInput: boolean;
  modelHistoryProjector: (
    items: Array<Record<string, unknown>>,
    projectionOptions?: Parameters<ReturnType<typeof createModelHistoryAttachmentProjector>>[1],
  ) => Promise<Array<Record<string, unknown>>>;
  generatedImageHistoryProjector: (
    items: Array<Record<string, unknown>>,
  ) => Promise<Array<Record<string, unknown>>>;
  compactionModelHistoryProjector: (
    items: Array<Record<string, unknown>>,
  ) => Promise<Array<Record<string, unknown>>>;
  /** The turn's hosted web-search record form; turn input settles it. */
  searchRecords: TurnSearchRecords;
};

export type GovernanceModelOutcome = { exit: RunAgentTurnResult } | { ok: GovernanceModelOk };

type PreferenceSnapshotTurn = Pick<ClaimTurnOk["turn"], "initiatingHumanSubjectId" | "initiator">;

export function preferenceSnapshotHumanSubjectId(turn: PreferenceSnapshotTurn): string | null {
  return (
    turn.initiatingHumanSubjectId ??
    (turn.initiator.kind === "subject" ? turn.initiator.subjectId : null)
  );
}

/**
 * Preferences are scoped partly to the frozen initiating human. A service-only
 * turn has no such scope, so avoid calling the human-bound snapshot capability
 * merely to catch its expected authority rejection.
 */
export async function preferenceSnapshotForTurn<T>(
  turn: PreferenceSnapshotTurn,
  load: () => Promise<T>,
): Promise<T | null> {
  if (!preferenceSnapshotHumanSubjectId(turn)) return null;
  try {
    return await load();
  } catch (error) {
    if (error instanceof PreferenceRegistryInitiatorError) return null;
    throw error;
  }
}

export async function prepareGovernanceAndModel(
  deps: GovernanceModelDeps,
): Promise<GovernanceModelOutcome> {
  const {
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
    capabilitySettings,
    fileAuthoritySubjectId,
    humanInputResume,
    turnExecutionPolicy,
    requiredGeneratedVideoFiles,
  } = deps;

  const runtimePreparationStartedAt = performance.now();

  // Personal Rig/Variable Set authority is revalidated immediately before
  // any direct resource read. The database function is a zero-row no-op for
  // sessions with no personal resources, preserving the legacy workspace path.
  const personalResourcesResolved = startedEarly(
    resolveSessionAttemptPersonalResources(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: fileAuthoritySubjectId,
      attemptId: input.attemptId,
    }),
  );

  const governanceClaims = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    attemptId: input.attemptId,
    executionGeneration: turn.executionGeneration,
  };
  // These reads depend on nothing below, so they start now and are joined
  // where they were awaited one after another: a failure surfaces at the same
  // point and in the same order, without one round trip per read.
  const searchRecordsRead = startedEarly(
    loadTurnSearchRecords(db, input.workspaceId, input.sessionId),
  );
  const systemUpdatesRead = startedEarly(
    listSessionSystemUpdatesForTurn(db, input.workspaceId, input.sessionId, turn.id),
  );
  // The person this turn works for (a worker's turn carries the person who
  // started its chat) brings their own instructions while they have access to
  // the workspace; nobody else's apply. The agent's instruction tools resolve
  // the same person.
  const personalInstructionsRead = startedEarly(
    deps.privateSubject
      ? readPersonalInstructionsForPrompt(db, {
          workspaceId: input.workspaceId,
          subjectId: deps.privateSubject,
        })
      : Promise.resolve(null),
  );
  // The governance snapshots and model policy depend on neither each other nor
  // the personal-resource fence, whose refusal is still the one reported; only
  // the frozen rig waits for it. Company-brain selection still waits on the
  // snapshots below so its receipt stays exact.
  const [
    ,
    rigMaterialization,
    workspace,
    companyProfileSnapshot,
    instructionPolicySnapshot,
    organizationPolicySnapshot,
    preferenceSnapshot,
    workspaceModelPolicy,
    organizationModelDefaults,
  ] = await settledInOrder([
    personalResourcesResolved,
    session.rigId && session.rigVersionId
      ? (async () => {
          await personalResourcesResolved;
          return await materializeRigVersionForAttempt(db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: fileAuthoritySubjectId,
            sessionId: input.sessionId,
            turnId: turn.id,
            attemptId: input.attemptId,
            executionGeneration: turn.executionGeneration,
          });
        })()
      : Promise.resolve(null),
    getWorkspace(db, input.workspaceId),
    // The organization profile is retired and never reaches the model; the
    // turn's context-selection receipt still records its snapshot.
    getOrCreateCompanyProfileSnapshot(db, governanceClaims),
    getOrCreateWorkspaceInstructionPolicySnapshot(db, governanceClaims),
    // The organization instructions, frozen for the turn like the
    // workspace policies above: replacement attempts compose the same text.
    getOrCreateOrganizationInstructionPolicySnapshot(db, governanceClaims),
    preferenceSnapshotForTurn(
      turn,
      async () => await getOrCreatePreferenceRegistrySnapshot(db, governanceClaims),
    ),
    getWorkspaceModelPolicy(db, input.workspaceId),
    getOrganizationModelDefaults(db, input.accountId),
  ]);
  const rigVersion = rigMaterialization?.version ?? null;
  // Rig display name for the doctrine block + setup events/errors (only on a
  // rig-bound turn; null-safe fallback keeps the turn alive if the rig row is
  // gone). Loaded once here alongside the version.
  const rigName = rigVersion ? (rigMaterialization?.rigName ?? "rig") : null;
  // Telemetry: stamp the frozen rig binding (empty for a rig-less turn).
  workspaceRefs.rigId = session.rigId ?? "";
  workspaceRefs.rigVersionId = session.rigVersionId ?? "";
  if (!workspace) throw new Error(`Workspace not found: ${input.workspaceId}`);
  const baseRunSettingsFor = (providerImageSettings: typeof capabilitySettings) => ({
    // A Rig uses the deployment platform base. A matching verified
    // provider-native ID is applied only to fresh creation without
    // changing the logical lease image.
    ...providerImageSettings,
    openaiModel: turnExecutionPolicy.productModelId,
    openaiReasoningEffort: turnExecutionPolicy.reasoningEffort,
    sandboxBackend: turn.sandboxBackend,
  });
  // Joined below like the reads started above.
  const contextSelectionRead = startedEarly(
    resolveCompanyBrainContextSelection(db, governanceClaims),
  );
  // A Rig is always a setup/check layer over the deployment platform sandbox,
  // or over the workspace's allowlisted selection of one.
  const logicalSandboxSettings = settingsWithWorkspaceSandboxImage(
    capabilitySettings,
    workspace.settings,
    turn.sandboxBackend,
  );
  const providerImageSelectionRead = startedEarly(
    resolveRigProviderImageForRun(logicalSandboxSettings, rigVersion, turn.sandboxBackend),
  );
  const runSettingsRead = startedEarly(
    providerImageSelectionRead.then((selection) =>
      measureTurnStartupPhase(
        observability,
        {
          phase: "session_mcp_settings",
          provider: turnExecutionPolicy.providerId,
          backend: turn.sandboxBackend,
        },
        () =>
          settingsWithSessionMcpServersForRun(
            db,
            input.workspaceId,
            input.sessionId,
            input.attemptId,
            baseRunSettingsFor(selection.settings),
          ),
      ),
    ),
  );
  const agentHumanInputEnabled = resolveWorkspaceAgentHumanInputEnabled(workspace.settings);
  // The session's decision was frozen when it was created, so only a
  // deliberate switch-off (deployment or workspace Off), or undoing one,
  // changes its tool list.
  const codeSearchEnabled = codeSearchEnabledForTurn(
    session.codeSearchEnabled,
    workspace.settings,
    codeSearchDeploymentPolicy(capabilitySettings),
  );
  const contextSelection = await contextSelectionRead;
  // The system prompt is built from the persona this chat pinned on its first
  // turn; a later edit arrives as a note in the governance item below, so the
  // prompt's start (and its provider cache) never changes mid-chat. The
  // workspace agent identity is retired (its text moved into the workspace
  // instructions), so no chat takes a custom identity from the workspace any
  // more: a chat pinned with one keeps its prompt and gets the change note once.
  const currentPersona = {
    identity: null,
    template: hasActiveWorkspaceInstructionPolicy(instructionPolicySnapshot)
      ? null
      : contextSelection.legacyWorkspaceInstructions || null,
  };
  const pinnedPersona = await pinSessionPromptWorkspacePersona(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    current: currentPersona,
  });
  const workspaceAgentInstructions = pinnedPersona.template;
  const workspaceAgentIdentity = pinnedPersona.identity;
  const promptPersonaChangeNote = renderPromptPersonaChangeNote({
    agentComposition: Boolean(session.agent),
    sessionIdentity: session.agent?.identity,
    pinned: pinnedPersona,
    current: currentPersona,
  });
  const memoryPromptMode = contextSelection.receipt.memoryPromptMode;
  assertWorkspaceHumanInputAllowed(agentHumanInputEnabled, "resume", humanInputResume !== null);
  const renderedGovernance = renderWorkspaceGovernanceContext(
    {
      // Learning settings only steer an agent that can save Knowledge,
      // instructions or Skills; a configured agent without those is not told them.
      ...(agentCanLearn(session.agent) ? { learningPolicy: deps.learningPolicy } : {}),
      instructionPolicy: instructionPolicySnapshot,
      organizationPolicy: organizationPolicySnapshot,
      preferences: preferenceSnapshot,
    },
    { sharedSkillReader: true },
  );
  const personalInstructions = await personalInstructionsRead;
  const workspaceGovernance =
    [renderedGovernance, promptPersonaChangeNote].filter(Boolean).join("\n\n") || null;
  // The pinned prompt keeps its earlier-settings instructions until the chat
  // ends; an instruction policy activated since then is in the governance item.
  const structuredWorkspacePolicyActive = workspaceAgentInstructions === null;
  const workspaceMemory = contextSelection.workspaceMemory;
  const buildCompanyBrainContributionReceiptFor = (skillCatalogText: string) =>
    buildCompanyBrainContributionReceipt({
      contextSelectionReceiptId: contextSelection.receipt.id,
      attemptId: input.attemptId,
      turnId: turn.id,
      nestedAgentDepth: session.nestedAgentDepth,
      memoryPromptMode,
      instructionPolicy: instructionPolicySnapshot,
      workspaceAgentInstructions,
      preferences: preferenceSnapshot,
      companyProfileSnapshotId: companyProfileSnapshot.id,
      workspaceMemory,
      skillActivations: [],
      skillCatalogText,
    });
  try {
    // Portable operator compaction runs before tool/skill preparation, so its
    // exact Company Brain prefix contains governance and standing memory but
    // no runtime skill catalog. Later compaction paths replace this summary
    // after the complete skill activation set is resolved.
    eventing.companyBrainContextContributions = summarizeCompanyBrainContributions(
      buildCompanyBrainContributionReceiptFor(""),
    );
  } catch {
    // Contribution telemetry must never change model execution semantics.
  }
  const providerImageSelection = await providerImageSelectionRead;
  requestStaleRigProviderImageRefresh({
    selection: providerImageSelection,
    turnUsesDeploymentBase:
      rigProviderImageContentSourceImage(logicalSandboxSettings, turn.sandboxBackend) ===
      rigProviderImageContentSourceImage(capabilitySettings, turn.sandboxBackend),
    workspaceId: input.workspaceId,
    versionWorkspaceId: rigMaterialization?.homeWorkspaceId ?? null,
    versionId: rigVersion?.id ?? null,
    start: deps.startRigProviderImageRefresh,
    warn: (message, context) => observability.warn(message, context),
  });
  const verifiedRigProviderImageId =
    providerImageSelection.reason === "selected"
      ? (providerImageSelection.imageId ?? undefined)
      : undefined;
  const runSettings = await runSettingsRead;

  // Multi-provider per-turn routing → the provider gating (compaction mode,
  // hosted web search, encrypted reasoning, context window) the agent and
  // compaction summarizer must use; null falls back to the legacy global
  // client. Resolve against `capabilitySettings` (whose openaiModel is the
  // deployment default), NOT `runSettings`: runSettings.openaiModel is the
  // turn's model, so for a turn ON a registry model the built-in provider
  // would otherwise claim that id (configuredModels builds the built-in's
  // models from openaiModel) and shadow the registry entry — resolving the
  // turn to the built-in (Azure) gating while the global model router routes
  // the name to its registry provider. That mismatch attaches web_search to
  // a chat-only Fireworks model. Resolving against the default-model settings
  // keeps gating consistent with the router. Cost accounting covers registry
  // models via configuredModelPricing.
  //
  // The accepted policy is then projected back onto the resolved shape: a
  // turn frozen before hosted web search was enabled keeps its frozen tool set
  // on every attempt, so recovery never adds a tool mid-turn.
  const resolvedModel = resolveAcceptedTurnModel(runtime, capabilitySettings, turnExecutionPolicy);
  const providerApi = resolvedModel?.provider.api ?? "responses";
  const hostedToolsBillCredits = hostedToolsBillCreditsForTurn(capabilitySettings, {
    accountId: input.accountId,
    chargesOpenGeniCredits: deps.chargesOpenGeniCredits,
  });
  const nativeImageProviderBinding =
    providerApi === "responses"
      ? openAiHostedImageProviderBindingForTurn(
          capabilitySettings,
          resolvedModel,
          hostedToolsBillCredits,
        )
      : null;
  const lazyToolTransport = lazyToolTransportForTurn(resolvedModel);
  // Bind the provider/model catalog's context policy to every model-facing
  // path for this turn. In particular, Codex subscription turns must not
  // inherit the deployment's OpenAI/Azure mode or 1.05M context defaults:
  // raw window, effective ceiling, and auto-compact limit are distinct live
  // catalog values and must reach pre-turn compaction, history guards, and
  // every model call together.
  const turnContextSettings = resolvedModel
    ? settingsWithResolvedModelContext(
        runSettings,
        resolvedModel.configured,
        workspace.settings,
        organizationModelDefaults,
      )
    : runSettings;
  const turnInputBudgetTokens =
    contextInputBudgetTokens(turnContextSettings) || turnContextSettings.contextWindowTokens;
  const modelInputPolicy = modelAttachmentInputPolicyForTurn(
    resolvedModel,
    Math.min(
      turnContextSettings.contextAutoCompactThresholdTokens ?? turnInputBudgetTokens,
      turnInputBudgetTokens,
    ),
  );
  // The shared input policy combines model modality with the supported wire
  // transport, including typed image projection for vision-capable Chat models.
  const supportsImageInput = modelInputPolicy.supportsImageInput;
  media.modelCanReceiveRetainedSessionImages = supportsImageInput;
  // Pre-turn compaction materializes history before any tools are prepared.
  media.recordingAudioReplay = recordingAudioReplayForTurn(resolvedModel ?? null);
  // Attachments never send file bytes; a recording audio excerpt in a tool
  // result does, where this turn's model and route take audio. History and
  // the turn's own requests use the same rule (see agent-build.ts).
  const modelWireInputPolicy = {
    ...modelInputPolicy,
    inputFileMediaTypes: modelInputFileMediaTypesForTurn(
      modelInputPolicy.inputFileMediaTypes,
      resolvedModel,
    ),
  };
  const attachmentProjector = createModelHistoryAttachmentProjector(
    modelInputPolicy,
    objectStorage
      ? async (file) => {
          const object = await retryWhileMissing(async () =>
            objectStorage.getObjectBytes(file.objectKey),
          );
          // Still missing after the visibility wait: the object is gone.
          if (!object) throw new RetainedObjectMissingError();
          return object.bytes;
        }
      : undefined,
    (fileIds) =>
      getFilesForSubject(db, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: fileAuthoritySubjectId,
        fileIds,
      }),
    async (additions) => {
      if (!(await pinHistoryPasteProjections(db, governanceClaims, additions))) {
        throw new TurnAttemptFencedError("Turn lost the attachment projection fence");
      }
    },
  );
  const useReasoningUpdates =
    runSettings.reasoningConfigurationUpdatesEnabled &&
    providerApi === "responses" &&
    (resolvedModel?.provider.id === "codex" || resolvedModel?.provider.id === "openai") &&
    supportsReasoningConfiguration(
      turnExecutionPolicy.upstreamModelId,
      turnExecutionPolicy.reasoningEffort,
    );
  const modelHistoryProjector = async (
    items: Array<Record<string, unknown>>,
    projectionOptions?: Parameters<typeof attachmentProjector>[1],
  ) =>
    projectModelInputForCapabilities(
      projectReasoningConfigurations(
        await attachmentProjector(items, projectionOptions),
        useReasoningUpdates,
      ),
      modelWireInputPolicy,
    );
  const generatedImageHistoryProjector = async (
    items: Array<Record<string, unknown>>,
  ): Promise<Array<Record<string, unknown>>> => {
    collectGeneratedImageReceipts(items, media.generatedImageReceiptsByProviderItemId);
    return projectGeneratedImageHistoryForModel(items);
  };
  // Compaction reads the same form as the turn's own requests, so its request
  // shares their cached prefix and the summarizer sees what the model saw.
  const searchRecords = await searchRecordsRead;
  const compactionModelHistoryProjector = async (items: Array<Record<string, unknown>>) =>
    await modelHistoryProjector(
      projectTurnHistoryForProvider(
        await generatedImageHistoryProjector(restoreGenericDispatchHistoryItems(items)),
        providerApi,
        searchRecords,
      ),
    );
  eventing.modelRunSettings = turnContextSettings;
  // EU-ONLY INFERENCE — the attempt's settings were narrowed right after the
  // claim (settingsWithTurnInferenceResidency), so resolution above already
  // refused a non-EU route; refuse an unresolved one too, before any model call.
  assertTurnModelInferenceResidency({
    settings: capabilitySettings,
    resolvedModel,
    productModelId: turnExecutionPolicy.productModelId,
  });
  // WORKSPACE MODEL POLICY — the authoritative hard gate. Runs immediately
  // after resolution and BEFORE any model call (the compaction summarizer
  // and the main run both come later in this scope), so a blocked
  // provider/model can never be reached through ANY stamp path: explicit
  // turn model, inherited session default, goal-continuation inheritance,
  // or the legacy null-resolution fallback. The frozen execution policy is
  // the attribution source even if an injected test runtime returns no
  // concrete resolved model. Fail-loud, never a silent remap.
  {
    if (workspaceModelPolicy) {
      const verdict = evaluateWorkspaceModelPolicy(workspaceModelPolicy, {
        providerId: turnExecutionPolicy.providerId,
        modelId: turnExecutionPolicy.productModelId,
        // The same cost class the claim bills (`chargesOpenGeniCredits`):
        // the resolved definition when present, else the frozen product id.
        chargesCredits: resolvedModel
          ? modelSpendsCredits(capabilitySettings, resolvedModel.configured)
          : policyChargesCreditsForModel(capabilitySettings, turnExecutionPolicy.productModelId),
        predecessorModelIds: () =>
          policyPredecessorIdsForModel(capabilitySettings, turnExecutionPolicy.productModelId),
      });
      if (!verdict.allowed) {
        throw new WorkspaceModelPolicyBlockedError(
          turnExecutionPolicy.productModelId,
          turnExecutionPolicy.providerId,
          verdict.reason,
        );
      }
    }
  }
  // ROUTE FALLBACK — an organization API-key route may name other routes
  // that serve the same model when its provider account is exhausted. Each
  // candidate passes the same residency and workspace model policy gates as
  // the turn's own route; the session's chosen model and policy never change.
  const modelRouteFallback = await prepareTurnModelRouteFallback({
    db,
    runtime,
    settings: capabilitySettings,
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    policy: turnExecutionPolicy,
    resolvedModel,
    workspaceModelPolicy,
    onStoreError: (error) =>
      observability.warn("model route exhaustion state unavailable", {
        error: error instanceof Error ? error.message : String(error),
      }),
  });
  // A recovered asynchronous video completion is model-visible only after
  // its durable File is present at the exact sandbox path carried by the
  // receipt. Resolve and verify the claimed update before sandbox policy is
  // chosen so this turn cannot remain lazy and expose an absent path.
  for (const update of await systemUpdatesRead) {
    const payload = update.payload as MediaGenerationResult;
    if (payload.type !== "media_generation_result" || payload.status !== "ready") continue;
    const retained = await getGeneratedVideoArtifact(
      db,
      input.workspaceId,
      payload.receipt.artifact.artifactId,
    );
    if (
      !retained ||
      retained.artifact.deletedAt ||
      retained.file.status !== "ready" ||
      retained.file.contentType !== "video/mp4" ||
      retained.file.sizeBytes !== payload.receipt.artifact.originalBytes ||
      retained.file.sha256 !== payload.receipt.artifact.sha256 ||
      retained.artifact.sandboxFilename !== `generated-video-${retained.artifact.id}.mp4`
    ) {
      throw new Error("Generated video completion does not match its retained File");
    }
    requiredGeneratedVideoFiles.push({
      operationId: payload.operationId,
      artifactId: retained.artifact.id,
      fileId: retained.file.id,
      objectKey: retained.file.objectKey,
      sizeBytes: retained.file.sizeBytes,
      sha256: retained.file.sha256,
      filename: retained.artifact.sandboxFilename,
    });
  }

  return {
    ok: {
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
      workspaceCreditModelsAllowed: workspaceCreditSwitchAllows(
        capabilitySettings,
        workspaceModelPolicy?.allowCreditModels,
      ),
      hostedToolsBillCredits,
      recordingMediaRetention: recordingMediaRetention(workspace.settings),
      workspaceSettings: workspace.settings,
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
    },
  };
}

/**
 * Whether the agent has any learning tool the frozen learning policy governs:
 * Knowledge (Knowledge, task notes and instructions) or Skill management.
 * Sessions without an agent configuration keep every tool.
 */
export function agentCanLearn(agent: ClaimTurnOk["session"]["agent"]): boolean {
  return !agent || agent.capabilities.knowledge || agent.capabilities.skills === "manage";
}

/**
 * A read started before the step that awaits it. Its failure is observed
 * there; until then it must not surface as an unhandled rejection (an
 * earlier step may throw first and never await it).
 */
function startedEarly<T>(read: Promise<T>): Promise<T> {
  read.catch(() => undefined);
  return read;
}
