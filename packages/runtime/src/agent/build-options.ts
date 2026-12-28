import type { MCPServer, Model } from "@openai/agents";
import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import type {
  AttemptToolCatalog,
  GenerateImageToolInput,
  HumanInputResponse,
  LatencyMode,
  ReasoningEffort,
  ResolvedAgentConfig,
  ResourceRef,
  SecretResolver,
  VideoGenerationCapabilities,
  VideoGenerationToolResult,
  VideoGenerationUnavailableResult,
} from "@opengeni/contracts";
import type {
  AgentPromptResources,
  AgentPromptToolAvailability,
  RigInstructionsContext,
  WorkspaceEnvironmentContext,
} from "../agent-instructions";
import type { CommandCompletionDelivery } from "../command-completion-delivery";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import type { InputWaitYield } from "../input-wait-yield";
import type { LazyToolTransport } from "../lazy-tool-transport";
import type { ModelToolResultStore } from "../model-tool-result-store";
import type { PublishRepositorySkills } from "../repository-skills-context";
import type { RetainableSessionImageOutputHook } from "../retained-session-image";
import type { RuntimeSkillActivation } from "../runtime-skills";
import type { SandboxFileDownload } from "../sandbox-setup/file-downloads";
import type { RigSetupDescriptor } from "../sandbox-setup/lifecycle-hooks";
import type { ManagedCodemodeClientDownload } from "../sandbox/codemode-client";
import type { CredentialEnvironment } from "../sandbox/credential-profile-delivery";
import type { TurnToolCancellationFence } from "../sandbox/turn-tool-cancellation/types";
import type { SkillCatalogDescriptor } from "../skill-catalog";
import type { ToolOutputSecretRedaction } from "../tool-output-secret-redaction";
import type { ToolResultFollowUp } from "../tool-result-follow-up";
import type {
  AttemptConnectorActionBinding,
  ConnectorActionPolicyHooks,
} from "../tools/connector-action-hooks";
import type { RepositorySkillReaderMode } from "../workspace-skills";
import type { PersistentSessionSettings } from "./session-instructions";

/** How the computer tool reaches the model: screenshots, text only, or not at all. */
export type ComputerToolMode = "function-image" | "disabled" | "function-text";

export type BuildAgentOptions = {
  /** Admitted decision provider; caller owns its accounting and cancellation. */
  toolSearchDecisionModel?: import("@opengeni/decisions").DecisionModel | undefined;
  /**
   * The probability above which a tool search loads a judged candidate, for
   * `toolSearchDecisionModel`'s calibration. Unset keeps the built-in 0.5.
   */
  toolSearchLoadThreshold?: number | undefined;
  /**
   * Called when a tool search's decision model fails or misses its deadline
   * and the search falls back to keywords: the search result says only that
   * it fell back.
   */
  onToolSelectionError?:
    | ((failure: import("../tool-discovery-decision").ToolSelectionFailure) => void)
    | undefined;
  /**
   * Ranks tools by meaning alongside keywords in tool search; the caller owns
   * its route checks. Absent means keyword ranking alone.
   */
  toolSearchMeaningRanker?: import("../tool-discovery-meaning").ToolMeaningRanker | undefined;
  /** Durable router use survives capability and tool-policy changes. */
  toolRouterInHistory?: boolean;
  /**
   * `false` when the host proved from frozen facts that nothing this attempt
   * attaches is deferred (see the worker's `turnToolRouterExpected`). Pending
   * background preparation alone then exposes no search router, and the
   * instructions omit tool discovery. Tools that do turn out searchable still
   * expose it, so nothing becomes unreachable. Omitted keeps today's rule.
   */
  toolRouterExpected?: boolean;
  /**
   * The session's frozen first-request tools revision
   * (`sessions.first_request_tools_revision`). From revision 1, `list_models`
   * and `privacy_facts` are found through tool search on a turn that expects
   * the search router anyway. From revision 2, `tool_result_read` is in every
   * request instead of behind search. Omitted is revision 0: they stay in
   * every request and the reader stays searchable, byte-identical to earlier
   * requests.
   */
  firstRequestToolsRevision?: number;
  /**
   * How a chat with repositories offers `repository_skill_read`. `listed`
   * (default) puts it in every request. A chat whose prompt epoch began
   * without it (its first repository came mid-chat) keeps its tool list:
   * `searchable` finds it through the turn's tool search, and `files` (no
   * search this turn) leaves it out, so the index says to read SKILL.md with
   * file tools. See docs/prompt-epochs.md.
   */
  repositorySkillReader?: RepositorySkillReaderMode;
  /** Live authority fence for intrinsic sandbox tools outside the MCP gateway. */
  authorizeAttemptExecution?: () => Promise<void> | void;
  /** Trusted attempt-local wait receipt shared with prepared tools. */
  inputWaitYield?: InputWaitYield;
  model?: Model;
  /** Attach the built-in structured human-input tool. Default: enabled. */
  humanInputEnabled?: boolean;
  /**
   * Whether this session has a parent agent (frozen at create). `true` adds the
   * parent-agent guidance to `request_human_input`, `false` leaves it out, and
   * omitted keeps it conditioned on being a sub-session.
   */
  subSession?: boolean;
  /**
   * The agent also has `decision_card`: `request_human_input` then says when to
   * use which, and takes a priority. Omitted or false keeps today's bytes.
   */
  decisionCards?: boolean;
  /**
   * The session is unattended (frozen at create): no person will see or answer
   * a question until the task ends. Both compositions say so, and the
   * human-input tool is not attached. Omitted or false keeps today's bytes.
   */
  unattended?: boolean;
  /**
   * No person answers during this attempt (the chat's current setting, which
   * can change after it starts). Only call-time behaviour follows it: a call
   * that needs approval, a question and a hand-off to a person are refused
   * with a tool result instead of waiting. The instructions and tools follow
   * `unattended`, so earlier requests' text never changes.
   */
  unattendedNow?: boolean;
  /**
   * Secret facts for this attempt. `referencesEnabled` is true when the host
   * resolves `{{secret:…}}` references (the secrets prompt module renders
   * only then). `hasActingHuman` admits Only-me secret questions;
   * `validateQuestionVault` rejects a named vault that cannot take the answer
   * (for example a connected 1Password vault, Q-05) with a model-facing reason.
   */
  secrets?: {
    referencesEnabled: boolean;
    hasActingHuman: boolean;
    validateQuestionVault?: (input: {
      vault: string;
      saveTo: "user" | "task" | "workspace";
    }) => Promise<string | null>;
  };
  /** Settled response for the one internal human-input interruption resumed by this run. */
  humanInputResponse?: {
    requestId: string;
    toolCallId: string;
    response: HumanInputResponse;
  };
  reasoningEffort?: ReasoningEffort;
  /**
   * Provider-generated Responses summaries. Omitted preserves the existing wire
   * (`detailed`); `none` sends no `reasoning.summary`, so none is written.
   */
  reasoningSummary?: "auto" | "detailed" | "none";
  /** Product latency selection frozen onto this turn. */
  latencyMode?: LatencyMode;
  /** Provider-specific wire value resolved by the worker (`fast` or `priority`). */
  serviceTier?: "fast" | "priority" | "ultrafast";
  /**
   * Responses `text.verbosity`, set only for routes and models that accept it.
   * Hosts must keep it constant for a session: like reasoning effort, a
   * provider may treat it as part of the cached prompt prefix, so a
   * per-message value could defeat prompt caching.
   * Omitted sends no `text` settings, byte-identical to earlier requests.
   */
  textVerbosity?: "low" | "medium" | "high";
  // Per-turn gating overrides for the multi-provider path. Each defaults to
  // today's settings-derived behaviour when omitted, so the legacy
  // global-client callers (no model resolution) are byte-for-byte unchanged.
  //
  // - hostedWebSearch: attach the hosted web_search tool. Only the providers
  //   that actually execute it (built-in OpenAI/Azure; a registry model that
  //   opts in) should get it — Fireworks accepts the param but no-ops it, which
  //   would hand the agent a dead tool. Default: settings.webSearchEnabled.
  // - encryptedReasoning: round-trip reasoning.encrypted_content via
  //   providerData.include. Only the Responses API carries it; the chat wire
  //   API has no such field, so registry "chat" providers turn it off.
  //   Default: settings.openaiReasoningEncryptedContent.
  // - structuredToolTransport: whether the backend supports the Responses
  //   HOSTED sandbox-tool transport — notably the hosted `apply_patch` tool.
  //   The SDK's sandbox capabilities
  //   pick hosted-vs-function purely from the bound model instance's constructor
  //   name (supportsApplyPatchTransport / supportsStructuredToolOutputTransport).
  //   Our codex turns run the OpenAIResponsesModel — which the SDK reads as
  //   hosted-capable — but route it to the ChatGPT/Codex backend, which REJECTS
  //   the hosted `apply_patch` type ("Unsupported tool type: apply_patch",
  //   verified live). Gateway routes also use ordinary function tools. When
  //   false, Opengeni keeps function `apply_patch` and converts successful
  //   `view_image` data URLs back into typed input_image content when the
  //   selected model has a proven image-input wire.
  hostedWebSearch?: boolean;
  /** Deployment route's static hosted-search context budget, not a turn classifier. */
  hostedWebSearchContextSize?: "low" | "medium" | "high";
  /** Stable provider-specific image-generation transport for this turn. */
  imageGeneration?:
    | { kind: "native_hosted" }
    | {
        kind: "provider_adapter";
        execute: (
          input: GenerateImageToolInput,
          context: { toolCallId: string },
        ) => Promise<unknown>;
      };
  /**
   * Host-owned durable asynchronous video-generation boundary for this turn.
   * Both calls read the workspace's live state, so a turn can turn video on
   * and use it; while video can't run they return an `unavailable` result.
   */
  videoGeneration?: {
    capabilities: () => Promise<VideoGenerationCapabilities | VideoGenerationUnavailableResult>;
    execute: (
      input: import("@opengeni/contracts").GenerateVideoToolInput,
      context: { toolCallId: string },
    ) => Promise<VideoGenerationToolResult>;
  };
  encryptedReasoning?: boolean;
  structuredToolTransport?: boolean;
  /** Explicit provider-contained progressive tool-disclosure strategy. */
  lazyToolTransport?: LazyToolTransport;
  /**
   * Tools the turn's opening context is for (a new session's frozen opening
   * tools). The turn's first model step loads them the way a tool_search by
   * name does, without a provider call; the tool block is unchanged.
   */
  openingToolNames?: readonly string[];
  /**
   * Exact-attempt tool preparation fence. When present, progressive disclosure
   * may issue the first provider request with only eager tools plus tool_search;
   * search, deferred invocation, and catalog-dependent runtime join it. A host
   * may separately exempt an exact attempt-local tool below.
   */
  toolPreparationReady?: Promise<void>;
  /** Start the owned deferred preparation if tool demand precedes provider dispatch. */
  startToolPreparation?: () => void;
  /**
   * Exact attempt-local function names that remain visible and executable while
   * deferred catalog preparation is pending. This is a per-tool exception; it
   * must never be used to make a whole MCP carrier eager.
   */
  preparationIndependentToolNames?: readonly string[];
  // Whether this turn's resolved model accepts image input. This is derived
  // from ConfiguredModel.capabilities.inputModalities at the worker boundary.
  // False removes image-only sandbox tools and projects images out of each
  // provider request without mutating Opengeni's durable history. Omitted keeps
  // the legacy built-in path image-capable.
  supportsImageInput?: boolean;
  /** Exact typed `input_file` MIME allow-list; omitted preserves legacy behavior. */
  inputFileMediaTypes?: readonly string[];
  /** @deprecated Managed ComputerSession tools replace model-bound desktop capability tools. */
  computerToolMode?: ComputerToolMode;
  /** @deprecated Managed ComputerSession tools replace model-bound desktop readiness hooks. */
  onComputerUseReady?: (session: SandboxSessionLike) => Promise<void>;
  /** Persist intentional image outputs before the SDK can add them to history. */
  onRetainableSessionImageOutput?: RetainableSessionImageOutputHook;
  // The LIVE, by-reference connector-namespace Set from prepareAgentTools
  // (codexConnectorNamespaces): fills during each turn's codex_apps tools/list,
  // read per model call by the codex tool_search description so the model sees
  // the account's ACTUALLY-connected sources (codex-rs parity). Only meaningful
  // on the codex tool-search path.
  codexConnectorNamespaces?: ReadonlySet<string>;
  /** Live: best-effort MCP servers unavailable this attempt (PreparedAgentTools.unavailableMcpServers). */
  unavailableMcpServers?: ReadonlyMap<string, string>;
  // Stable key for provider-side prompt prefix caches: the session id, or a
  // workspace hash on the built-in route for GPT-5.6+ models (see the worker's
  // promptCacheKeyForTurn). The worker passes this only for transports whose
  // docs/API surface accept prompt_cache_key; registry providers that use a
  // different affinity field stay unset to avoid unknown-parameter 400s.
  promptCacheKey?: string;
  sandboxEnvironment?: Record<string, string>;
  /**
   * Host assertion that the selected sandbox/machine passed the exact artifact
   * runtime manifest, integrity, target, and capability preflight. This enables
   * the optional standalone-file runtime and its startup doctor; collaborative
   * artifact skills are admitted independently from the frozen attempt catalog.
   */
  artifactRuntimeAvailable?: boolean;
  // The EFFECTIVE/active compute backend for this turn. `settings.sandboxBackend`
  // is the session's HOME backend (the default cloud group box it was created
  // with); when a session has swapped its active sandbox to a connected machine
  // (active_sandbox_id → a selfhosted lease, while the home backend stays the
  // cloud default), the worker passes that machine's backend here so
  // filesystem-touching lifecycle hooks key off where the agent ACTUALLY runs,
  // not where it was created. The one such hook today is the repository clone
  // (sandboxRepositoryCloneHooks): a bring-your-own machine owns its real disk,
  // so the platform must NEVER `git clone` onto it. Defaults to
  // settings.sandboxBackend, so the legacy cloud paths are byte-for-byte
  // unchanged and a session whose HOME backend is "selfhosted" is gated with no
  // caller change.
  activeSandboxBackend?: Settings["sandboxBackend"];
  /**
   * The session's own sandbox backend, which moving the session to another
   * machine never changes. The worker rewrites `settings.sandboxBackend` to the
   * route a turn runs on (a chat created on a Connected Machine runs on the
   * deployment's managed sandbox after a move there), so the system prompt
   * keys off this instead and stays byte-identical across the move
   * (`promptSandboxBackend`). Defaults to `settings.sandboxBackend`.
   */
  homeSandboxBackend?: Settings["sandboxBackend"];
  /**
   * Repositories removed from the session that may still be in a managed
   * sandbox. Their folders and unused credential bindings are removed before
   * the agent starts (never on a Connected Machine). `retained` lists the
   * repositories other sessions sharing the box still attach; whatever they
   * use is kept.
   */
  repositoryRemoval?: {
    removed: Extract<ResourceRef, { kind: "repository" }>[];
    retained: ResourceRef[];
    /**
     * Best-effort revoke a removed repository's dedicated github.com App
     * installation token before deleting it. Only for tokens Opengeni's own
     * GitHub App minted; off when a host supplies Git credentials.
     */
    revokeDedicatedGitHubAppTokens?: boolean;
    /** Called once the sandbox no longer holds the removed repositories. */
    onCleaned?: () => Promise<void>;
  };
  /** Exact host-native root for an active Connected Machine. Required when the
   * effective backend is selfhosted so the model sees the real filesystem. */
  sandboxWorkspaceRoot?: string;
  fileResourceDownloads?: SandboxFileDownload[];
  mcpServers?: MCPServer[];
  /** Exact prepared tool authority used to admit tool-bound native Skills. */
  attemptToolCatalog?: AttemptToolCatalog;
  /** Exact broker-resolved connection identity frozen during MCP preparation. */
  resolvedMcpConnectionIds?: ReadonlyMap<string, string>;
  /** Attempt-bound connector Allow/Ask/Block enforcement and safe audit hooks. */
  connectorActionPolicy?: ConnectorActionPolicyHooks;
  /** Private connector identities for exact-name attempt-local model tools. */
  attemptConnectorActionBindings?: readonly AttemptConnectorActionBinding[];
  /** Exact open-suffix call the current human approved before this agent was rebuilt. */
  approvedToolCallId?: string;
  /**
   * Every open-suffix call this resume runs as approved: the trigger's and the
   * sibling approvals of the same pause decided before it began.
   */
  approvedToolCallIds?: readonly string[];
  // Historical prompt-replay/embedding compatibility slot. New Knowledge is
  // retrieved through tools and must not be composed here as standing guidance.
  // Omitted/blank preserves the existing prompt bytes.
  workspaceMemory?: string;
  // Exact-attempt active policy and preference descriptor block. When present,
  // runtime uses the structured governance precedence branch; absent preserves
  // the historical instruction composition byte-for-byte.
  workspaceGovernance?: string;
  workspaceEnvironment?: WorkspaceEnvironmentContext;
  /**
   * GitHub login of the person whose personal GitHub identity repositories in
   * this session are mounted with. Prompt text only: never a credential, and
   * omitted keeps the repository identity clause generic.
   */
  personalGitHubLogin?: string;
  // M3 rig runtime binding (all absent ⇒ a rig-less turn, byte-for-byte today).
  //  - `rig`: renders the non-bypassable rig doctrine block in the CORE.
  //  - `rigSetup`: the rig version's setup script, run ONCE per box (marker-
  //    guarded) as the FIRST beforeAgentStart hook so later hooks see its tooling.
  //  - `rigCredentialHookIds`: the rig version's credential_hooks, unioned with
  //    the deployment preparation-profile hooks. Resolved (and VALIDATED — an
  //    unknown name throws here, at build = per-turn resolution time) so a typo'd
  //    hook fails the turn instead of being silently ignored.
  rig?: RigInstructionsContext;
  rigSetup?: RigSetupDescriptor;
  rigCredentialHookIds?: string[];
  // TOKEN-BROKER (B1): the run-scoped GitHub App installation token alias,
  // minted ONCE per turn by the worker (sandboxEnvironmentForRun's `gitToken`).
  // Kept for back-compat; internally it maps to gitTokenSeeds.github.
  gitTokenSeed?: string;
  // Provider-token map for GitHub/GitLab/Azure DevOps. Threaded here OFF-
  // MANIFEST — it is NOT part of sandboxEnvironment (the manifest env), so token
  // VALUES never trigger the SDK's provided-session env-delta guard even though
  // they rotate every turn. buildAgent stashes them alongside the agent's
  // repository-clone hooks; runStream forwards them into the hook context, which
  // seeds provider token FILES before the clone/setup runs.
  gitTokenSeeds?: GitTokenSeeds;
  // Provider-neutral, independently mintable credentials. Binding ids remain
  // off-manifest and are hashed before they influence sandbox paths.
  gitCredentialBindings?: GitCredentialBindingSeed[];
  // CODEMODE: the run-scoped delegated token to seed into
  // $OPENGENI_CODEMODE_TOKEN_FILE. Like gitTokenSeed, this stays off the
  // manifest/env delta and is written into the sandbox filesystem by a lifecycle
  // hook before the agent starts.
  codemodeTokenSeed?: string;
  // Durable Opengeni session and turn-attempt identity used only to derive the
  // off-manifest, per-attempt token file. Required together with
  // codemodeTokenSeed: two sessions sharing one box never overwrite the same
  // pointer, and a process an earlier attempt started never reads a later
  // attempt's bearer.
  codemodeTokenSessionId?: string;
  codemodeTokenAttemptId?: string;
  // Signed, digest-addressed URL for the release's managed Codemode client so a
  // fresh box fetches it in one command. Absent: the bytes are staged as before.
  codemodeClientDownload?: ManagedCodemodeClientDownload;
  /**
   * Whether this attempt exposes the frozen Codemode catalog. Managed sandboxes
   * infer this from `codemodeTokenSeed`; Connected Machines set it explicitly
   * because their bearer is delivered per exec rather than through a token file.
   */
  codemodeAvailable?: boolean;
  /**
   * Whether this attempt offers the Jev-backed `code_search` tool. Adds one
   * short directive so the agent starts code investigation with it.
   */
  codeSearchAvailable?: boolean;
  // Sessions without a semantic title only: inject a one-shot instruction into
  // the FIRST model call telling it to title the session via
  // opengeni__set_session_title.
  // Keeping this out of the persistent Agent.instructions prevents every
  // tool-follow-up model call in the turn from re-running setup. The worker
  // enables this only while the durable title is absent or still the automatic
  // fallback and the tool is usable, so older sessions can self-heal on their
  // next model turn.
  missingSessionTitleHint?: boolean;
  /** @deprecated Use missingSessionTitleHint. */
  genesisTitleHint?: boolean;
  /**
   * @deprecated Retained as an input-compatibility shim. Persistent display
   * metadata no longer enters the prompt-cache-critical system instructions.
   */
  persistentSessionSettings?: PersistentSessionSettings;
  /**
   * The session's frozen agent configuration. Absent or null keeps the legacy
   * instructions byte-for-byte and the historical tool/provider request surface;
   * a configuration selects the modular composer (identity, base behavior,
   * runtime mechanics, capability modules) and gates tool families.
   */
  agentConfig?: ResolvedAgentConfig | null;
  /**
   * Modular composer only: the workspace identity tier (explicit workspace
   * default identity, else the legacy `agentInstructions` persona). Unlike
   * `instructionsTemplate`, workspace governance never drops it.
   */
  workspaceAgentIdentity?: string;
  /**
   * Modular composer only: resource facts for module selection. Derived from
   * the build resources and options when omitted.
   */
  agentPromptResources?: AgentPromptResources;
  /**
   * Modular composer only: frozen per-attempt tool availability (see
   * `deriveAgentPromptToolAvailability`). It suppresses instruction clauses
   * for tools proven absent and never changes the executable catalog. Omitted
   * means unknown and keeps every clause; the legacy composition ignores it.
   */
  agentPromptToolAvailability?: AgentPromptToolAvailability;
  // Per-call agent persona override (the white-label surface). Resolved by the
  // caller as session > workspace > deployment default; when omitted the
  // runtime falls back to settings.agentInstructionsTemplate. The runtime
  // substitutes the non-bypassable CORE at AGENT_INSTRUCTIONS_CORE_PLACEHOLDER
  // (or appends it when the template omits the marker), so an override can
  // restyle the persona but never drop the goal-loop contract or environment
  // block.
  instructionsTemplate?: string;
  // Per-SESSION persona/system instructions (the per-agent-type prompt lever an
  // embedding host supplies at session create). Composed AFTER the workspace
  // instructionsTemplate + the non-bypassable CORE, so it refines the workspace
  // persona for this one session without dropping the goal-loop/environment
  // contract. Rides the SAME instructions channel (system-level) — NEVER a user/
  // timeline message. Omitted ⇒ the composed instructions are byte-identical to
  // a workspace-only persona.
  sessionInstructions?: string;
  /**
   * The instructions of the agent revision this chat is bound to
   * (`sessions.agent_prompt_revision`), composed as their own layer after the
   * Codemode/code-search directives and before Git bindings, memory and
   * session instructions. Omitted for every chat not bound to an agent
   * revision, whose instructions stay byte-identical.
   */
  agentInstructions?: string;

  skillActivations?: readonly RuntimeSkillActivation[];
  /** Host-owned descriptors and reader; mutually exclusive with skillActivations. */
  skillCatalog?: readonly SkillCatalogDescriptor[];
  /** Worker has persisted the catalog in conversation history before inference. */
  skillCatalogInHistory?: boolean;
  /**
   * Internal per-attempt cancellation boundary. The worker supplies Temporal's
   * signal so an in-flight shell process is interrupted immediately instead of
   * holding Steer/Pause behind its requested yield or natural exit.
   */
  turnCancellationSignal?: AbortSignal;
  /**
   * Leave repository skills unindexed and tell the model where to look
   * instead. Set for sessions whose workspace is provisioned lazily, where
   * indexing would be the operation that prepares it (box, environment setup,
   * clone) before the first model request; that preparation then starts when
   * a tool first uses it.
   */
  deferRepositorySkillIndex?: boolean;
  /**
   * Stores the run's repository Skill index durably (see
   * `PublishRepositorySkills`). Called once per run before the first model
   * request: with the index when discovery finishes, or null for a deferred
   * index. Without it no index is shown; the system prompt still says where
   * repository skills live.
   */
  publishRepositorySkills?: PublishRepositorySkills;
  /**
   * Receives the physical sandbox-tool fence at agent construction time. A
   * cancelled/fenced worker attempt must await it before publishing its durable
   * attempt-quiesced receipt.
   */
  onToolCancellationFence?: (fence: TurnToolCancellationFence) => void;
  /**
   * The attempt's secret resolver (W1 delivery). Sandbox commands, stdin,
   * patches and image paths holding `{{secret:…}}` / `{{secretfile:…}}`
   * references are resolved at the physical exec boundary; everything
   * recorded keeps the references. Omitted: references pass through literally.
   */
  secretResolver?: SecretResolver | null;
  /**
   * The attempt's credential profile: variables added to the environment of
   * every sandbox command (exec_command and background commands), resolved
   * through `secretResolver` like any other reference. Omitted: commands get
   * no profile variables.
   */
  credentials?: CredentialEnvironment | null;
  /**
   * The session's finished background commands, delivered with the next
   * plain-text tool result (command-completion-delivery.ts).
   */
  commandCompletionDelivery?: CommandCompletionDelivery | null;
  /**
   * The attempt's store for function-tool output larger than the model's
   * inline tool-output budget (model-tool-result-store.ts): the full text is
   * kept and the model receives a view with the call that reads the rest.
   * Attempt tools use the same store through `prepareAgentTools`.
   */
  modelToolResultStore?: ModelToolResultStore | null;
  /**
   * Hides saved secret values the session resolved in every tool result
   * before the model, the stored events or the oversized-result store see it
   * (tool-output-secret-redaction.ts). Omitted: results are kept as produced.
   */
  toolOutputSecretRedaction?: ToolOutputSecretRedaction | null;
  /**
   * Receives each sandbox setup notice appended to a tool result
   * (sandbox-setup-notices.ts), so audit views can show the tool's own output.
   */
  onSandboxSetupNoticeDelivered?: (appended: string) => void;
  /**
   * Runs after each function tool returns and may replace the result the
   * model reads (tool-result-follow-up.ts). Results only: the tools list and
   * instructions stay the same.
   */
  toolResultFollowUp?: ToolResultFollowUp;
};
