import type {
  ChatClient,
  ComposerDraft,
  DraftTimelineAnnotation,
  EffectiveControlResumeOption,
  EffectiveSessionControl,
  LatencyMode,
  ReasoningEffort,
  ResourceRef,
  SendMessageInput,
} from "@opengeni/sdk";
import type { EmbeddedSessionClientOverride } from "../../session-context";
import type { StoredFileSource } from "../../stored-file-preview";
import type { SessionEventFeedOptions } from "../internal";
import type { InitialComposerDraft } from "./draft-shadow";
import type { ComposerOptimisticMessage } from "./operation-memory";

export type ComposerPolicy = {
  model: string;
  reasoningEffort: ReasoningEffort;
  latencyMode: LatencyMode;
};

export type ComposerHostAttachment = {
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
