import {
  CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
  encodeCodexRealtimeV3DelegationContextAppend,
  encodeCodexRealtimeV3SessionContextAppend,
  parseCodexRealtimeV3Event,
} from "@opengeni/contracts/codex-realtime-v3";
import type { CodexRealtimeV3Event } from "@opengeni/contracts/codex-realtime-v3";
import type { RealtimeContextDeliveryChannel } from "./gpt-live-context-outbox";
import type {
  SessionRealtimeInboundEntry,
  SessionRealtimeLedgerEntry,
  SyncSessionRealtimeLedgerRequest,
  SyncSessionRealtimeLedgerResponse,
} from "./types";

export {
  CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES,
  CODEX_REALTIME_V3_MAX_EVENT_BYTES,
  CODEX_REALTIME_V3_MAX_IDENTIFIER_BYTES,
  CODEX_REALTIME_V3_MAX_TEXT_BYTES,
  contextAppendChunks,
  encodeCodexRealtimeV3DelegationContextAppend,
  encodeCodexRealtimeV3SessionContextAppend,
  parseCodexRealtimeV3Event,
} from "@opengeni/contracts/codex-realtime-v3";
export type {
  CodexRealtimeV3ContextAppendChannel,
  CodexRealtimeV3DelegationContextAppend,
  CodexRealtimeV3Event,
  CodexRealtimeV3ParseFailure,
  CodexRealtimeV3ParseResult,
  CodexRealtimeV3SessionContextAppend,
} from "@opengeni/contracts/codex-realtime-v3";

export const CODEX_REALTIME_V3_SYNC_MAX_ENTRIES = 64;
export const CODEX_REALTIME_V3_PENDING_MAX_ENTRIES = 256;
export const CODEX_REALTIME_V3_PENDING_MAX_BYTES = 16 * 1024 * 1024;
const REALTIME_DELEGATION_TRANSCRIPT_MAX_BYTES = 65_536;
const REALTIME_DELEGATION_INPUT_MAX_BYTES = 65_536;
/**
 * Tells the session agent who wrote each part of a voice delegation. The voice
 * model relays the request; the transcript holds what was actually said, so
 * the person's words win over anything the relay added.
 */
const REALTIME_DELEGATION_NOTE =
  "Relayed by the voice assistant, which has no tools or workspace instructions. input is its relay of the request. transcript_delta, when present, is the voice conversation since the previous relay (user is the person, assistant is the voice assistant). The person's own words take precedence; details that appear only in input are the voice assistant's guesses, not the person's requirements.";
/** Added to the note only when the call has a clock (its recording runs). */
const REALTIME_DELEGATION_CLOCK_NOTE =
  "Times (input at, [mm:ss] before a line) are when those words began on the call's clock.";
const REALTIME_MODEL_CONTEXT_MAX_CHARACTERS = 32_768;
/**
 * The voice model's answer to a delegation with nothing in it: no relayed
 * request and nothing the person said since the previous one. No agent turn
 * starts, so the agent never answers an old or stopped request on its own.
 */
const EMPTY_DELEGATION_REPLY =
  "Nothing was handed to the agent: the person has said nothing in this call since the last request, so no work was started. Don't mention this; wait for the person to speak.";
/**
 * The voice model's answer to a delegation made before the person was heard
 * on this provider connection that none of their words covered in time. It
 * most likely came from the conversation the call started with, such as an
 * earlier typed chat message, which the agent already has. No agent turn
 * starts. If the person did ask for something the transcript missed, the
 * voice asks them to say it again.
 */
const UNHEARD_DELEGATION_REPLY =
  "Nothing was handed to the agent: nothing the person said since this conversation started or resumed matched this request, so no work was started. The earlier conversation is context the agent already has; never hand any of it over again. If the person did just ask for something, ask them to say it again; otherwise don't mention this.";
/**
 * How long a delegation made before the person was heard on this provider
 * connection waits for a transcript of their words that covers it. The
 * provider can announce a delegation just before the transcript of the words
 * that prompted it; a request nobody said in the call never gets one.
 */
export const CODEX_REALTIME_V3_UNHEARD_DELEGATION_WAIT_MS = 3_000;
/** Provider transcript items of the person's words kept while a delegation is held. */
const HELD_INPUT_TRANSCRIPT_MAX_ITEMS = 8;
const HELD_INPUT_TRANSCRIPT_MAX_CHARACTERS = 16_384;
/**
 * How long an outbound entry must stay handed to a healthy, open provider
 * channel before it counts as delivered to that provider conversation.
 * Pinned V3 sends no per-append receipt, so this is the delivery evidence: a
 * broken path is normally reported (ICE disconnect, channel close) within a few
 * seconds, and an entry sent into such a path is never marked delivered and
 * reaches the next connection instead. A channel that hears from its provider
 * what became of each append must also report the entry accepted.
 */
export const CODEX_REALTIME_V3_DELIVERY_CONFIRMATION_MS = 5_000;
/** The ledger accepts at most this many provider delivery records per sync. */
const PROVIDER_DELIVERY_MAX_PER_SYNC = 100;

export type CodexRealtimeV3BridgeFatal = {
  code: "pending_overflow" | "replay_journal_failed";
  message: string;
};

export type CodexRealtimeV3BridgeSnapshot = {
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  speaking: boolean;
  activeDelegationId: string | null;
  lastError: string | null;
  ignoredEventCount: number;
  lastIgnoredEventType: string | null;
  /**
   * Delegations refused on this connection because no transcript of the
   * person's words covered them in time.
   */
  unheardDelegationRefusals: number;
  pendingInbound: number;
  pendingInboundBytes: number;
  clientAckThroughSequence: number | null;
  /**
   * Outbound sequences this connection delivered to its provider and has not
   * yet recorded durably. Once recorded, no later connection is sent them
   * again; the next connection's startup context already carries them.
   */
  providerAckSequences: number[];
  providerStarted: boolean;
  fatal: CodexRealtimeV3BridgeFatal | null;
};

export type CodexRealtimeV3BridgeOptions = {
  events: RTCDataChannel;
  connectionId: string;
  connectionEpoch: number;
  startupFenceSequence: number;
  modeVersion: number;
  owner: Pick<
    SyncSessionRealtimeLedgerRequest,
    "browserInstanceId" | "ownerKey" | "expectedVersion"
  >;
  sync(request: SyncSessionRealtimeLedgerRequest): Promise<SyncSessionRealtimeLedgerResponse>;
  randomUUID?: (() => string) | undefined;
  /** Milliseconds clock; defaults to `Date.now`. */
  now?: (() => number) | undefined;
  /**
   * Whether the provider transport currently looks healthy. An outbound entry
   * is only confirmed delivered while this holds; defaults to the event
   * channel being open.
   */
  deliveryHealthy?: (() => boolean) | undefined;
  /** Defaults to `CODEX_REALTIME_V3_DELIVERY_CONFIRMATION_MS`. */
  deliveryConfirmationMs?: number | undefined;
  /** Model-visible application context captured once for each durable message-bearing entry. */
  getModelContext?: (() => string | undefined) | undefined;
  /** Controller-lifetime delegation identities shared across provider connection rotations. */
  acceptedDelegationItemIds?: Set<string> | undefined;
  /** Defaults to `CODEX_REALTIME_V3_UNHEARD_DELEGATION_WAIT_MS`. */
  unheardDelegationWaitMs?: number | undefined;
  /** Timer for the unheard-delegation wait; defaults to the global one. */
  setTimeout?: ((callback: () => void, delayMs: number) => unknown) | undefined;
  clearTimeout?: ((handle: unknown) => void) | undefined;
  /** Unsynced delegation snapshots retained exactly across provider connection rotations. */
  pendingDelegations?: Map<string, SessionRealtimeInboundEntry> | undefined;
  /**
   * The finalized conversation since the last delegation, shared across
   * provider connection rotations so a reconnect never drops what was said
   * before it from the next delegation. Mutated in place.
   */
  undelegatedTranscript?: CodexRealtimeV3UndelegatedTranscript | undefined;
  /** Best-effort persistence of `undelegatedTranscript` for a same-browser reload. */
  onUndelegatedTranscriptChange?:
    | ((entries: readonly CodexRealtimeV3TranscriptEntry[]) => void)
    | undefined;
  /** Persist exact delegation replay state before it becomes browser-reload-sensitive. */
  onDelegationReplayStateChange?:
    | ((state: {
        acceptedDelegationItemIds: ReadonlySet<string>;
        pendingDelegations: ReadonlyMap<string, SessionRealtimeInboundEntry>;
      }) => void)
    | undefined;
  /** The controller installs its activation FIFO first, then enables this listener synchronously. */
  listen?: boolean | undefined;
  onSnapshot?: ((snapshot: CodexRealtimeV3BridgeSnapshot) => void) | undefined;
  onFatal?: ((fatal: CodexRealtimeV3BridgeFatal) => void) | undefined;
  /** A user or assistant turn's transcript became final. */
  onFinalTranscript?: ((role: "user" | "assistant", text: string) => void) | undefined;
  /**
   * The call's clock, in milliseconds since the call recording started, or
   * null while there is none. When given, each finalized transcript line is
   * stamped with when its first words arrived, so the chat's agent can refer
   * to moments of the call ("01:42") and fetch them from the recording.
   */
  callClockMs?: (() => number | null) | undefined;
};

export type CodexRealtimeV3Bridge = {
  snapshot(): CodexRealtimeV3BridgeSnapshot;
  /**
   * How long the conversation on this connection has been quiet, in
   * milliseconds (Infinity when nothing has happened yet), or null while it
   * is busy: the voice is speaking, or an outbound entry was sent and is not
   * yet confirmed delivered. A planned connection rotation waits for a
   * settled quiet moment.
   */
  quietForMs(): number | null;
  /**
   * Prepare this connection for a successor that is already being connected,
   * so each update is spoken once and none is lost between the two:
   *
   * - `requested`: updates still go out here. Silent ones are not recorded as
   *   delivered, so the successor, which may have read the conversation before
   *   them, is sent them too.
   * - `switching`: nothing more goes out here; it waits for the successor.
   * - `null`: there will be no successor. Everything is as before.
   */
  handover(phase: CodexRealtimeV3HandoverPhase | null): void;
  /**
   * Whether nothing sent here still waits to be confirmed delivered. What never
   * went out, and is left for the successor, does not count.
   */
  deliveriesSettled(): boolean;
  ingest(payload: string): Promise<void>;
  flush(): Promise<void>;
  /** Stop accepting provider events, then durably drain everything already parsed. */
  sealAndFlush(): Promise<void>;
  listen(): void;
  close(): void;
};

export type CodexRealtimeV3HandoverPhase = "requested" | "switching";

type PendingInbound = {
  entry: SessionRealtimeInboundEntry;
  bytes: number;
};

export type CodexRealtimeV3TranscriptEntry = {
  role: "user" | "assistant";
  text: string;
  turnId: string;
  /** When the turn's first words arrived, on the call's clock. */
  atMs?: number | undefined;
};
export type CodexRealtimeV3UndelegatedTranscript = CodexRealtimeV3TranscriptEntry[];
type FinalizedTranscript = CodexRealtimeV3TranscriptEntry;

export function createCodexRealtimeV3Bridge(
  options: CodexRealtimeV3BridgeOptions,
): CodexRealtimeV3Bridge {
  let closed = false;
  let sealed = false;
  let listening = false;
  let speaking = false;
  let activeDelegationId: string | null = null;
  let lastError: string | null = null;
  let ignoredEventCount = 0;
  let lastIgnoredEventType: string | null = null;
  let fatal: CodexRealtimeV3BridgeFatal | null = null;
  let providerStarted:
    | { providerSessionId: string; providerEventId?: string | null | undefined }
    | undefined;
  let providerStartedAccepted = false;
  let clientAckThroughSequence: number | null = null;
  let pendingInbound: PendingInbound[] = [];
  let pendingInboundCount = 0;
  let pendingInboundBytes = 0;
  let flushing: Promise<void> | null = null;
  let flushRequestedWhileRunning = false;
  let forceSync = false;
  const clientReceivedSequences = new Set<number>();
  const sentSequences = new Set<number>();
  const now = options.now ?? (() => Date.now());
  // When each role's current turn began on the call clock: its first
  // transcript delta, or its final transcript if no delta came first.
  const turnStartedAtMs: { user: number | null; assistant: number | null } = {
    user: null,
    assistant: null,
  };
  const callClock = (): number | null => {
    const value = options.callClockMs?.() ?? null;
    return value !== null && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  };
  const deliveryConfirmationMs =
    options.deliveryConfirmationMs ?? CODEX_REALTIME_V3_DELIVERY_CONFIRMATION_MS;
  // Outbound sequences handed to this provider channel, with when they were
  // sent and which of its messages carry them. They become delivered once the
  // channel stayed healthy for the confirmation window, and are then recorded
  // durably so no later connection of this mode is sent them again.
  const awaitingDelivery = new Map<
    number,
    { sentAt: number; from: number; to: number; silent: boolean }
  >();
  let handoverPhase: CodexRealtimeV3HandoverPhase | null = null;
  // Delivered here during a handover, and left for the successor as well.
  let deliveredForSuccessor: number[] = [];
  const deliveryChannel = options.events as Partial<
    RealtimeContextDeliveryChannel & { transcriptPending(): boolean }
  >;
  const contextMark = (): number => deliveryChannel.contextMark?.() ?? 0;
  let providerDelivered: number[] = [];
  let lastActivityAt: number | null = null;
  const finalizedTurnIds = new Set<string>();
  const acceptedDelegationItemIds = options.acceptedDelegationItemIds ?? new Set<string>();
  const pendingDelegations = options.pendingDelegations ?? new Map();
  const locallyQueuedDelegationItemIds = new Set<string>();
  // Delegation items this provider conversation created. Anything else (a
  // delegation from an earlier connection, or a replay after a reload) does
  // not exist here, so its updates reach the voice model as session context.
  const connectionDelegationItemIds = new Set<string>();
  // Empty delegations this provider conversation was already answered for.
  const answeredEmptyDelegationItemIds = new Set<string>();
  // Whether the person was heard on this provider conversation: voice
  // activity or a transcript of their words. A new connection starts from
  // earlier conversation only, so a delegation made before that is held until
  // a transcript of their words covers it, and refused otherwise.
  let personHeardOnConnection = false;
  const unheardDelegationWaitMs =
    options.unheardDelegationWaitMs ?? CODEX_REALTIME_V3_UNHEARD_DELEGATION_WAIT_MS;
  const scheduleTimeout =
    options.setTimeout ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
  const unscheduleTimeout =
    options.clearTimeout ??
    ((handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));
  // Delegations made before the person was heard, waiting for a transcript
  // that covers them.
  const heldDelegations = new Map<
    string,
    {
      event: Extract<CodexRealtimeV3Event, { type: "delegation.created" }>;
      timer: unknown;
    }
  >();
  // The person's words transcribed while a delegation is held, by provider
  // item, in arrival order.
  const heldInputTranscripts = new Map<string, string>();
  // Delegations refused because no transcript of the person's words covered
  // them in time.
  const refusedUnheardDelegationItemIds = new Set<string>();
  let unheardDelegationRefusals = 0;
  const transcriptSinceDelegation = options.undelegatedTranscript ?? [];
  const undelegatedTranscriptChanged = (): void => {
    try {
      options.onUndelegatedTranscriptChange?.(transcriptSinceDelegation);
    } catch {
      // Reload persistence is best effort; the live call keeps the transcript.
    }
  };
  let pendingDelegationUserTranscript: {
    delegationItemId: string;
    text: string;
  } | null = null;
  const randomUUID = options.randomUUID ?? defaultRandomUUID;
  const currentModelContext = (): string | undefined => {
    let context: string | undefined;
    try {
      context = options.getModelContext?.()?.trim();
    } catch {
      lastError =
        "Realtime model context callback failed; the provider message continued without application context";
      return undefined;
    }
    if (!context) return undefined;
    if (context.length > REALTIME_MODEL_CONTEXT_MAX_CHARACTERS) {
      lastError =
        "Realtime model context exceeded the 32768-character limit; the provider message continued without application context";
      return undefined;
    }
    return context;
  };

  const snapshot = (): CodexRealtimeV3BridgeSnapshot => ({
    connectionId: options.connectionId,
    connectionEpoch: options.connectionEpoch,
    startupFenceSequence: options.startupFenceSequence,
    modeVersion: options.modeVersion,
    speaking,
    activeDelegationId,
    lastError,
    ignoredEventCount,
    lastIgnoredEventType,
    unheardDelegationRefusals,
    pendingInbound: pendingInboundCount,
    pendingInboundBytes,
    clientAckThroughSequence,
    providerAckSequences: [...providerDelivered],
    providerStarted: providerStartedAccepted,
    fatal,
  });
  const publish = (): void => options.onSnapshot?.(snapshot());

  const deliveryHealthy = (): boolean => {
    if (options.events.readyState !== "open") return false;
    const buffered = (options.events as Partial<Pick<RTCDataChannel, "bufferedAmount">>)
      .bufferedAmount;
    if (typeof buffered === "number" && buffered > 0) return false;
    try {
      return options.deliveryHealthy?.() ?? true;
    } catch {
      return false;
    }
  };

  const confirmDeliveries = (): void => {
    if (awaitingDelivery.size === 0 || !deliveryHealthy()) return;
    const confirmedBefore = now() - deliveryConfirmationMs;
    for (const [sequence, sent] of awaitingDelivery) {
      const delivery = deliveryChannel.contextDelivery?.(sent.from, sent.to) ?? "accepted";
      if (delivery === "pending" || delivery === "kept") {
        // The window starts when the provider has it, not when it was held.
        sent.sentAt = now();
        continue;
      }
      if (delivery === "refused") {
        // Stays undelivered in the ledger, for the next connection.
        awaitingDelivery.delete(sequence);
        continue;
      }
      if (sent.sentAt > confirmedBefore) continue;
      awaitingDelivery.delete(sequence);
      if (handoverPhase && sent.silent) deliveredForSuccessor.push(sequence);
      else providerDelivered.push(sequence);
    }
  };

  const markSent = (entry: SessionRealtimeLedgerEntry, from: number): void => {
    sentSequences.add(entry.sequence);
    awaitingDelivery.set(entry.sequence, {
      sentAt: now(),
      from,
      to: contextMark(),
      silent: !spokenOutbound(entry),
    });
  };

  const triggerFatalCode = (code: CodexRealtimeV3BridgeFatal["code"], message: string): void => {
    if (closed || fatal) return;
    fatal = { code, message };
    lastError = message;
    publish();
    try {
      options.onFatal?.({ ...fatal });
    } catch {
      // A consumer callback cannot turn a controlled bridge failure into an
      // unhandled provider-message exception.
    }
  };

  const triggerFatal = (message: string): void => {
    triggerFatalCode("pending_overflow", message);
  };

  const enqueue = (entry: SessionRealtimeInboundEntry): boolean => {
    if (closed || sealed || fatal) return false;
    const bytes = utf8ByteLength(JSON.stringify(entry));
    if (
      pendingInboundCount + 1 > CODEX_REALTIME_V3_PENDING_MAX_ENTRIES ||
      pendingInboundBytes + bytes > CODEX_REALTIME_V3_PENDING_MAX_BYTES
    ) {
      triggerFatal("Codex realtime durable event buffer exceeded its hard limit");
      return false;
    }
    pendingInbound.push({ entry, bytes });
    pendingInboundCount += 1;
    pendingInboundBytes += bytes;
    return true;
  };

  // Same-browser reload reconstructs this exact map from the persisted owner
  // journal. Queue those first-frozen calls before listening to the replacement
  // provider connection; startup proof or a duplicate call drives the normal
  // flush path without resampling application context.
  for (const [delegationItemId, entry] of pendingDelegations) {
    if (enqueue(entry)) locallyQueuedDelegationItemIds.add(delegationItemId);
  }

  /**
   * Freeze a delegation as the person's request and queue it durably. Returns
   * whether it was queued.
   */
  const admitDelegation = (
    event: Extract<CodexRealtimeV3Event, { type: "delegation.created" }>,
  ): boolean => {
    let entry = pendingDelegations.get(event.delegationItemId);
    if (!entry) {
      const transcript = delegationTranscript(transcriptSinceDelegation, event.inputTranscript);
      const coveredTurnIds = transcriptSinceDelegation.map((item) => item.turnId);
      const modelContext = currentModelContext();
      // The request was spoken in the user's current (or just finished) turn.
      const inputAtMs =
        turnStartedAtMs.user ??
        [...transcriptSinceDelegation].reverse().find((item) => item.role === "user")?.atMs ??
        callClock();
      entry = {
        operationId: randomUUID(),
        kind: "delegation_call",
        providerEventId: event.providerEventId,
        delegationItemId: event.delegationItemId,
        text: renderRealtimeDelegationInput(event.inputTranscript, transcript, inputAtMs),
        payload: {
          offsetMs: event.offsetMs,
          inputTranscript: event.inputTranscript,
          transcriptFenceTurnIds: coveredTurnIds,
          ...(inputAtMs !== null && inputAtMs !== undefined ? { callClockMs: inputAtMs } : {}),
        },
        ...(modelContext ? { modelContext } : {}),
      };
      pendingDelegations.set(event.delegationItemId, entry);
    }
    try {
      options.onDelegationReplayStateChange?.({
        acceptedDelegationItemIds,
        pendingDelegations,
      });
    } catch (error) {
      triggerFatalCode(
        "replay_journal_failed",
        `Codex realtime delegation replay journal failed: ${safeError(error)}`,
      );
      return false;
    }
    if (!enqueue(entry)) return false;
    locallyQueuedDelegationItemIds.add(event.delegationItemId);
    activeDelegationId = event.delegationItemId;
    const frozenInputTranscript =
      typeof entry.payload.inputTranscript === "string"
        ? entry.payload.inputTranscript
        : event.inputTranscript;
    const alreadyFinalized = transcriptSinceDelegation.some(
      (item) =>
        item.role === "user" &&
        normalizedTranscript(item.text) === normalizedTranscript(frozenInputTranscript),
    );
    pendingDelegationUserTranscript = alreadyFinalized
      ? null
      : {
          delegationItemId: event.delegationItemId,
          text: frozenInputTranscript,
        };
    transcriptSinceDelegation.length = 0;
    undelegatedTranscriptChanged();
    return true;
  };

  const refuseUnheardDelegation = (delegationItemId: string): void => {
    ignoredEventCount += 1;
    lastIgnoredEventType = "delegation.created.unheard";
    unheardDelegationRefusals += 1;
    refusedUnheardDelegationItemIds.add(delegationItemId);
    answerRefusedDelegation(options.events, delegationItemId, UNHEARD_DELEGATION_REPLY);
  };

  /**
   * Wait for a transcript of the person's words that covers a delegation
   * before treating it as their request. Without one by the deadline it is
   * refused: no turn starts.
   */
  const holdUnheardDelegation = (
    event: Extract<CodexRealtimeV3Event, { type: "delegation.created" }>,
  ): void => {
    const timer = scheduleTimeout(() => {
      if (closed || !heldDelegations.delete(event.delegationItemId)) return;
      if (heldDelegations.size === 0) heldInputTranscripts.clear();
      refuseUnheardDelegation(event.delegationItemId);
      publish();
    }, unheardDelegationWaitMs);
    heldDelegations.set(event.delegationItemId, { event, timer });
  };

  /**
   * A transcript of the person's words arrived. Held delegations it covers
   * are their request after all; the rest keep waiting. Returns whether one
   * was queued.
   */
  const admitCoveredDelegations = (heard: readonly string[]): boolean => {
    let admitted = false;
    for (const [delegationItemId, held] of heldDelegations) {
      if (!heard.some((text) => transcriptCoversDelegation(text, held.event.inputTranscript))) {
        continue;
      }
      unscheduleTimeout(held.timer);
      heldDelegations.delete(delegationItemId);
      if (admitDelegation(held.event)) admitted = true;
    }
    if (heldDelegations.size === 0) heldInputTranscripts.clear();
    return admitted;
  };

  /** A streamed piece of the person's words arrived while a delegation is held. */
  const heardInputTranscript = (itemId: string | null, text: string): boolean => {
    const key = itemId ?? "";
    const previous = heldInputTranscripts.get(key) ?? "";
    // Providers stream either increments or the text so far.
    const current = (text.startsWith(previous) ? text : `${previous}${text}`).slice(
      -HELD_INPUT_TRANSCRIPT_MAX_CHARACTERS,
    );
    heldInputTranscripts.delete(key);
    heldInputTranscripts.set(key, current);
    while (heldInputTranscripts.size > HELD_INPUT_TRANSCRIPT_MAX_ITEMS) {
      heldInputTranscripts.delete(heldInputTranscripts.keys().next().value!);
    }
    const items = [...heldInputTranscripts.values()];
    return admitCoveredDelegations([current, items.join(" ")]);
  };

  const settleHeldDelegations = (): void => {
    for (const [delegationItemId, held] of heldDelegations) {
      unscheduleTimeout(held.timer);
      heldDelegations.delete(delegationItemId);
      if (!closed) refuseUnheardDelegation(delegationItemId);
    }
    heldInputTranscripts.clear();
  };

  const hasWork = (): boolean =>
    pendingInbound.length > 0 ||
    (!providerStartedAccepted && providerStarted !== undefined) ||
    clientAckThroughSequence !== null ||
    providerDelivered.length > 0 ||
    forceSync;

  const runFlush = async (): Promise<void> => {
    while (true) {
      if (closed || fatal) break;
      confirmDeliveries();
      const batch = pendingInbound.splice(0, CODEX_REALTIME_V3_SYNC_MAX_ENTRIES);
      const startup = providerStartedAccepted ? undefined : providerStarted;
      const acknowledgedByClient = clientAckThroughSequence;
      const delivered = providerDelivered.slice(0, PROVIDER_DELIVERY_MAX_PER_SYNC);
      const poll = forceSync;
      forceSync = false;
      flushRequestedWhileRunning = false;
      if (
        batch.length === 0 &&
        !startup &&
        acknowledgedByClient === null &&
        delivered.length === 0 &&
        !poll
      ) {
        break;
      }

      let result: SyncSessionRealtimeLedgerResponse;
      try {
        result = await options.sync({
          ...options.owner,
          connectionId: options.connectionId,
          connectionEpoch: options.connectionEpoch,
          ...(batch.length === 0 ? {} : { entries: batch.map(({ entry }) => entry) }),
          ...(startup ? { providerStarted: startup } : {}),
          ...(acknowledgedByClient === null
            ? {}
            : { clientAckThroughSequence: acknowledgedByClient }),
          // The server checks these against browser receipt, which the same
          // request records first when it carries the matching client ACK.
          ...(delivered.length === 0 ? {} : { providerAckSequences: delivered }),
        });
      } catch (error) {
        // Entries that were in flight retain their accounting and return ahead
        // of every arrival accepted while the request was pending. Unrecorded
        // deliveries stay queued for the next sync.
        pendingInbound = [...batch, ...pendingInbound];
        if (delivered.length > 0 && rejectedDeliveryRecord(error)) {
          // A delivery record the ledger refuses must not block transcripts
          // behind it. Dropping it only means a later connection may be sent
          // those rows once more.
          const refused = new Set(delivered);
          providerDelivered = providerDelivered.filter((sequence) => !refused.has(sequence));
        }
        throw error;
      }

      const acceptedAfterSync = new Set(acceptedDelegationItemIds);
      const pendingAfterSync = new Map(pendingDelegations);
      let delegationReplayChanged = false;
      for (const item of batch) {
        if (item.entry.kind === "delegation_call" && item.entry.delegationItemId) {
          delegationReplayChanged = true;
          acceptedAfterSync.add(item.entry.delegationItemId);
          if (pendingAfterSync.get(item.entry.delegationItemId) === item.entry) {
            pendingAfterSync.delete(item.entry.delegationItemId);
          }
        }
      }
      if (delegationReplayChanged) {
        try {
          options.onDelegationReplayStateChange?.({
            acceptedDelegationItemIds: acceptedAfterSync,
            pendingDelegations: pendingAfterSync,
          });
        } catch (error) {
          // The server may already have admitted this exact batch. Keep it
          // queued with the original operation identity and stop this bridge.
          // Recovery can safely replay it because the prior pending journal
          // state remains authoritative until the accepted transition writes.
          pendingInbound = [...batch, ...pendingInbound];
          triggerFatalCode(
            "replay_journal_failed",
            `Codex realtime delegation replay journal failed: ${safeError(error)}`,
          );
          return;
        }
      }

      for (const item of batch) {
        if (item.entry.kind === "delegation_call" && item.entry.delegationItemId) {
          acceptedDelegationItemIds.add(item.entry.delegationItemId);
          if (pendingDelegations.get(item.entry.delegationItemId) === item.entry) {
            pendingDelegations.delete(item.entry.delegationItemId);
          }
          locallyQueuedDelegationItemIds.delete(item.entry.delegationItemId);
        }
        pendingInboundCount -= 1;
        pendingInboundBytes -= item.bytes;
      }
      if (startup && providerStarted === startup) providerStartedAccepted = true;
      if (delivered.length > 0) {
        const recorded = new Set(delivered);
        providerDelivered = providerDelivered.filter((sequence) => !recorded.has(sequence));
      }
      if (
        acknowledgedByClient !== null &&
        clientAckThroughSequence !== null &&
        clientAckThroughSequence <= acknowledgedByClient
      ) {
        clientAckThroughSequence = null;
      }
      if (closed || fatal) break;

      for (const entry of result.outbound) {
        // This is Opengeni's durable browser-delivery acknowledgment. Provider
        // delivery is recorded separately, after the send below is confirmed.
        if (entry.clientAckedAt === null && !clientReceivedSequences.has(entry.sequence)) {
          clientReceivedSequences.add(entry.sequence);
          clientAckThroughSequence = Math.max(clientAckThroughSequence ?? 0, entry.sequence);
        }
      }
      // Persist final inbound fragments even after the provider starts closing.
      // Outbound context not delivered here reaches the next connection.
      if (options.events.readyState !== "open" || handoverPhase === "switching") {
        publish();
        continue;
      }
      for (let index = 0; index < result.outbound.length;) {
        const entry = result.outbound[index]!;
        if (sentSequences.has(entry.sequence)) {
          index += 1;
          continue;
        }
        const from = contextMark();
        if (entry.kind === "delegation_progress" && entry.delegationItemId) {
          const progress: SessionRealtimeLedgerEntry[] = [];
          while (index < result.outbound.length) {
            const candidate = result.outbound[index]!;
            if (
              candidate.kind !== "delegation_progress" ||
              candidate.delegationItemId !== entry.delegationItemId
            ) {
              break;
            }
            if (!sentSequences.has(candidate.sequence)) progress.push(candidate);
            index += 1;
          }
          sendDelegationProgress(
            options.events,
            entry.delegationItemId,
            progress,
            connectionDelegationItemIds.has(entry.delegationItemId),
          );
          for (const candidate of progress) markSent(candidate, from);
          continue;
        }
        sendOutbound(
          options.events,
          entry,
          entry.delegationItemId !== null &&
            connectionDelegationItemIds.has(entry.delegationItemId),
        );
        markSent(entry, from);
        if (
          entry.kind === "session_update" &&
          entry.payload.source === "human_input" &&
          entry.payload.delivery === "steer"
        ) {
          // The session continues under the human's new direction. The typed
          // session update above is all the provider needs; this only keeps the
          // local diagnostic from claiming the prior delegation is still live.
          activeDelegationId = null;
        }
        if (
          (entry.kind === "delegation_result" || entry.kind === "error") &&
          entry.delegationItemId === activeDelegationId
        ) {
          activeDelegationId = null;
        }
        index += 1;
      }
      publish();
    }
  };

  const requestFlush = (poll: boolean): Promise<void> => {
    if (closed || fatal) return Promise.resolve();
    if (poll) forceSync = true;
    if (flushing) {
      flushRequestedWhileRunning = true;
      return flushing;
    }
    const task = Promise.resolve()
      .then(runFlush)
      .catch((error: unknown) => {
        lastError = safeError(error);
        publish();
        throw error;
      });
    flushing = task;
    void task.then(
      () => {
        if (flushing !== task) return;
        flushing = null;
        if (!closed && !fatal && (flushRequestedWhileRunning || hasWork())) {
          flushRequestedWhileRunning = false;
          void requestFlush(false).catch(() => undefined);
        }
      },
      () => {
        if (flushing === task) flushing = null;
      },
    );
    return task;
  };

  const ingest = (payload: string): Promise<void> => {
    if (closed || sealed || fatal) return Promise.resolve();
    const parsed = parseCodexRealtimeV3Event(payload);
    if (!parsed.ok) {
      if (parsed.reason === "unsupported_type") {
        ignoredEventCount += 1;
        lastIgnoredEventType = parsed.eventType;
        publish();
        return Promise.resolve();
      }
      lastError = `Rejected Codex realtime V3 event: ${parsed.reason}`;
      publish();
      return Promise.resolve();
    }
    const event = parsed.event;
    if (
      event.type !== "session.started" &&
      event.type !== "session.updated" &&
      event.type !== "error"
    ) {
      // Speech, transcripts and delegations in either direction mean the
      // conversation is not at a quiet moment.
      lastActivityAt = now();
    }
    let durable = false;
    // A held delegation the person's words just turned into their request.
    let admittedHeld = false;
    if (event.type === "session.started") {
      if (!providerStartedAccepted && providerStarted === undefined) {
        providerStarted = {
          providerSessionId: event.sessionId,
          providerEventId: event.providerEventId,
        };
        durable = true;
      }
    } else if (
      event.type === "input_transcript.added" ||
      event.type === "output_transcript.added"
    ) {
      // These events are provider UI deltas. `turn.done` is the single
      // authoritative finalized transcript persisted below. The person's
      // words starting to arrive still show they spoke in this call, and can
      // cover a delegation that was announced before them.
      const role = event.type === "input_transcript.added" ? "user" : "assistant";
      if (turnStartedAtMs[role] === null) turnStartedAtMs[role] = callClock();
      if (event.type === "input_transcript.added" && normalizedTranscript(event.text)) {
        personHeardOnConnection = true;
        if (heldDelegations.size > 0) admittedHeld = heardInputTranscript(event.itemId, event.text);
      }
    } else if (event.type === "input_audio.speech_started") {
      // Voice activity detection heard the person start speaking, before any
      // transcript of it exists. Later delegations may be theirs; a held one
      // was announced before this speech, so it cannot have come from it.
      personHeardOnConnection = true;
    } else if (event.type === "delegation.created") {
      connectionDelegationItemIds.add(event.delegationItemId);
      if (acceptedDelegationItemIds.has(event.delegationItemId)) {
        ignoredEventCount += 1;
        lastIgnoredEventType = event.type;
      } else if (locallyQueuedDelegationItemIds.has(event.delegationItemId)) {
        ignoredEventCount += 1;
        lastIgnoredEventType = event.type;
        durable = true;
      } else if (
        heldDelegations.has(event.delegationItemId) ||
        refusedUnheardDelegationItemIds.has(event.delegationItemId)
      ) {
        ignoredEventCount += 1;
        lastIgnoredEventType = event.type;
      } else if (
        !pendingDelegations.has(event.delegationItemId) &&
        isEmptyDelegation(event.inputTranscript, transcriptSinceDelegation)
      ) {
        ignoredEventCount += 1;
        lastIgnoredEventType = event.type;
        if (!answeredEmptyDelegationItemIds.has(event.delegationItemId)) {
          answeredEmptyDelegationItemIds.add(event.delegationItemId);
          answerRefusedDelegation(options.events, event.delegationItemId, EMPTY_DELEGATION_REPLY);
        }
      } else if (!pendingDelegations.has(event.delegationItemId) && !personHeardOnConnection) {
        // Before the person is heard, the requests this provider conversation
        // knows are mostly the ones it started with, which the agent already
        // has. Relaying one would hand an earlier message back to the agent
        // as if the person had just said it, so it waits for a transcript of
        // the person's words that covers it.
        holdUnheardDelegation(event);
      } else {
        durable = admitDelegation(event);
        if (fatal) return Promise.resolve();
      }
    } else if (event.type === "output_audio.delta") {
      speaking = true;
    } else if (event.type === "turn.done" || event.type === "transcript.segment") {
      speaking = false;
      // Admit a delegation these words cover first, so a turn that is the
      // delegated request itself is recognized as covered by it, and the
      // delegation is stamped with when this turn began.
      if (event.role === "user" && normalizedTranscript(event.transcript)) {
        personHeardOnConnection = true;
        if (heldDelegations.size > 0) admittedHeld = admitCoveredDelegations([event.transcript]);
      }
      const atMs = turnStartedAtMs[event.role] ?? callClock();
      turnStartedAtMs[event.role] = null;
      if (event.transcript.length > 0 && !finalizedTurnIds.has(event.turnId)) {
        const coveredByDelegationItemId =
          event.role === "user" &&
          pendingDelegationUserTranscript !== null &&
          normalizedTranscript(event.transcript) ===
            normalizedTranscript(pendingDelegationUserTranscript.text)
            ? pendingDelegationUserTranscript.delegationItemId
            : null;
        durable = enqueue(
          finalTranscript(
            randomUUID,
            event,
            coveredByDelegationItemId,
            currentModelContext(),
            atMs,
          ),
        );
        if (durable) {
          finalizedTurnIds.add(event.turnId);
          options.onFinalTranscript?.(event.role, event.transcript);
          if (coveredByDelegationItemId) {
            pendingDelegationUserTranscript = null;
          } else {
            transcriptSinceDelegation.push({
              role: event.role,
              text: event.transcript,
              turnId: event.turnId,
              ...(atMs !== null ? { atMs } : {}),
            });
            boundTranscript(transcriptSinceDelegation);
            undelegatedTranscriptChanged();
          }
        }
      }
    } else if (event.type === "error") {
      lastError = event.message;
      durable = enqueue({
        operationId: randomUUID(),
        kind: "error",
        providerEventId: event.providerEventId,
        text: event.message,
      });
    }
    publish();
    return durable || admittedHeld ? requestFlush(false) : Promise.resolve();
  };

  const onMessage = (message: MessageEvent): void => {
    if (typeof message.data !== "string") return;
    void ingest(message.data).catch(() => undefined);
  };
  const listen = (): void => {
    if (closed || sealed || listening) return;
    listening = true;
    options.events.addEventListener("message", onMessage);
  };
  if (options.listen !== false) listen();
  publish();
  return {
    snapshot,
    quietForMs: () => {
      if (speaking || heldDelegations.size > 0) return null;
      if (deliveryChannel.transcriptPending?.()) return null;
      confirmDeliveries();
      if (awaitingDelivery.size > 0) return null;
      return lastActivityAt === null ? Number.POSITIVE_INFINITY : now() - lastActivityAt;
    },
    handover: (phase) => {
      handoverPhase = phase;
      deliveryChannel.keepForSuccessor?.(phase === "switching");
      if (phase === null) {
        providerDelivered.push(...deliveredForSuccessor);
        deliveredForSuccessor = [];
      }
    },
    deliveriesSettled: () => {
      confirmDeliveries();
      return [...awaitingDelivery.values()].every(
        ({ from, to }) => deliveryChannel.contextDelivery?.(from, to) === "kept",
      );
    },
    ingest,
    flush: () => requestFlush(true),
    sealAndFlush: async () => {
      if (closed) return;
      sealed = true;
      if (listening) options.events.removeEventListener("message", onMessage);
      listening = false;
      // The person was not heard on this connection before it ended.
      settleHeldDelegations();
      publish();
      await requestFlush(true);
    },
    listen,
    close: () => {
      if (closed) return;
      closed = true;
      settleHeldDelegations();
      if (listening) options.events.removeEventListener("message", onMessage);
      listening = false;
    },
  };
}

function finalTranscript(
  randomUUID: () => string,
  event: Extract<CodexRealtimeV3Event, { type: "turn.done" | "transcript.segment" }>,
  coveredByDelegationItemId: string | null,
  modelContext: string | undefined,
  atMs: number | null,
): SessionRealtimeInboundEntry {
  return {
    operationId: randomUUID(),
    kind: event.role === "user" ? "user_transcript" : "assistant_transcript",
    providerEventId: event.providerEventId,
    text: event.transcript,
    payload: {
      turnId: event.turnId,
      ...(event.type === "transcript.segment"
        ? { transcriptSource: "provider_fragments", grouping: "application_segment" }
        : {}),
      ...(coveredByDelegationItemId ? { coveredByDelegationItemId } : {}),
      ...(atMs !== null ? { callClockMs: atMs } : {}),
    },
    ...(modelContext ? { modelContext } : {}),
  };
}

/** Keep only the newest lines a delegation could carry. */
function boundTranscript(entries: FinalizedTranscript[]): void {
  let bytes = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    bytes += utf8ByteLength(transcriptLine(entries[index]!)) + 1;
    if (bytes > REALTIME_DELEGATION_TRANSCRIPT_MAX_BYTES) {
      entries.splice(0, index + 1);
      return;
    }
  }
}

/**
 * A delegation that asks for nothing: the voice relayed no request, and the
 * person has said nothing since the previous delegation. The agent would
 * otherwise answer whatever its history ends with, such as a request the
 * person stopped.
 */
function isEmptyDelegation(
  inputTranscript: string,
  transcript: readonly FinalizedTranscript[],
): boolean {
  if (normalizedTranscript(inputTranscript).length > 0) return false;
  return !transcript.some(
    (entry) => entry.role === "user" && normalizedTranscript(entry.text).length > 0,
  );
}

function answerRefusedDelegation(
  events: RTCDataChannel,
  delegationItemId: string,
  text: string,
): void {
  if (events.readyState !== "open") return;
  try {
    for (const message of encodeCodexRealtimeV3DelegationContextAppend({
      delegationItemId,
      text,
      channel: "commentary",
    }))
      events.send(JSON.stringify(message));
  } catch {
    // The voice model only misses a quiet note; no work was started either way.
  }
}

function delegationTranscript(
  entries: readonly FinalizedTranscript[],
  inputTranscript: string,
): FinalizedTranscript[] {
  const selected = [...entries];
  const normalizedInput = normalizedTranscript(inputTranscript);
  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const entry = selected[index];
    if (
      entry?.role === "user" &&
      normalizedInput.length > 0 &&
      normalizedTranscript(entry.text) === normalizedInput
    ) {
      selected.splice(index, 1);
      break;
    }
  }
  const bounded: FinalizedTranscript[] = [];
  let bytes = 0;
  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const entry = selected[index]!;
    const line = transcriptLine(entry);
    const lineBytes = utf8ByteLength(line) + (bounded.length > 0 ? 1 : 0);
    if (bytes + lineBytes > REALTIME_DELEGATION_TRANSCRIPT_MAX_BYTES) break;
    bounded.unshift(entry);
    bytes += lineBytes;
  }
  return bounded;
}

function renderRealtimeDelegationInput(
  inputTranscript: string,
  transcript: readonly FinalizedTranscript[],
  inputAtMs: number | null | undefined,
): string {
  const input = takeUtf8Head(inputTranscript, REALTIME_DELEGATION_INPUT_MAX_BYTES);
  const transcriptDelta = transcript.map(transcriptLine).join("\n");
  const timed =
    (inputAtMs !== null && inputAtMs !== undefined) ||
    transcript.some((entry) => entry.atMs !== undefined);
  return [
    "<realtime_delegation>",
    `  <note>${REALTIME_DELEGATION_NOTE}${timed ? ` ${REALTIME_DELEGATION_CLOCK_NOTE}` : ""}</note>`,
    inputAtMs !== null && inputAtMs !== undefined
      ? `  <input at="${formatCallClock(inputAtMs)}">${escapeXmlText(input)}</input>`
      : `  <input>${escapeXmlText(input)}</input>`,
    ...(transcriptDelta
      ? [`  <transcript_delta>${escapeXmlText(transcriptDelta)}</transcript_delta>`]
      : []),
    "</realtime_delegation>",
  ].join("\n");
}

/** One transcript line; `[mm:ss] ` first when the call had a clock. */
function transcriptLine(entry: FinalizedTranscript): string {
  return `${entry.atMs !== undefined ? `[${formatCallClock(entry.atMs)}] ` : ""}${entry.role}: ${entry.text}`;
}

/** mm:ss (h:mm:ss past an hour) on the call's clock, as the recording tools take it. */
function formatCallClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1_000));
  const hours = Math.floor(total / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours > 0 ? `${hours}:${mmss}` : mmss;
}

function normalizedTranscript(value: string): string {
  return value.trim().replaceAll(/\s+/g, " ");
}

/** Transcript comparison that ignores case and punctuation, word by word. */
function transcriptWords(value: string): string {
  return normalizedTranscript(value.toLowerCase().replaceAll(/[\p{P}\p{S}]+/gu, " "));
}

/**
 * Whether a transcript of the person's words plausibly is the request a
 * delegation relays: the same words, the request within the person's words,
 * or most of the request already transcribed while the person is speaking.
 */
function transcriptCoversDelegation(heard: string, inputTranscript: string): boolean {
  const heardWords = transcriptWords(heard);
  const requestWords = transcriptWords(inputTranscript);
  if (!heardWords || !requestWords) return false;
  if (` ${heardWords} `.includes(` ${requestWords} `)) return true;
  return (
    heardWords.length * 2 >= requestWords.length && ` ${requestWords} `.includes(` ${heardWords} `)
  );
}

function takeUtf8Head(value: string, maximumBytes: number): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= maximumBytes) return value;
  let end = maximumBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * Updates for a delegation this provider conversation never created (it was
 * made before a reconnect or reload) arrive as session context, labelled so
 * the voice model knows which work they belong to.
 */
const EARLIER_DELEGATION_RESULT = "Result of work requested earlier in this call:";
const EARLIER_DELEGATION_ERROR = "Work requested earlier in this call failed:";
const EARLIER_DELEGATION_PROGRESS = "Progress on work requested earlier in this call:";

function outboundChannel(
  entry: SessionRealtimeLedgerEntry,
): "speakable" | "commentary" | undefined {
  return entry.payload.channel === "speakable" || entry.payload.channel === "commentary"
    ? entry.payload.channel
    : entry.payload.channel === null
      ? undefined
      : entry.kind === "session_update"
        ? "commentary"
        : undefined;
}

/** Whether the voice is asked to say this entry aloud, as `sendOutbound` sends it. */
function spokenOutbound(entry: SessionRealtimeLedgerEntry): boolean {
  if (entry.kind === "delegation_progress") return false;
  const outcome = entry.kind === "delegation_result" || entry.kind === "error";
  return (
    (outboundChannel(entry) ??
      (outcome && entry.delegationItemId !== null ? "speakable" : undefined)) === "speakable"
  );
}

function sendOutbound(
  events: RTCDataChannel,
  entry: SessionRealtimeLedgerEntry,
  delegationLive: boolean,
): void {
  if (events.readyState !== "open") throw new Error("Codex realtime data channel is not open");
  const text = entry.text ?? JSON.stringify(entry.payload);
  const payloadChannel = outboundChannel(entry);
  const delegationOutcome =
    (entry.kind === "delegation_result" || entry.kind === "error") && entry.delegationItemId;
  // A call opening is one invitation to speak. If the details span appends,
  // send them all silently before a short cue, not a cue per partial sentence.
  const splitOpening =
    entry.kind === "session_update" &&
    entry.payload.source === "agent_call" &&
    payloadChannel === "speakable" &&
    utf8ByteLength(text) > CODEX_REALTIME_CONTEXT_APPEND_MAX_BYTES;
  const messages =
    delegationOutcome && delegationLive
      ? encodeCodexRealtimeV3DelegationContextAppend({
          delegationItemId: entry.delegationItemId!,
          text,
          channel: payloadChannel ?? "speakable",
        })
      : delegationOutcome
        ? encodeCodexRealtimeV3SessionContextAppend({
            text: `${entry.kind === "error" ? EARLIER_DELEGATION_ERROR : EARLIER_DELEGATION_RESULT}\n${text}`,
            channel: payloadChannel ?? "speakable",
          })
        : encodeCodexRealtimeV3SessionContextAppend({
            text,
            channel: splitOpening ? undefined : payloadChannel,
          });
  for (const message of messages) events.send(JSON.stringify(message));
  if (splitOpening) {
    for (const cue of encodeCodexRealtimeV3SessionContextAppend({
      text: "Open the call now using the details just provided.",
      channel: "speakable",
    }))
      events.send(JSON.stringify(cue));
  }
}

function sendDelegationProgress(
  events: RTCDataChannel,
  delegationItemId: string,
  entries: SessionRealtimeLedgerEntry[],
  delegationLive: boolean,
): void {
  if (entries.length === 0) return;
  if (events.readyState !== "open") throw new Error("Codex realtime data channel is not open");
  const text = entries.map((entry) => entry.text ?? "").join("");
  if (text.length === 0) return;
  const messages = delegationLive
    ? encodeCodexRealtimeV3DelegationContextAppend({
        delegationItemId,
        text,
        channel: "commentary",
      })
    : encodeCodexRealtimeV3SessionContextAppend({
        text: `${EARLIER_DELEGATION_PROGRESS}\n${text}`,
        channel: "commentary",
      });
  for (const message of messages) events.send(JSON.stringify(message));
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function defaultRandomUUID(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("crypto.randomUUID is unavailable");
  return globalThis.crypto.randomUUID();
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : "Codex realtime bridge failed";
}

function rejectedDeliveryRecord(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const details = (error as { details?: unknown }).details;
  return (
    !!details &&
    typeof details === "object" &&
    (details as { reason?: unknown }).reason === "realtime_ack_invalid"
  );
}
