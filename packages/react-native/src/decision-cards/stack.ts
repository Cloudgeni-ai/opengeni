// The signed-in person's stack of decision cards for the whole app: one store,
// whose unsent answers survive a restart and go out when the phone is online.
import {
  DecisionStackStore,
  type DecisionCardsClient,
  type DecisionStackSnapshot,
} from "@opengeni/react/decision-cards-model";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useOpenGeniReactNativeEnvironment } from "../environment";

/**
 * One store per signed-in person; mount it once, above every screen that
 * shows the stack or its count. The host calls `store.refresh()` whenever the
 * inbox is read again (`useNativeInbox`'s `onRead`), so both stay in step.
 */
export function useNativeDecisionStackStore(options: {
  client: DecisionCardsClient;
  /** The signed-in person; null reads nothing. */
  subjectId: string | null;
}): DecisionStackStore | null {
  const { client, subjectId } = options;
  const { adapters } = useOpenGeniReactNativeEnvironment();
  const store = useMemo(
    () =>
      subjectId === null
        ? null
        : new DecisionStackStore({ client, subjectId, storage: adapters.persistence }),
    [adapters, client, subjectId],
  );
  useEffect(() => {
    if (!store) return;
    store.start();
    const subscription = AppState.addEventListener("change", (next) => {
      // Leaving the app is the end of the time to undo: iOS may stop it here.
      if (next === "background") store.flush();
      if (next === "active") store.retry();
    });
    const offline = adapters.network?.subscribe((online) => {
      if (online) store.retry();
    });
    return () => {
      subscription.remove();
      offline?.();
      store.stop();
    };
  }, [adapters, store]);
  return store;
}

const NOTHING = () => () => undefined;

/** What the store holds now; null without one. */
export function useDecisionStack(store: DecisionStackStore | null): DecisionStackSnapshot | null {
  return useSyncExternalStore(
    store?.subscribe ?? NOTHING,
    () => store?.getSnapshot() ?? null,
    () => store?.getSnapshot() ?? null,
  );
}
