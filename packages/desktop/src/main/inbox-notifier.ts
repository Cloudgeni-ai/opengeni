import { Notification, powerMonitor } from "electron";
import type { InboxEntry, OpenGeniClient } from "@opengeni/sdk";
import { inboxBadgeCount, inboxResponseAttention } from "@opengeni/sdk/inbox-attention";
import { approvableUnseen } from "@opengeni/sdk/tool-review-reach";

import { actOnInboxItem } from "./inbox-actions";
import { bannerText, diffInbox, notificationPlan, type InboxAction } from "./inbox-model";
import { within } from "./within";

const POLL_MS = 30_000;
/** A read that takes longer is given up, so the next poll reads again. */
const READ_TIMEOUT_MS = 30_000;
/** An approval is announced without Approve when its details take longer. */
const REVIEW_TIMEOUT_MS = 5_000;

export interface InboxNotifierDeps {
  /** Signed-in accounts, with a label when there are several. */
  accounts(): Array<{ id: string; label: string | null }>;
  client(accountId: string): Promise<OpenGeniClient | null>;
  /** Show the item's session (or the inbox) in the window. */
  open(accountId: string, item: InboxEntry): void;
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
}

/**
 * Keeps the person's inbox on the desktop while the app runs, window or not:
 * new questions, approvals, paused goals and agent notes become native
 * notifications with their one-tap answers, answered or withdrawn ones leave
 * Notification Center, and the Dock or taskbar badge counts what waits on them.
 */
export class InboxNotifier {
  private readonly inboxes = new Map<string, AccountInbox>();
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> | null = null;
  private pollAgain = false;

  constructor(private readonly deps: InboxNotifierDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.poll(), POLL_MS);
    powerMonitor.on("resume", () => void this.poll());
    powerMonitor.on("unlock-screen", () => void this.poll());
    void this.poll();
  }

  /** Read every account now, e.g. after sign-in, focus or an inbox change. */
  poll(): Promise<void> {
    if (this.polling) {
      // The read under way may have started before this change: read once more after it.
      this.pollAgain = true;
      return this.polling;
    }
    this.polling = (async () => {
      try {
        do {
          this.pollAgain = false;
          await this.readAll();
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

  private async readAll(): Promise<void> {
    const accounts = this.deps.accounts();
    for (const id of [...this.inboxes.keys()]) {
      if (!accounts.some((account) => account.id === id)) this.forget(id);
    }
    await Promise.all(accounts.map((account) => this.read(account.id, account.label)));
    this.updateBadge();
  }

  private async read(accountId: string, label: string | null): Promise<void> {
    let client: OpenGeniClient | null = null;
    let inbox: Awaited<ReturnType<OpenGeniClient["listInbox"]>>;
    try {
      client = await this.deps.client(accountId);
      if (!client) return;
      inbox = await within(this.deps.readTimeoutMs ?? READ_TIMEOUT_MS, client.listInbox());
    } catch (caught) {
      if ((caught as { status?: number }).status !== 401) return;
      // Signed out, or signed in again, while the read was under way: not this credential.
      const current = await this.deps.client(accountId).catch(() => null);
      if (current && current === client) this.deps.unauthorized(accountId);
      return;
    }
    // Signed out while the read was under way: nothing of it comes back.
    if (!this.deps.accounts().some((account) => account.id === accountId)) return;
    const state = this.inboxes.get(accountId) ?? { seen: null, badge: 0, banners: new Map() };
    this.inboxes.set(accountId, state);
    const diff = diffInbox(state.seen, inbox, Date.now());
    state.seen = diff.seen;
    // What needs the person, counted with the shared rule (connection cards
    // included); unread updates never add to the Dock's number.
    state.badge = inboxBadgeCount(inboxResponseAttention(inbox));
    for (const id of diff.retract) {
      state.banners.get(id)?.close();
      state.banners.delete(id);
    }
    if (!Notification.isSupported()) return;
    for (const item of diff.announce) {
      if (item.kind === "approval" && !item.serverQuestion && item.sessionId !== null)
        void this.announceApproval(client, accountId, label, item, state);
      else this.announce(accountId, label, item, state);
    }
  }

  /** An approval says whether it can be approved here only once its details are read. */
  private async announceApproval(
    client: OpenGeniClient,
    accountId: string,
    label: string | null,
    item: InboxEntry & { sessionId: string },
    state: AccountInbox,
  ): Promise<void> {
    const approvable = await within(
      Math.min(this.deps.readTimeoutMs ?? REVIEW_TIMEOUT_MS, REVIEW_TIMEOUT_MS),
      client.getToolActionReview(item.workspaceId, item.sessionId, item.sourceKey),
    ).then(approvableUnseen, () => false);
    // Decided, changed or signed out meanwhile: another read announces what is left.
    if (this.inboxes.get(accountId) !== state || state.seen?.get(item.id) !== item.updatedAt)
      return;
    this.announce(accountId, label, item, state, approvable);
  }

  private announce(
    accountId: string,
    label: string | null,
    item: InboxEntry,
    state: AccountInbox,
    approvable = false,
  ): void {
    const plan = notificationPlan(item, label, { approvable });
    state.banners.get(item.id)?.close();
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
    banner.on("close", () => {
      if (state.banners.get(item.id) === banner) state.banners.delete(item.id);
    });
    state.banners.set(item.id, banner);
    banner.show();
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
    for (const inbox of this.inboxes.values()) count += inbox.badge;
    this.deps.setBadge(count);
  }
}
