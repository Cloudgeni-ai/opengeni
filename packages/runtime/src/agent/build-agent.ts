import {
  Agent,
  type Tool,
  ToolGuardrailFunctionOutputFactory,
  imageGenerationTool,
  tool as agentTool,
  webSearchTool,
} from "@openai/agents";
import { SandboxAgent } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import {
  GenerateImageToolInput,
  GenerateVideoToolInput,
  GetVideoGenerationCapabilitiesToolInput,
  type HumanInputQuestionFeatures,
  RequestHumanInputToolInput,
  type ResourceRef,
  UNATTENDED_PERSON_REFUSAL_TEXT,
  resolveAgentMediaToolSurface,
  resolveAgentToolFamilies,
} from "@opengeni/contracts";
import { z } from "zod";
import { installCommandCompletionDelivery } from "../command-completion-delivery";
import type { GitTokenSeeds } from "../git/credential-seeds";
import { sideFeatureRouteRunnable } from "../inference-residency";
import { installModelToolResultStore } from "../model-tool-result-store";
import { installRepeatedToolCallGuard } from "../repeated-tool-call-guard";
import {
  sandboxRepositoryCloneHooks,
  sandboxRepositoryRemovalHooks,
} from "../repositories/attached-repositories";
import type { RepositorySkillsContextState } from "../repository-skills-context";
import { HUMAN_INPUT_TOOL_NAME, withoutQuestionPriority } from "../run-events";
import {
  composeRuntimeSkills,
  readRuntimeSkill,
  skillCatalogFromComposition,
} from "../runtime-skills";
import { sandboxBaseInstructions } from "../sandbox-base-instructions";
import { installSandboxSetupNoticeDelivery } from "../sandbox-setup-notices";
import { sandboxArtifactRuntimeDoctorHooks } from "../sandbox-setup/agent-hooks";
import { sandboxLifecycleHooksForIds } from "../sandbox-setup/before-agent-start";
import { normalizeSandboxFileDownloads } from "../sandbox-setup/file-downloads";
import { buildManifest } from "../sandbox-setup/manifest";
import { repositoryWorkspaceSkillPathsOption } from "../sandbox-setup/workspace-layout";
import { installToolOutputSecretRedaction } from "../tool-output-secret-redaction";
import { installToolResultFollowUp } from "../tool-result-follow-up";
import { type ApprovalCapableAgent, approvedToolCallIdsOf } from "../tools/approval-hooks";
import { installAttemptConnectorActionPolicy } from "../tools/connector-action-policy";
import { installInteractionInterventionPolicy } from "../tools/interaction-interventions";
import {
  lazyToolTransportFor,
  maybeInstallLazyToolTransport,
} from "../tools/lazy-transport-install";
import { applyMcpApprovalPolicy } from "../tools/mcp-approval-policy";
import { installModelArgumentAdmission } from "../tools/model-argument-admission";
import { onDemandMcpTool } from "../tools/on-demand-tool";
import {
  installToolPreflightContainment,
  installUnattendedApprovalRefusal,
} from "../tools/preflight-containment";
import { installRouteMoveOrdering } from "../tools/route-move-ordering";
import {
  installTurnToolFailureLoopGuard,
  invalidToolInputOnlyErrorFunction,
  mcpToolErrorFunction,
} from "../tools/tool-errors";
import { installModelMcpCallIdentity } from "../tools/tool-invocation";
import {
  agentActiveSandboxBackend,
  agentArtifactRuntimeHooks,
  agentCloneInputs,
  agentCodemodeClientDownload,
  agentCodemodeTokenOwner,
  agentCodemodeTokenSeed,
  agentFileDownloads,
  agentGitCredentialBindings,
  agentGitTokenSeeds,
  agentInputFileMediaTypes,
  agentInputWaitYields,
  agentInstructionInspection,
  agentRepositoryCloneHooks,
  agentRepositorySkillsContext,
  agentRigCredentialHooks,
  agentRigSetup,
  agentRuntimeSkillIndex,
  agentSkillSelections,
  agentSupportsImageInput,
  agentsNeedingGenesisTitleDirective,
} from "./agent-state";
import {
  artifactRuntimeIsAvailable,
  hasCanonicalEditableArtifactToolSurface,
} from "./artifact-runtime";
import type { BuildAgentOptions } from "./build-options";
import { buildAgentCapabilitiesFromComposition } from "./capabilities";
import {
  HUMAN_INPUT_AGENT_DECIDES_NOTE,
  HUMAN_INPUT_CARDS_DESCRIPTION,
  HUMAN_INPUT_PARENT_DESCRIPTION,
  HUMAN_INPUT_SECRET_DESCRIPTION,
  HUMAN_INPUT_TOOL_DESCRIPTION,
  HumanInputSdkArguments,
  humanInputArgumentsRejection,
  secretApprovalQuestionRejection,
  secretQuestionRejection,
  withHumanInputWireParameters,
} from "./human-input-tool";
import {
  agentPromptResourcesFor,
  inspectPersistentAgentInstructions,
} from "./persistent-instructions";

const SkillReadToolInput = z.object({
  skill: z.string().min(1).max(512),
  listFiles: z.boolean().optional(),
  paths: z.array(z.string().min(1).max(1024)).min(1).max(128).optional(),
});

export function buildOpenGeniAgent(
  settings: Settings,
  resources: ResourceRef[],
  options: BuildAgentOptions = {},
): Agent<any, any> {
  if (resolveAgentToolFamilies(options.agentConfig).skills === false) {
    const { skillActivations: _disabledActivations, ...withoutSkills } = options;
    options = { ...withoutSkills, skillCatalog: [] };
  }
  if (
    Boolean(options.codemodeTokenSeed) !== Boolean(options.codemodeTokenSessionId) ||
    Boolean(options.codemodeTokenSeed) !== Boolean(options.codemodeTokenAttemptId)
  ) {
    throw new Error(
      "codemodeTokenSeed, codemodeTokenSessionId and codemodeTokenAttemptId must be supplied together",
    );
  }
  if (options.codemodeAvailable === false && options.codemodeTokenSeed) {
    throw new Error("codemodeAvailable cannot be false when a Codemode token seed is supplied");
  }
  const artifactRuntimeAvailable = artifactRuntimeIsAvailable(options);
  const editableArtifactToolsAvailable = hasCanonicalEditableArtifactToolSurface(
    options.attemptToolCatalog,
  );
  const hostSuppliedSkillCatalog = options.skillCatalog !== undefined;
  if (hostSuppliedSkillCatalog && options.skillActivations?.length) {
    throw new Error(
      "Supply either host Skill catalog/reader or runtime Skill activations, not both.",
    );
  }
  // Site authoring needs filesystem execution; managed and connected compute
  // are equivalent. Reading supplied Skill files never needs either.
  const filesystemAvailable = (options.activeSandboxBackend ?? settings.sandboxBackend) !== "none";
  const skillComposition = composeRuntimeSkills(options.skillActivations ?? [], {
    defaults: !hostSuppliedSkillCatalog,
    editableArtifacts: !hostSuppliedSkillCatalog && editableArtifactToolsAvailable,
    sites: !hostSuppliedSkillCatalog && filesystemAvailable,
    secrets: !hostSuppliedSkillCatalog && options.agentConfig?.capabilities.secrets === true,
    videoGeneration: !hostSuppliedSkillCatalog && Boolean(options.videoGeneration),
  });
  const skillCatalog = hostSuppliedSkillCatalog
    ? options.skillCatalog
    : skillComposition.index.length > 0
      ? skillCatalogFromComposition(skillComposition)
      : undefined;
  const mediaTools = resolveAgentMediaToolSurface(options.agentConfig, {
    image:
      options.imageGeneration?.kind === "native_hosted" &&
      !sideFeatureRouteRunnable(settings, "image_generation.openai_hosted")
        ? null
        : (options.imageGeneration?.kind ?? null),
    video: Boolean(options.videoGeneration),
  });
  // This build attaches every media tool it has, so an empty surface proves
  // the turn has none: the media guidance would describe tools it cannot use.
  const mediaToolsAbsent =
    resolveAgentToolFamilies(options.agentConfig).media &&
    mediaTools.hosted.length === 0 &&
    mediaTools.runtime.length === 0;
  const instructionOptions: BuildAgentOptions = {
    ...options,
    ...(skillCatalog !== undefined ? { skillCatalog } : {}),
    ...(options.agentConfig && !options.agentPromptResources
      ? {
          agentPromptResources: {
            ...agentPromptResourcesFor(settings, resources, options),
            ...(mediaToolsAbsent ? { mediaTools: false } : {}),
          },
        }
      : {}),
  };
  // Resolved per-turn gating. Each override defaults to today's settings-derived
  // behaviour, so the legacy global-client callers (no resolved model) build the
  // exact same agent as before; the multi-provider worker path passes the
  // resolved provider's api/window/web-search instead.
  const toolFamilies = resolveAgentToolFamilies(options.agentConfig, {
    hasSkills: (skillCatalog?.length ?? 0) > 0,
    // EU-only: hosted tools run on the provider's own backend, so they are
    // attached only when their route's residency record allows it.
    webSearch:
      (options.hostedWebSearch ?? settings.webSearchEnabled) &&
      sideFeatureRouteRunnable(settings, "web_search.hosted"),
    // Nobody answers in an unattended session, so a question would only park it.
    humanInput: options.humanInputEnabled !== false && options.unattended !== true,
  });
  const hostedWebSearch = toolFamilies.webSearch;
  const encryptedReasoning = options.encryptedReasoning ?? settings.openaiReasoningEncryptedContent;
  // Wire value must be provider-mapped by the caller (OpenAI `fast`, Azure/Codex
  // `priority`). Do not fall back to latencyMode itself — that would send
  // invalid Azure tiers.
  const serviceTier = options.serviceTier;
  const providerData = {
    ...(encryptedReasoning ? { include: ["reasoning.encrypted_content"] } : {}),
    ...(options.promptCacheKey ? { prompt_cache_key: options.promptCacheKey } : {}),
    ...(serviceTier ? { service_tier: serviceTier } : {}),
  };
  // Native hosted tools attached to every constructed agent. webSearchEnabled
  // is ON by default and provider-unconditional on the built-in path (the live
  // Azure Responses path executes the hosted web_search tool); a registry model
  // only gets it when it opts in (resolved via options.hostedWebSearch), since
  // a provider that no-ops the param would hand the agent a dead tool. The SDK
  // merges this explicit `tools` array with the MCP-server tools
  // (Agent.getAllTools = [...mcpTools, ...tools]) and, on the SandboxAgent path,
  // with the sandbox capability tools (prepareSandboxAgent: tools =
  // [...agent.tools, ...capability.tools()]), so hosted web_search coexists with
  // both rather than overriding them.
  // webSearchTool returns a { type: 'hosted_tool', providerData: { type: 'web_search' } }
  // descriptor the OpenAI Responses model serializes into request.tools[].
  const hostedTools: Tool[] = hostedWebSearch
    ? [
        webSearchTool(
          options.hostedWebSearchContextSize === undefined
            ? undefined
            : { searchContextSize: options.hostedWebSearchContextSize },
        ),
      ]
    : [];
  if (mediaTools.hosted.includes("image_generation")) {
    // GPT-Image-2.6 is Image API only; 2.5 Sunburst is the newest model the
    // Responses image_generation tool accepts.
    hostedTools.push(imageGenerationTool({ model: "gpt-image-2.5-sunburst" }));
  }
  const providerImageGenerationTool = mediaTools.runtime.includes("generate_image")
    ? agentTool({
        name: "generate_image",
        description:
          "Generate or edit exactly one image. Optionally provide up to four ordered references using exact /workspace paths, workspace File IDs, or generated-image artifact IDs; every reference must be a PNG, JPEG, or WebP image, so convert SVG or other formats first. Describe each reference's role by position in the prompt. The result is a permanent image artifact and its exact sandbox path. Do not call repeatedly unless the user requested multiple distinct images.",
        parameters: GenerateImageToolInput,
        errorFunction: invalidToolInputOnlyErrorFunction("generate_image"),
        execute: async (input, _context, details) => {
          const toolCallId = details?.toolCall?.callId;
          if (!toolCallId) throw new Error("Image-generation tool call has no durable identity");
          if (options.imageGeneration?.kind !== "provider_adapter") {
            throw new Error("Image-generation adapter changed during execution");
          }
          return await options.imageGeneration.execute(input, { toolCallId });
        },
      })
    : null;
  const videoGenerationCapabilityTool = mediaTools.runtime.includes(
    "get_video_generation_capabilities",
  )
    ? agentTool({
        name: "get_video_generation_capabilities",
        description:
          "Return the video-generation models and exact source, duration, resolution, aspect-ratio, and audio capabilities currently enabled for this workspace. Call immediately before generate_video, then select a listed model and source mode; availability is runtime state and is never encoded in the generate_video schema.",
        parameters: GetVideoGenerationCapabilitiesToolInput,
        errorFunction: invalidToolInputOnlyErrorFunction("get_video_generation_capabilities"),
        execute: async () => {
          const adapter = options.videoGeneration;
          if (!adapter) throw new Error("Video-generation capability changed during execution");
          return await adapter.capabilities();
        },
      })
    : null;
  const videoGenerationTool = mediaTools.runtime.includes("generate_video")
    ? agentTool({
        name: "generate_video",
        description:
          "Start one durable asynchronous video generation after get_video_generation_capabilities. Match the selected model's exact source mode: omit references for text-to-video, provide one exact /workspace image path for image-to-video, or provide one exact /workspace video path for video editing. Call once per intentionally distinct result. An accepted result means work continues independently and must never be retried automatically. A rejected result means no operation or provider request was created; correct the stated reference problem and call again only with corrected input.",
        parameters: GenerateVideoToolInput,
        errorFunction: invalidToolInputOnlyErrorFunction("generate_video"),
        execute: async (input, _context, details) => {
          const toolCallId = details?.toolCall?.callId;
          if (!toolCallId) throw new Error("Video-generation tool call has no durable identity");
          const adapter = options.videoGeneration;
          if (!adapter) throw new Error("Video-generation adapter changed during execution");
          return await adapter.execute(input, { toolCallId });
        },
      })
    : null;
  const humanInputFeatures: HumanInputQuestionFeatures = {
    secrets: toolFamilies.secrets,
    skillReview: toolFamilies.skills === "manage",
    decisionCards: options.decisionCards === true,
  };
  const humanInputTool = !toolFamilies.humanInput
    ? null
    : withHumanInputWireParameters(
        humanInputFeatures,
        agentTool({
          name: HUMAN_INPUT_TOOL_NAME,
          // Built from the enabled features: the parent-agent text only with a
          // parent, the secret kind and spec only with secrets, the Skill review
          // reference only with Skill management. Calls are still validated
          // against the full contract below.
          description: [
            HUMAN_INPUT_TOOL_DESCRIPTION,
            options.subSession === true
              ? HUMAN_INPUT_PARENT_DESCRIPTION
              : options.subSession === undefined &&
                `In a sub-session, y${HUMAN_INPUT_PARENT_DESCRIPTION.slice(1)}`,
            toolFamilies.secrets && HUMAN_INPUT_SECRET_DESCRIPTION,
            options.decisionCards === true && HUMAN_INPUT_CARDS_DESCRIPTION,
          ]
            .filter((part): part is string => typeof part === "string")
            .join(" "),
          // Replaced on the wire by the feature schema; see HumanInputSdkArguments.
          parameters: HumanInputSdkArguments,
          needsApproval: true,
          inputGuardrails: [
            {
              name: "validate_human_input_request",
              run: async ({ toolCall }) => {
                // Switched to work without a person after the chat started: the
                // tool stays (its list never changes) but nobody would answer.
                if (options.unattendedNow) {
                  return ToolGuardrailFunctionOutputFactory.rejectContent(
                    UNATTENDED_PERSON_REFUSAL_TEXT,
                  );
                }
                let input: unknown;
                try {
                  input = JSON.parse(toolCall.arguments);
                } catch {
                  return ToolGuardrailFunctionOutputFactory.rejectContent(
                    "Invalid request_human_input arguments. Call the tool again with valid JSON matching its schema.",
                  );
                }
                // Not offered here, so a model that makes it up still gets to ask.
                if (!humanInputFeatures.decisionCards) input = withoutQuestionPriority(input);
                const rejection = humanInputArgumentsRejection(input);
                if (rejection) return ToolGuardrailFunctionOutputFactory.rejectContent(rejection);
                const parsed = { data: RequestHumanInputToolInput.parse(input) };
                const approvalRejection = secretApprovalQuestionRejection(parsed.data);
                if (approvalRejection) {
                  return ToolGuardrailFunctionOutputFactory.rejectContent(approvalRejection);
                }
                const secretRejection = await secretQuestionRejection(parsed.data, {
                  enabled: toolFamilies.secrets,
                  hasActingHuman: options.secrets?.hasActingHuman ?? false,
                  ...(options.secrets?.validateQuestionVault
                    ? { validateQuestionVault: options.secrets.validateQuestionVault }
                    : {}),
                });
                if (secretRejection) {
                  return ToolGuardrailFunctionOutputFactory.rejectContent(secretRejection);
                }
                return ToolGuardrailFunctionOutputFactory.allow();
              },
            },
          ],
          // A missing/mismatched durable response is a protocol integrity failure,
          // not model-visible tool output the agent may reason past.
          errorFunction: null,
          execute: (_input, _context, details) => {
            const settled = options.humanInputResponse;
            if (!settled) {
              throw new Error("Human-input tool resumed without a durable response");
            }
            const resumedCallId = details?.toolCall?.callId;
            if (resumedCallId && resumedCallId !== settled.toolCallId) {
              throw new Error("Human-input response does not belong to the resumed tool call");
            }
            return JSON.stringify({
              requestId: settled.requestId,
              ...settled.response,
              ...(settled.response.outcome === "skipped" && settled.response.agentDecides
                ? { note: HUMAN_INPUT_AGENT_DECIDES_NOTE }
                : {}),
            });
          },
        }),
      );
  const agentTools = [
    ...hostedTools,
    ...(providerImageGenerationTool ? [providerImageGenerationTool] : []),
    ...(videoGenerationCapabilityTool ? [videoGenerationCapabilityTool] : []),
    ...(videoGenerationTool ? [videoGenerationTool] : []),
    ...(humanInputTool ? [humanInputTool] : []),
  ];
  const embeddedSkillReadTool =
    toolFamilies.allowsFunctionTool("skill_read") &&
    !hostSuppliedSkillCatalog &&
    skillComposition.artifacts.length > 0
      ? agentTool({
          name: "skill_read",
          description:
            "Read Skill text without starting a sandbox. Omit paths to read SKILL.md; provide relative paths to read exactly those files, never implicitly adding SKILL.md. Set listFiles:true without paths to list relative paths only, with no file bodies. Use an id or name from the Skill index.",
          parameters: SkillReadToolInput,
          errorFunction: invalidToolInputOnlyErrorFunction("skill_read"),
          execute: (input) =>
            JSON.stringify(
              readRuntimeSkill(skillComposition, {
                skill: input.skill,
                ...(input.paths !== undefined ? { paths: input.paths } : {}),
                ...(input.listFiles !== undefined ? { listFiles: input.listFiles } : {}),
              }),
            ),
        })
      : null;
  if (embeddedSkillReadTool) agentTools.push(embeddedSkillReadTool);
  const instructionInspection = inspectPersistentAgentInstructions(settings, instructionOptions);
  const reasoningSummary = options.reasoningSummary ?? "detailed";
  const baseConfig = {
    name: "Opengeni Agent",
    model: options.model ?? settings.openaiModel,
    // White-label persona composition. The effective template is the per-call
    // override (options.instructionsTemplate, resolved by the caller as
    // session > workspace) falling back to the deployment default
    // (settings.agentInstructionsTemplate, default DEFAULT_AGENT_INSTRUCTIONS).
    // composeAgentInstructions substitutes the non-bypassable CORE (goal-loop
    // ownership + workspace-environment block) at the {{core}} marker, or
    // appends it when the template omits the marker. The configurable
    // persona+CORE slice remains byte-identical to the historical preamble.
    // Instruction composition order (all one system-level instructions string):
    //   1. non-configurable, provider-neutral operational contract,
    //   2. workspace instructionsTemplate (or deployment default) with the
    //      non-bypassable CORE substituted at {{core}} — composeAgentInstructions,
    //   3. + the generic programmatic-tool-calling (codemode) directive, ONLY
    //      when a codemode token was minted for this managed-sandbox turn,
    //   4. + managed-sandbox Git binding discovery, ONLY when one provider has
    //      multiple credential bindings,
    //   5. + a nonblank historical memory compatibility block, when supplied;
    //      canonical Knowledge is retrieved through tools,
    //   6. + the per-session persona instructions (session-specific, so it
    //      refines both the workspace persona and the substrate note),
    //   7. + host context for this exact turn, when supplied,
    // The missing-title directive is deliberately NOT part of this persistent
    // string. runAgentStream injects it into the first model call only.
    instructions: instructionInspection.composed,
    modelSettings: {
      reasoning: {
        effort: options.reasoningEffort ?? settings.openaiReasoningEffort,
        ...(reasoningSummary === "none" ? {} : { summary: reasoningSummary }),
      },
      ...(options.textVerbosity ? { text: { verbosity: options.textVerbosity } } : {}),
      // Round-trip the encrypted reasoning payload with every call so chains
      // of thought survive without provider-side response storage (which is
      // what stripped provider item ids opt us out of — see
      // stripProviderItemIds). providerData.include replaces any
      // tool-derived include entries; Opengeni's tools are MCP/sandbox
      // function tools, which contribute none. Gated on the resolved
      // encryptedReasoning flag: the chat wire API has no encrypted_content
      // field, so registry "chat" providers turn it off.
      ...(Object.keys(providerData).length > 0 ? { providerData } : {}),
    },
    // Explicit hosted tools (web_search when enabled). Threaded into BOTH the
    // `new Agent(baseConfig)` path (sandboxBackend === "none") and the
    // `new SandboxAgent({ ...baseConfig, ... })` path via the shared baseConfig
    // spread; the SDK concatenates these with MCP and sandbox capability tools.
    tools: agentTools,
    ...(options.inputWaitYield ? { toolUseBehavior: options.inputWaitYield.toolUseBehavior } : {}),
    ...(options.mcpServers?.length ? { mcpServers: options.mcpServers } : {}),
    // Surface FAILED MCP tool calls as `{ isError: true }` tool output (see
    // mcpToolErrorFunction / mcpToolErrorOutput) instead of the SDK's default
    // flat error string, so a thrown MCP failure (protocol error, auth, timeout,
    // tool-not-found) settles the timeline tool to "failed" rather than rendering
    // as success. Applies to every MCP server on this agent (session, first-party,
    // capability, codex_apps) since none set a server-level errorFunction.
    // A listed MCP tool becomes a runnable tool only when it is first needed.
    mcpConfig: { errorFunction: mcpToolErrorFunction, functionToolFactory: onDemandMcpTool },
  } as const;

  if (settings.sandboxBackend === "none") {
    const agent = new Agent(baseConfig);
    if (options.inputWaitYield) agentInputWaitYields.set(agent, options.inputWaitYield);
    agentInstructionInspection.set(agent, instructionInspection);
    agentSkillSelections.set(agent, skillComposition.selections);
    agentRuntimeSkillIndex.set(agent, skillComposition.index);
    if (options.missingSessionTitleHint ?? options.genesisTitleHint) {
      agentsNeedingGenesisTitleDirective.add(agent);
    }
    agentSupportsImageInput.set(agent, options.supportsImageInput ?? true);
    if (options.inputFileMediaTypes) {
      agentInputFileMediaTypes.set(agent, options.inputFileMediaTypes);
    }
    maybeInstallLazyToolTransport(agent, settings, options);
    applyMcpApprovalPolicy(
      agent,
      settings,
      options.connectorActionPolicy,
      options.resolvedMcpConnectionIds,
      approvedToolCallIdsOf(options),
    );
    installAttemptConnectorActionPolicy(
      agent as unknown as ApprovalCapableAgent,
      options.attemptConnectorActionBindings ?? [],
      options.connectorActionPolicy,
      approvedToolCallIdsOf(options),
    );
    installInteractionInterventionPolicy(
      agent as unknown as ApprovalCapableAgent,
      approvedToolCallIdsOf(options),
      options.unattendedNow === true,
    );
    installModelArgumentAdmission(agent as unknown as ApprovalCapableAgent);
    installModelMcpCallIdentity(agent as unknown as ApprovalCapableAgent);
    installRouteMoveOrdering(agent as unknown as ApprovalCapableAgent);
    if (options.unattendedNow) {
      installUnattendedApprovalRefusal(
        agent as unknown as ApprovalCapableAgent,
        approvedToolCallIdsOf(options),
      );
    }
    installToolPreflightContainment(agent as unknown as ApprovalCapableAgent);
    if (options.toolResultFollowUp) {
      installToolResultFollowUp(agent, options.toolResultFollowUp);
    }
    if (options.toolOutputSecretRedaction) {
      installToolOutputSecretRedaction(agent, options.toolOutputSecretRedaction);
    }
    installRepeatedToolCallGuard(agent);
    installTurnToolFailureLoopGuard(agent, options.inputWaitYield);
    if (options.modelToolResultStore) {
      installModelToolResultStore(agent, options.modelToolResultStore);
    }
    if (options.commandCompletionDelivery) {
      installCommandCompletionDelivery(agent, options.commandCompletionDelivery);
    }
    installSandboxSetupNoticeDelivery(agent, {
      ...(options.onSandboxSetupNoticeDelivered
        ? { onDelivered: options.onSandboxSetupNoticeDelivered }
        : {}),
    });
    return agent;
  }

  const repositorySkillsContext: RepositorySkillsContextState = { visible: null };
  const agent = new SandboxAgent({
    ...baseConfig,
    baseInstructions: sandboxBaseInstructions(),
    defaultManifest: buildManifest(
      settings,
      resources,
      options.sandboxEnvironment,
      options.fileResourceDownloads,
      options,
    ),
    // The model reads the workspace from the layout history item
    // (`workspaceFilesystemLayout`), never from the system prompt: the layout
    // names the active machine's root, and per-turn attached files are described
    // by the turn's attachment notice.
    manifestInstructions: false,
    capabilities: buildAgentCapabilitiesFromComposition(settings, skillComposition, {
      ...(options.sandboxEnvironment ? { sandboxEnvironment: options.sandboxEnvironment } : {}),
      ...(options.authorizeAttemptExecution
        ? { authorizeAttemptExecution: options.authorizeAttemptExecution }
        : {}),
      ...(editableArtifactToolsAvailable ? { editableArtifactToolsAvailable: true } : {}),
      ...(options.videoGeneration ? { videoGenerationAvailable: true } : {}),
      ...repositoryWorkspaceSkillPathsOption(resources),
      ...(options.repositorySkillReader !== undefined && options.repositorySkillReader !== "listed"
        ? { repositorySkillReader: options.repositorySkillReader }
        : {}),
      ...(lazyToolTransportFor(settings, options) === "generic_dispatch"
        ? { genericToolDispatch: true }
        : {}),
      ...(options.deferRepositorySkillIndex ? { deferRepositorySkillIndex: true } : {}),
      publishRepositorySkills: async (index) => {
        // Without a publisher nothing is stored, so nothing is shown: an
        // index later turns do not load would change their request prefix.
        repositorySkillsContext.visible = options.publishRepositorySkills
          ? await options.publishRepositorySkills(index)
          : null;
      },
      ...(options.structuredToolTransport !== undefined
        ? { structuredToolTransport: options.structuredToolTransport }
        : {}),
      ...(options.supportsImageInput !== undefined
        ? { supportsImageInput: options.supportsImageInput }
        : {}),
      ...(options.onRetainableSessionImageOutput
        ? {
            onRetainableSessionImageOutput: options.onRetainableSessionImageOutput,
          }
        : {}),
      ...(options.turnCancellationSignal
        ? { turnCancellationSignal: options.turnCancellationSignal }
        : {}),
      ...(options.onToolCancellationFence
        ? { onToolCancellationFence: options.onToolCancellationFence }
        : {}),
      ...(options.secretResolver ? { secretResolver: options.secretResolver } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
    }),
  });
  agentSkillSelections.set(agent, skillComposition.selections);
  agentRuntimeSkillIndex.set(agent, skillComposition.index);
  agentRepositorySkillsContext.set(agent, repositorySkillsContext);
  if (options.inputWaitYield) agentInputWaitYields.set(agent, options.inputWaitYield);
  agentInstructionInspection.set(agent, instructionInspection);
  if (options.missingSessionTitleHint ?? options.genesisTitleHint) {
    agentsNeedingGenesisTitleDirective.add(agent);
  }
  agentSupportsImageInput.set(agent, options.supportsImageInput ?? true);
  if (options.inputFileMediaTypes) {
    agentInputFileMediaTypes.set(agent, options.inputFileMediaTypes);
  }
  agentFileDownloads.set(
    agent,
    normalizeSandboxFileDownloads(options.fileResourceDownloads ?? []).filter(
      (download) => !download.content,
    ),
  );
  agentRepositoryCloneHooks.set(agent, [
    ...sandboxRepositoryRemovalHooks(
      resources,
      options.repositoryRemoval,
      options.activeSandboxBackend ?? settings.sandboxBackend,
    ),
    ...sandboxRepositoryCloneHooks(settings, resources, options.activeSandboxBackend),
  ]);
  agentCloneInputs.set(agent, {
    settings,
    resources,
    activeSandboxBackend: options.activeSandboxBackend,
  });
  if (artifactRuntimeAvailable) {
    agentArtifactRuntimeHooks.set(
      agent,
      sandboxArtifactRuntimeDoctorHooks(options.sandboxEnvironment!),
    );
  }
  // Stash the EFFECTIVE backend so runStream's owned branch can skip the direct
  // beforeAgentStart hook run on a connected machine: the box there is the user's
  // REAL computer — the platform must not run setup (az login) against it. The
  // clone hooks are already excluded for selfhosted at construction (above); this
  // keeps the built-in hooks equally out.
  if (options.activeSandboxBackend) {
    agentActiveSandboxBackend.set(agent, options.activeSandboxBackend);
  }
  // TOKEN-BROKER (B1): stash per-turn provider seeds off-manifest so runStream
  // can seed the setup hook without tokens ever touching defaultManifest /
  // sandboxEnvironment. `gitTokenSeed` remains the GitHub alias.
  const gitTokenSeeds = {
    ...(options.gitTokenSeeds ?? {}),
    ...(options.gitTokenSeed ? { github: options.gitTokenSeed } : {}),
  } satisfies GitTokenSeeds;
  if (Object.keys(gitTokenSeeds).length > 0) {
    agentGitTokenSeeds.set(agent, gitTokenSeeds);
  }
  if (options.gitCredentialBindings && options.gitCredentialBindings.length > 0) {
    agentGitCredentialBindings.set(agent, options.gitCredentialBindings);
  }
  if (options.codemodeTokenSeed && options.activeSandboxBackend !== "selfhosted") {
    agentCodemodeTokenSeed.set(agent, options.codemodeTokenSeed);
    agentCodemodeTokenOwner.set(agent, {
      sessionId: options.codemodeTokenSessionId!,
      attemptId: options.codemodeTokenAttemptId!,
    });
    if (options.codemodeClientDownload) {
      agentCodemodeClientDownload.set(agent, options.codemodeClientDownload);
    }
  }
  // M3: stash the rig setup descriptor + RESOLVE the rig credential hooks now.
  // sandboxLifecycleHooksForIds throws on an unknown hook name, so a typo'd rig
  // credential_hook fails the turn HERE (per-turn resolution) rather than being
  // silently dropped — the fail-visible contract the brief requires.
  if (options.rigSetup) {
    agentRigSetup.set(agent, options.rigSetup);
  }
  if (options.rigCredentialHookIds && options.rigCredentialHookIds.length > 0) {
    agentRigCredentialHooks.set(agent, sandboxLifecycleHooksForIds(options.rigCredentialHookIds));
  }
  maybeInstallLazyToolTransport(agent, settings, options);
  applyMcpApprovalPolicy(
    agent,
    settings,
    options.connectorActionPolicy,
    options.resolvedMcpConnectionIds,
    approvedToolCallIdsOf(options),
  );
  installAttemptConnectorActionPolicy(
    agent as unknown as ApprovalCapableAgent,
    options.attemptConnectorActionBindings ?? [],
    options.connectorActionPolicy,
    approvedToolCallIdsOf(options),
  );
  installInteractionInterventionPolicy(
    agent as unknown as ApprovalCapableAgent,
    approvedToolCallIdsOf(options),
    options.unattendedNow === true,
  );
  installModelArgumentAdmission(agent as unknown as ApprovalCapableAgent);
  installModelMcpCallIdentity(agent as unknown as ApprovalCapableAgent);
  installRouteMoveOrdering(agent as unknown as ApprovalCapableAgent);
  if (options.unattendedNow) {
    installUnattendedApprovalRefusal(
      agent as unknown as ApprovalCapableAgent,
      approvedToolCallIdsOf(options),
    );
  }
  installToolPreflightContainment(agent as unknown as ApprovalCapableAgent);
  if (options.toolResultFollowUp) {
    installToolResultFollowUp(agent, options.toolResultFollowUp);
  }
  if (options.toolOutputSecretRedaction) {
    installToolOutputSecretRedaction(agent, options.toolOutputSecretRedaction);
  }
  installRepeatedToolCallGuard(agent);
  installTurnToolFailureLoopGuard(agent, options.inputWaitYield);
  if (options.modelToolResultStore) {
    installModelToolResultStore(agent, options.modelToolResultStore);
  }
  if (options.commandCompletionDelivery) {
    installCommandCompletionDelivery(agent, options.commandCompletionDelivery);
  }
  installSandboxSetupNoticeDelivery(agent, {
    ...(options.onSandboxSetupNoticeDelivered
      ? { onDelivered: options.onSandboxSetupNoticeDelivered }
      : {}),
  });
  return agent;
}
