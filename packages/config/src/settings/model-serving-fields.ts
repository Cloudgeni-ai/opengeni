import { ANTIGRAVITY_GEMINI_SLUG } from "@opengeni/antigravity-subscription/constants";
import { ReasoningEffort } from "@opengeni/contracts";
import { XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS } from "@opengeni/xai-subscription";
import { z } from "zod";
import { DEFAULT_AGENT_INSTRUCTIONS } from "../defaults";
import { EnvReasoningSummaries } from "../models/reasoning-summaries";
import { WebSearchProviderCredentialsSchema } from "../web-search";
import {
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  DEFAULT_MODEL_STREAM_PROGRESS_TIMEOUT_MS,
} from "./default-values";
import { EnvAzureOpenAIResourceNames, EnvBoolean } from "./env-values";

export const modelServingFields = {
  // Codex (ChatGPT) subscription: when enabled, a per-workspace connected
  // subscription is injected as a synthetic "codex-subscription" registry
  // provider whose models route through the ChatGPT backend (@opengeni/codex).
  codexSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_CODEX_SUBSCRIPTION_ENABLED
  // The function `apply_patch` package (on by default; set false to restore the
  // plain tool): an optional `then` command run once after the patch applies,
  // through exec_command, with its result in the same tool output; one prompt
  // sentence suggesting it; and per-section application (an empty Add File
  // creates an empty file, an Invalid Context failure shows the closest region
  // of the file, out-of-order hunks are retried in file order).
  experimentApplyPatchThen: EnvBoolean.default(true), // OPENGENI_EXPERIMENT_APPLY_PATCH_THEN
  // Explicit operator opt-in for active turns to continue using provider extra credits.
  // Default: re-admit each model request against included subscription usage.
  // SuperGrok/xAI connected subscription. This is a workspace-scoped OAuth
  // account pool and a distinct rail from the existing xai/* API-key provider.
  supergrokSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_SUPERGROK_SUBSCRIPTION_ENABLED
  antigravitySubscriptionEnabled: EnvBoolean.default(false),
  antigravityOAuthClientId: z.string().trim().min(1).optional(),
  antigravityOAuthClientSecret: z.string().trim().min(1).optional(),
  antigravityOAuthRedirectUri: z.url().optional(),
  /** The CLI release this deployment presents itself as (for example 1.2.3) and its build number. */
  antigravityClientVersion: z.string().trim().min(1).optional(),
  antigravityClientBuild: z.string().trim().min(1).optional(),
  antigravitySubscriptionModels: z.array(z.string().regex(ANTIGRAVITY_GEMINI_SLUG)).default([]),
  cursorSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_CURSOR_SUBSCRIPTION_ENABLED
  /** Only these user ids may connect and use Cursor accounts. Unset means everyone. */
  cursorSubscriptionUserIds: z.array(z.string().min(1)).min(1).optional(), // OPENGENI_CURSOR_SUBSCRIPTION_USER_IDS
  /** Offers each Claude subscription model a second time, run by Claude Code's own software. */
  claudeCodeEngineEnabled: EnvBoolean.default(false), // OPENGENI_CLAUDE_CODE_ENGINE_ENABLED
  /** Only these user ids may choose those models. Unset means everyone. */
  claudeCodeEngineUserIds: z.array(z.string().min(1)).min(1).optional(), // OPENGENI_CLAUDE_CODE_ENGINE_USER_IDS
  /** The private service that runs Cursor's and Claude Code's own software (scripts/local-engines). */
  localEnginesUrl: z.url().optional(), // OPENGENI_LOCAL_ENGINES_URL
  localEnginesKey: z
    .string()
    .regex(/^[\da-f]{64}$/u)
    .optional(), // OPENGENI_LOCAL_ENGINES_KEY
  claudeSubscriptionEnabled: EnvBoolean.default(false), // OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED
  // Offers "Claude Code (API key)" in Connect provider: the Anthropic API key
  // connection, explained for people whose Claude plan includes monthly API
  // credits. Display only; it is independent of the Claude subscription.
  claudeCodeApiKeyEnabled: EnvBoolean.default(false), // OPENGENI_CLAUDE_CODE_API_KEY_ENABLED
  // Maximum silence between complete, valid SuperGrok SSE data events. This is
  // not a request/run duration cap; every valid event resets the timer.
  supergrokResponseStreamIdleTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS),
  // Maximum silence between response bytes on a generic OpenAI-compatible
  // model stream (built-in OpenAI/Azure and registry chat/responses providers).
  // Not a request/run duration cap: every received byte resets the timer, and
  // it measures only time spent waiting on the provider for the next chunk. A
  // stalled stream fails as a retryable provider failure so finite same-turn
  // recovery replaces it. A registry provider may override it with
  // `streamIdleTimeoutMs`. Codex, SuperGrok, and Anthropic Messages own their
  // transport-specific idle timers.
  modelStreamIdleTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS),
  // Maximum wait across keepalive-only stream traffic for the next
  // model-progress event (registry override: `streamProgressTimeoutMs`).
  // Never shorter than modelStreamIdleTimeoutMs.
  modelStreamProgressTimeoutMs: z.coerce
    .number()
    .int()
    .positive()
    .max(24 * 60 * 60_000)
    .default(DEFAULT_MODEL_STREAM_PROGRESS_TIMEOUT_MS),
  // Expose the connected apps attached to a Codex subscription through the
  // synthetic codex_apps MCP server. Independent from subscription routing so
  // operators can use Codex models without exposing ChatGPT connectors.
  codexConnectedAppsEnabled: EnvBoolean.default(false), // OPENGENI_CODEX_CONNECTED_APPS_ENABLED
  codexProductSku: z.string().optional(), // OPENGENI_CODEX_PRODUCT_SKU (X-OpenAI-Product-Sku, apps only)
  // Progressive MCP disclosure (Codex-CLI-style tool_search): on a codex turn,
  // flag non-eager selected MCP tools `defer_loading:true` (dropping their
  // schemas from model context) and add one client-executed tool_search tool
  // that BM25-discloses bounded matches. Only an exact session tool ref with
  // `eager:true` stays on the startup path; mandatory selection alone does not
  // imply eagerness. Default ON so selected connector catalogues do not consume
  // every Codex turn's context. Operators may explicitly disable it for
  // emergency compatibility diagnosis.
  // OPENGENI_CODEX_TOOL_SEARCH_ENABLED
  codexToolSearchEnabled: EnvBoolean.default(true),
  // Carry Codex subscription model requests over the backend's Responses
  // WebSocket (one warm connection per conversation) instead of a new HTTP
  // request per step. Requests the socket cannot carry fall back to HTTP.
  // OPENGENI_CODEX_RESPONSES_WEBSOCKET_ENABLED
  codexResponsesWebSocketEnabled: EnvBoolean.default(true),
  // The same transport for the OpenAI API (/v1/responses) and Azure OpenAI's
  // v1 API (/openai/v1/responses): one connection per conversation, each step
  // continuing the previous response with only its new input. Other
  // OpenAI-compatible hosts always use HTTP.
  // OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED
  openaiResponsesWebSocketEnabled: EnvBoolean.default(true),
  // Model provider HTTP calls share one warm, multiplexed HTTP/2 connection
  // per provider origin, kept open across quiet spells shorter than 15
  // minutes. Origins that do not negotiate HTTP/2 use pooled HTTP/1.1 either
  // way; false sends every provider call over pooled HTTP/1.1.
  // OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED
  modelProviderHttp2Enabled: EnvBoolean.default(true),
  // Provider-neutral progressive disclosure for direct OpenAI/Azure native
  // client search and ordinary-function generic dispatch. Kept separate from
  // the Codex rollout so an emergency Codex opt-out cannot disable every model.
  // OPENGENI_LAZY_TOOL_SEARCH_ENABLED
  lazyToolSearchEnabled: EnvBoolean.default(true),
  // Typed decision-model category, separate from conversational models. Explicit
  // configuration is shared by tool discovery and code search; no account fallback.
  decisionModelProvider: z.enum(["jev", "openai", "openrouter"]).optional(),
  decisionModelId: z.string().trim().min(1).optional(),
  decisionModelApiKey: z.string().optional(),
  decisionModelBaseUrl: z.string().url().optional(),
  // The exact URL an openai or openrouter decision model posts to, for a host
  // that serves the same API at another path (Azure AI Foundry serves the
  // openrouter-shaped API at <resource>/providers/microsoft/v1/systemone).
  // When set it replaces the base URL and the provider's /decisions path.
  // OPENGENI_DECISION_MODEL_ENDPOINT
  decisionModelEndpoint: z.string().url().optional(),
  // How an explicit decision model signs in. `deployment_identity` is for an
  // Azure resource (provider openai or openrouter with the resource's base URL
  // or endpoint): a Microsoft Entra token for the deployment's own identity,
  // the standard AZURE_TENANT_ID and AZURE_CLIENT_ID with
  // AZURE_FEDERATED_TOKEN_FILE or AZURE_CLIENT_SECRET, instead of a static key.
  // OPENGENI_DECISION_MODEL_AUTH
  decisionModelAuth: z.enum(["api_key", "deployment_identity"]).default("api_key"),
  // The probability above which tool search loads a candidate the decision
  // model judged. Decision models are calibrated differently, so a deployment
  // can tune it for its model. Unset keeps the built-in 0.5.
  // OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD
  toolSearchLoadThreshold: z.coerce.number().gt(0).lt(1).optional(),
  // Optional complete override for stateless public /decisions calls only.
  // Unset preserves the shared decision category; never mix credentials between categories.
  publicDecisionModelProvider: z.enum(["jev", "openai", "openrouter"]).optional(),
  publicDecisionModelId: z.string().trim().min(1).optional(),
  publicDecisionModelApiKey: z.string().optional(),
  publicDecisionModelBaseUrl: z.string().url().optional(),
  publicDecisionModelEndpoint: z.string().url().optional(),
  publicDecisionModelAuth: z.enum(["api_key", "deployment_identity"]).optional(),
  // D-43: dormant until the failover hooks and serving-model notice ship.
  subscriptionCrossProviderFailoverEnabled: EnvBoolean.default(false),
  // Multi-account P3 (auto-rotation): an account is "near exhaustion" — ineligible to be
  // rotated TO — when EITHER usage window (5h/weekly) is at/over this percent. Default 90 to
  // match the UI danger flip (UsageBar danger at pct >= 90). OPENGENI_CODEX_ROTATION_NEAR_EXHAUSTION_PCT.
  codexRotationNearExhaustionPct: z.coerce.number().int().min(1).max(100).default(90),
  reasoningConfigurationUpdatesEnabled: EnvBoolean.default(false),
  openaiReasoningEffort: ReasoningEffort.default("low"),
  // Responses reasoning summary per route and latency mode
  // (OPENGENI_REASONING_SUMMARY_JSON, see EnvReasoningSummaries). Like
  // reasoning effort it is fixed for a turn.
  reasoningSummaries: EnvReasoningSummaries,
  openaiAllowedReasoningEfforts: z.string().default("low,medium,high,xhigh,max"),
  // Default for new chats and scheduled tasks when the workspace has an
  // Opengeni credit balance, no saved workspace default, and no usable
  // connected subscription, and the deployment default is not already a
  // credits-billed model. Selected only when this model is selectable in the
  // workspace catalog; otherwise the first selectable credits model is used.
  // OPENGENI_CREDITS_DEFAULT_MODEL / OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT.
  creditsDefaultModel: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .refine((value) => !/[\u000A\u000D|]/u.test(value), {
      message: "credits default model must not contain newlines or the | field separator",
    })
    .default("gpt-6-luna"),
  // Preferred effort for the credits default. Clamped to the highest effort
  // the selected model supports at or below this value. Medium, the model's
  // own default: most first chats are everyday questions that should answer
  // quickly; anyone can raise it per chat or save a higher workspace default.
  creditsDefaultReasoningEffort: ReasoningEffort.default("medium"),
  openaiResponsesTransport: z.enum(["http", "websocket"]).default("http"),
  // Provider-assigned item ids (rs_/msg_/fc_…) in Responses API input are
  // resolved against the provider's server-side response store. That store is
  // not durable enough to anchor long runs on: a response that streamed fine
  // can be missing from the store on the very next model call, which then
  // fails with 400 "Item with id ... not found". "strip" removes the ids from
  // every model-call input so requests are self-contained — conversation
  // truth already lives client-side in session_history_items. "preserve"
  // keeps the SDK's pass-through behavior.
  openaiProviderItemIds: z.enum(["strip", "preserve"]).default("strip"),
  // With ids stripped the provider cannot resolve prior reasoning server-side,
  // so request reasoning.encrypted_content and send it back with each call:
  // reasoning continuity without depending on provider-side storage.
  openaiReasoningEncryptedContent: EnvBoolean.default(true),
  // prompt_cache_key scope on the built-in OpenAI/Azure route for GPT-5.6 and
  // later models. OpenAI's guide says the key is not needed to optimize
  // caching on those models and only separates cache accounting, so a
  // per-session key keeps every new session from reading a prefix the
  // workspace's other sessions already cached. "workspace" sends a one-way
  // hash of the workspace id; "session"
  // restores the session id. Older models, registry, Codex and Claude routes
  // always keep their existing keys.
  openaiPromptCacheKeyScope: z.enum(["workspace", "session"]).default("workspace"),
  // Model-call retry budget for transient provider failures (429s and friends).
  // The openai client default of 2 retries is too small for sustained TPM
  // backpressure during long autonomous runs.
  openaiMaxRetries: z.coerce.number().int().nonnegative().default(5),
  // Native hosted web search. The live Azure Responses path executes the
  // hosted web_search tool, so this is provider-unconditional: ON by default
  // on every provider, exposed only so operators can disable it. When true,
  // buildOpenGeniAgent attaches webSearchTool() to the agent's tools — it is
  // merged with the MCP-server tools (getAllTools = [...mcpTools, ...tools])
  // and the sandbox capability tools, never replacing them.
  webSearchEnabled: EnvBoolean.default(true),
  // Provider-agnostic web search (`web_search` / `web_fetch` agent tools,
  // see ./web-search.ts). Inert until a provider and its key are set; validated
  // lazily so a misconfiguration withholds the tools instead of failing boot.
  webSearchProvider: z.string().optional(),
  webFetchProvider: z.string().optional(),
  webSearchPrefer: z.string().optional(),
  webSearchProviderCredentials: WebSearchProviderCredentialsSchema,
  // Earlier single-provider settings, applied to the first provider of a slot.
  webSearchApiKey: z.string().optional(),
  webSearchBaseUrl: z.string().optional(),
  webFetchApiKey: z.string().optional(),
  webFetchBaseUrl: z.string().optional(),
  webSearchProviderMode: z.string().optional(),
  webSearchPricingJson: z.string().optional(),
  webSearchRequestTimeoutMs: z.coerce.number().int().positive().max(120_000).default(20_000),
  // Jev (TypeSafe's fast judge model) for worker-side agent tools. Without a
  // usable key every Jev-backed feature is off. The key stays on the server
  // (API and worker) and never reaches a sandbox or Connected Machine.
  jevApiKey: z.string().optional(),
  jevBaseUrl: z.string().url().default("https://api.typesafe.ai"),
  jevModel: z.string().trim().min(1).max(128).default("jev-latest"),
  jevRequestTimeoutMs: z.coerce.number().int().positive().max(120_000).default(10_000),
  // Jev-backed `code_search` agent tool. `off` never offers it, `opt_in` offers
  // it only where workspace settings enable it, `default_on` offers it
  // everywhere except workspaces that disable it, and `experiment` gives it to
  // a fixed half of sessions in workspaces without their own setting, for
  // comparison. It also needs jevApiKey.
  codeSearchMode: z.enum(["off", "opt_in", "default_on", "experiment"]).default("off"),
  // Muting a live GPT-Live voice when the caller asks it to be quiet. `off`
  // never offers it, `opt_in` offers it only where workspace settings enable
  // it, `default_on` everywhere except workspaces that disable it. It also
  // needs its own decision model below: the question it asks is only as good
  // as the model it was measured with, so no other category is borrowed.
  voiceSpokenStopMode: z.enum(["off", "opt_in", "default_on"]).default("off"),
  voiceSpokenStopModelProvider: z.enum(["jev", "openai", "openrouter"]).optional(),
  voiceSpokenStopModelId: z.string().trim().min(1).optional(),
  voiceSpokenStopModelApiKey: z.string().optional(),
  voiceSpokenStopModelBaseUrl: z.string().url().optional(),
  voiceSpokenStopModelEndpoint: z.string().url().optional(),
  voiceSpokenStopModelAuth: z.enum(["api_key", "deployment_identity"]).optional(),
  // Deployment-default agent persona template (the white-label surface). The
  // runtime resolves the effective template per turn as
  // per-session-override > per-workspace override > this default, substitutes
  // the non-bypassable CORE at AGENT_INSTRUCTIONS_CORE_PLACEHOLDER (or appends
  // it when the template omits the marker), and uses the result as the agent's
  // instructions. Defaulting to DEFAULT_AGENT_INSTRUCTIONS keeps the composed
  // default pinned by runtime tests.
  agentInstructionsTemplate: z.string().default(DEFAULT_AGENT_INSTRUCTIONS),
  deploymentAgentInstructions: z.string().optional(),
  azureOpenaiBaseUrl: z.string().optional(),
  azureOpenaiEndpoint: z.string().optional(),
  azureOpenaiDeployment: z.string().optional(),
  azureOpenaiApiVersion: z.string().optional(),
  azureOpenaiApiKey: z.string().optional(),
  azureOpenaiAdToken: z.string().optional(),
  azureOpenaiAuthMode: z
    .enum(["static", "deployment_identity", "workload_identity", "managed_identity"])
    .default("static"),
  /**
   * Let organization admins connect Azure OpenAI as this deployment's own
   * Microsoft Entra identity instead of a key or their own app. Off by
   * default: on a shared deployment every organization would sign in as the
   * same identity, so only an operator whose identity may serve all of them
   * turns it on. The identity is the standard AZURE_TENANT_ID and
   * AZURE_CLIENT_ID, with AZURE_FEDERATED_TOKEN_FILE (a workload identity) or
   * AZURE_CLIENT_SECRET.
   */
  azureOpenaiDeploymentIdentityEnabled: EnvBoolean.default(false), // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED
  /**
   * Which identity serves organizations that connect Azure OpenAI as this
   * deployment's own identity: `deployment_identity` (the default) is the
   * Microsoft Entra app above, with a federated token file or client secret;
   * `managed_identity` is the host's Azure managed identity (an Azure VM, VM
   * scale set, App Service or AKS node), user-assigned when AZURE_CLIENT_ID is
   * set and system-assigned otherwise. One is chosen explicitly; a failure of
   * one never falls back to the other.
   */
  azureOpenaiDeploymentIdentityAuth: z
    .enum(["deployment_identity", "managed_identity"])
    .default("deployment_identity"), // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH
  /**
   * The Azure OpenAI resources organizations may connect as this
   * deployment's own identity, by resource name, or `*` for any resource the
   * identity can reach. Startup requires one of the two where more than one
   * organization can connect (every product access mode but `local`); in
   * `local`, unset means `*`. Checked when an organization saves the
   * connection and again on every model request.
   */
  azureOpenaiDeploymentIdentityAllowedResources: EnvAzureOpenAIResourceNames, // OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES
  /** Microsoft Entra ID application identity, as the Azure SDKs read it. */
  azureTenantId: z.string().trim().min(1).optional(),
  azureClientId: z.string().trim().min(1).optional(),
  azureFederatedTokenFile: z.string().trim().min(1).optional(),
  azureClientSecret: z.string().trim().min(1).optional(),
  azureAuthorityHost: z.string().trim().url().optional(),
  disableOpenaiTracing: EnvBoolean.default(false),
};
