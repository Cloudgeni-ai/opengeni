// The person's inbox, shared by the rail entry and the Inbox page. The live
// stream's "your inbox changed" hint, one poll (30 s, faster while the page
// is open, and on focus) keep both in step; any action refreshes immediately.
import {
  accessContextHasInbox,
  inboxBadgeCount,
  inboxResponseAttention,
  inboxUrgentNote,
} from "@opengeni/contracts";
import type { ChatClient } from "@opengeni/sdk";
import type {
  BillingCreditNotification,
  InboxEntry,
  InboxItem,
  ListInboxResponse,
  OpenGeniClient,
} from "@opengeni/sdk";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "./toast";

import { useAppContext, type AppContextValue } from "../app-context";
import {
  decisionCardsInChat,
  decisionCardsNeedingYou,
  entriesBesideCards,
  entriesInScope,
  requestsAreCardsInChat,
} from "../../decision-cards-enabled";
import type { DecisionStackSnapshot, DecisionStackStore } from "../../decision-cards-model";
import { OpenGeniContext } from "../../session-context";
import { userErrorText } from "../../ui/api-error";
import {
  billingNoticesDismissedWith,
  currentBillingNotices,
  groupBillingNotices,
  inboxBillingAccountIds,
  type BillingNoticeGroup,
} from "./inbox-billing";
import { DecisionCardsGate, type DecisionStackStoreClass } from "./decision-cards-gate";
import { desktopBridge } from "./desktop";
import { MOUNT_READ_REUSE_MS } from "../../lib/mount-read-reuse";
import { appViewerKey } from "./viewer-key";

/**
 * The inbox as the app shows it: items from chats and notices about something
 * else (such as a subscription account that needs signing in again) in one
 * list, newest first. The counts stay the API's counts of chat items.
 */
export type InboxView = Omit<ListInboxResponse, "items" | "notices"> & { items: InboxEntry[] };

export function inboxView(data: ListInboxResponse): InboxView {
  // An older server sends no notices: keep its reading as it is.
  if (data.notices === undefined) return data;
  const { notices, ...rest } = data;
  if (notices.length === 0) return rest;
  return {
    ...rest,
    items: [...data.items, ...notices].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
  };
}

type InboxState = {
  data: InboxView | null;
  error: unknown;
  loading: boolean;
};

type InboxClient = Pick<ChatClient<OpenGeniClient>, "listInbox"> &
  Partial<
    Pick<
      ChatClient<OpenGeniClient>,
      "markBillingCreditNotificationRead" | "dismissBillingCreditNotification"
    >
  >;

const EMPTY: InboxState = { data: null, error: null, loading: true };
const NO_INBOX: InboxState = { data: null, error: null, loading: false };

/**
 * Only a person has an inbox: a signed-in person, or a local install's one
 * built-in human. The API refuses keys, services, agents and other development
 * subjects, so nothing polls it for anyone else.
 */
export function hasInbox(context: Parameters<typeof accessContextHasInbox>[0]): boolean {
  return accessContextHasInbox(context);
}

function currentPath(): string {
  return typeof window === "undefined" ? "" : window.location.pathname;
}

/** True when `path` is the address of this chat (`…/sessions/<id>`, or a view inside it). */
function isChatPath(path: string, sessionId: string): boolean {
  const segments = path.split("/");
  const at = segments.lastIndexOf(sessionId);
  return at > 0 && segments[at - 1] === "sessions";
}

export class InboxStore {
  private state: InboxState = EMPTY;
  private listeners = new Set<() => void>();
  /** The read in flight; it resolves to its items as the API listed them, or null when it failed. */
  private inFlight: Promise<readonly InboxEntry[] | null> | null = null;
  private generation = 0;
  private active = true;
  /** When the shown list was read (epoch ms), or null before the first good read. */
  private loadedAt: number | null = null;
  /**
   * The page load's first read, as the API listed it, and the address the
   * page was at when it started. Only the chat that address opens may take it,
   * once, moments after it, and only while no later read has started.
   */
  private loadRead: { path: string; items: readonly InboxEntry[]; at: number } | null = null;
  private readsStarted = 0;
  private billingReads = new Map<string, Promise<void>>();
  private readBillingIds = new Set<string>();
  /**
   * Items this app marked read (id → the version it read and when), kept read
   * when a read lands before the server has the change, so the count does not
   * flicker back and the page does not mark them again. A server copy that
   * is read, or changed since, ends the entry, as does a minute's wait.
   */
  private locallySeen = new Map<string, { updatedAt: string; at: number }>();
  /** Notices dismissed here; a read that started before the server applied it can't bring them back. */
  private dismissedBillingIds = new Set<string>();

  /** When the person's decision cards were last read (epoch ms). */
  private cardsReadAt: number | null = null;
  private cardsRead: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: InboxClient,
    /** Their stack of decision cards, read at the same moments; null where nothing serves it. */
    readonly cards: DecisionCardsGate | null = null,
  ) {}

  get snapshot(): InboxState {
    return this.state;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: Partial<InboxState>) {
    this.state = { ...this.state, ...next };
    for (const listener of this.listeners) listener();
  }

  refresh = async (): Promise<void> => {
    await this.read();
  };

  /** Whether a change was hinted while a read was in flight, which may predate it. */
  private changedDuringRead = false;
  /** The live hint revision this store last acted on, shared by every reader. */
  private hintRevision: number | undefined;

  /** True once per new live hint revision, whichever reader sees it first. */
  takeHint(revision: number | undefined): boolean {
    if (revision === undefined || revision === this.hintRevision) return false;
    const first = this.hintRevision === undefined;
    this.hintRevision = revision;
    // The revision a reader mounts with is not a change it has missed.
    return !first || revision > 0;
  }

  /**
   * The inbox changed on the server: read it again. A read already in flight
   * may have started before the change, so another follows it.
   */
  invalidate = (): void => {
    if (!this.active) return;
    // The hint is all that says decision cards were just turned on.
    this.readCards(true);
    if (this.inFlight) {
      this.changedDuringRead = true;
      return;
    }
    void this.read();
  };

  private read(): Promise<readonly InboxEntry[] | null> {
    if (!this.active) return Promise.resolve(null);
    if (this.inFlight) return this.inFlight;
    const request = ++this.generation;
    this.readsStarted += 1;
    // A later read replaces what the page load listed.
    this.loadRead = null;
    this.readCards(false);
    const path = currentPath();
    const read: Promise<readonly InboxEntry[] | null> = this.client
      .listInbox()
      .then((data) => this.afterCards(data))
      .then((data): readonly InboxEntry[] | null => {
        if (request !== this.generation) return null;
        // A body without an item list is not an inbox (a proxy or stub answered);
        // treat it like a failed load rather than let the rail badge crash the app.
        if (!Array.isArray(data?.items)) {
          this.set({ error: new Error("The inbox response had no items."), loading: false });
          return null;
        }
        this.set({
          data: this.withLocalSeen(this.withBillingState(inboxView(data))),
          error: null,
          loading: false,
        });
        this.loadedAt = Date.now();
        // Only the page load's first read, while no later read has started.
        if (this.readsStarted === 1) this.loadRead = { path, items: data.items, at: Date.now() };
        return data.items;
      })
      .catch((error: unknown) => {
        // Keep the last good list on a transient failure; the page says so.
        if (request === this.generation) this.set({ error, loading: false });
        return null;
      })
      .finally(() => {
        if (this.inFlight === read) this.inFlight = null;
        if (this.changedDuringRead && this.inFlight === null) {
          this.changedDuringRead = false;
          void this.read();
        }
      });
    this.inFlight = read;
    return read;
  }

  private readCards(hinted: boolean): void {
    const { cards } = this;
    if (!cards) return;
    if (!hinted && this.cardsReadAt !== null) {
      if (Date.now() - this.cardsReadAt < MOUNT_READ_REUSE_MS) return;
    }
    this.cardsReadAt = Date.now();
    this.cardsRead = cards.read(hinted);
  }

  /**
   * With cards on, the stack read at the same moment goes first: a new question
   * is a card there, and would otherwise show here too until the stack has it.
   */
  private afterCards<Data>(data: Data): Data | Promise<Data> {
    if (!this.cards?.enabled) return data;
    return Promise.race([
      this.cardsRead,
      new Promise((resolve) => setTimeout(resolve, CARDS_FIRST_MS)),
    ]).then(() => data);
  }

  /** The first read of the cards, where no inbox is on screen to make it (Settings). */
  startCards = (): void => {
    if (this.active && (this.cardsReadAt === null || this.cards?.unread)) this.readCards(true);
  };

  /** The cards alone, for a page that shows no inbox. */
  readCardsUnlessRecent = (maxAgeMs: number): void => {
    if (!this.active) return;
    if (this.cardsReadAt !== null && Date.now() - this.cardsReadAt < maxAgeMs) return;
    this.readCards(false);
  };

  /**
   * A reader's first read on mount: the rail entry and the Inbox page mount
   * moments apart, so a list read under `maxAgeMs` ago (or in flight) serves
   * both. Polls, focus and actions still read anew through `refresh`.
   */
  refreshUnlessRecent = async (maxAgeMs: number): Promise<void> => {
    if (this.loadedAt !== null && this.state.data && Date.now() - this.loadedAt < maxAgeMs) return;
    return await this.refresh();
  };

  /**
   * The items of the read in flight now, or else of a read started now (which
   * the rail then shows), as the API listed them; `failed` when that read
   * failed, null when the viewer retired (read without the store). Never a
   * list read earlier, so a reply that arrived since then is in it.
   */
  currentItems = async (): Promise<readonly InboxEntry[] | "failed" | null> => {
    if (!this.active) return null;
    const items = await this.read();
    if (!this.active) return null;
    return items ?? "failed";
  };

  /**
   * The items a chat being opened reads. A deep link loads the page at the
   * chat: the rail's first read of that load is the chat's opening read too,
   * though the chat's code arrives after it settled. Any other opening (a
   * later click, a reopen, a read since) takes {@link currentItems}. Any
   * opening spends the page load's read, so a reopen always reads anew.
   */
  openingItems = async (sessionId: string): Promise<readonly InboxEntry[] | "failed" | null> => {
    const load = this.loadRead;
    this.loadRead = null;
    if (
      this.active &&
      load &&
      isChatPath(load.path, sessionId) &&
      Date.now() - load.at < MOUNT_READ_REUSE_MS
    ) {
      return load.items;
    }
    const items = await this.currentItems();
    // The read this opening joined or started may be the page load's first.
    this.loadRead = null;
    return items;
  };

  /** Retire the old viewer's cache and pending responses before exposing a new viewer. */
  retire() {
    this.active = false;
    this.cards?.stop();
    this.generation++;
    this.state = EMPTY;
  }

  private withBillingState(data: InboxView): InboxView {
    if (!data.billingNotifications) return data;
    return {
      ...data,
      billingNotifications: data.billingNotifications
        .filter((notice) => !this.dismissedBillingIds.has(notice.id))
        .map((notice) => (this.readBillingIds.has(notice.id) ? { ...notice, read: true } : notice)),
    };
  }

  private withLocalSeen(data: InboxView): InboxView {
    if (this.locallySeen.size === 0) return data;
    const now = Date.now();
    let kept = false;
    const items = data.items.map((item) => {
      const seen = this.locallySeen.get(item.id);
      if (!seen) return item;
      if (!item.unread || item.updatedAt !== seen.updatedAt || now - seen.at > LOCAL_SEEN_MS) {
        this.locallySeen.delete(item.id);
        return item;
      }
      kept = true;
      return { ...item, unread: false };
    });
    return kept ? withCounts(data, items, now) : data;
  }

  /** A billing read is recipient/account scoped, never an inbox-item update. */
  markBillingRead = async (notice: BillingCreditNotification): Promise<void> => {
    if (!this.active || notice.read) return;
    const pending = this.billingReads.get(notice.id);
    if (pending) return pending;
    const client = this.client;
    if (!client.markBillingCreditNotificationRead)
      throw new Error("Billing notifications are unavailable.");
    const request = client
      .markBillingCreditNotificationRead(notice.id, { accountId: notice.accountId })
      .then((result) => {
        if (!result.ok) throw new Error("The notification could not be marked read.");
        if (!this.active) return;
        this.readBillingIds.add(notice.id);
        if (this.state.data) this.set({ data: this.withBillingState(this.state.data) });
      })
      .finally(() => this.billingReads.delete(notice.id));
    this.billingReads.set(notice.id, request);
    return request;
  };

  /**
   * Dismisses a row of repeated notices at once: they leave now, and the
   * server dismisses the latest with every earlier one of its kind and every
   * earlier one it resolved. A failure brings them back.
   */
  dismissBilling = async (notices: BillingCreditNotification[]): Promise<void> => {
    const latest = notices[0];
    if (!this.active || !latest) return;
    const client = this.client;
    if (!client.dismissBillingCreditNotification)
      throw new Error("Billing notifications are unavailable.");
    const shownBefore = this.state.data?.billingNotifications ?? [];
    const hidden = [
      ...notices,
      ...billingNoticesDismissedWith(latest, shownBefore).filter(
        (notice) => !notices.some((each) => each.id === notice.id),
      ),
    ];
    for (const notice of hidden) this.dismissedBillingIds.add(notice.id);
    if (this.state.data) this.set({ data: this.withBillingState(this.state.data) });
    try {
      const result = await client.dismissBillingCreditNotification(latest.id, {
        accountId: latest.accountId,
      });
      if (!result.ok) throw new Error("The notification could not be dismissed.");
    } catch (error) {
      for (const notice of hidden) this.dismissedBillingIds.delete(notice.id);
      if (this.active) {
        // Put them back now rather than wait on a refresh that may fail too.
        const data = this.state.data;
        if (data?.billingNotifications) {
          const shown = new Set(data.billingNotifications.map((notice) => notice.id));
          const restored = [
            ...data.billingNotifications,
            ...hidden.filter((notice) => !shown.has(notice.id)),
          ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
          this.set({ data: this.withBillingState({ ...data, billingNotifications: restored }) });
        }
        void this.refresh();
      }
      throw error;
    }
  };

  /** Apply a local change at once (an answered item leaves) before the server confirms. */
  patchItems(update: (items: InboxEntry[]) => InboxEntry[]) {
    const data = this.state.data;
    if (!this.active || !data) return;
    const items = update(data.items);
    const now = Date.now();
    const before = new Map(data.items.map((item) => [item.id, item]));
    for (const item of items) {
      const previous = before.get(item.id);
      if (previous?.unread && !item.unread) {
        this.locallySeen.set(item.id, { updatedAt: previous.updatedAt, at: now });
      }
    }
    this.set({ data: withCounts(data, items, now) });
  }
}

/** How long the inbox waits for the stack that was read with it. */
const CARDS_FIRST_MS = 3_000;

/** How long an item this app marked read stays read while the server catches up. */
const LOCAL_SEEN_MS = 60_000;

/** `data` with `items` and the counts over them. */
function withCounts(data: InboxView, items: InboxEntry[], now: number): InboxView {
  const awake = items.filter(
    (item) =>
      item.sessionId !== null &&
      (item.snoozedUntil === null || Date.parse(item.snoozedUntil) <= now),
  );
  return {
    ...data,
    items,
    needsYouCount: awake.filter((item) => isNeedsYouKind(item.kind)).length,
    unreadCount: awake.filter((item) => item.unread).length,
    // Kept current only where the server sent it (older servers don't).
    ...(data.attention ? { attention: inboxResponseAttention({ ...data, items }, now) } : {}),
  };
}

/** Only a person has a stack, and only a server that knows decision cards serves it. */
function cardsFor(
  context: Pick<AppContextValue, "client" | "accessContext">,
): DecisionCardsGate | null {
  const { accessContext, client } = context;
  if (!hasInbox(accessContext) || typeof client.listDecisionCards !== "function") return null;
  let storage: Storage | null = null;
  try {
    storage = localStorage;
  } catch {
    // Blocked storage: an unsent answer lives as long as the page.
  }
  return new DecisionCardsGate({ client, subjectId: accessContext.subjectId, storage });
}

const stores = new WeakMap<InboxClient, { identity: string; store: InboxStore }>();

export function inboxStoreFor(
  context: Pick<AppContextValue, "client" | "accessContext" | "accessKeyVersion" | "authSession">,
): InboxStore {
  const { client } = context;
  // The SDK client can outlive a cookie/key change; the viewer key includes
  // live grants so a demotion cannot keep showing the previous owner's billing
  // information.
  const identity = appViewerKey(context);
  let current = stores.get(client);
  if (!current || current.identity !== identity) {
    current?.store.retire();
    current = { identity, store: new InboxStore(client, cardsFor(context)) };
    stores.set(client, current);
  }
  return current.store;
}

/** The live stream hints each change to the person's inbox: read it again. */
function useInboxHints(store: InboxStore, enabled: boolean): void {
  const inboxRevision = useContext(OpenGeniContext)?.inboxRevision;
  useEffect(() => {
    if (!enabled || !store.takeHint(inboxRevision)) return;
    // The desktop app's Dock badge follows too.
    desktopBridge?.inboxChanged?.();
    if (document.visibilityState !== "hidden") store.invalidate();
  }, [enabled, inboxRevision, store]);
}

/** Leaving the page is the end of the time to undo; back online, waiting answers go out. */
function useCardAnswersGoOut({ cards }: InboxStore, enabled: boolean): void {
  useEffect(() => {
    if (!enabled || !cards) return;
    const flush = () => cards.store?.flush();
    const retry = () => cards.store?.retry();
    const leave = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", leave);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", leave);
    };
  }, [cards, enabled]);
}

/** How often the inbox and the cards are read where no page asks for it sooner. */
const POLL_MS = 30_000;

/** The inbox, polled while mounted. `pollMs` is shortened while the Inbox page is open. */
export function useInbox(
  options: {
    pollMs?: number | undefined;
    enabled?: boolean | undefined;
    workspaceId?: string | undefined;
  } = {},
) {
  const context = useAppContext();
  const { accessContext, workspaces } = context;
  const store = inboxStoreFor(context);
  const person = hasInbox(accessContext);
  const enabled = (options.enabled ?? true) && person;
  const pollMs = options.pollMs ?? POLL_MS;
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.snapshot,
    () => EMPTY,
  );
  useInboxHints(store, enabled);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void store.refresh();
    };
    if (document.visibilityState !== "hidden") void store.refreshUnlessRecent(MOUNT_READ_REUSE_MS);
    const timer = window.setInterval(refresh, pollMs);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, pollMs, store]);

  useCardAnswersGoOut(store, enabled);

  const refresh = useCallback(() => store.refresh(), [store]);
  const patchItems = useCallback(
    (update: (items: InboxEntry[]) => InboxEntry[]) => store.patchItems(update),
    [store],
  );
  const accountId = workspaces.find((workspace) => workspace.id === options.workspaceId)?.accountId;
  const billingAllowed = accountId && inboxBillingAccountIds(accessContext).includes(accountId);
  // The personal inbox remains cross-workspace. Billing is shown only for the
  // active organization, never inferred from a workspace viewer's grants. The
  // view changes only with the store's data, so readers can depend on it. Only
  // current notices show: each read (polls, focus) drops the ones that passed.
  const data = useMemo(
    () =>
      state.data
        ? {
            ...state.data,
            billingNotifications: billingAllowed
              ? currentBillingNotices(
                  state.data.billingNotifications?.filter(
                    (notice) => notice.accountId === accountId,
                  ) ?? [],
                )
              : [],
          }
        : null,
    [state.data, billingAllowed, accountId],
  );
  return {
    ...(person ? { ...state, data } : NO_INBOX),
    refresh,
    patchItems,
    markBillingRead: store.markBillingRead,
    dismissBilling: store.dismissBilling,
  };
}

const NO_STACK_SUBSCRIPTION = () => () => undefined;
const NO_STACK = () => null;

/**
 * The person's stack of decision cards, kept up to date while {@link useInbox}
 * is on screen. Null until its code is loaded, which happens where the person
 * has cards; a page that shows the stack passes `Store` and has it at once.
 */
export function useDecisionCards(Store?: DecisionStackStoreClass): {
  store: DecisionStackStore | null;
  stack: DecisionStackSnapshot | null;
} {
  const context = useAppContext();
  const inbox = inboxStoreFor(context);
  const { cards } = inbox;
  const person = hasInbox(context.accessContext);
  if (Store) cards?.open(Store);
  useEffect(() => {
    if (person) inbox.startCards();
  }, [inbox, person]);
  const stack = useSyncExternalStore<DecisionStackSnapshot | null>(
    cards?.subscribe ?? NO_STACK_SUBSCRIPTION,
    cards?.getSnapshot ?? NO_STACK,
    NO_STACK,
  );
  return { store: cards?.store ?? null, stack };
}

/**
 * The Inbox of the workspace the person is in: its stack shows that workspace's
 * cards, unless they chose to see all of them on this device. The Inbox page and
 * the sidebar's count both say it, so they always agree. `page` is the Inbox
 * itself: leaving it ends whatever else the person looked at for now.
 */
export function useInboxOfWorkspace(
  workspaceId: string,
  options: { page?: boolean } = {},
): {
  /** Look at one workspace's cards, or at all of them (null), from the page's own menu. */
  pick: (workspaceId: string | null) => void;
  /** Back to what the Inbox opens on. */
  open: () => void;
} {
  const { cards } = inboxStoreFor(useAppContext());
  const page = options.page === true;
  // Before the page's own effects: one of them may open a card from another workspace.
  useLayoutEffect(() => {
    if (!cards) return;
    cards.enter(workspaceId);
    return page ? () => cards.enter(workspaceId) : undefined;
  }, [cards, page, workspaceId]);
  return useMemo(
    () => ({
      pick: (picked) => cards?.pick(picked),
      open: () => cards?.enter(workspaceId),
    }),
    [cards, workspaceId],
  );
}

/**
 * The workspaces a person's Inbox may have something from, the one they are in
 * first: those with decision cards on, and those with `items` waiting or new.
 * More than one is what makes a choice between them worth showing.
 */
export function inboxWorkspaces(
  workspaceId: string,
  workspaces: AppContextValue["workspaces"],
  items: readonly Pick<InboxEntry, "workspaceId">[],
): string[] {
  const listed = new Set(items.map((item) => item.workspaceId));
  const others = workspaces.filter(
    ({ id, settings }) =>
      id !== workspaceId && (settings?.decisionCardsEnabled === true || listed.has(id)),
  );
  return [workspaceId, ...others.map(({ id }) => id)];
}

/**
 * {@link useDecisionCards}, kept up to date by whoever shows it: on a phone the
 * rail, and the inbox entry in it, is only there while it is open. Someone
 * without cards costs nothing more, and a stack another reader has just read
 * isn't read again. With `follow` off it is only {@link useDecisionCards}.
 */
export function useFollowedDecisionCards(follow = true): ReturnType<typeof useDecisionCards> {
  const store = inboxStoreFor(useAppContext());
  const cards = useDecisionCards();
  const enabled = follow && cards.stack?.enabled === true;
  useInboxHints(store, enabled);
  useCardAnswersGoOut(store, enabled);
  useEffect(() => {
    if (!enabled) return;
    const read = (maxAgeMs: number) => {
      if (document.visibilityState !== "hidden") store.readCardsUnlessRecent(maxAgeMs);
    };
    const back = () => read(MOUNT_READ_REUSE_MS);
    back();
    // Just under a poll, so that another reader's poll a moment ago serves here too.
    const timer = window.setInterval(() => read(POLL_MS - 1_000), POLL_MS);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [enabled, store]);
  return cards;
}

/**
 * How much of the person's stack is from this chat and the chats below it, and
 * whether all of `asked` (the chat's own questions or approvals) is. Told from
 * the stack the app holds already, so a chat asks for nothing to know it, and
 * is drawn again only when one of the two changes. Nothing without a chat.
 */
export function useCardsWaitingInChat(
  sessionId: string | null,
  asked: readonly string[],
): { count: number; covers: boolean } {
  const { cards } = inboxStoreFor(useAppContext());
  const subscribe = cards?.subscribe ?? NO_STACK_SUBSCRIPTION;
  const read = () => {
    const stack = sessionId === null ? null : cards?.getSnapshot();
    return stack?.enabled ? stack : null;
  };
  const count = useSyncExternalStore(
    subscribe,
    () => {
      const stack = read();
      return stack ? decisionCardsInChat(stack, sessionId!).length : 0;
    },
    () => 0,
  );
  const covers = useSyncExternalStore(
    subscribe,
    () => {
      const stack = read();
      return stack !== null && requestsAreCardsInChat(stack, sessionId!, asked);
    },
    () => false,
  );
  return { count, covers };
}

/** Questions, approvals and paused goals wait on the person; notes and replies don't. */
export function isNeedsYouKind(kind: InboxItem["kind"]): boolean {
  return kind === "question" || kind === "approval" || kind === "goal_paused";
}

/**
 * The chat an item came from. Questions, approvals, paused goals and replies
 * always have one; only a notice about something other than a chat (such as a
 * subscription account that needs signing in again) has none.
 */
export function inboxItemSessionId(item: Pick<InboxEntry, "sessionId" | "kind">): string {
  if (item.sessionId === null) throw new Error(`This ${item.kind} isn't about a chat`);
  return item.sessionId;
}

/**
 * A notice's link as a path in this app when it points here (a path, or an
 * address on this origin), so opening it stays in the app; null for a link
 * elsewhere, which opens in a new tab.
 */
export function inboxLinkAppPath(url: string, origin: string): string | null {
  if (/^\/(?![/\\])/u.test(url)) return url;
  try {
    const parsed = new URL(url);
    return parsed.origin === origin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : null;
  } catch {
    return null;
  }
}

/** An inbox without what is a card in the person's stack, in every workspace. */
export function inboxBesideCards<Data extends InboxView | ListInboxResponse>(
  data: Data,
  stack: Pick<DecisionStackSnapshot, "enabled" | "requestIds"> | null,
): Data {
  const items = entriesBesideCards<InboxEntry>(data.items, stack);
  return items === data.items ? data : { ...data, items: [...items] };
}

/** The part of an inbox that is from the workspace the person's stack shows. */
export function inboxInScope<Data extends InboxView | ListInboxResponse>(
  data: Data,
  stack: Pick<DecisionStackSnapshot, "enabled" | "here"> | null,
): Data {
  const items = entriesInScope<InboxEntry>(data.items, stack);
  return items === data.items ? data : { ...data, items: [...items] };
}

/**
 * The rail's Inbox badge, over the listed items and notices (the API's
 * `attention`) plus the billing notices this view shows (the active
 * organization's). A row of repeated billing notices is one.
 *
 * - `count`, the number: what waits on the person (`inboxBadgeCount`) and the
 *   billing rows that need them (see billingGroupNeedsYou), read or not, so
 *   opening the Inbox never lowers it.
 * - `updates`: unread notes, replies and notices, and unread billing rows that
 *   don't need the person. They show as a dot, never as a number.
 *
 * - Decision cards that wait on the person count like any other question. With
 *   them, all of it is about what the Inbox shows: one workspace, or every one.
 *   Something in another that can't wait is a dot here.
 *
 * API chat counts keep their historical meaning.
 */
export function inboxRailBadge(
  data: InboxView | ListInboxResponse | null,
  billingNeedsYou: (group: BillingNoticeGroup) => boolean = (group) => group.blocking,
  stack: DecisionStackSnapshot | null = null,
): { count: number; updates: number } {
  const cards = stack?.enabled ? stack.here : { needsYou: 0, pressing: [] };
  if (!data) return { count: cards.needsYou, updates: cards.pressing.length };
  const beside = inboxBesideCards(data, stack);
  const here = inboxInScope(beside, stack);
  const attention = inboxResponseAttention(here);
  let count = inboxBadgeCount(attention) + cards.needsYou;
  let updates = attention.updates + cards.pressing.length;
  if (here !== beside && inboxUrgentNote(beside.items) && !inboxUrgentNote(here.items)) {
    updates += 1;
  }
  for (const group of groupBillingNotices(data.billingNotifications ?? [])) {
    if (billingNeedsYou(group)) count += 1;
    else if (group.unread) updates += 1;
  }
  return { count, updates };
}

/** Whether something in any workspace waits on the person, wherever the Inbox looks. */
export function inboxNeedsYouAnywhere(
  data: InboxView | ListInboxResponse | null,
  stack: DecisionStackSnapshot | null,
): boolean {
  if (decisionCardsNeedingYou(stack) > 0) return true;
  return (
    data !== null && inboxBadgeCount(inboxResponseAttention(inboxBesideCards(data, stack))) > 0
  );
}

/**
 * Looking at a session reads its replies and agent notes in the inbox (they
 * stay until cleared): on opening it and on leaving it, so a reply that
 * arrived while it was open is read too. Needs-you items are untouched.
 */
export function useReadSessionInbox(sessionId: string) {
  const context = useAppContext();
  const personal = hasInbox(context.accessContext);
  const client = context.client;
  const store = inboxStoreFor(context);
  useEffect(() => {
    if (!personal) return;
    // Opening the chat reads through the rail's store (joining its read in
    // flight, or taking the read of a page loaded at this chat), so a deep
    // link's rail read and this one are one request; leaving always reads anew.
    const read = async (opening: boolean) => {
      const current = opening ? await store.openingItems(sessionId) : null;
      if (current === "failed") return;
      const listed: readonly InboxEntry[] | undefined =
        current ?? (await client.listInbox().catch(() => null))?.items;
      const unread = (listed ?? []).filter(
        (item) =>
          item.sessionId === sessionId &&
          item.unread &&
          (item.kind === "reply" || item.kind === "notification"),
      );
      if (unread.length === 0) return;
      await Promise.all(
        unread.map((item) =>
          client.updateInboxItem(item.id, { seen: true }).catch(() => undefined),
        ),
      );
      store.patchItems((items) =>
        items.map((item) =>
          unread.some((each) => each.id === item.id) ? { ...item, unread: false } : item,
        ),
      );
    };
    void read(true);
    return () => void read(false);
  }, [client, personal, sessionId, store]);
}

/**
 * "schedule" when the session is one run of a schedule that starts a new
 * session per run: the mute then covers every run of that schedule.
 */
export type SessionRepliesMuteScope = "session" | "schedule";

export type SessionRepliesMute = {
  muted: boolean;
  busy: boolean;
  toggle: () => void;
  scope?: SessionRepliesMuteScope | undefined;
};

/** The session menu's mute action, naming the schedule when it covers one. */
export function repliesMuteLabel(mute: Pick<SessionRepliesMute, "muted" | "scope">): string {
  if (mute.scope === "schedule") {
    return mute.muted ? "Unmute this automation's replies" : "Mute this automation's replies";
  }
  return mute.muted ? "Unmute replies" : "Mute replies";
}

/**
 * The signed-in person's mute on a top-level session's replies. Null when it
 * does not apply (a sub-agent, no inbox) or the server cannot say, so the
 * menu offers it only where it works.
 */
export function useSessionRepliesMute(session: {
  workspaceId: string;
  id: string;
  parentSessionId: string | null;
}): SessionRepliesMute | null {
  const context = useAppContext();
  const client = context.client;
  const store = inboxStoreFor(context);
  const applies = hasInbox(context.accessContext) && session.parentSessionId === null;
  const [muted, setMuted] = useState<boolean | null>(null);
  const [scope, setScope] = useState<SessionRepliesMuteScope>("session");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setMuted(null);
    setScope("session");
    if (!applies) return;
    let current = true;
    client
      .getSessionInboxMute(session.workspaceId, session.id)
      .then((value) => {
        if (!current) return;
        setMuted(value.repliesMuted);
        setScope(value.scope ?? "session");
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [applies, client, session.id, session.workspaceId]);
  const toggle = useCallback(() => {
    if (muted === null || busy) return;
    const next = !muted;
    setBusy(true);
    client
      .setSessionInboxMute(session.workspaceId, session.id, { repliesMuted: next })
      .then((value) => {
        setMuted(value.repliesMuted);
        const nextScope = value.scope ?? "session";
        setScope(nextScope);
        void store.refresh();
        const subject = nextScope === "schedule" ? "Replies from this automation" : "Replies";
        toast.success(
          value.repliesMuted
            ? `${subject} muted. Notifications and questions still reach you.`
            : `${subject} unmuted.`,
        );
      })
      .catch((error: unknown) => {
        const what = scope === "schedule" ? "this automation's replies" : "replies";
        toast.error(next ? `Couldn't mute ${what}.` : `Couldn't unmute ${what}.`, {
          description: userErrorText(error),
        });
      })
      .finally(() => setBusy(false));
  }, [busy, client, muted, scope, session.id, session.workspaceId, store]);
  return applies && muted !== null ? { muted, busy, toggle, scope } : null;
}
