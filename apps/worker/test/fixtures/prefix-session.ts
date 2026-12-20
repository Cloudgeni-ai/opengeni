/**
 * One chat driven turn by turn through the production worker phases (tool
 * policy, tool runtime, agent build) and the production model clients, with
 * only the network faked. Each turn's agent is built from the chat's state at
 * that turn, so a test can change the state between turns (a goal, a machine,
 * connectors, governance, the model) and read back every request body exactly
 * as it left for the provider.
 */
import { createHash } from "node:crypto";
import { spyOn } from "bun:test";
import type { AgentInputItem } from "@openai/agents";
import {
  antigravitySubscriptionRequestStorage,
  antigravityWire,
} from "@opengeni/antigravity-subscription";
import { gunzipSync } from "node:zlib";
import {
  CODEX_MODEL_ID_PREFIX,
  canonicalizePersistedHistoryItem,
  codexRequestStorage,
  type CodexRequestContext,
} from "@opengeni/codex";
import {
  resolveTurnExecutionPolicyV1,
  withAntigravitySubscriptionCatalogProvider,
  withCodexCatalogProvider,
  withXaiSubscriptionCatalogProvider,
  type Settings,
} from "@opengeni/config";
import {
  FIRST_PARTY_MCP_TOOL_NAMES,
  agentInstructionsContextItem,
  agentInstructionsContextText,
  allAgentCapabilities,
  skillCatalogContextItem,
  sessionSystemUpdateBatchHistoryItem,
  workspaceGovernanceContextItem,
  renderUserMessageContentForModel,
  type ResolvedAgentConfig,
  type SessionGoalSnapshot,
} from "@opengeni/contracts";
import * as contracts from "@opengeni/contracts";
import * as db from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import {
  buildOpenGeniAgent,
  buildCompactionPromptInput,
  preparedCompactionRequest,
  buildCompactionReplacementHistory,
  isSessionContextSnapshot,
  prepareAgentTools,
  prepareRunInput,
  projectHistoryForProvider,
  resolveTurnModel,
  runAgentStream,
  summarizeForCompaction,
  takeWithheldCompactionInput,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { testSettings } from "@opengeni/testing/settings";
import {
  XAI_SUBSCRIPTION_MODEL_ID_PREFIX,
  xaiSubscriptionRequestStorage,
  type XaiSubscriptionRequestContext,
} from "@opengeni/xai-subscription";
import { requestBodyText } from "../../../../packages/runtime/src/replayable-json-body";
import { ARTIFACT_ORIGIN_KEY } from "../../../../packages/runtime/src/provider-history-adapter";
import { buildTurnAgent, type BuildTurnAgentDeps } from "../../src/activities/agent-turn/agent-build";
import { portableCompactionUsesPreparedPrefix } from "../../src/activities/agent-turn/compaction-prep";
import { promptCacheKeyForTurn } from "../../src/activities/agent-turn/prompt-cache-key";
import { createPromptEpochBinding } from "../../src/activities/agent-turn/prompt-epoch";
import {
  createModelHistoryAttachmentProjector,
  withAttachmentOccurrence,
} from "../../src/activities/run-input";
import {
  historyImagesToOmitForTurn,
  omitOlderHistoryImages,
} from "../../src/activities/retained-screenshots";
import {
  prepareTurnToolPolicy,
  prepareTurnToolRuntime,
  type PrepareTurnToolRuntimeDeps,
} from "../../src/activities/agent-turn/tool-environment";
import { createTurnContext } from "../../src/activities/agent-turn/turn-context";

const SCOPE = {
  accountId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  sessionId: "33333333-3333-4333-8333-333333333333",
};
const GOAL_ID = "77777777-7777-4777-8777-777777777777";

// ---------------------------------------------------------------------------
// Provider wires
// ---------------------------------------------------------------------------

/** What a provider caches by prefix, normalized from one request body. */
export type RequestPrefix = {
  /** The system prompt: Responses `instructions`, Claude `system`, Chat's leading system message. */
  system: string;
  /** The tool definitions, in order. */
  tools: string[];
  /** The conversation, one entry per cacheable unit (item, message or content block). */
  items: string[];
};

export type WireName =
  | "codex-subscription"
  | "openai"
  | "azure-openai"
  | "anthropic"
  | "xai-subscription"
  | "antigravity-subscription"
  | "chat-completions";

export type Wire = {
  name: WireName;
  /** Two models of one provider, for a model switch (the same one when it has one). */
  modelIds: readonly [string, string];
  settings: () => Settings;
  subscription?: "codex-subscription" | "xai-subscription" | "antigravity-subscription";
  /** Answer one captured request in the provider's own streaming format. */
  respond: (body: Record<string, unknown>, ordinal: number) => Response;
  /**
   * Answer a request that did not ask to stream (a checkpoint on a Responses
   * or Claude route), in the provider's non-streaming format.
   */
  respondJson?: (body: Record<string, unknown>, ordinal: number) => Response;
  prefix: (body: Record<string, unknown>) => RequestPrefix;
};

const json = (value: unknown) => JSON.stringify(value);
const withoutCacheMarkers = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null, (key, field) =>
      key === "cache_control" || key === "prompt_cache_breakpoint" ? undefined : field,
    ),
  );

function sse(events: unknown[], done = false): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
    { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_fixture" } },
  );
}

function responsesOutput(n: number) {
  const output = [
    { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `enc-${n}` },
    {
      type: "message",
      id: `msg_${n}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: `reply ${n}`, annotations: [], logprobs: [] }],
    },
  ];
  const usage = {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 5,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 105,
  };
  return { output, usage };
}

function responsesReply(_body: Record<string, unknown>, n: number): Response {
  const { output, usage } = responsesOutput(n);
  return sse([
    { type: "response.created", response: { id: `resp_${n}`, status: "in_progress" } },
    ...output.map((item, index) => ({
      type: "response.output_item.done",
      output_index: index,
      item,
    })),
    {
      type: "response.completed",
      response: { id: `resp_${n}`, status: "completed", output, usage },
    },
  ]);
}

function responsesJson(_body: Record<string, unknown>, n: number): Response {
  const { output, usage } = responsesOutput(n);
  return Response.json(
    { id: `resp_${n}`, object: "response", status: "completed", output, usage },
    { headers: { "request-id": "req_fixture" } },
  );
}

function responsesPrefix(body: Record<string, unknown>): RequestPrefix {
  return {
    system: json(body.instructions ?? null),
    tools: ((body.tools as unknown[] | undefined) ?? []).map(json),
    items: ((body.input as unknown[] | undefined) ?? []).map(json),
  };
}

function anthropicReply(_body: Record<string, unknown>, n: number): Response {
  return sse([
    {
      type: "message_start",
      message: {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 0 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: `step ${n}`, signature: `sig-${n}` },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "content_block_start",
      index: 1,
      content_block: { type: "text", text: `reply ${n}` },
    },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]);
}

function anthropicJson(_body: Record<string, unknown>, n: number): Response {
  return Response.json(
    {
      id: `msg_${n}`,
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: `reply ${n}` }],
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 5 },
    },
    { headers: { "request-id": "req_fixture" } },
  );
}

function anthropicPrefix(body: Record<string, unknown>): RequestPrefix {
  // Claude caches the token sequence, so a block appended to the last
  // message extends the prefix: compare block by block.
  const messages = (withoutCacheMarkers(body.messages) as Array<Record<string, unknown>>) ?? [];
  return {
    system: json(withoutCacheMarkers(body.system)),
    tools: ((withoutCacheMarkers(body.tools) as unknown[] | null) ?? []).map(json),
    items: messages.flatMap((message) =>
      typeof message.content === "string"
        ? [json({ role: message.role, text: message.content })]
        : [json({ role: message.role }), ...(message.content as unknown[]).map(json)],
    ),
  };
}

function chatReply(body: Record<string, unknown>, n: number): Response {
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: `chatcmpl_${n}`,
    object: "chat.completion.chunk",
    created: 0,
    model: body.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  return sse(
    [
      chunk({ role: "assistant", content: `reply ${n}` }, null),
      chunk({}, "stop"),
      {
        id: `chatcmpl_${n}`,
        object: "chat.completion.chunk",
        created: 0,
        model: body.model,
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
      },
    ],
    true,
  );
}

function chatPrefix(body: Record<string, unknown>): RequestPrefix {
  const messages = (withoutCacheMarkers(body.messages) as Array<Record<string, unknown>>) ?? [];
  const leadingSystem = messages[0]?.role === "system" ? 1 : 0;
  return {
    system: json(leadingSystem ? messages[0] : null),
    tools: ((withoutCacheMarkers(body.tools) as unknown[] | null) ?? []).map(json),
    items: messages.slice(leadingSystem).map(json),
  };
}

/** A registry provider unique to this fixture, so no cached client of another test serves it. */
function registrySettings(provider: Record<string, unknown>, modelIds: readonly string[]) {
  return () =>
    testSettings({
      sandboxBackend: "none",
      webSearchEnabled: false,
      openaiModel: modelIds[0],
      modelProvidersJson: JSON.stringify([
        {
          ...provider,
          models: modelIds.map((id) => ({
            id,
            upstreamModelId: id.split("/").at(-1),
            label: id,
            reasoningEffort: true,
          })),
        },
      ]),
    });
}

const registry = (
  name: WireName,
  provider: Record<string, unknown>,
  models: readonly [string, string],
  respond: Wire["respond"],
  prefix: Wire["prefix"],
  respondJson?: Wire["respondJson"],
): Wire => {
  const modelIds = models.map((model) => `${provider.id}/${model}`) as [string, string];
  return {
    name,
    modelIds,
    settings: registrySettings(provider, modelIds),
    respond,
    prefix,
    ...(respondJson ? { respondJson } : {}),
  };
};

export const WIRES: readonly Wire[] = [
  {
    name: "codex-subscription",
    modelIds: [`${CODEX_MODEL_ID_PREFIX}gpt-6-sol`, `${CODEX_MODEL_ID_PREFIX}gpt-6-luna`],
    subscription: "codex-subscription",
    settings: () =>
      withCodexCatalogProvider(testSettings({ sandboxBackend: "none", webSearchEnabled: false })),
    respond: responsesReply,
    prefix: responsesPrefix,
  },
  registry(
    "openai",
    {
      id: "prefix-openai",
      label: "OpenAI",
      api: "responses",
      wireProfile: "openai",
      baseUrl: "https://prefix-invariant-openai.example.test/v1",
      apiKey: "fixture-key",
    },
    ["gpt-6-sol", "gpt-6-luna"],
    responsesReply,
    responsesPrefix,
    responsesJson,
  ),
  registry(
    "azure-openai",
    {
      id: "prefix-azure",
      label: "Azure OpenAI",
      api: "responses",
      wireProfile: "azure-openai",
      baseUrl: "https://prefix-invariant.openai.azure.com/openai/v1",
      apiKey: "fixture-key",
    },
    ["gpt-6-sol", "gpt-6-luna"],
    responsesReply,
    responsesPrefix,
    responsesJson,
  ),
  registry(
    "anthropic",
    {
      id: "prefix-claude",
      label: "Claude",
      api: "anthropic-messages",
      // Claude's own API: production's route, where Claude honors drop_block.
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "fixture-key",
    },
    ["claude-opus-5-5", "claude-sonnet-5"],
    anthropicReply,
    anthropicPrefix,
    anthropicJson,
  ),
  {
    name: "xai-subscription",
    // SuperGrok exposes one model, so its model switch keeps the same one.
    modelIds: [`${XAI_SUBSCRIPTION_MODEL_ID_PREFIX}grok-4.7`, `${XAI_SUBSCRIPTION_MODEL_ID_PREFIX}grok-4.7`],
    subscription: "xai-subscription",
    settings: () =>
      withXaiSubscriptionCatalogProvider(
        testSettings({ sandboxBackend: "none", webSearchEnabled: false }),
      ),
    respond: responsesReply,
    prefix: responsesPrefix,
  },
  {
    name: "antigravity-subscription",
    modelIds: ["antigravity/gemini-3-flash", "antigravity/gemini-3-pro"],
    subscription: "antigravity-subscription",
    settings: () => withAntigravitySubscriptionCatalogProvider({
      ...testSettings({ sandboxBackend: "none", webSearchEnabled: false }),
      antigravitySubscriptionEnabled: true,
      antigravitySubscriptionModels: ["gemini-3-flash", "gemini-3-pro"],
      antigravityClientVersion: "1.2.3",
      antigravityClientBuild: "1000000001",
    }),
    respond: (_body, n) => sse([{
      response: {
        candidates: [{ index: 0, content: { role: "model", parts: [{ text: `reply ${n}` }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
      },
    }]),
    prefix: (body) => {
      // Compare Gemini's actual parts and declarations, not the pre-conversion messages.
      const request = body.request as {
        systemInstruction?: unknown;
        contents: unknown[];
        tools?: { functionDeclarations: unknown[] }[];
      };
      return {
        system: json(request.systemInstruction ?? null),
        tools: (request.tools ?? []).flatMap((tool) => tool.functionDeclarations.map(json)),
        items: request.contents.map(json),
      };
    },
  },
  registry(
    "chat-completions",
    {
      id: "prefix-chat",
      label: "Chat Completions",
      api: "chat",
      baseUrl: "https://prefix-invariant-chat.example.test/v1",
      apiKey: "fixture-key",
    },
    ["glm-5", "kimi-k3"],
    chatReply,
    chatPrefix,
  ),
];

// The production clients bind `globalThis.fetch` when they are built. One
// dispatcher is installed before any is built: it fakes every non-loopback
// request (the providers) and passes loopback ones (the test MCP server).
const realFetch = globalThis.fetch;
let providerHandler: ((url: string, init?: RequestInit) => Promise<Response>) | null = null;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url)) return realFetch(input, init);
  if (!providerHandler) throw new Error(`unexpected provider request to ${url}`);
  return await providerHandler(url, init);
}) as typeof fetch;

// Antigravity requests leave through its own HTTP client, not `fetch`. Its generate
// request is handed to the same handler (decompressed); the CLI's other calls get
// the answers a deployment would.
antigravityWire.request = async (request) => {
  if (request.url.includes("streamGenerateContent")) {
    if (!providerHandler) throw new Error(`unexpected provider request to ${request.url}`);
    const text = new TextDecoder().decode(gunzipSync(request.body!));
    return await providerHandler(request.url, { method: request.method, body: text });
  }
  if (request.url.endsWith("fetchAvailableModels"))
    return Response.json({
      models: Object.fromEntries(
        ["gemini-3-flash", "gemini-3-pro"].map((slug, index) => [
          slug,
          { model: `MODEL_PLACEHOLDER_M${index + 1}`, maxOutputTokens: 4096 },
        ]),
      ),
    });
  return Response.json({});
};

// ---------------------------------------------------------------------------
// Chat state
// ---------------------------------------------------------------------------

/** Everything about a chat that may change between two of its turns. */
export type SessionState = {
  goal: "none" | "active" | "paused" | "completed";
  /** Which of the wire's two models the turn uses. */
  model: 0 | 1;
  /** The account serving the turn. */
  credential: "first" | "second";
  /** An attached Connected Machine serves the turn's compute. */
  machineAttached: boolean;
  /** Connectors connected to the chat, besides Opengeni's own. */
  connectors: string[];
  /**
   * An optional server with an eager tool, prepared best effort, as a new
   * chat's document-search fallback is.
   */
  optionalEagerServer: boolean;
  /** Installed workspace Skills. */
  skills: string[];
  governance: string;
  /** The turn's person's own instructions; null when they set none. */
  personalInstructions: string | null;
  agentInstructions: string;
  /** The "Work without me" switch, now. */
  unattendedNow: boolean;
  /** The chat has used tool search before. */
  toolRouterInHistory: boolean;
  /** The chat has a title. */
  titled: boolean;
  /** The workspace lets agents ask people questions. */
  humanInputEnabled: boolean;
  /** Knowledge learning mode; Off drops the save guidance from the prompt. */
  knowledgeLearning: "automatic" | "off";
  /** The session's own instructions (`sessions.instructions`); null when it has none. */
  sessionInstructions: string | null;
};

/** The optional server of `optionalEagerServer`. */
const OPTIONAL_EAGER_SERVER = "docs";

export const INITIAL_STATE: SessionState = {
  goal: "none",
  model: 0,
  credential: "first",
  machineAttached: false,
  connectors: [],
  optionalEagerServer: false,
  skills: ["release-notes"],
  governance: "Write in plain English.",
  personalInstructions: "Keep answers short.",
  agentInstructions: "You help the team ship.",
  unattendedNow: false,
  toolRouterInHistory: false,
  titled: true,
  humanInputEnabled: true,
  knowledgeLearning: "automatic",
  sessionInstructions: "Track the database migration.",
};

/** What starts a turn. */
export type TurnTrigger =
  | { kind: "message"; text: string; attachment?: boolean; paste?: string }
  /** The person answers the agent's question; the turn resumes with the answer. */
  | { kind: "answer"; text: string }
  | { kind: "scheduled"; text: string }
  | { kind: "goal_continuation" }
  | { kind: "child_result"; text: string }
  | { kind: "child_capacity_wait"; summary: string; noticeId: string }
  | { kind: "agent_message"; text: string; updateId: string };

function goalSnapshot(state: SessionState["goal"]): SessionGoalSnapshot {
  if (state === "none") return { state: "none", capturedAt: "2026-01-01T00:00:00.000Z" };
  return {
    state,
    goalId: GOAL_ID,
    objectiveRevision: 1,
    text: "Finish the migration",
    successCriteria: null,
    rootConstraints: [],
    mutationPolicy: "preserve_intent",
    capturedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** The configured agent every fixture chat runs as. */
export function agentConfig(): ResolvedAgentConfig {
  return {
    version: 1,
    from: "all",
    capabilities: allAgentCapabilities(),
    unavailable: [],
    identity: null,
    renderer: "opengeni",
    source: "request",
  };
}

/** A connector's one tool, named as the worker names a non-slug server's tools. */
export const connectorToolName = (id: string) =>
  `${id.replaceAll("-", "_")}_${createHash("sha256")
    .update(JSON.stringify([id, ""]))
    .digest("hex")
    .slice(0, 6)}__search_documents`;

// ---------------------------------------------------------------------------
// The chat
// ---------------------------------------------------------------------------

export type CapturedRequest = {
  turn: number;
  /** The transition applied before this request's turn ("start" for the first). */
  transition: string;
  body: Record<string, unknown>;
  prefix: RequestPrefix;
};

/**
 * A chat on one wire. `turn` runs one logical turn from the given state, and
 * the chat keeps durable history between turns the way the worker does: the
 * session context channels (Skill catalog, governance, agent instructions)
 * write an item before the first turn that sees a new value, then the turn's
 * message, then the run's own items as the history sink stores them.
 *
 * The chat keeps prompt epochs as the database does (docs/prompt-epochs.md):
 * one per live history (compaction starts the next) and model, storing the
 * system prompt and tools the epoch's first request rendered. With
 * `promptEpochs: false` every request goes as rendered, as before epochs.
 */
export function prefixChat(
  wire: Wire,
  chatOptions: { promptEpochs?: boolean; epochs?: Map<string, db.SessionPromptEpoch> } = {},
) {
  const promptEpochs = chatOptions.promptEpochs ?? true;
  const requests: CapturedRequest[] = [];
  const pasteFiles = new Map<string, { file: contracts.FileAsset; bytes: Uint8Array }>();
  const pastePins = new Map<string, db.PasteProjection>();
  let history: AgentInputItem[] = [];
  const channels = new Map<string, string>();
  let turns = 0;
  let transition = "start";
  let builtAgentInstructions: string | undefined;
  /** The live history's generation; compaction moves it on. */
  let generation = 0;
  const epochs = chatOptions.epochs ?? new Map<string, db.SessionPromptEpoch>();
  const epochKey = (modelKey: string) => JSON.stringify([generation, modelKey]);
  /** The history and channels as the latest turn found them, for an attempt restart. */
  let turnStart = { history: [] as AgentInputItem[], channels: new Map<string, string>() };
  /** The stored row of each history item: its turn and when it was written. */
  const rows = new WeakMap<object, { turnId: string; createdAt: Date }>();
  let clock = Date.parse("2026-12-01T10:00:00.000Z");
  const turnIdOf = (turnNumber: number) =>
    `44444444-4444-4444-8444-${String(turnNumber).padStart(12, "0")}`;
  const store = (turnId: string, ...items: AgentInputItem[]) => {
    for (const item of items) {
      rows.set(item, { turnId, createdAt: new Date(clock) });
      clock += 1_000;
      history.push(item);
    }
  };

  /**
   * With `checkpoint`, compaction becomes due at the turn's first model
   * boundary: the ordinary request is prepared and withheld, and the
   * production summarizer sends the checkpoint on that request's prefix and
   * history, as the worker does on every route that keeps the agent's prefix
   * for its checkpoint.
   *
   * With `resume`, a new attempt continues the reply in progress (after a
   * worker restart, for example): the trigger adds no item to history.
   */
  async function turn(
    state: SessionState,
    trigger: TurnTrigger,
    options: { checkpoint?: boolean; resume?: boolean; pasteBudget?: number } = {},
  ) {
    turnStart = { history: [...history], channels: new Map(channels) };
    builtAgentInstructions ??= state.agentInstructions;
    const turnNumber = ++turns;
    const suffix = String(turnNumber).padStart(12, "0");
    const turnId = turnIdOf(turnNumber);
    const attemptId = `55555555-5555-4555-8555-${suffix}`;
    const mcp = startTestMcpServer({
      toolsForAuthorization: () => [...FIRST_PARTY_MCP_TOOL_NAMES],
      servesWorkspaceRoute: true,
    });
    const modelId = wire.modelIds[state.model];
    const serverIds = [
      "opengeni",
      ...state.connectors,
      ...(state.optionalEagerServer ? [OPTIONAL_EAGER_SERVER] : []),
    ];
    // Opengeni's own server is first-party, as in production: the worker
    // reaches it at its workspace-scoped URL, and its harness control tools
    // join the first request on every kind of turn.
    const firstPartyUrl = `${new URL(mcp.url).origin}/v1/workspaces/{workspaceId}/mcp`;
    const settings: Settings = {
      ...wire.settings(),
      openaiModel: modelId,
      lazyToolSearchEnabled: true,
      allowedFirstPartyMcpTools: [...FIRST_PARTY_MCP_TOOL_NAMES],
      opengeniMcpUrl: firstPartyUrl,
      opengeniMcpInternalUrl: firstPartyUrl,
      mcpServers: serverIds.map((id) => ({
        id,
        url: id === "opengeni" ? firstPartyUrl : mcp.url,
        cacheToolsList: false,
        allowedTools: id === "opengeni" ? [...FIRST_PARTY_MCP_TOOL_NAMES] : ["search_documents"],
      })),
    };
    const resolvedModel = resolveTurnModel(settings, modelId);
    if (!resolvedModel) throw new Error(`${wire.name}: ${modelId} did not resolve`);
    const context = createTurnContext({ settings, cancellationRequestedAt: null });
    context.attempt.turnId = turnId;
    context.attempt.executionGeneration = 1;
    context.eventing.publish = async () => {};
    const channelWrites = new Map<string, string>();
    const persistence = [
      spyOn(db, "requireWorkspace").mockResolvedValue({
        id: SCOPE.workspaceId,
        settings: {},
      } as Awaited<ReturnType<typeof db.requireWorkspace>>),
      spyOn(db, "getSandboxRecoveryDiscontinuity").mockResolvedValue(null),
      spyOn(db, "getWorkspaceVideoGenerationPolicy").mockResolvedValue({
        schemaVersion: 1,
        revision: 0,
        fundingSource: "workspace_gateway",
        enabledModelIds: [],
        defaultModelId: null,
      } as Awaited<ReturnType<typeof db.getWorkspaceVideoGenerationPolicy>>),
      spyOn(db, "listSkillDescriptors").mockResolvedValue(
        state.skills.map(
          (title, index) =>
            ({
              id: `66666666-6666-4666-8666-${String(index).padStart(12, "0")}`,
              title,
              description: `${title} guidance`,
              activationMode: "workspace_managed",
            }) as Awaited<ReturnType<typeof db.listSkillDescriptors>>[number],
        ),
      ),
      spyOn(db, "ensureSessionSkillCatalog").mockImplementation(async (_db, input) => {
        if (input.catalog || channels.has("skills")) channelWrites.set("skills", input.catalog);
        return input.catalog;
      }),
      spyOn(db, "ensureSessionWorkspaceGovernance").mockImplementation(async (_db, input) => {
        if (input.governance) channelWrites.set("governance", input.governance);
        return input.governance;
      }),
      // The chat's system prompt keeps the agent revision it was built with
      // (sessions.agent_prompt_revision); the database compares it with the
      // agent's current instructions and stores an edit as a history item.
      spyOn(db, "ensureSessionAgentInstructions").mockImplementation(async () => {
        if (state.agentInstructions !== builtAgentInstructions)
          channelWrites.set(
            "agent",
            agentInstructionsContextText({
              kind: "revision",
              revision: 2,
              instructions: state.agentInstructions,
            } as never),
          );
        return null;
      }),
      spyOn(db, "ensureSessionReasoningConfiguration").mockImplementation(
        async (_db, input) => (input as { reasoningEffort: string }).reasoningEffort as never,
      ),
      // The channels frozen in one transaction, where the database freezes
      // them together, written in the database's order. A Skill save appends
      // only the entries it changed; a change of the session's instructions
      // since its epoch's system prompt appends one item.
      ...(typeof (db as Record<string, unknown>).ensureSessionTurnContextSnapshots === "function"
        ? [
            spyOn(db as never, "ensureSessionTurnContextSnapshots" as never).mockImplementation(
              (async (
                _db: unknown,
                input: {
                  catalog: string;
                  governance: string | null;
                  personalInstructions?: string | null;
                  layout: string | null;
                  promptEpoch?: { modelKey: string; sessionInstructions: string | null };
                },
              ) => {
                if (input.catalog || channels.has("skills")) channelWrites.set("skills", input.catalog);
                if (input.governance) channelWrites.set("governance", input.governance);
                const personal = contracts.personalInstructionsContextBody(
                  input.personalInstructions ?? null,
                );
                if (personal !== contracts.PERSONAL_INSTRUCTIONS_NONE || channels.has("personal"))
                  channelWrites.set("personal", personal);
                if (input.layout) channelWrites.set("filesystem", input.layout);
                if (promptEpochs && input.promptEpoch) {
                  // The database's channel: the current instructions against
                  // the epoch's, written when the text differs from what the
                  // model already reads.
                  const epoch = epochs.get(epochKey(input.promptEpoch.modelKey));
                  const current = input.promptEpoch.sessionInstructions;
                  const text = contracts.sessionInstructionsContextText(
                    epoch ? epoch.sessionInstructions : current,
                    current,
                  );
                  const delivered =
                    channels.get("session") ?? contracts.sessionInstructionsUnchangedContextText();
                  if (text !== delivered) channelWrites.set("session", text);
                }
                return {
                  skillCatalog: input.catalog,
                  governance: input.governance,
                  personalInstructions: input.personalInstructions ?? null,
                  layout: input.layout,
                };
              }) as never,
            ),
          ]
        : []),
      // The workspace layout channel, where the database has one.
      ...(typeof (db as Record<string, unknown>).ensureSessionWorkspaceFilesystem === "function"
        ? [
            spyOn(db as never, "ensureSessionWorkspaceFilesystem" as never).mockImplementation(
              (async (_db: unknown, input: { layout: string | null }) => {
                if (input.layout) channelWrites.set("filesystem", input.layout);
                return input.layout;
              }) as never,
            ),
          ]
        : []),
      spyOn(db, "getExternalLinkTurnAuthorization").mockResolvedValue(null),
      ...(typeof db.sessionHasToolRouterHistory === "function"
        ? [spyOn(db, "sessionHasToolRouterHistory").mockResolvedValue(state.toolRouterInHistory)]
        : []),
      spyOn(db, "persistAttemptToolCatalog").mockImplementation(async (_db, catalog) => catalog),
      spyOn(db, "cancelQueuedCodemodeOperationsForAttempt").mockResolvedValue(0),
      // A new chat pins its tool revision before the first model request.
      spyOn(db, "settleSessionFirstRequestToolsRevision").mockResolvedValue(
        contracts.CURRENT_FIRST_REQUEST_TOOLS_REVISION,
      ),
    ];
    const runtime = {
      // Model the first-party API's token-scoped tools/list, as the
      // configuration enforcement suite does.
      prepareTools: async (runSettings: Settings, tools, prepareOptions) =>
        await prepareAgentTools(
          {
            ...runSettings,
            mcpServers: runSettings.mcpServers.map((server) =>
              server.id === "opengeni"
                ? { ...server, allowedTools: [...(prepareOptions?.firstPartyTools ?? [])] }
                : server,
            ),
          },
          tools,
          prepareOptions,
        ),
      buildAgent: (runSettings: Settings, resources, agentOptions) =>
        buildOpenGeniAgent(runSettings, resources, agentOptions),
      // Production titles a chat beside its first turn; this fixture never
      // runs the stream that would call it.
      generateSessionTitle: (async () => {
        throw new Error("the fixture does not title chats");
      }) as NonNullable<OpenGeniRuntime["generateSessionTitle"]>,
    } satisfies Pick<OpenGeniRuntime, "prepareTools" | "buildAgent" | "generateSessionTitle">;
    const session = {
      id: SCOPE.sessionId,
      accountId: SCOPE.accountId,
      workspaceId: SCOPE.workspaceId,
      activeSandboxId: null,
      rootSessionId: SCOPE.sessionId,
      title: state.titled ? "Migration chat" : null,
      titleSource: state.titled ? "human" : null,
      metadata: {},
      ...(state.unattendedNow ? { unattended: true } : {}),
      agent: agentConfig(),
      instructions: state.sessionInstructions,
      resources: [],
      // Connectors stay behind tool search unless a product lists them
      // eagerly (an embedding's opening tools), as a chat's connectors do.
      tools: serverIds.map((id) =>
        id === OPTIONAL_EAGER_SERVER
          ? { kind: "mcp" as const, id, optional: true, eager: ["search_documents"] }
          : { kind: "mcp" as const, id },
      ),
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      bundledSkillIds: [],
      skills: [],
      firstPartyMcpTools: [...FIRST_PARTY_MCP_TOOL_NAMES],
      firstPartyMcpPermissions: null,
      model: modelId,
      sandboxBackend: "none",
      mcpServers: state.connectors.map((id) => ({ id })),
      nestedAgentDepth: 0,
      effectiveMaxNestedAgentDepth: 3,
    } as unknown as BuildTurnAgentDeps["session"];
    const human = trigger.kind === "message" || trigger.kind === "answer";
    const turnRow = {
      id: turnId,
      executionGeneration: 1,
      reasoningEffort: "medium",
      sandboxBackend: "none",
      initiator: human
        ? { kind: "subject", subjectId: "user:fixture-human" }
        : { kind: "system", subjectId: "system:fixture" },
      resources: [],
      tools: session.tools,
      goalSnapshot: goalSnapshot(state.goal),
      personalConnectionDelegations: [],
      mcpAccountBindings: [],
    } as unknown as BuildTurnAgentDeps["turn"];
    const input = {
      ...SCOPE,
      turnId,
      attemptId,
      workflowId: "workflow",
      workflowRunId: "workflow-run",
      trigger: { kind: "next" as const },
    };
    // An answer resumes the turn: the worker prepares every tool server before
    // its first request, where a message defers the optional ones.
    const triggerEvent = {
      type: trigger.kind === "answer" ? "user.humanInputResponse" : "user.message",
      payload: {},
    } as BuildTurnAgentDeps["trigger"];
    const turnExecutionPolicy = resolveTurnExecutionPolicyV1(settings, {
      modelId,
      requestedModelId: null,
      modelSource: "session",
      reasoningEffort: "medium",
      reasoningSource: "session",
    });
    // The key the worker sends on this route, derived as production derives it.
    const promptCacheKey = promptCacheKeyForTurn({
      settings,
      resolvedModel,
      upstreamModelId: turnExecutionPolicy.upstreamModelId,
      workspaceId: SCOPE.workspaceId,
      sessionId: SCOPE.sessionId,
    });
    const promptEpoch = promptEpochs
      ? createPromptEpochBinding({
          db: {} as db.Database,
          accountId: SCOPE.accountId,
          workspaceId: SCOPE.workspaceId,
          sessionId: SCOPE.sessionId,
          turnId,
          executionGeneration: 1,
          attemptId,
          modelKey: contracts.promptEpochModelKey(turnExecutionPolicy),
          sessionInstructions: state.sessionInstructions?.trim() ?? "",
          skills: [],
          // The database's settle: the stored epoch, or the fresh render as a
          // new one.
          settle: async (_db, settleInput) => {
            const key = epochKey(settleInput.modelKey);
            const stored = epochs.get(key);
            if (stored) return stored;
            const epoch: db.SessionPromptEpoch = {
              generation,
              modelKey: settleInput.modelKey,
              ...settleInput.fresh,
            };
            epochs.set(key, epoch);
            return epoch;
          },
          read: async (_db, readInput) => epochs.get(epochKey(readInput.modelKey)) ?? null,
        })
      : null;
    const credentialId = `fixture-${state.credential}-credential`;
    try {
      const policy = await prepareTurnToolPolicy({
        input,
        db: {} as BuildTurnAgentDeps["db"],
        cancellationSignal: undefined,
        connectionCredentials: undefined,
        turn: turnRow,
        session,
        fileAuthoritySubjectId: null,
        capabilitySettings: settings,
        runSettings: settings,
        rigVersion: null,
        workspaceRefs: context.workspaceRefs,
      });
      const observability = createObservability(settings, { component: "worker" });
      const toolRuntime = await prepareTurnToolRuntime({
        ...context,
        input,
        catalogSourceSettings: settings,
        db: {} as BuildTurnAgentDeps["db"],
        bus: { subscribeRequests: () => () => {} } as PrepareTurnToolRuntimeDeps["bus"],
        runtime: runtime as OpenGeniRuntime,
        objectStorage: null,
        toolResultStore: {
          // This fixture never produces oversized results. Keep the real tool
          // registration path without relying on object storage.
          setReaders: () => {},
          readBytes: async () => {
            throw new Error("prefix fixture does not read stored tool results");
          },
          inlineMaxBytes: () => 100_000,
        } as unknown as PrepareTurnToolRuntimeDeps["toolResultStore"],
        observability,
        media: {} as BuildTurnAgentDeps["media"],
        turn: turnRow,
        session,
        fileAuthoritySubjectId: null,
        capabilitySettings: settings,
        installedApiIntegrations: [],
        codexAppsCredentialId: null,
        turnExecutionPolicy,
        trigger: triggerEvent,
        runSettings: settings,
        resolvedModel,
        lazyToolTransport: "generic_dispatch",
        ...policy,
        learningModes: {
          knowledge: state.knowledgeLearning,
          instructions: "automatic",
          skills: "automatic",
        },
        sandboxArtifactRuntime: { available: false, environment: {} },
        groupBoxBackend: "none",
        ...(state.machineAttached ? { activeSandboxBackend: "selfhosted" as const } : {}),
        routingOn: false,
        credentialSubjectId: null,
        interactionInterventionResume: null,
        codeSearchEnabled: false,
        throwIfWorkerShuttingDown: () => {},
        throwIfTurnCancelled: () => {},
      } as PrepareTurnToolRuntimeDeps);
      const built = await buildTurnAgent({
        ...context,
        ...toolRuntime,
        workspaceGovernance: state.governance,
        personalInstructions: state.personalInstructions,
        agentPrompt: {
          agentId: "88888888-8888-4888-8888-888888888888",
          revisionId: "99999999-9999-4999-8999-999999999999",
          instructions: builtAgentInstructions,
        } as unknown as NonNullable<BuildTurnAgentDeps["agentPrompt"]>,
        input,
        db: {} as BuildTurnAgentDeps["db"],
        runtime: runtime as OpenGeniRuntime,
        observability,
        objectStorage: {} as NonNullable<BuildTurnAgentDeps["objectStorage"]>,
        media: {} as BuildTurnAgentDeps["media"],
        turn: turnRow,
        session,
        runSettings: settings,
        capabilitySettings: settings,
        nativeImageProviderBinding: null,
        resolvedModel,
        ...(promptCacheKey ? { promptCacheKey } : {}),
        ...(wire.subscription
          ? {
              codexContext: wire.subscription === "codex-subscription" ? {} : undefined,
              providerTurn: {
                ...context.providerTurn,
                effectiveCodexCredentialId:
                  wire.subscription === "codex-subscription" ? credentialId : null,
                effectiveXaiCredentialId:
                  wire.subscription === "xai-subscription" ? credentialId : null,
                xaiRequestContext: null,
                xaiSubscriptionCore: null,
              },
              leases: {
                codex: { generation: null },
                xai: { generation: 1, assertCurrentForDispatch: async () => {} },
              },
            }
          : {}),
        turnExecutionPolicy,
        trigger: triggerEvent,
        agentHumanInputEnabled: state.humanInputEnabled,
        runtimeResources: [],
        sandboxEnvironment: {},
        sandboxArtifactRuntime: { available: false, environment: {} },
        fileResourceDownloads: [],
        modelInputPolicy: { inputFileMediaTypes: ["application/pdf"], supportsImageInput: true },
        groupBoxBackend: "none",
        lazyToolTransport: "generic_dispatch",
        ...(state.machineAttached ? { activeSandboxBackend: "selfhosted" as const } : {}),
      } as unknown as BuildTurnAgentDeps);

      // Context channels this turn changed are stored before its message. The
      // database inserts each one before the turn's first item, so the
      // channel written last comes first.
      for (const [channel, value] of [...channelWrites].reverse()) {
        const previous = channels.get(channel);
        if (previous === value) continue;
        channels.set(channel, value);
        // A Skill save appends only what changed, where an update can say it.
        const update =
          promptEpochs && channel === "skills" && previous !== undefined
            ? contracts.skillCatalogUpdate(previous, value)
            : null;
        store(
          turnId,
          update === null
            ? channelItem(channel, value)
            : (contracts.skillCatalogUpdateContextItem(update) as unknown as AgentInputItem),
        );
      }
      if (!options.resume) {
        const item = triggerItem(trigger, state);
        if (trigger.kind === "message" && trigger.paste) {
          const bytes = new TextEncoder().encode(trigger.paste);
          const id = `99999999-9999-4999-8999-${suffix}`;
          const date = new Date(clock).toISOString();
          pasteFiles.set(id, {
            bytes,
            file: {
              id,
              workspaceId: SCOPE.workspaceId,
              status: "ready",
              filename: "paste.txt",
              safeFilename: "paste.txt",
              contentType: "text/plain",
              sizeBytes: bytes.length,
              sha256: createHash("sha256").update(bytes).digest("hex"),
              pastedText: { lines: 31 },
              bucket: "files",
              objectKey: id,
              createdAt: date,
              updatedAt: date,
            },
          });
          Object.assign(item, {
            [contracts.MODEL_ATTACHMENT_REFS_FIELD]: [{ kind: "file", fileId: id }],
          });
        }
        store(turnId, item);
      }

      const api =
        resolvedModel.provider.api === "anthropic-messages"
          ? "anthropic-messages"
          : resolvedModel.provider.api === "chat"
            ? "chat"
            : "responses";
      // Older tool-result images are omitted as the worker does, from the rows.
      const omit = historyImagesToOmitForTurn(
        history.map((item) => ({
          turnId: rows.get(item)?.turnId ?? null,
          createdAt: rows.get(item)?.createdAt ?? null,
          item: item as Record<string, unknown>,
        })),
      );
      const projector = createModelHistoryAttachmentProjector(
        {
          supportsImageInput: true,
          inputFileMediaTypes: [],
          pastedTextBudgetBytes: options.pasteBudget,
        },
        async (file) => pasteFiles.get(file.id)!.bytes,
        async (ids) => ids.map((id) => pasteFiles.get(id)!.file),
        async (changes) => {
          for (const [id, value] of changes) pastePins.set(id, structuredClone(value));
        },
      );
      const marked = history.map((item, index) => {
        const id = `${generation}:${index}`;
        return withAttachmentOccurrence(item as Record<string, unknown>, id, pastePins.get(id));
      });
      const prepared = await prepareRunInput(built.agent, {
        kind: "message",
        historyItems: (await projector(
          projectHistoryForProvider(omitOlderHistoryImages(marked, { omit }), api),
        )) as AgentInputItem[],
        modelInputAlreadyProjected: true,
      });
      const first = requests.length;
      const transitionOfTurn = transition;
      providerHandler = async (_url, init) => {
        const body = JSON.parse(await requestBodyText(init?.body)) as Record<string, unknown>;
        requests.push({
          turn: turnNumber,
          transition: transitionOfTurn,
          body,
          prefix: wire.prefix(body),
        });
        return wire.respondJson && body.stream !== true
          ? wire.respondJson(body, requests.length)
          : wire.respond(body, requests.length);
      };
      if (options.checkpoint) {
        await withProviderContext(wire, credentialId, turnId, async () => {
          const run = await runAgentStream(
            built.agent,
            {
              input: prepared.input as AgentInputItem[],
              persistedHistoryCount: prepared.persistedHistoryCount,
            },
            settings,
            {
              contextCompactionRequested: () => true,
              onCompactionHandover: () => {},
              ...(promptEpoch ? { promptEpoch: promptEpoch.resolver() } : {}),
            },
          );
          try {
            for await (const _event of run.toStream()) void _event;
            await run.completed;
          } catch {
            // The withheld model step ends the run; the checkpoint follows.
          }
          const withheld = takeWithheldCompactionInput(built.agent);
          if (!withheld) throw new Error(`${wire.name}: no ordinary request was withheld`);
          // The worker's routing decision: every wire summarizes on the
          // agent's prepared prefix (a Chat Completions route through its own
          // chat model).
          if (!portableCompactionUsesPreparedPrefix(api))
            throw new Error(`${wire.name}: the checkpoint does not use the prepared prefix`);
          const summary = await summarizeForCompaction(settings, buildCompactionPromptInput(withheld), {
            client: resolvedModel.client,
            provider: resolvedModel.provider,
            api,
            model: turnExecutionPolicy.upstreamModelId,
            maxOutputTokens: 4_000,
            preparedRequest: preparedCompactionRequest(built.agent),
            routeModel: resolvedModel.model,
            ...(promptCacheKey ? { promptCacheKey } : {}),
          } as Parameters<typeof summarizeForCompaction>[2]);
          // The checkpoint completed with the fixture's reply as its summary;
          // a failed checkpoint fails the case instead of passing silently.
          if (summary !== `reply ${requests.length}`)
            throw new Error(`${wire.name}: the checkpoint returned ${JSON.stringify(summary)}`);
        });
        if (requests.length === first)
          throw new Error(`${wire.name}: turn ${turnNumber} sent no checkpoint`);
        transition = "next turn";
        return;
      }
      const result = await withProviderContext(wire, credentialId, turnId, async () => {
        const run = await runAgentStream(
          built.agent,
          {
            input: prepared.input as AgentInputItem[],
            persistedHistoryCount: prepared.persistedHistoryCount,
          },
          settings,
          promptEpoch ? { promptEpoch: promptEpoch.resolver() } : {},
        );
        for await (const _event of run.toStream()) void _event;
        await run.completed;
        return run;
      });
      if (requests.length === first)
        throw new Error(`${wire.name}: turn ${turnNumber} sent no request`);
      for (const item of result.history.slice(prepared.persistedHistoryCount))
        store(
          turnId,
          JSON.parse(
            JSON.stringify(canonicalizePersistedHistoryItem(item as never)),
          ) as AgentInputItem,
        );
      transition = "next turn";
    } finally {
      providerHandler = null;
      await context.eventing.codemodeDispatcher?.close();
      await context.eventing.preparedTools?.close();
      for (const spy of persistence) spy.mockRestore();
      mcp.close();
    }
  }

  return {
    requests,
    turn,
    /** Name the transition applied before the next turn. */
    transition(name: string) {
      transition = name;
    },
    /**
     * A tool call and its result land in history as the history sink stores
     * them, for example a result too large to show whole, as its view.
     */
    addToolResult(callId: string, name: string, output: string) {
      store(
        turnIdOf(turns),
        {
          type: "function_call",
          callId,
          name,
          arguments: "{}",
          status: "completed",
        } as AgentInputItem,
        {
          type: "function_call_result",
          callId,
          name,
          status: "completed",
          output: { type: "text", text: output },
        } as AgentInputItem,
      );
    },
    /**
     * The latest turn loaded deferred tools with tool_search: the call carries
     * the loaded definitions as the generic search marker records them, and
     * replay declares them in one disclosure item after its result.
     */
    addToolLoad(callId: string, tools: Record<string, unknown>[]) {
      const names = tools.map((tool) => String(tool.name));
      store(
        turnIdOf(turns),
        {
          type: "function_call",
          callId,
          name: "tool_search",
          arguments: JSON.stringify({ query: "", names }),
          status: "completed",
          providerData: {
            "opengeni.lazy_search.v1": {
              version: 2,
              output: JSON.stringify({ tools: names, schemasLoaded: true }),
              tools,
              invokeOnly: true,
            },
          },
        } as AgentInputItem,
        {
          type: "function_call_result",
          callId,
          name: "tool_search",
          status: "completed",
          output: { type: "text", text: JSON.stringify({ tools: names, schemasLoaded: true }) },
        } as AgentInputItem,
      );
    },
    /** The latest turn took a screenshot: a tool result that is one inline image. */
    addToolImage(callId: string) {
      store(
        turnIdOf(turns),
        {
          type: "function_call",
          callId,
          name: "read_screen",
          arguments: "{}",
          status: "completed",
        } as AgentInputItem,
        {
          type: "function_call_result",
          callId,
          name: "read_screen",
          status: "completed",
          output: `data:image/png;base64,${Buffer.from(callId).toString("base64")}`,
        } as AgentInputItem,
      );
    },
    /** Time passes before the next turn. */
    wait(ms: number) {
      clock += ms;
    },
    /**
     * The latest turn's attempt restarts: its items are dropped and the next
     * `turn` runs the same logical turn again from freshly built state.
     */
    restartAttempt() {
      history = [...turnStart.history];
      channels.clear();
      for (const [key, value] of turnStart.channels) channels.set(key, value);
      turns -= 1;
    },
    /**
     * A release changes the system prompt: Claude thinking already in history
     * stays recorded under the binding it was issued with: the same model and
     * account under the earlier prompt (the binding's last part).
     */
    issueThinkingUnderEarlierPrompt() {
      history = history.map((item) => {
        const providerData = (item as { providerData?: Record<string, unknown> }).providerData;
        const anthropic = providerData?.anthropic as { block?: { type?: string } } | undefined;
        if (anthropic?.block?.type !== "thinking" || !providerData?.[ARTIFACT_ORIGIN_KEY])
          return item;
        const issued = {
          ...item,
          providerData: {
            ...providerData,
            [ARTIFACT_ORIGIN_KEY]: String(providerData[ARTIFACT_ORIGIN_KEY]).replace(
              /:[^:]+$/,
              ":earlier-prompt",
            ),
          },
        } as AgentInputItem;
        const row = rows.get(item);
        if (row) rows.set(issued, row);
        return issued;
      });
    },
    /**
     * Compaction replaces the history with the runtime's own rebuild: the
     * latest context channels, the newest messages that fit the retention
     * budget, then the summary. `keepNewest` sizes the budget to keep exactly
     * that many of the newest messages, whole.
     */
    compact(options: { keepNewest?: number } = {}) {
      // A new live history: the next request starts a new prompt epoch, and
      // session-instruction items are folded into its system prompt.
      generation += 1;
      channels.delete("session");
      const rebuild = (budget?: number) =>
        buildCompactionReplacementHistory(
          history as unknown as Record<string, unknown>[],
          COMPACTION_SUMMARY,
          undefined,
          budget,
        ) as unknown as AgentInputItem[];
      const { keepNewest } = options;
      if (keepNewest === undefined) {
        history = rebuild();
        return;
      }
      // The messages it kept: everything between the channels and the summary.
      const kept = (rebuilt: AgentInputItem[]) => {
        const records = rebuilt as unknown as Record<string, unknown>[];
        const summary = records.findIndex((item) =>
          JSON.stringify(item).includes(COMPACTION_SUMMARY),
        );
        return records
          .slice(0, summary)
          .filter(
            (item) =>
              item.type === "message" &&
              (item.role === "user" || item.role === "system") &&
              !isSessionContextSnapshot(item),
          );
      };
      // The budget that keeps exactly that many, each as it was stored (a
      // smaller one cuts the oldest, a larger one adds a cut copy of the next).
      const stored = new Set(history.map((item) => JSON.stringify(item)));
      for (let budget = 1; budget <= 20_000; budget++) {
        const rebuilt = rebuild(budget);
        const messages = kept(rebuilt);
        if (
          messages.length === keepNewest &&
          messages.every((item) => stored.has(JSON.stringify(item)))
        ) {
          history = rebuilt;
          return;
        }
      }
      throw new Error(`no retention budget keeps exactly ${keepNewest} whole messages`);
    },
  };
}

const COMPACTION_SUMMARY = "Summary of the conversation so far: the team is migrating the database.";

/** A session context channel's stored history item, as the database writes it. */
function channelItem(channel: string, value: string): AgentInputItem {
  const filesystemItem = (contracts as Record<string, unknown>).workspaceFilesystemContextItem as
    | ((text: string) => Record<string, unknown>)
    | undefined;
  const item =
    channel === "skills"
      ? skillCatalogContextItem(value)
      : channel === "governance"
        ? workspaceGovernanceContextItem(value)
        : channel === "personal"
          ? contracts.personalInstructionsContextItem(value)
          : channel === "filesystem" && filesystemItem
            ? filesystemItem(value)
            : channel === "session"
              ? contracts.sessionInstructionsContextItem(value)
              : agentInstructionsContextItem(value);
  return item as unknown as AgentInputItem;
}

function triggerItem(trigger: TurnTrigger, state: SessionState): AgentInputItem {
  if (trigger.kind === "agent_message") {
    return sessionSystemUpdateBatchHistoryItem([{
      id: trigger.updateId,
      kind: "agent_message",
      classification: "info",
      sourceId: trigger.updateId,
      summary: trigger.text,
      payload: { type: "agent_message", text: trigger.text, operationId: trigger.updateId },
      lineage: {},
    }]) as AgentInputItem;
  }
  if (trigger.kind === "child_capacity_wait") {
    return sessionSystemUpdateBatchHistoryItem([{
      id: trigger.noticeId,
      kind: "child_waiting_capacity",
      classification: "info",
      sourceId: trigger.noticeId,
      summary: trigger.summary,
      payload: { type: "child_waiting_capacity", provider: "codex", resetsAt: null },
      lineage: {},
    }]) as AgentInputItem;
  }
  const text =
    trigger.kind === "goal_continuation"
      ? "Continue working toward the session goal."
      : trigger.kind === "child_result"
        ? `A child session finished: ${trigger.text}`
        : trigger.kind === "scheduled"
          ? `Scheduled run: ${trigger.text}`
          : trigger.kind === "answer"
            ? `Answer to your question: ${trigger.text}`
            : trigger.text;
  const content = renderUserMessageContentForModel(
    text,
    [],
    trigger.kind === "message" && trigger.attachment
      ? "Attached file: report.pdf (application/pdf)."
      : null,
    goalSnapshot(state.goal),
    "2026-01-01T12:00:00.000Z",
  );
  return { type: "message", role: "user", content } as AgentInputItem;
}

async function withProviderContext<T>(
  wire: Wire,
  credentialId: string,
  turnId: string,
  run: () => Promise<T>,
): Promise<T> {
  if (wire.subscription === "codex-subscription") {
    const token = {
      accessToken: `token-${credentialId}`,
      chatgptAccountId: credentialId,
      isFedramp: false,
    };
    const context: CodexRequestContext = {
      clientVersion: "prefix-invariant",
      getToken: async () => token,
      refresh: async () => token,
      resolveModel: (model) => model,
    };
    return await codexRequestStorage.run(context, run);
  }
  if (wire.subscription === "antigravity-subscription") {
    const token = { accessToken: `token-${credentialId}`, projectId: `project-${credentialId}` };
    return await antigravitySubscriptionRequestStorage.run({
      sessionId: SCOPE.sessionId,
      turnId,
      getToken: async () => token,
      refresh: async () => token,
      beforeProviderDispatch: () => {},
      onProviderRequestSettled: () => {},
    }, run);
  }
  if (wire.subscription === "xai-subscription") {
    const token = { accessToken: `token-${credentialId}`, userId: credentialId };
    const context = {
      clientVersion: "prefix-invariant",
      sessionId: SCOPE.sessionId,
      turnId,
      getToken: async () => token,
      refresh: async () => token,
      resolveModel: (slug: string) => slug,
    } as unknown as XaiSubscriptionRequestContext;
    return await xaiSubscriptionRequestStorage.run(context, run);
  }
  return await run();
}
