import type { ModelRequest } from "@openai/agents";
import {
  type ClaudeNativeModelProfile,
  type ResolvedModelProvider,
  claudeNativeModelProfile,
} from "@opengeni/config";
import {
  ANTHROPIC_WEB_SEARCH_TOOL,
  anthropicSearchAccountScope,
  isHostedWebSearchTool,
} from "../anthropic-web-search";
import { isSessionContextSnapshot } from "../context-compaction";
import {
  claudeSignedThinkingBlock,
  opaqueReasoningFingerprint,
  refusedOpaqueReasoning,
} from "../opaque-reasoning-replay";
import { projectHistoryForProvider, requestToolRouter } from "../provider-history-adapter";
import { splitStableSystemPromptPrefix } from "../system-prompt-cache-prefix";
import { AnthropicProtocolError } from "./errors";
import { anthropicMessages } from "./messages";
import { anthropicToolName, toolNames } from "./request-content";
import { placeConversationSystems } from "./system-messages";
import {
  claudeAccountScope,
  claudeDropsStaleThinking,
  claudeReplayScope,
  honorsDropBlock,
  legacyClaudeReplayScope,
  omitThinkingUnderOtherBinding,
  recordedThinkingOrigins,
  resetsThinkingPrefix,
  withoutEmptyMessages,
} from "./thinking-replay";
import type { Json } from "./values";

export type ClaudeRequestProvider = Pick<ResolvedModelProvider, "anthropic"> &
  Partial<Pick<ResolvedModelProvider, "kind" | "apiKey" | "id" | "baseUrl" | "bedrock">>;

export function buildAnthropicRequest(
  request: ModelRequest,
  model: string,
  provider: ClaudeRequestProvider,
  stream: boolean,
  options: {
    /** Fallback of last resort: history with no opaque provider state at all. */
    plainHistory?: boolean;
    /** Signed thinking (by fingerprint) to leave out of this request only. */
    omitThinking?: ReadonlySet<string>;
    /**
     * The model's resolved profile (a live definition's, `ConfiguredModel.claudeProfile`).
     * Omitted: the compiled profile of `model`.
     */
    profile?: ClaudeNativeModelProfile | undefined;
  } = {},
): Json {
  if (request.previousResponseId || request.conversationId)
    throw new AnthropicProtocolError(
      "Claude uses complete local history; remote response references are unsupported",
    );
  if (request.prompt)
    throw new AnthropicProtocolError("OpenAI prompt templates cannot be used with Claude");
  const settings = request.modelSettings;
  const profile = "profile" in options ? options.profile : claudeNativeModelProfile(model);
  const managed =
    provider.kind === "anthropic-workspace" ||
    provider.kind === "anthropic-organization" ||
    provider.kind === "claude-subscription-workspace" ||
    provider.kind === "claude-subscription-organization" ||
    provider.kind === "claude-subscription";
  const outputLimit = profile?.maxOutputTokens ?? (managed ? 32_000 : undefined);
  const names = toolNames(request);
  const forcedName = (name: string): string => {
    const matches = [...names].filter(([, identity]) => identity.name === name);
    if (matches.length !== 1)
      throw new AnthropicProtocolError(
        "Claude forced tool must identify exactly one available tool",
      );
    return matches[0]![0];
  };
  const requestedEffort = settings.reasoning?.effort;
  // Preserve actual native levels; do not silently turn Extra into High.
  const effort = requestedEffort === "minimal" ? "low" : requestedEffort;
  const supportsThinking = profile ? profile.efforts.length > 0 : !managed;
  // Anthropic forbids forced tool selection together with thinking.
  const forcedTool =
    Boolean(settings.toolChoice) &&
    request.tools.length + request.handoffs.length > 0 &&
    settings.toolChoice !== "auto" &&
    settings.toolChoice !== "none";
  const thinks = supportsThinking && Boolean(effort) && effort !== "none" && !forcedTool;
  // Signed thinking goes back natively only under the binding it was issued
  // with, and never once this provider refused it (opaque-reasoning-replay).
  const remembered = provider.id ? refusedOpaqueReasoning(provider.id) : undefined;
  const { plainHistory, omitThinking } = options;
  const isRefused =
    plainHistory === true
      ? () => true
      : remembered || omitThinking?.size
        ? (fingerprint: string | null) =>
            fingerprint !== null &&
            (omitThinking?.has(fingerprint) === true || remembered?.(fingerprint) === true)
        : undefined;
  const input =
    typeof request.input === "string"
      ? request.input
      : (projectHistoryForProvider(request.input, "anthropic-messages", {
          toolRouter: requestToolRouter(request.tools),
          // Claude's own signed thinking is handled below and never becomes text.
          isRejectedArtifact: (item) =>
            !claudeSignedThinkingBlock(item) &&
            isRefused?.(opaqueReasoningFingerprint(item)) === true,
        }) as ModelRequest["input"]);
  const webSearch = request.tools.some(isHostedWebSearchTool);
  // The session context channels a chat starts with (Skill index, governance,
  // personal instructions, workspace layout, agent instruction edits) belong
  // in the top-level system field. Only those: any other leading system
  // input, such as update batches a compaction kept, stays in the
  // conversation where it was before the compaction, so the system field
  // depends on the channels alone and a compaction that keeps them keeps the
  // system field byte for byte.
  const history = typeof input === "string" ? undefined : input;
  const firstNonChannel = history
    ? history.findIndex((item) => !isSessionContextSnapshot(item as Record<string, unknown>))
    : 0;
  const leadingChannels = history && firstNonChannel === -1 ? history.length : firstNonChannel;
  const messageOptions = {
    // Plain history replays earlier searches as readable facts, never as
    // provider-encrypted results or citations into them.
    webSearch: webSearch && plainHistory !== true,
    accountScope: anthropicSearchAccountScope(provider),
    ...(isRefused ? { isRefusedThinking: isRefused } : {}),
  };
  const channels = history
    ? anthropicMessages(history.slice(0, leadingChannels), messageOptions)
    : [];
  let messages = anthropicMessages(
    history ? history.slice(leadingChannels) : input,
    messageOptions,
  );
  if (!messages.length) throw new AnthropicProtocolError("Claude requires at least one message");
  // The prepared request owns its block layout, including an explicit one-block
  // choice. Cache settings below only control which breakpoints are attached.
  const split = splitStableSystemPromptPrefix(request);
  const system = split
    ? ([
        { type: "text", text: split[0] },
        { type: "text", text: split[1] },
      ] as Json[])
    : request.systemInstructions
      ? ([{ type: "text", text: request.systemInstructions }] as Json[])
      : [];
  const stableSystem = split ? system[0] : undefined;
  for (const channel of channels) system.push(...channel.content);
  if (!messages.some((message) => message.role !== "system"))
    throw new AnthropicProtocolError("Claude requires a conversation message");
  // Later systems keep their authority within the same assistant-delimited phase.
  messages = placeConversationSystems(messages, profile?.conversationSystemMessages === true);
  omitThinkingUnderOtherBinding(messages, recordedThinkingOrigins(request.input), {
    scope: claudeReplayScope(request, model, provider, profile),
    legacyScope: legacyClaudeReplayScope(request, model, provider, profile),
    dropsStaleBlocksFor:
      honorsDropBlock(provider) &&
      claudeDropsStaleThinking(profile, {
        thinking: thinks,
        resetsPrefix: resetsThinkingPrefix(request),
        forcesTool: forcedTool,
      })
        ? claudeAccountScope(model, provider)
        : undefined,
  });
  // Plain history carries no thinking block of any kind, signed or not.
  if (plainHistory === true)
    for (const message of messages)
      if (message.role === "assistant")
        message.content = message.content.filter(
          (block) => block.type !== "thinking" && block.type !== "redacted_thinking",
        );
  messages = withoutEmptyMessages(messages);
  if (!messages.length) throw new AnthropicProtocolError("Claude requires a conversation message");
  const tools: Json[] = request.tools.map((tool) => {
    // Claude's own server-side search, at the agent's tool position so the
    // tools prefix is identical on every request of the conversation.
    if (isHostedWebSearchTool(tool)) return { ...ANTHROPIC_WEB_SEARCH_TOOL };
    if (tool.type !== "function")
      throw new AnthropicProtocolError(`Claude does not support the ${tool.type} tool transport`);
    return {
      name: anthropicToolName(tool.name, tool.namespace),
      description: tool.description,
      input_schema: structuredClone(tool.parameters),
    };
  });
  for (const handoff of request.handoffs)
    tools.push({
      name: anthropicToolName(handoff.toolName),
      description: handoff.toolDescription,
      input_schema: structuredClone(handoff.inputJsonSchema),
    });
  // Up to four breakpoints: tools, instructions, previous request, current history.
  // A split system adds one after its stable prefix; when all five would apply,
  // the tools breakpoint yields because the stable prefix already covers tools.
  // No TTL mixing, no global scope, and no marker on signed thinking blocks.
  if (provider.anthropic?.cacheTtl !== "off") {
    const cache = { type: "ephemeral", ttl: provider.anthropic?.cacheTtl ?? "5m" };
    if (stableSystem) stableSystem.cache_control = { ...cache };
    if (system.length) system.at(-1)!.cache_control = { ...cache };
    // Anthropic searches only a bounded number of blocks before a breakpoint.
    // A large parallel tool batch can move the old request prefix outside that
    // window; explicitly retain its boundary before the latest assistant reply.
    let lastAssistant = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]!.role === "assistant") {
        lastAssistant = index;
        break;
      }
    }
    const previous = messages
      .slice(0, Math.max(0, lastAssistant))
      .flatMap((message) => message.content)
      .reverse()
      .find((block) => !["thinking", "redacted_thinking"].includes(block.type));
    if (previous) previous.cache_control = { ...cache };
    const last = [...messages.at(-1)!.content]
      .reverse()
      .find((block) => !["thinking", "redacted_thinking"].includes(block.type));
    if (last) last.cache_control = { ...cache };
    const marked =
      (stableSystem ? 1 : 0) + (system.length ? 1 : 0) + (previous ? 1 : 0) + (last ? 1 : 0);
    if (tools.length && marked < 4) tools.at(-1)!.cache_control = { ...cache };
  }
  const body: Json = {
    model,
    max_tokens: Math.min(
      settings.maxTokens ??
        provider.anthropic?.maxOutputTokens ??
        profile?.maxOutputTokens ??
        32000,
      outputLimit ?? Infinity,
    ),
    messages,
    stream,
  };
  if (system.length) body.system = system;
  if (tools.length) body.tools = tools;
  if (settings.toolChoice && tools.length)
    body.tool_choice =
      settings.toolChoice === "required"
        ? { type: "any" }
        : ["auto", "none"].includes(settings.toolChoice)
          ? { type: settings.toolChoice }
          : { type: "tool", name: forcedName(settings.toolChoice) };
  if (settings.parallelToolCalls === false && tools.length)
    body.tool_choice = {
      ...(body.tool_choice ?? { type: "auto" }),
      disable_parallel_tool_use: true,
    };
  if (thinks && effort) {
    if (profile && !profile.efforts.includes(effort))
      throw new AnthropicProtocolError(
        "The selected Claude model does not support this reasoning effort",
      );
    body.thinking = { type: "adaptive", display: "summarized" };
    body.output_config = {
      effort,
    };
  } else if (settings.temperature !== undefined) body.temperature = settings.temperature;
  if (settings.topP !== undefined && !body.thinking) body.top_p = settings.topP;
  // Single model calls pass caller stop sequences; agent turns never set them.
  const stopSequences = settings.providerData?.stop_sequences;
  if (
    Array.isArray(stopSequences) &&
    stopSequences.length > 0 &&
    stopSequences.every((value) => typeof value === "string")
  )
    body.stop_sequences = [...stopSequences];
  if (request.outputType !== "text")
    body.output_config = {
      ...body.output_config,
      format: { type: "json_schema", schema: request.outputType.schema },
    };
  return body;
}
