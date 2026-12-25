import { afterEach, describe, expect, test } from "bun:test";

import { holdDuringPageWarmup, warmAppPages } from "@opengeni/react/app/lib/warm-pages";
import {
  installVitePreloadErrorReporting,
  reportCaughtClientError,
  resetChunkLoadFailureState,
  setDocumentLeaving,
} from "./client-error-reporting";
import {
  availableSessionStorage,
  installLeavingPreloadErrorFilter,
  installVitePreloadRecovery,
  installWarmupPreloadErrorFilter,
} from "./vite-preload-recovery";

// Mirrors Vite's production `__vitePreload` helper: a failed import dispatches
// a cancelable `vite:preloadError` carrying the error, then rethrows it unless
// a listener cancelled the event.
function vitePreload(target: EventTarget, baseModule: () => Promise<unknown>): Promise<unknown> {
  return baseModule().catch((error: unknown) => {
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: error,
    });
    target.dispatchEvent(event);
    if (!event.defaultPrevented) throw error;
  });
}

function recoveringTarget() {
  const target = new EventTarget();
  const counts = { reports: 0, reloads: 0 };
  installWarmupPreloadErrorFilter({ target, hold: holdDuringPageWarmup });
  target.addEventListener("vite:preloadError", () => {
    counts.reports += 1;
  });
  installVitePreloadRecovery({
    target,
    storage: memoryStorage(),
    buildId: "https://example.test/assets/app-old.js",
    reload: () => {
      counts.reloads += 1;
    },
  });
  return { target, counts };
}

/** Warm `load` once, as the app does when idle, and report when it settles. */
function warmOnce(load: () => Promise<unknown>): Promise<void> {
  return new Promise((settled) => {
    let idleMoments = 0;
    warmAppPages([{ load, page: {} }], {
      desktop: false,
      saveData: false,
      whenIdle: (task) => {
        idleMoments += 1;
        if (idleMoments === 1) setTimeout(task, 0);
        else settled();
      },
    });
  });
}

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Vite preload recovery", () => {
  test("a failed idle page warm-up neither reports, reloads nor spends the reload", async () => {
    const { target, counts } = recoveringTarget();
    await warmOnce(() =>
      vitePreload(target, () => Promise.reject(new TypeError("Failed to fetch inbox.js"))),
    );
    await macrotask();
    expect(counts).toEqual({ reports: 0, reloads: 0 });
  });

  test("a panel the person opens that fails during a warm-up still recovers", async () => {
    const { target, counts } = recoveringTarget();
    let finishWarmup!: () => void;
    const warmed = warmOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWarmup = resolve;
        }),
    );
    await macrotask();
    const panel = vitePreload(target, () =>
      Promise.reject(new TypeError("Failed to fetch files.js")),
    );
    await expect(panel).rejects.toThrow("files.js");
    await macrotask();
    // Reported and reloaded right away, without waiting for the warm-up.
    expect(counts).toEqual({ reports: 1, reloads: 1 });
    finishWarmup();
    await warmed;
  });

  test("a failed load with no warm-up running recovers as before", async () => {
    const { target, counts } = recoveringTarget();
    const page = vitePreload(target, () => Promise.reject(new TypeError("Failed to fetch x.js")));
    // Cancelled, so the import settles without throwing while the page reloads.
    expect(await page).toBeUndefined();
    expect(counts).toEqual({ reports: 1, reloads: 1 });
  });

  test("opening the page that is warming still recovers when both imports get one error", async () => {
    const { target, counts } = recoveringTarget();
    // The Inbox module throws while it loads: both imports get the same error.
    const shared = new TypeError("Inbox failed while loading");
    let failBoth!: () => void;
    const loading = new Promise<void>((resolve) => {
      failBoth = resolve;
    });
    const importInbox = () => loading.then(() => Promise.reject(shared));
    const warmed = warmOnce(() => vitePreload(target, importInbox));
    await macrotask();
    const visit = vitePreload(target, importInbox);
    failBoth();
    await expect(visit).rejects.toBe(shared);
    await warmed;
    await macrotask();
    // The warm-up claims only its own failure; the visit's goes on.
    expect(counts).toEqual({ reports: 1, reloads: 1 });
  });

  describe("a page that is leaving", () => {
    // Everything main.tsx installs, in its order, with a clock the test moves.
    function leavingTarget() {
      const target = new EventTarget();
      const navigation = new EventTarget();
      const reports: string[] = [];
      let time = 1_000;
      let reloads = 0;
      const report = (kind: string) => reports.push(kind);
      setDocumentLeaving(
        installLeavingPreloadErrorFilter({ target, navigation, now: () => time }).leaving,
      );
      installWarmupPreloadErrorFilter({ target, hold: holdDuringPageWarmup });
      installVitePreloadErrorReporting({ target, routePattern: () => "/inbox", report });
      installVitePreloadRecovery({
        target,
        storage: memoryStorage(),
        buildId: "https://example.test/assets/app.js",
        reload: () => {
          reloads += 1;
        },
      });
      const cutOff = new TypeError("Importing a module script failed.");
      return {
        target,
        navigate: (to: { sameDocument: boolean; downloadRequest?: string }) =>
          navigation.dispatchEvent(
            Object.assign(new Event("navigate", { cancelable: true }), {
              destination: { sameDocument: to.sameDocument },
              downloadRequest: to.downloadRequest ?? null,
            }),
          ),
        report,
        reports,
        reloads: () => reloads,
        pass: (ms: number) => {
          time += ms;
        },
        failLoad: () => vitePreload(target, () => Promise.reject(cutOff)),
      };
    }

    afterEach(resetChunkLoadFailureState);

    test("a load the navigation cut off neither reloads over it nor is reported", async () => {
      const page = leavingTarget();
      page.target.dispatchEvent(new Event("beforeunload"));
      const error = await page.failLoad().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(TypeError);
      // The page's error boundary then catches the same failure.
      reportCaughtClientError(error, "route_error", () => "/inbox", page.report);
      expect(page.reloads()).toBe(0);
      expect(page.reports).toEqual([]);
    });

    test("iOS sends only `navigate`: a load it cut off does not reload over it", async () => {
      const page = leavingTarget();
      page.navigate({ sameDocument: false });
      const error = await page.failLoad().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(TypeError);
      expect(page.reloads()).toBe(0);
      expect(page.reports).toEqual([]);
      // Cancelled, or a page that stayed for another reason: the recovery is back soon.
      await macrotask();
      page.pass(2_000);
      expect(await page.failLoad()).toBeUndefined();
      expect(page.reloads()).toBe(1);
      expect(page.reports).toEqual(["chunk_load"]);
    });

    test("a move inside the app or a download link leaves the recovery on", async () => {
      for (const to of [
        { sameDocument: true },
        { sameDocument: false, downloadRequest: "report.csv" },
      ]) {
        const page = leavingTarget();
        page.navigate(to);
        expect(await page.failLoad()).toBeUndefined();
        expect(page.reloads()).toBe(1);
        resetChunkLoadFailureState();
      }
    });

    test("a page that stayed after all recovers from a later failed load", async () => {
      const page = leavingTarget();
      page.target.dispatchEvent(new Event("beforeunload"));
      await expect(page.failLoad()).rejects.toThrow();
      await macrotask();
      page.pass(2_000);
      expect(await page.failLoad()).toBeUndefined();
      expect(page.reloads()).toBe(1);
      expect(page.reports).toEqual(["chunk_load"]);
    });

    test("time spent in a leave prompt does not count", async () => {
      const page = leavingTarget();
      page.target.dispatchEvent(new Event("beforeunload"));
      // The open prompt holds timers back while the clock runs on.
      page.pass(60_000);
      await expect(page.failLoad()).rejects.toThrow();
      await macrotask();
      page.pass(1_999);
      await expect(page.failLoad()).rejects.toThrow();
      expect(page.reloads()).toBe(0);
      expect(page.reports).toEqual([]);
    });

    test("a page shown again from the back/forward cache recovers at once", async () => {
      const page = leavingTarget();
      page.target.dispatchEvent(new Event("beforeunload"));
      page.target.dispatchEvent(new Event("pageshow"));
      await macrotask();
      expect(await page.failLoad()).toBeUndefined();
      expect(page.reloads()).toBe(1);
      expect(page.reports).toEqual(["chunk_load"]);
    });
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
