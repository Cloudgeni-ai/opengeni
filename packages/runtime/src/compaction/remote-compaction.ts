import type OpenAI from "openai";
import {
  type AgentInputItem,
  type ModelRequest,
  RunContext,
  type SerializedTool,
  type Tool,
} from "@openai/agents";
import { getToolSearchExecution, getToolSearchProviderCallId } from "@openai/agents-core/utils";
import { type ResolvedModelProvider, type Settings, configuredProviders } from "@opengeni/config";
import { CompactionProviderResponseError, EmptyCompactionSummaryError } from "./errors";
import {
  buildRemoteCompactionV2PromptInput,
  extractRemoteCompactionV2OutputItem,
} from "./remote-v2";
import { stripProviderItemId } from "../model-input";
import { notifyModelRequestCapture, withModelRequestCapture } from "../model-request-capture";
import { type ModelResponseUsage, modelResponseUsageFromResponse } from "../run-events";
import { agentModelContextCaptures } from "../runs/model-input-filters";
import {
  compactionProviderFailureDiagnostics,
  compactionResponseDiagnostics,
  isFailedCompactionProviderResponse,
} from "./failure-diagnostics";
import { CompactionResponsesModel } from "./responses-model";

/**
 * Portable checkpoints carry inline history, not references to stored Responses
 * items. An assistant/tool item's provider id can require its original reasoning
 * item even when the full message is supplied. The portable preparation removes
 * opaque reasoning, so retaining those dependent ids makes Azure reject the
 * checkpoint. Remove only provider item identity from this request-local copy;
 * callId/call_id, tool payloads, order, and canonical history stay unchanged.
 */
const DETACHABLE_COMPACTION_ITEM_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "function_call_result",
  "shell_call",
  "shell_call_output",
  "computer_call",
  "computer_call_result",
  "apply_patch_call",
  "apply_patch_call_output",
]);

export function detachCompactionResponseItemIdentity(
  item: Record<string, unknown>,
): Record<string, unknown> {
  const clientToolSearch =
    (item.type === "tool_search_call" || item.type === "tool_search_output") &&
    getToolSearchExecution(item) !== "server" &&
    Boolean(getToolSearchProviderCallId(item));
  const providerData = item.providerData as Record<string, unknown> | undefined;
  const webSearch =
    item.type === "hosted_tool_call" &&
    (providerData?.type === "web_search_call" || providerData?.type === "web_search");
  // Unlike web search, hosted file search requires its id on Azure input.
  // Approval/program references also remain intact. A universal strip is unsafe.
  if (!DETACHABLE_COMPACTION_ITEM_TYPES.has(String(item.type)) && !clientToolSearch && !webSearch)
    return item;
  // The SDK reserves providerData.id for these types; only the top-level id is
  // emitted. Share the normal inference primitive without changing its policy.
  return stripProviderItemId(item as AgentInputItem) as Record<string, unknown>;
}

/**
 * Serialize the agent's model-visible tools for a remote_v2 compact request.
 *
 * Mirrors SDK `serializeTool` field semantics so the Responses converter emits
 * the same tools→instructions wire prefix as ordinary turns. Function-tool
 * namespaces live on non-enumerable Symbols (`functionToolNamespace` /
 * `functionToolNamespaceDescription`); reading `tool.namespace` as a string
 * silently drops them and regroups namespaced tools as bare functions.
 * Computer tools that are not yet initialized are emitted as name-only schemas
 * so serialize never throws before the run loop has resolved the instance.
 */
export async function serializedToolsForRemoteCompaction(agent: {
  getAllTools: (runContext: RunContext) => Promise<Tool[]>;
}): Promise<SerializedTool[]> {
  const tools = await agent.getAllTools(new RunContext());
  const serialized: SerializedTool[] = [];
  for (const tool of tools) {
    const entry = serializeToolForRemoteCompaction(tool);
    if (entry) serialized.push(entry);
  }
  return serialized;
}

/** Read SDK Symbol-backed function-tool namespace metadata (by Symbol.description). */
function functionToolNamespaceFields(tool: object): {
  namespace?: string;
  namespaceDescription?: string;
} {
  let namespace: string | undefined;
  let namespaceDescription: string | undefined;
  for (const symbol of Object.getOwnPropertySymbols(tool)) {
    const value = (tool as Record<symbol, unknown>)[symbol];
    if (typeof value !== "string" || value.length === 0) continue;
    if (symbol.description === "functionToolNamespace") {
      namespace = value;
    } else if (symbol.description === "functionToolNamespaceDescription") {
      namespaceDescription = value;
    }
  }
  const record = tool as Record<string, unknown>;
  if (!namespace && typeof record.namespace === "string" && record.namespace.length > 0) {
    namespace = record.namespace;
  }
  if (
    !namespaceDescription &&
    typeof record.namespaceDescription === "string" &&
    record.namespaceDescription.length > 0
  ) {
    namespaceDescription = record.namespaceDescription;
  }
  return {
    ...(namespace ? { namespace } : {}),
    ...(namespaceDescription ? { namespaceDescription } : {}),
  };
}

function serializeToolForRemoteCompaction(tool: Tool): SerializedTool | null {
  if (!tool || typeof tool !== "object" || typeof tool.type !== "string") {
    return null;
  }
  const record = tool as Tool & Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : "";
  if (tool.type === "function") {
    const { namespace, namespaceDescription } = functionToolNamespaceFields(record);
    return {
      type: "function",
      name,
      description: typeof record.description === "string" ? record.description : "",
      parameters: record.parameters,
      // Pass through like SDK serializeTool — do not coerce undefined → false
      // (Responses wire would gain an explicit `"strict": false` and bust cache).
      strict: record.strict,
      ...(typeof record.deferLoading === "boolean" ? { deferLoading: record.deferLoading } : {}),
      ...(namespace
        ? {
            namespace,
            ...(namespaceDescription ? { namespaceDescription } : {}),
          }
        : {}),
    } as SerializedTool;
  }
  if (tool.type === "hosted_tool") {
    return {
      type: "hosted_tool",
      name,
      providerData: record.providerData,
    } as SerializedTool;
  }
  if (tool.type === "apply_patch") {
    return { type: "apply_patch", name } as SerializedTool;
  }
  if (tool.type === "shell") {
    return {
      type: "shell",
      name,
      environment: record.environment,
    } as SerializedTool;
  }
  if (tool.type === "computer") {
    // Avoid SDK serializeTool's "computer not initialized" throw before the run.
    const computer =
      record.computer && typeof record.computer === "object"
        ? (record.computer as { environment?: unknown; dimensions?: unknown })
        : null;
    if (
      computer &&
      typeof computer.environment === "string" &&
      Array.isArray(computer.dimensions) &&
      computer.dimensions.length === 2 &&
      computer.dimensions.every((value) => typeof value === "number")
    ) {
      return {
        type: "computer",
        name,
        environment: computer.environment,
        dimensions: computer.dimensions,
      } as SerializedTool;
    }
    return { type: "computer", name } as SerializedTool;
  }
  return null;
}

/**
 * Codex remote compaction v2: send active history + `compaction_trigger`, collect
 * exactly one `{ type: "compaction", encrypted_content }` output item.
 * Must run inside Codex ALS with `remote_compaction_v2` beta + turn metadata.
 *
 * Reuse the complete prepared ordinary request, after sandbox and lazy-tool
 * preparation. Never reconstruct its prefix from Agent configuration. Empty
 * instructions are rejected.
 *
 * Tools are schema context only. This is a single `_fetchResponse` (no tool
 * loop), and extract still requires exactly one compaction item, so a
 * tool-call-shaped reply fails closed.
 */
export async function requestRemoteCompactionV2(
  settings: Settings,
  input: Array<Record<string, unknown>>,
  options: {
    client: OpenAI;
    provider?: ResolvedModelProvider;
    model: string;
    preparedRequest: Omit<ModelRequest, "input">;
    captureAgent?: object;
    signal?: AbortSignal | undefined;
    onUsage?: (usage: ModelResponseUsage) => void | Promise<void>;
  },
): Promise<Record<string, unknown>> {
  const { signal: _priorSignal, ...prefix } = options.preparedRequest;
  if (!prefix.systemInstructions?.trim()) {
    throw new EmptyCompactionSummaryError({
      stage: "remote_v2_instructions",
      reason: "empty_system_instructions",
    });
  }
  // Reuse the complete prepared request. New SDK/model settings flow through
  // automatically; only history and the transient compaction marker differ.
  const request: ModelRequest = {
    ...prefix,
    input: buildRemoteCompactionV2PromptInput(input) as AgentInputItem[],
    // This call outlives the SDK Runner trace. Tracing is client-side metadata,
    // not part of the provider request or cache prefix.
    tracing: false,
    // The stopped inference stream may have aborted its per-call signal.
    // Compaction uses the still-active turn cancellation signal instead.
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let response: unknown;
  try {
    const provider = options.provider ?? configuredProviders(settings)[0];
    if (!provider) throw new Error("Built-in model provider is unavailable");
    response = await withModelRequestCapture(
      options.captureAgent ? agentModelContextCaptures.get(options.captureAgent) : undefined,
      async () => {
        const settleCapture = notifyModelRequestCapture(request);
        try {
          return await new CompactionResponsesModel(
            options.client,
            options.model,
            provider,
          ).fetchResponse(request);
        } finally {
          void settleCapture();
        }
      },
    );
  } catch (error) {
    throw new CompactionProviderResponseError(compactionProviderFailureDiagnostics(error), error);
  }
  const usage = modelResponseUsageFromResponse(response);
  if (usage) {
    await options.onUsage?.(usage);
  }
  if (isFailedCompactionProviderResponse(response)) {
    throw new CompactionProviderResponseError(
      compactionProviderFailureDiagnostics(response),
      undefined,
      response,
    );
  }
  try {
    return extractRemoteCompactionV2OutputItem(response);
  } catch (error) {
    if (error instanceof EmptyCompactionSummaryError) {
      throw new EmptyCompactionSummaryError({
        ...compactionResponseDiagnostics(response, ""),
        ...error.diagnostics,
        stage: "remote_v2_extract",
      });
    }
    throw error;
  }
}
