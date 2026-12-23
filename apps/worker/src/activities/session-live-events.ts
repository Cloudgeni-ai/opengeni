import type { SessionEvent } from "@opengeni/contracts";
import type { EventBus } from "@opengeni/events";

export type SessionLiveEventsListener = (events: SessionEvent[]) => void;

/**
 * One session's live events, shared by everything in a turn that listens. The
 * bus decodes every message once per subscription, and a turn receives all of
 * its own events back, so its listeners share a single subscription.
 */
export type SessionLiveEvents = {
  subscribe(
    listener: SessionLiveEventsListener,
    options?: {
      /** Live events ended while this listener still held them. */
      onTerminated?: () => void;
      /** Events may have been lost until now; read the durable state again. */
      onRecovery?: () => void;
    },
  ): Promise<() => void>;
  /** Whether messages can arrive right now, as far as this process knows. */
  connected: () => boolean;
};

export function shareSessionLiveEvents(
  bus: EventBus,
  workspaceId: string,
  sessionId: string,
): SessionLiveEvents {
  type Listener = { onEvents: SessionLiveEventsListener; onTerminated?: (() => void) | undefined };
  const listeners = new Set<Listener>();
  let transport: Promise<() => void> | undefined;

  const open = (): Promise<() => void> => {
    const opened: Promise<() => void> = bus.subscribe(
      workspaceId,
      sessionId,
      (events) => {
        for (const listener of [...listeners]) listener.onEvents(events);
      },
      {
        onTerminated: () => {
          if (transport !== opened) return;
          transport = undefined;
          const ended = [...listeners];
          listeners.clear();
          for (const listener of ended) listener.onTerminated?.();
        },
      },
    );
    return opened;
  };

  return {
    connected: () => bus.isConnected?.() ?? true,
    subscribe: async (onEvents, options = {}) => {
      const listener: Listener = { onEvents, onTerminated: options.onTerminated };
      listeners.add(listener);
      let current: Promise<() => void> | undefined;
      try {
        current = transport ??= open();
        await current;
      } catch (error) {
        listeners.delete(listener);
        if (current && transport === current) transport = undefined;
        throw error;
      }
      const stopRecovery = options.onRecovery
        ? bus.sessionEventDurableFanout?.subscribeRecovery(options.onRecovery)
        : undefined;
      return () => {
        stopRecovery?.();
        if (!listeners.delete(listener) || listeners.size > 0 || transport !== current) return;
        transport = undefined;
        void current!.then((unsubscribe) => unsubscribe());
      };
    },
  };
}
