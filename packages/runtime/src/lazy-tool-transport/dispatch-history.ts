import type { ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import { isRecord } from "@opengeni/contracts/values";
import { restoreDeferredToolArgumentTypes } from "../deferred-tool-arguments";
import type { LazyToolRuntime } from "../lazy-tool-transport";
import { firstPartyAliasModelToolName } from "../mcp-model-tool-name";
import { isProviderToolName, providerValidCallName } from "../provider-tool-names";
import { parseArgumentText, splitNameAndArgumentText } from "../tool-call-markup";
import {
  DISPATCH_MARKER_KEY,
  FAMILY_DISCLOSURE_MARKER_KEY,
  INTERNAL_DISPATCH_REGISTRATION_CALL_PREFIX,
  SEARCH_MARKER_KEY,
  TOOL_INVOKE_NAME,
  TOOL_SEARCH_NAME,
} from "./constants";
import { withFamilyDisclosure } from "./family-disclosures";
import {
  type FunctionCallItem,
  type GenericDispatchMarker,
  type GenericSearchMarker,
  type SearchDecision,
  callId,
  isFunctionTool,
  parseJsonObject,
  restoredProviderData,
} from "./markers";

/** Restore internal real-tool calls to the provider's original dispatcher transcript. */
export function restoreGenericDispatchHistory(input: ModelRequest["input"]): ModelRequest["input"] {
  if (!Array.isArray(input)) return input;
  let changed = false;
  const restoredInput: typeof input = [];
  for (const candidate of input) {
    if (isInternalGenericDispatchRegistrationItem(candidate)) {
      changed = true;
      continue;
    }
    const restored = restoreGenericDispatchHistoryItem(candidate);
    changed ||= restored !== candidate;
    restoredInput.push(restored);
  }
  return changed ? restoredInput : input;
}

/** Per-item form used by the run-local memoized wire projector. */
export function restoreGenericDispatchHistoryItem<T>(candidate: T): T {
  if (
    !isRecord(candidate) ||
    (candidate.type !== "function_call" && candidate.type !== "tool_search_call")
  )
    return candidate;
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : undefined;
  const marker = providerData?.[DISPATCH_MARKER_KEY];
  const hasDispatchMarker =
    isRecord(marker) && marker.version === 1 && typeof marker.arguments === "string";
  const searchMarker = providerData?.[SEARCH_MARKER_KEY];
  const hasSearchMarker =
    isRecord(searchMarker) &&
    (searchMarker.version === 1 || searchMarker.version === 2) &&
    typeof searchMarker.output === "string";
  const hasFamilyMarker =
    providerData !== undefined && FAMILY_DISCLOSURE_MARKER_KEY in providerData;
  if (!hasDispatchMarker && !hasSearchMarker && !hasFamilyMarker) {
    return candidate;
  }
  const restored = { ...candidate } as Record<string, unknown>;
  if (hasDispatchMarker) {
    restored.name = TOOL_INVOKE_NAME;
    restored.arguments = marker.arguments;
  }
  const cleanProviderData = restoredProviderData(providerData);
  if (cleanProviderData) restored.providerData = cleanProviderData;
  else delete restored.providerData;
  return restored as T;
}

export function isInternalGenericDispatchRegistrationItem(candidate: unknown): boolean {
  if (!isRecord(candidate)) return false;
  if (candidate.type !== "tool_search_call" && candidate.type !== "tool_search_output")
    return false;
  return callId(candidate)?.startsWith(INTERNAL_DISPATCH_REGISTRATION_CALL_PREFIX) ?? false;
}

export function restoreGenericSearchResults(input: ModelRequest["input"]): ModelRequest["input"] {
  if (!Array.isArray(input)) return input;
  const disclosures = new Map<string, string>();
  for (const candidate of input) {
    if (!isRecord(candidate) || candidate.type !== "function_call") continue;
    const id = callId(candidate);
    const marker = isRecord(candidate.providerData)
      ? candidate.providerData[SEARCH_MARKER_KEY]
      : undefined;
    if (
      id &&
      isRecord(marker) &&
      (marker.version === 1 || marker.version === 2) &&
      typeof marker.output === "string"
    ) {
      disclosures.set(id, marker.output);
    }
  }
  if (disclosures.size === 0) return input;
  let changed = false;
  const restored = input.map((candidate) => {
    if (!isRecord(candidate) || candidate.type !== "function_call_result") {
      return candidate;
    }
    const id = callId(candidate);
    const output = id ? disclosures.get(id) : undefined;
    if (output === undefined || candidate.output === output) return candidate;
    changed = true;
    return { ...candidate, output };
  });
  return changed ? restored : input;
}

/** Restore every historical generic-dispatch call to its provider-visible transcript. */
export function restoreGenericDispatchHistoryItems(
  input: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return restoreGenericDispatchHistory(input as ModelRequest["input"]) as Array<
    Record<string, unknown>
  >;
}

function transformGenericDispatchCall(
  candidate: unknown,
  runtime: LazyToolRuntime,
  preparedSearch?: GenericSearchMarker,
): unknown[] {
  if (!isRecord(candidate) || candidate.type !== "function_call") return [candidate];
  if (candidate.name === TOOL_SEARCH_NAME && typeof candidate.arguments === "string") {
    const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
    if (SEARCH_MARKER_KEY in providerData) {
      throw new Error("Provider function call collided with lazy-search metadata");
    }
    return [
      {
        ...candidate,
        providerData: {
          ...providerData,
          [SEARCH_MARKER_KEY]: {
            ...(preparedSearch ??
              ({
                version: 2,
                output: runtime.genericSearchOutput(candidate.arguments),
                tools: structuredClone(runtime.searchDisclosure(candidate.arguments)),
              } satisfies GenericSearchMarker)),
            ...(runtime.transport === "generic_dispatch" ? { invokeOnly: true as const } : {}),
          } satisfies GenericSearchMarker,
        },
      },
    ];
  }
  if (candidate.name !== TOOL_INVOKE_NAME || typeof candidate.arguments !== "string") {
    return [restoreDirectDeferredCallArgumentTypes(candidate, runtime)];
  }
  const dispatch = parseJsonObject(candidate.arguments);
  const requestedName = dispatch && typeof dispatch.name === "string" ? dispatch.name : null;
  // A first-party tool's hidden alias (its former name) dispatches the current tool.
  const aliasName =
    requestedName !== null && !runtime.resolveFunctionTool(requestedName)
      ? firstPartyAliasModelToolName(requestedName)
      : undefined;
  const name = aliasName ?? requestedName;
  const args = dispatch?.arguments;
  const originalCallId = callId(candidate);
  const target =
    name && isRecord(args) && runtime.resolveFunctionTool(name)
      ? { name, arguments: JSON.stringify(args) }
      : recoveredDispatch(candidate.arguments, runtime);
  if (!target || !originalCallId) return [candidate];
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
  if (DISPATCH_MARKER_KEY in providerData) {
    throw new Error("Provider function call collided with lazy-dispatch metadata");
  }
  return [
    {
      ...candidate,
      name: target.name,
      arguments: target.arguments,
      providerData: {
        ...providerData,
        [DISPATCH_MARKER_KEY]: {
          version: 1,
          arguments: candidate.arguments,
        } satisfies GenericDispatchMarker,
      },
    } as unknown as FunctionCallItem,
  ];
}

/**
 * The call a malformed tool_invoke unambiguously means, or null. A provider
 * parser can leave the model's own argument markup (GLM or Qwen pairs) or a
 * JSON object in `name` after the tool name, send `arguments` as text, or
 * send the whole call as markup. Recovered only when that text parses
 * completely, nothing else contradicts it, and the name is one a well-formed
 * tool_invoke could call; the stored marker still replays the model's exact
 * call. Anything else reaches the tool_invoke executor's error.
 */
function recoveredDispatch(
  argumentsText: string,
  runtime: LazyToolRuntime,
): { name: string; arguments: string } | null {
  const dispatch = parseArgumentText(argumentsText);
  if (!dispatch || typeof dispatch.name !== "string") return null;
  if (Object.keys(dispatch).some((key) => key !== "name" && key !== "arguments")) return null;
  // Every value the outer parse returned has a known end (a JSON string, or
  // markup that closed it or ended with the call's closing tag), so a nested
  // value may leave its own last closing tag out.
  const nested = { bounded: true };
  let args: unknown =
    typeof dispatch.arguments === "string"
      ? parseArgumentText(dispatch.arguments, nested)
      : (dispatch.arguments ?? {});
  if (!isRecord(args)) return null;
  const split = splitNameAndArgumentText(dispatch.name);
  const target = runtime.dispatchTarget(split ? split.base : dispatch.name.trim());
  if (!target || !isFunctionTool(target.tool)) return null;
  if (split) {
    const carried = parseArgumentText(split.rest, nested);
    if (!carried || Object.keys(args).length > 0) return null;
    if (Object.hasOwn(carried, "arguments")) {
      // The rest of a tool_invoke call, unless the tool has its own `arguments`.
      const properties = isRecord(target.tool.parameters)
        ? target.tool.parameters.properties
        : undefined;
      if (Object.keys(carried).length !== 1) return null;
      if (isRecord(properties) && Object.hasOwn(properties, "arguments")) return null;
      args =
        typeof carried.arguments === "string"
          ? parseArgumentText(carried.arguments, nested)
          : carried.arguments;
      if (!isRecord(args)) return null;
    } else {
      args = carried;
    }
  }
  const text = JSON.stringify(args);
  return {
    name: target.name,
    arguments: restoreDeferredToolArgumentTypes(text, target.tool.parameters) ?? text,
  };
}

/**
 * A direct call by exact name to a search-disclosed tool reaches the provider
 * without that tool's schema, so its scalar, array and object values can
 * arrive as strings. Restore the declared types before Runner dispatches it.
 */
export function restoreDirectDeferredCallArgumentTypes(
  candidate: Record<string, unknown>,
  runtime: LazyToolRuntime,
): Record<string, unknown> {
  if (typeof candidate.name !== "string" || typeof candidate.arguments !== "string") {
    return candidate;
  }
  if (!runtime.isDeferredFunctionTool(candidate.name)) return candidate;
  const tool = runtime.resolveFunctionTool(candidate.name);
  if (!tool || !isFunctionTool(tool)) return candidate;
  const restored = restoreDeferredToolArgumentTypes(candidate.arguments, tool.parameters);
  return restored === null ? candidate : { ...candidate, arguments: restored };
}

export function transformGenericDispatchResponse(
  response: ModelResponse,
  runtime: LazyToolRuntime,
): ModelResponse {
  return {
    ...response,
    output: response.output.flatMap((item) =>
      transformGenericDispatchCall(item, runtime),
    ) as ModelResponse["output"],
  };
}

/** Apply the transport's response rewrites to one model output item. */
async function transformResponseItem(
  received: unknown,
  runtime: LazyToolRuntime,
  signal?: AbortSignal,
  decided?: EarlySearchDecisions,
): Promise<unknown[]> {
  const item = await withProviderValidCallName(received, runtime);
  if (isRecord(item) && item.type === "tool_search_call") {
    const providerData = isRecord(item.providerData) ? item.providerData : {};
    if ((item.execution ?? providerData.execution) === "client") {
      if (SEARCH_MARKER_KEY in providerData)
        throw new Error("Provider tool-search call collided with lazy-search metadata");
      await runtime.ensurePrepared();
      return [
        {
          ...item,
          providerData: {
            ...providerData,
            [SEARCH_MARKER_KEY]: await runtime.prepareSearch(
              item.arguments,
              signal,
              decided?.take(item),
            ),
          },
        },
      ];
    }
  }
  if (runtime.transport !== "generic_dispatch") {
    return [
      await withFamilyDisclosure(
        isRecord(item) && item.type === "function_call"
          ? restoreDirectDeferredCallArgumentTypes(item, runtime)
          : item,
        runtime,
      ),
    ];
  }
  const search =
    isRecord(item) &&
    item.type === "function_call" &&
    item.name === TOOL_SEARCH_NAME &&
    typeof item.arguments === "string";
  const items = transformGenericDispatchCall(
    item,
    runtime,
    search ? await runtime.prepareSearch(item.arguments, signal, decided?.take(item)) : undefined,
  );
  return Promise.all(items.map((candidate) => withFamilyDisclosure(candidate, runtime)));
}

/**
 * A model-written call whose name a provider would reject (a published
 * `server.tool` form) named, once and before it is stored, as the authorized
 * tool it denotes or by its stable alias, so the history replays valid on
 * every later request (see provider-tool-names.ts). Deferred tools are only
 * in the catalog once preparation ran; after a preparation failure the
 * catalog is partial, so the call keeps an alias rather than a guess.
 */
async function withProviderValidCallName(
  item: unknown,
  runtime: LazyToolRuntime,
): Promise<unknown> {
  if (!isRecord(item) || item.type !== "function_call" || typeof item.name !== "string")
    return item;
  if (isProviderToolName(item.name)) return item;
  let known: string[] = [];
  try {
    await runtime.ensurePrepared();
    known = runtime.knownFunctionToolNames();
  } catch {
    known = [];
  }
  const name = providerValidCallName(item.name, known);
  return name === item.name ? item : { ...item, name };
}

export async function transformResponseOutput(
  output: ModelResponse["output"],
  runtime: LazyToolRuntime,
  signal?: AbortSignal,
  decided?: EarlySearchDecisions,
): Promise<ModelResponse["output"]> {
  const transformed = (
    await Promise.all(output.map((item) => transformResponseItem(item, runtime, signal, decided)))
  ).flat();
  const unchanged =
    transformed.length === output.length &&
    transformed.every((item, index) => item === output[index]);
  return unchanged ? output : (transformed as ModelResponse["output"]);
}

/**
 * Searches one streamed response started deciding while the provider was
 * still finishing it. A client search call is complete at its
 * `response.output_item.done`; the response's terminal event can follow
 * hundreds of milliseconds later, and ranking or the decision model would
 * otherwise only begin then, delaying the response's settlement and the next
 * request by the whole search. Each decision is recorded in the turn's
 * search state only when its call is transformed, and one the response never
 * completes is dropped unrecorded.
 */
export class EarlySearchDecisions {
  private readonly pending = new Map<string, Promise<SearchDecision>>();

  constructor(
    private readonly runtime: LazyToolRuntime,
    private readonly signal: AbortSignal | undefined,
  ) {}

  /** Start deciding the search a raw Responses stream event completes, if any. */
  observe(event: StreamEvent): void {
    if (event.type !== "model") return;
    const raw = (event as { event?: unknown }).event;
    if (!isRecord(raw) || raw.type !== "response.output_item.done") return;
    const item = raw.item;
    if (!isRecord(item)) return;
    const isClientSearch = item.type === "tool_search_call" && item.execution === "client";
    const isGenericSearch =
      this.runtime.transport === "generic_dispatch" &&
      item.type === "function_call" &&
      item.name === TOOL_SEARCH_NAME &&
      typeof item.arguments === "string";
    if (!isClientSearch && !isGenericSearch) return;
    const key = earlySearchKey(item);
    if (key === null || this.pending.has(key)) return;
    const decision = this.runtime.decideSearch(item.arguments, this.signal);
    // Observed when the call is transformed; a dropped response leaves it unobserved.
    decision.catch(() => undefined);
    this.pending.set(key, decision);
  }

  /** The decision started for this call, once; undefined decides it now. */
  take(item: Record<string, unknown>): Promise<SearchDecision> | undefined {
    const key = earlySearchKey(item);
    if (key === null) return undefined;
    const decision = this.pending.get(key);
    this.pending.delete(key);
    return decision;
  }
}

/** The same call in the raw stream and in the SDK's converted output. */
function earlySearchKey(item: Record<string, unknown>): string | null {
  const id = callId(item);
  if (!id) return null;
  return `${String(item.type)}\u0000${id}\u0000${JSON.stringify(item.arguments ?? null)}`;
}
