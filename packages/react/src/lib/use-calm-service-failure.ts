import { isMaintenanceError } from "@opengeni/sdk";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  isCalmServiceFailure,
  isTransientServiceFailure,
  SERVICE_UPDATING_CALM_WINDOW_MS,
} from "./transient-retry";
import { listenToPage } from "./page-listener";

/**
 * Whether `error` is currently calm. The window starts when a transient error
 * first appears, is held while the maintenance marker lasts, and ends with a
 * re-render once it expires so a lasting failure surfaces on its own.
 */
export function useCalmServiceFailure(error: Error | null | undefined): boolean {
  const sinceRef = useRef<number | null>(null);
  const [, setExpired] = useState(0);
  const transient = error ? isTransientServiceFailure(error) : false;
  const maintenance = error ? isMaintenanceError(error) : false;
  const now = Date.now();
  if (!transient) sinceRef.current = null;
  else if (maintenance || sinceRef.current === null) sinceRef.current = now;
  const since = sinceRef.current;
  const calm = since !== null && error ? isCalmServiceFailure(error, since, now) : false;
  useEffect(() => {
    if (!calm || maintenance || since === null) return;
    const timer = setTimeout(
      () => setExpired((value) => value + 1),
      Math.max(0, since + SERVICE_UPDATING_CALM_WINDOW_MS - Date.now()) + 1,
    );
    return () => clearTimeout(timer);
  }, [calm, maintenance, since]);
  return calm;
}

/**
 * `flag`, but only once it has held for `delayMs`; it drops immediately. Keeps
 * a brief reconnect from flashing a status.
 */
export function useDelayedFlag(flag: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!flag) {
      setShown(false);
      return;
    }
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs, flag]);
  return flag && shown;
}

/** How long a dropped event stream may reconnect before the composer says so. */
export const STREAM_RECONNECTING_NOTICE_DELAY_MS = 2_000;

/**
 * True once the session's event stream has been reconnecting for a moment
 * after the first load: Opengeni or the network is briefly unreachable. A
 * quick reconnect never shows, and neither does a first connection that has
 * not reported "live" yet (a slow open, or a client that never reports its
 * state): only a stream that was live and dropped is reconnecting.
 */
export function useStreamReconnecting(
  connectionState: string | undefined,
  initialLoading: boolean,
): boolean {
  const wasLiveRef = useRef(false);
  if (initialLoading) wasLiveRef.current = false;
  else if (connectionState === "live" || connectionState === "reconnecting") {
    wasLiveRef.current = true;
  }
  return useDelayedFlag(
    connectionState === "reconnecting" ||
      (connectionState === "connecting" && !initialLoading && wasLiveRef.current),
    STREAM_RECONNECTING_NOTICE_DELAY_MS,
  );
}

/**
 * The composer state with `reconnecting` set while the event stream is
 * reconnecting, so the composer shows its one calm connection line, and
 * `serviceMaintenance` set when the stream's reconnects are answered with the
 * maintenance marker (`serviceUpdating` from useSessionEvents), so that line
 * says Opengeni is updating only when it is.
 */
export function useComposerWithStreamState<
  T extends {
    reconnecting?: boolean | undefined;
    serviceMaintenance?: boolean | undefined;
  },
>(
  composer: T,
  connectionState: string | undefined,
  initialLoading: boolean,
  serviceUpdating = false,
): T {
  const streamReconnecting = useStreamReconnecting(connectionState, initialLoading);
  const maintenance = streamReconnecting && serviceUpdating;
  return useMemo(() => {
    if (!streamReconnecting) return composer;
    if (composer.reconnecting === true && (!maintenance || composer.serviceMaintenance === true)) {
      return composer;
    }
    return {
      ...composer,
      reconnecting: true,
      ...(maintenance ? { serviceMaintenance: true } : {}),
    };
  }, [composer, maintenance, streamReconnecting]);
}

/**
 * A read behind the composer (the new chat's draft, the chat's connected
 * accounts) that Opengeni briefly couldn't answer, and whether that answer
 * was the maintenance marker.
 */
export type ConnectionWaitRead = { unavailable: boolean; maintenance: boolean };

/**
 * The composer fields for reads that are waiting on Opengeni: `reconnecting`
 * while any of them is, and `serviceMaintenance` only when a waiting read was
 * answered with the maintenance marker. One line under the composer explains
 * them, never a banner of their own.
 */
export function connectionWaitState(reads: readonly ConnectionWaitRead[]): {
  reconnecting: boolean;
  serviceMaintenance: boolean;
} {
  const waiting = reads.filter((read) => read.unavailable);
  return {
    reconnecting: waiting.length > 0,
    serviceMaintenance: waiting.some((read) => read.maintenance),
  };
}

/** `composer`, also reconnecting while one of `reads` waits on Opengeni. */
export function withConnectionWait<
  T extends {
    reconnecting?: boolean | undefined;
    serviceMaintenance?: boolean | undefined;
  },
>(composer: T, reads: readonly ConnectionWaitRead[]): T {
  const wait = connectionWaitState(reads);
  if (!wait.reconnecting) return composer;
  return {
    ...composer,
    reconnecting: true,
    serviceMaintenance: composer.serviceMaintenance === true || wait.serviceMaintenance,
  };
}

/**
 * Re-read the device's network when it reports a change. Browsers and the
 * desktop shell keep `navigator.onLine` current and fire `online`/`offline`.
 */
function subscribe(onChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const stopOnline = listenToPage(window, "online", onChange);
  const stopOffline = listenToPage(window, "offline", onChange);
  return () => {
    stopOnline();
    stopOffline();
  };
}

/**
 * False only when the device says it has no network. Where it can't say (no
 * `navigator.onLine`, as in React Native), the network is unknown and counts
 * as online.
 */
export function deviceOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** Whether the device reports a network connection, updated as that changes. */
export function useDeviceOnline(): boolean {
  return useSyncExternalStore(subscribe, deviceOnline, () => true);
}
