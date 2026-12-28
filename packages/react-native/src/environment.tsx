import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import type { NativeLinkAdapter, OpenGeniReactNativeAdapters } from "./adapters";
import { sha256HexToArrayBuffer } from "./adapters";
import type { ToolRows } from "@opengeni/react/timeline-model";
import { NativeToolRowsProvider } from "./timeline/tool-rows";

/**
 * The event a shimmed `window` or `document` listener receives. Web listeners
 * read fields such as `event.persisted` (pageshow), so every dispatch carries a
 * real event object shaped like the browser's, never `undefined`.
 */
interface NativeEnvironmentEvent {
  readonly type: string;
  readonly target: object;
  readonly currentTarget: object;
  readonly srcElement: object;
  readonly timeStamp: number;
  readonly bubbles: false;
  readonly cancelable: false;
  readonly composed: false;
  readonly isTrusted: false;
  readonly eventPhase: number;
  readonly defaultPrevented: false;
  /** `pageshow` and `pagehide`: the page was never restored from a back/forward cache. */
  readonly persisted?: boolean;
  /** `focus` and `blur`: there is no other element focus moved from or to. */
  readonly relatedTarget?: null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
  composedPath(): object[];
}

type NativeEventListener =
  | ((event: NativeEnvironmentEvent) => void)
  | { handleEvent(event: NativeEnvironmentEvent): void };

type NativeListenerOptions = boolean | { once?: boolean } | undefined;

interface EventTargetLike {
  addEventListener(
    type: string,
    listener: NativeEventListener | null | undefined,
    options?: NativeListenerOptions,
  ): void;
  removeEventListener(type: string, listener: NativeEventListener | null | undefined): void;
  dispatch(type: string, target: object): void;
}

const AT_TARGET = 2;

/** Build the browser-shaped event for `type`, with the fields web listeners read for it. */
function createNativeEnvironmentEvent(
  type: string,
  target: object,
  stopImmediate: () => void = () => {},
): NativeEnvironmentEvent {
  const event: NativeEnvironmentEvent = {
    type,
    target,
    currentTarget: target,
    srcElement: target,
    timeStamp: typeof performance === "object" ? performance.now() : Date.now(),
    bubbles: false,
    cancelable: false,
    composed: false,
    isTrusted: false,
    eventPhase: AT_TARGET,
    defaultPrevented: false,
    preventDefault: () => {},
    stopPropagation: () => {},
    stopImmediatePropagation: stopImmediate,
    composedPath: () => [target],
    ...(type === "pageshow" || type === "pagehide" ? { persisted: false } : {}),
    ...(type === "focus" || type === "blur" ? { relatedTarget: null } : {}),
  };
  return event;
}

function reportListenerError(type: string, error: unknown): void {
  // A browser reports a throwing listener and keeps dispatching; it never
  // fails the code that fired the event. Here that code is the app-state
  // subscription, where an uncaught throw would end the app.
  console.error(`Opengeni: a "${type}" listener threw`, error);
}

function createEventTarget(): EventTargetLike {
  const listeners = new Map<string, Map<NativeEventListener, { once: boolean }>>();
  return {
    addEventListener: (type, listener, options) => {
      if (!listener) return;
      const existing = listeners.get(type) ?? new Map<NativeEventListener, { once: boolean }>();
      if (existing.has(listener)) return;
      existing.set(listener, { once: typeof options === "object" && options.once === true });
      listeners.set(type, existing);
    },
    removeEventListener: (type, listener) => {
      if (listener) listeners.get(type)?.delete(listener);
    },
    dispatch: (type, target) => {
      const registered = listeners.get(type);
      if (!registered) return;
      let stopped = false;
      const event = createNativeEnvironmentEvent(type, target, () => {
        stopped = true;
      });
      for (const [listener, { once }] of [...registered]) {
        if (stopped) break;
        // A listener removed by an earlier one during this dispatch is skipped, as in a browser.
        if (!registered.has(listener)) continue;
        if (once) registered.delete(listener);
        try {
          if (typeof listener === "function") listener(event);
          else listener.handleEvent(event);
        } catch (error) {
          reportListenerError(type, error);
        }
      }
    },
  };
}

interface InstalledEnvironment {
  cleanup(): void;
}

// The adapters whose primitives are installed right now. A provider whose
// adapters were just replaced (another account) renders once before its own
// install; code that reads storage checks this first.
let installedAdapters: OpenGeniReactNativeAdapters | null = null;

/** True once `adapters` back the installed browser primitives (storage included). */
export function nativeEnvironmentInstalledFor(adapters: OpenGeniReactNativeAdapters): boolean {
  return installedAdapters === adapters;
}

/** Install only the browser-compatible primitives currently read by the official session hooks. */
export function installOpenGeniReactNativeEnvironment(
  adapters: OpenGeniReactNativeAdapters,
): InstalledEnvironment {
  const globals = globalThis;
  const windowTarget = createEventTarget();
  const documentTarget = createEventTarget();
  const existingWindow = Reflect.get(globals, "window");
  const existingSessionStorage = Reflect.get(globals, "sessionStorage");
  const existingDocument = Reflect.get(globals, "document");
  const existingCrypto = Reflect.get(globals, "crypto");
  const nativeWindow = createDelegatingObject(isObject(existingWindow) ? existingWindow : globals);
  let lifecycleState = adapters.lifecycle.currentState();

  const sessionStorage = {
    getItem: (key: string) => adapters.persistence.getItem(key),
    setItem: (key: string, value: string) => adapters.persistence.setItem(key, value),
    confirmItem: (key: string, value: string) =>
      adapters.persistence.confirmItem?.(key, value) ?? Promise.resolve(false),
    removeItem: (key: string) => adapters.persistence.removeItem(key),
    clear: () => adapters.persistence.clear(),
    key: (index: number) => adapters.persistence.keys?.()[index] ?? null,
    get length() {
      return adapters.persistence.keys?.().length ?? 0;
    },
  };

  const nativeCrypto = createDelegatingObject(isObject(existingCrypto) ? existingCrypto : null);
  const subtleValue = isObject(existingCrypto) ? Reflect.get(existingCrypto, "subtle") : undefined;
  const nativeSubtle = createDelegatingObject(isObject(subtleValue) ? subtleValue : null);
  Reflect.set(nativeCrypto, "randomUUID", () => adapters.crypto.randomUUID());
  Reflect.set(
    nativeSubtle,
    "digest",
    async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      const name = typeof algorithm === "string" ? algorithm : algorithm.name;
      if (name.toUpperCase() !== "SHA-256") {
        throw new TypeError(`Unsupported native digest algorithm: ${name}`);
      }
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      return sha256HexToArrayBuffer(await adapters.crypto.sha256Hex(bytes));
    },
  );
  Reflect.set(nativeCrypto, "subtle", nativeSubtle);
  Reflect.set(globals, "crypto", nativeCrypto);

  // Defined, not assigned: a host window whose `sessionStorage` is a getter
  // (a polyfill, a DOM) would otherwise keep its own storage, shared by every
  // signed-in account.
  Object.defineProperty(nativeWindow, "sessionStorage", {
    configurable: true,
    enumerable: true,
    writable: true,
    value: sessionStorage,
  });
  if (typeof Reflect.get(nativeWindow, "setTimeout") !== "function") {
    Reflect.set(nativeWindow, "setTimeout", globalThis.setTimeout.bind(globalThis));
  }
  if (typeof Reflect.get(nativeWindow, "clearTimeout") !== "function") {
    Reflect.set(nativeWindow, "clearTimeout", globalThis.clearTimeout.bind(globalThis));
  }
  // Listeners always join this window's own target, which carries the
  // app's pageshow and the system's online and offline. A host window with an
  // event target of its own (Expo's runtime has one) keeps getting them too,
  // for the events it dispatches itself.
  const hostWindow = isObject(existingWindow) ? existingWindow : globals;
  const hostAddEventListener: unknown = Reflect.get(nativeWindow, "addEventListener");
  const hostRemoveEventListener: unknown = Reflect.get(nativeWindow, "removeEventListener");
  Reflect.set(
    nativeWindow,
    "addEventListener",
    (type: string, listener: NativeEventListener | null, options?: NativeListenerOptions) => {
      windowTarget.addEventListener(type, listener, options);
      if (typeof hostAddEventListener === "function") {
        Reflect.apply(hostAddEventListener, hostWindow, [type, listener, options]);
      }
    },
  );
  Reflect.set(
    nativeWindow,
    "removeEventListener",
    (type: string, listener: NativeEventListener | null, options?: NativeListenerOptions) => {
      windowTarget.removeEventListener(type, listener);
      if (typeof hostRemoveEventListener === "function") {
        // A capture listener only leaves a real event target with its options.
        Reflect.apply(hostRemoveEventListener, hostWindow, [type, listener, options]);
      }
    },
  );
  // React Native 0.88 defines `window` as the global object itself and lets
  // nothing replace it. There the members go on that window instead.
  const replaced =
    Reflect.set(globals, "window", nativeWindow) && Reflect.get(globals, "window") === nativeWindow;
  const windowValue = replaced ? nativeWindow : hostWindow;
  const restoreMembers = replaced ? () => undefined : addMembers(hostWindow, nativeWindow);
  Reflect.set(globals, "sessionStorage", sessionStorage);

  const nativeDocument = {
    get visibilityState() {
      return lifecycleState === "active" ? "visible" : "hidden";
    },
    hasFocus: () => lifecycleState === "active",
    addEventListener: (
      type: string,
      listener: NativeEventListener | null,
      options?: NativeListenerOptions,
    ) => documentTarget.addEventListener(type, listener, options),
    removeEventListener: (type: string, listener: NativeEventListener | null) =>
      documentTarget.removeEventListener(type, listener),
  };
  Reflect.set(globals, "document", nativeDocument);
  installAbortSignalCompat();

  const unsubscribe = adapters.lifecycle.subscribe((next) => {
    const wasActive = lifecycleState === "active";
    lifecycleState = next;
    documentTarget.dispatch("visibilitychange", nativeDocument);
    if (!wasActive && next === "active") windowTarget.dispatch("pageshow", windowValue);
  });
  let online: boolean | null = null;
  const stopNetwork =
    adapters.network?.subscribe((next) => {
      const was = online;
      online = next;
      if (next && was !== true) windowTarget.dispatch("online", windowValue);
      if (!next && was !== false) windowTarget.dispatch("offline", windowValue);
    }) ?? (() => undefined);

  installedAdapters = adapters;

  return {
    cleanup: () => {
      if (installedAdapters === adapters) installedAdapters = null;
      unsubscribe();
      stopNetwork();
      restoreMembers();
      restoreGlobal(globals, "window", nativeWindow, existingWindow);
      restoreGlobal(globals, "sessionStorage", sessionStorage, existingSessionStorage);
      restoreGlobal(globals, "document", nativeDocument, existingDocument);
      restoreGlobal(globals, "crypto", nativeCrypto, existingCrypto);
    },
  };
}

/** Put `members` on `target` itself. The returned function puts back what was there. */
function addMembers(target: object, members: object): () => void {
  const previous = Object.keys(members).map((key) => {
    const before = Reflect.getOwnPropertyDescriptor(target, key);
    const value: unknown = Reflect.get(members, key);
    Reflect.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
    return { key, before, value };
  });
  return () => {
    for (const { key, before, value } of previous) {
      if (Reflect.get(target, key) !== value) continue;
      if (before) Reflect.defineProperty(target, key, before);
      else Reflect.deleteProperty(target, key);
    }
  };
}

function restoreGlobal(
  target: typeof globalThis,
  key: string,
  installedValue: unknown,
  previousValue: unknown,
): void {
  if (Reflect.get(target, key) !== installedValue) return;
  if (previousValue === undefined) Reflect.deleteProperty(target, key);
  else Reflect.set(target, key, previousValue);
}

function abortError(): Error {
  if (typeof DOMException === "function") return new DOMException("Aborted", "AbortError");
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/**
 * React Native's AbortController drops `abort(reason)` and has no
 * `signal.throwIfAborted()`. Connect flows and the client tell "the person
 * closed the sign-in window" from a failure by the abort reason. Both only add
 * standard behaviour, so they are installed once, when missing, and kept.
 */
function installAbortSignalCompat(): void {
  const Controller = globalThis.AbortController;
  if (typeof Controller !== "function") return;
  const marker = new Error("probe");
  const probe = new Controller();
  const signalPrototype = Object.getPrototypeOf(probe.signal) as object | null;
  probe.abort(marker);
  if (probe.signal.reason !== marker) {
    const abort = Reflect.get(Controller.prototype, "abort") as (this: AbortController) => void;
    Reflect.set(Controller.prototype, "abort", function (this: AbortController, reason?: unknown) {
      if (!this.signal.aborted)
        Object.defineProperty(this.signal, "reason", {
          configurable: true,
          value: reason === undefined ? abortError() : reason,
        });
      abort.call(this);
    });
  }
  if (signalPrototype && typeof Reflect.get(signalPrototype, "throwIfAborted") !== "function") {
    Reflect.set(signalPrototype, "throwIfAborted", function (this: AbortSignal) {
      if (this.aborted) throw this.reason ?? abortError();
    });
  }
}

function isObject(value: unknown): value is object {
  return (typeof value === "object" && value !== null) || typeof value === "function";
}

function createDelegatingObject(prototype: object | null): object {
  const value = {};
  Object.setPrototypeOf(value, prototype);
  return value;
}

export interface NativeEnvironmentContextValue {
  adapters: OpenGeniReactNativeAdapters;
  active: boolean;
}

const NativeEnvironmentContext = createContext<NativeEnvironmentContextValue | null>(null);

export interface OpenGeniReactNativeProviderProps {
  adapters: OpenGeniReactNativeAdapters;
  children: ReactNode;
  loadingFallback?: ReactNode;
  /**
   * Whether tool-call rows in the timeline open, as on the web. `"expandable"`
   * (default) lets a row with details open. `"static"` keeps every tool-call
   * row a single line that never opens, except a row that shows a failure,
   * whose body is where the error is, and a row that opens on its result.
   */
  toolRows?: ToolRows | undefined;
}

// How long to wait before reading saved data again after a failure, doubling each time.
const HYDRATE_RETRY_MIN_MS = 1_000;
const HYDRATE_RETRY_MAX_MS = 30_000;

export function OpenGeniReactNativeProvider({
  adapters,
  children,
  loadingFallback = null,
  toolRows = "expandable",
}: OpenGeniReactNativeProviderProps) {
  const [hydrated, setHydrated] = useState(false);
  const [active, setActive] = useState(adapters.lifecycle.currentState() === "active");

  useEffect(() => {
    let mounted = true;
    let loading = false;
    let loaded = false;
    let delay = HYDRATE_RETRY_MIN_MS;
    let retry: ReturnType<typeof setTimeout> | null = null;
    setHydrated(false);
    // A failed read is tried again rather than opening with empty storage:
    // the first write would replace what is saved.
    const load = async () => {
      if (loading || loaded) return;
      if (retry) clearTimeout(retry);
      retry = null;
      loading = true;
      try {
        await adapters.persistence.hydrate();
        loaded = true;
        if (mounted) setHydrated(true);
      } catch {
        if (!mounted) return;
        retry = setTimeout(() => void load(), delay);
        delay = Math.min(delay * 2, HYDRATE_RETRY_MAX_MS);
      } finally {
        loading = false;
      }
    };
    void load();
    const unsubscribe = adapters.lifecycle.subscribe((state) => {
      setActive(state === "active");
      if (state === "active") void load();
    });
    return () => {
      mounted = false;
      if (retry) clearTimeout(retry);
      unsubscribe();
    };
  }, [adapters]);

  useLayoutEffect(() => {
    const installed = installOpenGeniReactNativeEnvironment(adapters);
    return () => {
      // React removes parent layout effects before passive effects in deleted children.
      // Keep the browser primitives alive until those official hook cleanups have run.
      globalThis.setTimeout(() => installed.cleanup(), 0);
    };
  }, [adapters]);

  const value = useMemo(() => ({ adapters, active }), [active, adapters]);
  if (!hydrated) return loadingFallback;
  return (
    <NativeEnvironmentContext.Provider value={value}>
      <NativeToolRowsProvider value={toolRows}>{children}</NativeToolRowsProvider>
    </NativeEnvironmentContext.Provider>
  );
}

export function useOpenGeniReactNativeEnvironment(): NativeEnvironmentContextValue {
  const value = useContext(NativeEnvironmentContext);
  if (!value) {
    throw new Error("Opengeni native hooks require OpenGeniReactNativeProvider");
  }
  return value;
}

/**
 * The host's link adapter, if any. Works outside the provider, where it is
 * undefined. Opening links lives in `./links` so this module stays free of
 * runtime `react-native` imports.
 */
export function useNativeLinkAdapter(): NativeLinkAdapter | undefined {
  return useContext(NativeEnvironmentContext)?.adapters.links;
}
