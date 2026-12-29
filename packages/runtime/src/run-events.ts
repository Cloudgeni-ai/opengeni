import {
  isOpenAIChatCompletionsRawModelStreamEvent,
  isOpenAIResponsesRawModelStreamEvent,
  type RunStreamEvent,
} from "@openai/agents";
import {
  chatReasoning,
  chatReasoningDetails,
  chatReasoningDetailsText,
  primaryChatChoice,
} from "./chat-reasoning";
import {
  INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME,
  approvalIdentifier,
  RequestHumanInteractionToolInput,
  RequestHumanInputToolInput,
  normalizeSecretQuestion,
  canonicalSkillReviewQuestion,
  parsePromptCacheObservation,
  sessionEventMediaPreview,
  sessionEventMediaPreviewFromDataUrl,
  type AssistantMessagePhase,
  type SessionEventMediaPreview,
  type SessionEventType,
} from "@opengeni/contracts";

import { normalizeProtocolJsonValue } from "./protocol-json";
import { mcpResultFromCustomData } from "./mcp-result-custom-data";
import { mcpElicitationApproval, mcpInputRequestOf } from "./mcp-input-requests";
import { isCutOffNotice } from "./tool-failure-loop-guard";
import { isInternalGenericDispatchRegistrationItem } from "./lazy-tool-transport/dispatch-history";
import { isOpeningToolLoadResponse } from "./lazy-tool-transport/constants";
import { toolCallIdFromSdkItem } from "./tool-call-identity";
import { chatOutputTokensWithReasoning } from "./usage-telemetry";
import { isPreemptedModelResponse } from "./model-preemption";
import { isConnectedMachineOutcomeUnknownOutput } from "@opengeni/sdk";

export type NormalizedRuntimeEvent = {
  type: SessionEventType;
  payload: unknown;
  retainedOutputEvidence?: unknown;
};

export type NormalizeSdkEventOptions = {
  /** Trusted worker replacement for one tool output (for example an artifact receipt). */
  toolOutputOverride?: unknown;
  /**
   * Trusted worker edit of one tool output before media normalization, for
   * example replacing retained image blocks with their artifact receipts while
   * keeping the result's text.
   */
  toolOutputTransform?: (output: unknown) => unknown;
  /**
   * Trusted worker edit of a retained MCP result (kept out of band for the
   * event) before anything else, for example hiding saved secret values in a
   * copy that did not pass through the tool's own redaction.
   */
  retainedResultTransform?: (result: unknown, callId: string | null) => unknown;
  /** Separately trusted receipt for the event truncation boundary. */
  retainedOutputEvidence?: unknown;
  /** Per-stream phase memory; without it only a completion's own declared phase is known. */
  messagePhases?: AssistantMessagePhaseTracker;
};

/** The Chat Completions converter's stand-in when a provider sent no response id. */
const PLACEHOLDER_MESSAGE_ID = "FAKE_ID";

/**
 * Client-executed calls. A response carrying one of these always runs again, so
 * the Agents SDK never treats an assistant message in that response as the
 * final output (`hasToolsOrApprovalsToRun` in the SDK's model-output resolver).
 */
const CLIENT_TOOL_CALL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "function_call",
  "computer_call",
  "shell_call",
  "apply_patch_call",
]);

/** Protocol and Responses wire items share these type names. */
function isClientToolWork(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as {
    type?: unknown;
    execution?: unknown;
    providerData?: { execution?: unknown } | null;
  };
  if (record.type === "tool_search_call") {
    // A client tool search runs again with the SDK-generated output; only a
    // search the provider executed itself leaves the response final.
    return (record.execution ?? record.providerData?.execution) !== "server";
  }
  return CLIENT_TOOL_CALL_ITEM_TYPES.has(String(record.type));
}

function isAssistantMessageItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as { type?: unknown; role?: unknown };
  return record.type === "message" && (record.role === undefined || record.role === "assistant");
}

function declaredAssistantMessagePhase(item: unknown): AssistantMessagePhase | undefined {
  if (!item || typeof item !== "object") return undefined;
  const record = item as { phase?: unknown; providerData?: { phase?: unknown } | null };
  const phase = record.phase ?? record.providerData?.phase;
  return phase === "commentary" || phase === "final_answer" ? phase : undefined;
}

function providerMessageId(item: unknown): string | undefined {
  const id = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
  return typeof id === "string" && id && id !== PLACEHOLDER_MESSAGE_ID ? id : undefined;
}

function assistantMessageCompleted(
  text: string,
  messageId: string | undefined,
  phase: AssistantMessagePhase | undefined,
): NormalizedRuntimeEvent {
  return {
    type: "agent.message.completed",
    payload: {
      text,
      ...(messageId ? { messageId } : {}),
      ...(phase ? { phase } : {}),
    },
  };
}

/**
 * Per-stream memory for assistant messages.
 *
 * Phase: a Responses provider may declare it when it announces the item
 * (`response.output_item.added`); deltas carry only the item id, so that phase
 * is stamped onto them here. An undeclared message gets the SDK's own rule once
 * its response is known: it is `commentary` when the response asks for client
 * tool work or ends with a later message (the SDK then never returns it as the
 * final output), and `final_answer` when it is the message the SDK returns.
 * Every completion the stream emits therefore carries a phase, which is how
 * consumers tell it from the phase-less settlement copy.
 *
 * Order: the SDK reports message run items only after the whole response, so
 * a response with a note and then an answer would stream both texts before
 * either completion. A Responses message instead completes at its own
 * `response.output_item.done`, before the next message streams, and the later
 * run-item copy is skipped. An undeclared message waits only until its phase is
 * known: the next message or tool call, or the end of its response.
 */
export class AssistantMessagePhaseTracker {
  private readonly phases = new Map<string, AssistantMessagePhase>();
  /** Resolved phases of the latest response's id-less messages, in output order. */
  private anonymousPhases: AssistantMessagePhase[] = [];
  /** Messages already completed in provider order; their run-item copy is skipped. */
  private readonly completedInOrder = new Set<string>();
  private responseAsksForToolWork = false;
  private held: { messageId: string; text: string } | null = null;

  /**
   * Observe one SDK stream event before it is normalized. Returns the message
   * completions that are due at this point, in provider order.
   */
  observe(event: RunStreamEvent): NormalizedRuntimeEvent[] {
    if (isOpenAIResponsesRawModelStreamEvent(event)) {
      const raw = (event as any).data?.event;
      if (raw?.type === "response.output_item.added") return this.itemAdded(raw.item);
      if (raw?.type === "response.output_item.done") return this.itemDone(raw.item);
      return [];
    }
    if (event.type !== "raw_model_stream_event") return [];
    const data = (event as any).data;
    if (data?.type === "response_started") {
      // A response that failed mid-stream never completes its held message.
      this.held = null;
      this.responseAsksForToolWork = false;
      this.anonymousPhases = [];
      return [];
    }
    if (data?.type !== "response_done" || !Array.isArray(data.response?.output)) return [];
    // A Steer cut this response short: the turn goes on, so what it kept is a
    // progress note, never the final answer.
    return this.responseDone(data.response.output, isPreemptedModelResponse(data));
  }

  /** Phase for a streamed text delta, when the provider already declared it. */
  deltaPhase(messageId: string | undefined): AssistantMessagePhase | undefined {
    return messageId ? this.phases.get(messageId) : undefined;
  }

  /**
   * Phase for the SDK's run-item copy of a message, or `null` when that
   * message already completed in provider order.
   */
  messageItemPhase(rawItem: unknown): AssistantMessagePhase | undefined | null {
    const id = providerMessageId(rawItem);
    if (id && this.completedInOrder.delete(id)) return null;
    const remembered = id ? this.phases.get(id) : this.anonymousPhases.shift();
    if (id) this.phases.delete(id);
    return declaredAssistantMessagePhase(rawItem) ?? remembered;
  }

  private itemAdded(item: unknown): NormalizedRuntimeEvent[] {
    const due: NormalizedRuntimeEvent[] = [];
    const toolWork = isClientToolWork(item);
    if (toolWork) this.responseAsksForToolWork = true;
    // A later message or tool call means the held message is not the final output.
    if (toolWork || isAssistantMessageItem(item)) due.push(...this.releaseHeld("commentary"));
    if (isAssistantMessageItem(item)) {
      const id = providerMessageId(item);
      const phase = declaredAssistantMessagePhase(item);
      if (id && phase) this.phases.set(id, phase);
    }
    return due;
  }

  private itemDone(item: unknown): NormalizedRuntimeEvent[] {
    if (isClientToolWork(item)) {
      this.responseAsksForToolWork = true;
      return this.releaseHeld("commentary");
    }
    if (!isAssistantMessageItem(item)) return [];
    const id = providerMessageId(item);
    const text = assistantMessageText(item);
    // Without identity or text the run-item copy stays authoritative.
    if (!id || !text) return [];
    const due = this.releaseHeld("commentary");
    const phase =
      declaredAssistantMessagePhase(item) ??
      this.phases.get(id) ??
      (this.responseAsksForToolWork ? "commentary" : undefined);
    if (phase) {
      due.push(this.completeInOrder(id, text, phase));
    } else {
      this.held = { messageId: id, text };
    }
    return due;
  }

  private responseDone(output: unknown[], preempted: boolean): NormalizedRuntimeEvent[] {
    const asksForToolWork = preempted || output.some(isClientToolWork);
    const messages = output.filter(isAssistantMessageItem);
    const finalMessage = asksForToolWork ? undefined : messages.at(-1);
    this.anonymousPhases = [];
    for (const item of messages) {
      const id = providerMessageId(item);
      const phase =
        declaredAssistantMessagePhase(item) ??
        (id ? this.phases.get(id) : undefined) ??
        (item === finalMessage ? "final_answer" : "commentary");
      if (!id) this.anonymousPhases.push(phase);
      else if (!this.completedInOrder.has(id)) this.phases.set(id, phase);
    }
    const held = this.held;
    this.responseAsksForToolWork = false;
    if (!held) return [];
    this.held = null;
    return [
      this.completeInOrder(
        held.messageId,
        held.text,
        this.phases.get(held.messageId) ?? "commentary",
      ),
    ];
  }

  private releaseHeld(phase: AssistantMessagePhase): NormalizedRuntimeEvent[] {
    const held = this.held;
    if (!held) return [];
    this.held = null;
    return [this.completeInOrder(held.messageId, held.text, phase)];
  }

  private completeInOrder(
    messageId: string,
    text: string,
    phase: AssistantMessagePhase,
  ): NormalizedRuntimeEvent {
    this.phases.delete(messageId);
    this.completedInOrder.add(messageId);
    return assistantMessageCompleted(text, messageId, phase);
  }
}

/** The text the Agents SDK reports for a message: every `output_text` part, joined. */
function assistantMessageText(rawItem: unknown): string | undefined {
  const parts = rawItem && typeof rawItem === "object" ? (rawItem as any).content : undefined;
  if (!Array.isArray(parts)) return undefined;
  let text = "";
  for (const part of parts) {
    if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
  }
  return text;
}

export type ModelResponseUsage = {
  responseId?: string;
  serviceTier?: string;
  /** Provider-run web searches billed for this response, when the provider reports them. */
  webSearchRequests?: number;
  /**
   * Signed thinking blocks the provider dropped from the request before
   * inference, by reason. A drop changes the effective prompt prefix, so it
   * explains a prompt-cache miss even when the sent bytes extend the
   * previous request.
   */
  thinkingBlocksDropped?: Record<string, number>;
  gatewayBilling?: {
    finalProvider: string;
    inferenceCostUsd: string;
  };
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    inputTokensDetails?: Record<string, number> | Array<Record<string, number>>;
    outputTokensDetails?: Record<string, number> | Array<Record<string, number>>;
    requestUsageEntries?: Array<{
      inputTokens?: number;
      input_tokens?: number;
      outputTokens?: number;
      output_tokens?: number;
      totalTokens?: number;
      total_tokens?: number;
      inputTokensDetails?: Record<string, number>;
      input_tokens_details?: Record<string, number>;
      outputTokensDetails?: Record<string, number>;
      output_tokens_details?: Record<string, number>;
    }>;
  };
};

export type ModelTerminalResponse = {
  responseId?: string;
  usage: ModelResponseUsage | null;
  /**
   * Hosted searches the response ran, also when it reported no usage; the
   * worker then settles them for this response alone (with usage, `usage`
   * carries them).
   */
  webSearchRequests?: number;
  /** The response was cut off and its usage reported apart, so it says nothing about the context. */
  cutOff?: true;
};

export const HUMAN_INPUT_TOOL_NAME = "request_human_input";

export type SerializedHumanInputInterruption = {
  toolCallId: string;
  input: ReturnType<typeof RequestHumanInputToolInput.parse>;
};

export type SerializedInteractionInterventionInterruption = {
  toolCallId: string;
  input: ReturnType<typeof RequestHumanInteractionToolInput.parse>;
  /** The exact SDK approval object of the paused run. */
  approval: unknown;
};

function base64DecodedByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((value.length * 3) / 4) - padding);
}

/** Determine image byte length without allocating another binary/base64 copy. */
function imageDataByteLength(data: unknown): number | null {
  if (ArrayBuffer.isView(data)) return data.byteLength;
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (Array.isArray(data)) {
    return data.every((value) => typeof value === "number") ? data.length : null;
  }
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (record.type === "Buffer" && Array.isArray(record.data)) {
    return record.data.every((value) => typeof value === "number") ? record.data.length : null;
  }
  const keys = Object.keys(record);
  return keys.length > 0 &&
    keys.every((key) => /^\d+$/.test(key) && typeof record[key] === "number")
    ? keys.length
    : null;
}

/**
 * Convert one image-shaped tool result into a content-free audit fact. This is
 * intentionally different from model history: the model keeps its structured
 * image item, while `session_events` never becomes an implicit image blob store.
 */
function toolOutputMediaPreview(value: unknown): SessionEventMediaPreview | null {
  if (typeof value === "string") {
    return sessionEventMediaPreviewFromDataUrl(value);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type === "input_image") {
    const source = record.image ?? record.image_url ?? record.imageUrl;
    const url =
      typeof source === "string"
        ? source
        : source && typeof source === "object"
          ? (source as Record<string, unknown>).url
          : null;
    if (typeof url !== "string" || url.length === 0) return null;
    return sessionEventMediaPreviewFromDataUrl(url) ?? sessionEventMediaPreview("image/*", null);
  }
  if ((record.type === "image" || record.type === "audio") && typeof record.data === "string") {
    const mediaType =
      typeof record.mimeType === "string" && record.mimeType.length > 0
        ? record.mimeType
        : record.type === "audio"
          ? "audio/*"
          : "image/png";
    return (
      sessionEventMediaPreviewFromDataUrl(record.data) ??
      sessionEventMediaPreview(mediaType, base64DecodedByteLength(record.data))
    );
  }
  if (record.type === "resource" && record.resource && typeof record.resource === "object") {
    const resource = record.resource as Record<string, unknown>;
    if (typeof resource.blob === "string") {
      const mediaType =
        typeof resource.mimeType === "string" && resource.mimeType.length > 0
          ? resource.mimeType
          : "application/octet-stream";
      return (
        sessionEventMediaPreviewFromDataUrl(resource.blob) ??
        sessionEventMediaPreview(mediaType, base64DecodedByteLength(resource.blob))
      );
    }
  }
  if (record.type !== "image" || !record.image || typeof record.image !== "object") return null;
  const image = record.image as Record<string, unknown>;
  const mediaType =
    typeof image.mediaType === "string" && image.mediaType.length > 0
      ? image.mediaType
      : "image/png";
  if (typeof image.url === "string" && image.url.length > 0) {
    return (
      sessionEventMediaPreviewFromDataUrl(image.url) ?? sessionEventMediaPreview(mediaType, null)
    );
  }
  if (typeof image.data === "string") {
    return (
      sessionEventMediaPreviewFromDataUrl(image.data) ??
      sessionEventMediaPreview(mediaType, base64DecodedByteLength(image.data))
    );
  }
  const byteLength = imageDataByteLength(image.data);
  return byteLength === null ? null : sessionEventMediaPreview(mediaType, byteLength);
}

/**
 * Normalize a tool-call output for the lossy `agent.toolCall.output` audit event.
 * Inline image bytes/data URLs become a compact `media_preview` with exact byte
 * length where knowable and `fullOutputAvailable:false`. The model-facing output
 * is not changed here, and mixed arrays retain their non-image text/error facts.
 */
export function normalizeToolOutputForEvent(output: unknown): unknown {
  const single = toolOutputMediaPreview(output);
  if (single !== null) {
    return single;
  }
  if (Array.isArray(output)) {
    const normalized = output.map((el) => toolOutputMediaPreview(el) ?? el);
    if (normalized.length === 1 && normalized[0]?.type === "media_preview") {
      return normalized[0];
    }
    return normalized;
  }
  if (output && typeof output === "object") {
    const record = output as Record<string, unknown>;
    if (Array.isArray(record.content)) {
      return {
        ...record,
        content: record.content.map((el) => toolOutputMediaPreview(el) ?? el),
      };
    }
  }
  return output;
}

/**
 * Hosted web_search progresses on the raw Responses stream
 * (`response.output_item.added/done` with `web_search_call`) long before the SDK
 * materializes a `RunToolCallItem` at `response_done`. Without this mapping the
 * timeline only sees search cards after the whole model round finishes — or
 * never mid-turn — while assistant prose ("Search 1/5") streams live.
 */
function hostedWebSearchToolCallFromResponsesEvent(raw: unknown): NormalizedRuntimeEvent | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const event = raw as {
    type?: unknown;
    item?: {
      id?: unknown;
      type?: unknown;
      status?: unknown;
      action?: unknown;
      [key: string]: unknown;
    };
  };
  const eventType = typeof event.type === "string" ? event.type : "";
  if (
    !(
      (eventType === "response.output_item.added" || eventType === "response.output_item.done") &&
      event.item?.type === "web_search_call"
    )
  ) {
    // Progress-only `response.web_search_call.*` events lack the action
    // payload; added/done are enough for a live, query-bearing card.
    return null;
  }
  const item = event.item;
  const itemId = typeof item.id === "string" ? item.id : null;
  if (!itemId) {
    return null;
  }
  const status =
    typeof item.status === "string"
      ? item.status
      : eventType === "response.output_item.done"
        ? "completed"
        : "in_progress";
  const action = item.action ?? null;
  // Codex frequently emits `output_item.added` for web_search_call before the
  // action payload exists. Persist that so the timeline can show "Searching…",
  // then the matching `done` (same id) fills in query/queries via merge.
  const { status: _status, ...providerData } = item;

  return {
    type: "agent.toolCall.created",
    payload: {
      id: itemId,
      name: "web_search_call",
      arguments: action,
      raw: {
        type: "hosted_tool_call",
        id: itemId,
        name: "web_search_call",
        status,
        providerData,
      },
    },
  };
}

export function normalizeSdkEvent(
  event: RunStreamEvent,
  options: NormalizeSdkEventOptions = {},
): NormalizedRuntimeEvent[] {
  const out: NormalizedRuntimeEvent[] = [];
  const pushProtocolEvent = (normalized: NormalizedRuntimeEvent): void => {
    out.push(normalizeProtocolJsonValue(normalized, '$["event"]'));
  };
  // Message completions that are due in provider order come first.
  out.push(...(options.messagePhases?.observe(event) ?? []));
  if (event.type === "raw_model_stream_event") {
    const data = (event as any).data;
    if (data?.type === "output_text_delta" && typeof data.delta === "string") {
      const messageId = typeof data.itemId === "string" && data.itemId ? data.itemId : undefined;
      const phase = options.messagePhases?.deltaPhase(messageId);
      out.push({
        type: "agent.message.delta",
        payload: {
          text: data.delta,
          ...(messageId ? { messageId } : {}),
          ...(phase ? { phase } : {}),
        },
      });
      return out;
    }
    if (
      data?.type === "model" &&
      data.event?.type === "anthropic.thinking.delta" &&
      typeof data.event.delta === "string"
    ) {
      out.push({ type: "agent.reasoning.delta", payload: { text: data.event.delta } });
      return out;
    }
    if (data?.type === "response_done") {
      return out;
    }
  }
  if (isOpenAIResponsesRawModelStreamEvent(event)) {
    const raw = (event as any).data?.event;
    if (raw?.type === "response.reasoning_summary_text.delta" && typeof raw.delta === "string") {
      out.push({ type: "agent.reasoning.delta", payload: { text: raw.delta } });
    }
    const webSearch = hostedWebSearchToolCallFromResponsesEvent(raw);
    if (webSearch) {
      pushProtocolEvent(webSearch);
    }
    return out;
  }
  if (isOpenAIChatCompletionsRawModelStreamEvent(event)) {
    const delta = primaryChatChoice(event.data.event)?.delta;
    const text =
      chatReasoning(delta)?.text ?? chatReasoningDetailsText(chatReasoningDetails(delta));
    if (text)
      out.push({
        type: "agent.reasoning.delta",
        payload: { text },
      });
    return out;
  }
  if (event.type === "agent_updated_stream_event") {
    out.push({
      type: "agent.updated",
      payload: { agent: (event as any).agent?.name ?? null },
    });
    return out;
  }
  if (event.type !== "run_item_stream_event") {
    return out;
  }
  const item = (event as any).item;
  if (!item) {
    return out;
  }
  if (isInternalGenericDispatchRegistrationItem(item.rawItem)) {
    return out;
  }
  if (item.type === "tool_call_item") {
    const raw = item.rawItem ?? {};
    pushProtocolEvent({
      type: "agent.toolCall.created",
      payload: {
        id: toolCallIdFromSdkItem(raw) ?? raw.id ?? item.id ?? null,
        name: raw.name ?? raw.type ?? "tool",
        arguments: raw.arguments ?? raw.input ?? null,
        raw,
      },
    });
  } else if (item.type === "tool_call_output_item") {
    const retainedResult = mcpResultFromCustomData(item.customData);
    const retainedMcpResult =
      retainedResult !== undefined && retainedResult !== null && options.retainedResultTransform
        ? options.retainedResultTransform(
            retainedResult,
            toolCallIdFromSdkItem(item.rawItem) ?? item.id ?? null,
          )
        : retainedResult;
    const output =
      "toolOutputOverride" in options
        ? options.toolOutputOverride
        : normalizeToolOutputForEvent(
            options.toolOutputTransform
              ? options.toolOutputTransform(retainedMcpResult ?? item.output)
              : (retainedMcpResult ?? item.output),
          );
    pushProtocolEvent({
      type: "agent.toolCall.output",
      payload: {
        id: toolCallIdFromSdkItem(item.rawItem) ?? item.id ?? null,
        // Inline media becomes a content-free audit fact. Model history keeps
        // the provider's real structured image output on its separate path.
        output,
        // The shell intentionally returns a legible fault instead of throwing
        // into the SDK's generic "Please try again" wrapper. Keep that text for
        // the model, but do not present uncertain execution as a successful tool.
        // A cut-off call never ran, so it is not one either.
        ...(isConnectedMachineOutcomeUnknownOutput(output) || isCutOffNotice(output)
          ? { error: true }
          : {}),
      },
      ...(options.retainedOutputEvidence !== undefined
        ? { retainedOutputEvidence: options.retainedOutputEvidence }
        : {}),
    });
  } else if (item.type === "tool_search_call_item") {
    // Progressive connector disclosure: surface the model's tool search as a
    // regular tool-call event so the session stream shows the step (parity with
    // the Codex CLI, which renders its searches). Arguments may be an object
    // (the live wire shape) or a string.
    const raw = item.rawItem ?? {};
    pushProtocolEvent({
      type: "agent.toolCall.created",
      payload: {
        // Preserve the native tool-search wire identity when both SDK aliases
        // are present; provider metadata remains the additive fallback.
        id: raw.call_id ?? toolCallIdFromSdkItem(raw) ?? raw.id ?? item.id ?? null,
        name: "tool_search",
        arguments: raw.arguments ?? null,
        raw,
      },
    });
  } else if (item.type === "tool_search_output_item") {
    const raw = item.rawItem ?? {};
    const disclosed = Array.isArray(raw.tools)
      ? raw.tools
          .map((tool: { name?: unknown }) => (typeof tool?.name === "string" ? tool.name : ""))
          .filter(Boolean)
      : [];
    pushProtocolEvent({
      type: "agent.toolCall.output",
      payload: {
        id: raw.call_id ?? toolCallIdFromSdkItem(raw) ?? item.id ?? null,
        output: {
          type: "text",
          text:
            disclosed.length > 0
              ? `Disclosed tools: ${disclosed.join(", ")}`
              : "No matching tools found.",
        },
      },
    });
  } else if (item.type === "message_output_item") {
    // `RunMessageOutputItem` carries the provider item as `rawItem`; its text is
    // the joined `output_text` parts (the SDK's own `content` getter).
    const phase = options.messagePhases
      ? options.messagePhases.messageItemPhase(item.rawItem)
      : declaredAssistantMessagePhase(item.rawItem);
    const text = assistantMessageText(item.rawItem);
    // `null`: the message already completed in provider order.
    if (text && phase !== null) {
      out.push(assistantMessageCompleted(text, providerMessageId(item.rawItem), phase));
    }
  }
  return out;
}

export function modelResponseUsageFromSdkEvent(event: RunStreamEvent): ModelResponseUsage | null {
  return modelTerminalResponseFromSdkEvent(event)?.usage ?? null;
}

/** Recognize a terminal response even when the provider omitted usage. */
export function modelTerminalResponseFromSdkEvent(
  event: RunStreamEvent,
): ModelTerminalResponse | null {
  const response = modelResponseFromSdkEvent(event);
  if (!response) {
    return null;
  }
  const responseId = modelResponseIdFromResponse(response);
  // Its usage was already reported as an unsuccessful response's.
  if (isCutOffResponse(response))
    return { ...(responseId ? { responseId } : {}), usage: null, cutOff: true };
  const webSearchRequests = webSearchRequestsFromResponse(response);
  return {
    ...(responseId ? { responseId } : {}),
    ...(webSearchRequests ? { webSearchRequests } : {}),
    usage: modelResponseUsageFromResponse(response),
  };
}

/** Normalize usage from either a Responses or Chat Completions result. */
export function modelResponseUsageFromResponse(response: unknown): ModelResponseUsage | null {
  const usage = usageFromResponse(response);
  if (!usage) {
    return null;
  }
  const responseId = modelResponseIdFromResponse(response);
  const serviceTier = modelResponseServiceTierFromResponse(response);
  const gatewayBilling = gatewayBillingFromResponse(response);
  const webSearchRequests = webSearchRequestsFromResponse(response);
  const thinkingBlocksDropped = thinkingBlocksDroppedFromResponse(response);
  return {
    ...(responseId ? { responseId } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...(gatewayBilling ? { gatewayBilling } : {}),
    ...(webSearchRequests ? { webSearchRequests } : {}),
    ...(thinkingBlocksDropped ? { thinkingBlocksDropped } : {}),
    usage,
  };
}

/** A cut-off Claude response with tool calls that the run continued from. */
function isCutOffResponse(response: unknown): boolean {
  return (
    (response as { providerData?: { anthropic?: { cutOff?: unknown } } } | null)?.providerData
      ?.anthropic?.cutOff === true
  );
}

function thinkingBlocksDroppedFromResponse(response: unknown): Record<string, number> | undefined {
  const value = (response as { providerData?: { anthropic?: { thinkingBlocksDropped?: unknown } } })
    ?.providerData?.anthropic?.thinkingBlocksDropped;
  return parsePromptCacheObservation({ thinkingBlocksDropped: value })?.thinkingBlocksDropped;
}

const MAX_WEB_SEARCH_REQUESTS = 10_000;

/**
 * Provider-run (hosted) web searches of one response. Claude reports its
 * billed server-side searches and the transport keeps that count; its output
 * also carries the search blocks, so they are never counted again. OpenAI
 * Responses bills each `web_search_call` output item: the raw terminal
 * response carries them as `web_search_call`, the SDK's `response_done` as a
 * `hosted_tool_call` named `web_search_call`. A failed call is not counted.
 */
function webSearchRequestsFromResponse(response: unknown): number | undefined {
  const anthropic = (response as { providerData?: { anthropic?: unknown } } | null)?.providerData
    ?.anthropic;
  if (anthropic && typeof anthropic === "object") {
    const value = (anthropic as { webSearchRequests?: unknown }).webSearchRequests;
    return typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= MAX_WEB_SEARCH_REQUESTS
      ? value
      : undefined;
  }
  const output = (response as { output?: unknown } | null)?.output;
  if (!Array.isArray(output)) return undefined;
  let count = 0;
  for (const item of output) {
    if (!item || typeof item !== "object") continue;
    const record = item as { type?: unknown; name?: unknown; status?: unknown };
    const searchCall =
      record.type === "web_search_call" ||
      (record.type === "hosted_tool_call" && record.name === "web_search_call");
    // OpenAI prices web search per tool call and reports no count, so each
    // call item counts once; a call the provider marked failed is not charged.
    if (searchCall && record.status !== "failed") count += 1;
  }
  return count > 0 ? Math.min(count, MAX_WEB_SEARCH_REQUESTS) : undefined;
}

function modelResponseIdFromResponse(response: unknown): string | undefined {
  return typeof (response as { id?: unknown } | null)?.id === "string"
    ? (response as { id: string }).id
    : typeof (response as { responseId?: unknown } | null)?.responseId === "string"
      ? (response as { responseId: string }).responseId
      : undefined;
}

/** Extract only the bounded, non-secret Gateway billing facts we consume. */
function gatewayBillingFromResponse(
  response: unknown,
): ModelResponseUsage["gatewayBilling"] | null {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return null;
  }
  const record = response as Record<string, unknown>;
  const providerData =
    record.providerData &&
    typeof record.providerData === "object" &&
    !Array.isArray(record.providerData)
      ? (record.providerData as Record<string, unknown>)
      : null;
  const metadataCandidate =
    record.provider_metadata ??
    record.providerMetadata ??
    providerData?.provider_metadata ??
    providerData?.providerMetadata;
  if (
    !metadataCandidate ||
    typeof metadataCandidate !== "object" ||
    Array.isArray(metadataCandidate)
  ) {
    return null;
  }
  const opper = (metadataCandidate as Record<string, unknown>).opper;
  if (opper && typeof opper === "object" && !Array.isArray(opper)) {
    // Attached only by the Chat adapter from Opper's `usage.opper.cost.total`.
    const costUsd = (opper as Record<string, unknown>).costUsd;
    return typeof costUsd === "string" && /^(0|[1-9]\d*)(?:\.\d{1,18})?$/.test(costUsd)
      ? { finalProvider: "opper", inferenceCostUsd: costUsd }
      : null;
  }
  const gateway = (metadataCandidate as Record<string, unknown>).gateway;
  if (!gateway || typeof gateway !== "object" || Array.isArray(gateway)) {
    return null;
  }
  const gatewayRecord = gateway as Record<string, unknown>;
  const routing = gatewayRecord.routing;
  const routingRecord =
    routing && typeof routing === "object" && !Array.isArray(routing)
      ? (routing as Record<string, unknown>)
      : null;
  const finalProvider = routingRecord?.finalProvider ?? routingRecord?.final_provider;
  const inferenceCostUsd =
    gatewayRecord.inferenceCost ?? gatewayRecord.inference_cost ?? gatewayRecord.cost;
  if (
    typeof finalProvider !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(finalProvider) ||
    typeof inferenceCostUsd !== "string" ||
    !/^(0|[1-9]\d*)(?:\.\d{1,18})?$/.test(inferenceCostUsd)
  ) {
    return null;
  }
  return { finalProvider, inferenceCostUsd };
}

export type ModelResponseServiceTierEvent = {
  source: "normalized" | "provider";
  serviceTier: string | null;
};

/**
 * Read the provider's terminal service tier without depending on usage being
 * present. The normalized terminal can omit provider-only fields, so callers
 * should treat the raw provider response as the fail-closed authority.
 */
export function modelResponseServiceTierFromSdkEvent(
  event: RunStreamEvent,
): ModelResponseServiceTierEvent | null {
  if (event.type === "raw_model_stream_event") {
    const data = (event as any).data;
    if (data?.type === "response_done") {
      return {
        source: "normalized",
        serviceTier: modelResponseServiceTierFromResponse(data.response),
      };
    }
  }
  if (isOpenAIResponsesRawModelStreamEvent(event)) {
    const raw = (event as any).data?.event;
    if (raw?.type === "response.completed") {
      return {
        source: "provider",
        serviceTier: modelResponseServiceTierFromResponse(raw.response),
      };
    }
  }
  return null;
}

function modelResponseServiceTierFromResponse(response: unknown): string | null {
  if (!response || typeof response !== "object") {
    return null;
  }
  const record = response as Record<string, unknown>;
  const direct = record.service_tier ?? record.serviceTier;
  if (typeof direct === "string" && direct.length > 0) {
    return direct;
  }
  const providerData =
    record.providerData && typeof record.providerData === "object"
      ? (record.providerData as Record<string, unknown>)
      : null;
  const nested = providerData?.service_tier ?? providerData?.serviceTier;
  return typeof nested === "string" && nested.length > 0 ? nested : null;
}

function modelResponseFromSdkEvent(event: RunStreamEvent): any {
  if (event.type === "raw_model_stream_event") {
    const data = (event as any).data;
    if (data?.type === "response_done") {
      // The local opening tool load is not a provider response: no usage,
      // timing, billing or context signal.
      return isOpeningToolLoadResponse(data) ? null : data.response;
    }
  }
  if (isOpenAIResponsesRawModelStreamEvent(event)) {
    const raw = (event as any).data?.event;
    if (raw?.type === "response.completed") {
      return raw.response;
    }
  }
  return null;
}

function usageFromResponse(response: unknown): ModelResponseUsage["usage"] | null {
  const raw = (response as { usage?: unknown } | null)?.usage;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  // Chat's SDK-facing usage is numeric-only. Its original provider detail
  // snapshot also carries unknown/invalid counts for the shared normalizer;
  // never replace those with a sanitized omission or SDK-defaulted zero.
  const chatDetails = (
    response as {
      providerData?: { usage?: { prompt_tokens_details?: unknown } };
    }
  )?.providerData?.usage?.prompt_tokens_details;
  const chatOutputTokens = chatOutputTokensWithReasoning(record);
  const usage = {
    ...numberProp(
      record,
      "inputTokens",
      "inputTokens",
      "input_tokens",
      "promptTokens",
      "prompt_tokens",
    ),
    // A raw Chat Completions usage that counts reasoning outside
    // completion_tokens gets it added here; the Agents SDK path corrects its
    // own usage in OpenGeniChatCompletionsModel before it reaches this reader.
    ...(chatOutputTokens === undefined
      ? numberProp(
          record,
          "outputTokens",
          "outputTokens",
          "output_tokens",
          "completionTokens",
          "completion_tokens",
        )
      : { outputTokens: chatOutputTokens }),
    ...numberProp(record, "totalTokens", "totalTokens", "total_tokens"),
    ...inputTokenDetailsProp(
      chatDetails === undefined ? record : { prompt_tokens_details: chatDetails },
    ),
    ...outputTokenDetailsProp(record),
    ...requestUsageEntriesProp(record),
  };
  return Object.keys(usage).length > 0 ? usage : null;
}

function numberProp(
  raw: Record<string, unknown>,
  outputKey: "inputTokens" | "outputTokens" | "totalTokens",
  ...keys: string[]
): Partial<ModelResponseUsage["usage"]> {
  const value = keys.map((key) => raw[key]).find((candidate) => candidate !== undefined);
  // Preserve numeric provider values verbatim here, including malformed ones.
  // The shared usage normalizer is the single bounded validation boundary and
  // needs to see NaN/infinite/fractional/oversized values so it can emit safe
  // field-path diagnostics rather than silently erasing the evidence.
  return typeof value === "number" ? { [outputKey]: value } : {};
}

function inputTokenDetailsProp(raw: Record<string, unknown>): Partial<ModelResponseUsage["usage"]> {
  const details =
    raw.inputTokensDetails ??
    raw.input_tokens_details ??
    raw.promptTokensDetails ??
    raw.prompt_tokens_details;
  if (details === undefined || details === null) {
    return {};
  }
  return {
    inputTokensDetails: details as Record<string, number> | Array<Record<string, number>>,
  };
}

function outputTokenDetailsProp(
  raw: Record<string, unknown>,
): Partial<ModelResponseUsage["usage"]> {
  const details = raw.outputTokensDetails ?? raw.output_tokens_details;
  const normalized = details ?? raw.completionTokensDetails ?? raw.completion_tokens_details;
  if (normalized === undefined || normalized === null) {
    return {};
  }
  return {
    outputTokensDetails: normalized as Record<string, number> | Array<Record<string, number>>,
  };
}

function requestUsageEntriesProp(
  raw: Record<string, unknown>,
): Partial<ModelResponseUsage["usage"]> {
  const entries = raw.requestUsageEntries ?? raw.request_usage_entries;
  if (entries === undefined || entries === null) {
    return {};
  }
  return {
    // The normalizer validates every entry and all supported field aliases.
    // Preserve the SDK objects rather than rebuilding them and accidentally
    // dropping provider detail fields such as cache_write_tokens.
    requestUsageEntries: entries as NonNullable<ModelResponseUsage["usage"]["requestUsageEntries"]>,
  };
}

export function serializeApprovals(interruptions: unknown[]): unknown[] {
  const approvals = interruptions
    .filter(
      (item) =>
        ![HUMAN_INPUT_TOOL_NAME, INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME].includes(
          interruptionToolName(item),
        ),
    )
    .map((item) => {
      const serialized = serializeApprovalInterruption(item);
      // A call paused by its MCP server's question carries that question.
      const request = mcpInputRequestOf(item);
      return request && serialized && typeof serialized === "object"
        ? { ...serialized, elicitation: mcpElicitationApproval(request) }
        : serialized;
    });
  return normalizeProtocolJsonValue(approvals, '$["approvals"]');
}

export function serializeInteractionInterventionRequests(
  interruptions: unknown[],
): SerializedInteractionInterventionInterruption[] {
  return interruptions
    .filter((item) => interruptionToolName(item) === INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME)
    .map((item: any) => {
      const toolCallId = approvalIdentifier(item);
      if (!toolCallId) {
        throw new Error("Interaction intervention is missing a stable tool-call identity");
      }
      return {
        toolCallId,
        input: RequestHumanInteractionToolInput.parse(interruptionArguments(item)),
        approval: normalizeProtocolJsonValue(
          serializeApprovalInterruption(item),
          '$["interactionInterventionApproval"]',
        ),
      };
    });
}

/** The question without the priority that only a chat with decision cards is offered. */
export function withoutQuestionPriority(input: unknown): unknown {
  if (input === null || typeof input !== "object" || !("priority" in input)) return input;
  const { priority: _priority, ...asked } = input;
  return asked;
}

export function serializeHumanInputRequests(
  interruptions: unknown[],
): SerializedHumanInputInterruption[] {
  return interruptions
    .filter((item) => interruptionToolName(item) === HUMAN_INPUT_TOOL_NAME)
    .map((item: any) => {
      const toolCallId = approvalIdentifier(item);
      if (!toolCallId) {
        throw new Error("Human-input interruption is missing a stable tool-call identity");
      }
      const asked = interruptionArguments(item);
      const parsed = RequestHumanInputToolInput.safeParse(asked);
      // The tool's guardrail let a wrong priority through where it isn't offered.
      const input = parsed.success
        ? parsed.data
        : RequestHumanInputToolInput.parse(withoutQuestionPriority(asked));
      const reviews = input.questions.filter((question) => question.skillReview);
      if (reviews.length > 0) {
        if (input.questions.length !== 1) {
          throw new Error("Skill review requires one dedicated human-input question");
        }
        const question = reviews[0]!;
        const canonical = canonicalSkillReviewQuestion(question);
        // Normalize only known wire differences, never turn misleading text
        // into a trusted review based solely on a model-supplied reference.
        // The DB still binds that reference to the receipt and live human.
        if (!canonical) {
          throw new Error("Skill review must use the exact host-owned confirmation presentation");
        }
        return {
          toolCallId,
          input: {
            ...input,
            questions: [canonical],
            allowSkip: false,
          },
        };
      }
      return {
        toolCallId,
        input: {
          ...input,
          questions: input.questions.map((question) =>
            question.kind === "secret"
              ? normalizeSecretQuestion(question)
              : question.kind === "text" || question.allowOther || question.skillReview
                ? question
                : { ...question, allowOther: true },
          ),
        },
      };
    });
}

function serializeApprovalInterruption(item: any): unknown {
  if (typeof item?.toJSON === "function") return item.toJSON();
  return {
    id: approvalIdentifier(item) ?? "approval",
    name: item?.name ?? item?.rawItem?.name ?? "tool",
    arguments: item?.arguments ?? item?.rawItem?.arguments ?? null,
    raw: item,
  };
}

function interruptionArguments(item: any): unknown {
  const rawArguments = item?.arguments ?? item?.rawItem?.arguments;
  if (typeof rawArguments !== "string") return rawArguments;
  try {
    return JSON.parse(rawArguments) as unknown;
  } catch {
    throw new Error("Tool interruption contains invalid JSON arguments");
  }
}

function interruptionToolName(item: unknown): string {
  const candidate = item as {
    toolName?: unknown;
    name?: unknown;
    rawItem?: { name?: unknown };
  };
  const name = candidate?.toolName ?? candidate?.name ?? candidate?.rawItem?.name;
  return typeof name === "string" ? name : "";
}
