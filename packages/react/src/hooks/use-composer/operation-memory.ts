import type {
  DraftTimelineAnnotation,
  ResourceRef,
  SaveComposerDraftRequest,
  SendMessageInput,
} from "@opengeni/sdk";
import type { ComposerDraftShadow, ContextSnapshot } from "./draft-shadow";
import { notifyComposerSends } from "./send-notifications";
import type { ComposerHostAttachment, UseComposerOptions } from "./types";

export type PendingComposerOperation = ComposerHostAttachment &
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

export type StoredPendingComposerOperation = Omit<
  PendingComposerOperation,
  "input" | "canRetry"
> & {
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

export type OptimisticSendOperation = ComposerOptimisticMessage &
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

export type StoredOptimisticSendOperation = Omit<OptimisticSendOperation, "input" | "canRetry"> & {
  input: Omit<SendMessageInput, "mcpCredentialUpdates">;
  hasMcpCredentialUpdates: boolean;
};

export const PENDING_COMPOSER_STORAGE_PREFIX = "opengeni.pending-composer.v1:";

export const OPTIMISTIC_SEND_STORAGE_PREFIX = "opengeni.optimistic-sends.v1:";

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

export function composerOperationMemory(): ComposerOperationMemory {
  const storage = pendingComposerStorage();
  if (!storage) return composerMemoryWithoutStorage;
  let memory = composerMemoryByStorage.get(storage);
  if (!memory) {
    memory = { pending: new Map(), sends: new Map() };
    composerMemoryByStorage.set(storage, memory);
  }
  return memory;
}

export function pendingComposerOperationKey(
  workspaceId: string,
  sessionId: string | null | undefined,
): string | null {
  return sessionId ? `${workspaceId}\u0000${sessionId}` : null;
}

type ComposerStorage = Storage & {
  confirmItem?(key: string, value: string): Promise<boolean>;
};

export function pendingComposerStorage(): ComposerStorage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

// Only the initial foreground gesture may request optional context. The base
// input already belongs to this message. A lost callback never needs replay.
export async function withOptionalContext(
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
