import { domException } from "../dom-compat";

export function waitForDataChannelOpen(events: RTCDataChannel, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? domException("Aborted", "AbortError"));
  }
  if (events.readyState === "open") return Promise.resolve();
  if (events.readyState === "closing" || events.readyState === "closed") {
    return Promise.reject(new Error("Codex realtime data channel closed before opening"));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      events.removeEventListener("open", onOpen);
      events.removeEventListener("close", onClose);
      events.removeEventListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onOpen = (): void => {
      cleanup();
      resolve();
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("Codex realtime data channel closed before opening"));
    };
    const onError = (): void => {
      cleanup();
      reject(new Error("Codex realtime data channel failed before opening"));
    };
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason ?? domException("Aborted", "AbortError"));
    };
    events.addEventListener("open", onOpen, { once: true });
    events.addEventListener("close", onClose, { once: true });
    events.addEventListener("error", onError, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (events.readyState === "open") onOpen();
    else if (events.readyState === "closing" || events.readyState === "closed") onClose();
  });
}

/** Reject when `signal` aborts without cancelling the shared `promise`. */
export async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? domException("Aborted", "AbortError");
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? domException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
