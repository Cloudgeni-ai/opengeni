import { Notification, powerMonitor } from "electron";
import type {
  DecisionCard,
  InboxEntry,
  ListDecisionCardsResponse,
  OpenGeniClient,
} from "@opengeni/sdk";
import { inboxBadgeCount, inboxResponseAttention } from "@opengeni/sdk/inbox-attention";
import { approvableUnseen } from "@opengeni/sdk/tool-review-reach";

import { cardBanner, cardsBadgeCount, diffCards, type CardsSeen } from "./card-model";
import { actOnInboxItem } from "./inbox-actions";
import { bannerText, diffInbox, notificationPlan, type InboxAction } from "./inbox-model";
import { within } from "./within";

const POLL_MS = 30_000;
/** A read that takes longer is given up, so the next poll reads again. */
const READ_TIMEOUT_MS = 30_000;
/** An approval is announced without Approve when its details take longer. */
const REVIEW_TIMEOUT_MS = 5_000;
/** Where nobody has decision cards on, how often the timer asks again. */
const CARDS_OFF_RECHECK_MS = 5 * 60_000;

export interface InboxNotifierDeps {
  /** Signed-in accounts, with a label when there are several. */
  accounts(): Array<{ id: string; label: string | null }>;
  client(accountId: string): Promise<OpenGeniClient | null>;
  /** Show the item's session (or the inbox) in the window. */
  open(accountId: string, item: InboxEntry): void;
  /** Show a decision card in the window. */
  openCard(accountId: string, card: DecisionCard): void;
  /** The account's credential was rejected. */
  unauthorized(accountId: string): void;
  /** What waits on the person across accounts. */
  setBadge(count: number): void;
  readTimeoutMs?: number;
}

interface AccountInbox {
  seen: Map<string, string> | null;
  /** What waits on the person: the shared needs-you count, without updates. */
  badge: number;
  banners: Map<string, Notification>;
  /** The person's decision cards, beside the inbox's own items. */
  cards: {
    seen: CardsSeen | null;
    badge: number;
    /** When to ask again while cards are off for everyone here. */
    recheckAt: number;
  };
}

const emptyInbox = (): AccountInbox => ({
  seen: null,
  badge: 0,
  banners: new Map(),
  cards: { seen: null, badge: 0, recheckAt: 0 },
});

/** Cards and inbox items share the banners, so a card's id is marked as one. */
const cardBannerKey = (cardId: string): string => `card:${cardId}`;

function showBanner(state: AccountInbox, key: string, banner: Notification): void {
  banner.on("close", () => {
    if (state.banners.get(key) === banner) state.banners.delete(key);
  });
  state.banners.set(key, banner);
  banner.show();
}

function closeBanner(state: AccountInbox, key: string): void {
  state.banners.get(key)?.close();
  state.banners.delete(key);
}

/**
 * Keeps the person's inbox on the desktop while the app runs, window or not:
 * new questions, approvals, paused goals and agent notes become native
 * notifications with their one-tap answers, a decision that lands on top of
 * the person's stack is announced, answered or withdrawn ones leave
 * Notification Center, and the Dock or taskbar badge counts what waits on them.
 */
export class InboxNotifier {
  private readonly inboxes = new Map<string, AccountInbox>();
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private pollAgain = false;
  /** Whether the next read must ask for cards even where they were off. */
  private cardsChanged = true;

  constructor(private readonly deps: InboxNotifierDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.read(false), POLL_MS);
    powerMonitor.on("resume", () => void this.poll());
    powerMonitor.on("unlock-screen", () => void this.poll());
    void this.poll();
  }

  /** Read every account now, e.g. after sign-in, focus or an inbox change. */
  poll(): Promise<void> {
    return this.read(true);
  }

  private read(changed: boolean): Promise<void> {
    if (changed) this.cardsChanged = true;
    if (this.polling) {
      // The read under way may have started before this change: read once more after it.
      this.pollAgain = true;
      return this.polling;
    }
    this.polling = (async () => {
      try {
        do {
          this.pollAgain = false;
          const cardsChanged = this.cardsChanged;
          this.cardsChanged = false;
          await this.readAll(cardsChanged);
        } while (this.pollAgain);
      } finally {
        this.polling = null;
      }
    })();
    return this.polling;
  }

  forget(accountId: string): void {
    const inbox = this.inboxes.get(accountId);
    for (const banner of inbox?.banners.values() ?? []) banner.close();
    this.inboxes.delete(accountId);
    this.updateBadge();
  }

  private async readAll(cardsChanged: boolean): Promise<void> {
    const accounts = this.deps.accounts();
    for (const id of [...this.inboxes.keys()]) {
      if (!accounts.some((account) => account.id === id)) this.forget(id);
    }
    await Promise.all(accounts.map((account) => this.readAccount(account, cardsChanged)));
    this.updateBadge();
  }

  private async readAccount(
    account: { id: string; label: string | null },
    cardsChanged: boolean,
  ): Promise<void> {
    const timeoutMs = this.deps.readTimeoutMs ?? READ_TIMEOUT_MS;
    let client: OpenGeniClient | null = null;
    let inbox: Awaited<ReturnType<OpenGeniClient["listInbox"]>>;
    let stack: ListDecisionCardsResponse | null;
    try {
      client = await this.deps.client(account.id);
      if (!client) return;
      const recheckAt = this.inboxes.get(account.id)?.cards.recheckAt ?? 0;
      [inbox, stack] = await Promise.all([
        within(timeoutMs, client.listInbox()),
        // A failed read of the cards keeps what was known.
        cardsChanged || Date.now() >= recheckAt
          ? within(timeoutMs, this.listCards(client)).catch(() => null)
          : null,
      ]);
    } catch (caught) {
      if ((caught as { status?: number }).status !== 401) return;
      // Signed out, or signed in again, while the read was under way: not this credential.
      const current = await this.deps.client(account.id).catch(() => null);
      if (current && current === client) this.deps.unauthorized(account.id);
      return;
    }
    // Signed out while the read was under way: nothing of it comes back.
    if (!this.deps.accounts().some((each) => each.id === account.id)) return;
    const state = this.inboxes.get(account.id) ?? emptyInbox();
    this.inboxes.set(account.id, state);
    const now = Date.now();
    const diff = diffInbox(state.seen, inbox, now);
    state.seen = diff.seen;
    // What needs the person, counted with the shared rule (connection cards
    // included); unread updates never add to the Dock's number.
    state.badge = inboxBadgeCount(inboxResponseAttention(inbox));
    for (const id of diff.retract) closeBanner(state, id);
    const cardsDiff = stack ? diffCards(state.cards.seen, stack, now) : null;
    if (stack && cardsDiff) {
      state.cards = {
        seen: cardsDiff.seen,
        badge: cardsBadgeCount(stack),
        recheckAt: stack.enabled ? 0 : now + CARDS_OFF_RECHECK_MS,
      };
      for (const id of cardsDiff.retract) closeBanner(state, cardBannerKey(id));
    }
    if (!Notification.isSupported()) return;
    for (const item of diff.announce) {
      if (item.kind === "approval" && !item.serverQuestion && item.sessionId !== null)
        void this.announceApproval(client, account, item, state);
      else this.announce(account.id, account.label, item, state);
    }
    for (const card of cardsDiff?.announce ?? []) this.announceCard(account, card, state);
  }

  /** An approval says whether it can be approved here only once its details are read. */
  private async announceApproval(
    client: OpenGeniClient,
    account: { id: string; label: string | null },
    item: InboxEntry & { sessionId: string },
    state: AccountInbox,
  ): Promise<void> {
    const approvable = await within(
      Math.min(this.deps.readTimeoutMs ?? REVIEW_TIMEOUT_MS, REVIEW_TIMEOUT_MS),
      client.getToolActionReview(item.workspaceId, item.sessionId, item.sourceKey),
    ).then(approvableUnseen, () => false);
    // Decided, changed or signed out meanwhile: another read announces what is left.
    if (this.inboxes.get(account.id) !== state || state.seen?.get(item.id) !== item.updatedAt)
      return;
    this.announce(account.id, account.label, item, state, approvable);
  }

  private async listCards(client: OpenGeniClient): Promise<ListDecisionCardsResponse> {
    try {
      return await client.listDecisionCards();
    } catch (caught) {
      // A server from before decision cards has none.
      if ((caught as { status?: number }).status === 404) return { enabled: false, cards: [] };
      throw caught;
    }
  }

  private announceCard(
    account: { id: string; label: string | null },
    card: DecisionCard,
    state: AccountInbox,
  ): void {
    const text = cardBanner(card, account.label);
    const key = cardBannerKey(card.id);
    closeBanner(state, key);
    // No answer buttons: a decision is made with its whole text in view.
    const banner = new Notification({
      title: text.title,
      ...bannerText(text, process.platform),
      urgency: "normal",
    });
    banner.on("click", () => this.deps.openCard(account.id, card));
    showBanner(state, key, banner);
  }

  private announce(
    accountId: string,
    label: string | null,
    item: InboxEntry,
    state: AccountInbox,
    approvable = false,
  ): void {
    const plan = notificationPlan(item, label, { approvable });
    closeBanner(state, item.id);
    const banner = new Notification({
      title: plan.title,
      ...bannerText(plan, process.platform),
      actions: plan.buttons.map((button) => ({ type: "button" as const, text: button.label })),
      hasReply: plan.reply,
      replyPlaceholder: "Your answer",
      urgency: item.urgency === "time_sensitive" ? "critical" : "normal",
    });
    const act = (action: InboxAction) => void this.act(accountId, item, action);
    banner.on("click", () => this.deps.open(accountId, item));
    banner.on("action", (_event, index) => {
      const button = plan.buttons[index];
      if (button) act(button.action);
    });
    banner.on("reply", (_event, text) => act({ kind: "reply", text }));
    showBanner(state, item.id, banner);
  }

  private async act(accountId: string, item: InboxEntry, action: InboxAction): Promise<void> {
    let handled = false;
    try {
      const client = await this.deps.client(accountId);
      handled = client ? await actOnInboxItem(client, item, action) : false;
    } catch {
      handled = false;
    }
    if (!handled) this.deps.open(accountId, item);
    void this.poll();
  }

  private updateBadge(): void {
    let count = 0;
    for (const inbox of this.inboxes.values()) count += inbox.badge + inbox.cards.badge;
    this.deps.setBadge(count);
  }
}
