import {
  getWorkspaceVideoGenerationPolicy,
  ImageGenerationCreditError,
  loadWorkspaceVercelAiGatewayCredentialLease,
  getExternalLinkTurnAuthorization,
  getSessionTurnForAttempt,
  ensureSessionReasoningConfiguration,
  ensureSessionAgentInstructions,
  ensureSessionRepositorySkills,
  ensureSessionTurnContextSnapshots,
  type SessionAgentPrompt,
  SUBSCRIPTION_CORE_XAI,
  turnWorkspaceSettingsAccess,
} from "@opengeni/db";
import { subscriptionCoreVideoGenerationCredentialLease } from "../video-generation-subscription-core";
import { lookupKnowledge, workspaceHints } from "./knowledge-context";
import { recoveryAwareSessionInstructions } from "./recovery-warning";
import type { RepositorySkillReaderMode } from "@opengeni/runtime";
import { openSuffixApprovedCallIds } from "../open-suffix-resume";
import {
  formatSkillCatalog,
  skillCatalogEntryIds,
  type AgentPromptToolAvailability,
  type AttemptConnectorActionBinding,
  type BuildAgentOptions,
  CommandCompletionDelivery,
  type ConnectorActionPolicyHooks,
  modelToolTextBudgetBytes,
  type ModelToolResultStore,
  promptSandboxBackend,
  type RepositorySkillsIndex,
  type SandboxFileDownload,
  type TurnSandboxCommandSession,
  workspaceFilesystemLayout,
} from "@opengeni/runtime";
import { claimPendingBackgroundCommandResults } from "@opengeni/db/session-background-commands";
import {
  serviceTierForLatencyMode,
  WORKSPACE_GATEWAY_PROVIDER_ID,
  configuredProviders,
  type Settings,
} from "@opengeni/config";
import { type CodexRequestContext, supportsReasoningConfiguration } from "@opengeni/codex";
import { executeCoreXaiImageGeneration } from "../xai-image-generation";
import { createSessionCredentialEnvironment, rigProviderImageContentHash } from "@opengeni/core";
import {
  admitVideoGenerationRequest,
  managedVideoGenerationCredentialLease,
  type VideoGenerationCredentialLease,
} from "../video-generation-admission";
import { VideoReferenceInputError } from "../video-reference-staging";
import { createVideoGenerationToolAdapter } from "../video-generation-availability";
import { rigProviderImageContentSourceImage } from "@opengeni/core";
import type { TurnActivityServices as ActivityServices, RunAgentTurnInput } from "../types";
import { recordTurnStartupPhase } from "../../observability-metrics";
import { waitForTurnOperation } from "./sandbox-provision";
import { publishStartupProgress } from "./model-usage";
import { summarizeCompanyBrainContributions } from "../../model-context-contributions";
import { createTurnCredentialLeases } from "./credential-leases";
import { createTurnMediaArtifacts } from "./media-artifacts";
import { modelInputFileMediaTypesForTurn } from "./recording-media-policy";
import {
  executeGatewayImageGeneration,
  GatewayImageApiError,
  imageGenerationCreditRefusedResult,
  imageGenerationProviderFailedResult,
  managedImageGenerationCredential,
  reportImageGenerationProviderFailure,
} from "../gateway-image-generation";
import {
  executeCodexImageGeneration,
  executeCoreCodexImageGeneration,
} from "../codex-image-generation";
import {
  ImageGenerationReferenceError,
  resolveImageGenerationReferencesForTool,
} from "../image-generation-references";
import { SandboxChannelAService } from "@opengeni/runtime/sandbox";
import { managedCodemodeClientDownload } from "./codemode-client-download";
import { personalGitHubLoginForTurn } from "./personal-github-login";
import { withSandboxStartupPhases } from "./sandbox-startup-phase";
import { promptEpochSkillVersions } from "./prompt-epoch";
import {
  VideoGenerationRejectedResult,
  promptEpochModelKey,
  resolveAgentToolFamilies,
  type VideoGenerationPolicy,
} from "@opengeni/contracts";
import { sessionStartedUnattended, sessionUnattendedNow } from "./unattended";

import {
  structuredToolTransportForTurn,
  connectedSubscriptionImageGenerationAuthority,
  openingToolNamesForTurn,
  textVerbosityForTurn,
  reasoningSummaryForTurn,
} from "./tool-policy";
import type { ClaimTurnOk } from "./claim";
import type { GovernanceModelOk } from "./governance-model";
import type { CompactionPrepOk } from "./compaction-prep";
import type { runtimeResourcesForTurn } from "./file-resources";
import type { sandboxArtifactRuntimeAdmission } from "./sandbox-route";
import type { sandboxEnvironmentForRun } from "../environment";
import type {
  AttemptIdentityState,
  EventingState,
  ProviderTurnState,
  SandboxRuntimeState,
} from "./turn-context";
import { SESSION_TITLE_MODEL_TOOL_NAME } from "./session-title";
import {
  configuredToolDecisionModel,
  configuredToolMeaningRanker,
  recordToolDecisionUsage,
  TOOL_SELECTION_FALLBACK_METRIC,
  toolSelectionFallbackReason,
} from "./tool-discovery";
import { resolveTurnSandboxAccess } from "./turn-sandbox-access";
import { resolveVideoReferenceSandboxAccess } from "./video-reference-sandbox";
import { turnWebSearchPlan } from "./web-search";
import {
  decisionModelProcessingResidency,
  gateImageGenerationOption,
  gateVideoGenerationOption,
  imageGenerationRoute,
  videoGenerationRoute,
} from "./side-feature-gates";
import {
  attemptQuestionVaultValidator,
  createAttemptSecretResolver,
  secretsCapabilityEnabled,
  type AttemptVaultAccess,
} from "./secret-resolver";
import { attemptSecretOutputRedaction } from "./secret-output-redaction";

export type BuildTurnAgentDeps = {
  knowledgeSources?: readonly string[];
  /** Connected-vault providers and the shared read budget for this attempt. */
  vaultAccess: AttemptVaultAccess;
  skillCatalog: NonNullable<BuildAgentOptions["skillCatalog"]>;
  mcpServers: Settings["mcpServers"];
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  runtime: ActivityServices["runtime"];
  objectStorage: ActivityServices["objectStorage"];
  observability: ActivityServices["observability"];
  cancellationSignal: AbortSignal | undefined;
  runtimeCancellationSignal: AbortSignal | undefined;
  eventing: EventingState;
  attempt: AttemptIdentityState;
  sandboxState: SandboxRuntimeState;
  providerTurn: ProviderTurnState;
  media: ReturnType<typeof createTurnMediaArtifacts>;
  /** Keeps tool results larger than the model may see inline; see tool-result-store.ts. */
  toolResultStore: ModelToolResultStore;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  turn: ClaimTurnOk["turn"];
  session: ClaimTurnOk["session"];
  /** The agent revision in the system prompt; null for chats without one. */
  agentPrompt: SessionAgentPrompt | null;
  fileAuthoritySubjectId: ClaimTurnOk["fileAuthoritySubjectId"];
  capabilitySettings: ClaimTurnOk["capabilitySettings"];
  humanInputResume: ClaimTurnOk["humanInputResume"];
  turnExecutionPolicy: ClaimTurnOk["turnExecutionPolicy"];
  runSettings: GovernanceModelOk["runSettings"];
  logicalSandboxSettings: GovernanceModelOk["logicalSandboxSettings"];
  verifiedRigProviderImageId: GovernanceModelOk["verifiedRigProviderImageId"];
  resolvedModel: GovernanceModelOk["resolvedModel"];
  nativeImageProviderBinding: GovernanceModelOk["nativeImageProviderBinding"];
  lazyToolTransport: GovernanceModelOk["lazyToolTransport"];
  modelInputPolicy: GovernanceModelOk["modelInputPolicy"];
  supportsImageInput: GovernanceModelOk["supportsImageInput"];
  agentHumanInputEnabled: GovernanceModelOk["agentHumanInputEnabled"];
  workspaceAgentInstructions: GovernanceModelOk["workspaceAgentInstructions"];
  workspaceAgentIdentity: GovernanceModelOk["workspaceAgentIdentity"];
  workspaceGovernance: GovernanceModelOk["workspaceGovernance"];
  personalInstructions: GovernanceModelOk["personalInstructions"];
  structuredWorkspacePolicyActive: GovernanceModelOk["structuredWorkspacePolicyActive"];
  workspaceCreditModelsAllowed: GovernanceModelOk["workspaceCreditModelsAllowed"];
  hostedToolsBillCredits: GovernanceModelOk["hostedToolsBillCredits"];
  workspaceMemory: GovernanceModelOk["workspaceMemory"];
  rigVersion: GovernanceModelOk["rigVersion"];
  rigName: GovernanceModelOk["rigName"];
  buildCompanyBrainContributionReceiptFor: GovernanceModelOk["buildCompanyBrainContributionReceiptFor"];
  promptCacheKey: CompactionPrepOk["promptCacheKey"];
  runtimeResources: ReturnType<typeof runtimeResourcesForTurn>;
  /** Repositories removed from the chat whose sandbox folders are removed before this turn. */
  repositoryRemoval?: BuildAgentOptions["repositoryRemoval"] | null;
  sandboxEnvironment: Record<string, string>;
  sandboxArtifactRuntime: ReturnType<typeof sandboxArtifactRuntimeAdmission>;
  sandboxGitToken: string | undefined;
  sandboxGitTokens: Record<string, string> | undefined;
  sandboxGitCredentialBindings: Awaited<
    ReturnType<typeof sandboxEnvironmentForRun>
  >["gitCredentialBindings"];
  sandboxCodemodeToken: string | undefined;
  fileResourceDownloads: SandboxFileDownload[];
  attemptConnectorActionBindings: readonly AttemptConnectorActionBinding[];
  connectorActionPolicy: ConnectorActionPolicyHooks;
  trigger: ClaimTurnOk["trigger"];
  preparationIndependentToolNames: readonly string[];
  /** The attempt's tool catalog includes the Jev-backed code_search tool. */
  codeSearchAvailable: boolean;
  /**
   * Frozen clause availability for the modular instructions; undefined for
   * sessions without an agent configuration. Rendering input only.
   */
  promptToolAvailability?: AgentPromptToolAvailability | undefined;
  /** Durable router use, read once with the tool runtime. */
  toolRouterInHistory: boolean;
  /** False when nothing this attempt attaches is deferred (see turnToolRouterExpected). */
  toolRouterExpected: boolean;
  /** The session's frozen first-request tools revision (settleSessionFirstRequestToolsRevision). */
  firstRequestToolsRevision: number;
  /** How `repository_skill_read` is offered, from the chat's prompt epoch (repository-skill-reader.ts); omitted: listed. */
  repositorySkillReader?: RepositorySkillReaderMode | undefined;
  videoGenerationAcceptancesByCallId: Map<string, { operationId: string; requestDigest: string }>;
  activeSandboxBackend: Settings["sandboxBackend"] | undefined;
  groupBoxBackend: Settings["sandboxBackend"];
  /** The repository skill index would prepare the workspace before the model. */
  deferRepositorySkillIndex: boolean;
  postToolPreparationStartedAt: number;
  /** When set, the "tools" startup step is still open and settles at the eager list join. */
  toolsStepStartedAt?: number | null;
  codexContext: CodexRequestContext | null;
  /** Replaces chosen tool results the model reads (same-turn-repository-attach.ts). */
  toolResultFollowUp?: BuildAgentOptions["toolResultFollowUp"];
};

export async function buildTurnAgent(deps: BuildTurnAgentDeps) {
  const {
    mcpServers,
    input,
    db,
    bus,
    runtime,
    objectStorage,
    observability,
    cancellationSignal,
    runtimeCancellationSignal,
    eventing,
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
    workspaceMemory,
    rigVersion,
    rigName,
    buildCompanyBrainContributionReceiptFor,
    promptCacheKey,
    runtimeResources,
    repositoryRemoval,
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
    codeSearchAvailable,
    promptToolAvailability,
    toolRouterInHistory,
    toolRouterExpected,
    firstRequestToolsRevision,
    repositorySkillReader,
    videoGenerationAcceptancesByCallId,
    activeSandboxBackend,
    groupBoxBackend,
    postToolPreparationStartedAt,
    codexContext,
    toolsStepStartedAt,
    toolResultFollowUp,
  } = deps;
  const preparedTools = eventing.preparedTools!;
  // Durable recovery truth is read for every attempt, including reconstruction
  // after compaction. It is never inferred from transcript tool successes.
  const sessionInstructions = await recoveryAwareSessionInstructions(
    db,
    input.workspaceId,
    session,
  );

  const missingSessionTitleHint = preparationIndependentToolNames.includes(
    SESSION_TITLE_MODEL_TOOL_NAME,
  );
  // Clone-onto-real-disk hazard (Case B). A session keeps its CLOUD HOME
  // backend (runSettings.sandboxBackend, e.g. "modal") but its ACTIVE sandbox
  // may have been swapped to a connected machine (active_sandbox_id → a
  // selfhosted lease). buildAgent's repository-clone lifecycle hook keys off
  // the EFFECTIVE backend; if we let it default to the home backend it would
  // `git clone` a private GitHub-App repo onto the user's REAL disk. So pass
  // "selfhosted" through when the active sandbox is a connected machine;
  // otherwise leave it undefined so buildAgent defaults to the home backend
  // (byte-for-byte unchanged cloud behavior). `activeSandboxBackend` was
  // resolved ONCE at turn start (above) via resolveActiveSandboxBackend (the
  // tested gate) and is reused here — resolving once is correct because the
  // clone hook runs at beforeAgentStart, so a mid-turn swap can't affect it.
  // Fallback mode (the default) keeps hosted search exactly as resolved; the
  // operator's `replace` mode withholds it in favour of provider tools, and
  // so does a turn whose hosted search would run on Opengeni's bill.
  const hostedWebSearch = turnWebSearchPlan(
    resolvedModel,
    runSettings,
    deps.workspaceCreditModelsAllowed,
    deps.hostedToolsBillCredits,
  ).hostedWebSearch;
  const resolveImageReferences = async (
    references: Parameters<typeof resolveImageGenerationReferencesForTool>[0]["references"],
  ) =>
    await resolveImageGenerationReferencesForTool({
      db,
      objectStorage: objectStorage!,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      subjectId: fileAuthoritySubjectId,
      references,
      readSandboxFile: async (path, maxBytes) => {
        const imageReferenceSandbox = await resolveTurnSandboxAccess(
          sandboxState,
          media.sdkOwnedSandboxSession,
          "Sandbox image reference is unavailable",
        );
        const relativePath = path.slice("/workspace/".length);
        const channel = new SandboxChannelAService({
          session: imageReferenceSandbox.session,
          workspaceRoot: "/workspace",
          leaseEpoch: imageReferenceSandbox.leaseEpoch,
        });
        const read = await channel.fsRead({
          path: relativePath,
          encoding: "base64",
          maxBytes,
        });
        if (read.truncated) {
          throw new ImageGenerationReferenceError(
            "reference_too_large",
            "The sandbox image reference exceeds the per-image byte limit.",
          );
        }
        return new Uint8Array(Buffer.from(read.content, "base64"));
      },
    });
  const unrestrictedImageGenerationOption: Pick<BuildAgentOptions, "imageGeneration"> = (() => {
    // Never expose a paid image operation unless its permanent artifact can
    // be committed. Failing after provider execution would leave an
    // unrecoverable outcome-unknown operation with no user-visible image.
    if (!objectStorage || !resolveAgentToolFamilies(session.agent).media) return {};
    if (nativeImageProviderBinding) {
      media.nativeImageGenerationRetention = {
        ...nativeImageProviderBinding,
        sessionId: input.sessionId,
        turnId: turn.id,
        attemptId: input.attemptId,
      };
      return { imageGeneration: { kind: "native_hosted" } };
    }

    if (resolvedModel?.provider.kind === "codex-subscription") {
      // A turn placed by the shared core funds its image operations through
      // core operation leases on its own connection, never the legacy tables.
      const core = providerTurn.codexSubscriptionCore;
      if (core) {
        const executionGeneration = leases.codex.generation;
        if (!codexContext || executionGeneration === null) return {};
        return {
          imageGeneration: {
            kind: "provider_adapter",
            execute: async ({ prompt, references }, { toolCallId }) => {
              const referenceResolution = await resolveImageReferences(references);
              if (referenceResolution.status === "rejected") return referenceResolution.result;
              const receipt = await executeCoreCodexImageGeneration({
                db,
                settings: capabilitySettings,
                objectStorage,
                core,
                executionGeneration,
                clientVersion: codexContext.clientVersion,
                assertChatLease: () => leases.codex.assertCurrentForDispatch(),
                assertCreditAdmission: async () => {
                  await codexContext.getToken();
                  await codexContext.beforeProviderDispatch?.();
                },
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: turn.id,
                attemptId: input.attemptId,
                toolCallId,
                prompt,
                references: referenceResolution.references,
                ...(runtimeCancellationSignal ? { abortSignal: runtimeCancellationSignal } : {}),
              });
              media.rememberGeneratedImageCreatedThisTurn(receipt);
              await media.materializeGeneratedImage(receipt);
              return receipt;
            },
          },
        };
      }
      const imageAuthority = connectedSubscriptionImageGenerationAuthority(
        codexContext,
        providerTurn.effectiveCodexCredentialId,
      );
      if (!imageAuthority) return {};
      return {
        imageGeneration: {
          kind: "provider_adapter",
          execute: async ({ prompt, references }, { toolCallId }) => {
            const referenceResolution = await resolveImageReferences(references);
            if (referenceResolution.status === "rejected") return referenceResolution.result;
            const receipt = await executeCodexImageGeneration({
              db,
              objectStorage,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
              toolCallId,
              prompt,
              references: referenceResolution.references,
              credentialId: imageAuthority.credentialId,
              codexContext: imageAuthority.credentialContext,
              ...(runtimeCancellationSignal ? { abortSignal: runtimeCancellationSignal } : {}),
            });
            media.rememberGeneratedImageCreatedThisTurn(receipt);
            await media.materializeGeneratedImage(receipt);
            return receipt;
          },
        },
      };
    }

    if (resolvedModel?.provider.kind === "xai-subscription") {
      // A SuperGrok turn placed by the shared core generates images on its own
      // placed connection under an `image` operation lease; the session
      // binding is never touched. A turn without a core placement offers no
      // image tool.
      const core = providerTurn.xaiSubscriptionCore;
      if (core) {
        const executionGeneration = leases.xai.generation;
        if (executionGeneration === null) return {};
        return {
          imageGeneration: {
            kind: "provider_adapter",
            execute: async ({ prompt, references }, { toolCallId }) => {
              const referenceResolution = await resolveImageReferences(references);
              if (referenceResolution.status === "rejected") return referenceResolution.result;
              const receipt = await executeCoreXaiImageGeneration({
                db,
                settings: capabilitySettings,
                objectStorage,
                core,
                executionGeneration,
                assertChatLease: () => leases.xai.assertCurrentForDispatch(),
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: turn.id,
                attemptId: input.attemptId,
                toolCallId,
                prompt,
                references: referenceResolution.references,
                ...(runtimeCancellationSignal ? { abortSignal: runtimeCancellationSignal } : {}),
              });
              media.rememberGeneratedImageCreatedThisTurn(receipt);
              await media.materializeGeneratedImage(receipt);
              return receipt;
            },
          },
        };
      }
      return {};
    }

    // The workspace's own Gateway key pays first. Otherwise the deployment's
    // Gateway key generates the image on Opengeni credits, like credit-funded
    // video, unless the operator or the workspace turned that off. The
    // workspace key is a provider, not a model: look it up by provider id.
    const gateway = configuredProviders(capabilitySettings).find(
      (provider) => provider.id === WORKSPACE_GATEWAY_PROVIDER_ID,
    );
    const route =
      gateway?.kind === "vercel-gateway-workspace" && gateway.apiKey
        ? {
            apiKey: gateway.apiKey,
            modelId: capabilitySettings.imageGenerationModel,
            pricedCostMicros: 0,
          }
        : deps.workspaceCreditModelsAllowed === false
          ? null
          : managedImageGenerationCredential(capabilitySettings);
    if (!route) return {};
    return {
      imageGeneration: {
        kind: "provider_adapter",
        execute: async ({ prompt, references }, { toolCallId }) => {
          const referenceResolution = await resolveImageReferences(references);
          if (referenceResolution.status === "rejected") return referenceResolution.result;
          let receipt: Awaited<ReturnType<typeof executeGatewayImageGeneration>>;
          try {
            receipt = await executeGatewayImageGeneration({
              db,
              objectStorage,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              attemptId: input.attemptId,
              apiKey: route.apiKey,
              modelId: route.modelId,
              ...(route.pricedCostMicros > 0
                ? {
                    pricedCostMicros: route.pricedCostMicros,
                    creditUsageModelId: turnExecutionPolicy.productModelId,
                  }
                : {}),
              prompt,
              references: referenceResolution.references,
              toolCallId,
              ...(runtimeCancellationSignal ? { abortSignal: runtimeCancellationSignal } : {}),
            });
          } catch (error) {
            // Credits refused the image before any provider request: tell the
            // agent plainly so it can tell the person, instead of failing.
            if (error instanceof ImageGenerationCreditError) {
              return imageGenerationCreditRefusedResult(error);
            }
            // The image provider answered without an image (out of credit,
            // rate limited, refused, down). That is this tool's failure, not
            // the chat model's: the agent gets a plain reason and the turn
            // continues. Nothing is debited and no credits stay held.
            if (error instanceof GatewayImageApiError) {
              const result = imageGenerationProviderFailedResult(error);
              reportImageGenerationProviderFailure(observability, {
                error,
                result,
                modelId: route.modelId,
                funding: route.pricedCostMicros > 0 ? "opengeni_credits" : "workspace_gateway",
              });
              return result;
            }
            throw error;
          }
          media.rememberGeneratedImageCreatedThisTurn(receipt);
          await media.materializeGeneratedImage(receipt);
          return receipt;
        },
      },
    };
  })();
  const imageGenerationOption = gateImageGenerationOption(
    runSettings,
    imageGenerationRoute({
      nativeHosted: Boolean(nativeImageProviderBinding),
      providerKind: resolvedModel?.provider.kind,
    }),
    unrestrictedImageGenerationOption,
  );
  // The video tools are attached whenever the deployment has object storage,
  // a sandbox and the agent has the media tools, whatever the workspace's
  // policy. Each call reads the live policy and credential, so a turn that
  // turns video on can use it, and while video is off the tools answer
  // plainly (with who can turn it on) instead of being missing.
  const resolveVideoGenerationCredential = async (
    policy: VideoGenerationPolicy,
  ): Promise<VideoGenerationCredentialLease | null> => {
    if (policy.fundingSource === "opengeni_credits") {
      // Credit-funded video honors the workspace switch that turns Opengeni
      // credits off.
      return deps.workspaceCreditModelsAllowed === false
        ? null
        : managedVideoGenerationCredentialLease(eventing.modelRunSettings);
    }
    if (policy.fundingSource === "workspace_gateway") {
      const workspaceCredential = await loadWorkspaceVercelAiGatewayCredentialLease(
        db,
        eventing.modelRunSettings,
        input.workspaceId,
      );
      return workspaceCredential
        ? { fundingSource: "workspace_gateway", ...workspaceCredential }
        : null;
    }
    if (!eventing.modelRunSettings.supergrokSubscriptionEnabled) return null;
    // After the receipt: a shared connection for the session's owner,
    // referenced (never copied) by the operation (EP-T17/EP-N12), only while
    // the deployment enables SuperGrok subscriptions.
    return await subscriptionCoreVideoGenerationCredentialLease(
      db,
      eventing.modelRunSettings,
      SUBSCRIPTION_CORE_XAI,
      policy.fundingSource,
      {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      },
    );
  };
  // The one live read of the video policy: each tool call reads it, never the
  // turn's startup. The EU gate below reads the same way when EU applies.
  const readVideoGenerationPolicy = () => getWorkspaceVideoGenerationPolicy(db, input.workspaceId);
  const unrestrictedVideoGenerationOption: Pick<BuildAgentOptions, "videoGeneration"> =
    !objectStorage ||
    eventing.modelRunSettings.sandboxBackend === "none" ||
    !resolveAgentToolFamilies(session.agent).media
      ? {}
      : {
          videoGeneration: createVideoGenerationToolAdapter({
            settings: eventing.modelRunSettings,
            workspaceId: input.workspaceId,
            creditModelsAllowed: deps.workspaceCreditModelsAllowed !== false,
            // Who can turn video on: someone who uses Opengeni through
            // another product has no Settings page; whether this turn's app
            // actions can change the workspace's settings is decided live.
            external: (
              turn.initiatingHumanSubjectId ??
              (turn.initiator?.kind === "subject" ? turn.initiator.subjectId : "")
            ).startsWith("external_user:"),
            settingsAccess: () =>
              turnWorkspaceSettingsAccess(db, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                turnId: turn.id,
              }),
            readPolicy: readVideoGenerationPolicy,
            resolveCredential: resolveVideoGenerationCredential,
            admit: async ({ policy, credential, toolInput, toolCallId }) => {
              const referenceSandbox = await resolveVideoReferenceSandboxAccess(
                toolInput,
                sandboxState,
                media.sdkOwnedSandboxSession,
              );
              const fence = eventing.toolCancellationFenceRef.current;
              if (referenceSandbox && !fence) {
                throw new Error("Video reference command fence is unavailable");
              }
              let accepted: Awaited<ReturnType<typeof admitVideoGenerationRequest>>;
              try {
                accepted = await admitVideoGenerationRequest({
                  db,
                  storage: objectStorage,
                  settings: eventing.modelRunSettings,
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: turn.id,
                  attemptId: input.attemptId,
                  toolCallId,
                  toolInput,
                  policy,
                  credential,
                  ...(referenceSandbox && fence
                    ? {
                        runCommand: async (command) =>
                          await fence.runSandboxCommandStructured(
                            referenceSandbox.session as TurnSandboxCommandSession,
                            {
                              ...command,
                            },
                          ),
                      }
                    : {}),
                  ...(runtimeCancellationSignal ? { signal: runtimeCancellationSignal } : {}),
                });
              } catch (error) {
                if (error instanceof VideoReferenceInputError) {
                  return VideoGenerationRejectedResult.parse({
                    schemaVersion: 1,
                    status: "rejected",
                    code: error.code,
                    message: error.message,
                    operationCreated: false,
                  });
                }
                throw error;
              }
              videoGenerationAcceptancesByCallId.set(toolCallId, {
                operationId: accepted.operationId,
                requestDigest: accepted.requestDigest,
              });
              return accepted.receipt;
            },
          }),
        };
  // EU-only inference: no video route is EU, so under EU the tools are not
  // offered; each call also checks the route its live funding policy names.
  const videoGenerationOption = gateVideoGenerationOption(
    runSettings,
    async () => videoGenerationRoute((await readVideoGenerationPolicy()).fundingSource),
    unrestrictedVideoGenerationOption,
  );
  const serviceTier = serviceTierForLatencyMode(
    turnExecutionPolicy.providerId,
    turnExecutionPolicy.latencyMode,
  );
  const textVerbosity = textVerbosityForTurn(resolvedModel, turnExecutionPolicy.upstreamModelId);
  const reasoningSummary = reasoningSummaryForTurn(
    resolvedModel,
    turnExecutionPolicy.latencyMode,
    runSettings.reasoningSummaries,
  );
  // The calls this resume runs as approved: its trigger's and every sibling
  // approval of the same pause decided before it began.
  const approvedToolCallIds = await openSuffixApprovedCallIds({
    db,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    turnId: turn.id,
    trigger,
  });
  // Where this turn's workspace is. The layout below and the agent's manifest
  // are both built from it, so the model reads the workspace the box applies.
  const workspacePlacement = {
    ...(activeSandboxBackend ? { activeSandboxBackend } : {}),
    ...(activeSandboxBackend === "selfhosted" && sandboxState.machinePrimarySession
      ? { sandboxWorkspaceRoot: sandboxState.machinePrimarySession.workspaceRoot }
      : {}),
  };
  // The eager MCP tool lists ran alongside the reads and writes above. Join
  // them here, before the Agent exists, so the first request carries exactly
  // the same tools and a required server's failure still fails the turn
  // before any model call.
  if (preparedTools.eagerToolsListed) {
    const toolListJoinStartedAt = performance.now();
    let toolListJoinOutcome: "completed" | "failed" = "completed";
    try {
      await waitForTurnOperation(preparedTools.eagerToolsListed, cancellationSignal, undefined);
    } catch (error) {
      toolListJoinOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "tool_list_join",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: toolListJoinOutcome,
        durationSeconds: (performance.now() - toolListJoinStartedAt) / 1_000,
      });
      if (toolsStepStartedAt != null) {
        await publishStartupProgress(eventing, [
          {
            type:
              toolListJoinOutcome === "completed"
                ? "turn.startup.phase.completed"
                : "turn.startup.phase.failed",
            payload: {
              phase: "tools",
              durationMs: Math.max(0, Math.round(performance.now() - toolsStepStartedAt)),
            },
          },
        ]);
      }
    }
  }
  // A standalone checkpoint should preserve the latest hints without
  // inventing a new selection for a turn with no user message.
  const knowledgeHints =
    turn.source === "compaction"
      ? undefined
      : workspaceHints({
          repositories: runtimeResources.filter((resource) => resource.kind === "repository")
            .length,
          skills: deps.skillCatalog.length,
          sources: deps.knowledgeSources ?? [],
          pointers:
            session.agent?.capabilities.knowledge && turn.source === "user"
              ? await lookupKnowledge({
                  turn,
                  trigger,
                  servers: preparedTools.mcpServers,
                  configs: mcpServers,
                  signal: cancellationSignal,
                })
              : [],
        });
  // The Skill index, governance and the active workspace's layout reach the
  // model as durable history items before the first turn that sees a new
  // value, never in the system prompt, so a change (governance changes with
  // who starts a turn; the layout names the machine's root, so moving the
  // session adds an item) does not rewrite text that earlier requests sent,
  // which invalidated the whole cached history. A move within a turn is
  // reported by its own tool result; the turn keeps its snapshot. These and the turn’s
  // discovery hints are frozen under one attempt fence, in one transaction.
  const { skillCatalog: modelVisibleSkillCatalogText } = await ensureSessionTurnContextSnapshots(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      expectedExecutionGeneration: turn.executionGeneration,
      expectedAttemptId: input.attemptId,
      catalog: formatSkillCatalog(deps.skillCatalog),
      // A configured agent with no Skill gets no empty index (it would only
      // say there are none); an earlier non-empty index is still replaced.
      omitEmptyCatalog: session.agent != null && deps.skillCatalog.length === 0,
      governance: workspaceGovernance ?? null,
      ...(knowledgeHints !== undefined ? { knowledgeHints } : {}),
      // The person's own instructions, in their own item after governance
      // (which wins on conflict); another person starting a turn adds a short item.
      personalInstructions,
      layout: workspaceFilesystemLayout(eventing.modelRunSettings, runtimeResources, {
        ...workspacePlacement,
        homeSandboxBackend: runSettings.sandboxBackend,
        ...(session.agent ? { renderer: session.agent.renderer } : {}),
        ...(activeSandboxBackend !== "selfhosted" && sandboxGitCredentialBindings
          ? { gitCredentialBindings: sandboxGitCredentialBindings }
          : {}),
        // Fixed for the machine's agent, so the layout item changes only when
        // the session moves or the agent is upgraded, never per command.
        ...(activeSandboxBackend === "selfhosted" &&
        sandboxState.machinePrimarySession?.githubGatewayProxySupported === true
          ? { connectedMachineGitHubGateway: true }
          : {}),
      }),
      // The session's instructions live in its prompt epoch's system prompt;
      // a change since then (for example through updateSessionAgent) arrives
      // as one developer item before this turn, and compaction folds it into
      // the next epoch's system prompt. A Skill whose files changed since the
      // model was told about it (updateSessionSkills, a saved revision, a
      // release of a bundled Skill) is named in one developer item.
      promptEpoch: {
        modelKey: promptEpochModelKey(turnExecutionPolicy),
        sessionInstructions: session.instructions ?? null,
        skills: promptEpochSkillVersions(deps.skillCatalog),
      },
    },
  );
  // An agent edit made since this chat's system prompt was built reaches the
  // model the same way, so the cached prompt stays intact until compaction
  // folds it in. A deleted agent continues as a plain chat.
  if (agentPrompt) {
    await ensureSessionAgentInstructions(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      expectedExecutionGeneration: turn.executionGeneration,
      expectedAttemptId: input.attemptId,
      prompt: agentPrompt,
    });
  }
  eventing.modelVisibleSkillIds = skillCatalogEntryIds(
    modelVisibleSkillCatalogText,
    deps.skillCatalog,
  );
  try {
    eventing.companyBrainContextContributions = summarizeCompanyBrainContributions(
      buildCompanyBrainContributionReceiptFor(modelVisibleSkillCatalogText),
    );
  } catch {
    // Contribution telemetry must never change model execution semantics.
  }
  recordTurnStartupPhase(observability, {
    phase: "post_tool_preparation",
    provider: turnExecutionPolicy.providerId,
    backend: activeSandboxBackend ?? groupBoxBackend,
    outcome: "completed",
    durationSeconds: (performance.now() - postToolPreparationStartedAt) / 1_000,
  });
  const linkedToolAuthority = await getExternalLinkTurnAuthorization(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
    },
    turn.id,
  );
  if (linkedToolAuthority && !linkedToolAuthority.authorized)
    throw new Error("Native identity link was revoked");
  const useReasoningUpdates =
    eventing.modelRunSettings.reasoningConfigurationUpdatesEnabled &&
    resolvedModel?.provider.api === "responses" &&
    (resolvedModel.provider.id === "codex" || resolvedModel.provider.id === "openai") &&
    supportsReasoningConfiguration(
      turnExecutionPolicy.upstreamModelId,
      turnExecutionPolicy.reasoningEffort,
    );
  const requestReasoningEffort =
    useReasoningUpdates &&
    supportsReasoningConfiguration(
      turnExecutionPolicy.upstreamModelId,
      turnExecutionPolicy.reasoningEffort,
    )
      ? await ensureSessionReasoningConfiguration(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          turnId: turn.id,
          expectedExecutionGeneration: turn.executionGeneration,
          expectedAttemptId: input.attemptId,
          effort: turnExecutionPolicy.reasoningEffort,
        })
      : turnExecutionPolicy.reasoningEffort;
  // Codemode runs from a shell: a configured session with no sandbox or
  // Connected Machine this turn gets neither the client nor its guidance,
  // unless `run_on` can open a Codemode-enabled shell on another machine.
  const codemodeToken =
    session.agent &&
    (activeSandboxBackend ?? groupBoxBackend) === "none" &&
    !resolveAgentToolFamilies(session.agent).allowsFirstPartyTool("run_on")
      ? undefined
      : sandboxCodemodeToken;
  // Managed boxes fetch the release's Codemode client in one setup command.
  const codemodeClientDownload =
    activeSandboxBackend !== "selfhosted" && codemodeToken
      ? await withSandboxStartupPhases(
          {
            observability,
            provider: turnExecutionPolicy.providerId,
            backend: activeSandboxBackend ?? groupBoxBackend,
            publish: eventing.publish,
            publishInBackground: eventing.publishInBackground,
          },
          (measure) =>
            measure("client_publication", () =>
              managedCodemodeClientDownload({
                settings: eventing.modelRunSettings,
                objectStorage,
                activeSandboxBackend: activeSandboxBackend ?? groupBoxBackend,
              }),
            ),
        )
      : undefined;
  // One resolver per attempt, shared by exec references and the credential
  // profile so approvals, audit and caching stay consistent.
  // Every value it delivers is hidden in later tool results.
  const secretOutputRedaction = attemptSecretOutputRedaction(eventing, db, input);
  const attemptResolver = secretOutputRedaction.wrapResolver(
    createAttemptSecretResolver({
      db,
      bus,
      settings: eventing.modelRunSettings,
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      turnId: turn.id,
      attemptId: input.attemptId,
      executionGeneration: turn.executionGeneration,
      agent: session.agent,
      vaultAccess: deps.vaultAccess,
    }),
  );
  // Prompt text only: the repositories module names the person's login for
  // repositories mounted as them in a managed sandbox. Best effort and never
  // an authority; a failed read only drops the login from that turn's prompt.
  // It follows the kind of compute the system prompt describes, so a move to
  // another machine neither adds nor drops it.
  const promptBackend = promptSandboxBackend(
    eventing.modelRunSettings,
    activeSandboxBackend,
    runSettings.sandboxBackend,
  );
  const personalGitHubLogin =
    session.agent &&
    promptBackend !== "none" &&
    runtimeResources.some(
      (resource) =>
        resource.kind === "repository" &&
        (resource as { connectionType?: string }).connectionType === "github_personal",
    )
      ? await personalGitHubLoginForTurn(db, turn.personalConnectionDelegations)
      : undefined;
  const agent = (() => {
    const agentConstructionStartedAt = performance.now();
    let agentConstructionOutcome: "completed" | "failed" = "completed";
    try {
      // Approval policy must use the same accepted account identities as tool
      // preparation. Keep the separately resolved model/sandbox settings intact.
      return runtime.buildAgent({ ...eventing.modelRunSettings, mcpServers }, runtimeResources, {
        // The session's durable backend: the route rewrites the settings'
        // backend, and the system prompt must not follow it (promptSandboxBackend).
        homeSandboxBackend: runSettings.sandboxBackend,
        ...(linkedToolAuthority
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
                  current.executionGeneration !== turn.executionGeneration
                )
                  throw new Error("The linked agent attempt is no longer authorized");
              },
            }
          : {}),
        ...(preparedTools.inputWaitYield ? { inputWaitYield: preparedTools.inputWaitYield } : {}),
        modelToolResultStore: toolResultStore,
        toolOutputSecretRedaction: secretOutputRedaction,
        ...(session.agent
          ? {
              agentConfig: session.agent,
              toolRouterInHistory,
              ...(toolRouterExpected ? {} : { toolRouterExpected: false }),
            }
          : {}),
        ...(firstRequestToolsRevision > 0 ? { firstRequestToolsRevision } : {}),
        ...(agentPrompt?.instructions ? { agentInstructions: agentPrompt.instructions } : {}),
        ...(personalGitHubLogin ? { personalGitHubLogin } : {}),
        ...(session.agent && promptToolAvailability
          ? { agentPromptToolAvailability: promptToolAvailability }
          : {}),
        reasoningEffort: requestReasoningEffort,
        ...(reasoningSummary ? { reasoningSummary } : {}),
        latencyMode: turnExecutionPolicy.latencyMode,
        ...(serviceTier ? { serviceTier } : {}),
        ...(textVerbosity ? { textVerbosity } : {}),
        ...(humanInputResume ? { humanInputResponse: humanInputResume } : {}),
        humanInputEnabled: agentHumanInputEnabled,
        // Frozen at create: only a child session has a parent agent to answer.
        subSession: session.nestedAgentDepth > 0,
        // Frozen at create: what the model is told and which tools it has.
        ...(sessionStartedUnattended(session) ? { unattended: true } : {}),
        // The current setting: approvals and questions are refused, not awaited.
        ...(sessionUnattendedNow(session) ? { unattendedNow: true } : {}),
        secrets: {
          referencesEnabled: secretsCapabilityEnabled(session.agent),
          // Same rule as the vault context (0739) and session authorization:
          // the initiating human, else a subject initiator.
          hasActingHuman: Boolean(
            turn.initiatingHumanSubjectId ??
            (turn.initiator?.kind === "subject" ? turn.initiator.subjectId : null),
          ),
          validateQuestionVault: attemptQuestionVaultValidator({
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            turnId: turn.id,
            attemptId: input.attemptId,
            executionGeneration: turn.executionGeneration,
          }),
        },
        missingSessionTitleHint,
        sandboxEnvironment,
        ...(preparedTools.attemptToolCatalog
          ? { attemptToolCatalog: preparedTools.attemptToolCatalog }
          : {}),
        ...(sandboxArtifactRuntime.available ? { artifactRuntimeAvailable: true } : {}),
        ...(cancellationSignal ? { turnCancellationSignal: cancellationSignal } : {}),
        // The run's repository Skill index is a durable history item before
        // this turn, like the Skill catalog above; the system prompt keeps
        // only a stable notice. A compaction turn neither indexes nor shows
        // one: it has no history of its own to store it in.
        ...(deps.deferRepositorySkillIndex || turn.source === "compaction"
          ? { deferRepositorySkillIndex: true }
          : {}),
        ...(repositorySkillReader !== undefined && repositorySkillReader !== "listed"
          ? { repositorySkillReader }
          : {}),
        ...(turn.source === "compaction"
          ? { publishRepositorySkills: async () => null }
          : {
              publishRepositorySkills: async (index: RepositorySkillsIndex | null) =>
                await ensureSessionRepositorySkills(db, {
                  accountId: input.accountId,
                  workspaceId: input.workspaceId,
                  sessionId: input.sessionId,
                  turnId: turn.id,
                  expectedExecutionGeneration: turn.executionGeneration,
                  expectedAttemptId: input.attemptId,
                  // An empty index is stored too, so the model knows the
                  // workspace has none rather than searching for them.
                  index: index?.text ?? null,
                }),
            }),
        // W1: `{{secret:…}}` references resolve at the exec boundary, and the
        // session's credential profile adds its variables to every command
        // through the same resolver.
        secretResolver: attemptResolver,
        credentials: createSessionCredentialEnvironment({
          db,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          resolver: attemptResolver,
        }),
        // Commands that finish while the model works arrive with its next
        // plain-text tool result instead of waiting for a read or a later turn.
        ...(eventing.modelRunSettings.sandboxBackend !== "none"
          ? {
              commandCompletionDelivery: new CommandCompletionDelivery({
                // Stored results already hide the session's stored entries;
                // this adds values only this attempt knows.
                take: async ({ maxBytes }) =>
                  (
                    await claimPendingBackgroundCommandResults(db, {
                      accountId: input.accountId,
                      workspaceId: input.workspaceId,
                      sessionId: input.sessionId,
                      maxBytes,
                    })
                  ).map((result) => secretOutputRedaction.redactKnown(result)),
                maxTextBytes: () =>
                  modelToolTextBudgetBytes(
                    eventing.modelRunSettings.modelToolOutputTruncationTokens,
                  ),
                signal: cancellationSignal,
                onDelivered: (appended) => {
                  (eventing.commandCompletionNotices ??= new Set()).add(appended);
                },
                onError: (error) =>
                  observability.warn("Finished background commands were not attached", {
                    error: error instanceof Error ? error.message : String(error),
                  }),
              }),
            }
          : {}),
        // A setup notice (a repository folder moved aside) follows the tool
        // result the model reads; the timeline shows the tool's own output.
        onSandboxSetupNoticeDelivered: (appended: string) => {
          (eventing.commandCompletionNotices ??= new Set()).add(appended);
        },
        onToolCancellationFence: (fence) => {
          eventing.toolCancellationFenceRef.current = fence;
        },
        ...(toolResultFollowUp ? { toolResultFollowUp } : {}),
        // TOKEN-BROKER (B1): forward the per-turn git token OFF-MANIFEST as the clone
        // seed. ONLY when the effective backend is NOT selfhosted (the connected
        // machine uses its own git creds — mirrors the skipGitHubToken gate above)
        // AND the mint actually produced a token (repo resources present). The runtime
        // seeds it to the box's token file before the repository-clone runs; it never
        // touches the box/agent manifest env.
        ...(activeSandboxBackend !== "selfhosted" && sandboxGitTokens
          ? { gitTokenSeeds: sandboxGitTokens }
          : {}),
        ...(activeSandboxBackend !== "selfhosted" && sandboxGitCredentialBindings
          ? { gitCredentialBindings: sandboxGitCredentialBindings }
          : {}),
        ...(activeSandboxBackend !== "selfhosted" && !sandboxGitTokens && sandboxGitToken
          ? { gitTokenSeed: sandboxGitToken }
          : {}),
        ...(codemodeToken ? { codemodeAvailable: true } : {}),
        ...(codeSearchAvailable ? { codeSearchAvailable: true } : {}),
        // Managed boxes receive the bearer through their protected per-attempt
        // token file. Connected Machines use transient per-exec delivery above,
        // so they must not run the file-seeding lifecycle hook.
        ...(activeSandboxBackend !== "selfhosted" && codemodeToken
          ? {
              codemodeTokenSeed: codemodeToken,
              codemodeTokenSessionId: input.sessionId,
              codemodeTokenAttemptId: input.attemptId,
              ...(codemodeClientDownload ? { codemodeClientDownload } : {}),
            }
          : {}),
        ...(activeSandboxBackend !== "selfhosted" && repositoryRemoval
          ? { repositoryRemoval }
          : {}),
        ...workspacePlacement,
        fileResourceDownloads,
        mcpServers: preparedTools.mcpServers,
        resolvedMcpConnectionIds: preparedTools.resolvedMcpConnectionIds,
        connectorActionPolicy,
        attemptConnectorActionBindings,
        ...(approvedToolCallIds.length > 0 ? { approvedToolCallIds } : {}),
        // Legacy connector metadata remains available to non-progressive paths.
        // Progressive discovery reads the authorized pool, never a changing
        // source directory in its first-request control schemas.
        codexConnectorNamespaces: preparedTools.codexConnectorNamespaces,
        // Best-effort MCP servers whose tools are missing this turn, and why;
        // tool discovery reports them in its results.
        unavailableMcpServers: preparedTools.unavailableMcpServers,
        // Resolved-model routing + gating (legacy defaults when null). The model
        // is passed as the model *string* (agent.model = runSettings.openaiModel),
        // NOT a Model instance: an instance only survives the in-process
        // ("none") run, whereas the SandboxAgent/Modal path drops it and
        // re-resolves the model *name* through the global MultiProviderModelProvider
        // configureOpenAI installed — so registry models (Fireworks GLM) route to
        // their own client instead of 404ing against the built-in Azure/OpenAI
        // client. The gating still comes from the resolved provider: server-side
        // store/compaction follow the provider's compaction mode (registry
        // providers resolve to "client"); encrypted reasoning is only
        // round-tripped on the Responses wire API; hosted web search is attached
        // whenever the provider declares it runnable and is independent of the
        // session's MCP allow-list; the effective context window drives the
        // compaction threshold.
        hostedWebSearch,
        ...(resolvedModel?.configured.hostedWebSearchContextSize === undefined
          ? {}
          : { hostedWebSearchContextSize: resolvedModel.configured.hostedWebSearchContextSize }),
        ...imageGenerationOption,
        ...videoGenerationOption,
        lazyToolTransport,
        // A new session's opening tools load in its first turn's first model
        // step, as a search by name would; the tool block stays unchanged.
        openingToolNames: openingToolNamesForTurn(resolvedModel, turn.metadata),
        toolSearchDecisionModel: configuredToolDecisionModel({
          settings: runSettings,
          observability,
          onUnavailable: () =>
            observability.warn(
              "Configured decision model is unavailable; using lexical tool discovery",
            ),
          recordUsage: (modelId, usage, requestId) =>
            recordToolDecisionUsage({
              db,
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              turnId: turn.id,
              turnAttemptId: input.attemptId,
              modelId,
              usage,
              requestId,
              processingResidency: decisionModelProcessingResidency(runSettings),
            }),
        }),
        toolSearchLoadThreshold: runSettings.toolSearchLoadThreshold,
        // The search result says only that it fell back; the deployment
        // keeps why, so slow or failing selections can be fixed.
        onToolSelectionError: (failure) => {
          // Telemetry never changes the search: it has already fallen back.
          try {
            const reason = toolSelectionFallbackReason(failure);
            observability.incrementCounter({
              ...TOOL_SELECTION_FALLBACK_METRIC,
              labels: { reason },
            });
            const { status, code } = (failure.error ?? {}) as { status?: unknown; code?: unknown };
            observability.warn("Tool search selection fell back to keywords", {
              reason,
              elapsedMs: failure.elapsedMs,
              attempts: failure.attempts,
              ...(typeof status === "number" ? { status } : {}),
              ...(typeof code === "string" ? { code } : {}),
            });
          } catch {
            // Best effort.
          }
        },
        toolSearchMeaningRanker: configuredToolMeaningRanker({
          settings: runSettings,
          onError: (error) =>
            observability.warn("Tool search meaning ranking is unavailable; using keywords", {
              error: error instanceof Error ? error.message : String(error),
            }),
          usage: {
            db,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            onError: (error) =>
              observability.warn("Tool search embedding usage record failed", {
                error: error instanceof Error ? error.name : typeof error,
              }),
          },
        }),
        ...(eventing.toolPreparationReady
          ? {
              toolPreparationReady: eventing.toolPreparationReady,
              ...(eventing.preparedTools?.startDeferredPreparation
                ? { startToolPreparation: eventing.preparedTools.startDeferredPreparation }
                : {}),
            }
          : {}),
        preparationIndependentToolNames,
        supportsImageInput,
        inputFileMediaTypes: modelInputFileMediaTypesForTurn(
          modelInputPolicy.inputFileMediaTypes,
          resolvedModel ?? null,
        ),
        ...(resolvedModel
          ? {
              encryptedReasoning:
                resolvedModel.provider.api === "responses" &&
                runSettings.openaiReasoningEncryptedContent,
              contextWindowTokens:
                resolvedModel.configured.contextWindowTokens ?? runSettings.contextWindowTokens,
              // The ChatGPT/Codex backend rejects the SDK's HOSTED apply_patch
              // tool. Gateway Responses routes likewise expose ordinary function
              // tools, not OpenAI-hosted sandbox tools. Tell buildAgent to use
              // function apply_patch and wrap successful view_image results as
              // typed input_image content. The Chat adapter projects tool images
              // into a labelled image envelope after the paired tool results.
              structuredToolTransport: structuredToolTransportForTurn(resolvedModel),
              ...(promptCacheKey ? { promptCacheKey } : {}),
            }
          : // LEGACY global-client fallback (resolveTurnModel returned null → the model
            // is not in the registry, served by the built-in OpenAI/Azure Responses
            // client). Both branches send the key compaction-prep derived for
            // this turn, so the turn and its compaction always share one key.
            { ...(promptCacheKey ? { promptCacheKey } : {}) }),
        onRetainableSessionImageOutput: media.retainSessionImageAtToolBoundary,
        skillCatalog: deps.skillCatalog,
        skillCatalogInHistory: true,
        // A session with an agent configuration composes the modular prompt
        // (identity, base behavior, runtime mechanics, capability modules);
        // its workspace identity survives instruction policies. Null keeps
        // the legacy composition below byte-for-byte.
        ...(session.agent
          ? {
              agentConfig: session.agent,
              ...(workspaceAgentIdentity ? { workspaceAgentIdentity } : {}),
            }
          : {}),
        ...(!structuredWorkspacePolicyActive && workspaceAgentInstructions
          ? { instructionsTemplate: workspaceAgentInstructions }
          : {}),
        ...(workspaceMemory ? { workspaceMemory } : {}),
        // Per-session persona tier (session > workspace > deployment default).
        // Composed system-level AFTER the workspace persona so it refines it for
        // this one session; absent ⇒ byte-identical to today's composition.
        ...(sessionInstructions ? { sessionInstructions } : {}),
        // RIG RUNTIME (M3): the doctrine block, the setup-script hook (only when
        // the frozen version carries a non-empty script), and the rig credential
        // hooks. All absent for a rig-less turn (byte-for-byte today).
        ...(rigVersion && rigName
          ? {
              rig: { name: rigName, version: rigVersion.version },
              ...(rigVersion.setupScript && rigVersion.setupScript.trim().length > 0
                ? {
                    rigSetup: {
                      rigId: session.rigId!,
                      versionId: rigVersion.id,
                      rigName,
                      script: rigVersion.setupScript,
                      timeoutMs: runSettings.rigSetupTimeoutMs,
                      contentHash: rigProviderImageContentHash({
                        backend: turn.sandboxBackend,
                        sourceImage: rigProviderImageContentSourceImage(
                          logicalSandboxSettings,
                          turn.sandboxBackend,
                        ),
                        definition: rigVersion,
                      }),
                      ...(verifiedRigProviderImageId
                        ? { verifiedProviderImageId: verifiedRigProviderImageId }
                        : {}),
                    },
                  }
                : {}),
              ...(rigVersion.credentialHooks.length > 0
                ? { rigCredentialHookIds: rigVersion.credentialHooks }
                : {}),
            }
          : {}),
      });
    } catch (error) {
      agentConstructionOutcome = "failed";
      throw error;
    } finally {
      recordTurnStartupPhase(observability, {
        phase: "agent_construction",
        provider: turnExecutionPolicy.providerId,
        backend: activeSandboxBackend ?? groupBoxBackend,
        outcome: agentConstructionOutcome,
        durationSeconds: (performance.now() - agentConstructionStartedAt) / 1_000,
      });
    }
  })();
  const postAgentPreparationStartedAt = performance.now();
  if (
    eventing.modelRunSettings.sandboxBackend !== "none" &&
    eventing.toolCancellationFenceRef.current === null
  ) {
    throw new Error(
      "Sandbox agent construction did not install the mandatory turn tool cancellation fence",
    );
  }
  return {
    agent,
    modelVisibleSkillCatalogText,
    postAgentPreparationStartedAt,
  };
}

export type BuildTurnAgentOk = Awaited<ReturnType<typeof buildTurnAgent>>;
