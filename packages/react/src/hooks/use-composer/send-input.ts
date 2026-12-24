import type { SendMessageInput } from "@opengeni/sdk";
import { normalizeError } from "../../lib/error-message";
import type { OpenGeniText } from "../../messages/runtime";
import type { ComposerHostAttachment, ComposerSendExtras, ComposerSendOptions } from "./types";

/** The host's extras for one Send, with that Send's own options applied. */
export function extrasForSend(
  extras: ComposerSendExtras,
  sendOptions: ComposerSendOptions | undefined,
): ComposerSendExtras {
  return sendOptions?.modelContext === undefined
    ? extras
    : { ...extras, modelContext: sendOptions.modelContext };
}

/**
 * Default text for a resource-only message (attachments present, no typed
 * draft). Kept non-empty so the wire contract (`text: z.string().min(1)`) and
 * the worker's non-whitespace guard accept it. The export name is retained for
 * compatibility now that repositories can ride beside files in `resources`.
 */
export const FILE_ONLY_MESSAGE_TEXT = (t: OpenGeniText) =>
  t("hooks.useComposer.seeAttachedContext");

export function hasHostDraftContent(extras: ComposerSendExtras): boolean {
  return Boolean(extras.hostAttachmentId) || (extras.resources?.length ?? 0) > 0;
}

export function hostAttachment(id: unknown): ComposerHostAttachment {
  return typeof id === "string" && id.trim() ? { hostAttachmentId: id } : {};
}

/** Resolve possibly-deferred extras to a concrete bag (function evaluated now). */
export function resolveSendExtras(
  extras: ComposerSendExtras | (() => ComposerSendExtras) | undefined,
): ComposerSendExtras {
  return (typeof extras === "function" ? extras() : extras) ?? {};
}

/** The most dictations one message names (the server's `dictationRecordingIds` limit). */
export const COMPOSER_DICTATIONS_MAX = 8;

/**
 * The dictations a Send of the box's text names, taken out of the box's
 * list so no later message names them too. A Send of other text names none.
 */
export function takeDictationsForSend(
  ids: { current: string[] },
  fromBox: boolean,
): Partial<SendMessageInput> {
  if (!fromBox || ids.current.length === 0) return {};
  const named = ids.current;
  ids.current = [];
  return { dictationRecordingIds: [...named] };
}

/**
 * Merge the draft text + idempotency key with caller-provided extras. The
 * text and clientEventId always win over extras. Exported for tests.
 */
export function composeSendInput(
  text: string,
  clientEventId: string,
  extras: ComposerSendExtras | (() => ComposerSendExtras) | undefined,
  bound: Partial<SendMessageInput> = {},
): SendMessageInput {
  const { hostAttachmentId: _local, ...wire } = resolveSendExtras(extras);
  return { ...wire, ...bound, text, clientEventId };
}

/** Submit on plain Enter; Shift+Enter inserts a newline. Exported for tests. */
export function shouldSubmitOnKey(event: {
  key: string;
  shiftKey: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  nativeEvent?: { isComposing?: boolean };
}): boolean {
  if (event.key !== "Enter" || event.shiftKey) {
    return false;
  }
  return event.nativeEvent?.isComposing !== true;
}

/** Cmd/Ctrl+Enter steers; ordinary Enter appends to the queue. */
export function shouldSteerOnKey(event: { metaKey?: boolean; ctrlKey?: boolean }): boolean {
  return event.metaKey === true || event.ctrlKey === true;
}

export function generateClientEventId(): string {
  return globalThis.crypto.randomUUID();
}

export function isOutcomeUnknownError(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { outcomeUnknown?: unknown }).outcomeUnknown === true
  );
}

export async function replayOutcomeUnknown<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (cause) {
    if (!isOutcomeUnknownError(cause)) throw cause;
    return await command();
  }
}

export function asError(cause: unknown): Error {
  return normalizeError(cause);
}
