/**
 * Run by environment.test.ts in a process of its own: a window as React Native
 * 0.88 defines it, the global object itself, which nothing can replace
 * afterwards, with the event target Expo's runtime gives it.
 */
import { installOpenGeniReactNativeEnvironment } from "../../src/environment";

const host = new EventTarget();
const hostAdd = host.addEventListener.bind(host);
const hostRemove = host.removeEventListener.bind(host);
Object.assign(globalThis, { addEventListener: hostAdd, removeEventListener: hostRemove });
Object.defineProperty(globalThis, "window", {
  value: globalThis,
  enumerable: true,
  writable: false,
  configurable: false,
});

let state: "active" | "background" = "active";
const lifecycle = new Set<(next: typeof state) => void>();
const network = new Set<(online: boolean) => void>();
const installed = installOpenGeniReactNativeEnvironment({
  lifecycle: {
    currentState: () => state,
    subscribe: (listener) => {
      lifecycle.add(listener);
      return () => lifecycle.delete(listener);
    },
  },
  network: {
    subscribe: (listener) => {
      network.add(listener);
      return () => network.delete(listener);
    },
  },
  persistence: {
    hydrate: async () => undefined,
    getItem: (key) => `saved ${key}`,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
    flush: async () => undefined,
    invalidate: async () => undefined,
  },
  crypto: {
    randomUUID: () => "00000000-0000-4000-8000-000000000000",
    sha256Hex: async () => "00".repeat(32),
  },
  files: {
    pickDocuments: async () => [],
    pickImages: async () => [],
    readBytes: async () => new Uint8Array(),
  },
  fetch: globalThis.fetch,
});

const seen: string[] = [];
const record = (event: Event) => void seen.push(event.type);
const types = ["online", "offline", "pageshow", "host-only"];
for (const type of types) window.addEventListener(type, record);
for (const listener of network) listener(false);
for (const listener of network) listener(true);
for (const next of ["background", "active"] as const) {
  state = next;
  for (const listener of lifecycle) listener(next);
}
host.dispatchEvent(new Event("host-only"));
const storage = window.sessionStorage.getItem("draft");
for (const type of types) window.removeEventListener(type, record);
host.dispatchEvent(new Event("host-only"));

installed.cleanup();
console.log(
  JSON.stringify({
    seen,
    storage,
    windowKept: window === (globalThis as unknown),
    listenersRestored:
      globalThis.addEventListener === hostAdd && globalThis.removeEventListener === hostRemove,
    storageRemoved: !("sessionStorage" in globalThis),
    documentRemoved: !("document" in globalThis),
  }),
);
