/**
 * Orders one attempt's event appends without making startup wait on progress
 * receipts.
 *
 * Startup writes several progress receipts ("preparing tools", "tools ready",
 * "preparing the model request") that nothing reads back before the first
 * model request. Each is a full fenced append, so awaiting them one by one put
 * a database round trip per receipt on the path to the first request. A
 * background receipt starts at once, after every append already issued; every
 * awaited append and the settlement start only after the background receipts
 * issued before them. The event log therefore keeps the order the work
 * produced it in, and the model-request audit still commits after, or with,
 * every receipt that precedes it.
 *
 * Awaited appends keep their existing concurrency with each other; only the
 * background receipts are ordered against them.
 *
 * A background receipt's failure does not fail the turn, like the existing
 * sandbox startup receipts: a fenced attempt is still refused by its next
 * awaited append (the model-request audit at the latest), because fencing is
 * durable and every append checks it.
 */
import type { TurnBackgroundEventPublisher, TurnEventPublisher } from "./model-usage/events";

export type TurnEventLane = {
  /** Runs an awaited append after the background receipts issued before it. */
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Starts a receipt after every append issued so far; nothing waits on it. */
  runInBackground(work: () => Promise<unknown>): void;
  /** Settles once every background receipt issued so far has finished, never
   * rejecting. Awaited appends are their callers' to wait for. */
  backgroundSettled(): Promise<void>;
};

export function createTurnEventLane(): TurnEventLane {
  // Last background receipt; awaited appends start after it.
  let background: Promise<void> = Promise.resolve();
  // Awaited appends in flight; the next background receipt starts after them.
  const inFlight = new Set<Promise<void>>();
  const quiet = (promise: Promise<unknown>): Promise<void> =>
    promise.then(
      () => undefined,
      () => undefined,
    );
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      const result = background.then(work);
      const settled = quiet(result);
      inFlight.add(settled);
      void settled.then(() => inFlight.delete(settled));
      return result;
    },
    runInBackground(work: () => Promise<unknown>): void {
      const before = Promise.all([background, ...inFlight]);
      background = quiet(before.then(work));
    },
    async backgroundSettled(): Promise<void> {
      // A receipt issued while waiting is included by waiting again.
      for (let last = background; ; last = background) {
        await last;
        if (last === background) return;
      }
    },
  };
}

/**
 * How long a startup receipt waits for others to share its append. The person
 * sees the same steps, at most this much later; a quick startup, which writes
 * about five receipts, writes them all with its model request audit.
 */
export const STARTUP_RECEIPT_HOLD_MS = 200;

type MeasureDelivery = <T>(work: () => Promise<T>) => Promise<T>;

/** Receipts that have not been appended yet. They leave together. */
type PendingReceipts = {
  events: Parameters<TurnEventPublisher>[0];
  measures: MeasureDelivery[];
  /** Lets their own append start. Does nothing once it has. */
  release(): void;
};

/**
 * Receipts share transactions: an append is a full fenced transaction, however
 * few events it writes. Receipts queued behind an earlier append leave together,
 * and an awaited append takes the ones before it along. An idle lane appends an
 * observation at once; only startup receipts wait for company, for at most
 * {@link STARTUP_RECEIPT_HOLD_MS} and never longer than until something waits
 * for them.
 */
export function createTurnEventPublisher(append: TurnEventPublisher): {
  publish: TurnEventPublisher;
  publishInBackground: TurnBackgroundEventPublisher;
  backgroundSettled: () => Promise<void>;
  run: TurnEventLane["run"];
} {
  const lane = createTurnEventLane();
  let pending: PendingReceipts | null = null;
  /** Ends the wait of the receipts issued so far; later ones start a new append. */
  const close = (): PendingReceipts | null => {
    const closed = pending;
    pending = null;
    closed?.release();
    return closed;
  };
  const queueReceipts = (): PendingReceipts => {
    const released = Promise.withResolvers<void>();
    const receipts: PendingReceipts = { events: [], measures: [], release: released.resolve };
    lane.runInBackground(async () => {
      await released.promise;
      if (pending === receipts) pending = null;
      const events = receipts.events.splice(0);
      if (events.length) await measured(receipts.measures, () => append(events));
    });
    return receipts;
  };
  return {
    run: (work) => {
      close();
      return lane.run(work);
    },
    publish(events, immediate, mutate, project) {
      const receipts = close();
      const preceding = receipts?.events.splice(0) ?? [];
      const result = lane.run(() =>
        measured(preceding.length ? receipts!.measures : [], () =>
          append([...preceding, ...events], immediate, mutate, project),
        ),
      );
      // Moving a receipt into this commit must not remove its ordering barrier.
      // Later appends and the background drain still owe that receipt's delivery.
      if (preceding.length) lane.runInBackground(() => result);
      return result;
    },
    publishInBackground(events, options) {
      const receipts = (pending ??= queueReceipts());
      receipts.events.push(...events);
      if (options?.measureDelivery) receipts.measures.push(options.measureDelivery);
      if (!options?.startupReceipt) {
        receipts.release();
      } else if (receipts.events.length === events.length) {
        const timer = setTimeout(receipts.release, STARTUP_RECEIPT_HOLD_MS);
        const release = receipts.release;
        receipts.release = () => {
          clearTimeout(timer);
          release();
        };
      }
    },
    backgroundSettled: () => {
      close();
      return lane.backgroundSettled();
    },
  };
}

/** Every receipt in an append is delivered by it, so each observes all of it. */
function measured<T>(measures: readonly MeasureDelivery[], work: () => Promise<T>): Promise<T> {
  return measures.reduce<() => Promise<T>>((inner, measure) => () => measure(inner), work)();
}
