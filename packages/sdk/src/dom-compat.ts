/**
 * Stand-ins for DOM globals that some runtimes the SDK runs in lack. React
 * Native's Hermes runtime has no `MessageEvent`, `DOMException`,
 * `CloseEvent` or `ErrorEvent`, and older React Native versions have no
 * `Event` or `EventTarget` either. Code that React Native can reach builds
 * its events and errors through these helpers, so it behaves the same in
 * browsers and never fails with a `ReferenceError` on a missing global.
 */

type ListenerRegistration = {
  listener: EventListenerOrEventListenerObject;
  once: boolean;
  removed: boolean;
};

/**
 * An event target for the SDK's realtime data channels. It follows the DOM
 * `EventTarget` contract the channels' users rely on (`addEventListener`
 * with `once` and `signal`, `removeEventListener`, listener objects with
 * `handleEvent`, a listener added twice runs once, a listener removed during
 * dispatch does not run, and an error thrown by one listener is reported
 * without stopping the others) without depending on the `Event`,
 * `MessageEvent` or `EventTarget` globals.
 */
export class ChannelEventTarget {
  readonly #listeners = new Map<string, ListenerRegistration[]>();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (!listener) return;
    const settings = typeof options === "object" && options ? options : {};
    const signal = settings.signal;
    if (signal?.aborted) return;
    const registrations = this.#listeners.get(type) ?? [];
    if (registrations.some((entry) => entry.listener === listener)) return;
    const registration: ListenerRegistration = {
      listener,
      once: settings.once === true,
      removed: false,
    };
    this.#listeners.set(type, [...registrations, registration]);
    signal?.addEventListener("abort", () => this.removeEventListener(type, listener), {
      once: true,
    });
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    _options?: boolean | EventListenerOptions,
  ): void {
    const registrations = this.#listeners.get(type);
    if (!registrations || !listener) return;
    const kept = registrations.filter((entry) => {
      if (entry.listener !== listener) return true;
      entry.removed = true;
      return false;
    });
    if (kept.length > 0) this.#listeners.set(type, kept);
    else this.#listeners.delete(type);
  }

  /** Delivers an event to this target's listeners, as `EventTarget.dispatchEvent` does. */
  dispatchEvent(event: Event): boolean {
    this.#deliver(event.type, "data" in event ? { data: event.data } : {});
    return true;
  }

  /** Delivers a new event of `type`; a message carries its JSON text as `data`. */
  protected emit(type: string, data?: string): void {
    this.#deliver(type, data === undefined ? {} : { data });
  }

  #deliver(type: string, fields: { data?: unknown }): void {
    const registrations = this.#listeners.get(type);
    if (!registrations) return;
    let stopped = false;
    // A plain object shaped like the DOM event, since `Event` and
    // `MessageEvent` may not exist; listeners read `type` and `data`.
    const event = {
      type,
      ...fields,
      target: this,
      currentTarget: this,
      timeStamp: Date.now(),
      bubbles: false,
      cancelable: false,
      defaultPrevented: false,
      preventDefault() {},
      stopPropagation() {},
      stopImmediatePropagation() {
        stopped = true;
      },
    } as unknown as Event;
    for (const registration of [...registrations]) {
      if (stopped) break;
      if (registration.removed) continue;
      if (registration.once) this.removeEventListener(type, registration.listener);
      try {
        const listener = registration.listener;
        if (typeof listener === "function") listener.call(this, event);
        else listener.handleEvent(event);
      } catch (error) {
        reportListenerError(error);
      }
    }
  }
}

/**
 * Reports an error thrown by a listener the way a DOM `EventTarget` does:
 * to the runtime's global error handler, without interrupting the dispatch.
 */
function reportListenerError(error: unknown): void {
  const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  if (typeof report === "function") {
    report(error);
    return;
  }
  setTimeout(() => {
    throw error;
  }, 0);
}

/**
 * A `DOMException` with `name` where the runtime has one, otherwise an
 * `Error` with the same message and name, which `isAbortError` and other
 * name checks treat the same way.
 */
export function domException(message: string, name: "AbortError" | "TimeoutError"): Error {
  if (typeof DOMException === "function") return new DOMException(message, name);
  const error = new Error(message);
  error.name = name;
  return error;
}

/** Whether `error` is a `DOMException`, without failing where the global is missing. */
export function isDomException(error: unknown): error is DOMException {
  return typeof DOMException === "function" && error instanceof DOMException;
}
