import { useCallback, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * The model the next message of each open chat goes to, announced by its
 * composer for the parts outside the chat pane (the header's account menu).
 * `model` is null while the composer's draft loads.
 */
type Entry = { model: string | null };
/** Every open composer of a chat, the latest one to announce its model last. */
const chats = new Map<string, readonly Entry[]>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Announces the composer's model: null while it loads, undefined when it has no choice. */
export function usePublishNextTurnModel(sessionId: string, model: string | null | undefined) {
  useLayoutEffect(() => {
    if (model === undefined) return;
    const entry: Entry = { model };
    chats.set(sessionId, [...(chats.get(sessionId) ?? []), entry]);
    notify();
    return () => {
      const others = (chats.get(sessionId) ?? []).filter((other) => other !== entry);
      if (others.length > 0) chats.set(sessionId, others);
      else chats.delete(sessionId);
      notify();
    };
  }, [sessionId, model]);
}

/**
 * The model of the chat's next message, null until its composer knows it.
 * A chat with no composer choice (a read-only one) keeps `fallback`.
 */
export function useNextTurnModel(sessionId: string, fallback: string): string | null {
  const read = useCallback(() => chats.get(sessionId)?.at(-1), [sessionId]);
  const entry = useSyncExternalStore(subscribe, read, () => undefined);
  return entry ? entry.model : fallback;
}
