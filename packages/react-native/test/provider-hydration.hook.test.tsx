import { describe, expect, test } from "bun:test";
import { mountWithRealScheduling, registerDom } from "../../react/test/render-hook";
import type { NativeLifecycleState, OpenGeniReactNativeAdapters } from "../src/adapters";
import { OpenGeniReactNativeProvider } from "../src/environment";

registerDom();
// The provider replaces the global `document` while it is mounted.
const page = document.body;

function fixture(failures: number) {
  const listeners = new Set<(state: NativeLifecycleState) => void>();
  const reads = { count: 0 };
  const adapters: OpenGeniReactNativeAdapters = {
    lifecycle: {
      currentState: () => "active",
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
    persistence: {
      hydrate: async () => {
        reads.count += 1;
        if (reads.count <= failures) throw new Error("storage is locked");
      },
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
  const emit = (state: NativeLifecycleState) => {
    for (const listener of [...listeners]) listener(state);
  };
  return { adapters, reads, emit };
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

describe("opening when saved data can't be read", () => {
  test("tries again by itself and then opens", async () => {
    const { adapters, reads } = fixture(1);
    const view = mountWithRealScheduling(
      <OpenGeniReactNativeProvider adapters={adapters} loadingFallback="loading">
        ready-by-retry
      </OpenGeniReactNativeProvider>,
    );
    try {
      const shown = () => page.textContent ?? "";
      expect(await until(() => reads.count === 1, 1_000)).toBe(true);
      expect(shown()).not.toContain("ready-by-retry");
      expect(await until(() => shown().includes("ready-by-retry"), 4_000)).toBe(true);
      expect(reads.count).toBe(2);
    } finally {
      await view.unmount();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });

  test("tries again at once when the app is opened, and stops after closing", async () => {
    const { adapters, reads, emit } = fixture(3);
    const view = mountWithRealScheduling(
      <OpenGeniReactNativeProvider adapters={adapters}>never</OpenGeniReactNativeProvider>,
    );
    expect(await until(() => reads.count === 1, 1_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    emit("active");
    expect(await until(() => reads.count === 2, 300)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(reads.count).toBe(2);
  });
});
