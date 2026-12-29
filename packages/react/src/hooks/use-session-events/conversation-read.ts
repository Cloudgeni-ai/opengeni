import {
  type ChatClient,
  SESSION_EVENT_COMPAT_EXCLUDED_STEP_TYPES,
  SESSION_EVENT_CONTENT_STEP_TYPES,
  SESSION_EVENT_CONVERSATION_FILTER_VERSION,
  SESSION_EVENT_STEP_TYPES,
  type SessionEvent,
  type SessionEventType,
  isPresentedSessionToolCall,
} from "@opengeni/sdk";
import type { EmbeddedSessionClientLike } from "../../client";
import { type EventPageClient, readEventPage } from "./event-page";
import { maxResumeSequence } from "./sequences";
import type { HistoryFilter } from "./step-stores";

/** A history page, plus the rows read before the reader dropped any. */
export type PreviousPage = SessionEvent[] & {
  requested: number;
  raw: RawPageExtent;
  hasMore?: boolean | null;
};

type RawPageExtent = {
  /** The oldest row read (null when the read was empty). */
  oldest: number | null;
  /** The newest sequence the read covered (null when it was empty). */
  newest: number | null;
};

function rawPageExtent(events: readonly SessionEvent[]): RawPageExtent {
  return events.length === 0
    ? { oldest: null, newest: null }
    : { oldest: events[0]!.sequence, newest: maxResumeSequence(events) };
}

export function historyPage(
  events: SessionEvent[],
  requested: number,
  raw: RawPageExtent = rawPageExtent(events),
): PreviousPage {
  return Object.assign(events, { requested, raw });
}

/* ----------------------------------------------------------------------------
   Conversation-first history

   History reads exclude a turn's steps (tool calls and outputs, streamed
   reasoning and command output), which are most of a long session's rows and
   bytes. Live steps and steps a reader opens are kept per turn, apart from the
   contiguous conversation window, and merged only for projection.
   -------------------------------------------------------------------------- */

export const CONTENT_STEP_TYPES: ReadonlySet<string> = new Set(SESSION_EVENT_CONTENT_STEP_TYPES);

const COMPAT_EXCLUDED_TYPES: ReadonlySet<string> = new Set(
  SESSION_EVENT_COMPAT_EXCLUDED_STEP_TYPES,
);

/** History reads of the conversation (see {@link readConversationPage}). */
export const CONVERSATION_FILTER: HistoryFilter = "conversation";

/*
 * Conversation reads and server versions. A server announcing
 * SESSION_EVENT_CONVERSATION_FILTER_VERSION applies `presentedToolCalls` and
 * keeps the bookkeeping rows the conversation draws; it is read with every
 * step type excluded. A server that announces nothing may ignore
 * `presentedToolCalls` (and drop presented tool calls with the other steps),
 * so it is read with tool calls included and bookkeeping kept, and the reader
 * drops the calls that are not presented. Each read learns the mode for the
 * next one, so neither the server nor the package has to be released first.
 */
type ConversationFilterMode = "v2" | "compat";

const conversationFilterModes = new WeakMap<object, ConversationFilterMode>();

type ConversationRead = { excludeTypes: SessionEventType[]; presentedToolCalls: "include" };

export type ConversationReadOptions = {
  after?: number;
  before?: number;
  limit: number;
  compact: true;
  direction?: "before" | "after";
  payloadMode: "full";
};

const CONVERSATION_READS: Record<ConversationFilterMode, ConversationRead> = {
  v2: { excludeTypes: [...SESSION_EVENT_STEP_TYPES], presentedToolCalls: "include" },
  compat: {
    excludeTypes: [...SESSION_EVENT_COMPAT_EXCLUDED_STEP_TYPES],
    presentedToolCalls: "include",
  },
};

/**
 * @internal How the next conversation read of `client` filters. A client
 * without `listEventPage` cannot see the server's announcement.
 */
export function conversationFilterMode(
  client: EmbeddedSessionClientLike<ChatClient>,
): ConversationFilterMode {
  if (
    typeof (client as EmbeddedSessionClientLike<ChatClient> & EventPageClient).listEventPage !==
    "function"
  ) {
    return "compat";
  }
  return conversationFilterModes.get(client) ?? "v2";
}

/** One conversation page, read the way the server supports. */
export async function readConversationPage(
  client: EmbeddedSessionClientLike<ChatClient>,
  workspaceId: string,
  sessionId: string,
  options: ConversationReadOptions,
): Promise<PreviousPage> {
  let mode = conversationFilterMode(client);
  for (;;) {
    const read = await readEventPage(client, workspaceId, sessionId, {
      ...CONVERSATION_READS[mode],
      ...options,
    });
    const announced = (read.conversationFilter ?? 0) >= SESSION_EVENT_CONVERSATION_FILTER_VERSION;
    if (read.conversationFilter !== undefined) {
      conversationFilterModes.set(client, announced ? "v2" : "compat");
    }
    // The server may have dropped presented tool calls: read the page again.
    if (mode === "v2" && !announced) {
      mode = "compat";
      continue;
    }
    const events = mode === "compat" ? read.events.filter(isCompatConversationEvent) : read.events;
    return Object.assign(events === read.events ? [...events] : events, {
      requested: options.limit,
      raw: rawPageExtent(read.events),
      hasMore: read.hasMore,
    });
  }
}

/**
 * A compat read's rows minus a turn's steps: tool calls that are not
 * presented, and any excluded step row a server returned anyway.
 */
function isCompatConversationEvent(event: SessionEvent): boolean {
  // Turnless output too: the sandbox terminal reads it itself.
  if (COMPAT_EXCLUDED_TYPES.has(event.type)) return false;
  if (event.type !== "agent.toolCall.created") return true;
  return isPresentedSessionToolCall(event.payload);
}
