// The inbox list and its state, without any of its UI, so the state is
// shared (the app's badge and its Inbox screen) and tested on its own.
import type { ChatClient } from "@opengeni/sdk";
import type { InboxEntry, ListInboxResponse, OpenGeniClient } from "@opengeni/sdk";
import { inboxAttention, inboxBadgeCount, inboxHasUpdates, inboxUrgentNote } from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

export type NativeInboxClient = Pick<
  ChatClient<OpenGeniClient>,
  | "listInbox"
  | "updateInboxItem"
  | "sendApprovalDecision"
  | "getHumanInputRequest"
  | "submitHumanInputResponse"
> &
  // Says whether an action's account lacks access before it is approved here.
  Partial<Pick<ChatClient<OpenGeniClient>, "getToolActionReview">>;

/** A client that can follow a workspace's live stream (older SDKs can't). */
type NativeInboxLiveClient = {
  streamWorkspaceLiveEvents?: OpenGeniClient["streamWorkspaceLiveEvents"];
};

/** The re-read after the live stream comes back is spread over this long: a deploy drops every app at once. */
const LIVE_RECONNECT_REREAD_JITTER_MS = 5_000;

/**
 * The inbox as the app shows it: items from chats and notices about something
 * else (such as a subscription account that needs signing in again) in one
 * list, newest first. The counts stay the API's counts of chat items.
 */
export type NativeInboxView = Omit<ListInboxResponse, "items" | "notices"> & {
  items: InboxEntry[];
  /**
   * When this read was sent, by the device clock: what reached the phone
   * after it may be missing from it.
   */
  readStartedAt?: number;
};

type InboxState = { data: NativeInboxView | null; error: unknown; loading: boolean };

export function snoozedNow(item: InboxEntry, now: number): boolean {
  return item.snoozedUntil !== null && Date.parse(item.snoozedUntil) > now;
}

/** Questions, approvals and paused goals wait on the person; notes and replies don't. */
export function isNeedsYouKind(kind: InboxEntry["kind"]): boolean {
  return kind === "question" || kind === "approval" || kind === "goal_paused";
}

/**
 * What waits on the person right now: what `inboxBadgeCount` counts over the
 * open items and notices, as the web rail, the desktop Dock and the app's
 * icon badge do. Reading an item never lowers it; unread updates show as a dot
 * (`nativeInboxHasUpdates`). Billing notices, which the app does not show, are
 * left out.
 */
export function nativeInboxAttentionCount(
  data: NativeInboxView | ListInboxResponse | null,
): number {
  return data ? inboxBadgeCount(nativeAttention(data)) : 0;
}

/** Whether the Inbox shows its dot: unread notes, replies or notices, never counted. */
export function nativeInboxHasUpdates(data: NativeInboxView | ListInboxResponse | null): boolean {
  return data ? inboxHasUpdates(nativeAttention(data)) : false;
}

/** The title of the newest unread note an agent called time-sensitive; null when there is none. */
export function nativeInboxUrgentTitle(
  data: NativeInboxView | ListInboxResponse | null,
): string | null {
  return data ? (inboxUrgentNote(data.items)?.title ?? null) : null;
}

function nativeAttention(data: NativeInboxView | ListInboxResponse) {
  const notices = "notices" in data ? (data.notices ?? []) : [];
  return inboxAttention([...data.items, ...notices]);
}

/**
 * An item as this app reads it. Servers from before rich notifications leave
 * out the subtitle, facts, link and moment; read those as empty.
 */
function normalizeInboxItem<Entry extends InboxEntry>(item: Entry): Entry {
  return {
    ...item,
    subtitle: item.subtitle ?? "",
    facts: Array.isArray(item.facts) ? item.facts : [],
    link: item.link ?? null,
    eventSequence: item.eventSequence ?? null,
    choices: Array.isArray(item.choices) ? item.choices : [],
    serverQuestion: item.serverQuestion ?? null,
  };
}

const NOTHING_YET: InboxState = { data: null, error: null, loading: true };
/** How long the inbox waits for what is read beside it. */
const BESIDE_FIRST_MS = 3_000;

/**
 * The person's inbox, refreshed on an interval, on foreground and after every
 * action, and, while the app is in front, whenever the live stream of
 * `liveWorkspaceId` says it changed (as on the web and desktop). `enabled:
 * false` (signed out, still loading) reads nothing. `onRead` hears every read as
 * it starts, so what else depends on the inbox is read at the same moments, and
 * whether the server hinted at a change or it is only time again; what it
 * returns is waited for a moment before the list shows.
 */
export function useNativeInbox(
  client: NativeInboxClient,
  options: {
    pollMs?: number;
    enabled?: boolean;
    liveWorkspaceId?: string | null;
    onRead?: ((hinted: boolean) => void | Promise<unknown>) | undefined;
  } = {},
) {
  // What was read belongs to the client that read it: another account's
  // client starts empty, and a late answer for the last client never shows.
  const [held, setHeld] = useState<InboxState & { client: NativeInboxClient }>({
    client,
    ...NOTHING_YET,
  });
  const state: InboxState = held.client === client ? held : NOTHING_YET;
  const enabled = options.enabled ?? true;
  const pollMs = options.pollMs ?? 30_000;
  const liveWorkspaceId = options.liveWorkspaceId ?? null;
  const generation = useRef(0);
  const onRead = useRef(options.onRead);
  onRead.current = options.onRead;
  const read = useCallback(
    async (hinted: boolean) => {
      if (!enabled) return;
      const request = ++generation.current;
      const beside = onRead.current?.(hinted);
      try {
        const readStartedAt = Date.now();
        const listed = await client.listInbox();
        if (beside) {
          await Promise.race([
            beside,
            new Promise((resolve) => setTimeout(resolve, BESIDE_FIRST_MS)),
          ]);
        }
        const { notices, ...rest } = listed;
        const data: NativeInboxView = {
          ...rest,
          items: [...listed.items, ...(notices ?? [])]
            .map(normalizeInboxItem)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
          readStartedAt,
        };
        if (request === generation.current) setHeld({ client, data, error: null, loading: false });
      } catch (error) {
        if (request === generation.current)
          setHeld((current) =>
            current.client === client
              ? { ...current, error, loading: false }
              : { client, data: null, error, loading: false },
          );
      }
    },
    [client, enabled],
  );
  const refresh = useCallback(() => read(false), [read]);
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = setInterval(() => void refresh(), pollMs);
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void refresh();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, [enabled, pollMs, refresh]);
  useEffect(() => {
    const open = (client as NativeInboxClient & NativeInboxLiveClient).streamWorkspaceLiveEvents;
    if (!enabled || !liveWorkspaceId || typeof open !== "function") return;
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hinted = false;
    const reread = (delayMs: number) => {
      hinted ||= delayMs === 0;
      if (timer !== undefined) {
        // A hint reads now; that read also covers a pending reconnect re-read.
        if (delayMs > 0) return;
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = undefined;
        void read(hinted);
        hinted = false;
      }, delayMs);
    };
    const start = () => {
      if (controller) return;
      const current = new AbortController();
      controller = current;
      let wasLive = false;
      let lost = false;
      void (async () => {
        try {
          const stream = open.call(client, liveWorkspaceId, {
            signal: current.signal,
            onStateChange: (streamState) => {
              if (streamState === "live") {
                // Back after a drop: what changed meanwhile was not hinted.
                if (wasLive && lost) reread(Math.random() * LIVE_RECONNECT_REREAD_JITTER_MS);
                wasLive = true;
                lost = false;
              } else if (wasLive) lost = true;
            },
          });
          for await (const event of stream) {
            if (current.signal.aborted) return;
            if (event.type === "workspace.inbox.changed") reread(0);
          }
        } catch {
          // The poll keeps the inbox current without the stream.
        } finally {
          if (controller === current) controller = null;
        }
      })();
    };
    const stop = () => {
      controller?.abort();
      controller = null;
      clearTimeout(timer);
      timer = undefined;
      hinted = false;
    };
    // Only while the app is in front; coming back reads anew (above).
    if (AppState.currentState !== "background") start();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") start();
      else if (next === "background") stop();
    });
    return () => {
      subscription.remove();
      stop();
    };
  }, [client, enabled, liveWorkspaceId, read]);
  const patch = useCallback((update: (items: InboxEntry[]) => InboxEntry[]) => {
    setHeld((current) =>
      current.data
        ? { ...current, data: { ...current.data, items: update(current.data.items) } }
        : current,
    );
  }, []);
  return { ...state, refresh, patch };
}
