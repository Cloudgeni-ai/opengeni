// Whether the person has decision cards, asked before the stack's code is
// loaded: every chat has this, and most people's chats need nothing more.
import { OpenGeniApiError } from "@opengeni/sdk";

import {
  DECISION_CARDS_OFF_RECHECK_MS,
  DECISION_CARDS_UNSENT_PREFIX,
  rememberAllWorkspaces,
  rememberDecisionCards,
  rememberedAllWorkspaces,
  rememberedDecisionCards,
} from "../../decision-cards-enabled";
import type {
  DecisionStackOptions,
  DecisionStackSnapshot,
  DecisionStackStore,
} from "../../decision-cards-model";

export type DecisionStackStoreClass = new (options: DecisionStackOptions) => DecisionStackStore;

const loadStack = async (): Promise<DecisionStackStoreClass> =>
  (await import("../../decision-cards-model")).DecisionStackStore;

export class DecisionCardsGate {
  /** The stack, once the person is known to have cards or a page shows it. */
  store: DecisionStackStore | null = null;
  private started = false;
  private stopped = false;
  private askedAt: number | null = null;
  private asking: Promise<void> | null = null;
  /** Something changed while it was being asked, so that answer may be from before. */
  private askAgain = false;
  private listeners = new Set<() => void>();
  /** The workspace the person is in; null while no page has said. */
  private workspaceId: string | null = null;
  /** They chose every workspace. Kept on the device, and here where that can't be done. */
  private all: boolean | null = null;

  constructor(
    private readonly options: DecisionStackOptions,
    private readonly load: () => Promise<DecisionStackStoreClass> = loadStack,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DecisionStackSnapshot | null => this.store?.getSnapshot() ?? null;

  /** Whether cards are on, as far as this device knows. */
  get enabled(): boolean {
    return (this.store ? this.store.getSnapshot().enabled : this.remembered()) === true;
  }

  /** The stack exists but was never read, as when a page that brought its code opened it. */
  get unread(): boolean {
    return this.store !== null && !this.started;
  }

  /** The stack, for a page that has its code already. Read it with {@link read}. */
  open(Store: DecisionStackStoreClass): DecisionStackStore {
    if (!this.store) {
      this.store = new Store(this.options);
      this.store.settleIn(this.home());
      this.store.subscribe(() => {
        for (const listener of [...this.listeners]) listener();
      });
    }
    return this.store;
  }

  /**
   * The person is in this workspace: its cards are the ones they see, unless
   * they chose all of them. Said again without them having moved, it changes
   * nothing, so what they look at for now stays.
   */
  enter = (workspaceId: string): void => {
    if (this.workspaceId === workspaceId) return;
    this.workspaceId = workspaceId;
    this.back();
  };

  /** Whatever else they looked at for now ends. */
  back = (): void => this.store?.settleIn(this.home());

  /**
   * They picked a workspace, or all of them (null). All of them is kept until
   * they pick the workspace they are in; any other is only for now.
   */
  pick = (workspaceId: string | null): void => {
    if (workspaceId !== null && workspaceId !== this.workspaceId) {
      return this.store?.only(workspaceId);
    }
    this.all = workspaceId === null;
    rememberAllWorkspaces(this.options.storage, this.options.subjectId, this.all);
    this.back();
  };

  private home(): string | null {
    this.all ??= rememberedAllWorkspaces(this.options.storage, this.options.subjectId);
    return this.all ? null : this.workspaceId;
  }

  /** Read the cards; `hinted` when something says they may have changed. */
  read(hinted: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.store) {
      if (this.started) return hinted ? this.store.refresh() : this.store.poll();
      this.started = true;
      return this.store.start();
    }
    if (this.asking) {
      this.askAgain ||= hinted;
      return this.asking;
    }
    if (!this.wanted()) {
      const age = this.askedAt === null ? Number.POSITIVE_INFINITY : Date.now() - this.askedAt;
      if (!hinted && age < DECISION_CARDS_OFF_RECHECK_MS) return Promise.resolve();
    }
    this.askAgain = false;
    this.asking = this.ask().finally(() => {
      this.asking = null;
      return this.askAgain && !this.store ? this.read(true) : undefined;
    });
    return this.asking;
  }

  stop(): void {
    this.stopped = true;
    this.store?.stop();
  }

  private async ask(): Promise<void> {
    if (!this.wanted() && !(await this.askServer())) return;
    const Store = await this.load().catch(() => null);
    // Without its code the next read tries again.
    if (!Store || this.stopped) return;
    this.open(Store);
    return this.read(true);
  }

  private async askServer(): Promise<boolean> {
    const { client, storage, subjectId } = this.options;
    this.askedAt = Date.now();
    let enabled = false;
    try {
      enabled = (await client.listDecisionCards({ requests: true })).enabled === true;
    } catch (error) {
      // A server from before decision cards has none; anything else may pass.
      if (!(error instanceof OpenGeniApiError && error.status === 404)) {
        this.askedAt = null;
        return false;
      }
    }
    rememberDecisionCards(storage, subjectId, enabled);
    return enabled;
  }

  private remembered(): boolean | null {
    return rememberedDecisionCards(this.options.storage, this.options.subjectId);
  }

  /** Cards were on, or an answer given here still has to go out. */
  private wanted(): boolean {
    if (this.remembered()) return true;
    const { storage, subjectId } = this.options;
    try {
      return Boolean(storage?.getItem(`${DECISION_CARDS_UNSENT_PREFIX}${subjectId}`));
    } catch {
      return false;
    }
  }
}
