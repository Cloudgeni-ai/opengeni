import { describe, expect, test } from "bun:test";

import {
  availableSessionStorage,
  installVitePreloadRecovery,
  installWarmupPreloadErrorFilter,
} from "./vite-preload-recovery";

describe("Vite preload recovery", () => {
  test("a failed idle page warm-up neither reloads nor spends the reload", () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    let warming = true;
    let navigating = false;
    let reloads = 0;
    let reports = 0;
    installWarmupPreloadErrorFilter({
      target,
      warming: () => warming,
      navigating: () => navigating,
    });
    target.addEventListener("vite:preloadError", () => {
      reports += 1;
    });
    installVitePreloadRecovery({
      target,
      storage,
      buildId: "https://example.test/assets/app-old.js",
      reload: () => {
        reloads += 1;
      },
    });

    const warmup = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(warmup);
    // Not cancelled, so the warm-up's own import rejects and it moves on.
    expect(warmup.defaultPrevented).toBe(false);
    expect([reports, reloads]).toEqual([0, 0]);

    // While the router loads a page, the failure may be that page's.
    navigating = true;
    const duringNavigation = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(duringNavigation);
    expect(duringNavigation.defaultPrevented).toBe(true);
    expect([reports, reloads]).toEqual([1, 1]);
  });

  test("a failed load with no warm-up in flight recovers as before", () => {
    const target = new EventTarget();
    let reloads = 0;
    installWarmupPreloadErrorFilter({ target, warming: () => false, navigating: () => false });
    installVitePreloadRecovery({
      target,
      storage: memoryStorage(),
      buildId: "https://example.test/assets/app-old.js",
      reload: () => {
        reloads += 1;
      },
    });
    const event = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);
  });

  test("reports unavailable storage when the sessionStorage getter throws", () => {
    const owner = {
      get sessionStorage(): Storage {
        throw new DOMException("Access denied", "SecurityError");
      },
    };

    expect(availableSessionStorage(owner)).toBeNull();
  });

  test("reloads once for one app build and prevents the lazy import error", () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    let reloads = 0;
    installVitePreloadRecovery({
      target,
      storage,
      buildId: "https://example.test/assets/app-old.js",
      reload: () => {
        reloads += 1;
      },
    });

    const first = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(first);
    expect(first.defaultPrevented).toBe(true);
    expect(reloads).toBe(1);

    const repeated = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(repeated);
    expect(repeated.defaultPrevented).toBe(false);
    expect(reloads).toBe(1);
  });

  test("permits recovery again after the entry asset changes", () => {
    const target = new EventTarget();
    const storage = memoryStorage();
    let reloads = 0;
    installVitePreloadRecovery({
      target,
      storage,
      buildId: "https://example.test/assets/app-old.js",
      reload: () => {
        reloads += 1;
      },
    });
    target.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));

    const nextTarget = new EventTarget();
    installVitePreloadRecovery({
      target: nextTarget,
      storage,
      buildId: "https://example.test/assets/app-new.js",
      reload: () => {
        reloads += 1;
      },
    });
    nextTarget.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));

    expect(reloads).toBe(2);
  });

  test("does not risk a reload loop when session storage is unavailable", () => {
    const target = new EventTarget();
    let reloads = 0;
    installVitePreloadRecovery({
      target,
      storage: {
        getItem() {
          throw new Error("storage unavailable");
        },
        setItem() {},
      },
      buildId: "https://example.test/assets/app.js",
      reload: () => {
        reloads += 1;
      },
    });

    const event = new Event("vite:preloadError", { cancelable: true });
    target.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(reloads).toBe(0);
  });
});

function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
}
