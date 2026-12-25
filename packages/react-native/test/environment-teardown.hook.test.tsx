import { expect, test } from "bun:test";
import { useDocumentForeground } from "../../react/src/hooks/use-foreground-visibility";
import { usePageLiveActivity } from "../../react/src/hooks/internal";
import { subscribePageWake } from "../../react/src/hooks/page-wake";
import { onPageLeave } from "../../react/src/lib/page-leave";
import { registerDom, renderHook } from "../../react/test/render-hook";
import type { OpenGeniReactNativeAdapters } from "../src/adapters";
import { installOpenGeniReactNativeEnvironment } from "../src/environment";

registerDom();

const adapters: OpenGeniReactNativeAdapters = {
  lifecycle: { currentState: () => "active", subscribe: () => () => undefined },
  persistence: {
    hydrate: async () => undefined,
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
    clear: () => undefined,
    flush: async () => undefined,
    invalidate: async () => undefined,
  },
  crypto: { randomUUID: () => crypto.randomUUID(), sha256Hex: async () => "00".repeat(32) },
  files: {
    pickDocuments: async () => [],
    pickImages: async () => [],
    readBytes: async () => new Uint8Array(),
  },
  fetch: globalThis.fetch,
};

/**
 * Subscribe on an app that has no `document` and no window events of its own,
 * take the environment down first, as a host does on sign-out, and then
 * unsubscribe. Returns what the unsubscribe threw, or null.
 */
async function cleanupErrorAfterTeardown(
  subscribe: () => () => void,
  lockedWindow: boolean,
): Promise<unknown> {
  const names = ["document", "window"] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name)!);
  const bareWindow = {};
  Reflect.deleteProperty(globalThis, "document");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    enumerable: true,
    writable: !lockedWindow,
    value: bareWindow,
  });
  try {
    const installed = installOpenGeniReactNativeEnvironment(adapters);
    const unsubscribe = subscribe();
    installed.cleanup();
    expect(typeof document).toBe("undefined");
    expect(Reflect.get(bareWindow, "removeEventListener")).toBeUndefined();
    unsubscribe();
    return null;
  } catch (error) {
    return error;
  } finally {
    names.forEach((name, index) => Object.defineProperty(globalThis, name, before[index]!));
  }
}

for (const lockedWindow of [false, true]) {
  const host = lockedWindow ? "a window nothing can replace" : "a replaceable window";
  test(`page listeners detach after the environment is gone, with ${host}`, async () => {
    expect(
      await cleanupErrorAfterTeardown(() => subscribePageWake(() => undefined), lockedWindow),
    ).toBeNull();
    expect(
      await cleanupErrorAfterTeardown(() => onPageLeave(() => undefined), lockedWindow),
    ).toBeNull();
  });
}

for (const [name, useHook] of [
  ["usePageLiveActivity", () => usePageLiveActivity()],
  ["useDocumentForeground", () => useDocumentForeground()],
] as const) {
  test(`${name} unmounts after the environment is gone`, async () => {
    const installed = installOpenGeniReactNativeEnvironment(adapters);
    const nativeDocument = globalThis.document;
    const removed: string[] = [];
    const remove = nativeDocument.removeEventListener;
    nativeDocument.removeEventListener = (type: string, listener: unknown) => {
      removed.push(type);
      Reflect.apply(remove, nativeDocument, [type, listener]);
    };
    // The renderer creates its container through the page's own document.
    installed.cleanup();
    const page = globalThis.document;
    const previousCreate = Reflect.get(nativeDocument, "createElement");
    Reflect.set(nativeDocument, "createElement", page.createElement.bind(page));
    Reflect.set(nativeDocument, "body", page.body);
    Reflect.set(globalThis, "document", nativeDocument);
    try {
      const view = await renderHook(useHook, undefined);
      Reflect.set(globalThis, "document", page);
      await view.unmount();
      expect(removed).toEqual(["visibilitychange"]);
    } finally {
      Reflect.set(globalThis, "document", page);
      Reflect.set(nativeDocument, "createElement", previousCreate);
    }
  });
}
