import {
  CODEX_REALTIME_V3_PENDING_MAX_ENTRIES,
  type CodexRealtimeV3TranscriptEntry,
} from "../codex-realtime-v3";
import type { SessionRealtimeInboundEntry, SessionRealtimeModel } from "../types";
import type { CreateCodexRealtimeControllerOptions } from "./types";
import { recordOrNull, nonEmptyTextOrNull } from "@opengeni/contracts/values";

export const OWNER_RECORD_VERSION = 1;

export const OWNER_DELEGATION_REPLAY_VERSION = 1;

export const OWNER_DELEGATION_REPLAY_MAX_CALLS = 4_096;

export const OWNER_DELEGATION_REPLAY_MAX_BYTES = 4 * 1024 * 1024;

const SESSION_REALTIME_INBOUND_ENTRY_KEYS = new Set([
  "operationId",
  "kind",
  "role",
  "providerEventId",
  "delegationItemId",
  "text",
  "payload",
  "modelContext",
]);

const SESSION_REALTIME_INBOUND_KINDS = new Set([
  "user_transcript",
  "assistant_transcript",
  "delegation_call",
  "interruption",
  "error",
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type CodexRealtimeOwnerStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Canonical browser-owner storage namespace for a public realtime model. */
export function sessionRealtimeOwnerStorageNamespace(model: SessionRealtimeModel): string {
  if (model === "opengeni-azure/gpt-live-1") return "azure-live-owner";
  if (model.startsWith("opengeni-openai/") || model.startsWith("workspace-openai/")) {
    return "gpt-live-owner";
  }
  if (model === "gpt-live-1-boulder-alpha") return "codex-realtime-owner";
  if (model === "supergrok/grok-voice-think-fast-2.0") return "xai-realtime-owner";
  return "gateway-realtime-owner";
}

/** Canonical browser-owner storage key shared by the SDK controller and React facade. */
export function sessionRealtimeOwnerStorageKey(
  workspaceId: string,
  sessionId: string,
  model: SessionRealtimeModel,
): string {
  return ownerStorageKey(workspaceId, sessionId, sessionRealtimeOwnerStorageNamespace(model));
}

/**
 * Preserve the existing pre-controller owner-presence projection used by the
 * lazy React control. The controller remains the sole authority that validates
 * or removes malformed records once it is constructed.
 */
export function hasStoredSessionRealtimeOwnerProof(input: {
  workspaceId: string;
  sessionId: string;
  model: SessionRealtimeModel;
  storage?: CodexRealtimeOwnerStorage | undefined;
}): boolean {
  const storage = input.storage ?? defaultStorage();
  if (!storage) return false;
  try {
    return (
      storage.getItem(
        sessionRealtimeOwnerStorageKey(input.workspaceId, input.sessionId, input.model),
      ) !== null
    );
  } catch {
    return false;
  }
}

export type OwnerRecord = {
  version: typeof OWNER_RECORD_VERSION;
  workspaceId: string;
  sessionId: string;
  operationId: string;
  browserInstanceId: string;
  ownerKey: string;
  delegationReplay?: OwnerDelegationReplay | undefined;
  /** What was said since the last delegation, so a reload keeps it for the next one. */
  undelegatedTranscript?: CodexRealtimeV3TranscriptEntry[] | undefined;
};

export type OwnerDelegationReplay = {
  version: typeof OWNER_DELEGATION_REPLAY_VERSION;
  acceptedDelegationItemIds: string[];
  pendingDelegations: SessionRealtimeInboundEntry[];
};

export function ownerStorageKey(
  workspaceId: string,
  sessionId: string,
  namespace = "codex-realtime-owner",
): string {
  return `opengeni:${namespace}:${workspaceId}:${sessionId}`;
}

export function readOwnerRecord(
  storage: CodexRealtimeOwnerStorage | undefined,
  key: string,
  scope: Pick<CreateCodexRealtimeControllerOptions, "workspaceId" | "sessionId">,
): OwnerRecord | null {
  const raw = storage?.getItem(key);
  if (!raw) return null;
  if (new TextEncoder().encode(raw).byteLength > OWNER_DELEGATION_REPLAY_MAX_BYTES) {
    storage?.removeItem(key);
    return null;
  }
  try {
    const parsed = recordOrNull(JSON.parse(raw));
    const delegationReplay = readOwnerDelegationReplay(parsed?.delegationReplay);
    if (
      parsed?.version !== OWNER_RECORD_VERSION ||
      parsed.workspaceId !== scope.workspaceId ||
      parsed.sessionId !== scope.sessionId ||
      !nonEmptyTextOrNull(parsed.operationId) ||
      !nonEmptyTextOrNull(parsed.browserInstanceId) ||
      !nonEmptyTextOrNull(parsed.ownerKey) ||
      String(parsed.ownerKey).length < 32 ||
      delegationReplay === null
    ) {
      storage?.removeItem(key);
      return null;
    }
    const undelegatedTranscript = readUndelegatedTranscript(parsed.undelegatedTranscript);
    return {
      ...(parsed as Omit<OwnerRecord, "delegationReplay" | "undelegatedTranscript">),
      ...(delegationReplay ? { delegationReplay } : {}),
      ...(undelegatedTranscript ? { undelegatedTranscript } : {}),
    };
  } catch {
    storage?.removeItem(key);
    return null;
  }
}

/** A malformed transcript is dropped; it never invalidates the owner. */
function readUndelegatedTranscript(value: unknown): CodexRealtimeV3TranscriptEntry[] | undefined {
  if (!Array.isArray(value) || value.length > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES)
    return undefined;
  const entries: CodexRealtimeV3TranscriptEntry[] = [];
  for (const candidate of value) {
    const record = recordOrNull(candidate);
    if (
      !record ||
      (record.role !== "user" && record.role !== "assistant") ||
      typeof record.text !== "string" ||
      record.text.length > 65_536 ||
      typeof record.turnId !== "string" ||
      record.turnId.length < 1 ||
      record.turnId.length > 1_024
    ) {
      return undefined;
    }
    entries.push({ role: record.role, text: record.text, turnId: record.turnId });
  }
  return entries;
}

function readOwnerDelegationReplay(value: unknown): OwnerDelegationReplay | undefined | null {
  if (value === undefined) return undefined;
  const record = recordOrNull(value);
  if (
    record?.version !== OWNER_DELEGATION_REPLAY_VERSION ||
    !Array.isArray(record.acceptedDelegationItemIds) ||
    !Array.isArray(record.pendingDelegations) ||
    record.acceptedDelegationItemIds.length + record.pendingDelegations.length >
      OWNER_DELEGATION_REPLAY_MAX_CALLS ||
    record.pendingDelegations.length > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES
  ) {
    return null;
  }
  const acceptedDelegationItemIds: string[] = [];
  const accepted = new Set<string>();
  for (const candidate of record.acceptedDelegationItemIds) {
    if (typeof candidate !== "string" || candidate.length < 1 || candidate.length > 1_024) {
      return null;
    }
    if (!accepted.has(candidate)) {
      accepted.add(candidate);
      acceptedDelegationItemIds.push(candidate);
    }
  }
  const pendingDelegations: SessionRealtimeInboundEntry[] = [];
  const pendingIds = new Set<string>();
  for (const candidate of record.pendingDelegations) {
    const parsed = readSessionRealtimeInboundEntry(candidate);
    if (
      !parsed ||
      parsed.kind !== "delegation_call" ||
      !parsed.delegationItemId ||
      accepted.has(parsed.delegationItemId) ||
      pendingIds.has(parsed.delegationItemId)
    ) {
      return null;
    }
    pendingIds.add(parsed.delegationItemId);
    pendingDelegations.push(parsed);
  }
  const replay: OwnerDelegationReplay = {
    version: OWNER_DELEGATION_REPLAY_VERSION,
    acceptedDelegationItemIds,
    pendingDelegations,
  };
  if (
    new TextEncoder().encode(JSON.stringify(replay)).byteLength > OWNER_DELEGATION_REPLAY_MAX_BYTES
  ) {
    return null;
  }
  return replay;
}

function readSessionRealtimeInboundEntry(value: unknown): SessionRealtimeInboundEntry | null {
  const record = recordOrNull(value);
  if (
    !record ||
    Object.keys(record).some((key) => !SESSION_REALTIME_INBOUND_ENTRY_KEYS.has(key)) ||
    typeof record.operationId !== "string" ||
    !UUID_PATTERN.test(record.operationId) ||
    typeof record.kind !== "string" ||
    !SESSION_REALTIME_INBOUND_KINDS.has(record.kind) ||
    !optionalNullableEnum(record.role, ["user", "assistant"]) ||
    !optionalNullableBoundedString(record.providerEventId, 1_024) ||
    !optionalNullableBoundedString(record.delegationItemId, 1_024) ||
    !optionalNullableBoundedString(record.text, 131_072) ||
    (record.payload !== undefined && recordOrNull(record.payload) === null) ||
    !optionalModelContext(record.modelContext)
  ) {
    return null;
  }
  return record as SessionRealtimeInboundEntry;
}

function optionalNullableEnum(value: unknown, allowed: readonly string[]): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && allowed.includes(value))
  );
}

function optionalNullableBoundedString(value: unknown, maxLength: number): boolean {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "string" && value.length <= maxLength)
  );
}

function optionalModelContext(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" &&
      value.length >= 1 &&
      value.length <= 32_768 &&
      value.trim() === value)
  );
}

export function defaultStorage(): CodexRealtimeOwnerStorage | undefined {
  return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
}
