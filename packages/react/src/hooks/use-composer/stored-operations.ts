import { type DraftTimelineAnnotation, OpenGeniApiError, type ResourceRef } from "@opengeni/sdk";
import {
  ComposerReconciliationRequiredError,
  composerSubmissionCanRetry,
  composerSubmissionErrorMessage,
  isComposerSelectionRefusalMessage,
} from "../../lib/format";
import type { OpenGeniText } from "../../messages/runtime";
import type { ComposerDraftShadow } from "./draft-shadow";
import {
  OPTIMISTIC_SEND_STORAGE_PREFIX,
  type OptimisticSendOperation,
  PENDING_COMPOSER_STORAGE_PREFIX,
  type PendingComposerOperation,
  type StoredOptimisticSendOperation,
  type StoredPendingComposerOperation,
  composerOperationMemory,
} from "./operation-memory";
import { hostAttachment } from "./send-input";
import { notifyComposerSends } from "./send-notifications";
import { browserSessionStorage } from "../../lib/browser-storage";

/** A chat with unsent messages kept on this device. */
export type PendingComposerSendTarget = { workspaceId: string; sessionId: string };

/**
 * The chats whose next unsent message is ready to go: kept in this app's
 * storage and not held behind a failed one. A host mounts `useComposer` with
 * `offlineSendQueue` for each chat that no screen has open, so messages
 * written without a connection are sent once it is back, after a restart too.
 */
export function listPendingComposerSendTargets(): PendingComposerSendTarget[] {
  const memory = composerOperationMemory();
  const keys = new Set(memory.sends.keys());
  const storage = browserSessionStorage();
  if (storage) {
    try {
      for (let index = 0; index < storage.length; index += 1) {
        const stored = storage.key(index);
        if (!stored?.startsWith(OPTIMISTIC_SEND_STORAGE_PREFIX)) continue;
        try {
          keys.add(decodeURIComponent(stored.slice(OPTIMISTIC_SEND_STORAGE_PREFIX.length)));
        } catch {
          // Not a key this hook wrote.
        }
      }
    } catch {
      // A blocked store lists only what is in memory.
    }
  }
  const targets: PendingComposerSendTarget[] = [];
  for (const key of keys) {
    const [workspaceId, sessionId, extra] = key.split("\u0000");
    if (!workspaceId || !sessionId || extra !== undefined) continue;
    const next = storedOptimisticSendOperations(key).find(
      (operation) => operation.state !== "queued",
    );
    if (next?.state === "sending") targets.push({ workspaceId, sessionId });
  }
  return targets;
}

export function pendingComposerStorageKey(key: string): string {
  return `${PENDING_COMPOSER_STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

export function optimisticSendStorageKey(key: string): string {
  return `${OPTIMISTIC_SEND_STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

function storedOptimisticSendOperations(key: string): StoredOptimisticSendOperation[] {
  const remembered = composerOperationMemory().sends.get(key);
  if (remembered) return remembered;
  const storage = browserSessionStorage();
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(optimisticSendStorageKey(key)) ?? "[]");
    return Array.isArray(parsed)
      ? (parsed.filter(
          (candidate): candidate is StoredOptimisticSendOperation =>
            typeof candidate === "object" &&
            candidate !== null &&
            typeof candidate.clientEventId === "string" &&
            typeof candidate.text === "string" &&
            typeof candidate.occurredAt === "string" &&
            (candidate.state === "sending" || candidate.state === "failed") &&
            typeof candidate.input === "object" &&
            candidate.input !== null &&
            typeof candidate.input.text === "string" &&
            typeof candidate.hasMcpCredentialUpdates === "boolean",
        ) as StoredOptimisticSendOperation[])
      : [];
  } catch {
    return [];
  }
}

export function restoreOptimisticSendOperations(
  t: OpenGeniText,
  key: string | null,
  canBuyCredits = true,
  showPurchasePrompts = true,
  plainNotConfirmed = false,
): OptimisticSendOperation[] {
  if (!key) return [];
  const stored = storedOptimisticSendOperations(key);
  return stored.map((storedOperation, index) => {
    const { hasMcpCredentialUpdates, untried, hostAttachmentId, ...operation } = storedOperation;
    // Never tried, and stored behind a message still unsent: the queue had
    // not reached it, so it cannot have arrived. Anything else (a message an
    // earlier version stored, too) may have been tried, and is checked first.
    const neverTried =
      untried === true &&
      operation.state === "sending" &&
      stored
        .slice(0, index)
        .some((earlier) => earlier.state === "sending" || earlier.state === "failed");
    return {
      ...operation,
      ...hostAttachment(hostAttachmentId),
      delivery: "send",
      steerOrSend: operation.steerOrSend === true,
      destination: operation.destination === "queue" ? "queue" : "chat",
      newerShadow: operation.newerShadow ?? { text: "", resources: [], annotations: [] },
      state:
        operation.state === "sending" || operation.state === "queued" ? "sending" : operation.state,
      outcomeUnknown: neverTried
        ? false
        : operation.state === "sending" || operation.state === "queued"
          ? true
          : operation.outcomeUnknown,
      ...(neverTried ? { untried: true as const } : {}),
      correlationId: restoredCorrelationId(operation.correlationId),
      error: neverTried
        ? undefined
        : restoredErrorReference(
            t,
            // The phone says only that it couldn't confirm; the reference
            // stays stored with the message.
            plainNotConfirmed &&
              !hasMcpCredentialUpdates &&
              (operation.state === "sending" || operation.outcomeUnknown)
              ? undefined
              : operation.correlationId,
            hasMcpCredentialUpdates && (operation.state === "sending" || operation.outcomeUnknown)
              ? composerSubmissionErrorMessage(t, new ComposerReconciliationRequiredError())
              : operation.state === "sending"
                ? t("hooks.useComposer.deliveryWasInterruptedRetryTo")
                : operation.outcomeUnknown
                  ? t("hooks.useComposer.theRequestCouldNotBe")
                  : operation.error
                    ? composerSubmissionErrorMessage(
                        t,
                        new Error(operation.error),
                        canBuyCredits,
                        showPurchasePrompts,
                      )
                    : undefined,
          ),
      retryable:
        operation.state === "sending" || operation.outcomeUnknown
          ? true
          : (operation.retryable ??
            (operation.error ? composerSubmissionCanRetry(new Error(operation.error)) : true)),
      input: operation.input,
      canRetry: !hasMcpCredentialUpdates,
    };
  });
}

function restoredCorrelationId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w.:-]{1,128}$/u.test(value) ? value : undefined;
}

/**
 * A server older than `steer_or_send` refuses it as an unknown request field
 * or value, naming `delivery`, before accepting anything. The composer then
 * falls back to choosing Send or Steer from its own view of the session.
 */
export function rejectsSteerOrSend(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    (error.status === 400 || error.status === 422) &&
    /\bdelivery\b/u.test(`${error.message}\n${error.body}`)
  );
}

/** A server from before Stop refuses `action: "stop"` before doing anything. */
export function rejectsStopAction(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    (error.status === 400 || error.status === 422) &&
    /\baction\b/u.test(`${error.message}\n${error.body}`)
  );
}

function restoredErrorReference(
  t: OpenGeniText,
  reference: unknown,
  message: string | undefined,
): string | undefined {
  const correlationId = restoredCorrelationId(reference);
  return message &&
    correlationId &&
    !isComposerSelectionRefusalMessage(message) &&
    message !== t("lib.format.modelUnavailable") &&
    message !== t("lib.format.accountUnavailable")
    ? t("hooks.useComposer.messageReferenceCorrelationid", { message, correlationId })
    : message;
}

export function rememberOptimisticSendOperations(
  key: string | null,
  operations: OptimisticSendOperation[],
): void {
  if (!key) return;
  const stored = operations
    .filter((operation) => operation.state !== "queued")
    .map((operation) => {
      const {
        canRetry: _canRetry,
        editing: _editing,
        preparing: _preparing,
        input,
        ...rest
      } = operation;
      const { mcpCredentialUpdates: _credentials, ...safeInput } = input;
      return {
        ...rest,
        input: safeInput,
        hasMcpCredentialUpdates: input.mcpCredentialUpdates !== undefined,
      } satisfies StoredOptimisticSendOperation;
    });
  if (stored.length === 0) {
    composerOperationMemory().sends.delete(key);
    notifyComposerSends();
    try {
      browserSessionStorage()?.removeItem(optimisticSendStorageKey(key));
    } catch {
      // Best effort; the in-memory entry is already gone.
    }
    return;
  }
  composerOperationMemory().sends.set(key, stored);
  notifyComposerSends();
  try {
    browserSessionStorage()?.setItem(optimisticSendStorageKey(key), JSON.stringify(stored));
  } catch {
    // Best effort; the in-memory queue still owns this mount.
  }
}

function resourceList(value: unknown): value is ResourceRef[] {
  return (
    Array.isArray(value) &&
    value.every((candidate) => {
      if (typeof candidate !== "object" || candidate === null) return false;
      const resource = candidate as Record<string, unknown>;
      return resource.kind === "file"
        ? typeof resource.fileId === "string"
        : resource.kind === "repository" &&
            typeof resource.uri === "string" &&
            typeof resource.ref === "string";
    })
  );
}

function timelineAnnotationList(value: unknown): value is DraftTimelineAnnotation[] {
  return (
    Array.isArray(value) &&
    value.every((candidate) => {
      if (typeof candidate !== "object" || candidate === null) return false;
      const annotation = candidate as Record<string, unknown>;
      const source = annotation.source;
      if (typeof source !== "object" || source === null) return false;
      const sourceRecord = source as Record<string, unknown>;
      return (
        typeof annotation.id === "string" &&
        typeof annotation.quote === "string" &&
        typeof annotation.note === "string" &&
        typeof sourceRecord.eventId === "string" &&
        typeof sourceRecord.eventType === "string" &&
        typeof sourceRecord.sequence === "number" &&
        (typeof sourceRecord.turnId === "string" || sourceRecord.turnId === null) &&
        typeof sourceRecord.startOffset === "number" &&
        typeof sourceRecord.endOffset === "number" &&
        typeof sourceRecord.contextBefore === "string" &&
        typeof sourceRecord.contextAfter === "string"
      );
    })
  );
}

export function cloneAnnotations(
  annotations: readonly DraftTimelineAnnotation[],
): DraftTimelineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    source: { ...annotation.source },
  }));
}

function readStoredPendingComposerOperation(
  key: string | null,
): StoredPendingComposerOperation | null {
  const storage = key ? browserSessionStorage() : null;
  if (!storage || !key) return null;
  try {
    const parsed: unknown = JSON.parse(storage.getItem(pendingComposerStorageKey(key)) ?? "null");
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const input = record.input;
    const shadow = record.newerShadow;
    if (
      typeof input !== "object" ||
      input === null ||
      typeof shadow !== "object" ||
      shadow === null
    ) {
      return null;
    }
    const inputRecord = input as Record<string, unknown>;
    const shadowRecord = shadow as Record<string, unknown>;
    if (
      (record.delivery !== "send" && record.delivery !== "steer") ||
      typeof record.draftAtSend !== "string" ||
      !resourceList(record.resourcesAtSend) ||
      (record.annotationsAtSend !== undefined &&
        !timelineAnnotationList(record.annotationsAtSend)) ||
      typeof shadowRecord.text !== "string" ||
      !resourceList(shadowRecord.resources) ||
      (shadowRecord.annotations !== undefined &&
        !timelineAnnotationList(shadowRecord.annotations)) ||
      typeof record.clearDraftOnAccept !== "boolean" ||
      typeof record.hasMcpCredentialUpdates !== "boolean" ||
      typeof inputRecord.text !== "string" ||
      typeof inputRecord.clientEventId !== "string" ||
      "mcpCredentialUpdates" in inputRecord ||
      ("resources" in inputRecord && !resourceList(inputRecord.resources)) ||
      ("annotations" in inputRecord && !timelineAnnotationList(inputRecord.annotations))
    ) {
      return null;
    }
    const { hostAttachmentId, ...operation } = record as StoredPendingComposerOperation;
    return {
      ...operation,
      ...hostAttachment(hostAttachmentId),
      steerOrSend: record.steerOrSend === true,
      annotationsAtSend: timelineAnnotationList(record.annotationsAtSend)
        ? record.annotationsAtSend
        : [],
      newerShadow: {
        ...(shadow as ComposerDraftShadow),
        annotations: timelineAnnotationList(shadowRecord.annotations)
          ? shadowRecord.annotations
          : [],
      },
    };
  } catch {
    return null;
  }
}

function writePendingComposerOperation(
  key: string,
  operation: StoredPendingComposerOperation,
): void {
  const storage = browserSessionStorage();
  if (!storage) return;
  try {
    storage.setItem(pendingComposerStorageKey(key), JSON.stringify(operation));
  } catch {
    // Storage is best effort; the in-memory record still protects remounts.
  }
}

export function restorePendingComposerOperation(
  key: string | null,
): PendingComposerOperation | null {
  const stored =
    (key && composerOperationMemory().pending.get(key)) ?? readStoredPendingComposerOperation(key);
  if (!stored) return null;
  return {
    ...stored,
    input: stored.input,
    newerShadow: stored.newerShadow ?? {
      text: stored.draftAtSend,
      resources: stored.resourcesAtSend,
      annotations: stored.annotationsAtSend,
    },
    canRetry: !stored.hasMcpCredentialUpdates,
  };
}

export function rememberPendingComposerOperation(
  key: string | null,
  operation: PendingComposerOperation,
): void {
  if (!key) return;
  const { canRetry: _retry, ...safeOperation } = operation;
  const { input: originalInput, ...withoutInput } = safeOperation;
  const { mcpCredentialUpdates: _storedMcp, ...safeInput } = originalInput;
  const stored = {
    ...withoutInput,
    input: safeInput,
    hasMcpCredentialUpdates: operation.input.mcpCredentialUpdates !== undefined,
    newerShadow: {
      text: operation.newerShadow.text,
      resources: [...operation.newerShadow.resources],
      annotations: cloneAnnotations(operation.newerShadow.annotations),
      ...(operation.newerShadow.policy ? { policy: { ...operation.newerShadow.policy } } : {}),
    },
  } satisfies StoredPendingComposerOperation;
  composerOperationMemory().pending.set(key, stored);
  writePendingComposerOperation(key, stored);
}

export function forgetPendingComposerOperation(key: string | null): void {
  if (!key) return;
  composerOperationMemory().pending.delete(key);
  const storage = browserSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(pendingComposerStorageKey(key));
  } catch {
    // Ignore a blocked storage implementation; delivery has already settled.
  }
}

export function updatePendingComposerShadow(
  key: string | null,
  operation: PendingComposerOperation | null,
  shadow: ComposerDraftShadow,
): PendingComposerOperation | null {
  if (!key || !operation) return operation;
  const next = {
    ...operation,
    newerShadow: {
      ...shadow,
      resources: [...shadow.resources],
      annotations: cloneAnnotations(shadow.annotations),
    },
  };
  rememberPendingComposerOperation(key, next);
  return next;
}
