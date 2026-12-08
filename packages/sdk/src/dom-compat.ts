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
  capture: boolean;
  once: boolean;
  removed: boolean;
  /** Detaches this registration's `signal` abort handler. */
  release?: () => void;
};

/**
 * An event target for the SDK's realtime data channels. It follows the DOM
 * `EventTarget` contract without depending on the `Event`, `MessageEvent` or
 * `EventTarget` globals:
 * - a listener is identified by its callback and `capture`, so adding it twice
 *   runs it once, and removing it removes only that registration;
 * - `once` and `signal` remove exactly the registration they came with;
 * - capture listeners run before the others, each group in registration order;
 * - a listener removed during dispatch does not run;
 * - `stopImmediatePropagation` skips the remaining listeners;
 * - an error thrown by one listener is reported without stopping the others;
 * - `dispatchEvent` delivers the event it is given, and returns `false` when
 *   a listener cancelled a cancelable event.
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
    const capture = captureOption(options);
    const signal = settings.signal;
    if (signal?.aborted) return;
    const registrations = this.#listeners.get(type) ?? [];
    if (registrations.some((entry) => entry.listener === listener && entry.capture === capture))
      return;
    const registration: ListenerRegistration = {
      listener,
      capture,
      once: settings.once === true,
      removed: false,
    };
    this.#listeners.set(type, [...registrations, registration]);
    if (signal) {
      const onAbort = () => this.#remove(type, registration);
      signal.addEventListener("abort", onAbort, { once: true });
      registration.release = () => signal.removeEventListener("abort", onAbort);
    }
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (!listener) return;
    const capture = captureOption(options);
    const registration = this.#listeners
      .get(type)
      ?.find((entry) => entry.listener === listener && entry.capture === capture);
    if (registration) this.#remove(type, registration);
  }

  /**
   * Delivers `event` itself to this target's listeners, as
   * `EventTarget.dispatchEvent` does, and returns `false` when a listener
   * cancelled it.
   */
  dispatchEvent(event: Event): boolean {
    let stopped = false;
    const stopImmediatePropagation = event.stopImmediatePropagation;
    const tracked = Object.isExtensible(event) && typeof stopImmediatePropagation === "function";
    if (tracked) {
      Object.defineProperty(event, "stopImmediatePropagation", {
        configurable: true,
        value() {
          stopped = true;
          stopImmediatePropagation.call(event);
        },
      });
    }
    try {
      this.#deliver(event, () => stopped);
    } finally {
      if (tracked) Reflect.deleteProperty(event, "stopImmediatePropagation");
    }
    return !(event.cancelable && event.defaultPrevented);
  }

  /** Delivers a new event of `type`; a message carries its JSON text as `data`. */
  protected emit(type: string, data?: string): void {
    let stopped = false;
    // A plain object shaped like the DOM event, since `Event` and
    // `MessageEvent` may not exist; listeners read `type` and `data`.
    const event = {
      type,
      ...(data === undefined ? {} : { data }),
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
    this.#deliver(event, () => stopped);
  }

  #remove(type: string, registration: ListenerRegistration): void {
    if (registration.removed) return;
    registration.removed = true;
    registration.release?.();
    const kept = (this.#listeners.get(type) ?? []).filter((entry) => entry !== registration);
    if (kept.length > 0) this.#listeners.set(type, kept);
    else this.#listeners.delete(type);
  }

  #deliver(event: Event, stopped: () => boolean): void {
    const registrations = this.#listeners.get(event.type);
    if (!registrations) return;
    const ordered = [
      ...registrations.filter((entry) => entry.capture),
      ...registrations.filter((entry) => !entry.capture),
    ];
    for (const registration of ordered) {
      if (stopped()) break;
      if (registration.removed) continue;
      if (registration.once) this.#remove(event.type, registration);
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

function captureOption(options: boolean | EventListenerOptions | undefined): boolean {
  return typeof options === "boolean" ? options : options?.capture === true;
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
