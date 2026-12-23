import { tryParseJson } from "../../lib/format";
import type { WorkerItem } from "../types";
import { asRecord } from "./values";

/* ----------------------------------------------------------------------------
   Timeline projection

   `buildTimeline` folds a session's raw event log (replayed + live, ordered by
   sequence) into renderable items: chat messages with accumulated streaming
   deltas, reasoning summaries, tool calls matched to their outputs, sandbox
   operations with command output, spawned-worker status (the manager's
   `session_create` / `session_queue_message` orchestration calls), goal
   markers, status changes, and turn failures.

   It is a pure function — same events in, same items out — so it can be
   memoized, unit-tested, and re-run incrementally as new events stream in.
   -------------------------------------------------------------------------- */

/** Tool leaves on the first-party Opengeni MCP server that operate on sessions. */
export const WORKER_SPAWN_TOOL = "session_create";

export const WORKER_MESSAGE_TOOL = "session_queue_message";

/** The same tool's earlier name, still in older sessions' history. */
export const RETIRED_WORKER_MESSAGE_TOOL = "session_send_message";

const WORKER_FAILURE_CODE_MAX_LENGTH = 128;

const WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES = 1_024;

export function workerCompletionPayload(value: unknown): {
  childSessionId: string;
  childStatus: string;
  goalStatus: string | null;
  goalText: string | null;
  evidence: string | null;
  pausedReason: string | null;
} | null {
  const payload = asRecord(value);
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof payload.childSessionId !== "string" ||
    !uuidPattern.test(payload.childSessionId) ||
    typeof payload.status !== "string" ||
    payload.status.trim() === ""
  ) {
    return null;
  }
  const goal = asRecord(payload.goal);
  return {
    childSessionId: payload.childSessionId,
    childStatus: payload.status,
    goalStatus: typeof goal.status === "string" ? goal.status : null,
    goalText: typeof goal.text === "string" ? goal.text : null,
    evidence: typeof goal.evidence === "string" ? goal.evidence : null,
    // Console pauses and several server paths put the human explanation on
    // `rationale`, not `pausedReason` — same fallback the goal pill uses, so a
    // paused worker card never shows "Worker paused" with the reason missing.
    pausedReason:
      typeof goal.pausedReason === "string"
        ? goal.pausedReason
        : typeof goal.rationale === "string"
          ? goal.rationale
          : null,
  };
}

/** The worker's initial/sent message from `session_create`/`session_queue_message` args. */
export function workerPrompt(args: unknown): string | null {
  const record = asRecord(typeof args === "string" ? tryParseJson(args) : args);
  for (const key of ["initialMessage", "message", "text", "prompt"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

const WORKER_TITLE_MAX_LENGTH = 120;

/** The optional `session_create` title, as one bounded display line. */
export function workerTitle(args: unknown): string | null {
  const record = asRecord(typeof args === "string" ? tryParseJson(args) : args);
  if (typeof record.title !== "string") return null;
  const title = record.title.replace(/\s+/g, " ").trim();
  if (!title) return null;
  return title.length > WORKER_TITLE_MAX_LENGTH
    ? `${title.slice(0, WORKER_TITLE_MAX_LENGTH - 1).trimEnd()}…`
    : title;
}

function boundedWorkerFailureMessage(value: string): string | null {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!normalized) return null;
  const encoded = new TextEncoder().encode(normalized);
  if (encoded.byteLength <= WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES) return normalized;
  let end = WORKER_FAILURE_MESSAGE_MAX_UTF8_BYTES;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(encoded.slice(0, end)).trim();
}

function boundedWorkerFailure(value: unknown): WorkerItem["failure"] {
  const record = asRecord(value);
  const code = typeof record.code === "string" ? record.code.trim() : "";
  const message =
    typeof record.message === "string" ? boundedWorkerFailureMessage(record.message) : null;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(code) || !message) return null;
  return { code: code.slice(0, WORKER_FAILURE_CODE_MAX_LENGTH), message };
}

/**
 * Extract the API's structured orchestration failure from raw objects, JSON
 * text, or retained MCP CallToolResult wrappers. Legacy flat strings remain
 * unprojected rather than being mistaken for the trusted diagnostic contract.
 */
export function workerFailure(value: unknown, depth = 0): WorkerItem["failure"] {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const parsed = tryParseJson(value);
    return parsed === value ? null : workerFailure(parsed, depth + 1);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const failure = workerFailure(entry, depth + 1);
      if (failure) return failure;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const direct = boundedWorkerFailure(record.error);
  if (direct) return direct;
  for (const key of ["structuredContent", "content", "result", "output"] as const) {
    if (!(key in record)) continue;
    const failure = workerFailure(record[key], depth + 1);
    if (failure) return failure;
  }
  if (record.type === "text" && typeof record.text === "string") {
    return workerFailure(record.text, depth + 1);
  }
  return null;
}

/**
 * Find a session id in orchestration tool arguments or output. Handles raw
 * objects, JSON strings, and MCP tool results (`{ content: [{ type: "text",
 * text: "{...}" }], structuredContent? }`).
 */
export function extractSessionRef(value: unknown, depth = 0): string | null {
  if (depth > 6 || value === null || value === undefined) {
    return null;
  }
  if (typeof value === "string") {
    return extractSessionRef(tryParseJson(value), depth + 1);
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = extractSessionRef(entry, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  const receiptResource = asRecord(record.resource);
  if (
    record.receiptVersion === "mcp-mutation-receipt.v1" &&
    receiptResource.type === "session" &&
    typeof receiptResource.id === "string" &&
    looksLikeId(receiptResource.id)
  ) {
    return receiptResource.id;
  }
  if (typeof record.sessionId === "string" && looksLikeId(record.sessionId)) {
    return record.sessionId;
  }
  if (
    typeof record.id === "string" &&
    looksLikeId(record.id) &&
    ("status" in record || "workspaceId" in record || "initialMessage" in record)
  ) {
    return record.id;
  }
  for (const key of ["structuredContent", "session", "result", "content"] as const) {
    if (key in record) {
      const found = extractSessionRef(record[key], depth + 1);
      if (found) {
        return found;
      }
    }
  }
  if (typeof record.text === "string") {
    return extractSessionRef(tryParseJson(record.text), depth + 1);
  }
  return null;
}

function looksLikeId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}
