import { createHash } from "node:crypto";
import type { ModelRequest, SerializedTool } from "@openai/agents";
import type {
  ModelContextInstructionLayer,
  ModelContextInstructionLayerId,
  ModelContextInstructionModule,
  ModelContextSkill,
  ModelContextSnapshot,
  ModelContextTool,
  EstimatedContextPart,
  SessionContextPartId,
} from "@opengeni/contracts";
import {
  MODEL_CONTEXT_SNAPSHOT_VERSION,
  readSkillCatalogContext,
  SKILL_CATALOG_CONTEXT_PREFIX,
} from "@opengeni/contracts";
import { countTextUnits, estimateTextTokens, textUnitTokens } from "./compaction/json-size";
import { lazyToolRuntimeForAgent } from "./lazy-tool-transport";
import { TOOL_SEARCH_NAME } from "./lazy-tool-transport/constants";
import { isToolDisclosureText } from "./provider-history-adapter";
import { compactJsonMembers } from "./provider-request-text";
import type { EffectiveSkillSelection } from "./runtime-skills";

export type PersistentAgentInstructionLayerDraft = {
  id: ModelContextInstructionLayerId;
  title: string;
  content: string;
  /** Modular operational contract only: its prompt modules in order. */
  modules?: readonly ModelContextInstructionModule[];
  /**
   * Separator placed before this layer. Modular layers set it; legacy layers
   * omit it and keep the historical joins byte-for-byte.
   */
  joinBefore?: string;
};

function containsNonText(part: unknown): boolean {
  if (Array.isArray(part)) return part.some(containsNonText);
  if (!part || typeof part !== "object") return false;
  const record = part as Record<string, unknown>;
  if (typeof record.encrypted_content === "string") return true;
  const type = String(record.type);
  if (IMAGE_PART_TYPES.has(type) || DOCUMENT_PART_TYPES.has(type) || type === "compaction")
    return true;
  return Object.values(record).some(containsNonText);
}

function contextTextEstimate(value: unknown, serialized?: string): number | null {
  if (containsNonText(value)) return null;
  // Provider parts are parsed JSON. Reuse the representation already needed
  // for byte accounting rather than traversing that tree again for its length
  // and then again for its non-ASCII count. Strings retain the raw-text rule.
  return estimateTextTokens(
    typeof value === "string" ? value : (serialized ?? JSON.stringify(value)),
  );
}

type ProviderRequestSnapshotInput = {
  provider: string;
  body: string | null;
  unavailableReason?: string;
  requestIndex: number;
  /**
   * The agent's persistent instruction layers. When the wire `instructions`
   * start with them, the snapshot names those sections (identity, the
   * operational contract with its prompt modules, governance, ...) so an
   * inspector can show them with titles. The wire body stays the source of
   * truth; an unrecognized prompt yields no sections.
   */
  persistentLayers?: readonly PersistentAgentInstructionLayerDraft[];
  genesisTitleDirective?: string;
  /** Kept by the caller between the requests of one conversation; see `ProviderRequestItemMemo`. */
  itemMemo?: ProviderRequestItemMemo;
};

/**
 * What the breakdown needs of one conversation item: sizes, its kind and call
 * ids, none of its content. Depends on the item's own text only.
 */
type ContextItemFacts = {
  estimatedTokens: number | null;
  /** A size for an item without a text estimate (see `nominalContextTokens`). */
  nominalTokens: number;
  asciiUnits: number;
  nonAsciiUnits: number;
  utf8Bytes: number;
  /** Its part wherever it stands and whatever the other items are. */
  part: SessionContextPartId;
  /** A leading one of these carries the instructions (Chat Completions). */
  systemMessage: boolean;
  userMessage: boolean;
  reasoning: boolean;
  /** Generic tool searches it calls. */
  searchCallIds: readonly string[];
  /** The call whose result it carries. */
  resultCallId: string | null;
};

/**
 * The facts of the previous request's conversation items by the digest of
 * their text. Each request of a conversation repeats the items of the one
 * before it, so only its new items are parsed and measured. Holds no text.
 */
export type ProviderRequestItemMemo = { items: ReadonlyMap<string, ContextItemFacts> };

export function createProviderRequestItemMemo(): ProviderRequestItemMemo {
  return { items: new Map() };
}

/** Estimated parts of one provider request; see `ModelContextUsageSummary`. */
export type ModelContextParts = EstimatedContextPart[];

/** What the capture of one provider request carries beside its snapshot. */
export type ModelVisibleContextCapture = {
  /** Null when the request body is unavailable or cannot be broken down. */
  contextParts: ModelContextParts | null;
};

export function buildProviderRequestSnapshot(
  input: ProviderRequestSnapshotInput,
): ModelContextSnapshot {
  return buildProviderRequestCapture(input).snapshot;
}

type MeasuredProviderRequest = {
  /** Its members, except the conversation items below. */
  payload: Record<string, unknown>;
  parts: {
    key: string;
    estimatedTokens: number | null;
    utf8Bytes: number;
    itemEstimatedTokens?: (number | null)[];
  }[];
  items: ReadonlyMap<string, readonly ContextItemFacts[]>;
  /** Chat Completions: the first message, when it carries the instructions. */
  systemMessage: Record<string, unknown> | null;
};

const CONVERSATION_KEYS = new Set(["input", "messages"]);

function measureValue(
  key: string,
  value: unknown,
  text: string,
): MeasuredProviderRequest["parts"][0] {
  return {
    key,
    estimatedTokens: contextTextEstimate(value, text),
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    ...(Array.isArray(value)
      ? { itemEstimatedTokens: value.map((item) => contextTextEstimate(item)) }
      : {}),
  };
}

/** The sums of an array's items are the array's own: its text is theirs, commas and brackets. */
function measureItems(
  key: string,
  items: readonly ContextItemFacts[],
): MeasuredProviderRequest["parts"][0] {
  const punctuation = 2 + Math.max(0, items.length - 1);
  let ascii = punctuation;
  let nonAscii = 0;
  let utf8Bytes = punctuation;
  let text = true;
  for (const item of items) {
    ascii += item.asciiUnits;
    nonAscii += item.nonAsciiUnits;
    utf8Bytes += item.utf8Bytes;
    if (item.estimatedTokens === null) text = false;
  }
  return {
    key,
    estimatedTokens: text ? textUnitTokens(ascii, nonAscii) : null,
    utf8Bytes,
    itemEstimatedTokens: items.map((item) => item.estimatedTokens),
  };
}

/** Parse and measure a request body; throws when it is not a JSON object. */
function measureProviderRequest(
  body: string,
  memo: ProviderRequestItemMemo | undefined,
): MeasuredProviderRequest {
  const payload: Record<string, unknown> = {};
  const parts: MeasuredProviderRequest["parts"] = [];
  const items = new Map<string, readonly ContextItemFacts[]>();
  let systemMessage: Record<string, unknown> | null = null;
  const addItems = (key: string, facts: readonly ContextItemFacts[], first: () => unknown) => {
    items.set(key, facts);
    parts.push(measureItems(key, facts));
    if (key === "messages" && facts[0]?.systemMessage)
      systemMessage = first() as Record<string, unknown>;
  };
  // A request is as large as its chat, and parsing all of it copies all of its
  // text. The clients' bodies are compact JSON, so each member and item is read
  // from its own piece of the text, and a known item is not parsed at all.
  const members = compactJsonMembers(body, CONVERSATION_KEYS);
  if (members) {
    const seen = new Map<string, ContextItemFacts>();
    for (const { key, start, end, items: ranges } of members) {
      if (ranges) {
        const read = ([from, to]: readonly [number, number]) => body.slice(from, to);
        const facts = ranges.map((range) => {
          const text = read(range);
          const digest = createHash("sha256").update(text, "utf8").digest("base64");
          const known =
            seen.get(digest) ??
            memo?.items.get(digest) ??
            contextItemFacts(JSON.parse(text) as unknown, text);
          seen.set(digest, known);
          return known;
        });
        addItems(key, facts, () => JSON.parse(read(ranges[0]!)) as unknown);
      } else {
        const text = body.slice(start, end);
        payload[key] = JSON.parse(text) as unknown;
        parts.push(measureValue(key, payload[key], text));
      }
    }
    if (memo) memo.items = seen;
    return { payload, parts, items, systemMessage };
  }
  const parsed: unknown = JSON.parse(body);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new TypeError("The provider body is not a JSON object.");
  for (const [key, value] of Object.entries(parsed)) {
    if (CONVERSATION_KEYS.has(key) && Array.isArray(value)) {
      const facts = value.map((item: unknown) => contextItemFacts(item, JSON.stringify(item)));
      addItems(key, facts, () => value[0]);
    } else {
      payload[key] = value;
      parts.push(measureValue(key, value, JSON.stringify(value)));
    }
  }
  return { payload, parts, items, systemMessage };
}

/**
 * The snapshot of one provider request and the content-free breakdown of its
 * context, both from the one reading of the body.
 */
export function buildProviderRequestCapture(input: ProviderRequestSnapshotInput): {
  snapshot: ModelContextSnapshot;
  contextParts: ModelContextParts | null;
} {
  let body = input.body;
  let unavailableReason = input.unavailableReason;
  let request: MeasuredProviderRequest | null = null;
  try {
    if (body !== null) request = measureProviderRequest(body, input.itemMemo);
  } catch {
    body = null;
    unavailableReason = "The provider body is not a JSON object.";
  }
  const payload = request?.payload ?? {};
  const parts = request?.parts ?? [];
  // Native Anthropic Messages bodies carry the instructions as `system` text
  // blocks and the tools with `input_schema`; Responses bodies use
  // `instructions` and do not repeat their contents here (the body owns them).
  const anthropic = anthropicInstructionsAndTools(payload, input.persistentLayers);
  const instructionsTokens = anthropic
    ? estimateTextTokens(anthropic.instructions)
    : (parts.find((part) => part.key === "instructions")?.estimatedTokens ?? 0);
  const wireInstructions =
    anthropic?.instructions ??
    (typeof payload.instructions === "string" ? payload.instructions : null);
  const sectionLayers =
    wireInstructions && input.persistentLayers?.length
      ? splitCapturedInstructions({
          persistentLayers: input.persistentLayers,
          capturedInstructions: wireInstructions,
          genesisTitleDirective: input.genesisTitleDirective ?? "",
        })
      : [];
  // Only a recognized structure is worth repeating; a raw blob adds nothing.
  const layers = sectionLayers.some((layer) => layer.id !== "sent_system_instructions")
    ? sectionLayers
    : [];
  const toolsTokens = parts.find((part) => part.key === "tools")?.estimatedTokens ?? 0;
  const snapshot: ModelContextSnapshot = {
    version: MODEL_CONTEXT_SNAPSHOT_VERSION,
    source: "model_request",
    capturedAt: new Date().toISOString(),
    requestIndex: input.requestIndex,
    // Wire body owns the contents. Legacy prefix fields are not reconstructed;
    // `layers` only names sections of the wire instructions.
    instructions: anthropic?.instructions ?? "",
    layers,
    tools: anthropic?.tools ?? [],
    skills: [],
    tokens: {
      instructions: instructionsTokens,
      tools: toolsTokens,
      prefix: instructionsTokens + toolsTokens,
    },
    providerRequest: {
      provider: input.provider,
      body,
      ...(unavailableReason ? { unavailableReason } : {}),
      parts,
    },
  };
  let contextParts: ModelContextParts | null = null;
  try {
    contextParts =
      request === null
        ? null
        : providerRequestContextParts({
            payload,
            parts,
            items: request.items,
            layers: wireInstructions ? layers : chatSystemLayers(request.systemMessage, input),
            anthropicInstructionsTokens: anthropic ? instructionsTokens : null,
          });
  } catch {
    // An unexpected body shape leaves the breakdown unknown, never the snapshot.
  }
  return { snapshot, contextParts };
}

/**
 * Chat Completions carry the agent instructions as the leading system
 * message; its layers give the breakdown its skills share. Breakdown only:
 * the snapshot's layers are unchanged.
 */
function chatSystemLayers(
  systemMessage: Record<string, unknown> | null,
  input: Pick<ProviderRequestSnapshotInput, "persistentLayers" | "genesisTitleDirective">,
): ModelContextInstructionLayer[] {
  if (!systemMessage || !input.persistentLayers?.length) return [];
  const text = messageText(systemMessage);
  if (!text) return [];
  const layers = splitCapturedInstructions({
    persistentLayers: input.persistentLayers,
    capturedInstructions: text,
    genesisTitleDirective: input.genesisTitleDirective ?? "",
  });
  return layers.some((layer) => layer.id !== "sent_system_instructions") ? layers : [];
}

/** Request settings, not context: they are not input tokens of the request. */
const PROVIDER_REQUEST_SETTING_KEYS = new Set([
  "model",
  "stream",
  "stream_options",
  "store",
  "temperature",
  "top_p",
  "top_k",
  "max_output_tokens",
  "max_tokens",
  "max_completion_tokens",
  "reasoning",
  "reasoning_effort",
  "thinking",
  "include",
  "text",
  "metadata",
  "prompt_cache_key",
  "prompt_cache_retention",
  "safety_identifier",
  "service_tier",
  "tool_choice",
  "parallel_tool_calls",
  "truncation",
  "user",
  "stop",
  "stop_sequences",
  "context_management",
  "output_config",
  "response_format",
  "seed",
  "n",
]);

const SKILL_LAYER_IDS = new Set<ModelContextInstructionLayerId>([
  "skill_catalog",
  "builtin_skills",
]);
const FILE_PART_TYPES = new Set(["input_image", "input_file", "image_url", "image", "document"]);
const IMAGE_PART_TYPES = new Set(["input_image", "image_url", "image", "input_audio"]);
const DOCUMENT_PART_TYPES = new Set(["input_file", "document"]);
/**
 * Nominal sizes of what cannot be measured locally. Providers count images
 * by resolution and documents by pages, neither of which the body states;
 * these are typical sizes, and the provider's total then scales every part.
 */
const NOMINAL_IMAGE_TOKENS = 1_000;
const NOMINAL_DOCUMENT_TOKENS = 2_000;
/** Base64 ciphertext of reasoning or compaction: about 0.75 bytes per character, 4 bytes per token. */
const ENCRYPTED_CHARACTERS_PER_TOKEN = 5;

/**
 * A size for an item the text estimate cannot measure: its text at the usual
 * rate, images and documents at a nominal size, encrypted content by length.
 */
function nominalContextTokens(value: unknown, depth = 0): number {
  // The same text rate as measured items, so non-English text is not undercounted.
  if (typeof value === "string") return estimateTextTokens(value);
  if (depth > 12 || !value || typeof value !== "object") return 0;
  if (Array.isArray(value))
    return value.reduce<number>((sum, part) => sum + nominalContextTokens(part, depth + 1), 0);
  const record = value as Record<string, unknown>;
  const type = String(record.type);
  if (IMAGE_PART_TYPES.has(type)) return NOMINAL_IMAGE_TOKENS;
  if (DOCUMENT_PART_TYPES.has(type)) return NOMINAL_DOCUMENT_TOKENS;
  let total = 0;
  for (const [key, child] of Object.entries(record)) {
    if (key === "type") continue;
    total +=
      key === "encrypted_content" && typeof child === "string"
        ? Math.ceil(child.length / ENCRYPTED_CHARACTERS_PER_TOKEN)
        : nominalContextTokens(child, depth + 1);
  }
  return total;
}

function containsFilePart(value: unknown, depth = 0): boolean {
  if (depth > 4 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((part) => containsFilePart(part, depth + 1));
  const record = value as Record<string, unknown>;
  if (FILE_PART_TYPES.has(String(record.type))) return true;
  return Array.isArray(record.content) && containsFilePart(record.content, depth + 1);
}

function isToolResultItem(record: Record<string, unknown>): boolean {
  const type = typeof record.type === "string" ? record.type : "";
  if (type.endsWith("_output") || type === "mcp_call" || record.role === "tool") return true;
  // Anthropic Messages: a user message carrying the tool results.
  return (
    Array.isArray(record.content) &&
    record.content.some(
      (block) =>
        !!block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "tool_result",
    )
  );
}

function messageText(record: Record<string, unknown>): string {
  if (typeof record.content === "string") return record.content;
  if (!Array.isArray(record.content)) return "";
  const first = record.content[0] as { text?: unknown } | undefined;
  return typeof first?.text === "string" ? first.text : "";
}

/** Call ids of the generic tool search, whose results carry tool definitions. */
function toolSearchCallIds(record: Record<string, unknown>): string[] {
  const ids: string[] = [];
  // Responses
  if (
    record.type === "function_call" &&
    record.name === TOOL_SEARCH_NAME &&
    typeof record.call_id === "string"
  )
    ids.push(record.call_id);
  // Chat Completions
  if (Array.isArray(record.tool_calls))
    for (const call of record.tool_calls as { id?: unknown; function?: { name?: unknown } }[])
      if (call?.function?.name === TOOL_SEARCH_NAME && typeof call.id === "string")
        ids.push(call.id);
  return ids;
}

/** The part of an item that is no tool search's result and doesn't lead a chat as its instructions. */
function historyItemPart(record: Record<string, unknown>): SessionContextPartId {
  if (readSkillCatalogContext(record) !== null) return "skills";
  // Items that load tool definitions into the conversation, rather than a tool's result.
  if (
    record.type === "tool_search_output" ||
    ((record.role === "developer" || record.role === "system") &&
      isToolDisclosureText(messageText(record)))
  )
    return "tools";
  if (isToolResultItem(record)) return "tool_results";
  if (containsFilePart(record)) return "files";
  return "conversation";
}

function contextItemFacts(item: unknown, text: string): ContextItemFacts {
  const record =
    item && typeof item === "object" && !Array.isArray(item)
      ? (item as Record<string, unknown>)
      : null;
  const estimatedTokens = contextTextEstimate(item, text);
  const [asciiUnits, nonAsciiUnits] = countTextUnits(text);
  return {
    estimatedTokens,
    nominalTokens: estimatedTokens === null ? nominalContextTokens(item) : estimatedTokens,
    asciiUnits,
    nonAsciiUnits,
    utf8Bytes: Buffer.byteLength(text, "utf8"),
    part: record ? historyItemPart(record) : "conversation",
    systemMessage: record?.role === "system" || record?.role === "developer",
    userMessage:
      record?.role === "user" && (record.type === undefined || record.type === "message"),
    reasoning: record?.type === "reasoning",
    searchCallIds: record ? toolSearchCallIds(record) : [],
    resultCallId:
      record?.type === "function_call_output"
        ? String(record.call_id)
        : record?.role === "tool"
          ? String(record.tool_call_id)
          : null,
  };
}

/**
 * Whether the model leaves reasoning from earlier turns (before the latest
 * user message) out of its context. OpenAI renders it only with
 * `reasoning.context: "all_turns"`, the default from GPT-5.6 on; earlier
 * reasoning models default to the current turn. Unknown models count it.
 */
function dropsEarlierTurnReasoning(payload: Record<string, unknown>): boolean {
  const context = (payload.reasoning as { context?: unknown } | null | undefined)?.context;
  if (context === "all_turns") return false;
  if (context === "current_turn") return true;
  const model = typeof payload.model === "string" ? payload.model : "";
  return /^(?:o\d+|gpt-5(?:\.[0-5])?)(?:-|$)/i.test(model.slice(model.lastIndexOf("/") + 1));
}

/**
 * Break one provider request down by what its context is spent on, from the
 * estimates the snapshot already holds. Content-free; null when the request
 * continues server-side state this body does not carry. An item the text
 * estimate cannot measure gets a nominal size (see `nominalContextTokens`).
 */
export function providerRequestContextParts(input: {
  payload: Record<string, unknown>;
  parts: readonly {
    key: string;
    estimatedTokens: number | null;
    itemEstimatedTokens?: readonly (number | null)[];
  }[];
  /** The items of `input` or `messages`; read from `payload` when not given. */
  items?: ReadonlyMap<string, readonly ContextItemFacts[]>;
  layers: readonly Pick<ModelContextInstructionLayer, "id" | "estimatedTokens">[];
  /** Estimated tokens of an Anthropic `system`'s agent instructions, when the body is one. */
  anthropicInstructionsTokens: number | null;
}): ModelContextParts | null {
  const { payload } = input;
  if (
    (payload.previous_response_id !== undefined && payload.previous_response_id !== null) ||
    (payload.conversation !== undefined && payload.conversation !== null)
  )
    return null;
  const totals = new Map<SessionContextPartId, number>();
  const add = (id: SessionContextPartId, tokens: number | null, value: unknown) => {
    const estimate = tokens ?? nominalContextTokens(value);
    totals.set(id, (totals.get(id) ?? 0) + Math.max(0, estimate));
  };
  const skillLayerTokens = input.layers
    .filter((layer) => SKILL_LAYER_IDS.has(layer.id))
    .reduce((sum, layer) => sum + layer.estimatedTokens, 0);
  let skillsSplit = false;
  const splitInstructions = (tokens: number) => {
    // The skill layers are in one instructions block per request.
    const skills = skillsSplit ? 0 : Math.min(tokens, skillLayerTokens);
    skillsSplit = true;
    add("instructions", tokens - skills, null);
    if (skills > 0) add("skills", skills, null);
  };
  for (const part of input.parts) {
    const value = payload[part.key];
    if (PROVIDER_REQUEST_SETTING_KEYS.has(part.key) || part.key === "previous_response_id")
      continue;
    if (part.key === "instructions") {
      splitInstructions(part.estimatedTokens ?? nominalContextTokens(value));
    } else if (part.key === "system") {
      // Anthropic: the agent instructions, then history folded into `system`.
      const total = part.estimatedTokens ?? nominalContextTokens(value);
      const instructions = Math.min(total, input.anthropicInstructionsTokens ?? 0);
      const catalog = Math.min(
        total - instructions,
        (Array.isArray(value) ? value : []).reduce<number>((sum, block) => {
          const text = (block as { text?: unknown } | null)?.text;
          return typeof text === "string" && text.startsWith(SKILL_CATALOG_CONTEXT_PREFIX)
            ? sum + estimateTextTokens(text)
            : sum;
        }, 0),
      );
      splitInstructions(instructions);
      if (catalog > 0) add("skills", catalog, null);
      if (total - instructions - catalog > 0)
        add("conversation", total - instructions - catalog, null);
    } else if (part.key === "tools") {
      add("tools", part.estimatedTokens, value);
    } else if (
      CONVERSATION_KEYS.has(part.key) &&
      (input.items?.has(part.key) || Array.isArray(value))
    ) {
      const items =
        input.items?.get(part.key) ??
        (value as unknown[]).map((item) => contextItemFacts(item, JSON.stringify(item)));
      const searchCallIds = new Set(items.flatMap((item) => item.searchCallIds));
      const currentTurnStart =
        part.key === "input" && dropsEarlierTurnReasoning(payload)
          ? items.map((item) => item.userMessage).lastIndexOf(true)
          : -1;
      items.forEach((item, index) => {
        if (index < currentTurnStart && item.reasoning) return;
        const tokens = part.itemEstimatedTokens?.[index] ?? item.nominalTokens;
        if (item.part === "skills") add("skills", tokens, null);
        else if (item.resultCallId !== null && searchCallIds.has(item.resultCallId))
          add("tools", tokens, null);
        else if (item.part === "tools" || item.part === "tool_results")
          add(item.part, tokens, null);
        // Chat Completions carry the instructions as the leading system message;
        // it holds the skill catalog layers too.
        else if (index === 0 && item.systemMessage) splitInstructions(tokens);
        else add(item.part, tokens, null);
      });
    } else if (part.key === "input" && typeof value === "string") {
      add("conversation", part.estimatedTokens, value);
    } else {
      add("other", part.estimatedTokens, value);
    }
  }
  return [...totals.entries()]
    .filter(([, estimatedTokens]) => estimatedTokens > 0)
    .map(([id, estimatedTokens]) => ({ id, estimatedTokens }));
}

/**
 * The instructions and tools of an Anthropic Messages body. `system` starts
 * with the agent instructions (one text block, or the cache-split stable prefix
 * and its tail, which concatenate back exactly); developer history items folded
 * in after them are conversation context, as they are in a Responses `input`,
 * so they are not instructions. Null for any other body shape.
 */
function anthropicInstructionsAndTools(
  payload: Record<string, unknown>,
  persistentLayers: readonly PersistentAgentInstructionLayerDraft[] | undefined,
): { instructions: string; tools: ModelContextTool[] } | null {
  if (typeof payload.instructions === "string" || payload.system === undefined) return null;
  const textBlocks =
    typeof payload.system === "string"
      ? [{ text: payload.system, breakpoint: false }]
      : Array.isArray(payload.system)
        ? payload.system.flatMap((block) =>
            block &&
            typeof block === "object" &&
            (block as { type?: unknown }).type === "text" &&
            typeof (block as { text?: unknown }).text === "string"
              ? [
                  {
                    text: (block as { text: string }).text,
                    breakpoint: (block as { cache_control?: unknown }).cache_control !== undefined,
                  },
                ]
              : [],
          )
        : [];
  const blocks = textBlocks.map((block) => block.text);
  const composed = persistentLayers?.length
    ? joinPersistentAgentInstructionLayers(persistentLayers)
    : "";
  let instructions = blocks[0] ?? "";
  // The cache split cuts the instructions into a stable prefix and a tail. With
  // the layers the joined text must reproduce them; without, the split is the
  // only way the first block carries a breakpoint while more blocks follow.
  const split = composed
    ? blocks.length > 1 &&
      !instructions.startsWith(composed) &&
      composed.startsWith(instructions) &&
      `${instructions}${blocks[1]}`.startsWith(composed)
    : blocks.length > 1 && textBlocks[0]!.breakpoint;
  if (split) instructions = `${instructions}${blocks[1]}`;
  const tools = (Array.isArray(payload.tools) ? payload.tools : []).flatMap((tool) => {
    if (!tool || typeof tool !== "object") return [];
    const record = tool as Record<string, unknown>;
    const name = typeof record.name === "string" && record.name ? record.name : null;
    if (!name) return [];
    const { cache_control: _cache, name: _name, description, input_schema, type, ...rest } = record;
    return [
      countedTool({
        name,
        // Client tools have no type on the wire; server tools name theirs.
        type: typeof type === "string" && type ? type : "function",
        visibility: "eager",
        ...(typeof description === "string" ? { description } : {}),
        ...(input_schema !== undefined
          ? { schema: input_schema }
          : Object.keys(rest).length > 0
            ? { schema: rest }
            : {}),
      }),
    ];
  });
  return { instructions, tools };
}

export type PersistentAgentInstructionInspection = {
  layers: readonly PersistentAgentInstructionLayerDraft[];
  composed: string;
  /** The part this render can cache across sessions before the SDK wraps it. */
  stablePrefix?: string;
};

const LAYER_TITLES: Record<ModelContextInstructionLayerId, string> = {
  // Retained only for historical captured layers; new turns use skill_catalog.
  builtin_skills: "Built-in skills",
  skill_catalog: "Skills",
  operational_contract: "Operational contract",
  persona_and_core: "Persona and CORE",
  workspace_governance: "Workspace governance",
  session_instructions: "Session instructions",
  workspace_memory: "Workspace memory",
  codemode: "Codemode",
  code_search: "Code search",
  git_bindings: "Git credential bindings",
  genesis_title: "Missing-title directive",
  sdk_capability_instructions: "SDK capability instructions",
  sandbox_preamble: "Sandbox runtime preamble",
  sandbox_filesystem: "Sandbox filesystem",
  sent_system_instructions: "Sent system instructions",
  identity: "Identity",
  agent_instructions: "Agent instructions",
};

export function joinPersistentAgentInstructionLayers(
  layers: readonly PersistentAgentInstructionLayerDraft[],
): string {
  if (layers.length === 0) return "";
  let composed = layers[0]!.content;
  for (let index = 1; index < layers.length; index += 1) {
    const previous = layers[index - 1]!;
    const current = layers[index]!;
    const separator =
      current.joinBefore ??
      (previous.id === "operational_contract" && current.id === "persona_and_core" ? "\n\n" : " ");
    composed = `${composed}${separator}${current.content}`;
  }
  return composed;
}

export function countedInstructionLayer(
  draft: PersistentAgentInstructionLayerDraft,
): ModelContextInstructionLayer {
  return {
    id: draft.id,
    title: draft.title,
    content: draft.content,
    utf8Bytes: Buffer.byteLength(draft.content, "utf8"),
    estimatedTokens: estimateTextTokens(draft.content),
    ...(draft.modules ? { modules: draft.modules.map((module) => ({ ...module })) } : {}),
  };
}

export function splitCapturedInstructions(input: {
  persistentLayers: readonly PersistentAgentInstructionLayerDraft[];
  capturedInstructions: string;
  genesisTitleDirective: string;
}): ModelContextInstructionLayer[] {
  const persistent = input.persistentLayers
    .filter((layer) => layer.content.trim().length > 0)
    .map(countedInstructionLayer);
  const composed = joinPersistentAgentInstructionLayers(input.persistentLayers);
  return splitRawSystemInstructions(
    input.capturedInstructions,
    persistent,
    composed,
    input.genesisTitleDirective,
  );
}

const AGENT_INSTRUCTIONS_HEADING = "# Agent instructions\n\n";
const CAPABILITY_INSTRUCTIONS_HEADING = "# Sandbox capability instructions\n\n";
const FILESYSTEM_HEADING = "# Filesystem\n";

const SDK_SECTION_HEADINGS = [
  "# Agent instructions\n",
  "# Sandbox capability instructions\n",
  "# Sandbox remote mount policy\n",
  "# Filesystem\n",
] as const;

function nextSdkSectionIndex(text: string): number {
  let found = -1;
  for (const heading of SDK_SECTION_HEADINGS) {
    const index = text.indexOf(`\n${heading}`);
    if (index >= 0 && (found < 0 || index < found)) found = index;
  }
  return found;
}

function splitRawSystemInstructions(
  captured: string,
  persistent: ModelContextInstructionLayer[],
  composed: string,
  genesisTitleDirective: string,
): ModelContextInstructionLayer[] {
  let text = captured;
  const layers: ModelContextInstructionLayer[] = [];
  let genesis = genesisTitleDirective;
  if (genesis && (text === ` ${genesis}` || text.endsWith(` ${genesis}`))) {
    text = text === ` ${genesis}` ? "" : text.slice(0, text.length - genesis.length - 1);
  } else {
    genesis = "";
  }

  const agentHeadingAt = text.indexOf(AGENT_INSTRUCTIONS_HEADING);
  if (agentHeadingAt >= 0) {
    const preamble = text.slice(0, agentHeadingAt).trimEnd();
    if (preamble) {
      layers.push(
        countedInstructionLayer({
          id: "sandbox_preamble",
          title: LAYER_TITLES.sandbox_preamble,
          content: preamble,
        }),
      );
    }
    const afterHeading = text.slice(agentHeadingAt + AGENT_INSTRUCTIONS_HEADING.length);
    const nextHeading = nextSdkSectionIndex(afterHeading);
    const agentBody = (
      nextHeading >= 0 ? afterHeading.slice(0, nextHeading) : afterHeading
    ).trimEnd();
    const rest = nextHeading >= 0 ? afterHeading.slice(nextHeading).replace(/^\n/, "") : "";
    if (composed && (agentBody === composed || agentBody.startsWith(composed))) {
      layers.push(...persistent);
      const leftover = agentBody === composed ? "" : agentBody.slice(composed.length).trim();
      if (leftover) {
        layers.push(
          countedInstructionLayer({
            id: "sdk_capability_instructions",
            title: LAYER_TITLES.sdk_capability_instructions,
            content: leftover,
          }),
        );
      }
    } else if (agentBody) {
      layers.push(
        countedInstructionLayer({
          id: "persona_and_core",
          title: "Agent instructions",
          content: agentBody,
        }),
      );
    }
    text = rest;
  } else if (composed && text.startsWith(composed)) {
    layers.push(...persistent);
    text = text.slice(composed.length);
  } else if (text.trim()) {
    layers.push(
      countedInstructionLayer({
        id: "sent_system_instructions",
        title: LAYER_TITLES.sent_system_instructions,
        content: text,
      }),
    );
    text = "";
  }

  const capabilityAt = text.indexOf(CAPABILITY_INSTRUCTIONS_HEADING);
  if (capabilityAt >= 0) {
    const before = text.slice(0, capabilityAt).trim();
    if (before) {
      layers.push(
        countedInstructionLayer({
          id: "sdk_capability_instructions",
          title: LAYER_TITLES.sdk_capability_instructions,
          content: before,
        }),
      );
    }
    const after = text.slice(capabilityAt + CAPABILITY_INSTRUCTIONS_HEADING.length);
    const nextHeading = nextSdkSectionIndex(after);
    const body = (nextHeading >= 0 ? after.slice(0, nextHeading) : after).trimEnd();
    if (body) {
      layers.push(
        countedInstructionLayer({
          id: "sdk_capability_instructions",
          title: LAYER_TITLES.sdk_capability_instructions,
          content: body,
        }),
      );
    }
    text = nextHeading >= 0 ? after.slice(nextHeading).replace(/^\n/, "") : "";
  }

  const filesystemAt = text.indexOf(FILESYSTEM_HEADING);
  if (filesystemAt >= 0) {
    const before = text.slice(0, filesystemAt).trim();
    if (before) {
      layers.push(
        countedInstructionLayer({
          id: "sdk_capability_instructions",
          title: LAYER_TITLES.sdk_capability_instructions,
          content: before,
        }),
      );
    }
    layers.push(
      countedInstructionLayer({
        id: "sandbox_filesystem",
        title: LAYER_TITLES.sandbox_filesystem,
        content: text.slice(filesystemAt).trimEnd(),
      }),
    );
    text = "";
  }

  if (text.trim()) {
    layers.push(
      countedInstructionLayer({
        id: "sdk_capability_instructions",
        title: LAYER_TITLES.sdk_capability_instructions,
        content: text.trim(),
      }),
    );
  }
  if (genesis) {
    layers.push(
      countedInstructionLayer({
        id: "genesis_title",
        title: LAYER_TITLES.genesis_title,
        content: genesis,
      }),
    );
  }
  return layers.length > 0
    ? layers
    : [
        countedInstructionLayer({
          id: "sent_system_instructions",
          title: LAYER_TITLES.sent_system_instructions,
          content: captured,
        }),
      ];
}

function countedTool(input: {
  name: string;
  type: string;
  visibility: ModelContextTool["visibility"];
  description?: string;
  namespace?: string;
  schema?: unknown;
}): ModelContextTool {
  const schema = input.schema;
  const serialized = JSON.stringify({
    name: input.name,
    type: input.type,
    description: input.description,
    namespace: input.namespace,
    schema,
  });
  const utf8Bytes = Buffer.byteLength(serialized, "utf8");
  return {
    name: input.name,
    type: input.type,
    visibility: input.visibility,
    ...(input.description ? { description: input.description } : {}),
    ...(input.namespace ? { namespace: input.namespace } : {}),
    ...(schema !== undefined ? { schema } : {}),
    utf8Bytes,
    estimatedTokens: estimateTextTokens(serialized),
  };
}

function serializedToolToModelContextTool(
  tool: SerializedTool,
  visibility: ModelContextTool["visibility"],
): ModelContextTool {
  const record = tool as SerializedTool & {
    name?: string;
    description?: string;
    namespace?: string;
    parameters?: unknown;
    providerData?: unknown;
  };
  const schema =
    record.parameters !== undefined
      ? record.parameters
      : record.providerData !== undefined
        ? record.providerData
        : undefined;
  return countedTool({
    name: typeof record.name === "string" && record.name.length > 0 ? record.name : tool.type,
    type: tool.type,
    visibility,
    ...(typeof record.description === "string" ? { description: record.description } : {}),
    ...(typeof record.namespace === "string" ? { namespace: record.namespace } : {}),
    ...(schema !== undefined ? { schema } : {}),
  });
}

function onWireTokenCounts(
  instructions: string,
  tools: readonly ModelContextTool[],
): ModelContextSnapshot["tokens"] {
  const instructionsTokens = estimateTextTokens(instructions);
  const toolsTokens = tools
    .filter((tool) => tool.visibility === "eager")
    .reduce((total, tool) => total + tool.estimatedTokens, 0);
  return {
    instructions: instructionsTokens,
    tools: toolsTokens,
    prefix: instructionsTokens + toolsTokens,
  };
}

export function skillsFromSelections(
  selections: readonly EffectiveSkillSelection[],
): ModelContextSkill[] {
  return selections.map((selection) => ({
    kind: selection.source === "native_tool" ? "native_tool_skill" : "runtime_skill",
    name: selection.name,
    description: selection.reason,
    source: selection.source,
  }));
}

export function skillsFromGovernanceLayer(content: string): ModelContextSkill[] {
  const skills: ModelContextSkill[] = [];
  const marker = "Skill descriptors (full instructions are on-demand):\n";
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf(marker, cursor);
    if (start < 0) break;
    const jsonStart = start + marker.length;
    if (content[jsonStart] !== "[") {
      cursor = jsonStart;
      continue;
    }
    let depth = 0;
    let end = jsonStart;
    for (; end < content.length; end += 1) {
      const char = content[end];
      if (char === "[") depth += 1;
      else if (char === "]") {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
    }
    try {
      const parsed = JSON.parse(content.slice(jsonStart, end)) as unknown;
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!entry || typeof entry !== "object") continue;
          const record = entry as Record<string, unknown>;
          const name =
            typeof record.title === "string"
              ? record.title
              : typeof record.stableKey === "string"
                ? record.stableKey
                : null;
          const description = typeof record.description === "string" ? record.description : "";
          if (!name) continue;
          skills.push({
            kind: "preference_descriptor",
            name,
            description,
            source: typeof record.scope === "string" ? record.scope : undefined,
          });
        }
      }
    } catch {
      // Governance JSON is exact prompt text; a parse failure just omits the
      // structured skill list while the raw layer remains visible.
    }
    cursor = end;
  }
  return skills;
}

export function buildModelContextSnapshotFromRequest(input: {
  request: ModelRequest;
  agent: object;
  persistentLayers: readonly PersistentAgentInstructionLayerDraft[];
  genesisTitleDirective: string;
  requestIndex: number;
  skillSelections: readonly EffectiveSkillSelection[];
  now?: Date;
}): ModelContextSnapshot {
  const capturedInstructions =
    typeof input.request.systemInstructions === "string" ? input.request.systemInstructions : "";
  const layers = splitCapturedInstructions({
    persistentLayers: input.persistentLayers,
    capturedInstructions,
    genesisTitleDirective: input.genesisTitleDirective,
  });
  const visibleTools = Array.isArray(input.request.tools) ? input.request.tools : [];
  const visibleNames = new Set(
    visibleTools.map((tool) => {
      const name = (tool as { name?: string }).name;
      return typeof name === "string" ? name : "";
    }),
  );
  const tools: ModelContextTool[] = visibleTools.map((tool) =>
    serializedToolToModelContextTool(tool, "eager"),
  );
  const runtime = lazyToolRuntimeForAgent(input.agent);
  for (const searchable of runtime?.inspectSearchableTools() ?? []) {
    if (visibleNames.has(searchable.name)) continue;
    tools.push(
      countedTool({
        name: searchable.name,
        type: "function",
        visibility: "searchable",
        description: searchable.description,
        schema: searchable.parameters,
      }),
    );
  }
  const governance = layers.find((layer) => layer.id === "workspace_governance")?.content ?? "";
  const skills = [
    ...skillsFromGovernanceLayer(governance),
    ...skillsFromSelections(input.skillSelections),
  ];
  return {
    version: MODEL_CONTEXT_SNAPSHOT_VERSION,
    capturedAt: (input.now ?? new Date()).toISOString(),
    source: "model_request",
    requestIndex: input.requestIndex,
    instructions: capturedInstructions,
    layers,
    tools,
    skills,
    tokens: onWireTokenCounts(capturedInstructions, tools),
  };
}
