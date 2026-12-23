const VITE_PRELOAD_RECOVERY_STORAGE_KEY = "opengeni:vite-preload-recovery-build";

type PreloadRecoveryTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;
type PreloadRecoveryStorage = Pick<Storage, "getItem" | "setItem">;
type SessionStorageOwner = Pick<Window, "sessionStorage">;

export type VitePreloadRecoveryOptions = {
  target: PreloadRecoveryTarget;
  storage: PreloadRecoveryStorage;
  buildId: string;
  reload: () => void;
};

export function availableSessionStorage(owner: SessionStorageOwner): Storage | null {
  try {
    return owner.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Take the tab's one recovery reload for this build. False when it was
 * already used, or can't be recorded: reloading again could loop on a broken
 * asset.
 */
export function claimVitePreloadRecovery(
  storage: PreloadRecoveryStorage,
  buildId: string,
): boolean {
  try {
    if (storage.getItem(VITE_PRELOAD_RECOVERY_STORAGE_KEY) === buildId) return false;
    storage.setItem(VITE_PRELOAD_RECOVERY_STORAGE_KEY, buildId);
    return true;
  } catch {
    return false;
  }
}

/**
 * How long after `beforeunload` a failed load still counts as the navigation's
 * doing. The browser cuts loads off as the navigation starts, so this only
 * covers a busy main thread; a navigation that ends up staying (a download)
 * gets the usual recovery back soon.
 */
const LEAVING_MS = 2_000;

/**
 * Firefox and Safari cut off lazy imports and stylesheets that are still
 * loading the moment the page starts to leave, and Vite reports each one as a
 * failed load. Reloading for it would replace the navigation itself, so a link,
 * a sign-in or a checkout opened while part of the page was still loading would
 * only reload the page. Keep those failures from the listeners installed after
 * this one: nothing is reported and the one recovery reload is not spent.
 *
 * Returns whether the document is leaving, for reports made further on.
 */
export function installLeavingPreloadErrorFilter({
  target,
  now = () => performance.now(),
}: {
  target: PreloadRecoveryTarget;
  now?: () => number;
}): { leaving: () => boolean; uninstall: () => void } {
  let leftAt: number | null = null;
  const leaving = () => leftAt !== null && now() - leftAt < LEAVING_MS;
  const onLeave = () => {
    leftAt = now();
  };
  // Back from the back/forward cache.
  const onShow = () => {
    leftAt = null;
  };
  const onPreloadError: EventListener = (event) => {
    if (leaving()) event.stopImmediatePropagation();
  };
  target.addEventListener("beforeunload", onLeave);
  target.addEventListener("pageshow", onShow);
  target.addEventListener("vite:preloadError", onPreloadError);
  return {
    leaving,
    uninstall: () => {
      target.removeEventListener("beforeunload", onLeave);
      target.removeEventListener("pageshow", onShow);
      target.removeEventListener("vite:preloadError", onPreloadError);
    },
  };
}

/**
 * Keep a failed idle page warm-up (`warmAppPages`) away from the chunk-load
 * report and the reload below: the person did not ask for that page, whose
 * code loads, and recovers, on its first visit (the warm-up fetches a missed
 * stylesheet again itself). Install it before them. While a warm-up runs,
 * `hold` keeps each failure back for a moment; one that is not the warm-up's
 * own goes on to them as a new event.
 */
export function installWarmupPreloadErrorFilter({
  target,
  hold,
}: {
  target: PreloadRecoveryTarget & Pick<EventTarget, "dispatchEvent">;
  hold: (error: unknown, release: () => void) => boolean;
}): () => void {
  const released = new WeakSet<Event>();
  const onPreloadError: EventListener = (event) => {
    if (released.has(event)) return;
    // Vite puts the import error on the event as `payload`.
    const payload = (event as Event & { payload?: unknown }).payload;
    const held = hold(payload, () => {
      const again = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
        payload,
      });
      released.add(again);
      target.dispatchEvent(again);
    });
    if (held) event.stopImmediatePropagation();
  };
  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}

/**
 * Recover a page that still references hashed assets removed by a newer
 * deployment. Vite emits this event before a rejected lazy import reaches
 * React, so one guarded reload can fetch the current HTML and asset manifest.
 * This is the last resort: deployed web servers keep serving previous builds'
 * assets (docs/deployment.md, "Web assets across rollouts").
 */
export function installVitePreloadRecovery({
  target,
  storage,
  buildId,
  reload,
}: VitePreloadRecoveryOptions): () => void {
  const onPreloadError: EventListener = (event) => {
    if (!claimVitePreloadRecovery(storage, buildId)) return;
    event.preventDefault();
    reload();
  };

  target.addEventListener("vite:preloadError", onPreloadError);
  return () => target.removeEventListener("vite:preloadError", onPreloadError);
}

export function currentViteBuildId(document: Document): string {
  const entryScripts = Array.from(
    document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]'),
  ).map((script) => script.src);
  return entryScripts.join("|") || document.baseURI;
}
