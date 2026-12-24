// The person's stack of decision cards in the web and desktop apps, loaded
// when there is something in it: every chat shows the Inbox entry, and most
// people have no cards, so the stack's code never holds a chat up.
import { OpenGeniApiError, type ListDecisionCardsResponse } from "@opengeni/sdk";

import {
  DECISION_CARDS_DRAFTS_PREFIX,
  DECISION_CARDS_OFF_RECHECK_MS,
  DECISION_CARDS_UNSENT_PREFIX,
  decisionCardsRemembered,
} from "../../decision-cards-known";
import type {
  DecisionStackOptions,
  DecisionStackSnapshot,
  DecisionStackStore,
} from "../../decision-cards-model";

export type InboxCards = {
  /** The stack; null for someone without cards, and until its code is here. */
  store: DecisionStackStore | null;
  stack: DecisionStackSnapshot | null;
  /** This device knows of cards, and they are still on their way. */
  coming: boolean;
};

export const NO_INBOX_CARDS: InboxCards = { store: null, stack: null, coming: false };

export class InboxCardsLoader {
  private view: InboxCards;
  private listeners = new Set<() => void>();
  private loading: Promise<void> | null = null;
  /** Something changed while the server was being asked, which may predate it. */
  private changedMeanwhile = false;
  /** When the server last said that there are no cards (epoch ms). */
  private offAt: number | null = null;
  private stopped = false;

  constructor(private readonly options: DecisionStackOptions) {
    const { storage, subjectId } = options;
    this.view = {
      ...NO_INBOX_CARDS,
      coming: decisionCardsRemembered(storage, subjectId) === true,
    };
  }

  getSnapshot = (): InboxCards => this.view;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private show(view: InboxCards): void {
    this.view = view;
    for (const listener of [...this.listeners]) listener();
  }

  /** Read the cards; `hinted` when something says they changed, not at a routine moment. */
  read = async (hinted: boolean): Promise<void> => {
    if (this.stopped) return;
    const { store } = this.view;
    if (store) return await (hinted ? store.refresh() : store.poll());
    if (this.loading) {
      this.changedMeanwhile ||= hinted;
      return await this.loading;
    }
    if (!hinted && this.offAt !== null) {
      if (Date.now() - this.offAt < DECISION_CARDS_OFF_RECHECK_MS) return;
    }
    this.changedMeanwhile = false;
    this.loading = this.load().finally(() => {
      this.loading = null;
      return this.changedMeanwhile ? this.read(true) : undefined;
    });
    return await this.loading;
  };

  private async load(): Promise<void> {
    try {
      const list = this.keptHere() ? undefined : await this.ask();
      if (list?.enabled === false) return;
      const { DecisionStackStore: Stack } = await import("../../decision-cards-model");
      // Signed out, or signed in anew, while it loaded.
      if (this.stopped) return;
      const first = this.changedMeanwhile ? undefined : list;
      const store = new Stack({ ...this.options, first });
      const follow = () => this.show({ store, stack: store.getSnapshot(), coming: false });
      store.subscribe(follow);
      this.changedMeanwhile = false;
      follow();
      void store.start();
    } catch {
      // The next read tries again; until then the Inbox shows what it has.
      if (this.view.coming) this.show(NO_INBOX_CARDS);
    }
  }

  /** Whether this device has cards from last time, or answers and words that were never sent. */
  private keptHere(): boolean {
    const { storage, subjectId } = this.options;
    if (decisionCardsRemembered(storage, subjectId) === true) return true;
    try {
      return [DECISION_CARDS_UNSENT_PREFIX, DECISION_CARDS_DRAFTS_PREFIX].some(
        (prefix) => (storage?.getItem(`${prefix}${subjectId}`) ?? null) !== null,
      );
    } catch {
      return false;
    }
  }

  private async ask(): Promise<ListDecisionCardsResponse> {
    let list: ListDecisionCardsResponse = { enabled: false, cards: [] };
    try {
      const answer = await this.options.client.listDecisionCards();
      if (answer.enabled === true) list = answer;
    } catch (error) {
      // A server from before decision cards has none.
      if (!(error instanceof OpenGeniApiError && error.status === 404)) throw error;
    }
    this.offAt = list.enabled ? null : Date.now();
    return list;
  }

  stop = (): void => {
    this.stopped = true;
    this.view.store?.stop();
  };
}
