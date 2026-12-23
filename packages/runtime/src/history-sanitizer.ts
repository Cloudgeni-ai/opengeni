/**
 * Read-path sanitizer for replayed conversation history (issue: orphaned
 * tool outputs brick a session).
 *
 * Conversation truth is persisted as a flat list of SDK history items in
 * `session_history_items` and replayed verbatim into the model on every turn.
 * The OpenAI Responses API rejects the whole request (HTTP 400) when that list
 * violates its tool-call pairing rules — most destructively:
 *
 *   `400 No tool call found for function call output with call_id <X>`
 *
 * when a `function_call_result` (a.k.a. function_call_output) has no matching
 * `function_call` earlier in the list. Because the corrupt item is replayed on
 * every subsequent turn, one orphaned output permanently bricks the session
 * across revival — it stays dead until the row is hand-deleted.
 *
 * This module is the reliability net: before history items are sent to the
 * model they pass through `sanitizeHistoryItemsForModel`, which removes any
 * item that would make the request invalid. It mirrors the SDK's own
 * `dropOrphanToolCalls` continuation logic (which only runs over the SDK's
 * in-memory `state.history`, not over rows we reload from the database) so a
 * reloaded history is shaped exactly like a freshly-generated one.
 *
 * It is a pure function over plain JSON item shapes (no SDK import, no I/O) so
 * it is cheap to unit-test exhaustively. It NEVER mutates its input items and
 * NEVER touches the stored rows — only the in-memory copy sent to the model is
 * filtered, keeping the persisted audit trail intact.
 */

import { SCREENSHOT_FAILURE_CARD_IMAGE_URL } from "./screenshot-error-card";
import { boundModelToolOutputItems } from "@opengeni/codex";
import {
  MODEL_ATTACHMENT_CATALOG_MARKER,
  MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD,
  MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD,
  MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD,
  MODEL_ATTACHMENT_REFS_FIELD,
  MODEL_TIMELINE_ANNOTATIONS_FIELD,
} from "@opengeni/contracts";
import { toolCallIdFromSdkItem } from "./tool-call-identity";

/** A history item is any JSON object; we only inspect a few discriminator fields. */
export type HistoryItem = Record<string, unknown>;

/**
 * @deprecated Model-visible history is append-only outside the explicit
 * durable compaction transition. This compatibility identity function performs
 * no elision and returns the exact input array with every item untouched and in
 * its original order.
 */
export function elideSupersededViewImagePairs<T extends HistoryItem>(items: readonly T[]): T[] {
  return items as T[];
}

/**
 * Tool-call item types and the result-item type that settles them. Kept in
 * sync with the SDK's `TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE`; `function_call` is
 * the one observed live, the rest are included so the same pairing logic holds
 * for every tool-call kind the SDK can emit.
 */
export const TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE: Record<string, string> = {
  function_call: "function_call_result",
  computer_call: "computer_call_result",
  shell_call: "shell_call_output",
  apply_patch_call: "apply_patch_call_output",
  // Progressive connector disclosure (codex tool_search): a replayed
  // `tool_search_call` must be settled by its `tool_search_output` exactly like a
  // function call — an unpaired one 400s the store:false replay. The SDK pairs
  // these OUTSIDE its own TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE (sessionPersistence's
  // hasToolSearchCallId), so we mirror the semantics here; the correlation id can
  // additionally ride providerData (see callIdOf).
  tool_search_call: "tool_search_output",
};

const RESULT_TYPE_BY_CALL_TYPE = TOOL_CALL_RESULT_TYPE_BY_CALL_TYPE;
const RESULT_TYPES = new Set(Object.values(RESULT_TYPE_BY_CALL_TYPE));

function itemType(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const type = (item as { type?: unknown }).type;
  return typeof type === "string" ? type : undefined;
}

/**
 * Correlation id for a tool call / result. The SDK's canonical history shape
 * uses camelCase `callId`; the raw Responses wire shape uses snake_case
 * `call_id`. Persisted rows are the SDK shape, but we accept either so a row
 * written by any code path (or hand-repaired) still correlates.
 */
const callIdOf = toolCallIdFromSdkItem;

/**
 * Sanitize a replayed history item list into a sequence the Responses API
 * accepts. Pure: returns a new array of the same item references in order,
 * with invalid items omitted. Valid histories come back byte-identical
 * (same references, same order).
 *
 * Rules, each motivated by a concrete 400 the API raises:
 *
 *  1. Drop every tool-call RESULT whose matching tool CALL does not appear
 *     earlier in the list. This is the session-bricking orphan: a
 *     `function_call_result` with no preceding `function_call` of the same
 *     `call_id`. ("No tool call found for function call output…")
 *
 *  2. Drop every tool CALL that has no matching RESULT anywhere after it.
 *     The Responses API requires each tool call to be settled by its output
 *     before the conversation can continue; a dangling call left in replayed
 *     history 400s with "No tool output found for function call…". Dropping
 *     the dangling call (rather than synthesizing a fake output) is what the
 *     SDK itself does for in-memory continuation, so a reloaded history is
 *     shaped identically. The matching result, if it later exists, is kept;
 *     only genuinely unpaired calls are removed.
 *
 *  3. Drop any `reasoning` item that immediately precedes (across a run of
 *     reasoning items) a dropped tool call. The Responses API ties an
 *     encrypted reasoning item to the tool call it produced; a reasoning item
 *     orphaned by rule 2 trips "Item 'rs_…' of type 'reasoning' was provided
 *     without its required following item". Mirrors the SDK's
 *     `dropReasoningItemsPrecedingDroppedCalls`.
 *
 *  4. Keep only the first call/result pair for one `(result type, call_id)`.
 *     A legacy recovery path could append a second synthetic pair after the
 *     original native tool-search pair because its id lived only in
 *     `providerData`. Responses treats the repeated call identity as invalid
 *     even when both copies have outputs, so the later call and result must be
 *     omitted from the request-local replay view.
 *
 * A `call_id` is paired only when BOTH a call and a result of the matching
 * types exist with that id, the call appearing before the result. Calls and
 * results that satisfy that survive untouched.
 */
/**
 * One unpaired tool call plus the reasoning items sanitizer rule 3 would drop
 * with it. Persist these as the requires_action open suffix, never as model
 * history, until a result can pair them.
 */
export type OpenSuffixMember<T extends HistoryItem = HistoryItem> = {
  callId: string;
  callType: string;
  callItem: T;
  reasoningItems: T[];
};

function analyzeHistoryProtocolItems<T extends HistoryItem>(
  items: readonly T[],
): {
  dropped: Set<number>;
  danglingCallIndices: Set<number>;
} {
  // Pre-scan: for every (call-type, call_id) record the index of a RESULT that
  // appears strictly after the call. A call is valid only when such a result
  // exists; a result is valid only when its call appears strictly before it.
  // We resolve pairs in order so ordering is enforced both ways (a result that
  // precedes its call is an orphan, and a call whose only result precedes it is
  // dangling).
  const dropped = new Set<number>();
  const danglingCallIndices = new Set<number>();

  // For each result type, retain the first call index for a call id. Provider
  // call identities are single-use: a later call with the same identity is a
  // legacy duplicate, not another independently pairable call.
  const openCallIndicesByResultType = new Map<string, Map<string, number>>();
  const seenCallIdsByResultType = new Map<string, Set<string>>();
  const duplicateOpenCountsByResultType = new Map<string, Map<string, number>>();

  items.forEach((item, index) => {
    const type = itemType(item);
    const callId = callIdOf(item);
    if (!type || !callId) {
      return;
    }
    const callResultType = RESULT_TYPE_BY_CALL_TYPE[type];
    if (callResultType) {
      const seen = seenCallIdsByResultType.get(callResultType) ?? new Set<string>();
      seenCallIdsByResultType.set(callResultType, seen);
      if (seen.has(callId)) {
        dropped.add(index);
        const duplicateOpen =
          duplicateOpenCountsByResultType.get(callResultType) ?? new Map<string, number>();
        duplicateOpen.set(callId, (duplicateOpen.get(callId) ?? 0) + 1);
        duplicateOpenCountsByResultType.set(callResultType, duplicateOpen);
        return;
      }
      seen.add(callId);
      const open = openCallIndicesByResultType.get(callResultType) ?? new Map<string, number>();
      open.set(callId, index);
      openCallIndicesByResultType.set(callResultType, open);
      return;
    }
    if (RESULT_TYPES.has(type)) {
      const open = openCallIndicesByResultType.get(type);
      if (open && open.has(callId)) {
        // Settles a call we have already seen — keep both, close the call.
        open.delete(callId);
        return;
      }
      const duplicateOpen = duplicateOpenCountsByResultType.get(type);
      const duplicateCount = duplicateOpen?.get(callId) ?? 0;
      if (duplicateCount > 0) {
        // This result belongs to a later call that reused an already-seen id.
        // Drop both halves of that duplicate pair while preserving the first.
        dropped.add(index);
        if (duplicateCount === 1) {
          duplicateOpen!.delete(callId);
        } else {
          duplicateOpen!.set(callId, duplicateCount - 1);
        }
      } else {
        // Rule 1: result whose call is absent or appears later — the orphan.
        dropped.add(index);
      }
    }
  });

  // Rule 2: any first-seen call still open after the full scan has no result
  // after it — a dangling call the API rejects.
  for (const open of openCallIndicesByResultType.values()) {
    for (const index of open.values()) {
      dropped.add(index);
      danglingCallIndices.add(index);
    }
  }

  if (dropped.size > 0) {
    // Rule 3: drop reasoning items stranded by a dropped tool call. A reasoning
    // item is stranded when the next non-reasoning item after it is dropped.
    // Walk backwards so each reasoning run shares its next non-reasoning
    // item's decision instead of searching through the same run repeatedly.
    let nextNonReasoningDropped = false;
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (itemType(items[index]) === "reasoning") {
        if (nextNonReasoningDropped) dropped.add(index);
      } else {
        nextNonReasoningDropped = dropped.has(index);
      }
    }
  }
  return { dropped, danglingCallIndices };
}

function unpairedHistoryItemIndices<T extends HistoryItem>(items: readonly T[]): Set<number> {
  return analyzeHistoryProtocolItems(items).dropped;
}

/**
 * Keep unpaired calls and their tied reasoning out of model-facing history.
 * Persist them as the requires_action open suffix instead.
 */
export function extractOpenSuffixMembers<T extends HistoryItem>(
  items: readonly T[],
): Array<OpenSuffixMember<T>> {
  if (items.length === 0) {
    return [];
  }
  const { dropped, danglingCallIndices } = analyzeHistoryProtocolItems(items);
  if (dropped.size === 0) {
    return [];
  }
  const members: Array<OpenSuffixMember<T>> = [];
  for (let index = 0; index < items.length; index += 1) {
    if (!danglingCallIndices.has(index)) {
      continue;
    }
    const item = items[index];
    if (!item) {
      continue;
    }
    const type = itemType(item);
    const callId = callIdOf(item);
    if (!type || !callId || !RESULT_TYPE_BY_CALL_TYPE[type]) {
      continue;
    }
    const reasoningItems: T[] = [];
    for (let previous = index - 1; previous >= 0; previous -= 1) {
      if (!dropped.has(previous) || itemType(items[previous]) !== "reasoning") {
        break;
      }
      reasoningItems.unshift(items[previous]!);
    }
    members.push({
      callId,
      callType: type,
      callItem: item,
      reasoningItems,
    });
  }
  return members;
}

export function repairHistoryProtocolItems<T extends HistoryItem>(items: readonly T[]): T[] {
  if (items.length === 0) {
    return [];
  }

  const dropped = unpairedHistoryItemIndices(items);

  const paired =
    dropped.size === 0 ? (items as T[]) : items.filter((_item, index) => !dropped.has(index));
  let projected: T[] | null = null;
  for (const [index, item] of paired.entries()) {
    const next = stripInternalModelMetadata(item);
    if (next !== item && projected === null) projected = paired.slice(0, index);
    projected?.push(next);
  }
  return projected ?? paired;
}

/**
 * Canonical model-wire boundary: protocol repair plus the configured tool
 * output bound. Keeping these operations separately callable prevents a later
 * modality projection from accidentally applying the default output limit a
 * second time.
 *
 * The bound is the model's own limit (`modelToolOutputTruncationTokens`) and
 * has no default: an output is stored at the limit of the model that read it,
 * so replaying it at any smaller limit cuts it a second time and changes what
 * an earlier request already sent.
 */
export function sanitizeHistoryItemsForModel<T extends HistoryItem>(
  items: readonly T[],
  toolOutputTruncationTokens: number,
): T[] {
  return boundModelToolOutputItems(repairHistoryProtocolItems(items), toolOutputTruncationTokens);
}

/**
 * Internal marker stamping machine-generated resume/continuation messages
 * (turn-resumed notices, goal continuations) so compaction housekeeping can
 * recognize them in STORED history. Lives here (not context-compaction, which
 * imports from this module) so the wire sanitizer below can strip it without
 * an import cycle; context-compaction re-exports it.
 */
export const INTERNAL_RESUME_MESSAGE_MARKER = "opengeni_internal_resume";

/**
 * Durable field on a reply copy that compaction retained after a request:
 * the turn that originally gave the reply. The copy's row is stored without a
 * turn id, so turn-keyed readers (a message fork's reply boundary) only ever
 * see the original reply row, while a later compaction can still pair the copy
 * with its request. Stripped at the model wire like the other Opengeni fields.
 */
export const RETAINED_REPLY_TURN_FIELD = "opengeni_retained_reply_turn";

/**
 * Transient field on a copy of a user message with attachments: its history
 * row, so each sent copy of a message keeps its own decision about pasted
 * text when compaction measures single messages or a prefix. Set only on
 * projection copies, never stored. Stripped at the model wire like the other
 * Opengeni fields.
 */
export const MODEL_ATTACHMENT_OCCURRENCE_FIELD = "opengeni_attachment_occurrence";

/** Remove Opengeni-only durable fields before an SDK/provider sees the item. */
export function stripInternalModelMetadata<T extends HistoryItem>(item: T): T {
  const withoutResume = stripInternalResumeMarker(item);
  if (
    !(MODEL_ATTACHMENT_CATALOG_MARKER in withoutResume) &&
    !(MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD in withoutResume) &&
    !(MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD in withoutResume) &&
    !(MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD in withoutResume) &&
    !(MODEL_ATTACHMENT_REFS_FIELD in withoutResume) &&
    !(MODEL_TIMELINE_ANNOTATIONS_FIELD in withoutResume) &&
    !(RETAINED_REPLY_TURN_FIELD in withoutResume) &&
    !(MODEL_ATTACHMENT_OCCURRENCE_FIELD in withoutResume)
  ) {
    return withoutResume;
  }
  const clone = { ...withoutResume } as Record<string, unknown>;
  delete clone[MODEL_ATTACHMENT_CATALOG_MARKER];
  delete clone[MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD];
  delete clone[MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD];
  delete clone[MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD];
  delete clone[MODEL_ATTACHMENT_REFS_FIELD];
  delete clone[MODEL_TIMELINE_ANNOTATIONS_FIELD];
  delete clone[RETAINED_REPLY_TURN_FIELD];
  delete clone[MODEL_ATTACHMENT_OCCURRENCE_FIELD];
  return clone as T;
}

/**
 * Remove the {@link INTERNAL_RESUME_MESSAGE_MARKER} providerData key from a
 * single item before it reaches ANY model wire. Pure + non-mutating; returns
 * the SAME reference when there is nothing to strip (keeping the common path
 * byte-identical).
 *
 * WHY. The @openai/agents SDK serializes providerData keys verbatim into the
 * request item, and strict Responses backends reject unknown per-item fields —
 * observed in production as `400 Unknown parameter:
 * 'input[N].opengeni_internal_resume'`, which deterministically failed every
 * turn whose replayed history contained a marked resume message (the marker is
 * durable in conversation truth, so retries could never succeed). Detection
 * (isInternalResumeMessage) reads STORED items and also keeps a text-prefix
 * fallback, so stripping at the wire degrades housekeeping gracefully and
 * never the turn.
 */
export function stripInternalResumeMarker<T extends HistoryItem>(item: T): T {
  const providerData = (item as Record<string, unknown>).providerData;
  if (
    !providerData ||
    typeof providerData !== "object" ||
    !(INTERNAL_RESUME_MESSAGE_MARKER in (providerData as Record<string, unknown>))
  ) {
    return item;
  }
  const { [INTERNAL_RESUME_MESSAGE_MARKER]: _dropped, ...rest } = providerData as Record<
    string,
    unknown
  >;
  const next: Record<string, unknown> = { ...(item as Record<string, unknown>) };
  if (Object.keys(rest).length > 0) {
    next.providerData = rest;
  } else {
    delete next.providerData;
  }
  return next as T;
}

/**
 * Build a one-attempt recovery view of a serialized RunState after the provider
 * explicitly rejected an opaque artifact. The durable RunState string is never
 * rewritten. Reasoning provider identity is removed and opaque remote compaction
 * entries are omitted only from this retry view. Messages and all tool records,
 * including tool_search, remain exactly as stored.
 *
 * A parse failure or no-op returns the original string by reference. The walk is
 * deliberately limited to the SDK's known RunState item locations rather than a
 * generic recursive rewrite.
 */
export function projectRejectedReasoningArtifact<T extends Record<string, unknown>>(item: T): T {
  if (item.type !== "reasoning") return item;

  let changed = false;
  const projected: Record<string, unknown> = { ...item };
  if ("id" in projected) {
    delete projected.id;
    changed = true;
  }
  if ("encrypted_content" in projected) {
    delete projected.encrypted_content;
    changed = true;
  }
  if ("encryptedContent" in projected) {
    delete projected.encryptedContent;
    changed = true;
  }
  const providerData = item.providerData;
  if (providerData && typeof providerData === "object") {
    const provider = { ...(providerData as Record<string, unknown>) };
    if ("encryptedContent" in provider) {
      delete provider.encryptedContent;
      changed = true;
    }
    if ("encrypted_content" in provider) {
      delete provider.encrypted_content;
      changed = true;
    }
    if (Object.keys(provider).length > 0) {
      projected.providerData = provider;
    } else {
      delete projected.providerData;
    }
  }
  return (changed ? projected : item) as T;
}

export function projectRejectedProviderArtifactsFromSerializedRunState(serialized: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    // Not JSON (e.g. a cleared-state sentinel handled elsewhere): forward as-is.
    return serialized;
  }
  if (!parsed || typeof parsed !== "object") {
    return serialized;
  }
  let changed = false;
  const scrubItemArray = (arr: unknown): void => {
    if (Array.isArray(arr)) {
      for (let index = arr.length - 1; index >= 0; index -= 1) {
        const item = arr[index];
        if (
          item &&
          typeof item === "object" &&
          (item as Record<string, unknown>).type === "compaction" &&
          hasOpaqueProviderArtifact(item)
        ) {
          arr.splice(index, 1);
          changed = true;
        } else {
          const projected =
            item && typeof item === "object"
              ? projectRejectedReasoningArtifact(item as Record<string, unknown>)
              : item;
          if (projected !== item) {
            arr[index] = projected;
            changed = true;
          }
        }
      }
    }
  };
  const root = parsed as Record<string, unknown>;
  // 1. originalInput is either a string (no items) or an array of protocol items.
  scrubItemArray(root.originalInput);
  // 2. generatedItems are SDK run-item wrappers; a `reasoning_item` carries the
  //    protocol reasoning shape under `rawItem`.
  if (Array.isArray(root.generatedItems)) {
    for (let index = root.generatedItems.length - 1; index >= 0; index -= 1) {
      const wrapper = root.generatedItems[index];
      if (
        wrapper &&
        typeof wrapper === "object" &&
        "rawItem" in (wrapper as Record<string, unknown>)
      ) {
        const rawItem = (wrapper as Record<string, unknown>).rawItem;
        if (
          rawItem &&
          typeof rawItem === "object" &&
          (rawItem as Record<string, unknown>).type === "compaction" &&
          hasOpaqueProviderArtifact(rawItem)
        ) {
          root.generatedItems.splice(index, 1);
          changed = true;
        } else if (rawItem && typeof rawItem === "object") {
          const projected = projectRejectedReasoningArtifact(rawItem as Record<string, unknown>);
          if (projected !== rawItem) {
            (wrapper as Record<string, unknown>).rawItem = projected;
            changed = true;
          }
        }
      }
    }
  }
  // 3. modelResponses[].output and lastModelResponse.output hold protocol items.
  const scrubResponseOutput = (response: unknown): void => {
    if (response && typeof response === "object") {
      scrubItemArray((response as Record<string, unknown>).output);
    }
  };
  if (Array.isArray(root.modelResponses)) {
    for (const response of root.modelResponses) {
      scrubResponseOutput(response);
    }
  }
  scrubResponseOutput(root.lastModelResponse);
  if (!changed) {
    return serialized;
  }
  return JSON.stringify(parsed);
}

export function hasOpaqueProviderArtifact(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  if (record.type !== "reasoning" && record.type !== "compaction") return false;
  if (typeof record.encrypted_content === "string" && record.encrypted_content.length > 0) {
    return true;
  }
  const providerData =
    record.providerData && typeof record.providerData === "object"
      ? (record.providerData as Record<string, unknown>)
      : null;
  return Boolean(
    providerData &&
    ((typeof providerData.encrypted_content === "string" &&
      providerData.encrypted_content.length > 0) ||
      (typeof providerData.encryptedContent === "string" &&
        providerData.encryptedContent.length > 0)),
  );
}

export function serializedRunStateHasOpaqueProviderArtifact(serialized: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const root = parsed as Record<string, unknown>;
  const itemArrayHasOpaque = (value: unknown): boolean =>
    Array.isArray(value) && value.some(hasOpaqueProviderArtifact);
  if (itemArrayHasOpaque(root.originalInput)) return true;
  if (
    Array.isArray(root.generatedItems) &&
    root.generatedItems.some(
      (wrapper) =>
        wrapper !== null &&
        typeof wrapper === "object" &&
        hasOpaqueProviderArtifact((wrapper as Record<string, unknown>).rawItem),
    )
  ) {
    return true;
  }
  if (
    Array.isArray(root.modelResponses) &&
    root.modelResponses.some(
      (response) =>
        response !== null &&
        typeof response === "object" &&
        itemArrayHasOpaque((response as Record<string, unknown>).output),
    )
  ) {
    return true;
  }
  return Boolean(
    root.lastModelResponse &&
    typeof root.lastModelResponse === "object" &&
    itemArrayHasOpaque((root.lastModelResponse as Record<string, unknown>).output),
  );
}

/**
 * Normalize `computer_call` items so each carries EXACTLY ONE of the two
 * mutually-exclusive action fields the provider accepts.
 *
 * The OpenAI Agents SDK 0.14.3 `computer_call` schema (protocol.mjs) carries
 * BOTH the legacy singular `action` and the GA batched `actions`, each
 * `.optional()`, and only requires "at least one" (its superRefine errors only
 * when both are absent). The Azure computer-use endpoint is stricter: it
 * requires EXACTLY one and rejects the whole request with
 *
 *   `400 Computer call input must include exactly one of `action` or `actions`.`
 *
 * when an emitted `computer_call` carries both (observed live: a screenshot
 * call carrying `action:{type:"screenshot"}` AND `actions:[{type:"screenshot"}]`).
 *
 * Which singular do we keep? LIVE-PROVEN against the deployed Azure deployment
 * (gpt-5.6-sol-2026-04-24): for gpt-5.6-sol the SDK serializes the GA computer tool as
 * `{type:"computer"}` (not the legacy `computer_use_preview`), and that GA tool
 * accepts ONLY the batched plural `actions`. Probing all three shapes:
 *   - `action`-only  -> 400 "exactly one of action or actions" (STILL rejected)
 *   - `actions`-only -> passes the action/actions structural validation
 *   - both           -> 400 "exactly one …"
 * The "exactly one" wording is misleading: only the `actions`-only form is
 * accepted by the GA tool. So when both are present we KEEP `actions` (the GA
 * batched plural) and DROP `action`. Calls that already carry exactly one field
 * — or the legacy `action`-only form — pass through untouched (this transform's
 * sole job is to resolve the both-present conflict, not to rewrite singulars).
 *
 * Pure and non-mutating: only the conflicting item(s) are cloned; every other
 * item passes through by reference (byte-identical). Unlike
 * {@link sanitizeHistoryItemsForModel} (which only *filters* items), this is a
 * read-path *transform* of a single item's shape.
 */
export function normalizeComputerCallActions<T extends HistoryItem>(items: readonly T[]): T[] {
  let changed = false;
  const out = items.map((item) => {
    const normalized = normalizeComputerCallAction(item);
    changed ||= normalized !== item;
    return normalized;
  });
  return changed ? out : (items as T[]);
}

/** Per-item form used by the run-local memoized wire projector. */
export function normalizeComputerCallAction<T extends HistoryItem>(item: T): T {
  if (itemType(item) !== "computer_call") return item;
  const record = item as Record<string, unknown>;
  const hasAction = record.action !== undefined && record.action !== null;
  const hasActions = Array.isArray(record.actions) && (record.actions as unknown[]).length > 0;
  if (!hasAction || !hasActions) return item;
  const { action: _droppedAction, ...rest } = record;
  return rest as T;
}

/**
 * Rewrite EVERY `computer_call` item in a serialized Responses request body to
 * the ACTIONS-ONLY shape the GA Azure computer tool accepts, mutating the parsed
 * JSON object in place and returning whether anything changed.
 *
 * WHY THIS LIVES AT THE WIRE LEVEL (not the input-item filter). The input-item
 * normalizer above ({@link normalizeComputerCallActions}, wired as a
 * callModelInputFilter) runs BEFORE the SDK's responses converter
 * (`convertAgentItemToResponsesInput`). That converter then re-derives the wire
 * payload from the item: when `actions` is present it emits BOTH
 * `{action: ..., actions: [...]}`, and when only `action` is present it emits
 * `action`-only. It can NEVER emit actions-only. Probed live against the
 * deployed Azure gpt-5.6-sol-2026-04-24 GA computer tool (`{type:"computer"}`):
 *   - `action`-only  -> 400 "Computer call input must include exactly one of
 *                       `action` or `actions`." (rejected)
 *   - both           -> 400 same message (rejected)
 *   - `actions`-only -> passes the action/actions structural validation
 * So neither the input-filter nor the converter can produce an accepted body.
 * The ONLY seam that sees — and can rewrite — the final serialized JSON is a
 * custom `fetch` on the OpenAI client (it runs after the converter and after
 * `responses.create` serialization). This function is that rewriter's core.
 *
 * It collapses each computer_call to actions-only: it prefers an existing
 * non-empty `actions` array, else wraps the singular `action` into
 * `actions:[action]`, then deletes `action`. A computer_call with neither field
 * is left untouched (nothing to derive; let the provider report it).
 *
 * Mutates `body` in place (the caller has already JSON.parsed a private copy of
 * the request body). Returns `true` iff at least one computer_call was changed.
 */
export function rewriteComputerCallsToActionsOnly(body: unknown): boolean {
  if (!body || typeof body !== "object") {
    return false;
  }
  const input = (body as Record<string, unknown>).input;
  if (!Array.isArray(input)) {
    return false;
  }
  let changed = false;
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type !== "computer_call") {
      continue;
    }
    const existingActions =
      Array.isArray(record.actions) && (record.actions as unknown[]).length > 0
        ? (record.actions as unknown[])
        : undefined;
    const actions =
      existingActions ??
      (record.action !== undefined && record.action !== null ? [record.action] : undefined);
    if (actions === undefined) {
      // Neither action nor actions present: nothing to normalize.
      continue;
    }
    const hadAction = "action" in record;
    const actionsAlreadyExact = existingActions !== undefined && !hadAction;
    if (actionsAlreadyExact) {
      // Already actions-only with a non-empty array — leave byte-identical.
      continue;
    }
    delete record.action;
    record.actions = actions;
    changed = true;
  }
  return changed;
}

/**
 * Backstop for the empty `computer_call_output` image_url: walk the `input` array of
 * a serialized Responses request body and replace any `computer_call_output` item
 * whose `output.image_url` is empty/missing with a LEGIBLE "screen capture failed"
 * error card ({@link SCREENSHOT_FAILURE_CARD_IMAGE_URL}).
 *
 * WHY A CARD, NOT A BLANK. An empty `image_url` reaches this seam ONLY when the
 * computer op genuinely FAILED to produce a screen: agents-core's `toolExecution.mjs`
 * catch sets `output = ''` when the action OR the follow-up `computer.screenshot()`
 * throws, building `{type:"computer_call_output",output:{type:"computer_screenshot",
 * image_url:""}}`. Azure then rejects the whole request with
 * `400 Invalid 'input[N].output.image_url'`. The previous fix substituted a 1×1
 * TRANSPARENT placeholder to dodge the 400 — but that reaches the model as a
 * plausible BLANK DESKTOP it confidently reports ("the screen appears blank/empty"),
 * turning a hard capture FAILURE into a silent, wrong observation. That is the worst
 * failure mode for computer use, and it is exactly what the 0.1.3 TCC-denied incident
 * produced. Substituting a legible error card instead makes the failure REACH THE
 * MODEL as an error (the only channel the hosted `computer_use_preview` protocol has
 * is the image), so the model stops and tells the user rather than hallucinating.
 *
 * WHY THIS IS SAFE (empty = failure, never an intentional blank). Post-af289e3 the
 * intentional-blank cases carry a NON-empty data URI already: agents-core's
 * tool-approval-rejection screenshot is its own non-empty 1×1 placeholder, and the
 * The retired desktop adapter's action-timeout path returned a real screenshot rather than an
 * empty output. So an EMPTY image_url at this seam is unambiguously a capture/interact
 * FAILURE — the error card is the correct substitution for every empty case, and this
 * function never touches a non-empty (real screenshot OR intentional blank) output.
 *
 * The failure REASON (permission denied / null image / timeout / display down) is not
 * on the card; legacy producers logged it worker-side before the adapter was retired.
 *
 * Mutates `body` in place (the caller has already JSON.parsed a private copy).
 * Returns `true` iff at least one image_url was replaced.
 */
export function rewriteEmptyComputerCallOutputImageUrls(body: unknown): boolean {
  if (!body || typeof body !== "object") {
    return false;
  }
  const input = (body as Record<string, unknown>).input;
  if (!Array.isArray(input)) {
    return false;
  }
  let changed = false;
  for (const item of input) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (record.type !== "computer_call_output") {
      continue;
    }
    const output = record.output;
    if (!output || typeof output !== "object") {
      continue;
    }
    const out = output as Record<string, unknown>;
    const imageUrl = out.image_url;
    // Replace the image_url when it is not a non-empty string (covers: "", null,
    // undefined, missing) — an empty output is always a genuine capture failure, so
    // it becomes the legible error card, never a silent blank.
    if (typeof imageUrl !== "string" || imageUrl.length === 0) {
      out.image_url = SCREENSHOT_FAILURE_CARD_IMAGE_URL;
      changed = true;
    }
  }
  return changed;
}

/**
 * Wrap a `fetch` so every outbound OpenAI Responses request body that contains a
 * `computer_call` is rewritten to the ACTIONS-ONLY shape (see
 * {@link rewriteComputerCallsToActionsOnly}) before it reaches the network, AND
 * any `computer_call_output` item with an empty/missing `output.image_url` is
 * patched with the 1×1 transparent PNG placeholder (see
 * {@link rewriteEmptyComputerCallOutputImageUrls}).
 *
 * Installed as the `fetch:` option on the Azure OpenAI client, this is the
 * lowest reachable seam — below the agents-core input filter and below the SDK's
 * responses converter — so it neutralizes the converter's both-fields synthesis
 * regardless of what the input item carried, and backstops the action-timeout
 * empty image_url regardless of how it was produced.
 *
 * Surgical and cheap: it only parses the body when it is a string that contains
 * the prefix `"computer_call` (matching both `"computer_call"` action items and
 * `"computer_call_output"` result items). Every other request — non-computer-use
 * turns, streaming SSE responses, non-string bodies — forwards untouched, the
 * SAME `init` reference, so streaming and other providers are unaffected. A JSON
 * parse failure or a no-op rewrite also forwards the original `init` unchanged.
 *
 * Typed structurally (the `(input, init) => Promise<Response>` call signature)
 * rather than as the DOM `typeof fetch` so it omits the `preconnect` static the
 * global type carries; this matches the OpenAI SDK's `Fetch` option, which only
 * needs the call signature. The wiring site passes it as the client `fetch:`.
 */
type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>;

export function computerCallNormalizingFetch(base: FetchLike): FetchLike {
  return (input, init) => {
    // Match any request that mentions either `computer_call` (the action call) or
    // `computer_call_output` (the output/result item). Both strings begin with
    // `"computer_call` so a single prefix-substring check covers both.
    if (init && typeof init.body === "string" && init.body.includes('"computer_call')) {
      try {
        const parsed = JSON.parse(init.body) as unknown;
        const changed1 = rewriteComputerCallsToActionsOnly(parsed);
        const changed2 = rewriteEmptyComputerCallOutputImageUrls(parsed);
        if (changed1 || changed2) {
          return base(input, { ...init, body: JSON.stringify(parsed) });
        }
      } catch {
        // Non-JSON or parse failure: forward the request unchanged.
      }
    }
    return base(input, init);
  };
}
