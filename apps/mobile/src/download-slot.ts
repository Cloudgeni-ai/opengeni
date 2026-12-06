import { useCallback, useEffect, useRef, useState } from "react";

/**
 * One download at a time for a screen. `start` ignores a second download
 * while one runs; `cancel` stops the running one (its work sees the aborted
 * signal and hands nothing over). The account changing or the screen
 * unmounting cancels; the screen also calls `cancel` when it loses focus.
 */
export function useDownloadSlot(client: unknown): {
  busy: boolean;
  start: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  cancel: () => void;
} {
  const current = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useCallback(() => {
    if (!current.current) return;
    current.current.abort();
    current.current = null;
    setBusy(false);
  }, []);
  useEffect(() => cancel, [client, cancel]);
  const start = useCallback(async (work: (signal: AbortSignal) => Promise<void>) => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    try {
      await work(controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted) throw caught;
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy(false);
      }
    }
  }, []);
  return { busy, start, cancel };
}
