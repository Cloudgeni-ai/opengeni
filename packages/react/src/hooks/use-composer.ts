import type { ChatClient } from "@opengeni/sdk";
import {
  DEFAULT_FILE_RESOURCE_MOUNT_ROOT,
  type ComposerDraft,
  type DraftTimelineAnnotation,
  type EffectiveControlResumeOption,
  type EffectiveSessionControl,
  type LatencyMode,
  OpenGeniApiError,
  type ReasoningEffort,
  type ResourceRef,
  type SaveComposerDraftRequest,
  type SendMessageInput,
  type SessionEvent,
  type SubmitComposerDraftResponse,
  isMaintenanceError,
  stopNeedsConfirmation,
} from "@opengeni/sdk";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useEmbeddedSession, type EmbeddedSessionClientOverride } from "../session-context";
import {
  ComposerReconciliationRequiredError,
  ComposerStateError,
  ComposerWorkspaceControlUnavailableError,
  composerSubmissionCanRetry,
  composerSubmissionErrorMessage,
  isComposerSelectionRefusalMessage,
} from "../lib/format";
import { normalizeError, useErrorMessage } from "../lib/error-message";
import { notifyObserver as notifyComposerObserver } from "../lib/notify-observer";
import {
  isActionFailure,
  isCalmServiceFailure,
  isTransientServiceFailure,
  isUnreachableFailure,
  markActionFailure,
  TRANSIENT_RECONNECT_INTERVAL_MS,
  withinAnswerDeadline,
} from "../lib/transient-retry";
import { useSessionEventTrigger, type SessionEventFeedOptions } from "./internal";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { useShowPurchasePrompts } from "../lib/purchase-presentation";
import type { StoredFileClientLike, StoredFileSource } from "../stored-file-preview";
import type { EmbeddedSessionClientLike } from "../client";
import type { WorkspaceDraftsChangedEvent } from "@opengeni/sdk";

export type ComposerPolicy = {
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
};

type ComposerHostAttachment = {
  /** Opaque, non-secret local snapshot ID. Retained with an unsent message, never sent. */
  hostAttachmentId?: string | undefined;
};

export type ComposerSendExtras = ComposerHostAttachment &
  Omit<
    SendMessageInput,
    "text" | "clientEventId" | "annotations" | "model" | "reasoningEffort" | "latencyMode"
  >;

/**
 * Options for one Send. They apply to that message only and are frozen into
 * it like the composer's extras: a retry sends the same bytes, and they never
 * change the box, the host's `sendExtras` or any later message.
 */
export type ComposerSendOptions = {
  /**
   * Hidden context for the model with this message only, such as the rows a
   * person picked in a card. Replaces `sendExtras.modelContext` for this Send.
   * It also wins over `prepareModelContext`, which is not called for this Send.
   */
  modelContext?: string | undefined;
};

/** The host's extras for one Send, with that Send's own options applied. */
function extrasForSend(
  extras: ComposerSendExtras,
  sendOptions: ComposerSendOptions | undefined,
): ComposerSendExtras {
  return sendOptions?.modelContext === undefined
    ? extras
    : { ...extras, modelContext: sendOptions.modelContext };
}

/** Unsent local content handed off from a new-conversation composer. */
export type InitialComposerDraft = {
  text: string;
  resources?: ResourceRef[] | undefined;
  annotations?: DraftTimelineAnnotation[] | undefined;
  policy?: ComposerPolicy | undefined;
};

/**
 * What an ordinary Send does while the agent is working: `queue` runs it after
 * the current turn, `steer` has the agent read it as soon as it can, usually
 * within seconds.
 */
export type ComposerBusySend = "queue" | "steer";

export type UseComposerOptions = EmbeddedSessionClientOverride<ChatClient> &
  SessionEventFeedOptions & {
    /**
     * Whether the viewer can buy credits or upgrade the plan. When false, a
     * credit refusal tells them to ask an organization owner. Defaults to true.
     */
    canBuyCredits?: boolean | undefined;
    /** Called synchronously after local submission. Observer errors never change delivery. */
    onSubmitted?: ((text: string, input: SendMessageInput) => void) | undefined;
    /** Called with the accepted wire input. Observer errors never turn acceptance into failure. */
    onSent?: ((text: string, input: SendMessageInput) => void) | undefined;
    /** Called with the exact wire input after a delivery failure. */
    onDeliveryError?:
      | ((error: Error, input: SendMessageInput, delivery: "send" | "steer") => void)
      | undefined;
    /**
     * Asked once per send when the server refuses its connector accounts
     * (for example one stopped working after the chat loaded). Returns the
     * accounts to send again with, which may only leave picks out, or null to
     * keep the refusal. The send then goes again on its own, at most once.
     */
    reviseRefusedAccounts?:
      | ((
          error: Error,
          input: SendMessageInput,
        ) => Promise<SendMessageInput["connectionAccounts"] | null>)
      | undefined;
    /**
     * Non-policy message fields merged into every send. Durable policy belongs
     * to this composer draft; attachments and credentials may remain host-owned.
     */
    sendExtras?: ComposerSendExtras | (() => ComposerSendExtras) | undefined;
    /**
     * Native only. Start at local submission, not render or retry. Return the
     * complete context for this message, or null to keep the submitted value.
     * Honor cancellation and stop on backgrounding. Requires confirmItem.
     * Not called for a Send that carries its own `modelContext`.
     */
    prepareModelContext?:
      | ((request: {
          clientEventId: string;
          signal: AbortSignal;
          modelContext: string | undefined;
        }) => Promise<string | null>)
      | undefined;
    /**
     * Edit a refused host attachment only if the host can synchronously put
     * its original snapshot back in sendExtras. Return true once the getter
     * reports the same hostAttachmentId and modelContext. Retry needs no hook.
     */
    restoreHostAttachment?: ((hostAttachmentId: string) => boolean) | undefined;
    /**
     * Fail-closed delivery guard evaluated at send time. Attachment hosts use
     * this to preserve unresolved upload cards until the operator waits,
     * retries, or removes them; direct hook callers cannot bypass the UI gate.
     */
    sendBlocked?: (() => boolean) | undefined;
    /** Latest server-derived workstream control; bound into Send/Steer OCC. */
    effectiveControl?: EffectiveSessionControl | null | undefined;
    /** Immediate user-visible destination for an ordinary Send before admission replies. */
    sendDestination?: (() => "chat" | "queue") | undefined;
    /**
     * What an ordinary Send does while the agent is working (while
     * `sendDestination` reports `queue`). `queue` (default) runs the message
     * after the current turn. `steer` delivers it as a Steer instead: the
     * agent reads it as soon as it can, usually within seconds (a reply still
     * being written stops; running tools are not cut off). `sendToQueue`
     * and `steer` stay explicit either way.
     *
     * Under `steer` the person has one Send and nothing to learn: no Queue
     * choice beside it, no Queue or Steer words (`singleSend`). Set
     * `offerQueue` to also offer Queue beside Send.
     */
    busySend?: ComposerBusySend | undefined;
    /**
     * Under `busySend: "steer"`, also offer Queue beside Send while the agent
     * works (and on Cmd/Ctrl+Enter), for people who line up follow-ups. Off
     * by default; under `busySend: "queue"` Steer is always offered.
     */
    offerQueue?: boolean | undefined;
    /**
     * Ask before a Stop that would end more than the chat's own reply. Off by
     * default: Stop stops everything the chat started at once, which is what
     * people who never see sub-chats or background commands expect. When on,
     * Stop first asks the server to end only the reply; if sub-chats are
     * working or background commands run, nothing stops and
     * `stopConfirmation` says how many, for the person to confirm
     * (`confirmStop`) or keep them (`cancelStopConfirmation`).
     */
    confirmStopBeyondReply?: boolean | undefined;
    /** `local` keeps the draft and pending sends in memory, without server or browser storage. Defaults to `durable`. */
    draftPersistence?: "durable" | "local" | "disabled" | undefined;
    /**
     * Keep sends made without a connection on the device until it is back,
     * for as long as that takes, instead of failing them after a while.
     * Sends go out strictly in order: one that failed holds the ones behind
     * it until it is retried, edited or removed. Pending messages say why
     * they wait (`waiting`). For apps whose storage outlives a restart, such
     * as the React Native environment; see `listPendingComposerSendTargets`.
     */
    offlineSendQueue?: boolean | undefined;
    /** Required explicit authority when durable draft persistence is disabled. */
    initialPolicy?: ComposerPolicy | undefined;
    /**
     * Seed local unsent content once when this session is mounted/selected.
     * The real server draft still supplies the revision used for persistence.
     * A retained uncertain submission takes precedence over this handoff.
     * An empty seed does not erase an existing server draft.
     */
    initialDraft?: InitialComposerDraft | undefined;
  };

type ComposerDraftShadow = {
  text: string;
  resources: ResourceRef[];
  annotations: DraftTimelineAnnotation[];
  policy?: ComposerPolicy | undefined;
};

function initialComposerShadow(
  seed: InitialComposerDraft | undefined,
): ComposerDraftShadow | undefined {
  if (!seed || (!seed.text && !seed.resources?.length && !seed.annotations?.length && !seed.policy))
    return undefined;
  return {
    text: seed.text,
    resources: [...(seed.resources ?? [])],
    annotations: cloneAnnotations(seed.annotations ?? []),
    ...(seed.policy ? { policy: { ...seed.policy } } : {}),
  };
}

type ContextSnapshot = {
  // Even a fallback to the base input needs confirmation. Edit restores the
  // original selection, not the completed context from an earlier submission.
  contextSnapshot?: { selection?: string | undefined } | undefined;
};

type PendingComposerOperation = ComposerHostAttachment &
  ContextSnapshot & {
    delivery: "send" | "steer";
    /**
     * Sent as `steer_or_send` (Send under `busySend: "steer"`): the server
     * decides, atomically with the turn state, whether it steers or sends.
     * Kept with the operation so a retry repeats the exact request.
     */
    steerOrSend?: boolean | undefined;
    input: SendMessageInput;
    draftAtSend: string;
    resourcesAtSend: ResourceRef[];
    annotationsAtSend: DraftTimelineAnnotation[];
    /** Latest local text/resources that must survive an uncertain delivery. */
    newerShadow: ComposerDraftShadow;
    /** The send takes the box's text (not an explicit `text` argument). */
    clearDraftOnAccept: boolean;
    /**
     * The send took what it carries out of the box when it was sent (the
     * text when `clearDraftOnAccept`, its files and annotations), so the box
     * already shows what comes next. An answer later never clears the box;
     * a definitive refusal gives the content back. Absent on operations kept
     * from before this, which still hold their text in the box until accepted.
     */
    emptiedAtSend?: boolean | undefined;
    /** The draft as sent, for a server that needs it saved first. */
    draftPayload?: SaveComposerDraftRequest | null | undefined;
    /** False after remount when the original input carried secret credentials. */
    canRetry: boolean;
  };

type StoredPendingComposerOperation = Omit<PendingComposerOperation, "input" | "canRetry"> & {
  input: Omit<SendMessageInput, "mcpCredentialUpdates">;
  hasMcpCredentialUpdates: boolean;
};

export type ComposerOptimisticMessage = ComposerHostAttachment & {
  clientEventId: string;
  delivery: "send" | "steer";
  destination: "chat" | "queue";
  text: string;
  annotations: DraftTimelineAnnotation[];
  resources: ResourceRef[];
  occurredAt: string;
  state: "sending" | "queued" | "failed";
  turnId?: string | null | undefined;
  triggerEventId?: string | null | undefined;
  appliedQueueVersion?: number | null | undefined;
  error?: string | undefined;
  /** Bounded support reference retained independently of display copy across remounts. */
  correlationId?: string | undefined;
  /** False for a definitive refusal that requires changing payment or allowance settings. */
  retryable?: boolean | undefined;
  /** False when this row cannot be returned to the box even if it is empty. */
  canRestore?: boolean | undefined;
  outcomeUnknown?: boolean | undefined;
  /**
   * Under `offlineSendQueue`, why a message that is still sending waits:
   * `connection` until the device is online again, `earlier` until an
   * earlier message is sent, retried or removed.
   */
  waiting?: "connection" | "earlier" | undefined;
};

type OptimisticSendOperation = ComposerOptimisticMessage &
  ContextSnapshot & {
    /** Only the submitting mount can be preparing. Restart uses the saved input as-is. */
    preparing?: true | undefined;
    input: SendMessageInput;
    /** As on `PendingComposerOperation`. */
    steerOrSend?: boolean | undefined;
    draftPayload: SaveComposerDraftRequest | null;
    /**
     * The draft revision this send's first attempt went ahead from. A retry of
     * the same `clientEventId` repeats it, so the server replays the accepted
     * send instead of seeing a different request under the same key.
     */
    expectedDraftRevision?: number | undefined;
    /** Latest unsent local draft that must survive this operation and remounts. */
    newerShadow: ComposerDraftShadow;
    canRetry: boolean;
    /**
     * Under `offlineSendQueue`, the last try found no connection. Kept with the
     * message so a remount or restart says why it waits before its next try.
     */
    heldOffline?: true | undefined;
    /**
     * Under `offlineSendQueue`, no try of this message has started yet. Kept
     * with the message, so after a restart one still waiting behind another
     * can be removed: it cannot have reached the server.
     */
    untried?: true | undefined;
    /**
     * Under `offlineSendQueue`, a failed message the person took back into the
     * box to edit: hidden, it keeps its place and holds the ones behind it
     * until the edited version is sent (in its place) or the box is emptied.
     * Never stored: after a remount it shows as failed again.
     */
    editing?: true | undefined;
  };

type StoredOptimisticSendOperation = Omit<OptimisticSendOperation, "input" | "canRetry"> & {
  input: Omit<SendMessageInput, "mcpCredentialUpdates">;
  hasMcpCredentialUpdates: boolean;
};

const PENDING_COMPOSER_STORAGE_PREFIX = "opengeni.pending-composer.v1:";
const OPTIMISTIC_SEND_STORAGE_PREFIX = "opengeni.optimistic-sends.v1:";
// A remount must not manufacture a new operation while the previous mutation
// is still outcome-unknown. Keep only non-credential request fields here; the
// mounted hook retains the exact input, including any credential updates. The
// safe shadow is also session-scoped so a refresh cannot lose newer edits.
// The in-memory copies belong to the storage they mirror: a host that swaps
// storage per signed-in account (React Native) never shows one account's
// unsent messages to another.
type ComposerOperationMemory = {
  pending: Map<string, StoredPendingComposerOperation>;
  sends: Map<string, StoredOptimisticSendOperation[]>;
};
const composerMemoryByStorage = new WeakMap<Storage, ComposerOperationMemory>();
const composerMemoryWithoutStorage: ComposerOperationMemory = {
  pending: new Map(),
  sends: new Map(),
};

function composerOperationMemory(): ComposerOperationMemory {
  const storage = pendingComposerStorage();
  if (!storage) return composerMemoryWithoutStorage;
  let memory = composerMemoryByStorage.get(storage);
  if (!memory) {
    memory = { pending: new Map(), sends: new Map() };
    composerMemoryByStorage.set(storage, memory);
  }
  return memory;
}

const composerSendListeners = new Set<() => void>();

/**
 * Be told whenever unsent messages change anywhere in this app, for example
 * to read `listPendingComposerSendTargets` again. Returns the unsubscribe.
 */
export function subscribeComposerSends(listener: () => void): () => void {
  composerSendListeners.add(listener);
  return () => {
    composerSendListeners.delete(listener);
  };
}

let composerSendNotificationScheduled = false;

// After the current task, once per batch of changes, so a listener never
// runs inside the write that caused it.
function notifyComposerSends(): void {
  if (composerSendNotificationScheduled || composerSendListeners.size === 0) return;
  composerSendNotificationScheduled = true;
  queueMicrotask(() => {
    composerSendNotificationScheduled = false;
    for (const listener of [...composerSendListeners]) {
      try {
        listener();
      } catch {
        // A listener's failure never changes delivery.
      }
    }
  });
}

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
  const storage = pendingComposerStorage();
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

function pendingComposerOperationKey(
  workspaceId: string,
  sessionId: string | null | undefined,
): string | null {
  return sessionId ? `${workspaceId}\u0000${sessionId}` : null;
}

type ComposerStorage = Storage & {
  confirmItem?(key: string, value: string): Promise<boolean>;
};

function pendingComposerStorage(): ComposerStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

// Only the initial foreground gesture may request optional context. The base
// input already belongs to this message. A lost callback never needs replay.
async function withOptionalContext(
  prepare: NonNullable<UseComposerOptions["prepareModelContext"]>,
  input: SendMessageInput,
  owner: AbortSignal | undefined,
): Promise<SendMessageInput> {
  const page = typeof document === "undefined" ? null : document;
  if (!owner || owner.aborted || !input.clientEventId || page?.visibilityState !== "visible") {
    return input;
  }
  const controller = new AbortController();
  let interrupt!: () => void;
  const interrupted = new Promise<null>((resolve) => {
    interrupt = () => {
      resolve(null);
      controller.abort();
    };
  });
  const visibility = () => {
    if (page.visibilityState !== "visible") interrupt();
  };
  owner.addEventListener("abort", interrupt);
  page.addEventListener("visibilitychange", visibility);
  try {
    const modelContext = await Promise.race([
      prepare({
        clientEventId: input.clientEventId,
        signal: controller.signal,
        modelContext: input.modelContext,
      }),
      interrupted,
    ]);
    if (
      controller.signal.aborted ||
      typeof modelContext !== "string" ||
      modelContext.length > 32768 ||
      !modelContext.trim()
    )
      return input;
    return { ...input, modelContext };
  } catch {
    return input;
  } finally {
    owner.removeEventListener("abort", interrupt);
    page.removeEventListener("visibilitychange", visibility);
  }
}

/**
 * Forget every in-flight composer operation in this tab, in memory and in
 * session storage. Called when nobody is signed in any more, so the next person
 * in the tab never sees another person's unsent message.
 */
export function forgetAllComposerOperations(): void {
  for (const memory of [composerOperationMemory(), composerMemoryWithoutStorage]) {
    memory.pending.clear();
    memory.sends.clear();
  }
  notifyComposerSends();
  const storage = pendingComposerStorage();
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (
        key?.startsWith(PENDING_COMPOSER_STORAGE_PREFIX) ||
        key?.startsWith(OPTIMISTIC_SEND_STORAGE_PREFIX)
      )
        keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // A blocked store holds nothing to forget.
  }
}

function pendingComposerStorageKey(key: string): string {
  return `${PENDING_COMPOSER_STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

function optimisticSendStorageKey(key: string): string {
  return `${OPTIMISTIC_SEND_STORAGE_PREFIX}${encodeURIComponent(key)}`;
}

function storedOptimisticSendOperations(key: string): StoredOptimisticSendOperation[] {
  const remembered = composerOperationMemory().sends.get(key);
  if (remembered) return remembered;
  const storage = pendingComposerStorage();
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

function restoreOptimisticSendOperations(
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
function rejectsSteerOrSend(error: unknown): boolean {
  return (
    error instanceof OpenGeniApiError &&
    (error.status === 400 || error.status === 422) &&
    /\bdelivery\b/u.test(`${error.message}\n${error.body}`)
  );
}

/** A server from before Stop refuses `action: "stop"` before doing anything. */
function rejectsStopAction(error: unknown): boolean {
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

function rememberOptimisticSendOperations(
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
      pendingComposerStorage()?.removeItem(optimisticSendStorageKey(key));
    } catch {
      // Best effort; the in-memory entry is already gone.
    }
    return;
  }
  composerOperationMemory().sends.set(key, stored);
  notifyComposerSends();
  try {
    pendingComposerStorage()?.setItem(optimisticSendStorageKey(key), JSON.stringify(stored));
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

function cloneAnnotations(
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
  const storage = key ? pendingComposerStorage() : null;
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
  const storage = pendingComposerStorage();
  if (!storage) return;
  try {
    storage.setItem(pendingComposerStorageKey(key), JSON.stringify(operation));
  } catch {
    // Storage is best effort; the in-memory record still protects remounts.
  }
}

function restorePendingComposerOperation(key: string | null): PendingComposerOperation | null {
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

function rememberPendingComposerOperation(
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

function forgetPendingComposerOperation(key: string | null): void {
  if (!key) return;
  composerOperationMemory().pending.delete(key);
  const storage = pendingComposerStorage();
  if (!storage) return;
  try {
    storage.removeItem(pendingComposerStorageKey(key));
  } catch {
    // Ignore a blocked storage implementation; delivery has already settled.
  }
}

function updatePendingComposerShadow(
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

/** What a Stop would end beyond the chat's own reply, waiting for the person to confirm. */
export type ComposerStopConfirmation = {
  /** Working sub-chats (agents) anywhere under this chat. */
  agentCount: number;
  /** Running background commands in this chat or its sub-chats. */
  commandCount: number;
};

export type ComposerState = {
  value: string;
  setValue: (value: string) => void;
  /**
   * A dictation taken into this chat whose text is now in the box: the next
   * Send of the box names it (`dictationRecordingIds`). Emptying the box
   * forgets it.
   */
  addDictation?: ((recordingId: string) => void) | undefined;
  annotations?: DraftTimelineAnnotation[] | undefined;
  addAnnotation?: ((annotation: DraftTimelineAnnotation) => void) | undefined;
  updateAnnotation?: ((id: string, note: string) => void) | undefined;
  removeAnnotation?: ((id: string) => void) | undefined;
  /** Newly captured annotation the review surface should focus. */
  annotationReviewTargetId?: string | null | undefined;
  clearAnnotationReviewTarget?: (() => void) | undefined;
  /** Focus an annotation, or the first incomplete note when omitted. */
  requestAnnotationReview?: ((id?: string) => void) | undefined;
  /** Read the current draft synchronously before a destructive replacement. */
  hasDraftContent: () => boolean;
  /**
   * The ordinary Send. While the agent is working it follows `busySend`:
   * queue behind the current turn (default) or Steer. `options` apply to this
   * message only (see {@link ComposerSendOptions}).
   */
  send: (text?: string, options?: ComposerSendOptions) => Promise<boolean>;
  /** Append the draft behind prompts already visible in the queue, whatever `busySend` says. */
  sendToQueue?: ((text?: string, options?: ComposerSendOptions) => Promise<boolean>) | undefined;
  /** What an ordinary Send does while the agent is working. */
  busySend?: ComposerBusySend | undefined;
  /**
   * One Send and nothing to choose (`busySend: "steer"` without
   * `offerQueue`): no alternate beside Send, Cmd/Ctrl+Enter sends normally,
   * and stock surfaces avoid Queue and Steer words.
   */
  singleSend?: boolean | undefined;
  /**
   * The other way to send right now, or `null` when Send is not taking its
   * busy path (nothing running or waiting, or the workstream is paused):
   * `steer` when Send queues, `queue` when Send steers. Hosts offer it next to
   * Send exactly when it is not `null`.
   */
  alternateSend?: ComposerBusySend | null | undefined;
  /**
   * The agent is working here: a turn runs or messages wait, so a Send takes
   * its busy path. `false` when nothing is running or waiting, or the
   * workstream is paused. Stock composers show Pause and the Queue and Steer
   * wording only while this is true; when it is left out they keep showing
   * them, as before.
   */
  working?: boolean | undefined;
  /** Send the draft the other way: Steer when Send queues, queue when Send steers. */
  sendAlternate?: ((text?: string, options?: ComposerSendOptions) => Promise<boolean>) | undefined;
  /** Locally acknowledged ordinary sends awaiting durable timeline reconciliation. */
  optimisticMessages?: ComposerOptimisticMessage[] | undefined;
  retryOptimisticMessage?: ((clientEventId: string) => void) | undefined;
  /** Move a definitively refused message into an empty composer without resending it. */
  restoreOptimisticMessage?: ((clientEventId: string) => void) | undefined;
  removeOptimisticMessage?: ((clientEventId: string) => void) | undefined;
  /** Supersede current direction with the draft. */
  steer: (text?: string, options?: ComposerSendOptions) => Promise<boolean>;
  /** Optimistic-to-durable projection for a Steer that has not started yet. */
  steering?: ComposerSteeringState | null | undefined;
  /** Immediate mutation-receipt projection while physical cancellation settles. */
  stoppingAttempt?: "current" | "previous" | null | undefined;
  sending: boolean;
  canSend: boolean;
  /**
   * Something Send needs is still loading (the model list, a saved draft).
   * While it is, a Send or Enter with a draft waits and sends once it is
   * ready, instead of doing nothing.
   */
  preparing?: boolean | undefined;
  /** Pause the session without deleting its prompt queue. */
  pause: (reason?: string) => Promise<void>;
  pausing: boolean;
  /**
   * Stop what the session and the sessions it started are doing now. The
   * session is left idle, not paused: nothing starts again until the next
   * message, and queued messages go back to the composer of whoever sent them.
   * Resolves false when the stop was not accepted. Optional so custom
   * composer states without it keep Pause.
   */
  stop?: ((reason?: string) => Promise<boolean | void>) | undefined;
  stopping?: boolean | undefined;
  /**
   * Set when Stop would end more than the chat's own reply: how many working
   * sub-chats (agents) and running background commands it would also end.
   * Nothing has stopped yet; `confirmStop` stops them all and
   * `cancelStopConfirmation` keeps them running. Absent from custom composer
   * states, whose Stop stops at once.
   */
  stopConfirmation?: ComposerStopConfirmation | null | undefined;
  /** Stop everything the waiting `stopConfirmation` names. */
  confirmStop?: (() => Promise<boolean>) | undefined;
  /** Dismiss the waiting `stopConfirmation` without stopping anything. */
  cancelStopConfirmation?: (() => void) | undefined;
  resume: (reason?: string) => Promise<void>;
  resumeScope: (option: EffectiveControlResumeOption) => Promise<void>;
  resuming: boolean;
  /** Mutation-confirmed control while the streamed queue projection catches up. */
  effectiveControl?: EffectiveSessionControl | null | undefined;
  draft: ComposerDraft | null;
  draftRevision: number;
  draftLoading: boolean;
  draftSaving: boolean;
  draftConflict: Error | null;
  /**
   * Save the draft now instead of after the autosave pause, for example
   * before the page leaves for checkout. Resolves once it is saved or
   * nothing needed saving.
   */
  flushDraft?: (() => Promise<void>) | undefined;
  /** Exact policy owned by this actor/session composer. Null while hydrating. */
  policy?: ComposerPolicy | null | undefined;
  /**
   * The policy to send with a message from outside the composer: the person's
   * pick, or null while the composer follows the chat's own settings (then a
   * message carries none and runs on the chat's current settings).
   */
  sendPolicy?: ComposerPolicy | null | undefined;
  setModel?: ((model: string) => void) | undefined;
  setReasoningEffort?: ((effort: ReasoningEffort) => void) | undefined;
  setLatencyMode?: ((mode: LatencyMode) => void) | undefined;
  /** Whether this controller owns a durable server-side draft. */
  draftPersistence?: UseComposerOptions["draftPersistence"];
  /** Apply an atomic queue Edit checkout without a second read. */
  applyDraft: (draft: ComposerDraft) => void;
  reloadDraft: () => Promise<void>;
  resolveDraftConflict: (choice: "keep_mine" | "use_remote") => Promise<void>;
  restoredResources: ResourceRef[];
  removeRestoredResource: (index: number) => void;
  /**
   * Where this chat's stored files are read from, so files restored into the
   * composer (a draft from another device or a reload, a queued message taken
   * back for editing) show as the files they are, images with their picture.
   * Absent before a chat exists.
   */
  fileSource?: StoredFileSource | undefined;
  error: Error | null;
  clearError: () => void;
  /**
   * Whether the person can fix a credit refusal themselves (the
   * `canBuyCredits` option). Surfaces that word `error` use it to pick the
   * ask-an-owner text for members.
   */
  canBuyCredits?: boolean | undefined;
  /**
   * True while a send is held because Opengeni is updating or briefly
   * unreachable. The message stays queued here with its idempotency key and
   * is retried automatically; surfaces show a calm "updating" state instead
   * of an error.
   */
  reconnecting?: boolean | undefined;
  /**
   * True while what the composer waits on answered with Opengeni's
   * maintenance marker: an update is running. Without it, surfaces name the
   * wait neutrally (reconnecting, or offline when the device says so).
   */
  serviceMaintenance?: boolean | undefined;
};

type ServiceHold = {
  since: number;
  attempts: number;
  retryAt: number;
  offline: boolean;
  /** The last try was answered with the maintenance marker. */
  maintenance: boolean;
};

/** What the held sends wait on: nothing, a plain reconnect, or an update. */
function serviceWaitingState(
  holds: ReadonlyMap<string, ServiceHold>,
): false | "waiting" | "updating" {
  let state: false | "waiting" = false;
  for (const held of holds.values()) {
    if (held.maintenance) return "updating";
    state = "waiting";
  }
  return state;
}

/** Longest pause between automatic retries of a send held by an update. */
const SERVICE_SEND_RETRY_MAX_DELAY_MS = 8_000;
/**
 * How long the offline queue waits for its check of an unconfirmed send. The
 * check holds every message behind it, and a read caught by a connection
 * change can otherwise wait for good; a check that misses this waits for the
 * connection like one that failed. Writes already have the SDK's limit.
 */
const OFFLINE_QUEUE_CHECK_DEADLINE_MS = 15_000;
/**
 * How long the box must stay empty before a message taken back to edit stops
 * holding the ones behind it (clearing the box to retype it keeps its place).
 */
const EDIT_RELEASE_AFTER_EMPTY_MS = 60_000;

export type ComposerControllerState = ComposerState & {
  policy: ComposerPolicy | null;
  sendPolicy: ComposerPolicy | null;
  setModel: (model: string) => void;
  setReasoningEffort: (effort: ReasoningEffort) => void;
  setLatencyMode: (mode: LatencyMode) => void;
};

export type ComposerSteeringState = {
  phase: "submitting" | "accepted" | "failed";
  text: string;
  clientEventId: string | null;
  triggerEventId: string | null;
  turnId: string | null;
  /** True only when the accepted Steer durably interrupted a live attempt. */
  stoppingPreviousAttempt?: boolean | undefined;
  error?: string | undefined;
  outcomeUnknown?: boolean | undefined;
};

const STEERING_SETTLEMENT_EVENT_TYPES = new Set([
  "turn.started",
  "turn.completed",
  "turn.failed",
  "turn.cancelled",
  "turn.superseded",
]);

function isSteeringSettlementEvent(event: SessionEvent): boolean {
  return STEERING_SETTLEMENT_EVENT_TYPES.has(event.type);
}

function steeringAcceptedEvent(
  steering: ComposerSteeringState,
  events: readonly SessionEvent[],
): SessionEvent | undefined {
  return events.find(
    (event) =>
      event.type === "user.message" &&
      steering.clientEventId !== null &&
      event.clientEventId === steering.clientEventId,
  );
}

function promptTurnIdForTrigger(
  triggerEventId: string | null | undefined,
  events: readonly SessionEvent[],
): string | null {
  if (!triggerEventId) return null;
  const queued = events.find((event) => {
    if (event.type !== "turn.queued") return false;
    const payload = event.payload;
    return (
      typeof payload === "object" &&
      payload !== null &&
      "triggerEventId" in payload &&
      payload.triggerEventId === triggerEventId
    );
  });
  if (!queued) return null;
  if (queued.turnId) return queued.turnId;
  const payload = queued.payload;
  return typeof payload === "object" &&
    payload !== null &&
    "turnId" in payload &&
    typeof payload.turnId === "string"
    ? payload.turnId
    : null;
}

function steeringSettledByEvents(
  steering: ComposerSteeringState,
  events: readonly SessionEvent[],
): boolean {
  const acceptedEventId =
    steering.triggerEventId ?? steeringAcceptedEvent(steering, events)?.id ?? null;
  return events.some((event) => {
    if (steering.turnId && event.turnId === steering.turnId && isSteeringSettlementEvent(event)) {
      return true;
    }
    if (event.type !== "turn.started" || !acceptedEventId) return false;
    const payload = event.payload;
    return (
      typeof payload === "object" &&
      payload !== null &&
      "triggerEventId" in payload &&
      payload.triggerEventId === acceptedEventId
    );
  });
}

/**
 * Why each unsent message waits, in order: the first one held for a
 * connection waits for it; everything behind it, or behind a failed message
 * (or one being edited), waits its turn.
 */
function optimisticSendWaiting(
  operations: readonly OptimisticSendOperation[],
  holds: ReadonlyMap<string, { offline: boolean }>,
): Map<string, "connection" | "earlier"> {
  const waiting = new Map<string, "connection" | "earlier">();
  let blocked = false;
  for (const operation of operations) {
    if (operation.state === "failed") {
      blocked = true;
      continue;
    }
    if (operation.state !== "sending") continue;
    if (blocked) {
      waiting.set(operation.clientEventId, "earlier");
    } else if (holds.get(operation.clientEventId)?.offline ?? operation.heldOffline === true) {
      blocked = true;
      waiting.set(operation.clientEventId, "connection");
    }
  }
  return waiting;
}

function reconcileOptimisticSendFromEvents(
  operation: OptimisticSendOperation,
  events: readonly SessionEvent[],
): { operation: OptimisticSendOperation; admitted: boolean; settled: boolean } {
  const accepted = events.find(
    (event) => event.type === "user.message" && event.clientEventId === operation.clientEventId,
  );
  const triggerEventId = operation.triggerEventId ?? accepted?.id ?? null;
  const turnId = operation.turnId ?? promptTurnIdForTrigger(triggerEventId, events);
  const acceptedRouting = promptRoutingFromAcceptedEvent(accepted ?? null);
  const destination =
    acceptedRouting === "queued_for_execution"
      ? "queue"
      : acceptedRouting === "accepted_for_execution" || acceptedRouting === "accepted_for_steering"
        ? "chat"
        : operation.destination;
  const needsAdmissionUpdate =
    accepted !== undefined &&
    (operation.state !== "queued" ||
      operation.destination !== destination ||
      operation.triggerEventId !== triggerEventId ||
      operation.turnId !== turnId ||
      operation.error !== undefined ||
      operation.outcomeUnknown !== false);
  const reconciled: OptimisticSendOperation = needsAdmissionUpdate
    ? {
        ...operation,
        state: "queued",
        destination,
        triggerEventId,
        turnId,
        error: undefined,
        outcomeUnknown: false,
      }
    : operation;
  const withdrawnFromQueue = events.some((event) => {
    if (event.type !== "session.queue.changed" || !turnId) return false;
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
    const record = payload as Record<string, unknown>;
    return (
      record.turnId === turnId && (record.operation === "edit" || record.operation === "delete")
    );
  });
  return {
    operation: reconciled,
    admitted: accepted !== undefined,
    // Edit/Delete atomically withdraw the queued turn. Keeping its optimistic
    // send alive after that point lets its old `newerShadow` become the newest
    // composer draft again when a later turn settles, duplicating submitted
    // text. The queue mutation is the durable terminal fact for this send.
    settled:
      withdrawnFromQueue ||
      steeringSettledByEvents(
        {
          phase: "accepted",
          text: reconciled.text,
          clientEventId: reconciled.clientEventId,
          triggerEventId: reconciled.triggerEventId ?? null,
          turnId: reconciled.turnId ?? null,
        },
        events,
      ),
  };
}

/** What the composer holds between renders: the text, the draft it is saved to, sends in flight and the session's control state. */
function useComposerFields({
  sessionId,
  options,
  t,
  persistence,
  durableDrafts,
  targetKey,
  initialPendingOperation,
  initialOptimisticSends,
  initialShadow,
}: {
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  persistence: string;
  durableDrafts: boolean;
  targetKey: string;
  initialPendingOperation: PendingComposerOperation | null;
  initialOptimisticSends: OptimisticSendOperation[];
  initialShadow: ComposerDraftShadow | undefined;
}) {
  const [value, setValue] = useState(() => initialShadow?.text ?? "");
  const [annotations, setAnnotations] = useState<DraftTimelineAnnotation[]>(
    () => initialShadow?.annotations ?? [],
  );
  const [annotationReviewTargetId, setAnnotationReviewTargetId] = useState<string | null>(null);
  // Keep rendered state behind the committed target identity for one frame:
  // a parent may switch sessionId without remounting this public hook.
  const [stateTargetKey, setStateTargetKey] = useState(targetKey);
  const [sending, setSending] = useState(false);
  const [optimisticSends, setOptimisticSends] =
    useState<OptimisticSendOperation[]>(initialOptimisticSends);
  const [steering, setSteering] = useState<ComposerSteeringState | null>(() =>
    initialPendingOperation?.delivery === "steer"
      ? {
          phase: "failed",
          text: initialPendingOperation.input.text,
          clientEventId: initialPendingOperation.input.clientEventId ?? null,
          triggerEventId: null,
          turnId: null,
          error: t("hooks.useComposer.notConfirmedRetryToCheck"),
          outcomeUnknown: true,
        }
      : null,
  );
  const [pausing, setPausing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopConfirmation, setStopConfirmation] = useState<ComposerStopConfirmation | null>(null);
  const stopConfirmationReasonRef = useRef<string | undefined>(undefined);
  const [acceptedControl, setAcceptedControl] = useState<EffectiveSessionControl | null>(null);
  const [resuming, setResuming] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  // Background draft reads recover independently of Send/Steer/control failures.
  const [draftReadError, setDraftReadError] = useState<Error | null>(null);
  // The first read of the saved draft failed and a retry is scheduled: the
  // draft is still on its way, so an early Send keeps waiting for it.
  const [draftHydrationRetrying, setDraftHydrationRetrying] = useState(false);
  const [draft, setDraft] = useState<ComposerDraft | null>(null);
  const [draftLoading, setDraftLoading] = useState(Boolean(sessionId) && durableDrafts);
  const [draftSaving, setDraftSaving] = useState(false);
  const [draftConflict, setDraftConflict] = useState<Error | null>(null);
  const [policy, setPolicy] = useState<ComposerPolicy | null>(
    () => initialShadow?.policy ?? options.initialPolicy ?? null,
  );
  const [restoredResources, setRestoredResources] = useState<ResourceRef[]>(
    () => initialShadow?.resources ?? [],
  );
  const pendingOperationRef = useRef<PendingComposerOperation | null>(initialPendingOperation);
  const optimisticSendsRef = useRef<OptimisticSendOperation[]>(initialOptimisticSends);
  const optimisticProcessorBusyRef = useRef(false);
  // Sends held while Opengeni is updating: first calm failure, attempts and
  // the next retry time, keyed by client event ID. Never persisted: a
  // remount retries a restored send through its ordinary reconciliation.
  // `offline` marks a send held because the device has no connection.
  const serviceWaitRef = useRef(new Map<string, ServiceHold>());
  const serviceRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the device last said its connection is back (offline queue only). */
  const connectionBackAtRef = useRef(0);
  const processOptimisticSendsRef = useRef<() => void>(() => undefined);
  const [serviceWaiting, setServiceWaiting] = useState<false | "waiting" | "updating">(false);
  // Bumped to re-run autosave once Opengeni answers again after an update.
  const [autosaveRetry, setAutosaveRetry] = useState(0);
  const optimisticCallbackIdsRef = useRef(new Set<string>());
  const steeringSettlementEventsRef = useRef<SessionEvent[]>([]);
  const steeringRef = useRef(steering);
  const steeringOccurredAtRef = useRef(new Date().toISOString());
  const pendingClientEventId = useRef<string | null>(
    initialPendingOperation?.input.clientEventId ?? null,
  );
  const valueRef = useRef(initialShadow?.text ?? "");
  // Dictations taken into this chat whose text is in the box: the next Send
  // of the box's text names them. Emptying the box forgets them.
  const dictationIdsRef = useRef<string[]>([]);
  const annotationsRef = useRef<DraftTimelineAnnotation[]>(initialShadow?.annotations ?? []);
  const policyRef = useRef<ComposerPolicy | null>(
    initialShadow?.policy ?? options.initialPolicy ?? null,
  );
  // True once the person picks a model, effort or speed in this composer (or
  // adopts a draft that holds such a pick). Until then the composer follows
  // the chat's own settings: `policy` shows them, and saves and sends carry
  // none, so a change made elsewhere (for example by the agent) is what the
  // next message uses. Only the caller-controlled `disabled` mode treats its
  // initial policy as a pick. A local draft follows the session by default.
  const policyPickedRef = useRef(persistence === "disabled" || initialShadow?.policy !== undefined);
  const [policyPicked, setPolicyPicked] = useState(policyPickedRef.current);
  const draftRef = useRef<ComposerDraft | null>(null);
  const restoredResourcesRef = useRef<ResourceRef[]>(initialShadow?.resources ?? []);
  const localEditRevision = useRef(initialShadow ? 1 : 0);
  const targetGeneration = useRef(0);
  const draftReadGeneration = useRef(0);
  const draftReadInFlightRef = useRef<string | null>(null);
  // A soft reload asked for while a read was running: that read may predate
  // the change that prompted it, so one more read follows it.
  const draftRereadPendingRef = useRef<string | null>(null);
  const draftReadAbortRef = useRef<AbortController | null>(null);
  // The last read of the saved draft was refused for good (not retried), so
  // a send waiting for that draft would wait forever. Cleared by a read that
  // succeeds or will be retried.
  const draftReadRefusedRef = useRef<Error | null>(null);
  const draftReadRetryRef = useRef<{
    targetKey: string;
    failures: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ targetKey, failures: 0, timer: null });
  const lastSavedSignature = useRef<string | null>(null);
  // The newest draft revision whose content this page saved or showed. A
  // read while someone types here moves the save base (`draftRef`) to another
  // device's newer draft without showing it; Send then goes ahead from this
  // revision instead, so the server keeps that draft (`sendDraftBasis`).
  const sendBasisRef = useRef<number | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  // A model, effort or speed pick is one deliberate click, not typing: it is
  // saved without the typing pause, so clicking another chat right after it
  // still keeps it.
  const savePickPromptlyRef = useRef(false);
  // The edit autosave has not saved yet (it waits for the typing pause).
  // Leaving the chat, for another chat or by unmounting, saves it instead of
  // dropping it.
  const unsavedDraftRef = useRef<UnsavedComposerDraft | null>(null);
  // This composer's latest accepted save per chat, so a save on leaving can
  // follow one still under way.
  const settledWritesRef = useRef(new Map<string, SettledDraftWrite>());
  // Set once the server refuses a Send because it is not the saved draft.
  // Only a server older than "Send wins" does that; for it a durable Send
  // saves the draft before it submits.
  const draftFencedSendRef = useRef(false);
  // A draft save of this page's went out and no answer came back: the server
  // may hold it as a revision this page never saw. Until a save is answered,
  // Send saves first, so that write is taken as this page's own and not kept
  // as another device's newer draft.
  const draftWriteUnconfirmedRef = useRef(false);
  // A send kept as the draft (see `keepUndeliveredSendInDraft`) whose write
  // got no answer, to try again when the connection is back.
  const unkeptSendRef = useRef<{
    payload: SaveComposerDraftRequest;
    basis: number;
    owner: { targetKey: string; generation: number };
  } | null>(null);

  return {
    value,
    setValue,
    annotations,
    setAnnotations,
    annotationReviewTargetId,
    setAnnotationReviewTargetId,
    stateTargetKey,
    setStateTargetKey,
    sending,
    setSending,
    optimisticSends,
    setOptimisticSends,
    steering,
    setSteering,
    pausing,
    setPausing,
    stopping,
    setStopping,
    stopConfirmation,
    setStopConfirmation,
    stopConfirmationReasonRef,
    acceptedControl,
    setAcceptedControl,
    resuming,
    setResuming,
    error,
    setError,
    draftReadError,
    setDraftReadError,
    draftHydrationRetrying,
    setDraftHydrationRetrying,
    draft,
    setDraft,
    draftLoading,
    setDraftLoading,
    draftSaving,
    setDraftSaving,
    draftConflict,
    setDraftConflict,
    policy,
    setPolicy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    connectionBackAtRef,
    processOptimisticSendsRef,
    serviceWaiting,
    setServiceWaiting,
    autosaveRetry,
    setAutosaveRetry,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    steeringRef,
    steeringOccurredAtRef,
    pendingClientEventId,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
    draftReadGeneration,
    draftReadInFlightRef,
    draftRereadPendingRef,
    draftReadAbortRef,
    draftReadRefusedRef,
    draftReadRetryRef,
    lastSavedSignature,
    sendBasisRef,
    saveChain,
    savePickPromptlyRef,
    unsavedDraftRef,
    settledWritesRef,
    draftFencedSendRef,
    draftWriteUnconfirmedRef,
    unkeptSendRef,
  };
}

type ComposerFields = ReturnType<typeof useComposerFields>;

/** The latest options, readable from callbacks that outlive a render. */
function useComposerSettings({
  fields,
  options,
  targetKey,
}: {
  fields: ComposerFields;
  options: UseComposerOptions;
  targetKey: string;
}) {
  const { steering, steeringRef } = fields;

  // Read through refs: hosts pass these inline, so they are new on every
  // render. Callbacks and effects built on them must not change (or run
  // again) with each render; a draft read in such an effect re-rendered the
  // host, which made a new callback and read again, about twice a second.
  const onSentRef = useRef(options.onSent);
  onSentRef.current = options.onSent;
  const onSubmittedRef = useRef(options.onSubmitted);
  onSubmittedRef.current = options.onSubmitted;
  const onSent = useCallback((text: string, input: SendMessageInput) => {
    notifyComposerObserver(onSentRef.current, text, input);
  }, []);
  const onSubmitted = useCallback((text: string, input: SendMessageInput) => {
    notifyComposerObserver(onSubmittedRef.current, text, input);
  }, []);
  const onDeliveryErrorRef = useRef(options.onDeliveryError);
  onDeliveryErrorRef.current = options.onDeliveryError;
  const reviseRefusedAccountsRef = useRef(options.reviseRefusedAccounts);
  reviseRefusedAccountsRef.current = options.reviseRefusedAccounts;
  useLayoutEffect(() => {
    steeringRef.current = steering;
  }, [steering, steeringRef]);
  // Read through a ref so a new extras closure (created every render by
  // callers passing inline functions) does not invalidate `send`.
  const sendExtrasRef = useRef(options.sendExtras);
  sendExtrasRef.current = options.sendExtras;
  const prepareContextRef = useRef(options.prepareModelContext);
  prepareContextRef.current = options.prepareModelContext;
  const dispatchingContext = useRef<string | undefined>(undefined);
  const preparationOwner = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    preparationOwner.current = controller;
    return () => controller.abort();
  }, [targetKey]);
  const restoreHostAttachmentRef = useRef(options.restoreHostAttachment);
  restoreHostAttachmentRef.current = options.restoreHostAttachment;
  const sendDestinationRef = useRef(options.sendDestination);
  sendDestinationRef.current = options.sendDestination;
  const busySend: ComposerBusySend = options.busySend ?? "queue";
  const busySendRef = useRef(busySend);
  busySendRef.current = busySend;
  // Set once the server refuses `steer_or_send` (older than it).
  const steerOrSendUnsupportedRef = useRef(false);
  const singleSend = busySend === "steer" && options.offerQueue !== true;
  const sendBlockedRef = useRef(options.sendBlocked);
  sendBlockedRef.current = options.sendBlocked;
  // Who is viewing decides a credit refusal's fix, without invalidating `send`.
  const canBuyCreditsRef = useRef(options.canBuyCredits ?? true);
  canBuyCreditsRef.current = options.canBuyCredits ?? true;
  const offlineSendQueue = options.offlineSendQueue === true;
  const offlineSendQueueRef = useRef(offlineSendQueue);
  offlineSendQueueRef.current = offlineSendQueue;
  // An unmounted composer never writes the chat's unsent messages again: a
  // newer mount for the same chat owns them and reconciles what this one
  // left in flight.
  const disposedRef = useRef(false);
  // Aborts what this mount still waits for when it unmounts.
  const disposeAbortRef = useRef<AbortController | null>(null);

  return {
    onSent,
    onSubmitted,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    prepareContextRef,
    dispatchingContext,
    preparationOwner,
    restoreHostAttachmentRef,
    sendDestinationRef,
    busySend,
    busySendRef,
    steerOrSendUnsupportedRef,
    singleSend,
    sendBlockedRef,
    canBuyCreditsRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
    disposeAbortRef,
  };
}

type ComposerSettings = ReturnType<typeof useComposerSettings>;

/** Loading the saved draft, following changes from elsewhere and applying them to the text. */
function useDraftLoading({
  fields,
  settings,
  sessionId,
  options,
  t,
  showPurchasePrompts,
  client,
  workspaceId,
  registerSessionReconciler,
  workspaceDraftsEvent,
  persistence,
  durableDrafts,
  localDraft,
  targetKey,
  pendingOperationKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  showPurchasePrompts: boolean;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  registerSessionReconciler: (
    sessionId: string,
    key: string,
    reconcile: () => Promise<void>,
  ) => () => void;
  workspaceDraftsEvent: WorkspaceDraftsChangedEvent | null | undefined;
  persistence: string;
  durableDrafts: boolean;
  localDraft: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    value,
    setValue,
    annotations,
    setAnnotations,
    setAnnotationReviewTargetId,
    setStateTargetKey,
    setSending,
    setOptimisticSends,
    steering,
    setSteering,
    setPausing,
    setStopConfirmation,
    acceptedControl,
    setAcceptedControl,
    setResuming,
    setError,
    setDraftReadError,
    setDraftHydrationRetrying,
    setDraft,
    setDraftLoading,
    setDraftSaving,
    setDraftConflict,
    setPolicy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    setServiceWaiting,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    steeringRef,
    pendingClientEventId,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
    draftReadGeneration,
    draftReadInFlightRef,
    draftRereadPendingRef,
    draftReadAbortRef,
    draftReadRefusedRef,
    draftReadRetryRef,
    lastSavedSignature,
    sendBasisRef,
    saveChain,
    savePickPromptlyRef,
    unsavedDraftRef,
    settledWritesRef,
    draftWriteUnconfirmedRef,
  } = fields;
  const { sendExtrasRef, canBuyCreditsRef, offlineSendQueueRef, disposedRef, disposeAbortRef } =
    settings;

  useEffect(() => {
    disposedRef.current = false;
    const dispose = new AbortController();
    disposeAbortRef.current = dispose;
    return () => {
      disposedRef.current = true;
      dispose.abort();
    };
  }, [disposedRef, disposeAbortRef]);
  // The storage this mount reads and writes its unsent messages in. A host
  // that swaps storage per signed-in account (React Native) can install the
  // next account's before this mount's last request settles; nothing this
  // mount still writes may land in that account's storage.
  const [storageOwner] = useState(pendingComposerStorage);
  const ownsStorage = useCallback(
    (): boolean => pendingComposerStorage() === storageOwner,
    [storageOwner],
  );
  const confirmContext = useCallback(
    async (
      kind: "queue" | "pending",
      input: SendMessageInput,
      generation: number,
      revision?: number,
    ) => {
      const key = pendingOperationKey;
      const live = () =>
        ownsStorage() && !disposedRef.current && targetGeneration.current === generation;
      if (key && storageOwner?.confirmItem && live()) {
        const queued = kind === "queue";
        const storageKey = queued ? optimisticSendStorageKey(key) : pendingComposerStorageKey(key);
        try {
          // Confirm the actual credential-free serialized record. A write can
          // fail before reaching the adapter, leaving an older value here.
          const serialized = storageOwner.getItem(storageKey);
          const stored = serialized ? JSON.parse(serialized) : null;
          const operation = queued
            ? (stored as StoredOptimisticSendOperation[]).find(
                (entry) => entry.clientEventId === input.clientEventId,
              )
            : (stored as StoredPendingComposerOperation);
          if (
            serialized &&
            operation?.contextSnapshot &&
            operation.input.clientEventId === input.clientEventId &&
            operation.input.modelContext === input.modelContext &&
            ("state" in operation
              ? operation.expectedDraftRevision
              : operation.input.expectedDraftRevision) === revision &&
            (await storageOwner.confirmItem(storageKey, serialized)) &&
            live()
          )
            return;
        } catch {
          // Storage failures are not network failures. Keep the row for Retry.
        }
      }
      throw new ComposerStateError(t("interactiveAnswer.sendFailed"));
    },
    [ownsStorage, pendingOperationKey, storageOwner, t, disposedRef, targetGeneration],
  );
  const showPurchasePromptsRef = useRef(showPurchasePrompts);
  showPurchasePromptsRef.current = showPurchasePrompts;
  const effectiveControlRef = useRef<EffectiveSessionControl | null>(
    acceptedControl ?? options.effectiveControl ?? null,
  );
  effectiveControlRef.current = acceptedControl ?? options.effectiveControl ?? null;
  const liveExtrasVersion = JSON.stringify(resolveSendExtras(options.sendExtras));

  // A composer is bound to one session: switching targets must not leak the
  // previous session's draft, error, or retry idempotency key.
  const targetKeyRef = useRef(targetKey);
  useLayoutEffect(() => {
    if (targetKeyRef.current === targetKey) return;
    saveLeftDraft(unsavedDraftRef, settledWritesRef.current, saveChain.current);
    if (draftReadRetryRef.current.timer !== null) {
      clearTimeout(draftReadRetryRef.current.timer);
    }
    draftReadAbortRef.current?.abort();
    draftReadAbortRef.current = null;
    draftReadRefusedRef.current = null;
    draftReadRetryRef.current = { targetKey, failures: 0, timer: null };
    targetKeyRef.current = targetKey;
    targetGeneration.current += 1;
    setStopConfirmation(null);
    draftReadGeneration.current += 1;
    pendingOperationRef.current = restorePendingComposerOperation(pendingOperationKey);
    const restoredOptimisticSends = restoreOptimisticSendOperations(
      t,
      pendingOperationKey,
      canBuyCreditsRef.current,
      showPurchasePromptsRef.current,
      offlineSendQueueRef.current,
    );
    optimisticSendsRef.current = restoredOptimisticSends;
    optimisticProcessorBusyRef.current = false;
    serviceWaitRef.current = new Map();
    if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
    serviceRetryTimerRef.current = null;
    setServiceWaiting(false);
    optimisticCallbackIdsRef.current = new Set();
    steeringSettlementEventsRef.current = [];
    pendingClientEventId.current = pendingOperationRef.current?.input.clientEventId ?? null;
    const shadow =
      pendingOperationRef.current?.newerShadow ??
      restoredOptimisticSends.at(-1)?.newerShadow ??
      initialComposerShadow(options.initialDraft);
    localEditRevision.current = shadow ? 1 : 0;
    valueRef.current = shadow?.text ?? "";
    annotationsRef.current = shadow?.annotations ?? [];
    policyRef.current = shadow?.policy ?? options.initialPolicy ?? null;
    policyPickedRef.current = persistence === "disabled" || shadow?.policy !== undefined;
    setPolicyPicked(policyPickedRef.current);
    draftRef.current = null;
    sendBasisRef.current = null;
    draftWriteUnconfirmedRef.current = false;
    restoredResourcesRef.current = shadow?.resources ?? [];
    lastSavedSignature.current = null;
    savePickPromptlyRef.current = false;
    // Old saves may still be awaiting the network. Their generation fence
    // prevents settlement, and a fresh chain avoids blocking this target.
    saveChain.current = Promise.resolve();
    setStateTargetKey(targetKey);
    setValue(shadow?.text ?? "");
    setAnnotations(shadow?.annotations ?? []);
    setPolicy(policyRef.current);
    setAnnotationReviewTargetId(null);
    setSending(false);
    setOptimisticSends(restoredOptimisticSends);
    setSteering(
      pendingOperationRef.current?.delivery === "steer"
        ? {
            phase: "failed",
            text: pendingOperationRef.current.input.text,
            clientEventId: pendingOperationRef.current.input.clientEventId ?? null,
            triggerEventId: null,
            turnId: null,
            error: t("hooks.useComposer.notConfirmedRetryToCheck"),
            outcomeUnknown: true,
          }
        : null,
    );
    setPausing(false);
    setAcceptedControl(null);
    setResuming(false);
    setError(null);
    setDraftReadError(null);
    setDraftHydrationRetrying(false);
    setDraft(null);
    setDraftLoading(Boolean(sessionId) && durableDrafts);
    setDraftSaving(false);
    setDraftConflict(null);
    setRestoredResources(shadow?.resources ?? []);
  }, [
    durableDrafts,
    options.initialPolicy,
    options.initialDraft,
    pendingOperationKey,
    persistence,
    sessionId,
    targetKey,
    t,
    unsavedDraftRef,
    settledWritesRef,
    saveChain,
    draftReadRetryRef,
    draftReadAbortRef,
    draftReadRefusedRef,
    targetGeneration,
    setStopConfirmation,
    draftReadGeneration,
    pendingOperationRef,
    canBuyCreditsRef,
    offlineSendQueueRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    setServiceWaiting,
    optimisticCallbackIdsRef,
    steeringSettlementEventsRef,
    pendingClientEventId,
    localEditRevision,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    sendBasisRef,
    draftWriteUnconfirmedRef,
    restoredResourcesRef,
    lastSavedSignature,
    savePickPromptlyRef,
    setStateTargetKey,
    setValue,
    setAnnotations,
    setPolicy,
    setAnnotationReviewTargetId,
    setSending,
    setOptimisticSends,
    setSteering,
    setPausing,
    setAcceptedControl,
    setResuming,
    setError,
    setDraftReadError,
    setDraftHydrationRetrying,
    setDraft,
    setDraftLoading,
    setDraftSaving,
    setDraftConflict,
    setRestoredResources,
  ]);
  // The local draft follows the conversation's current model settings until
  // the viewer picks an override. It need not read an owner's server draft.
  useLayoutEffect(() => {
    if (!localDraft || policyPickedRef.current) return;
    const next = options.initialPolicy ?? null;
    if (next ? samePolicy(policyRef.current, next) : policyRef.current === null) return;
    policyRef.current = next;
    setPolicy(next);
  }, [localDraft, options.initialPolicy, targetKey, policyPickedRef, policyRef, setPolicy]);
  useEffect(
    () => () => {
      saveLeftDraft(unsavedDraftRef, settledWritesRef.current, saveChain.current);
      if (draftReadRetryRef.current.timer !== null) {
        clearTimeout(draftReadRetryRef.current.timer);
      }
      if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
      serviceRetryTimerRef.current = null;
      targetGeneration.current += 1;
      draftReadGeneration.current += 1;
      draftReadInFlightRef.current = null;
      draftRereadPendingRef.current = null;
      draftReadAbortRef.current?.abort();
      draftReadAbortRef.current = null;
    },
    [
      unsavedDraftRef,
      settledWritesRef,
      saveChain,
      draftReadRetryRef,
      serviceRetryTimerRef,
      targetGeneration,
      draftReadGeneration,
      draftReadInFlightRef,
      draftRereadPendingRef,
      draftReadAbortRef,
    ],
  );

  const setOptimisticDraftShadow = useCallback(
    (shadow: ComposerDraftShadow): void => {
      if (optimisticSendsRef.current.length === 0 || disposedRef.current || !ownsStorage()) {
        return;
      }
      const next = optimisticSendsRef.current.map((operation) => ({
        ...operation,
        newerShadow: {
          text: shadow.text,
          resources: [...shadow.resources],
          annotations: cloneAnnotations(shadow.annotations),
          ...(shadow.policy ? { policy: { ...shadow.policy } } : {}),
        },
      }));
      optimisticSendsRef.current = next;
      rememberOptimisticSendOperations(pendingOperationKey, next);
      setOptimisticSends(next);
    },
    [ownsStorage, pendingOperationKey, optimisticSendsRef, disposedRef, setOptimisticSends],
  );

  const applyDraft = useCallback(
    (next: ComposerDraft): void => {
      if (targetKeyRef.current !== targetKey) return;
      if (!durableDrafts) {
        const nextPolicy = policyFromDraft(next);
        localEditRevision.current += 1;
        valueRef.current = next.text;
        annotationsRef.current = next.annotations ?? [];
        policyRef.current = nextPolicy;
        restoredResourcesRef.current = next.resources;
        draftRef.current = null;
        sendBasisRef.current = null;
        lastSavedSignature.current = null;
        setDraft(null);
        setValue(next.text);
        setAnnotations(next.annotations ?? []);
        setPolicy(nextPolicy);
        setRestoredResources(next.resources);
        pendingOperationRef.current = updatePendingComposerShadow(
          pendingOperationKey,
          pendingOperationRef.current,
          {
            text: next.text,
            resources: mergeResources(
              next.resources,
              resolveSendExtras(sendExtrasRef.current).resources ?? [],
            ),
            annotations: next.annotations ?? [],
            policy: nextPolicy,
          },
        );
        setOptimisticDraftShadow({
          text: next.text,
          resources: mergeResources(
            next.resources,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next.annotations ?? [],
          policy: nextPolicy,
        });
        setDraftConflict(null);
        return;
      }
      const nextPolicy = policyFromDraft(next);
      valueRef.current = next.text;
      annotationsRef.current = next.annotations ?? [];
      policyRef.current = nextPolicy;
      policyPickedRef.current = !next.policyFollowsSession;
      setPolicyPicked(policyPickedRef.current);
      draftRef.current = next;
      sendBasisRef.current = next.revision;
      restoredResourcesRef.current = next.resources;
      lastSavedSignature.current = draftSignature(draftPayload(next));
      localEditRevision.current += 1;
      setDraft(next);
      setValue(next.text);
      setAnnotations(next.annotations ?? []);
      setPolicy(nextPolicy);
      setRestoredResources(next.resources);
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: next.text,
          resources: mergeResources(
            next.resources,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next.annotations ?? [],
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: next.text,
        resources: mergeResources(
          next.resources,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: next.annotations ?? [],
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setDraftConflict(null);
    },
    [
      durableDrafts,
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      localEditRevision,
      valueRef,
      annotationsRef,
      policyRef,
      restoredResourcesRef,
      draftRef,
      sendBasisRef,
      lastSavedSignature,
      setDraft,
      setValue,
      setAnnotations,
      setPolicy,
      setRestoredResources,
      pendingOperationRef,
      sendExtrasRef,
      setDraftConflict,
      policyPickedRef,
      setPolicyPicked,
    ],
  );

  /**
   * A Send that goes ahead from an older revision leaves another device's
   * newer draft in place. The box the Send emptied is not an edit, so
   * autosave must not save it over that draft, even if the Send then fails.
   * Typing here afterwards is saved as usual.
   */
  const keepNewerDraftAfterSend = useCallback((): void => {
    const base = draftRef.current;
    if (
      !base ||
      !policyRef.current ||
      valueRef.current !== "" ||
      restoredResourcesRef.current.length > 0 ||
      annotationsRef.current.length > 0
    ) {
      return;
    }
    // From the refs: a Send runs from an older render's callbacks.
    lastSavedSignature.current = draftSignature(
      composerDraftPayload(
        base,
        valueRef.current,
        restoredResourcesRef.current,
        annotationsRef.current,
        pickedPolicy(policyPickedRef, policyRef),
        resolveSendExtras(sendExtrasRef.current).resources ?? [],
      ),
    );
  }, [
    draftRef,
    policyRef,
    valueRef,
    restoredResourcesRef,
    annotationsRef,
    lastSavedSignature,
    policyPickedRef,
    sendExtrasRef,
  ]);

  const loadDraft = useCallback(
    async (replaceLocal: boolean): Promise<void> => {
      if (targetKeyRef.current !== targetKey) return;
      if (!sessionId || !durableDrafts) {
        setDraftLoading(false);
        setDraftReadError(null);
        setDraftHydrationRetrying(false);
        return;
      }
      let retry = draftReadRetryRef.current;
      if (retry.targetKey !== targetKey) {
        if (retry.timer !== null) clearTimeout(retry.timer);
        retry = { targetKey, failures: 0, timer: null };
        draftReadRetryRef.current = retry;
      }
      const scheduleRetry = (): void => {
        if (retry.timer !== null) return;
        retry.timer = setTimeout(
          () => {
            if (draftReadRetryRef.current !== retry || targetKeyRef.current !== targetKey) return;
            retry.timer = null;
            void loadDraft(false);
          },
          Math.min(25_000, 1_000 * 2 ** (retry.failures - 1)) * (0.8 + Math.random() * 0.4),
        );
      };
      if (!replaceLocal && retry.timer !== null) return;
      if (draftReadInFlightRef.current === targetKey) {
        if (!replaceLocal) draftRereadPendingRef.current = targetKey;
        return;
      }
      if (retry.timer !== null) {
        clearTimeout(retry.timer);
        retry.timer = null;
      }
      draftReadInFlightRef.current = targetKey;
      const generation = targetGeneration.current;
      const readTicket = ++draftReadGeneration.current;
      const requestAbort = new AbortController();
      draftReadAbortRef.current?.abort();
      draftReadAbortRef.current = requestAbort;
      const localAtStart = localEditRevision.current;
      const baseAtStart = draftRef.current;
      const policyAtStart = policyRef.current;
      const localSignatureAtStart = baseAtStart
        ? policyAtStart
          ? draftSignature(
              composerDraftPayload(
                baseAtStart,
                valueRef.current,
                restoredResourcesRef.current,
                annotationsRef.current,
                pickedPolicy(policyPickedRef, policyRef),
                resolveSendExtras(sendExtrasRef.current).resources ?? [],
              ),
            )
          : null
        : null;
      const localWasDirtyAtStart =
        localSignatureAtStart === null
          ? localAtStart !== 0
          : localSignatureAtStart !== lastSavedSignature.current;
      // Only blank the picker on first hydrate / hard reload. Reconcile and
      // event-triggered soft reloads (loadOlder SSE reconnect) must not flicker
      // draftLoading — stale-while-revalidate keeps the settled UI mounted.
      const showLoading = replaceLocal || draftRef.current === null;
      if (showLoading) {
        setDraftLoading(true);
      }
      try {
        // A save from the composer that just left this chat goes first, so
        // coming straight back reads the edit it carries.
        const leftSave = leftDraftSaves.get(`${workspaceId}\u0000${sessionId}`);
        if (leftSave) await Promise.race([leftSave, delay(LEFT_DRAFT_SAVE_WAIT_MS)]);
        const fetched = await client.getComposerDraft(workspaceId, sessionId, {
          signal: requestAbort.signal,
        });
        if (
          generation !== targetGeneration.current ||
          targetKeyRef.current !== targetKey ||
          readTicket !== draftReadGeneration.current
        ) {
          return;
        }
        if (retry.timer !== null) clearTimeout(retry.timer);
        retry.failures = 0;
        retry.timer = null;
        // Recovery also counts when the server returns the same draft revision.
        draftReadRefusedRef.current = null;
        setDraftReadError(null);
        setDraftHydrationRetrying(false);
        const currentRevision = draftRef.current?.revision ?? -1;
        // A composer that follows the chat's settings shows the server's
        // current ones (the person has not picked any here).
        const adoptFetchedPolicy = (): void => {
          const fetchedPolicy = policyFromDraft(fetched);
          policyPickedRef.current = !fetched.policyFollowsSession;
          setPolicyPicked(policyPickedRef.current);
          if (samePolicy(policyRef.current, fetchedPolicy)) return;
          policyRef.current = fetchedPolicy;
          setPolicy(fetchedPolicy);
        };
        // Reconnect and client-generation effects can legitimately ask for the
        // draft again. A same-revision response is not new authority: publishing
        // its freshly decoded object back into React creates a response -> render
        // -> read feedback loop. Hard reload remains the explicit exception.
        if (replaceLocal || fetched.revision > currentRevision) {
          // A fetched draft that is empty or holds this page's own write has
          // nothing of another device's that a Send from it could clear
          // unseen. Neither does the first read in the usual case; if
          // something is typed before it lands, autosave saves over it
          // anyway (last-writer-wins).
          const fetchedIsSendBasis =
            currentRevision === -1 ||
            !composerDraftHasContent(fetched) ||
            isPageDraftWrite(
              `${workspaceId}\u0000${sessionId}`,
              draftContentKey(draftPayload(fetched)),
            );
          draftRef.current = fetched;
          setDraft(fetched);
          setDraftConflict(null);
          const shadow =
            pendingOperationRef.current?.newerShadow ??
            optimisticSendsRef.current.at(-1)?.newerShadow;
          if (shadow) {
            // The server can only know the original operation. Never replace
            // newer local edits while that operation is still uncertain.
            if (fetchedIsSendBasis) sendBasisRef.current = fetched.revision;
            valueRef.current = shadow.text;
            restoredResourcesRef.current = shadow.resources;
            annotationsRef.current = shadow.annotations;
            if (shadow.policy) {
              policyRef.current = shadow.policy;
              policyPickedRef.current = true;
              setPolicyPicked(policyPickedRef.current);
            } else if (!policyPickedRef.current) {
              adoptFetchedPolicy();
            }
            localEditRevision.current ||= 1;
            setValue(shadow.text);
            setRestoredResources(shadow.resources);
            setAnnotations(shadow.annotations);
            if (shadow.policy) setPolicy(shadow.policy);
            // A box a Send emptied while it runs is not an edit: never let
            // autosave save it over the newer draft just read, even if the
            // Send then fails, nor over a draft that keeps a send not yet
            // delivered (see `keepUndeliveredSendInDraft`), which may be
            // this page's own write from before it remounted.
            const fetchedContent = draftContentKey(draftPayload(fetched));
            const fetchedKeepsSend = [
              pendingOperationRef.current?.draftPayload,
              ...optimisticSendsRef.current.map((operation) => operation.draftPayload),
            ].some((payload) => payload && draftContentKey(payload) === fetchedContent);
            if (!fetchedIsSendBasis || fetchedKeepsSend) keepNewerDraftAfterSend();
          } else if (
            replaceLocal ||
            (!localWasDirtyAtStart && localAtStart === localEditRevision.current)
          ) {
            sendBasisRef.current = fetched.revision;
            valueRef.current = fetched.text;
            restoredResourcesRef.current = fetched.resources;
            annotationsRef.current = fetched.annotations ?? [];
            policyRef.current = policyFromDraft(fetched);
            policyPickedRef.current = !fetched.policyFollowsSession;
            setPolicyPicked(policyPickedRef.current);
            lastSavedSignature.current = draftSignature(draftPayload(fetched));
            setValue(fetched.text);
            setRestoredResources(fetched.resources);
            setAnnotations(fetched.annotations ?? []);
            setPolicy(policyRef.current);
          } else {
            // Keep the in-flight edit, but the fetched row is still the OCC
            // base. First hydrate has no local policy until this read lands;
            // without it autosave cannot persist the typed text.
            // Unless it is a send basis, Send does not name it (see
            // `sendBasisRef`).
            if (fetchedIsSendBasis) sendBasisRef.current = fetched.revision;
            lastSavedSignature.current = draftSignature(draftPayload(fetched));
            if (!policyRef.current || !policyPickedRef.current) adoptFetchedPolicy();
            if (!fetchedIsSendBasis) keepNewerDraftAfterSend();
          }
        } else if (
          fetched.revision === currentRevision &&
          fetched.policyFollowsSession &&
          !policyPickedRef.current &&
          !samePolicy(policyRef.current, policyFromDraft(fetched))
        ) {
          // The chat's settings changed without a new draft revision (for
          // example the agent switched the model). Only the shown policy moves;
          // the draft's content and save base are unchanged.
          draftRef.current = fetched;
          setDraft(fetched);
          adoptFetchedPolicy();
        }
      } catch (cause) {
        if (
          !requestAbort.signal.aborted &&
          generation === targetGeneration.current &&
          targetKeyRef.current === targetKey &&
          readTicket === draftReadGeneration.current
        ) {
          const problem = asError(cause);
          const timedOut = problem.name === "TimeoutError";
          const retried =
            timedOut ||
            cause instanceof TypeError ||
            // Also a phone's fetch, which fails without a connection with a
            // plain Error rather than a TypeError.
            isUnreachableFailure(cause) ||
            Boolean(
              cause &&
              typeof cause === "object" &&
              "retryable" in cause &&
              cause.retryable === true,
            );
          draftReadRefusedRef.current = retried ? null : problem;
          setDraftReadError(
            timedOut
              ? new ComposerStateError(t("hooks.useComposer.draftSyncTimedOutRetrying"), { cause })
              : problem,
          );
          if (retried) {
            retry.failures += 1;
            scheduleRetry();
            if (draftRef.current === null) setDraftHydrationRetrying(true);
          } else {
            if (retry.timer !== null) clearTimeout(retry.timer);
            retry.failures = 0;
            retry.timer = null;
            setDraftHydrationRetrying(false);
          }
        }
      } finally {
        if (
          generation === targetGeneration.current &&
          targetKeyRef.current === targetKey &&
          readTicket === draftReadGeneration.current
        ) {
          setDraftLoading(false);
        }
        if (draftReadInFlightRef.current === targetKey) {
          draftReadInFlightRef.current = null;
        }
        if (draftReadAbortRef.current === requestAbort) {
          draftReadAbortRef.current = null;
        }
        if (draftRereadPendingRef.current === targetKey) {
          draftRereadPendingRef.current = null;
          if (
            targetKeyRef.current === targetKey &&
            draftReadInFlightRef.current === null &&
            retry.timer === null
          ) {
            void loadDraft(false);
          }
        }
      }
    },
    [
      client,
      durableDrafts,
      keepNewerDraftAfterSend,
      sessionId,
      targetKey,
      workspaceId,
      t,
      setDraftLoading,
      setDraftReadError,
      setDraftHydrationRetrying,
      draftReadRetryRef,
      draftReadInFlightRef,
      draftRereadPendingRef,
      targetGeneration,
      draftReadGeneration,
      draftReadAbortRef,
      localEditRevision,
      draftRef,
      policyRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      policyPickedRef,
      sendExtrasRef,
      lastSavedSignature,
      draftReadRefusedRef,
      setPolicyPicked,
      setPolicy,
      setDraft,
      setDraftConflict,
      pendingOperationRef,
      optimisticSendsRef,
      sendBasisRef,
      setValue,
      setRestoredResources,
      setAnnotations,
    ],
  );

  useEffect(() => {
    if (!sessionId || !durableDrafts) {
      setDraftLoading(false);
      return;
    }
    void loadDraft(false);
  }, [durableDrafts, loadDraft, sessionId, setDraftLoading]);
  // This person's draft here changed on another of their devices. Read it
  // again: a composer that isn't being typed in shows it, one being typed in
  // keeps its text and saves on top of it (see `loadDraft`).
  useEffect(() => {
    if (
      !sessionId ||
      !durableDrafts ||
      !workspaceDraftsEvent ||
      workspaceDraftsEvent.workspaceId !== workspaceId ||
      !workspaceDraftsEvent.sessionIds.includes(sessionId)
    ) {
      return;
    }
    void loadDraft(false);
  }, [durableDrafts, loadDraft, sessionId, workspaceDraftsEvent, workspaceId]);
  // After long background / sleep the in-memory revision is often stale while
  // a prior autosave already advanced the server. Soft-reload on wake so the
  // next keystroke does not OCC against a dead revision.
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadDraft(false);
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("pageshow", onWake);
    return () => {
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("pageshow", onWake);
    };
  }, [durableDrafts, loadDraft, sessionId]);
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    return registerSessionReconciler(sessionId, "composer", async () => await loadDraft(false));
  }, [durableDrafts, loadDraft, registerSessionReconciler, sessionId]);
  const reconcileSteering = useCallback(async (): Promise<void> => {
    if (!sessionId || !steeringRef.current) return;
    const ownedTargetKey = targetKey;
    let events: SessionEvent[];
    try {
      events = await client.listEvents(workspaceId, sessionId, {
        includeTypes: [
          "user.message",
          "turn.started",
          "turn.completed",
          "turn.failed",
          "turn.cancelled",
          "turn.superseded",
        ],
        limit: 250,
        payloadMode: "full",
      });
    } catch {
      // Best effort: the live stream still settles steering when its event arrives.
      return;
    }
    if (targetKeyRef.current !== ownedTargetKey) return;
    setSteering((current) => {
      if (!current) return current;
      if (steeringSettledByEvents(current, events)) {
        steeringSettlementEventsRef.current = [];
        return null;
      }
      const accepted = steeringAcceptedEvent(current, events);
      if (!accepted || current.triggerEventId) return current;
      return {
        ...current,
        phase: "accepted",
        triggerEventId: accepted.id,
      };
    });
  }, [
    client,
    sessionId,
    targetKey,
    workspaceId,
    steeringRef,
    setSteering,
    steeringSettlementEventsRef,
  ]);
  useSessionEventTrigger(
    client,
    workspaceId,
    sessionId,
    (event) => isComposerDraftEvent(event) || isSteeringSettlementEvent(event),
    (event) => {
      if (isComposerDraftEvent(event)) void loadDraft(false);
      if (!isSteeringSettlementEvent(event)) return;
      steeringSettlementEventsRef.current = [
        ...steeringSettlementEventsRef.current.slice(-15),
        event,
      ];
      setSteering((current) => {
        if (!current || !steeringSettledByEvents(current, [event])) return current;
        steeringSettlementEventsRef.current = [];
        return null;
      });
    },
    {
      enabled: Boolean(sessionId) && (durableDrafts || steering !== null),
      ...(options.events !== undefined ? { events: options.events } : {}),
    },
    reconcileSteering,
  );

  useEffect(() => {
    if (!steering) return;
    const observed = [...(options.events ?? []), ...steeringSettlementEventsRef.current];
    if (!steeringSettledByEvents(steering, observed)) return;
    steeringSettlementEventsRef.current = [];
    setSteering(null);
  }, [options.events, steering, steeringSettlementEventsRef, setSteering]);

  useEffect(() => {
    if (!acceptedControl) return;
    const effectiveControl = options.effectiveControl;
    if (!effectiveControl || effectiveControl.controlVersion < acceptedControl.controlVersion) {
      return;
    }
    setAcceptedControl((current) => (current === acceptedControl ? null : current));
  }, [acceptedControl, options.effectiveControl, setAcceptedControl]);
  // The accepted receipt is newer than the authoritative control only until
  // that control catches up; derive it per render so a caught-up snapshot wins
  // in the same frame instead of after the clearing effect.
  const pendingAcceptedControl =
    acceptedControl &&
    (!options.effectiveControl ||
      options.effectiveControl.controlVersion < acceptedControl.controlVersion)
      ? acceptedControl
      : null;

  const currentDraftPayload = useCallback((): SaveComposerDraftRequest | null => {
    if (!durableDrafts || targetKeyRef.current !== targetKey) return null;
    const base = draftRef.current;
    const currentPolicy = policyRef.current;
    if (!base || !currentPolicy) return null;
    // The pick comes from the refs, so a Send in the same tick as a pick
    // saves and submits that pick.
    return composerDraftPayload(
      base,
      value,
      restoredResources,
      annotations,
      pickedPolicy(policyPickedRef, policyRef),
      resolveSendExtras(sendExtrasRef.current).resources ?? [],
    );
  }, [
    annotations,
    durableDrafts,
    restoredResources,
    targetKey,
    value,
    draftRef,
    policyRef,
    policyPickedRef,
    sendExtrasRef,
  ]);

  return {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    effectiveControlRef,
    liveExtrasVersion,
    targetKeyRef,
    setOptimisticDraftShadow,
    applyDraft,
    keepNewerDraftAfterSend,
    loadDraft,
    pendingAcceptedControl,
    currentDraftPayload,
  };
}

type DraftLoading = ReturnType<typeof useDraftLoading>;

/** Writing the draft, and settling it with the sends that consume it. */
function useDraftSaving({
  fields,
  settings,
  loading,
  sessionId,
  client,
  workspaceId,
  durableDrafts,
  targetKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  sessionId: string | null | undefined;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  durableDrafts: boolean;
  targetKey: string;
}) {
  const {
    sending,
    setError,
    setDraft,
    draftLoading,
    setDraftSaving,
    draftConflict,
    setDraftConflict,
    setPolicy,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    targetGeneration,
    lastSavedSignature,
    sendBasisRef,
    saveChain,
    unsavedDraftRef,
    settledWritesRef,
    draftFencedSendRef,
    draftWriteUnconfirmedRef,
    unkeptSendRef,
  } = fields;
  const { sendExtrasRef } = settings;
  const { targetKeyRef, applyDraft, keepNewerDraftAfterSend, currentDraftPayload } = loading;

  const adoptDraftBase = useCallback(
    // `written` is false for a draft this page neither saved nor shows.
    (next: ComposerDraft, written = true): void => {
      if (targetKeyRef.current !== targetKey) return;
      draftRef.current = next;
      if (written) sendBasisRef.current = next.revision;
      setDraft(next);
      const nextPolicy = policyFromDraft(next);
      if (next.policyFollowsSession) {
        // A sent pick becomes the chat's setting and the server's next draft
        // follows the chat again; so does this composer unless the person
        // picked something else meanwhile. A following one shows the
        // server's current settings.
        if (samePolicy(policyRef.current, nextPolicy)) {
          policyPickedRef.current = false;
          setPolicyPicked(false);
        }
        if (!policyPickedRef.current && !samePolicy(policyRef.current, nextPolicy)) {
          policyRef.current = nextPolicy;
          setPolicy(nextPolicy);
        }
      }
      lastSavedSignature.current = draftSignature(draftPayload(next));
      setDraftConflict(null);
      setError(null);
    },
    [
      targetKey,
      targetKeyRef,
      draftRef,
      sendBasisRef,
      setDraft,
      policyRef,
      policyPickedRef,
      setPolicyPicked,
      setPolicy,
      lastSavedSignature,
      setDraftConflict,
      setError,
    ],
  );

  /**
   * Take the draft an accepted Send left. The server clears the draft only
   * while it still holds what was sent; a newer draft saved on another device
   * stays, and this composer shows it once the sent message has left the box,
   * unless something new is being typed here.
   */
  const followAcceptedDraft = useCallback(
    (next: ComposerDraft): void => {
      // A kept newer draft becomes a send basis only once it is shown.
      adoptDraftBase(next, !composerDraftHasContent(next));
      if (!composerDraftHasContent(next)) return;
      setTimeout(() => {
        if (
          targetKeyRef.current !== targetKey ||
          draftRef.current?.revision !== next.revision ||
          valueRef.current !== "" ||
          restoredResourcesRef.current.length > 0 ||
          annotationsRef.current.length > 0
        ) {
          return;
        }
        applyDraft(next);
      }, 0);
    },
    [
      adoptDraftBase,
      applyDraft,
      targetKey,
      targetKeyRef,
      draftRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
    ],
  );

  /**
   * Take the session's one draft slot. Everything that writes the draft
   * waits its turn here, in order. A durable send holds it through its
   * submit: a save of this page's already under way lands first, so the
   * send names the revision that save made, and no autosave or other send
   * writes the draft before the server has cleared it. Call the returned
   * function to let the next one in; it is safe to call more than once.
   */
  const acquireDraftSlot = useCallback(async (): Promise<() => void> => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = saveChain.current;
    saveChain.current = previous.then(
      () => released,
      () => released,
    );
    await previous.catch(() => undefined);
    return release;
  }, [saveChain]);

  /**
   * Save the draft now. The caller holds the draft slot.
   *
   * A save refused as made against an old revision re-reads the draft and
   * saves again on top of it. A composer saves only what is being typed in
   * it, so the latest typing wins, wherever it happened; a composer that is
   * not being typed in follows the latest draft instead (see `loadDraft`).
   * Only a draft that keeps changing through every re-read is reported.
   *
   * Send's own save (`overNewer: false`) never lands on top of another
   * device's newer draft: it takes that draft as the save base without
   * making it a send basis, so Send goes ahead from the revision it last saw
   * and the server keeps the newer draft. A newer draft holding this page's
   * own earlier write (a lost reply, a save that landed after a remount) is
   * still saved over. Own writes are recognised by content alone, so another
   * device's draft that repeats one of this page's last few saves counts as
   * this page's; that is rare, and the cost is the plain last-writer-wins
   * result.
   */
  const saveDraftInSlot = useCallback(
    async (
      payload: SaveComposerDraftRequest,
      owner: { targetKey: string; generation: number },
      // Receives this call's own failure (never a later autosave's), so a send
      // blocked by it keeps its real cause.
      onFailure?: (problem: Error) => void,
      overNewer = true,
    ): Promise<boolean> => {
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      if (!sessionId || !durableDrafts || !owned()) return false;
      const current = draftRef.current;
      if (!current) return false;
      // This content is being saved now, so leaving the chat has nothing
      // left to save for it. Until here (for example while it waits for the
      // slot) leaving still saves it.
      const unsaved = unsavedDraftRef.current;
      if (unsaved && draftContentKey(unsaved.payload) === draftContentKey(payload)) {
        unsavedDraftRef.current = null;
      }
      let request = { ...payload, expectedRevision: current.revision };
      if (draftSignature(request) === lastSavedSignature.current) return true;
      const writesKey = `${workspaceId}\u0000${sessionId}`;
      const fail = (problem: Error): false => {
        if (owned()) {
          // The conflict choice says what happened; a generic "conflicts with
          // the current state" line under it would only repeat it vaguely.
          if (isDraftConflictError(problem)) setDraftConflict(problem);
          else setError(problem);
          onFailure?.(problem);
        }
        return false;
      };
      setDraftSaving(true);
      try {
        for (let reread = 0; ; reread += 1) {
          let problem: Error;
          try {
            rememberPageDraftWrite(writesKey, draftContentKey(request));
            const saved = await client.saveComposerDraft(workspaceId, sessionId, request);
            draftWriteUnconfirmedRef.current = false;
            settledWritesRef.current.set(writesKey, {
              revision: saved.revision,
              content: draftContentKey(request),
            });
            if (!owned()) return false;
            adoptDraftBase(saved);
            return true;
          } catch (cause) {
            problem = asError(cause);
            // No answer: the server may hold this write all the same.
            if (isOutcomeUnknownError(cause) || isTransientServiceFailure(cause)) {
              draftWriteUnconfirmedRef.current = true;
            }
          }
          if (!owned()) return false;
          if (!isDraftConflictError(problem) || reread >= DRAFT_CONFLICT_REREADS) {
            return fail(problem);
          }
          let remote: ComposerDraft;
          try {
            remote = await client.getComposerDraft(workspaceId, sessionId);
          } catch (cause) {
            return fail(asError(cause));
          }
          if (!owned()) return false;
          const remoteContent = draftContentKey(draftPayload(remote));
          if (remoteContent === draftContentKey(request)) {
            draftWriteUnconfirmedRef.current = false;
            adoptDraftBase(remote);
            return true;
          }
          if (!overNewer && !isPageDraftWrite(writesKey, remoteContent)) {
            draftRef.current = remote;
            setDraft(remote);
            return true;
          }
          draftRef.current = remote;
          setDraft(remote);
          request = { ...request, expectedRevision: remote.revision };
        }
      } finally {
        if (owned()) setDraftSaving(false);
      }
    },
    [
      adoptDraftBase,
      client,
      durableDrafts,
      sessionId,
      workspaceId,
      targetKeyRef,
      targetGeneration,
      draftRef,
      unsavedDraftRef,
      lastSavedSignature,
      setDraftConflict,
      setError,
      setDraftSaving,
      draftWriteUnconfirmedRef,
      settledWritesRef,
      setDraft,
    ],
  );

  /**
   * The draft revision a durable send names. The caller holds the draft
   * slot. The server never refuses a send over the draft: it carries its own
   * content, and afterwards the server clears the draft only while it is
   * still at this revision or holds exactly what was sent, and keeps a newer
   * one from another device. So a send saves nothing first, except when this
   * page may have written a revision it never saw (a save that got no
   * answer), when it carries a model, effort or speed pick the draft does
   * not hold yet (the server makes a pick the chat's setting only from the
   * saved draft), or when the server is older and still needs the saved
   * content.
   * `blocked` is an outage that stopped that save: nothing was sent.
   */
  const resolveSendDraftRevision = useCallback(
    async (
      payload: SaveComposerDraftRequest | null,
      owner: { targetKey: string; generation: number },
    ): Promise<{ revision: number | undefined; saved: boolean; blocked: Error | null }> => {
      let saved = false;
      if (
        payload &&
        (draftFencedSendRef.current ||
          draftWriteUnconfirmedRef.current ||
          pickNotSaved(payload, draftRef.current)) &&
        // A save base that is another device's draft this page never showed
        // is not saved over: the send goes ahead from the send basis.
        !sendDraftBasis(draftRef.current, sendBasisRef.current).behind
      ) {
        let failure = null as Error | null;
        saved = await saveDraftInSlot(
          payload,
          owner,
          (problem) => {
            failure = problem;
          },
          false,
        );
        if (!saved && failure) {
          // Only an outage holds the message; otherwise it is sent from the
          // draft as last seen, carrying what is in the box.
          if (isTransientServiceFailure(failure)) {
            return { revision: undefined, saved, blocked: failure };
          }
          setError(null);
          setDraftConflict(null);
        }
      }
      const basis = sendDraftBasis(draftRef.current, sendBasisRef.current);
      if (basis.behind) keepNewerDraftAfterSend();
      return { revision: basis.revision, saved, blocked: null };
    },
    [
      keepNewerDraftAfterSend,
      saveDraftInSlot,
      draftFencedSendRef,
      draftWriteUnconfirmedRef,
      draftRef,
      sendBasisRef,
      setError,
      setDraftConflict,
    ],
  );

  /**
   * A durable send that did not go through, or got no definitive answer (no
   * reply, or held while Opengeni is updating), saved nothing first: the
   * message is only in this page's failed or unconfirmed bubble. Keep what
   * it carries as the draft, so it survives this page closing and shows on
   * the person's other devices. Only while the draft is still at the
   * revision the send went ahead from: an accepted send has moved the draft
   * past that revision, so the write is refused and the sent text never
   * comes back, and another device's newer draft is never written over. A
   * send that lands later clears a draft holding exactly what it sent, and
   * removing its bubble clears it too. Typing since the send waits as
   * autosave does while a send is unsettled, then saves over this as usual.
   * A write that got no answer is tried again when the connection comes
   * back. The caller holds the draft slot.
   */
  const keepUndeliveredSendInDraft = useCallback(
    async (
      payload: SaveComposerDraftRequest | null | undefined,
      basis: number | undefined,
      owner: { targetKey: string; generation: number },
    ): Promise<void> => {
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      unkeptSendRef.current = null;
      const current = draftRef.current;
      if (!sessionId || !durableDrafts || !payload || basis === undefined || !owned() || !current) {
        return;
      }
      if (current.revision !== basis) {
        // Another device's newer draft is here already: leave it.
        keepNewerDraftAfterSend();
        return;
      }
      const content = draftContentKey(payload);
      if (draftContentKey(draftPayload(current)) === content) {
        // Already the draft (saved before the send): the emptied box is not
        // an edit, so autosave leaves it.
        keepNewerDraftAfterSend();
        return;
      }
      const writesKey = `${workspaceId}\u0000${sessionId}`;
      try {
        rememberPageDraftWrite(writesKey, content);
        const saved = await client.saveComposerDraft(workspaceId, sessionId, {
          ...payload,
          expectedRevision: basis,
        });
        settledWritesRef.current.set(writesKey, { revision: saved.revision, content });
        if (!owned()) return;
        adoptDraftBase(saved);
        // The emptied box is not an edit: autosave leaves the kept message.
        keepNewerDraftAfterSend();
      } catch (cause) {
        // Refused: the send was accepted after all, or another device saved
        // something newer; the draft stays as it is. With no answer the
        // server may hold this write, so the next send saves first, and it
        // is tried again once the connection is back.
        if (isOutcomeUnknownError(cause) || isTransientServiceFailure(cause)) {
          draftWriteUnconfirmedRef.current = true;
          if (owned()) unkeptSendRef.current = { payload, basis, owner };
        }
        // Either way the emptied box is not an edit: autosave never saves it
        // over whatever the draft holds now.
        if (owned()) keepNewerDraftAfterSend();
      }
    },
    [
      adoptDraftBase,
      client,
      durableDrafts,
      keepNewerDraftAfterSend,
      sessionId,
      workspaceId,
      targetKeyRef,
      targetGeneration,
      unkeptSendRef,
      draftRef,
      settledWritesRef,
      draftWriteUnconfirmedRef,
    ],
  );
  /**
   * The person removed a message that was not delivered. If the draft still
   * holds exactly that message (kept above, or saved before the send) and
   * nothing is typed here, clear it, so the removed message does not come
   * back in the box after a reload or on another device. Fenced on the
   * revision this page holds: a newer draft from anywhere is left as it is.
   */
  const forgetRemovedSendDraft = useCallback(
    async (payload: SaveComposerDraftRequest): Promise<void> => {
      if (!sessionId || !durableDrafts) return;
      const owner = { targetKey, generation: targetGeneration.current };
      const owned = () =>
        targetKeyRef.current === owner.targetKey && targetGeneration.current === owner.generation;
      // A kept-send write still waiting to go out is not wanted any more.
      const unkept = unkeptSendRef.current;
      if (unkept && draftContentKey(unkept.payload) === draftContentKey(payload)) {
        unkeptSendRef.current = null;
      }
      const release = await acquireDraftSlot();
      try {
        const base = draftRef.current;
        if (
          !owned() ||
          !base ||
          !policyRef.current ||
          valueRef.current !== "" ||
          restoredResourcesRef.current.length > 0 ||
          annotationsRef.current.length > 0 ||
          draftContentKey(draftPayload(base)) !== draftContentKey(payload)
        ) {
          return;
        }
        const cleared = composerDraftPayload(
          base,
          "",
          [],
          [],
          pickedPolicy(policyPickedRef, policyRef),
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        );
        const content = draftContentKey(cleared);
        const writesKey = `${workspaceId}\u0000${sessionId}`;
        rememberPageDraftWrite(writesKey, content);
        const saved = await client.saveComposerDraft(workspaceId, sessionId, {
          ...cleared,
          expectedRevision: base.revision,
        });
        settledWritesRef.current.set(writesKey, { revision: saved.revision, content });
        if (owned()) adoptDraftBase(saved);
      } catch {
        // Refused (something newer is the draft now) or no answer: the
        // draft stays as it is, like any other draft the person can edit.
      } finally {
        release();
      }
    },
    [
      acquireDraftSlot,
      adoptDraftBase,
      client,
      durableDrafts,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      unkeptSendRef,
      draftRef,
      policyRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      policyPickedRef,
      sendExtrasRef,
      settledWritesRef,
    ],
  );
  // A kept-send write that got no answer goes out again once the browser is
  // back online or the page wakes, under the same revision fence.
  useEffect(() => {
    if (!sessionId || !durableDrafts) return;
    const retry = () => {
      const unkept = unkeptSendRef.current;
      if (!unkept) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void (async () => {
        const release = await acquireDraftSlot();
        try {
          if (unkeptSendRef.current === unkept) {
            await keepUndeliveredSendInDraft(unkept.payload, unkept.basis, unkept.owner);
          }
        } finally {
          release();
        }
      })();
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("pageshow", retry);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("pageshow", retry);
    };
  }, [acquireDraftSlot, durableDrafts, keepUndeliveredSendInDraft, sessionId, unkeptSendRef]);

  /**
   * Submit a durable send at `first.revision`. A server older than "Send
   * wins" refuses a send that is not the saved draft. Then this saves the
   * draft once, remembers that the server needs it, and submits again under
   * the same client event ID, which the refusal did not use up.
   */
  const submitDurableSend = useCallback(
    async <T>(
      payload: SaveComposerDraftRequest | null,
      owner: { targetKey: string; generation: number },
      first: { revision: number; saved: boolean },
      submit: (revision: number) => Promise<T>,
      onRevision: (revision: number) => void,
    ): Promise<T> => {
      try {
        return await submit(first.revision);
      } catch (cause) {
        if (first.saved || !payload || !isDraftConflictError(asError(cause))) throw cause;
        draftFencedSendRef.current = true;
        const next = await resolveSendDraftRevision(payload, owner);
        if (next.blocked) throw next.blocked;
        if (!next.saved || next.revision === undefined) throw cause;
        onRevision(next.revision);
        return await submit(next.revision);
      }
    },
    [resolveSendDraftRevision, draftFencedSendRef],
  );

  const persistPayload = useCallback(
    async (
      payload: SaveComposerDraftRequest,
      onFailure?: (problem: Error) => void,
    ): Promise<boolean> => {
      const owner = { targetKey, generation: targetGeneration.current };
      if (!sessionId || !durableDrafts || targetKeyRef.current !== owner.targetKey) {
        return false;
      }
      const release = await acquireDraftSlot();
      try {
        return await saveDraftInSlot(payload, owner, onFailure);
      } finally {
        release();
      }
    },
    [
      acquireDraftSlot,
      durableDrafts,
      saveDraftInSlot,
      sessionId,
      targetKey,
      targetGeneration,
      targetKeyRef,
    ],
  );

  const flushDraft = useCallback(async (): Promise<void> => {
    if (draftLoading || sending || draftConflict) return;
    const payload = currentDraftPayload();
    if (!payload || draftSignature(payload) === lastSavedSignature.current) return;
    await persistPayload(payload);
  }, [
    currentDraftPayload,
    draftConflict,
    draftLoading,
    persistPayload,
    sending,
    lastSavedSignature,
  ]);

  return {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    forgetRemovedSendDraft,
    submitDurableSend,
    persistPayload,
    flushDraft,
  };
}

type DraftSaving = ReturnType<typeof useDraftSaving>;

/** Sends shown at once and delivered in the background, with their retries. */
function useOptimisticSends({
  fields,
  settings,
  loading,
  saving,
  sessionId,
  options,
  t,
  client,
  workspaceId,
  formatError,
  durableDrafts,
  targetKey,
  pendingOperationKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  durableDrafts: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    sending,
    optimisticSends,
    setOptimisticSends,
    error,
    setError,
    draftReadError,
    draft,
    draftLoading,
    draftConflict,
    policy,
    pendingOperationRef,
    optimisticSendsRef,
    optimisticProcessorBusyRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    connectionBackAtRef,
    processOptimisticSendsRef,
    setServiceWaiting,
    autosaveRetry,
    setAutosaveRetry,
    optimisticCallbackIdsRef,
    valueRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
    draftRef,
    restoredResourcesRef,
    targetGeneration,
    draftReadRefusedRef,
    draftReadRetryRef,
    lastSavedSignature,
    sendBasisRef,
    savePickPromptlyRef,
    unsavedDraftRef,
  } = fields;
  const {
    onSent,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    steerOrSendUnsupportedRef,
    canBuyCreditsRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
    disposeAbortRef,
  } = settings;
  const {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    liveExtrasVersion,
    targetKeyRef,
    setOptimisticDraftShadow,
    keepNewerDraftAfterSend,
    loadDraft,
    currentDraftPayload,
  } = loading;
  const {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    submitDurableSend,
    persistPayload,
  } = saving;

  const replaceOptimisticSends = useCallback(
    (
      update: (current: OptimisticSendOperation[]) => OptimisticSendOperation[],
    ): OptimisticSendOperation[] => {
      if (disposedRef.current || !ownsStorage()) return optimisticSendsRef.current;
      const next = update(optimisticSendsRef.current);
      optimisticSendsRef.current = next;
      rememberOptimisticSendOperations(pendingOperationKey, next);
      setOptimisticSends(next);
      return next;
    },
    [ownsStorage, pendingOperationKey, disposedRef, optimisticSendsRef, setOptimisticSends],
  );

  const markOptimisticAccepted = useCallback(
    (operation: OptimisticSendOperation): void => {
      if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
        optimisticCallbackIdsRef.current.add(operation.clientEventId);
        onSent?.(operation.input.text, operation.input);
      }
      replaceOptimisticSends((current) =>
        current.filter((candidate) => candidate.clientEventId !== operation.clientEventId),
      );
    },
    [onSent, replaceOptimisticSends, optimisticCallbackIdsRef],
  );

  useEffect(() => {
    const events = options.events ?? [];
    if (events.length === 0 || optimisticSendsRef.current.length === 0) return;
    const reconciled = optimisticSendsRef.current.map((operation) =>
      reconcileOptimisticSendFromEvents(operation, events),
    );
    const settledIds = new Set(
      reconciled.filter((item) => item.settled).map((item) => item.operation.clientEventId),
    );
    const changed = reconciled.some(
      (item, index) =>
        item.operation !== optimisticSendsRef.current[index] &&
        !settledIds.has(item.operation.clientEventId),
    );
    // The server took a send this page did not hear back about: read the
    // draft once, as it moved past the revision the send went ahead from.
    // Only when an admission is new here, not each time this runs while one
    // waits for its turn.
    const newlyAdmitted = reconciled.some(
      (item, index) => item.admitted && item.operation !== optimisticSendsRef.current[index],
    );
    for (const item of reconciled) {
      if (item.admitted && !optimisticCallbackIdsRef.current.has(item.operation.clientEventId)) {
        optimisticCallbackIdsRef.current.add(item.operation.clientEventId);
        onSent?.(item.operation.input.text, item.operation.input);
      }
      if (item.settled) markOptimisticAccepted(item.operation);
    }
    if (changed) {
      replaceOptimisticSends((current) =>
        current
          .map(
            (operation) =>
              reconciled.find((item) => item.operation.clientEventId === operation.clientEventId)
                ?.operation ?? operation,
          )
          .filter((operation) => !settledIds.has(operation.clientEventId)),
      );
    }
    if (durableDrafts && newlyAdmitted) void loadDraft(false);
  }, [
    durableDrafts,
    loadDraft,
    markOptimisticAccepted,
    onSent,
    options.events,
    replaceOptimisticSends,
    optimisticSendsRef,
    optimisticCallbackIdsRef,
  ]);

  const processOptimisticSends = useCallback((): void => {
    // A mount whose storage was replaced (another account's) stops sending:
    // it could no longer record what it sent.
    if (!sessionId || optimisticProcessorBusyRef.current || disposedRef.current || !ownsStorage()) {
      return;
    }
    const currentOperations = optimisticSendsRef.current;
    // Under the offline queue a failed send holds the ones behind it, so
    // messages always arrive in the order they were written.
    const operationIndex = currentOperations.findIndex(
      (candidate) =>
        candidate.state === "sending" ||
        (offlineSendQueueRef.current && candidate.state === "failed"),
    );
    const operation = operationIndex < 0 ? undefined : currentOperations[operationIndex];
    if (!operation || operation.state !== "sending" || operation.preparing) return;
    // A durable send goes ahead from the chat's saved draft. One restored
    // before that draft has loaded waits for it (the draft arriving runs this
    // again) instead of failing; an unconfirmed one is reconciled first. Only
    // under the offline queue: elsewhere such a send fails as before.
    if (
      offlineSendQueueRef.current &&
      durableDrafts &&
      draftRef.current === null &&
      operation.draftPayload &&
      operation.expectedDraftRevision === undefined &&
      !operation.outcomeUnknown
    ) {
      const refused = draftReadRefusedRef.current;
      if (!refused) return;
      // The draft cannot be read and that read is not retried: the message
      // fails with Retry and Remove instead of waiting forever, and the ones
      // behind it keep waiting for it.
      replaceOptimisticSends((current) =>
        current.map((candidate) =>
          candidate.clientEventId === operation.clientEventId
            ? {
                ...candidate,
                state: "failed",
                error: formatError(
                  refused,
                  composerSubmissionErrorMessage(
                    t,
                    refused,
                    canBuyCreditsRef.current,
                    showPurchasePromptsRef.current,
                  ),
                ),
                retryable: true,
                outcomeUnknown: false,
              }
            : candidate,
        ),
      );
      notifyComposerObserver(onDeliveryErrorRef.current, refused, operation.input, "send");
      return;
    }
    const held = serviceWaitRef.current.get(operation.clientEventId);
    if (held && held.retryAt > Date.now()) {
      // Opengeni is updating: this send (and everything behind it, in order)
      // waits for its scheduled retry.
      if (serviceRetryTimerRef.current === null) {
        serviceRetryTimerRef.current = setTimeout(
          () => {
            serviceRetryTimerRef.current = null;
            processOptimisticSendsRef.current();
          },
          Math.max(0, held.retryAt - Date.now()),
        );
      }
      return;
    }
    const ownedTargetKey = targetKey;
    const ownedGeneration = targetGeneration.current;
    optimisticProcessorBusyRef.current = true;
    const attemptStartedAt = Date.now();
    if (operation.untried) {
      // Recorded before anything goes out: from here it may arrive.
      replaceOptimisticSends((current) =>
        current.map((candidate) =>
          candidate.clientEventId === operation.clientEventId
            ? { ...candidate, untried: undefined }
            : candidate,
        ),
      );
    }
    void (async () => {
      let mutationFailureObserved = false;
      // The draft save failed before anything was submitted.
      let notSubmitted = false;
      let holding = false;
      // Held from this send's draft save through its submit.
      let releaseDraftSlot: (() => void) | null = null;
      /**
       * Keep a send that failed only because Opengeni is updating: it stays
       * "sending" with the same client event ID and is retried with backoff.
       * An unconfirmed attempt is reconciled against the timeline first, so a
       * retry can never deliver it twice. Returns false once the failure is no
       * longer calm (it outlasted a normal update window).
       */
      const holdForService = (cause: unknown, outcomeUnknown: boolean): boolean => {
        if (outcomeUnknown && !operation.canRetry) return false;
        const now = Date.now();
        const previous = serviceWaitRef.current.get(operation.clientEventId);
        const since = isMaintenanceError(cause) ? now : (previous?.since ?? now);
        // Without a connection the send waits on the device for as long as
        // that lasts; retries stay cheap and the next one comes at once when
        // the app is back in front.
        const offline = offlineSendQueueRef.current && isUnreachableFailure(cause);
        if (!offline && !isCalmServiceFailure(cause, since, now)) return false;
        const attempts = (previous?.attempts ?? 0) + 1;
        // A try that started offline can outlast the connection's return; it
        // goes again at once instead of waiting out a backoff.
        const delayMs =
          offline && connectionBackAtRef.current >= attemptStartedAt
            ? 0
            : Math.round(
                Math.min(SERVICE_SEND_RETRY_MAX_DELAY_MS, 1_000 * 2 ** (attempts - 1)) *
                  (0.8 + Math.random() * 0.4),
              );
        serviceWaitRef.current.set(operation.clientEventId, {
          since,
          attempts,
          retryAt: now + delayMs,
          offline,
          maintenance: isMaintenanceError(cause),
        });
        holding = true;
        setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
        replaceOptimisticSends((current) =>
          current.map((candidate) =>
            candidate.clientEventId === operation.clientEventId
              ? {
                  ...candidate,
                  state: "sending",
                  outcomeUnknown,
                  heldOffline: offline || undefined,
                }
              : candidate,
          ),
        );
        return true;
      };
      const markFailed = (cause: unknown, outcomeUnknown: boolean): boolean => {
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return false;
        }
        if (holdForService(cause, outcomeUnknown)) return true;
        const problem = asError(cause);
        replaceOptimisticSends((current) =>
          current.map((candidate) =>
            candidate.clientEventId === operation.clientEventId
              ? {
                  ...candidate,
                  state: "failed",
                  error: formatError(
                    cause,
                    // A message whose send could not be confirmed says so in
                    // the same plain words on every surface. The phone leaves
                    // out the reference, which stays stored with the message.
                    outcomeUnknown && !(problem instanceof ComposerReconciliationRequiredError)
                      ? !offlineSendQueueRef.current &&
                        problem instanceof OpenGeniApiError &&
                        problem.correlationId
                        ? t("hooks.useComposer.notConfirmedCheckStatusWithReference", {
                            reference: problem.correlationId,
                          })
                        : t("hooks.useComposer.notConfirmedCheckStatus")
                      : composerSubmissionErrorMessage(
                          t,
                          problem,
                          canBuyCreditsRef.current,
                          showPurchasePromptsRef.current,
                        ),
                  ),
                  retryable: outcomeUnknown || composerSubmissionCanRetry(problem),
                  outcomeUnknown,
                  correlationId:
                    problem instanceof OpenGeniApiError
                      ? problem.correlationId
                      : candidate.correlationId,
                }
              : candidate,
          ),
        );
        return false;
      };
      try {
        if (operation.outcomeUnknown) {
          let events: SessionEvent[];
          try {
            const check = (signal?: AbortSignal) =>
              client.listEvents(workspaceId, sessionId, {
                includeTypes: [
                  "user.message",
                  "turn.queued",
                  "turn.started",
                  "turn.completed",
                  "turn.failed",
                  "turn.cancelled",
                  "turn.superseded",
                ],
                limit: 250,
                payloadMode: "full",
                ...(signal ? { signal } : {}),
              });
            // Under the offline queue a check that gets no answer in time, or
            // whose mount goes away, is given up and its request aborted; the
            // message stays unconfirmed under the same ID.
            events = offlineSendQueueRef.current
              ? await withinAnswerDeadline(
                  check,
                  OFFLINE_QUEUE_CHECK_DEADLINE_MS,
                  disposeAbortRef.current?.signal,
                )
              : await check();
          } catch (cause) {
            // This read cannot settle the prior mutation in either direction.
            // Preserve its exact key and uncertain status until reconciliation
            // succeeds or that same mutation is actually replayed.
            const wasHeld = serviceWaitRef.current.has(operation.clientEventId);
            const failed = !markFailed(cause, true);
            const stillOwned =
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration;
            if (failed && (wasHeld || (offlineSendQueueRef.current && stillOwned))) {
              // A send held for an update that can no longer wait is now a
              // delivery failure; its first failure was never reported.
              // Under the offline queue the hold may be from before a
              // restart (only in storage), so a check that fails for good is
              // always reported: a chat with no screen has no other way to
              // tell the person.
              notifyComposerObserver(
                onDeliveryErrorRef.current,
                asError(cause),
                operation.input,
                "send",
              );
            }
            return;
          }
          const reconciled = reconcileOptimisticSendFromEvents(operation, events);
          if (reconciled.admitted) {
            if (durableDrafts) await loadDraft(false);
            if (reconciled.settled) {
              markOptimisticAccepted(reconciled.operation);
            } else {
              replaceOptimisticSends((current) =>
                current.map((candidate) =>
                  candidate.clientEventId === operation.clientEventId
                    ? reconciled.operation
                    : candidate,
                ),
              );
              if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
                optimisticCallbackIdsRef.current.add(operation.clientEventId);
                onSent?.(reconciled.operation.input.text, reconciled.operation.input);
              }
            }
            return;
          }
          if (!operation.canRetry) {
            throw new ComposerReconciliationRequiredError();
          }
          if (
            offlineSendQueueRef.current &&
            durableDrafts &&
            draftRef.current === null &&
            operation.draftPayload &&
            operation.expectedDraftRevision === undefined
          ) {
            // Not admitted, and nothing to send it from yet: it now waits
            // for the draft like a send that was never tried.
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, outcomeUnknown: false }
                  : candidate,
              ),
            );
            return;
          }
        }
        let expectedDraftRevision: number | undefined;
        // True when this send saved the draft first (see `resolveSendDraftRevision`).
        let savedFirst = false;
        if (durableDrafts && operation.draftPayload) {
          releaseDraftSlot = await acquireDraftSlot();
          // A retry repeats its first attempt's revision, so the server
          // replays that send instead of seeing a different request.
          expectedDraftRevision = operation.expectedDraftRevision;
          if (expectedDraftRevision === undefined) {
            const resolved = await resolveSendDraftRevision(operation.draftPayload, {
              targetKey: ownedTargetKey,
              generation: ownedGeneration,
            });
            // An update that blocks the draft save holds the send like any
            // other transient failure; nothing was submitted yet.
            if (resolved.blocked) {
              notSubmitted = true;
              throw resolved.blocked;
            }
            expectedDraftRevision = resolved.revision;
            savedFirst = resolved.saved;
          } else if (sendDraftBasis(draftRef.current, sendBasisRef.current).behind) {
            keepNewerDraftAfterSend();
          }
          if (
            expectedDraftRevision !== undefined &&
            operation.expectedDraftRevision !== expectedDraftRevision
          ) {
            const firstBasis = expectedDraftRevision;
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, expectedDraftRevision: firstBasis }
                  : candidate,
              ),
            );
          }
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return;
        }
        let wireInput = {
          ...operation.input,
          ...(expectedDraftRevision !== undefined ? { expectedDraftRevision } : {}),
        };
        // Assigned inside `submit`, so the declared types must not narrow.
        let acceptedResult = null as Pick<
          SubmitComposerDraftResponse,
          "accepted" | "turn" | "receipt" | "routing"
        > | null;
        let acceptedEvent = null as SessionEvent | null;
        // Under `busySend: "steer"` the server decides Steer or Send
        // (`steer_or_send`); its `routing` places the message below.
        let steerOrSend = operation.steerOrSend === true;
        const submit = async (): Promise<void> => {
          if (durableDrafts) {
            const sendPayload = operation.draftPayload;
            if (!sendPayload || expectedDraftRevision === undefined) {
              throw new ComposerStateError(t("hooks.useComposer.theDurableComposerDraftIs"));
            }
            const result = await submitDurableSend(
              sendPayload,
              { targetKey: ownedTargetKey, generation: ownedGeneration },
              { revision: expectedDraftRevision, saved: savedFirst },
              async (revision) => {
                if (operation.contextSnapshot)
                  await confirmContext("queue", wireInput, ownedGeneration, revision);
                return client
                  .submitComposerDraft(workspaceId, sessionId, {
                    text: sendPayload.text,
                    annotations: sendPayload.annotations,
                    resources: sendPayload.resources,
                    // Absent while the draft follows the chat's settings.
                    ...(sendPayload.model !== undefined ? { model: sendPayload.model } : {}),
                    ...(sendPayload.reasoningEffort !== undefined
                      ? { reasoningEffort: sendPayload.reasoningEffort }
                      : {}),
                    ...(sendPayload.latencyMode !== undefined
                      ? { latencyMode: sendPayload.latencyMode }
                      : {}),
                    expectedDraftRevision: revision,
                    clientEventId: operation.clientEventId,
                    delivery: steerOrSend ? "steer_or_send" : "send",
                    ...(wireInput.controlEtag ? { controlEtag: wireInput.controlEtag } : {}),
                    ...(wireInput.modelContext ? { modelContext: wireInput.modelContext } : {}),
                    ...(wireInput.dictationRecordingIds
                      ? { dictationRecordingIds: wireInput.dictationRecordingIds }
                      : {}),
                    ...(wireInput.mcpCredentialUpdates
                      ? { mcpCredentialUpdates: wireInput.mcpCredentialUpdates }
                      : {}),
                    ...(wireInput.connectionAccounts
                      ? { connectionAccounts: wireInput.connectionAccounts }
                      : {}),
                    ...(wireInput.personalResourceAttachment
                      ? { personalResourceAttachment: wireInput.personalResourceAttachment }
                      : {}),
                  })
                  .catch((cause: unknown) => {
                    mutationFailureObserved = true;
                    throw cause;
                  });
              },
              (revision) => {
                // The send now goes ahead from the draft it saved; a retry
                // repeats this revision.
                expectedDraftRevision = revision;
                savedFirst = true;
                wireInput = { ...wireInput, expectedDraftRevision: revision };
                replaceOptimisticSends((current) =>
                  current.map((candidate) =>
                    candidate.clientEventId === operation.clientEventId
                      ? { ...candidate, expectedDraftRevision: revision }
                      : candidate,
                  ),
                );
              },
            );
            acceptedResult = result;
            followAcceptedDraft(result.draft);
            releaseDraftSlot?.();
          } else if (steerOrSend) {
            if (operation.contextSnapshot)
              await confirmContext("queue", wireInput, ownedGeneration);
            acceptedResult = await client
              .steerMessage(workspaceId, sessionId, wireInput, { delivery: "steer_or_send" })
              .catch((cause: unknown) => {
                mutationFailureObserved = true;
                throw cause;
              });
          } else {
            if (operation.contextSnapshot)
              await confirmContext("queue", wireInput, ownedGeneration);
            acceptedEvent = await client
              .sendMessage(workspaceId, sessionId, wireInput)
              .catch((cause: unknown) => {
                mutationFailureObserved = true;
                throw cause;
              });
          }
        };
        const submitOrFallBack = async (): Promise<void> => {
          try {
            await submit();
          } catch (cause) {
            // Refused before anything was accepted by a server older than
            // `steer_or_send`: send as this view chose, as before it.
            if (!steerOrSend || !rejectsSteerOrSend(cause)) throw cause;
            steerOrSendUnsupportedRef.current = true;
            steerOrSend = false;
            replaceOptimisticSends((current) =>
              current.map((candidate) =>
                candidate.clientEventId === operation.clientEventId
                  ? { ...candidate, steerOrSend: false }
                  : candidate,
              ),
            );
            await submit();
          }
        };
        try {
          await submitOrFallBack();
        } catch (cause) {
          // Refused over accounts that stopped working since the chat
          // loaded: the host leaves them out and the message goes again once,
          // on its own, with no failed bubble. A second refusal stands.
          const revise = reviseRefusedAccountsRef.current;
          if (!revise || isOutcomeUnknownError(cause)) throw cause;
          let accounts: SendMessageInput["connectionAccounts"] | null = null;
          try {
            accounts = await revise(asError(cause), wireInput);
          } catch {
            accounts = null;
          }
          if (
            !accounts ||
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            throw cause;
          }
          wireInput = { ...wireInput, connectionAccounts: accounts };
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === operation.clientEventId
                ? { ...candidate, input: { ...candidate.input, connectionAccounts: accounts } }
                : candidate,
            ),
          );
          await submitOrFallBack();
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return;
        }
        const acceptedRouting =
          acceptedResult?.routing ?? promptRoutingFromAcceptedEvent(acceptedEvent);
        const acceptedDestination =
          acceptedRouting === "queued_for_execution"
            ? "queue"
            : acceptedRouting === "accepted_for_execution" ||
                acceptedRouting === "accepted_for_steering"
              ? "chat"
              : operation.destination;
        if (options.events === undefined && acceptedDestination === "chat") {
          markOptimisticAccepted({ ...operation, input: wireInput });
        } else {
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === operation.clientEventId
                ? {
                    ...candidate,
                    input: wireInput,
                    destination: acceptedDestination,
                    turnId: acceptedResult?.turn.id ?? candidate.turnId,
                    triggerEventId:
                      acceptedResult?.accepted.id ?? acceptedEvent?.id ?? candidate.triggerEventId,
                    appliedQueueVersion:
                      acceptedResult?.receipt?.appliedQueueVersion ?? candidate.appliedQueueVersion,
                    state: "queued",
                    error: undefined,
                  }
                : candidate,
            ),
          );
        }
        if (!optimisticCallbackIdsRef.current.has(operation.clientEventId)) {
          optimisticCallbackIdsRef.current.add(operation.clientEventId);
          onSent?.(wireInput.text, wireInput);
        }
      } catch (cause) {
        const current = optimisticSendsRef.current.find(
          (candidate) => candidate.clientEventId === operation.clientEventId,
        );
        // A live durable event can prove admission before the original HTTP
        // response times out. Never regress that confirmed state to failure.
        if (!current || (current.state === "queued" && current.outcomeUnknown === false)) {
          return;
        }
        const problem = asError(cause);
        // Only an actual mutation replay can replace prior uncertainty with a
        // definitive response. Local preparation failures remain retry-only.
        const outcomeUnknown =
          operation.outcomeUnknown && !mutationFailureObserved
            ? true
            : !notSubmitted && isOutcomeUnknownError(cause);
        // A send held for an update is not a delivery failure (yet).
        const heldForService = markFailed(cause, outcomeUnknown);
        if (!heldForService) {
          notifyComposerObserver(onDeliveryErrorRef.current, problem, operation.input, "send");
        }
        // Under the offline queue this device owns a held send: copying it
        // into the shared draft would let another device send it as well.
        if (releaseDraftSlot && !(heldForService && offlineSendQueueRef.current)) {
          // Refused, held for an update, or no answer: either way the
          // message is not delivered yet, and its bubble is the only copy.
          await keepUndeliveredSendInDraft(operation.draftPayload, current.expectedDraftRevision, {
            targetKey: ownedTargetKey,
            generation: ownedGeneration,
          });
        }
      } finally {
        releaseDraftSlot?.();
        optimisticProcessorBusyRef.current = false;
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          if (!holding) serviceWaitRef.current.delete(operation.clientEventId);
          for (const id of serviceWaitRef.current.keys()) {
            if (
              !optimisticSendsRef.current.some(
                (candidate) => candidate.clientEventId === id && candidate.state === "sending",
              )
            ) {
              serviceWaitRef.current.delete(id);
            }
          }
          setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
        }
        if (targetKeyRef.current === ownedTargetKey) {
          setOptimisticSends([...optimisticSendsRef.current]);
        }
      }
    })();
  }, [
    acquireDraftSlot,
    followAcceptedDraft,
    keepNewerDraftAfterSend,
    keepUndeliveredSendInDraft,
    client,
    durableDrafts,
    formatError,
    markOptimisticAccepted,
    confirmContext,
    loadDraft,
    onSent,
    options.events,
    ownsStorage,
    replaceOptimisticSends,
    resolveSendDraftRevision,
    sessionId,
    submitDurableSend,
    targetKey,
    workspaceId,
    t,
    optimisticProcessorBusyRef,
    disposedRef,
    optimisticSendsRef,
    offlineSendQueueRef,
    draftRef,
    draftReadRefusedRef,
    canBuyCreditsRef,
    showPurchasePromptsRef,
    onDeliveryErrorRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    processOptimisticSendsRef,
    targetGeneration,
    connectionBackAtRef,
    setServiceWaiting,
    targetKeyRef,
    disposeAbortRef,
    optimisticCallbackIdsRef,
    sendBasisRef,
    steerOrSendUnsupportedRef,
    reviseRefusedAccountsRef,
    setOptimisticSends,
  ]);

  processOptimisticSendsRef.current = processOptimisticSends;
  useEffect(() => {
    processOptimisticSends();
  }, [optimisticSends, processOptimisticSends]);
  // A send waiting for the chat's draft goes once the draft has loaded.
  useEffect(() => {
    if (draft) processOptimisticSendsRef.current();
  }, [draft, processOptimisticSendsRef]);
  // ...or fails once reading that draft is refused for good.
  useEffect(() => {
    if (draftReadError) processOptimisticSendsRef.current();
  }, [draftReadError, processOptimisticSendsRef]);
  // Under the offline queue, a send waiting for a connection tries again at
  // once when the device says it is online or the app comes back to the
  // front, instead of waiting out its backoff.
  useEffect(() => {
    if (!offlineSendQueue) return;
    const nudge = (event: Event) => {
      if (event.type === "online") connectionBackAtRef.current = Date.now();
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      // A send restored before the chat's draft loaded waits for that draft,
      // so a read that failed offline is tried again now.
      if (durableDrafts && sessionId && draftRef.current === null) {
        const retry = draftReadRetryRef.current;
        if (retry.timer !== null) {
          clearTimeout(retry.timer);
          retry.timer = null;
        }
        void loadDraft(false);
      }
      let waiting = false;
      for (const [id, held] of serviceWaitRef.current) {
        if (!held.offline) continue;
        serviceWaitRef.current.set(id, { ...held, retryAt: 0 });
        waiting = true;
      }
      if (!waiting) return;
      if (serviceRetryTimerRef.current !== null) clearTimeout(serviceRetryTimerRef.current);
      serviceRetryTimerRef.current = null;
      processOptimisticSendsRef.current();
    };
    window.addEventListener("online", nudge);
    window.addEventListener("pageshow", nudge);
    document.addEventListener("visibilitychange", nudge);
    return () => {
      window.removeEventListener("online", nudge);
      window.removeEventListener("pageshow", nudge);
      document.removeEventListener("visibilitychange", nudge);
    };
  }, [
    durableDrafts,
    loadDraft,
    offlineSendQueue,
    sessionId,
    connectionBackAtRef,
    draftRef,
    draftReadRetryRef,
    serviceWaitRef,
    serviceRetryTimerRef,
    processOptimisticSendsRef,
  ]);
  // A held send can also leave "sending" without its retry (the event stream
  // confirms it, or the person removes it): drop the hold so the updating
  // line clears with it.
  useEffect(() => {
    for (const id of serviceWaitRef.current.keys()) {
      if (
        !optimisticSends.some(
          (candidate) => candidate.clientEventId === id && candidate.state === "sending",
        )
      ) {
        serviceWaitRef.current.delete(id);
      }
    }
    setServiceWaiting(serviceWaitingState(serviceWaitRef.current));
  }, [optimisticSends, serviceWaitRef, setServiceWaiting]);

  // Private durable autosave. A newer local edit is never replaced by an older
  // response; saves serialize and each reads the latest acknowledged revision.
  useEffect(() => {
    // Only an edit this run schedules below is left to save on leaving, and
    // only a pick it schedules skips the typing pause.
    const savePromptly = savePickPromptlyRef.current;
    savePickPromptlyRef.current = false;
    unsavedDraftRef.current = null;
    const pending = pendingOperationRef.current;
    if (pending) {
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        ...(pickedPolicy(policyPickedRef, policyRef)
          ? { policy: pickedPolicy(policyPickedRef, policyRef) }
          : {}),
      };
      if (
        pending.newerShadow.text !== shadow.text ||
        JSON.stringify(pending.newerShadow.resources) !== JSON.stringify(shadow.resources) ||
        JSON.stringify(pending.newerShadow.annotations) !== JSON.stringify(shadow.annotations) ||
        JSON.stringify(pending.newerShadow.policy) !== JSON.stringify(shadow.policy)
      ) {
        pendingOperationRef.current = updatePendingComposerShadow(
          pendingOperationKey,
          pending,
          shadow,
        );
      }
      return;
    }
    const optimistic = optimisticSendsRef.current.at(-1);
    if (optimistic) {
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        ...(pickedPolicy(policyPickedRef, policyRef)
          ? { policy: pickedPolicy(policyPickedRef, policyRef) }
          : {}),
      };
      if (
        optimistic.newerShadow.text !== shadow.text ||
        JSON.stringify(optimistic.newerShadow.resources) !== JSON.stringify(shadow.resources) ||
        JSON.stringify(optimistic.newerShadow.annotations) !== JSON.stringify(shadow.annotations) ||
        JSON.stringify(optimistic.newerShadow.policy) !== JSON.stringify(shadow.policy)
      ) {
        setOptimisticDraftShadow(shadow);
      }
    }
    if (optimisticSendsRef.current.some((operation) => operation.state === "sending")) {
      return;
    }
    if (
      !durableDrafts ||
      !sessionId ||
      draftLoading ||
      sending ||
      !draftRef.current ||
      draftConflict
    )
      return;
    const payload = currentDraftPayload();
    if (!payload || draftSignature(payload) === lastSavedSignature.current) return;
    unsavedDraftRef.current = { client, workspaceId, sessionId, payload };
    savePickPromptlyRef.current = savePromptly;
    const timer = window.setTimeout(
      () => {
        savePickPromptlyRef.current = false;
        void persistPayload(payload);
      },
      savePromptly ? 0 : 500,
    );
    return () => window.clearTimeout(timer);
  }, [
    autosaveRetry,
    client,
    currentDraftPayload,
    durableDrafts,
    draftConflict,
    draftLoading,
    liveExtrasVersion,
    // A send settling lets an edit made while it ran be saved.
    optimisticSends,
    pendingOperationKey,
    persistPayload,
    // The pick is part of the draft like its text: a model, effort or speed
    // chosen without typing is saved too, so it survives opening another
    // chat or reloading before the next Send.
    policy,
    policyPicked,
    setOptimisticDraftShadow,
    sending,
    sessionId,
    workspaceId,
    savePickPromptlyRef,
    unsavedDraftRef,
    pendingOperationRef,
    valueRef,
    restoredResourcesRef,
    sendExtrasRef,
    annotationsRef,
    policyPickedRef,
    policyRef,
    optimisticSendsRef,
    draftRef,
    lastSavedSignature,
  ]);

  // An update or brief outage left a draft save error on the composer. Check
  // quietly until Opengeni answers again, then clear it and let autosave catch
  // up; nobody has to click anything. An explicit action's failure (Stop,
  // Resume, Steer) stays until the person acts, so it is never lost.
  useEffect(() => {
    if (!error || !sessionId || !isTransientServiceFailure(error) || isActionFailure(error)) {
      return;
    }
    const ownedTargetKey = targetKey;
    const ownedError = error;
    let cancelled = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      const probe: Promise<unknown> = durableDrafts
        ? client.getComposerDraft(workspaceId, sessionId)
        : client.listEvents(workspaceId, sessionId, { limit: 1, payloadMode: "none" });
      probe.then(
        () => {
          inFlight = false;
          if (cancelled || targetKeyRef.current !== ownedTargetKey) return;
          setError((current) => (current === ownedError ? null : current));
          setAutosaveRetry((nonce) => nonce + 1);
        },
        () => {
          inFlight = false;
        },
      );
    }, TRANSIENT_RECONNECT_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    client,
    durableDrafts,
    error,
    sessionId,
    targetKey,
    workspaceId,
    targetKeyRef,
    setError,
    setAutosaveRetry,
  ]);

  return { replaceOptimisticSends, processOptimisticSends };
}

type OptimisticSends = ReturnType<typeof useOptimisticSends>;

/** Sending, steering and queueing a message. */
function useComposerSend({
  fields,
  settings,
  loading,
  saving,
  queue,
  sessionId,
  t,
  client,
  workspaceId,
  formatError,
  durableDrafts,
  localDraft,
  targetKey,
  pendingOperationKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  queue: OptimisticSends;
  sessionId: string | null | undefined;
  t: OpenGeniText;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  formatError: (error: unknown, defaultMessage?: string | undefined) => string;
  durableDrafts: boolean;
  localDraft: boolean;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    setValue,
    setAnnotations,
    setAnnotationReviewTargetId,
    sending,
    setSending,
    setSteering,
    setError,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    serviceWaitRef,
    processOptimisticSendsRef,
    steeringRef,
    steeringOccurredAtRef,
    pendingClientEventId,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
    draftReadRefusedRef,
  } = fields;
  const {
    onSent,
    onSubmitted,
    onDeliveryErrorRef,
    reviseRefusedAccountsRef,
    sendExtrasRef,
    prepareContextRef,
    dispatchingContext,
    preparationOwner,
    sendDestinationRef,
    busySend,
    busySendRef,
    steerOrSendUnsupportedRef,
    singleSend,
    sendBlockedRef,
    canBuyCreditsRef,
    offlineSendQueueRef,
    disposedRef,
  } = settings;
  const {
    ownsStorage,
    confirmContext,
    showPurchasePromptsRef,
    effectiveControlRef,
    targetKeyRef,
    loadDraft,
    currentDraftPayload,
  } = loading;
  const {
    followAcceptedDraft,
    acquireDraftSlot,
    resolveSendDraftRevision,
    keepUndeliveredSendInDraft,
    forgetRemovedSendDraft,
    submitDurableSend,
  } = saving;
  const { replaceOptimisticSends, processOptimisticSends } = queue;

  const dispatch = useCallback(
    async (
      delivery: "send" | "steer",
      explicit?: string,
      steerOrSend = false,
      sendOptions?: ComposerSendOptions,
    ): Promise<boolean> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      const owner = { targetKey: ownedTargetKey, generation: ownedGeneration };
      const operationKey = pendingOperationKey;
      const pending = pendingOperationRef.current ?? restorePendingComposerOperation(operationKey);
      if (pending?.contextSnapshot && dispatchingContext.current === pending.input.clientEventId)
        return false;
      if (pending && !pendingOperationRef.current) {
        pendingOperationRef.current = pending;
        pendingClientEventId.current = pending.input.clientEventId ?? null;
      }
      // From the refs: the box as it is now, whichever render this runs from.
      const draftAtSend = valueRef.current;
      const annotationsAtSend = cloneAnnotations(annotationsRef.current);
      const resourcesAtSend = [...restoredResourcesRef.current];
      const rawText = explicit ?? draftAtSend;
      const hasText = rawText.trim().length > 0;
      const hasAnnotations = annotationsAtSend.length > 0;
      const currentPolicy = policyRef.current;
      const annotationsComplete = annotationsAtSend.every(
        (annotation) => annotation.note.trim().length > 0,
      );
      // Resolve the extras once: a file-only message (empty text + ≥1 ready
      // resource) is legitimate, so we must not bail on empty text alone.
      // A retained uncertain operation keeps the input it was frozen with.
      const extras = pending
        ? {}
        : extrasForSend(resolveSendExtras(sendExtrasRef.current), sendOptions);
      const hasResources = resourcesAtSend.length > 0 || (extras.resources?.length ?? 0) > 0;
      if (
        (!pending && (!annotationsComplete || (!hasText && !hasResources && !hasAnnotations))) ||
        !sessionId ||
        (!currentPolicy && !localDraft) ||
        sending ||
        sendBlockedRef.current?.() === true ||
        targetKeyRef.current !== ownedTargetKey
      ) {
        return false;
      }

      const clearPending = (): void => {
        pendingOperationRef.current = null;
        pendingClientEventId.current = null;
        if (ownsStorage()) forgetPendingComposerOperation(operationKey);
      };
      const owned = (): boolean =>
        targetKeyRef.current === ownedTargetKey && targetGeneration.current === ownedGeneration;
      /** Record a change to this send's own operation, wherever it is kept. */
      const updatePending = (
        operation: PendingComposerOperation,
        update: (current: PendingComposerOperation) => PendingComposerOperation,
      ): PendingComposerOperation => {
        const current = pendingOperationRef.current;
        const kept =
          current !== null &&
          owned() &&
          current.input.clientEventId === operation.input.clientEventId;
        const next = update(kept ? current : operation);
        if (kept) pendingOperationRef.current = next;
        if (ownsStorage()) rememberPendingComposerOperation(operationKey, next);
        return next;
      };

      let keepSteering = pending?.delivery === "steer";
      // Held from deciding this send's draft revision through its submit.
      // Assigned inside `resolveRevision`, so the declared type must not narrow.
      let releaseDraftSlot = null as (() => void) | null;

      const settleAccepted = (operation: PendingComposerOperation): void => {
        clearPending();
        // A send that emptied the box when it was sent leaves the box alone:
        // whatever is there now came after it.
        if (!operation.emptiedAtSend) {
          const draftWasUnchanged = valueRef.current === operation.draftAtSend;
          const resourcesWereUnchanged =
            JSON.stringify(restoredResourcesRef.current) ===
            JSON.stringify(operation.resourcesAtSend);
          const annotationsWereUnchanged =
            JSON.stringify(annotationsRef.current) === JSON.stringify(operation.annotationsAtSend);
          if (resourcesWereUnchanged) {
            restoredResourcesRef.current = [];
            setRestoredResources([]);
          }
          if (annotationsWereUnchanged) {
            annotationsRef.current = [];
            setAnnotations([]);
            setAnnotationReviewTargetId(null);
          }
          if (operation.clearDraftOnAccept && draftWasUnchanged) {
            valueRef.current = "";
            setValue("");
          }
        }
        onSent?.(operation.input.text, operation.input);
      };
      /**
       * A send refused for good gives back what it took out of the box: into
       * the box when nothing new was put there meanwhile, otherwise as a
       * failed message beside the others (Retry, Restore, Remove), so nothing
       * typed is lost. Returns true when it went back into the box. Only for
       * an operation that `emptiedAtSend`.
       */
      const giveBack = (operation: PendingComposerOperation, cause: unknown): boolean => {
        const textTaken = operation.clearDraftOnAccept;
        // The box cannot recreate a host selection. Keep the original input
        // for Retry, even when the host has already cleared the selection.
        const boxUntouched =
          !operation.hostAttachmentId &&
          !operation.contextSnapshot &&
          (!textTaken || valueRef.current === "") &&
          annotationsRef.current.length === 0 &&
          restoredResourcesRef.current.length === 0 &&
          !hasHostDraftContent(resolveSendExtras(sendExtrasRef.current));
        if (owned() && boxUntouched) {
          localEditRevision.current += 1;
          if (textTaken) {
            valueRef.current = operation.draftAtSend;
            setValue(operation.draftAtSend);
          }
          // Files the host held for the send come back as the files they are.
          restoredResourcesRef.current = [...(operation.input.resources ?? [])];
          annotationsRef.current = cloneAnnotations(operation.annotationsAtSend);
          setRestoredResources(restoredResourcesRef.current);
          setAnnotations(annotationsRef.current);
          return true;
        }
        const problem = asError(cause);
        const failed: OptimisticSendOperation = {
          ...hostAttachment(operation.hostAttachmentId),
          contextSnapshot: operation.contextSnapshot,
          clientEventId: operation.input.clientEventId ?? generateClientEventId(),
          delivery: operation.delivery,
          // Retried, it still goes to the running turn when there is one.
          ...(operation.steerOrSend ||
          (operation.delivery === "steer" && !steerOrSendUnsupportedRef.current)
            ? { steerOrSend: true }
            : {}),
          destination: "chat",
          text: operation.input.text,
          annotations: cloneAnnotations(operation.annotationsAtSend),
          resources: [...(operation.input.resources ?? [])],
          occurredAt: steeringOccurredAtRef.current,
          state: "failed",
          error: formatError(
            cause,
            composerSubmissionErrorMessage(
              t,
              problem,
              canBuyCreditsRef.current,
              showPurchasePromptsRef.current,
            ),
          ),
          retryable: composerSubmissionCanRetry(problem),
          outcomeUnknown: false,
          ...(problem instanceof OpenGeniApiError && problem.correlationId
            ? { correlationId: problem.correlationId }
            : {}),
          input: operation.input,
          draftPayload: operation.draftPayload ?? null,
          newerShadow: operation.newerShadow,
          canRetry: operation.canRetry,
        };
        if (owned()) {
          replaceOptimisticSends((current) => [...current, failed]);
        } else if (ownsStorage()) {
          rememberOptimisticSendOperations(operationKey, [
            ...restoreOptimisticSendOperations(
              t,
              operationKey,
              canBuyCreditsRef.current,
              showPurchasePromptsRef.current,
              offlineSendQueueRef.current,
            ),
            failed,
          ]);
        }
        return false;
      };
      /** The draft revision a send that never reached the server goes ahead from. */
      const resolveRevision = async (
        operation: PendingComposerOperation,
      ): Promise<{
        operation: PendingComposerOperation;
        saved: boolean;
        blocked: Error | null;
      }> => {
        releaseDraftSlot = await acquireDraftSlot();
        const resolved = await resolveSendDraftRevision(operation.draftPayload ?? null, owner);
        if (resolved.blocked || resolved.revision === undefined) {
          return { operation, saved: resolved.saved, blocked: resolved.blocked };
        }
        const revision = resolved.revision;
        return {
          operation: updatePending(operation, (current) => ({
            ...current,
            input: { ...current.input, expectedDraftRevision: revision },
          })),
          saved: resolved.saved,
          blocked: null,
        };
      };

      const deliver = async (operation: PendingComposerOperation, savedFirst: boolean) => {
        const wireDelivery = operation.steerOrSend ? "steer_or_send" : operation.delivery;
        if (durableDrafts) {
          const input = operation.input;
          const clientEventId = input.clientEventId;
          if (input.expectedDraftRevision === undefined || clientEventId === undefined) {
            throw new ComposerStateError(t("hooks.useComposer.theDurableComposerDraftIs"));
          }
          const result = await submitDurableSend(
            operation.draftPayload ?? null,
            owner,
            { revision: input.expectedDraftRevision, saved: savedFirst },
            async (revision) => {
              if (operation.contextSnapshot)
                await confirmContext("pending", input, ownedGeneration, revision);
              return await client.submitComposerDraft(workspaceId, sessionId, {
                text: input.text,
                annotations: input.annotations ?? [],
                resources: input.resources ?? [],
                // Absent while the draft follows the chat's settings.
                ...(input.model ? { model: input.model } : {}),
                ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
                ...(input.latencyMode ? { latencyMode: input.latencyMode } : {}),
                expectedDraftRevision: revision,
                clientEventId,
                delivery: wireDelivery,
                ...(input.controlEtag ? { controlEtag: input.controlEtag } : {}),
                ...(input.modelContext ? { modelContext: input.modelContext } : {}),
                ...(input.dictationRecordingIds
                  ? { dictationRecordingIds: input.dictationRecordingIds }
                  : {}),
                ...(input.mcpCredentialUpdates
                  ? { mcpCredentialUpdates: input.mcpCredentialUpdates }
                  : {}),
                ...(input.connectionAccounts
                  ? { connectionAccounts: input.connectionAccounts }
                  : {}),
                ...(input.personalResourceAttachment
                  ? { personalResourceAttachment: input.personalResourceAttachment }
                  : {}),
              });
            },
            (revision) => {
              // A retry repeats the revision this send went ahead from.
              updatePending(operation, (current) => ({
                ...current,
                input: { ...current.input, expectedDraftRevision: revision },
              }));
            },
          );
          followAcceptedDraft(result.draft);
          return result;
        }
        if (operation.contextSnapshot)
          await confirmContext("pending", operation.input, ownedGeneration);
        if (operation.delivery === "steer") {
          return await client.steerMessage(
            workspaceId,
            sessionId,
            operation.input,
            operation.steerOrSend ? { delivery: "steer_or_send" } : {},
          );
        }
        await client.sendMessage(workspaceId, sessionId, operation.input);
        return null;
      };
      // Before anything is accepted, a server without `steer_or_send` names it
      // in its refusal; this composer then chooses from its own view instead.
      const deliverOrFallBackOnce = async (
        operation: PendingComposerOperation,
        savedFirst = false,
      ) => {
        try {
          return await deliver(operation, savedFirst);
        } catch (cause) {
          if (!operation.steerOrSend || !rejectsSteerOrSend(cause)) throw cause;
          steerOrSendUnsupportedRef.current = true;
          const chosen = updatePending(operation, (current) => ({
            ...current,
            steerOrSend: false,
          }));
          return await deliver(chosen, true);
        }
      };
      // A refusal naming accounts that stopped working since the chat loaded
      // is fixed by the host leaving them out; the message then goes again
      // once, on its own, without a failed bubble. A second refusal stands.
      const deliverOrFallBack = async (operation: PendingComposerOperation, savedFirst = false) => {
        try {
          return await deliverOrFallBackOnce(operation, savedFirst);
        } catch (cause) {
          const revise = reviseRefusedAccountsRef.current;
          if (!revise || isOutcomeUnknownError(cause)) throw cause;
          const kept = pendingOperationRef.current;
          const latest =
            kept && kept.input.clientEventId === operation.input.clientEventId ? kept : operation;
          let accounts: SendMessageInput["connectionAccounts"] | null = null;
          try {
            accounts = await revise(asError(cause), latest.input);
          } catch {
            accounts = null;
          }
          if (!accounts || !owned()) throw cause;
          const revised = updatePending(latest, (current) => ({
            ...current,
            input: { ...current.input, connectionAccounts: accounts },
          }));
          return await deliverOrFallBackOnce(revised, true);
        }
      };
      // A `steer_or_send` the server resolved to a Send is an ordinary message:
      // it shows from the session's events, not as a Steer.
      const steered = (
        operation: PendingComposerOperation,
        result: Awaited<ReturnType<typeof deliver>>,
      ): result is NonNullable<typeof result> =>
        result !== null && (!operation.steerOrSend || result.routing === "accepted_for_steering");

      // A new message: it leaves the box now, in the same render that shows
      // it as sending. The operation holds its exact content from here on, so
      // a refusal can give it back and a retry repeats it byte for byte.
      let fresh: PendingComposerOperation | null = null;
      // A Send's own model context wins: nothing is prepared for it.
      const prepare =
        sendOptions?.modelContext === undefined ? prepareContextRef.current : undefined;
      if (!pending) {
        // Trimming is only an emptiness check. A non-blank prompt is
        // submitted byte-for-byte; the wire contract requires non-empty text
        // (z.string().min(1)) and the worker rejects whitespace-only text, so
        // a file-only message carries a minimal default and its attachments
        // still get delivered.
        const sendText = hasText ? rawText : hasAnnotations ? "" : FILE_ONLY_MESSAGE_TEXT(t);
        pendingClientEventId.current ??= generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const policyPick = pickedPolicy(policyPickedRef, policyRef);
        const input = composeSendInput(sendText, pendingClientEventId.current, extras, {
          ...policyPick,
          ...(effectiveControl?.controlEtag ? { controlEtag: effectiveControl.controlEtag } : {}),
          resources: mergeResources(resourcesAtSend, extras.resources ?? []),
          annotations: cloneAnnotations(annotationsAtSend),
          ...takeDictationsForSend(dictationIdsRef, explicit === undefined),
        });
        const takesText = explicit === undefined;
        const draftBase = draftRef.current;
        fresh = {
          ...hostAttachment(extras.hostAttachmentId),
          ...(prepare ? { contextSnapshot: { selection: input.modelContext } } : {}),
          delivery,
          ...(delivery === "steer" && steerOrSend && !steerOrSendUnsupportedRef.current
            ? { steerOrSend: true }
            : {}),
          input,
          draftAtSend,
          resourcesAtSend,
          annotationsAtSend: cloneAnnotations(annotationsAtSend),
          // What stays in the box while this send runs.
          newerShadow: {
            text: takesText ? "" : draftAtSend,
            resources: [],
            annotations: [],
            ...(policyPick ? { policy: policyPick } : {}),
          },
          clearDraftOnAccept: takesText,
          emptiedAtSend: true,
          draftPayload:
            durableDrafts && draftBase && currentPolicy
              ? composerDraftPayload(
                  draftBase,
                  sendText,
                  resourcesAtSend,
                  annotationsAtSend,
                  policyPick,
                  extras.resources ?? [],
                )
              : null,
          canRetry: true,
        };
        pendingOperationRef.current = fresh;
        if (ownsStorage()) rememberPendingComposerOperation(operationKey, fresh);
        localEditRevision.current += 1;
        if (takesText) {
          valueRef.current = "";
          setValue("");
        }
        annotationsRef.current = [];
        restoredResourcesRef.current = [];
        setAnnotations([]);
        setAnnotationReviewTargetId(null);
        setRestoredResources([]);
      }
      const shown = pending ?? fresh;
      if (shown?.contextSnapshot) dispatchingContext.current = shown.input.clientEventId;
      if (delivery === "steer") {
        if (steeringRef.current?.clientEventId !== pending?.input.clientEventId) {
          steeringOccurredAtRef.current = new Date().toISOString();
        }
        setSteering({
          phase: "submitting",
          text: shown?.input.text ?? rawText,
          clientEventId: shown?.input.clientEventId ?? pendingClientEventId.current,
          triggerEventId: null,
          turnId: null,
        });
      }
      setSending(true);
      setError(null);
      // As for a queued Send: the host lets go of what this message carries
      // (its ready files) as the box empties.
      const prepared =
        fresh && prepare && ownsStorage()
          ? withOptionalContext(prepare, fresh.input, preparationOwner.current?.signal)
          : null;
      if (fresh) onSubmitted?.(fresh.input.text, fresh.input);
      try {
        if (pending) {
          let acceptedEvent: SessionEvent | null = null;
          try {
            const events = await client.listEvents(workspaceId, sessionId, {
              includeTypes: ["user.message"],
              limit: 100,
              payloadMode: "none",
            });
            acceptedEvent =
              events.find(
                (event) =>
                  event.type === "user.message" &&
                  event.clientEventId === pending.input.clientEventId,
              ) ?? null;
          } catch (cause) {
            if (
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration
            ) {
              const problem = markActionFailure(asError(cause));
              setError(problem);
              if (pending.delivery === "steer") {
                keepSteering = true;
                setSteering({
                  phase: "failed",
                  text: pending.input.text,
                  clientEventId: pending.input.clientEventId ?? null,
                  triggerEventId: null,
                  turnId: null,
                  error: t("hooks.useComposer.notConfirmedRetry"),
                  outcomeUnknown: true,
                });
              }
            }
            return false;
          }
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return false;
          }
          if (acceptedEvent) {
            if (durableDrafts) await loadDraft(false);
            if (pending.delivery === "steer") {
              keepSteering = true;
              setSteering({
                phase: "accepted",
                text: pending.input.text,
                clientEventId: pending.input.clientEventId ?? null,
                triggerEventId: acceptedEvent.id,
                turnId: null,
              });
            }
            settleAccepted(pending);
            return true;
          }
          if (!pending.canRetry) {
            setError(new ComposerReconciliationRequiredError());
            return false;
          }
          let retried = pending;
          try {
            let savedFirst = false;
            if (durableDrafts && pending.input.expectedDraftRevision === undefined) {
              // It never reached the server (the page went away before it
              // was submitted), so it goes ahead from the draft as it is now.
              const resolved = await resolveRevision(pending);
              if (resolved.blocked) throw resolved.blocked;
              retried = resolved.operation;
              savedFirst = resolved.saved;
            } else if (durableDrafts) {
              releaseDraftSlot = await acquireDraftSlot();
            }
            const result = await deliverOrFallBack(retried, savedFirst);
            if (pending.delivery === "steer" && steered(pending, result)) {
              keepSteering = true;
              setSteering({
                phase: "accepted",
                text: pending.input.text,
                clientEventId: pending.input.clientEventId ?? null,
                triggerEventId: result.accepted.id,
                turnId: result.turn.id,
                stoppingPreviousAttempt:
                  result.replay !== true && (result.interruptionCount ?? 0) > 0,
              });
            } else {
              keepSteering = false;
            }
          } catch (cause) {
            if (retried.contextSnapshot && (!owned() || disposedRef.current || !ownsStorage()))
              return false;
            const problem = asError(cause);
            const outcomeUnknown =
              isOutcomeUnknownError(cause) ||
              (Boolean(retried.contextSnapshot) && cause instanceof ComposerStateError);
            notifyComposerObserver(
              onDeliveryErrorRef.current,
              problem,
              pending.input,
              pending.delivery,
            );
            if (!outcomeUnknown) {
              clearPending();
              keepSteering = false;
              if (retried.emptiedAtSend && !giveBack(retried, cause)) {
                // It is shown as a failed message instead; no second notice.
                return false;
              }
            } else {
              if (releaseDraftSlot && retried.emptiedAtSend) {
                await keepUndeliveredSendInDraft(
                  retried.draftPayload,
                  retried.input.expectedDraftRevision,
                  owner,
                );
              }
              if (pending.delivery === "steer") {
                keepSteering = true;
                setSteering({
                  phase: "failed",
                  text: pending.input.text,
                  clientEventId: pending.input.clientEventId ?? null,
                  triggerEventId: null,
                  turnId: null,
                  error: t("hooks.useComposer.notConfirmedRetry"),
                  outcomeUnknown: true,
                });
              }
            }
            if (
              targetKeyRef.current === ownedTargetKey &&
              targetGeneration.current === ownedGeneration
            ) {
              setError(markActionFailure(problem));
            }
            return false;
          }
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return false;
          }
          settleAccepted(pending);
          return true;
        }

        if (!fresh) return false;
        let operation: PendingComposerOperation = fresh;
        if (prepared) {
          const input = await prepared;
          if (
            !owned() ||
            disposedRef.current ||
            !ownsStorage() ||
            pendingOperationRef.current?.input.clientEventId !== input.clientEventId
          )
            return false;
          operation = updatePending(operation, (current) => ({ ...current, input }));
        }
        let savedFirst = false;
        if (durableDrafts) {
          // The slot first: a save of this page's that is still under way
          // lands before the send names its revision. No save is made here
          // in the usual case (see `resolveSendDraftRevision`).
          const resolved = await resolveRevision(operation);
          if (resolved.blocked) {
            // An outage stopped the save this send needed: nothing was sent.
            // The save already reported it.
            clearPending();
            giveBack(operation, resolved.blocked);
            return false;
          }
          operation = resolved.operation;
          savedFirst = resolved.saved;
        }
        if (!owned()) return false;
        try {
          const result = await deliverOrFallBack(operation, savedFirst);
          if (delivery === "steer" && steered(operation, result)) {
            keepSteering = true;
            setSteering({
              phase: "accepted",
              text: operation.input.text,
              clientEventId: operation.input.clientEventId ?? null,
              triggerEventId: result.accepted.id,
              turnId: result.turn.id,
              stoppingPreviousAttempt:
                result.replay !== true && (result.interruptionCount ?? 0) > 0,
            });
          }
        } catch (cause) {
          if (operation.contextSnapshot && (!owned() || disposedRef.current || !ownsStorage()))
            return false;
          notifyComposerObserver(
            onDeliveryErrorRef.current,
            asError(cause),
            operation.input,
            operation.delivery,
          );
          if (!isOutcomeUnknownError(cause)) {
            clearPending();
            if (!giveBack(operation, cause)) {
              // It is shown as a failed message instead; no second notice.
              return false;
            }
          } else {
            if (releaseDraftSlot && operation.emptiedAtSend) {
              await keepUndeliveredSendInDraft(
                operation.draftPayload,
                operation.input.expectedDraftRevision,
                owner,
              );
            }
            if (delivery === "steer") {
              keepSteering = true;
              setSteering({
                phase: "failed",
                text: operation.input.text,
                clientEventId: operation.input.clientEventId ?? null,
                triggerEventId: null,
                turnId: null,
                error: t("hooks.useComposer.notConfirmedRetry"),
                outcomeUnknown: true,
              });
            }
          }
          if (
            targetKeyRef.current === ownedTargetKey &&
            targetGeneration.current === ownedGeneration
          ) {
            setError(markActionFailure(asError(cause)));
          }
          return false;
        }
        if (
          targetKeyRef.current !== ownedTargetKey ||
          targetGeneration.current !== ownedGeneration
        ) {
          return false;
        }
        settleAccepted(operation);
        return true;
      } finally {
        if (shown?.contextSnapshot && dispatchingContext.current === shown.input.clientEventId) {
          dispatchingContext.current = undefined;
        }
        releaseDraftSlot?.();
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setSending(false);
          if (delivery === "steer" && !keepSteering) setSteering(null);
        }
      }
    },
    [
      acquireDraftSlot,
      client,
      confirmContext,
      durableDrafts,
      formatError,
      onSent,
      onSubmitted,
      followAcceptedDraft,
      keepUndeliveredSendInDraft,
      localDraft,
      ownsStorage,
      pendingOperationKey,
      replaceOptimisticSends,
      resolveSendDraftRevision,
      sending,
      sessionId,
      submitDurableSend,
      targetKey,
      workspaceId,
      loadDraft,
      t,
      targetGeneration,
      pendingOperationRef,
      dispatchingContext,
      pendingClientEventId,
      valueRef,
      annotationsRef,
      restoredResourcesRef,
      policyRef,
      sendExtrasRef,
      sendBlockedRef,
      targetKeyRef,
      setRestoredResources,
      setAnnotations,
      setAnnotationReviewTargetId,
      setValue,
      localEditRevision,
      steerOrSendUnsupportedRef,
      steeringOccurredAtRef,
      canBuyCreditsRef,
      showPurchasePromptsRef,
      offlineSendQueueRef,
      reviseRefusedAccountsRef,
      prepareContextRef,
      effectiveControlRef,
      policyPickedRef,
      dictationIdsRef,
      draftRef,
      steeringRef,
      setSteering,
      setSending,
      setError,
      preparationOwner,
      disposedRef,
      onDeliveryErrorRef,
    ],
  );

  const sendToQueue = useCallback(
    async (
      explicit?: string,
      steerOrSend = false,
      sendOptions?: ComposerSendOptions,
    ): Promise<boolean> => {
      if (pendingOperationRef.current?.delivery === "send") {
        return await dispatch("send", explicit);
      }
      const rawText = explicit ?? valueRef.current;
      const annotationsAtSend = cloneAnnotations(annotationsRef.current);
      const currentPolicy = policyRef.current;
      const hasText = rawText.trim().length > 0;
      const hasAnnotations = annotationsAtSend.length > 0;
      const annotationsComplete = annotationsAtSend.every(
        (annotation) => annotation.note.trim().length > 0,
      );
      const extras = extrasForSend(resolveSendExtras(sendExtrasRef.current), sendOptions);
      const resources = mergeResources(restoredResourcesRef.current, extras.resources ?? []);
      if (
        !sessionId ||
        (!currentPolicy && !localDraft) ||
        sending ||
        !annotationsComplete ||
        (!hasText && !hasAnnotations && resources.length === 0) ||
        sendBlockedRef.current?.() === true ||
        targetKeyRef.current !== targetKey
      ) {
        return false;
      }
      const sendText = hasText ? rawText : hasAnnotations ? "" : FILE_ONLY_MESSAGE_TEXT(t);
      const clientEventId = generateClientEventId();
      const effectiveControl = effectiveControlRef.current;
      const input = composeSendInput(sendText, clientEventId, extras, {
        ...pickedPolicy(policyPickedRef, policyRef),
        ...(effectiveControl?.controlEtag ? { controlEtag: effectiveControl.controlEtag } : {}),
        resources,
        annotations: annotationsAtSend,
        ...takeDictationsForSend(dictationIdsRef, explicit === undefined),
      });
      const currentPayload = currentDraftPayload();
      const hasEarlierUnsettledSend = optimisticSendsRef.current.some(
        (candidate) => candidate.state !== "failed" || candidate.outcomeUnknown === true,
      );
      // A Send's own model context wins: nothing is prepared for it.
      const prepare =
        sendOptions?.modelContext === undefined ? prepareContextRef.current : undefined;
      const operation: OptimisticSendOperation = {
        ...hostAttachment(extras.hostAttachmentId),
        ...(prepare
          ? { contextSnapshot: { selection: input.modelContext }, preparing: true as const }
          : {}),
        clientEventId,
        delivery: "send",
        ...(steerOrSend && !steerOrSendUnsupportedRef.current ? { steerOrSend: true } : {}),
        destination:
          effectiveControl?.state === "paused" || hasEarlierUnsettledSend
            ? "queue"
            : (sendDestinationRef.current?.() ?? "chat"),
        text: sendText,
        annotations: annotationsAtSend,
        resources,
        occurredAt: new Date().toISOString(),
        state: "sending",
        input,
        draftPayload: currentPayload ? { ...currentPayload, text: sendText } : null,
        ...(offlineSendQueueRef.current ? { untried: true as const } : {}),
        newerShadow: {
          text: explicit === undefined ? "" : valueRef.current,
          resources: explicit === undefined ? [] : [...restoredResourcesRef.current],
          annotations: explicit === undefined ? [] : cloneAnnotations(annotationsRef.current),
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
        canRetry: true,
      };
      // The local submission acknowledgement owns the composer before any
      // host callback or queued processor can observe it. Hosts commonly use
      // onSubmitted to remove attachment/repository state, and those updates
      // may synchronously re-render the controlled composer. Clear the refs
      // first so that handoff cannot re-project the submitted text as the next
      // draft. The immutable operation above still owns the exact retry input.
      if (explicit === undefined) {
        valueRef.current = "";
        annotationsRef.current = [];
        restoredResourcesRef.current = [];
        localEditRevision.current += 1;
        setValue("");
        setAnnotations([]);
        setAnnotationReviewTargetId(null);
        setRestoredResources([]);
      }
      replaceOptimisticSends((current) => {
        // The edited version of a failed message goes out in that message's
        // place, ahead of the ones that waited behind it.
        const editingIndex =
          explicit === undefined ? current.findIndex((candidate) => candidate.editing) : -1;
        if (editingIndex < 0) return [...current, operation];
        return [...current.slice(0, editingIndex), operation, ...current.slice(editingIndex + 1)];
      });
      if (prepare && ownsStorage()) {
        const owner = preparationOwner.current?.signal;
        void withOptionalContext(prepare, input, owner).then((prepared) => {
          if (owner?.aborted || !ownsStorage() || disposedRef.current) return;
          replaceOptimisticSends((current) =>
            current.map((candidate) =>
              candidate.clientEventId === clientEventId && candidate.preparing
                ? { ...candidate, input: prepared, preparing: undefined }
                : candidate,
            ),
          );
          processOptimisticSendsRef.current();
        });
      } else {
        queueMicrotask(processOptimisticSends);
      }
      setError(null);
      onSubmitted?.(sendText, input);
      return true;
    },
    [
      currentDraftPayload,
      dispatch,
      localDraft,
      onSubmitted,
      ownsStorage,
      processOptimisticSends,
      replaceOptimisticSends,
      sending,
      sessionId,
      targetKey,
      t,
      pendingOperationRef,
      valueRef,
      annotationsRef,
      policyRef,
      sendExtrasRef,
      restoredResourcesRef,
      sendBlockedRef,
      targetKeyRef,
      effectiveControlRef,
      policyPickedRef,
      dictationIdsRef,
      optimisticSendsRef,
      prepareContextRef,
      steerOrSendUnsupportedRef,
      sendDestinationRef,
      offlineSendQueueRef,
      localEditRevision,
      setValue,
      setAnnotations,
      setAnnotationReviewTargetId,
      setRestoredResources,
      preparationOwner,
      disposedRef,
      processOptimisticSendsRef,
      setError,
    ],
  );
  const steer = useCallback(
    async (text?: string, sendOptions?: ComposerSendOptions) =>
      await dispatch("steer", text, false, sendOptions),
    [dispatch],
  );
  // Send takes its busy path while a turn runs or prompts wait, except in a
  // paused workstream, where it keeps ordinary queueing so a Send never
  // resumes it implicitly.
  const takesBusyPath = useCallback(
    (): boolean =>
      effectiveControlRef.current?.state !== "paused" && sendDestinationRef.current?.() === "queue",
    [effectiveControlRef, sendDestinationRef],
  );
  const send = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> => {
      // A retained uncertain Send keeps its own delivery; only fresh input
      // follows the busy-send preference. Under `steer` the server makes the
      // real choice (`steer_or_send`), atomically with the turn state: this
      // view only picks how the message shows until it answers, so a stale
      // view can never queue a message meant for the running turn.
      if (
        busySendRef.current === "steer" &&
        pendingOperationRef.current?.delivery !== "send" &&
        // A host attachment taken back to edit already has a place in
        // the offline queue. Replace it there, still using steer_or_send.
        !(
          explicit === undefined &&
          optimisticSendsRef.current.some(
            (entry) => entry.editing && (entry.hostAttachmentId || entry.contextSnapshot),
          )
        ) &&
        takesBusyPath()
      ) {
        return await dispatch("steer", explicit, true, sendOptions);
      }
      return await sendToQueue(explicit, busySendRef.current === "steer", sendOptions);
    },
    [dispatch, sendToQueue, takesBusyPath, busySendRef, pendingOperationRef, optimisticSendsRef],
  );
  const queueSend = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> =>
      await sendToQueue(explicit, false, sendOptions),
    [sendToQueue],
  );
  const sendAlternate = useCallback(
    async (explicit?: string, sendOptions?: ComposerSendOptions): Promise<boolean> =>
      busySendRef.current === "steer"
        ? await sendToQueue(explicit, false, sendOptions)
        : await steer(explicit, sendOptions),
    [sendToQueue, steer, busySendRef],
  );
  const alternateSend: ComposerBusySend | null =
    !singleSend && takesBusyPath() ? (busySend === "steer" ? "queue" : "steer") : null;

  const retryOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (sendBlockedRef.current?.() === true) return;
      const currentSteering = steeringRef.current;
      if (currentSteering?.phase === "failed" && currentSteering.clientEventId === clientEventId) {
        void dispatch("steer");
        return;
      }
      replaceOptimisticSends((current) =>
        current.map((operation) => {
          if (operation.clientEventId !== clientEventId || operation.state !== "failed") {
            return operation;
          }
          if (operation.outcomeUnknown) {
            return { ...operation, state: "sending", error: undefined };
          }
          if (operation.retryable === false) return operation;
          const nextClientEventId = generateClientEventId();
          const currentPersonalResourceAttachment = resolveSendExtras(
            sendExtrasRef.current,
          ).personalResourceAttachment;
          const retryInput = composeSendInput(
            operation.text,
            nextClientEventId,
            {
              ...operation.input,
              ...(currentPersonalResourceAttachment
                ? { personalResourceAttachment: currentPersonalResourceAttachment }
                : {}),
            },
            {
              ...(effectiveControlRef.current?.controlEtag
                ? { controlEtag: effectiveControlRef.current.controlEtag }
                : {}),
              resources: operation.resources,
              annotations: operation.annotations,
            },
          );
          return {
            ...operation,
            clientEventId: nextClientEventId,
            input: retryInput,
            draftPayload: operation.draftPayload,
            // A new key goes ahead from the draft as it is now.
            expectedDraftRevision: undefined,
            occurredAt: new Date().toISOString(),
            state: "sending",
            error: undefined,
            retryable: undefined,
            outcomeUnknown: false,
            ...(offlineSendQueueRef.current ? { untried: true as const } : {}),
            canRetry: true,
          };
        }),
      );
      // A message that failed because the chat's draft could not be read
      // reads it again; it waits for that read instead of failing at once.
      if (
        offlineSendQueueRef.current &&
        draftReadRefusedRef.current &&
        draftRef.current === null &&
        durableDrafts
      ) {
        draftReadRefusedRef.current = null;
        void loadDraft(false);
      }
      queueMicrotask(processOptimisticSends);
    },
    [
      dispatch,
      durableDrafts,
      loadDraft,
      processOptimisticSends,
      replaceOptimisticSends,
      sendBlockedRef,
      steeringRef,
      sendExtrasRef,
      effectiveControlRef,
      offlineSendQueueRef,
      draftReadRefusedRef,
      draftRef,
    ],
  );

  const removeOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (steeringRef.current?.clientEventId === clientEventId) {
        pendingOperationRef.current = null;
        pendingClientEventId.current = null;
        forgetPendingComposerOperation(pendingOperationKey);
        setSteering(null);
        setError(null);
        return;
      }
      const removed = optimisticSendsRef.current.find(
        (operation) => operation.clientEventId === clientEventId,
      );
      // Under the offline queue a message still sending can be removed only
      // while it waits behind another one: it has never been tried, so it
      // cannot have reached the server. The one waiting for the connection
      // has been tried, and a try without an answer may have arrived; so may
      // one an earlier app version tried out of order (its outcome unknown).
      if (
        removed?.state === "sending" &&
        !(
          offlineSendQueueRef.current &&
          !removed.outcomeUnknown &&
          optimisticSendWaiting(optimisticSendsRef.current, serviceWaitRef.current).get(
            clientEventId,
          ) === "earlier"
        )
      ) {
        return;
      }
      replaceOptimisticSends((current) =>
        current.filter((operation) => operation.clientEventId !== clientEventId),
      );
      if (removed?.state === "failed" && removed.draftPayload) {
        void forgetRemovedSendDraft(removed.draftPayload);
      }
    },
    [
      forgetRemovedSendDraft,
      pendingOperationKey,
      replaceOptimisticSends,
      steeringRef,
      pendingOperationRef,
      pendingClientEventId,
      setSteering,
      setError,
      optimisticSendsRef,
      offlineSendQueueRef,
      serviceWaitRef,
    ],
  );

  return {
    steer,
    takesBusyPath,
    send,
    queueSend,
    sendAlternate,
    alternateSend,
    retryOptimisticMessage,
    removeOptimisticMessage,
  };
}

/** Pausing, stopping and resuming the session. */
function useSessionControls({
  fields,
  settings,
  loading,
  saving,
  sessionId,
  options,
  client,
  workspaceId,
  targetKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  saving: DraftSaving;
  sessionId: string | null | undefined;
  options: UseComposerOptions;
  client: EmbeddedSessionClientLike<ChatClient>;
  workspaceId: string;
  targetKey: string;
}) {
  const {
    annotations,
    pausing,
    setPausing,
    stopping,
    setStopping,
    setStopConfirmation,
    stopConfirmationReasonRef,
    setAcceptedControl,
    resuming,
    setResuming,
    setError,
    restoredResources,
    pendingOperationRef,
    targetGeneration,
  } = fields;
  const { sendExtrasRef } = settings;
  const { effectiveControlRef, targetKeyRef } = loading;
  const { flushDraft } = saving;

  // A send is possible with non-empty text OR with ≥1 attached resource (a
  // file-only message). Resources ride in `sendExtras`, so we resolve them here
  // — keeping useComposer attachment-agnostic while still lighting up the send
  // affordance the moment a file is ready. Attachment hosts bind `sendBlocked`
  // to unresolved uploads so direct send()/steer() calls fail closed too.
  const hasReadyResources =
    restoredResources.length > 0 ||
    (resolveSendExtras(sendExtrasRef.current).resources?.length ?? 0) > 0;
  const hasPendingOperation = pendingOperationRef.current !== null;
  const annotationsComplete = annotations.every((annotation) => annotation.note.trim().length > 0);

  const pause = useCallback(
    async (reason?: string): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || pausing || targetKeyRef.current !== ownedTargetKey) {
        return;
      }
      setPausing(true);
      setError(null);
      try {
        const clientEventId = generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const result = await replayOutcomeUnknown(() =>
          client.pauseSession(workspaceId, sessionId, {
            clientEventId,
            ...(reason !== undefined ? { reason } : {}),
            ...(effectiveControl?.controlEtag
              ? { expectedControlEtag: effectiveControl.controlEtag }
              : {}),
          }),
        );
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(normalizeError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setPausing(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      pausing,
      targetKey,
      targetGeneration,
      targetKeyRef,
      setPausing,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  const runStop = useCallback(
    async (reason: string | undefined, expectOnlyReply: boolean): Promise<boolean> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || stopping || targetKeyRef.current !== ownedTargetKey) return false;
      setStopping(true);
      setError(null);
      setStopConfirmation(null);
      try {
        // Save the draft first: Stop puts queued messages back after it.
        await flushDraft().catch(() => undefined);
        const clientEventId = generateClientEventId();
        const request = { clientEventId, ...(reason !== undefined ? { reason } : {}) };
        const pauseInstead = () =>
          replayOutcomeUnknown(() => client.pauseSession(workspaceId, sessionId, request));
        const stopSession = client.stopSession?.bind(client);
        // Stop ends the chat's own reply in one press. When it would also end
        // working sub-chats or background commands, the server stops nothing
        // and says how many, so the person can confirm. A server from before
        // this ignores the flag and stops everything, as Stop always did.
        const stopRequest = expectOnlyReply ? { ...request, expectOnlyReply: true } : request;
        // A client or server from before Stop pauses instead, which still ends the run.
        const result = stopSession
          ? await replayOutcomeUnknown(() =>
              stopSession(workspaceId, sessionId, stopRequest),
            ).catch(async (cause: unknown) => {
              if (!rejectsStopAction(cause)) throw cause;
              return await pauseInstead();
            })
          : await pauseInstead();
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
        return true;
      } catch (cause) {
        const beyondReply = stopNeedsConfirmation(cause);
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          if (beyondReply) {
            stopConfirmationReasonRef.current = reason;
            setStopConfirmation({
              agentCount: beyondReply.subSessionCount,
              commandCount: beyondReply.backgroundCommandCount,
            });
          } else {
            setError(markActionFailure(normalizeError(cause)));
          }
        }
        return false;
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setStopping(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      stopping,
      targetKey,
      flushDraft,
      targetGeneration,
      targetKeyRef,
      setStopping,
      setError,
      setStopConfirmation,
      setAcceptedControl,
      stopConfirmationReasonRef,
    ],
  );
  const confirmStopBeyondReply = options.confirmStopBeyondReply === true;
  const stop = useCallback(
    async (reason?: string) => await runStop(reason, confirmStopBeyondReply),
    [confirmStopBeyondReply, runStop],
  );
  const confirmStop = useCallback(
    async () => await runStop(stopConfirmationReasonRef.current, false),
    [runStop, stopConfirmationReasonRef],
  );
  const cancelStopConfirmation = useCallback(
    () => setStopConfirmation(null),
    [setStopConfirmation],
  );

  const resume = useCallback(
    async (reason?: string): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || resuming || targetKeyRef.current !== ownedTargetKey) return;
      setResuming(true);
      setError(null);
      try {
        const clientEventId = generateClientEventId();
        const effectiveControl = effectiveControlRef.current;
        const result = await replayOutcomeUnknown(() =>
          client.resumeSession(workspaceId, sessionId, {
            clientEventId,
            ...(reason !== undefined ? { reason } : {}),
            ...(effectiveControl?.controlEtag
              ? { expectedControlEtag: effectiveControl.controlEtag }
              : {}),
          }),
        );
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setAcceptedControl(result.effectiveControl);
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(normalizeError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setResuming(false);
        }
      }
    },
    [
      client,
      workspaceId,
      sessionId,
      resuming,
      targetKey,
      targetGeneration,
      targetKeyRef,
      setResuming,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  const resumeScope = useCallback(
    async (option: EffectiveControlResumeOption): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || resuming || targetKeyRef.current !== ownedTargetKey) return;
      setResuming(true);
      setError(null);
      try {
        if (option.scope === "workspace") {
          const workspaceBlocker = effectiveControlRef.current?.blockers.find(
            (blocker) => blocker.kind === "workspace",
          );
          if (!client.setWorkspaceInferenceState) {
            throw new ComposerWorkspaceControlUnavailableError();
          }
          const clientEventId = generateClientEventId();
          await replayOutcomeUnknown(() =>
            client.setWorkspaceInferenceState!(workspaceId, {
              action: "resume",
              clientEventId,
              ...(workspaceBlocker ? { expectedRevision: workspaceBlocker.revision } : {}),
            }),
          );
        } else if (option.scope === "session" && option.targetId) {
          const target = await client.getQueue(workspaceId, option.targetId);
          if (
            targetKeyRef.current !== ownedTargetKey ||
            targetGeneration.current !== ownedGeneration
          ) {
            return;
          }
          const clientEventId = generateClientEventId();
          await replayOutcomeUnknown(() =>
            client.resumeSession(workspaceId, option.targetId!, {
              clientEventId,
              expectedControlEtag: target.effectiveControl.controlEtag,
            }),
          );
        } else {
          const clientEventId = generateClientEventId();
          const effectiveControl = effectiveControlRef.current;
          const result = await replayOutcomeUnknown(() =>
            client.resumeSession(workspaceId, sessionId, {
              clientEventId,
              ...(effectiveControl?.controlEtag
                ? { expectedControlEtag: effectiveControl.controlEtag }
                : {}),
            }),
          );
          if (
            targetKeyRef.current === ownedTargetKey &&
            targetGeneration.current === ownedGeneration
          ) {
            setAcceptedControl(result.effectiveControl);
          }
        }
      } catch (cause) {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setError(markActionFailure(asError(cause)));
        }
      } finally {
        if (
          targetKeyRef.current === ownedTargetKey &&
          targetGeneration.current === ownedGeneration
        ) {
          setResuming(false);
        }
      }
    },
    [
      client,
      resuming,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      setResuming,
      setError,
      effectiveControlRef,
      setAcceptedControl,
    ],
  );

  return {
    hasReadyResources,
    hasPendingOperation,
    annotationsComplete,
    pause,
    stop,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
  };
}

/** Editing the text, its annotations and the model choice. */
function useComposerEditing({
  fields,
  settings,
  loading,
  targetKey,
  pendingOperationKey,
}: {
  fields: ComposerFields;
  settings: ComposerSettings;
  loading: DraftLoading;
  targetKey: string;
  pendingOperationKey: string | null;
}) {
  const {
    setValue,
    setAnnotations,
    setAnnotationReviewTargetId,
    setPolicy,
    setRestoredResources,
    pendingOperationRef,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    setPolicyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    savePickPromptlyRef,
  } = fields;
  const { sendExtrasRef } = settings;
  const { targetKeyRef, setOptimisticDraftShadow } = loading;

  const updateValue = useCallback(
    (next: string) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      valueRef.current = next;
      // Text dictated and then cleared away is not what the next message says.
      if (!next.trim()) dictationIdsRef.current = [];
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: next,
          resources: mergeResources(
            restoredResourcesRef.current,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: annotationsRef.current,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: next,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setValue(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      valueRef,
      dictationIdsRef,
      pendingOperationRef,
      restoredResourcesRef,
      sendExtrasRef,
      annotationsRef,
      policyPickedRef,
      policyRef,
      setValue,
    ],
  );

  const updateAnnotations = useCallback(
    (next: DraftTimelineAnnotation[], reviewTargetId: string | null = null) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      annotationsRef.current = next;
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: valueRef.current,
          resources: mergeResources(
            restoredResourcesRef.current,
            resolveSendExtras(sendExtrasRef.current).resources ?? [],
          ),
          annotations: next,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: next,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setAnnotations(next);
      setAnnotationReviewTargetId(reviewTargetId);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      annotationsRef,
      pendingOperationRef,
      valueRef,
      restoredResourcesRef,
      sendExtrasRef,
      policyPickedRef,
      policyRef,
      setAnnotations,
      setAnnotationReviewTargetId,
    ],
  );

  const addAnnotation = useCallback(
    (annotation: DraftTimelineAnnotation) => {
      const next = [...annotationsRef.current, annotation];
      updateAnnotations(next, annotation.id);
    },
    [updateAnnotations, annotationsRef],
  );

  const updateAnnotation = useCallback(
    (id: string, note: string) => {
      updateAnnotations(
        annotationsRef.current.map((annotation) =>
          annotation.id === id ? { ...annotation, note } : annotation,
        ),
      );
    },
    [updateAnnotations, annotationsRef],
  );

  const removeAnnotation = useCallback(
    (id: string) => {
      updateAnnotations(annotationsRef.current.filter((annotation) => annotation.id !== id));
    },
    [updateAnnotations, annotationsRef],
  );

  const clearAnnotationReviewTarget = useCallback(() => {
    setAnnotationReviewTargetId(null);
  }, [setAnnotationReviewTargetId]);

  const requestAnnotationReview = useCallback(
    (id?: string) => {
      const current = annotationsRef.current;
      if (current.length === 0) {
        setAnnotationReviewTargetId(null);
        return;
      }
      if (id && current.some((annotation) => annotation.id === id)) {
        setAnnotationReviewTargetId(id);
        return;
      }
      const incomplete = current.find((annotation) => annotation.note.trim().length === 0);
      setAnnotationReviewTargetId(incomplete?.id ?? current[0]!.id);
    },
    [annotationsRef, setAnnotationReviewTargetId],
  );

  const updatePolicy = useCallback(
    (next: ComposerPolicy): void => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      policyRef.current = next;
      policyPickedRef.current = true;
      savePickPromptlyRef.current = true;
      setPolicyPicked(policyPickedRef.current);
      const shadow = {
        text: valueRef.current,
        resources: mergeResources(
          restoredResourcesRef.current,
          resolveSendExtras(sendExtrasRef.current).resources ?? [],
        ),
        annotations: annotationsRef.current,
        policy: next,
      };
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        shadow,
      );
      setOptimisticDraftShadow(shadow);
      setPolicy(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      policyRef,
      policyPickedRef,
      savePickPromptlyRef,
      setPolicyPicked,
      valueRef,
      restoredResourcesRef,
      sendExtrasRef,
      annotationsRef,
      pendingOperationRef,
      setPolicy,
    ],
  );

  const updateModel = useCallback(
    (model: string): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, model });
    },
    [updatePolicy, policyRef],
  );

  const updateReasoningEffort = useCallback(
    (reasoningEffort: ReasoningEffort): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, reasoningEffort });
    },
    [updatePolicy, policyRef],
  );

  const updateLatencyMode = useCallback(
    (latencyMode: LatencyMode): void => {
      const current = policyRef.current;
      if (current) updatePolicy({ ...current, latencyMode });
    },
    [updatePolicy, policyRef],
  );

  const removeRestoredResource = useCallback(
    (index: number) => {
      if (targetKeyRef.current !== targetKey) return;
      localEditRevision.current += 1;
      const next = restoredResourcesRef.current.filter((_, candidate) => candidate !== index);
      restoredResourcesRef.current = next;
      pendingOperationRef.current = updatePendingComposerShadow(
        pendingOperationKey,
        pendingOperationRef.current,
        {
          text: valueRef.current,
          resources: mergeResources(next, resolveSendExtras(sendExtrasRef.current).resources ?? []),
          annotations: annotationsRef.current,
          policy: pickedPolicy(policyPickedRef, policyRef),
        },
      );
      setOptimisticDraftShadow({
        text: valueRef.current,
        resources: mergeResources(next, resolveSendExtras(sendExtrasRef.current).resources ?? []),
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      setRestoredResources(next);
    },
    [
      pendingOperationKey,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      localEditRevision,
      restoredResourcesRef,
      pendingOperationRef,
      valueRef,
      sendExtrasRef,
      annotationsRef,
      policyPickedRef,
      policyRef,
      setRestoredResources,
    ],
  );

  const hasDraftContent = useCallback((): boolean => {
    const current = draftRef.current;
    const extras = resolveSendExtras(sendExtrasRef.current);
    return (
      valueRef.current.length > 0 ||
      annotationsRef.current.length > 0 ||
      restoredResourcesRef.current.length > 0 ||
      hasHostDraftContent(extras) ||
      (current?.sourceTurnId !== null && current?.sourceTurnId !== undefined)
    );
  }, [draftRef, sendExtrasRef, valueRef, annotationsRef, restoredResourcesRef]);

  return {
    updateValue,
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    clearAnnotationReviewTarget,
    requestAnnotationReview,
    updateModel,
    updateReasoningEffort,
    updateLatencyMode,
    removeRestoredResource,
    hasDraftContent,
  };
}

/**
 * Draft + send + Pause/Resume state for the chat composer — the only
 * human-to-agent input surface. The draft survives a failed send (nothing is
 * more hostile than losing a typed message); each send carries a generated
 * `clientEventId` so retries stay idempotent server-side.
 */
export function useComposer(
  sessionId: string | null | undefined,
  options: UseComposerOptions = {},
): ComposerControllerState {
  const t = useOpenGeniText();
  const showPurchasePrompts = useShowPurchasePrompts();
  const { client, workspaceId, registerSessionReconciler, workspaceDraftsEvent } =
    useEmbeddedSession(options);
  const formatError = useErrorMessage();
  const persistence = options.draftPersistence ?? "durable";
  const durableDrafts = persistence === "durable";
  const localDraft = persistence === "local";
  if (persistence === "disabled" && !options.initialPolicy) {
    throw new Error("useComposer requires initialPolicy when draft persistence is disabled");
  }
  const targetKey = `${workspaceId}\u0000${sessionId ?? ""}\u0000${persistence}`;
  const pendingOperationKey = localDraft
    ? null
    : pendingComposerOperationKey(workspaceId, sessionId);
  const initialPendingOperation = restorePendingComposerOperation(pendingOperationKey);
  const initialOptimisticSends = restoreOptimisticSendOperations(
    t,
    pendingOperationKey,
    options.canBuyCredits ?? true,
    showPurchasePrompts,
    options.offlineSendQueue === true,
  );
  const initialShadow =
    initialPendingOperation?.newerShadow ??
    initialOptimisticSends.at(-1)?.newerShadow ??
    initialComposerShadow(options.initialDraft);
  const fields = useComposerFields({
    sessionId,
    options,
    t,
    persistence,
    durableDrafts,
    targetKey,
    initialPendingOperation,
    initialOptimisticSends,
    initialShadow,
  });
  const {
    value,
    setValue,
    annotations,
    setAnnotations,
    annotationReviewTargetId,
    stateTargetKey,
    sending,
    optimisticSends,
    steering,
    pausing,
    stopping,
    stopConfirmation,
    resuming,
    error,
    setError,
    draftReadError,
    setDraftReadError,
    draftHydrationRetrying,
    draft,
    setDraft,
    draftLoading,
    draftSaving,
    draftConflict,
    setDraftConflict,
    policy,
    restoredResources,
    setRestoredResources,
    pendingOperationRef,
    optimisticSendsRef,
    serviceWaitRef,
    serviceWaiting,
    steeringOccurredAtRef,
    valueRef,
    dictationIdsRef,
    annotationsRef,
    policyRef,
    policyPickedRef,
    policyPicked,
    draftRef,
    restoredResourcesRef,
    localEditRevision,
    targetGeneration,
  } = fields;
  const settings = useComposerSettings({ fields, options, targetKey });
  const {
    sendExtrasRef,
    restoreHostAttachmentRef,
    busySend,
    singleSend,
    sendBlockedRef,
    offlineSendQueue,
    offlineSendQueueRef,
    disposedRef,
  } = settings;
  const loading = useDraftLoading({
    fields,
    settings,
    sessionId,
    options,
    t,
    showPurchasePrompts,
    client,
    workspaceId,
    registerSessionReconciler,
    workspaceDraftsEvent,
    persistence,
    durableDrafts,
    localDraft,
    targetKey,
    pendingOperationKey,
  });
  const {
    ownsStorage,
    effectiveControlRef,
    targetKeyRef,
    setOptimisticDraftShadow,
    applyDraft,
    loadDraft,
    pendingAcceptedControl,
    currentDraftPayload,
  } = loading;
  const saving = useDraftSaving({
    fields,
    settings,
    loading,
    sessionId,
    client,
    workspaceId,
    durableDrafts,
    targetKey,
  });
  const { persistPayload, flushDraft } = saving;
  const queue = useOptimisticSends({
    fields,
    settings,
    loading,
    saving,
    sessionId,
    options,
    t,
    client,
    workspaceId,
    formatError,
    durableDrafts,
    targetKey,
    pendingOperationKey,
  });
  const { replaceOptimisticSends } = queue;
  const {
    steer,
    takesBusyPath,
    send,
    queueSend,
    sendAlternate,
    alternateSend,
    retryOptimisticMessage,
    removeOptimisticMessage,
  } = useComposerSend({
    fields,
    settings,
    loading,
    saving,
    queue,
    sessionId,
    t,
    client,
    workspaceId,
    formatError,
    durableDrafts,
    localDraft,
    targetKey,
    pendingOperationKey,
  });
  const {
    hasReadyResources,
    hasPendingOperation,
    annotationsComplete,
    pause,
    stop,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
  } = useSessionControls({
    fields,
    settings,
    loading,
    saving,
    sessionId,
    options,
    client,
    workspaceId,
    targetKey,
  });
  const {
    updateValue,
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    clearAnnotationReviewTarget,
    requestAnnotationReview,
    updateModel,
    updateReasoningEffort,
    updateLatencyMode,
    removeRestoredResource,
    hasDraftContent,
  } = useComposerEditing({ fields, settings, loading, targetKey, pendingOperationKey });

  const restoreOptimisticMessage = useCallback(
    (clientEventId: string): void => {
      if (
        targetKeyRef.current !== targetKey ||
        draftLoading ||
        pendingOperationRef.current ||
        hasDraftContent()
      )
        return;
      const operation = optimisticSendsRef.current.find(
        (candidate) => candidate.clientEventId === clientEventId,
      );
      if (
        !operation ||
        operation.state !== "failed" ||
        operation.outcomeUnknown ||
        operation.editing
      )
        return;
      if (operation.hostAttachmentId) {
        if (disposedRef.current || !ownsStorage() || sendBlockedRef.current?.()) return;
        const revision = localEditRevision.current;
        try {
          if (restoreHostAttachmentRef.current?.(operation.hostAttachmentId) !== true) return;
          // A React state update alone isn't synchronous. Never detach the
          // text from its row on a stale, missing or changed snapshot.
          const restored = resolveSendExtras(sendExtrasRef.current);
          if (
            restored.hostAttachmentId !== operation.hostAttachmentId ||
            restored.modelContext !==
              (operation.contextSnapshot
                ? operation.contextSnapshot.selection
                : operation.input.modelContext) ||
            targetKeyRef.current !== targetKey ||
            disposedRef.current ||
            !ownsStorage() ||
            localEditRevision.current !== revision ||
            pendingOperationRef.current ||
            !optimisticSendsRef.current.includes(operation)
          )
            return;
        } catch {
          // Host couldn't reopen the selection. The failed row still owns it.
          return;
        }
      }
      // Restoring is a new draft edit, not a retry. Keep the user's current model
      // selection and never copy credentials from the old rejected request.
      localEditRevision.current += 1;
      valueRef.current = operation.text;
      restoredResourcesRef.current = [...operation.resources];
      annotationsRef.current = cloneAnnotations(operation.annotations);
      setValue(operation.text);
      setRestoredResources(restoredResourcesRef.current);
      setAnnotations(annotationsRef.current);
      setError(null);
      setOptimisticDraftShadow({
        text: operation.text,
        resources: restoredResourcesRef.current,
        annotations: annotationsRef.current,
        policy: pickedPolicy(policyPickedRef, policyRef),
      });
      replaceOptimisticSends((current) =>
        offlineSendQueueRef.current
          ? // Keeps its place, and the order, until the edit is sent or dropped.
            current.map((candidate) =>
              candidate.clientEventId === clientEventId
                ? { ...candidate, editing: true }
                : candidate,
            )
          : current.filter((candidate) => candidate.clientEventId !== clientEventId),
      );
    },
    [
      draftLoading,
      hasDraftContent,
      ownsStorage,
      replaceOptimisticSends,
      setOptimisticDraftShadow,
      targetKey,
      targetKeyRef,
      pendingOperationRef,
      optimisticSendsRef,
      disposedRef,
      sendBlockedRef,
      localEditRevision,
      restoreHostAttachmentRef,
      sendExtrasRef,
      valueRef,
      restoredResourcesRef,
      annotationsRef,
      setValue,
      setRestoredResources,
      setAnnotations,
      setError,
      policyPickedRef,
      policyRef,
      offlineSendQueueRef,
    ],
  );

  // A message taken back to edit stops holding the ones behind it once the
  // box stays empty without sending it: clearing the box to retype the
  // message keeps its place.
  const composerEmpty =
    value.trim().length === 0 && restoredResources.length === 0 && annotations.length === 0;
  const holdingEdit = optimisticSends.some((candidate) => candidate.editing);
  useEffect(() => {
    if (!offlineSendQueue || draftLoading || !composerEmpty || !holdingEdit) return;
    const timer = setTimeout(() => {
      replaceOptimisticSends((current) => current.filter((candidate) => !candidate.editing));
    }, EDIT_RELEASE_AFTER_EMPTY_MS);
    return () => clearTimeout(timer);
  }, [composerEmpty, draftLoading, holdingEdit, offlineSendQueue, replaceOptimisticSends]);

  const resolveDraftConflict = useCallback(
    async (choice: "keep_mine" | "use_remote"): Promise<void> => {
      const ownedTargetKey = targetKey;
      const ownedGeneration = targetGeneration.current;
      if (!sessionId || !durableDrafts || targetKeyRef.current !== ownedTargetKey) return;
      const remote = await client.getComposerDraft(workspaceId, sessionId);
      if (targetKeyRef.current !== ownedTargetKey || targetGeneration.current !== ownedGeneration) {
        return;
      }
      if (choice === "use_remote") {
        applyDraft(remote);
        setError(null);
        return;
      }
      draftRef.current = remote;
      setDraft(remote);
      setDraftConflict(null);
      setError(null);
      const payload = currentDraftPayload();
      if (payload) {
        await persistPayload({ ...payload, expectedRevision: remote.revision }, undefined);
      }
    },
    [
      applyDraft,
      client,
      currentDraftPayload,
      durableDrafts,
      persistPayload,
      sessionId,
      targetKey,
      workspaceId,
      targetGeneration,
      targetKeyRef,
      setError,
      draftRef,
      setDraft,
      setDraftConflict,
    ],
  );

  const identityMatches = stateTargetKey === targetKey;
  const visibleSteering = identityMatches ? steering : null;
  const waitingFor = offlineSendQueue
    ? optimisticSendWaiting(optimisticSends, serviceWaitRef.current)
    : null;
  const visibleOptimisticMessages: ComposerOptimisticMessage[] = identityMatches
    ? [
        ...optimisticSends
          .filter((operation) => !operation.editing)
          .map(
            ({
              input: _input,
              draftPayload: _payload,
              canRetry: _retry,
              heldOffline: _heldOffline,
              editing: _editing,
              contextSnapshot: _snapshot,
              preparing: _preparing,
              ...item
            }) => {
              const waiting = waitingFor?.get(item.clientEventId);
              if (item.hostAttachmentId && item.state === "failed") {
                item.canRestore =
                  !item.outcomeUnknown &&
                  Boolean(options.restoreHostAttachment) &&
                  !sendBlockedRef.current?.();
              }
              return waiting ? { ...item, waiting } : item;
            },
          ),
        ...(visibleSteering?.clientEventId
          ? [
              {
                clientEventId: visibleSteering.clientEventId,
                ...hostAttachment(pendingOperationRef.current?.hostAttachmentId),
                delivery: "steer" as const,
                destination: "chat" as const,
                text: visibleSteering.text,
                annotations:
                  pendingOperationRef.current?.delivery === "steer"
                    ? pendingOperationRef.current.annotationsAtSend
                    : [],
                resources:
                  pendingOperationRef.current?.delivery === "steer"
                    ? pendingOperationRef.current.resourcesAtSend
                    : [],
                occurredAt: steeringOccurredAtRef.current,
                state:
                  visibleSteering.phase === "submitting"
                    ? ("sending" as const)
                    : visibleSteering.phase === "failed"
                      ? ("failed" as const)
                      : ("queued" as const),
                turnId: visibleSteering.turnId,
                triggerEventId: visibleSteering.triggerEventId,
                ...(visibleSteering.error ? { error: visibleSteering.error } : {}),
                ...(visibleSteering.outcomeUnknown !== undefined
                  ? { outcomeUnknown: visibleSteering.outcomeUnknown }
                  : {}),
              },
            ]
          : []),
      ]
    : [];
  const reloadDraft = useCallback(async () => await loadDraft(true), [loadDraft]);
  const clearError = useCallback(() => {
    if (targetKeyRef.current !== targetKey) return;
    setError(null);
    setDraftReadError(null);
    setDraftConflict(null);
  }, [targetKey, targetKeyRef, setError, setDraftReadError, setDraftConflict]);
  // `valueRef` is the synchronous composer authority. React state exists to
  // schedule renders, but a concurrent autosave settlement can render the
  // previous state lane after a newer input event has already updated the ref.
  // Projecting that stale state into a controlled textarea rewrites the old
  // draft for one commit, which moves the caret and can briefly resurrect a
  // submitted message. Never let an incidental render outrank the latest
  // local lifecycle decision.
  const visibleValue = identityMatches ? valueRef.current : "";
  /**
   * A dictation taken into this chat (`useVoiceInput`'s `onTaken`) whose text
   * is now in the box: the next Send of the box names it, so the chat's agent
   * gets a reference to its audio with that message only.
   */
  const addDictation = useCallback(
    (recordingId: string) => {
      if (targetKeyRef.current !== targetKey) return;
      const ids = dictationIdsRef.current;
      if (ids.includes(recordingId) || ids.length >= COMPOSER_DICTATIONS_MAX) return;
      dictationIdsRef.current = [...ids, recordingId];
    },
    [targetKey, targetKeyRef, dictationIdsRef],
  );

  return {
    value: visibleValue,
    setValue: updateValue,
    addDictation,
    annotations: identityMatches ? annotations : [],
    addAnnotation,
    updateAnnotation,
    removeAnnotation,
    annotationReviewTargetId: identityMatches ? annotationReviewTargetId : null,
    clearAnnotationReviewTarget,
    requestAnnotationReview,
    hasDraftContent,
    send,
    sendToQueue: queueSend,
    busySend,
    singleSend,
    alternateSend: identityMatches ? alternateSend : null,
    working: identityMatches && takesBusyPath(),
    sendAlternate: singleSend ? undefined : sendAlternate,
    optimisticMessages: visibleOptimisticMessages,
    retryOptimisticMessage,
    restoreOptimisticMessage:
      !draftLoading && !pendingOperationRef.current && !hasDraftContent()
        ? restoreOptimisticMessage
        : undefined,
    removeOptimisticMessage,
    steer,
    steering: visibleSteering,
    // Receipt-backed: an accepted Steer stops the previous attempt, and an
    // accepted Pause whose receipt still reports physical settlement stops the
    // current one. Once the authoritative control catches up, the queue
    // snapshot owns this projection.
    stoppingAttempt: identityMatches
      ? visibleSteering?.phase === "accepted" && visibleSteering.stoppingPreviousAttempt === true
        ? "previous"
        : pendingAcceptedControl?.state === "paused" && pendingAcceptedControl.settlement !== null
          ? "current"
          : null
      : null,
    sending: identityMatches ? sending : false,
    canSend:
      identityMatches &&
      Boolean(sessionId) &&
      !sending &&
      !draftLoading &&
      (policy !== null || localDraft) &&
      sendBlockedRef.current?.() !== true &&
      annotationsComplete &&
      (hasPendingOperation ||
        visibleValue.trim().length > 0 ||
        hasReadyResources ||
        annotations.length > 0),
    // The saved draft is still loading, or its first read is being retried:
    // an early Send waits for it (the composer bounds how long).
    preparing: identityMatches
      ? Boolean(sessionId) && (draftLoading || draftHydrationRetrying)
      : Boolean(sessionId) && durableDrafts,
    pause,
    pausing: identityMatches ? pausing : false,
    stop,
    stopping: identityMatches ? stopping : false,
    stopConfirmation: identityMatches ? stopConfirmation : null,
    confirmStop,
    cancelStopConfirmation,
    resume,
    resumeScope,
    resuming: identityMatches ? resuming : false,
    effectiveControl: identityMatches ? effectiveControlRef.current : null,
    draft: identityMatches ? draft : null,
    draftRevision: identityMatches ? (draft?.revision ?? 0) : 0,
    draftLoading: identityMatches ? draftLoading : Boolean(sessionId) && durableDrafts,
    draftSaving: identityMatches ? draftSaving : false,
    draftConflict: identityMatches ? draftConflict : null,
    flushDraft,
    policy: identityMatches ? policy : null,
    sendPolicy: identityMatches && policyPicked ? policy : null,
    setModel: updateModel,
    setReasoningEffort: updateReasoningEffort,
    setLatencyMode: updateLatencyMode,
    draftPersistence: persistence,
    applyDraft,
    reloadDraft,
    resolveDraftConflict,
    restoredResources: identityMatches ? restoredResources : [],
    removeRestoredResource,
    ...(sessionId
      ? {
          fileSource: {
            // The SDK client reads files; a narrower session proxy without
            // those reads shows restored files as named chips.
            client: client as StoredFileClientLike,
            workspaceId,
            sessionId,
          },
        }
      : {}),
    error: identityMatches ? (error ?? draftReadError) : null,
    clearError,
    canBuyCredits: options.canBuyCredits ?? true,
    reconnecting: identityMatches ? serviceWaiting !== false : false,
    serviceMaintenance: identityMatches && serviceWaiting === "updating",
  };
}

/** Events that can atomically replace or clear this subject's durable draft. */
export function isComposerDraftEvent(event: Pick<SessionEvent, "type">): boolean {
  return (
    event.type === "user.message" ||
    event.type === "session.queue.changed" ||
    // A following draft shows the chat's settings, which this event changes.
    event.type === "session.model_settings.updated"
  );
}

/**
 * Default text for a resource-only message (attachments present, no typed
 * draft). Kept non-empty so the wire contract (`text: z.string().min(1)`) and
 * the worker's non-whitespace guard accept it. The export name is retained for
 * compatibility now that repositories can ride beside files in `resources`.
 */
export const FILE_ONLY_MESSAGE_TEXT = (t: OpenGeniText) =>
  t("hooks.useComposer.seeAttachedContext");

function hasHostDraftContent(extras: ComposerSendExtras): boolean {
  return Boolean(extras.hostAttachmentId) || (extras.resources?.length ?? 0) > 0;
}

function hostAttachment(id: unknown): ComposerHostAttachment {
  return typeof id === "string" && id.trim() ? { hostAttachmentId: id } : {};
}

/** Resolve possibly-deferred extras to a concrete bag (function evaluated now). */
export function resolveSendExtras(
  extras: ComposerSendExtras | (() => ComposerSendExtras) | undefined,
): ComposerSendExtras {
  return (typeof extras === "function" ? extras() : extras) ?? {};
}

/** The most dictations one message names (the server's `dictationRecordingIds` limit). */
const COMPOSER_DICTATIONS_MAX = 8;

/**
 * The dictations a Send of the box's text names, taken out of the box's
 * list so no later message names them too. A Send of other text names none.
 */
function takeDictationsForSend(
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

function generateClientEventId(): string {
  return globalThis.crypto.randomUUID();
}

function isOutcomeUnknownError(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    (cause as { outcomeUnknown?: unknown }).outcomeUnknown === true
  );
}

async function replayOutcomeUnknown<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (cause) {
    if (!isOutcomeUnknownError(cause)) throw cause;
    return await command();
  }
}

function asError(cause: unknown): Error {
  return normalizeError(cause);
}

function promptRoutingFromAcceptedEvent(
  event: SessionEvent | null,
): "accepted_for_execution" | "queued_for_execution" | "accepted_for_steering" | null {
  if (
    typeof event?.payload !== "object" ||
    event.payload === null ||
    Array.isArray(event.payload)
  ) {
    return null;
  }
  const routing = (event.payload as Record<string, unknown>).routing;
  return routing === "accepted_for_execution" ||
    routing === "queued_for_execution" ||
    routing === "accepted_for_steering"
    ? routing
    : null;
}

function isDraftConflictError(error: Error): boolean {
  const apiError = error as Partial<OpenGeniApiError>;
  return (
    apiError.status === 409 && apiError.outcomeUnknown !== true && apiError.code === "DRAFT_CHANGED"
  );
}

function draftPayload(draft: ComposerDraft): SaveComposerDraftRequest {
  return {
    expectedRevision: draft.revision,
    text: draft.text,
    resources: draft.resources,
    annotations: draft.annotations ?? [],
    // A draft that follows the chat's settings is saved without them.
    ...(draft.policyFollowsSession
      ? {}
      : {
          model: draft.model,
          reasoningEffort: draft.reasoningEffort,
          latencyMode: draft.latencyMode,
        }),
  };
}

function policyFromDraft(draft: ComposerDraft): ComposerPolicy {
  return {
    model: draft.model,
    reasoningEffort: draft.reasoningEffort,
    latencyMode: draft.latencyMode,
  };
}

/** The person's pick to send or save, or undefined while following the chat. */
function pickedPolicy(
  picked: { current: boolean },
  policy: { current: ComposerPolicy | null },
): ComposerPolicy | undefined {
  return picked.current ? (policy.current ?? undefined) : undefined;
}

function samePolicy(a: ComposerPolicy | null, b: ComposerPolicy): boolean {
  return (
    a !== null &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort &&
    a.latencyMode === b.latencyMode
  );
}

function composerDraftPayload(
  base: ComposerDraft,
  text: string,
  restoredResources: ResourceRef[],
  annotations: DraftTimelineAnnotation[],
  /** Undefined while the draft follows the chat's settings. */
  policy: ComposerPolicy | undefined,
  additionalResources: ResourceRef[],
): SaveComposerDraftRequest {
  return {
    expectedRevision: base.revision,
    text,
    resources: mergeResources(restoredResources, additionalResources),
    annotations,
    ...(policy
      ? {
          model: policy.model,
          reasoningEffort: policy.reasoningEffort,
          latencyMode: policy.latencyMode,
        }
      : {}),
  };
}

function draftSignature(payload: SaveComposerDraftRequest): string {
  const { expectedRevision: _revision, ...content } = payload;
  return JSON.stringify(content);
}

/** Whether `payload` carries a model, effort or speed pick `saved` does not hold. */
function pickNotSaved(payload: SaveComposerDraftRequest, saved: ComposerDraft | null): boolean {
  if (payload.model === undefined) return false;
  return (
    !saved ||
    saved.policyFollowsSession ||
    saved.model !== payload.model ||
    saved.reasoningEffort !== payload.reasoningEffort ||
    saved.latencyMode !== payload.latencyMode
  );
}

/** Whether a draft holds anything to show in the composer. */
function composerDraftHasContent(draft: ComposerDraft): boolean {
  return (
    draft.text.length > 0 ||
    (draft.annotations ?? []).length > 0 ||
    draft.resources.length > 0 ||
    draft.sourceTurnId !== null
  );
}

/** Re-reads a save makes after "draft changed" before giving up on it. */
const DRAFT_CONFLICT_REREADS = 3;

/** The revision and content of a composer's latest accepted save. */
type SettledDraftWrite = { revision: number; content: string };

/** Saves of an edit whose composer left the chat, per chat, while they run. */
const leftDraftSaves = new Map<string, Promise<void>>();

/**
 * Draft content this page asked the server to save, per chat, newest last.
 * A newer draft holding one of these is this page's own write (a lost reply,
 * or a save that landed after a remount), not another device's.
 */
const pageDraftWrites = new Map<string, string[]>();
const PAGE_DRAFT_WRITES_PER_CHAT = 8;
const PAGE_DRAFT_WRITE_CHATS = 64;

function rememberPageDraftWrite(chatKey: string, content: string): void {
  const writes = (pageDraftWrites.get(chatKey) ?? []).filter((write) => write !== content);
  writes.push(content);
  pageDraftWrites.delete(chatKey);
  pageDraftWrites.set(chatKey, writes.slice(-PAGE_DRAFT_WRITES_PER_CHAT));
  if (pageDraftWrites.size > PAGE_DRAFT_WRITE_CHATS) {
    const oldest = pageDraftWrites.keys().next().value;
    if (oldest !== undefined) pageDraftWrites.delete(oldest);
  }
}

function isPageDraftWrite(chatKey: string, content: string): boolean {
  return pageDraftWrites.get(chatKey)?.includes(content) ?? false;
}

/**
 * The draft revision a Send names, from the save base and the send basis
 * (the newest revision this page saved or showed). A save base newer than
 * the basis is another device's draft this page never showed (`behind`):
 * Send goes ahead from the basis without saving, so the server keeps that
 * draft. The basis is 0 when this page has only seen that no draft exists.
 */
function sendDraftBasis(
  base: ComposerDraft | null,
  basis: number | null,
): { revision: number | undefined; behind: boolean } {
  if (!base) return { revision: undefined, behind: false };
  if (basis !== null && basis < base.revision) return { revision: basis, behind: true };
  return { revision: base.revision, behind: false };
}

/** How long reading a chat's draft waits for such a save before reading anyway. */
const LEFT_DRAFT_SAVE_WAIT_MS = 3_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type UnsavedComposerDraft = {
  client: Pick<ReturnType<typeof useEmbeddedSession>["client"], "saveComposerDraft">;
  workspaceId: string;
  sessionId: string;
  payload: SaveComposerDraftRequest;
};

/**
 * Save the edit a composer had not saved yet as it leaves a chat. It runs
 * after the saves already under way, on the revision the last of them left,
 * so it never needs to overwrite anything: a draft that moved on meanwhile
 * (a Send, another tab) keeps what it has.
 */
function saveLeftDraft(
  unsaved: { current: UnsavedComposerDraft | null },
  settledWrites: Map<string, SettledDraftWrite>,
  previousSaves: Promise<void>,
): void {
  const left = unsaved.current;
  unsaved.current = null;
  if (!left) return;
  const chatKey = `${left.workspaceId}\u0000${left.sessionId}`;
  const content = draftContentKey(left.payload);
  const save = previousSaves
    .catch(() => undefined)
    .then(async () => {
      // Revisions only grow: a newer one here is this composer's own save
      // that landed after the edit was made.
      const settled = settledWrites.get(chatKey);
      const base = left.payload.expectedRevision;
      if (settled && settled.revision >= base && settled.content === content) return;
      const request = {
        ...left.payload,
        expectedRevision: Math.max(settled?.revision ?? base, base),
      };
      rememberPageDraftWrite(chatKey, content);
      const saved = await left.client.saveComposerDraft(left.workspaceId, left.sessionId, request);
      settledWrites.set(chatKey, { revision: saved.revision, content });
    })
    .catch(() => undefined)
    .finally(() => {
      if (leftDraftSaves.get(chatKey) === save) leftDraftSaves.delete(chatKey);
    });
  leftDraftSaves.set(chatKey, save);
}

/** Draft content as the server stores it, for comparing a save with a read. */
function draftContentKey(payload: SaveComposerDraftRequest): string {
  const { expectedRevision: _revision, resources, ...content } = payload;
  return JSON.stringify({ ...content, resources: resources.map(resourceIdentity) });
}

function resourceIdentity(resource: ResourceRef): string {
  // Reconnect reconciliation can restore the canonical server form while
  // the still-mounted upload card supplies the same ready file without its
  // default mount. Treat those two wire shapes as one selected attachment.
  return resource.kind === "file"
    ? `file:${resource.fileId}\u0000${resource.mountPath ?? `${DEFAULT_FILE_RESOURCE_MOUNT_ROOT}/${resource.fileId}`}`
    : JSON.stringify(resource);
}

function mergeResources(base: ResourceRef[], additions: ResourceRef[]): ResourceRef[] {
  const seen = new Set<string>();
  return [...base, ...additions].filter((resource) => {
    // Preserving the first representation keeps custom mounts and ordering
    // intact while preventing the draft and command paths from seeing
    // different duplicate counts after server normalization.
    const key = resourceIdentity(resource);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
