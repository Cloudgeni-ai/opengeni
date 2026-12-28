import { isRecord } from "@opengeni/contracts/values";
import { isInteractionEntryToolName } from "../codex-tool-search";
import type { LazyToolRuntime } from "../lazy-tool-transport";
import { toolDisclosureItem } from "../provider-history-adapter";
import { FAMILY_DISCLOSURE_MARKER_KEY, SEARCH_MARKER_KEY, TOOL_SEARCH_NAME } from "./constants";
import { type FamilyDisclosureMarker, callId, parseJsonObject } from "./markers";

/**
 * Freeze the family an entry-tool call discloses onto the call. The provider
 * sees the disclosure after that step's results (see
 * expandInteractionFamilyDisclosures), so the model's next step can observe
 * and act without first searching for the tools.
 */
export async function withFamilyDisclosure(
  candidate: unknown,
  runtime: LazyToolRuntime,
): Promise<unknown> {
  if (!isRecord(candidate) || candidate.type !== "function_call") return candidate;
  if (
    typeof candidate.name !== "string" ||
    !(isInteractionEntryToolName(candidate.name) || runtime.callDisclosure?.(candidate.name))
  ) {
    return candidate;
  }
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : {};
  if (FAMILY_DISCLOSURE_MARKER_KEY in providerData) return candidate;
  const tools = await runtime.familyDisclosure(candidate.name, candidate.arguments);
  if (tools.length === 0) return candidate;
  return {
    ...candidate,
    providerData: {
      ...providerData,
      [FAMILY_DISCLOSURE_MARKER_KEY]: {
        version: 1,
        tools,
        viaToolInvoke: runtime.transport === "generic_dispatch",
        ...(runtime.transport === "generic_dispatch" ? { invokeOnly: true as const } : {}),
      } satisfies FamilyDisclosureMarker,
    },
  };
}

type PendingDisclosure = {
  tools: Record<string, unknown>[];
  viaToolInvoke: boolean;
  invokeOnly: boolean;
};

function familyDisclosure(candidate: Record<string, unknown>): PendingDisclosure | null {
  const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
  const marker = providerData?.[FAMILY_DISCLOSURE_MARKER_KEY];
  if (!isRecord(marker) || marker.version !== 1 || !Array.isArray(marker.tools)) return null;
  const tools = marker.tools.filter(
    (tool): tool is Record<string, unknown> => isRecord(tool) && typeof tool.name === "string",
  );
  return tools.length > 0
    ? {
        tools,
        viaToolInvoke: marker.viaToolInvoke === true,
        invokeOnly: marker.viaToolInvoke === true && marker.invokeOnly === true,
      }
    : null;
}

function disclosedToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((tool) =>
    isRecord(tool) && typeof tool.name === "string" ? [tool.name] : [],
  );
}

function genericSearchOutputNames(output: string): string[] {
  const parsed = parseJsonObject(output);
  // Legacy search results carried definitions. Compact candidate descriptors
  // are not disclosures and must never suppress a later actual schema load.
  return parsed && parsed.schemasLoaded === undefined ? disclosedToolNames(parsed.tools) : [];
}

/** Items that answer a call of the model's previous step. */
const STEP_RESULT_ITEM_TYPES = new Set([
  "function_call_result",
  "computer_call_result",
  "shell_call_output",
  "apply_patch_call_output",
  "tool_search_output",
]);

/**
 * Declare the tools an entry call (browser_open, computer_open) made available
 * as one tool-disclosure item placed after that step's results, where a
 * developer message would go. Each provider projection renders it in its own
 * standard form (see projectHistoryForProvider). Tools the history already
 * disclosed are not repeated, except once when a tool_invoke-only load follows
 * a declaration under the earlier text. The item depends only on earlier
 * items, so every later request reproduces the identical prefix.
 */
export function expandInteractionFamilyDisclosures<T>(input: T[]): T[] {
  const pending = new Map<string, PendingDisclosure>();
  const disclosed = new Set<string>();
  const disclosedInvokeOnly = new Set<string>();
  // Native search results cannot carry text, so a native search's notice (see
  // GenericSearchMarker.notice) follows that step's results as a developer message.
  const pendingNotices = new Map<string, string>();
  let ready: Record<string, unknown>[] = [];
  let readyNotices: string[] = [];
  let readyViaToolInvoke = false;
  let readyInvokeOnly = false;
  let readyAfter: object | null = null;
  let noticeAfter: object | null = null;
  let expanded = null as T[] | null;
  const flush = (index: number) => {
    if (readyAfter && ready.length > 0) {
      expanded ??= input.slice(0, index);
      expanded.push(
        cachedToolDisclosureItem(readyAfter, ready, readyViaToolInvoke, readyInvokeOnly) as T,
      );
    }
    if (noticeAfter && readyNotices.length > 0) {
      expanded ??= input.slice(0, index);
      expanded.push(cachedNoticeItem(noticeAfter, readyNotices.join("\n")) as T);
    }
    ready = [];
    readyNotices = [];
    readyViaToolInvoke = false;
    readyInvokeOnly = false;
    readyAfter = null;
    noticeAfter = null;
  };
  for (let index = 0; index < input.length; index += 1) {
    const original = input[index]!;
    const candidate: unknown = original;
    const result = isRecord(candidate) && STEP_RESULT_ITEM_TYPES.has(String(candidate.type));
    if (!result) flush(index);
    expanded?.push(original);
    if (!isRecord(candidate)) continue;
    if (candidate.type === "tool_search_call") {
      const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
      const searchMarker = providerData?.[SEARCH_MARKER_KEY];
      const id = callId(candidate);
      if (id && isRecord(searchMarker) && typeof searchMarker.notice === "string")
        pendingNotices.set(id, searchMarker.notice);
      continue;
    }
    if (candidate.type === "tool_search_output") {
      for (const name of disclosedToolNames(candidate.tools)) disclosed.add(name);
      const id = callId(candidate);
      const notice = id ? pendingNotices.get(id) : undefined;
      if (id && notice !== undefined) {
        pendingNotices.delete(id);
        readyNotices.push(notice);
        noticeAfter = candidate;
      }
      continue;
    }
    if (candidate.type === "function_call") {
      const providerData = isRecord(candidate.providerData) ? candidate.providerData : null;
      const searchMarker = providerData?.[SEARCH_MARKER_KEY];
      if (isRecord(searchMarker) && typeof searchMarker.output === "string") {
        if (searchMarker.version === 1) {
          for (const name of genericSearchOutputNames(searchMarker.output)) disclosed.add(name);
        } else if (searchMarker.version === 2 && Array.isArray(searchMarker.tools)) {
          const id = callId(candidate);
          if (id)
            pending.set(id, {
              tools: searchMarker.tools.filter(isRecord),
              viaToolInvoke: true,
              invokeOnly: searchMarker.invokeOnly === true,
            });
        }
      }
      const id = callId(candidate);
      const disclosure = familyDisclosure(candidate);
      if (id && disclosure) pending.set(id, disclosure);
      continue;
    }
    if (candidate.type !== "function_call_result") continue;
    if (candidate.name === TOOL_SEARCH_NAME && typeof candidate.output === "string") {
      for (const name of genericSearchOutputNames(candidate.output)) disclosed.add(name);
    }
    const id = callId(candidate);
    const disclosure = id ? pending.get(id) : undefined;
    if (!id || !disclosure) continue;
    pending.delete(id);
    for (const tool of disclosure.tools) {
      const name = String(tool.name);
      // A tool first declared under the earlier text, which allowed a call by
      // its own name, is declared once more by the first tool_invoke-only
      // load. A chat whose prompt and tool descriptions predate that text
      // then reads it when it loads the tool again. The earlier message stays
      // as it was sent.
      if (disclosure.invokeOnly ? disclosedInvokeOnly.has(name) : disclosed.has(name)) continue;
      disclosed.add(name);
      if (disclosure.invokeOnly) disclosedInvokeOnly.add(name);
      ready.push(tool);
      readyViaToolInvoke ||= disclosure.viaToolInvoke;
      readyInvokeOnly ||= disclosure.invokeOnly;
    }
    readyAfter = candidate;
  }
  flush(input.length);
  return expanded ?? input;
}

/**
 * The SDK reuses item identities between requests. Returning the same item for
 * the same step keeps later identity-memoized projections and their
 * append-only prefix reuse effective.
 */
const toolDisclosureItemCache = new WeakMap<
  object,
  { key: string; item: Record<string, unknown> }
>();

function cachedToolDisclosureItem(
  after: object,
  tools: Record<string, unknown>[],
  viaToolInvoke: boolean,
  invokeOnly: boolean,
): Record<string, unknown> {
  const key = `${viaToolInvoke}\u0000${invokeOnly}\u0000${tools.map((tool) => String(tool.name)).join("\u0000")}`;
  const cached = toolDisclosureItemCache.get(after);
  if (cached?.key === key) return cached.item;
  const item = toolDisclosureItem(tools, { viaToolInvoke, invokeOnly });
  toolDisclosureItemCache.set(after, { key, item });
  return item;
}

const noticeItemCache = new WeakMap<object, { key: string; item: Record<string, unknown> }>();

/** A plain developer message after a native search result, identical on every replay. */
function cachedNoticeItem(after: object, content: string): Record<string, unknown> {
  const cached = noticeItemCache.get(after);
  if (cached?.key === content) return cached.item;
  const item = { type: "message", role: "developer", content };
  noticeItemCache.set(after, { key: content, item });
  return item;
}
