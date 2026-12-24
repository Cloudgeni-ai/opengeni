import { isCuaDesktopModelTool } from "@opengeni/contracts";
import {
  normalizeProtocolJsonValue,
  TURN_OPERATIONAL_NOTICE_PREFIX,
  repairHistoryProtocolItems,
  toolCallIdFromSdkItem,
} from "@opengeni/runtime";
import { boundModelToolOutputItems, opaqueProviderArtifactFingerprint } from "@opengeni/codex";

export function historyRowsToAppend(
  rawHistory: Array<Record<string, unknown>>,
  // How many items of the CURRENT in-memory history are already persisted (the
  // slice index into `sanitized`). This is the in-memory history length, NOT the
  // total persisted-row count: after a compaction the in-memory history is the
  // short [summary, ...tail, ...new] list, far shorter than the total rows in
  // the table (which still hold the superseded prefix).
  persistedHistoryCount: number,
  // Next free WHOLE-NUMBER absolute position to write at. Decoupled from the
  // slice index because compaction inserts a fractional summary position, so the
  // total-row count no longer equals max(position)+1. Undefined
  // means persistedHistoryCount, the pre-compaction behaviour (contiguous
  // positions from 0).
  nextPosition: number | undefined,
  toolOutputTruncationTokens: number,
): {
  rows: Array<{ position: number; item: Record<string, unknown> }>;
  nextWatermark: number;
  nextPosition: number;
} {
  const firstPosition = nextPosition ?? persistedHistoryCount;
  // sanitizeHistoryItemsForModel in its two steps: pairing needs the whole
  // history, while each tool output is bounded on its own, so only the items
  // still to be stored are.
  const repaired = repairHistoryProtocolItems(rawHistory);
  if (repaired.length <= persistedHistoryCount) {
    return { rows: [], nextWatermark: persistedHistoryCount, nextPosition: firstPosition };
  }
  // Canonical model-facing inputs (including machine-input batches) are
  // persisted before inference and therefore live inside the prefix represented
  // by persistedHistoryCount. Explicitly turn-scoped operational notices remain
  // at their original positions: deleting them rewrites the model-visible prefix
  // on the next turn and during compaction. Unscoped synthetic system messages
  // still cannot silently become permanent conversation instructions.
  const rows: Array<{ position: number; item: Record<string, unknown> }> = [];
  const unsaved = boundModelToolOutputItems(
    repaired.slice(persistedHistoryCount),
    toolOutputTruncationTokens,
  );
  for (const [offset, item] of unsaved.entries()) {
    if (item.type === "message" && item.role === "system") {
      const content =
        typeof item.content === "string"
          ? item.content
          : Array.isArray(item.content)
            ? item.content.map((part: { text?: string }) => part.text ?? "").join("")
            : "";
      if (!content.startsWith(TURN_OPERATIONAL_NOTICE_PREFIX)) continue;
    }
    rows.push({
      position: firstPosition + rows.length,
      item: normalizeProtocolJsonValue(
        item as Record<string, unknown>,
        `$[${persistedHistoryCount + offset}]`,
      ),
    });
  }
  return {
    rows,
    nextWatermark: repaired.length,
    nextPosition: firstPosition + rows.length,
  };
}

/** Select only opaque rows that participated in the provider's rejected wire request. */
export function selectRejectedProviderArtifactHistoryIds(
  activeHistory: ReadonlyArray<{
    id: string;
    item: Record<string, unknown>;
    providerArtifactInvalidatedAt: Date | null;
  }>,
  candidates: {
    knownHistoryItemIds: readonly string[];
    historyItemIds: readonly string[];
  },
  wireFingerprints: readonly string[],
): string[] {
  const remainingWireArtifacts = new Map<string, number>();
  for (const fingerprint of wireFingerprints) {
    remainingWireArtifacts.set(fingerprint, (remainingWireArtifacts.get(fingerprint) ?? 0) + 1);
  }
  const knownHistoryItemIds = new Set(candidates.knownHistoryItemIds);
  const initialCandidateIds = new Set(candidates.historyItemIds);
  const selected: string[] = [];
  for (const row of activeHistory) {
    if (row.providerArtifactInvalidatedAt !== null) continue;
    // A row present before this attempt is eligible only when the exact
    // model-facing projection retained it. Rows appended during this run are
    // eligible after durable reconciliation.
    if (knownHistoryItemIds.has(row.id) && !initialCandidateIds.has(row.id)) continue;
    const fingerprint = opaqueProviderArtifactFingerprint(row.item);
    if (!fingerprint) continue;
    const remaining = remainingWireArtifacts.get(fingerprint) ?? 0;
    if (remaining === 0) continue;
    selected.push(row.id);
    remainingWireArtifacts.set(fingerprint, remaining - 1);
  }
  return selected;
}

/** Literal final per-call boundary for replayed and current-turn model input. */
export function isModelOrToolProgressHistoryItem(item: Record<string, unknown>): boolean {
  if (item.type === "message") {
    return item.role === "assistant";
  }
  if (item.type === "reasoning" || item.type === "compaction") {
    return true;
  }
  if (typeof item.type === "string") {
    return item.type !== "message";
  }
  return false;
}

/**
 * Resolve the EFFECTIVE/active compute backend a turn should gate
 * filesystem-touching agent lifecycle hooks on (today: the repository clone).
 *
 * WHY (Case B — clone-onto-real-disk hazard): a session keeps its CLOUD HOME
 * backend (`settings.sandboxBackend`, e.g. "modal") but its ACTIVE sandbox may
 * have been swapped to a connected machine (`active_sandbox_id` → a selfhosted
 * lease). `runtime.buildAgent`'s repository-clone hook keys off the backend it is
 * told; if the worker passes nothing it defaults to the HOME backend and the hook
 * would `git clone` a private GitHub-App repo onto the user's REAL disk — a
 * bring-your-own machine owns its own filesystem and must NEVER be cloned onto. So
 * we look at where the agent ACTUALLY runs, not where the session was created.
 *
 * Returns "selfhosted" ONLY when the selfhosted feature is on AND the session has
 * a non-null active pointer whose sandbox `kind` is "selfhosted". Otherwise
 * returns undefined so buildAgent falls back to the home backend — byte-for-byte
 * unchanged cloud behavior.
 *
 * Total + best-effort by contract: it NEVER throws (a lookup failure is logged and
 * falls back to the home default), so wiring it at turn start can't fail the turn.
 * The DB I/O is injected (the real call site passes readActiveSandbox + getSandbox,
 * the same helpers wrapTurnBoxWithRouting reuses) so the gate/decision/safety
 * contract is unit-testable without a live database.
 */
export function pendingToolCallFromSdkEvent(event: unknown): {
  callId: string;
  callType: string;
  callName: string | null;
  callItem: Record<string, unknown>;
} | null {
  if (!event || typeof event !== "object") return null;
  if ((event as { type?: unknown }).type !== "run_item_stream_event") return null;
  const item = (event as { item?: { type?: unknown; rawItem?: unknown } }).item;
  if (
    !item ||
    (item.type !== "tool_call_item" && item.type !== "tool_search_call_item") ||
    !item.rawItem ||
    typeof item.rawItem !== "object" ||
    Array.isArray(item.rawItem)
  ) {
    return null;
  }
  const raw = item.rawItem as Record<string, unknown>;
  // Registering a provider-settled call as pending leaves an impossible
  // receipt behind even after the turn completes.
  if (isProviderSettledHostedCall(raw)) return null;
  const callId = toolCallIdFromSdkItem(raw) ?? raw.id;
  const callType = raw.type;
  if (typeof callId !== "string" || callId.length === 0 || typeof callType !== "string") {
    return null;
  }
  const callItem = normalizeProtocolJsonValue(raw, '$["item"]["rawItem"]');
  return {
    callId,
    callType,
    callName: typeof raw.name === "string" ? raw.name : null,
    callItem,
  };
}

/**
 * Whether a raw response item is a call the provider ran and settled within
 * the response (web search, image generation, any completed or failed hosted
 * call). It carries its outcome itself, whether it succeeded or failed: no
 * result of ours follows it. Hosted MCP approval requests are different: they
 * still require a response.
 */
export function isProviderSettledHostedCall(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const call = raw as Record<string, unknown>;
  const providerData = call.providerData as Record<string, unknown> | null | undefined;
  return (
    call.type === "hosted_tool_call" &&
    call.name !== "mcp_approval_request" &&
    providerData?.type !== "mcp_approval_request" &&
    (call.status === "completed" ||
      call.status === "failed" ||
      call.name === "image_generation_call" ||
      call.name === "web_search_call" ||
      providerData?.type === "web_search_call")
  );
}

/** Tools whose intentional visual result must survive inline-media sanitization. */
export function toolCallProducesRetainableSessionImage(name: string | null): boolean {
  return (
    name === "computer_screenshot" ||
    name === "view_image" ||
    name === "interaction__computer_observe" ||
    isCuaDesktopModelTool(name) ||
    retainableBrowserScreenshotToolCall(name)
  );
}

/** Browser interactions can carry an image block, including opt-in observe frames. */
export function retainableBrowserScreenshotToolCall(name: string | null): boolean {
  return (
    name === "browser_screenshot" ||
    name === "interaction__browser_screenshot" ||
    name === "browser_observe" ||
    name === "interaction__browser_observe" ||
    name === "browser_act" ||
    name === "interaction__browser_act"
  );
}

export function completedToolCallFromSdkEvent(event: unknown): {
  callId: string;
  resultItem: Record<string, unknown>;
} | null {
  if (!event || typeof event !== "object") return null;
  if ((event as { type?: unknown }).type !== "run_item_stream_event") return null;
  const item = (event as { item?: { type?: unknown; rawItem?: unknown; id?: unknown } }).item;
  if (!item || (item.type !== "tool_call_output_item" && item.type !== "tool_search_output_item")) {
    return null;
  }
  const raw =
    item.rawItem && typeof item.rawItem === "object" && !Array.isArray(item.rawItem)
      ? (item.rawItem as Record<string, unknown>)
      : {};
  const callId = toolCallIdFromSdkItem(raw) ?? item.id;
  if (typeof callId !== "string" || callId.length === 0) return null;
  return {
    callId,
    resultItem: normalizeProtocolJsonValue(raw, '$["item"]["rawItem"]'),
  };
}

/**
 * Budget/limit exhaustion detected between model calls. This is account
 * state, not an agent failure: the segment ends gracefully (session idles,
 * run state preserved) so a top-up or limit reset lets the same session
 * continue — a failed session would reject the user's next message. An
 * active goal pauses visibly (reason "limits") at the next continuation
 * evaluation without consuming continuation budget.
 */
