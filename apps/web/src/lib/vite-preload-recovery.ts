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
 * How long after the page starts to leave a failed load still counts as the navigation's
 * doing. The browser cuts loads off as the navigation starts, so this only
 * covers a busy main thread; a navigation that ends up staying (a download)
 * gets the usual recovery back soon.
 */
const LEAVING_MS = 2_000;

type LeavingNavigation = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** Whether a `navigate` event is for another document, not a move inside the app. */
function leavesDocument(event: Event): boolean {
  const { destination, downloadRequest } = event as NavigateEvent;
  return !destination.sameDocument && downloadRequest === null;
}

/** Put in front of a cut-off load's message; see `markCutOff`. */
const CUT_OFF_PREFIX = "Cut off while leaving the page: ";

/**
 * TanStack Router's lazy pages reload the document themselves when an error's
 * message starts with a browser's failed-import text. Vite rethrows this same
 * error to them, so give it another beginning. `isChunkLoadError` looks
 * anywhere in the message and still recognises it.
 */
function markCutOff(error: unknown): void {
  if (!(error instanceof Error) || error.message.startsWith(CUT_OFF_PREFIX)) return;
  try {
    error.message = CUT_OFF_PREFIX + error.message;
  } catch {
    // A read-only message: the router may still reload.
  }
}

/**
 * Firefox and Safari cut off lazy imports and stylesheets that are still
 * loading the moment the page starts to leave, and Vite reports each one as a
 * failed load. Reloading for it would replace the navigation itself, so a link,
 * a sign-in or a checkout opened while part of the page was still loading would
 * only reload the page. Keep those failures from the listeners installed after
 * this one, and from the router's own reload: nothing is reported and the one
 * recovery reload is not spent.
 *
 * Safari on iOS never sends `beforeunload`, so the page also listens for the
 * Navigation API's `navigate`, which comes before the cut-off loads fail. On an iOS
 * too old for that API, the reload can still replace a navigation.
 *
 * Returns whether the document is leaving, for reports made further on.
 */
export function installLeavingPreloadErrorFilter({
  target,
  navigation,
  now = () => performance.now(),
}: {
  target: PreloadRecoveryTarget;
  /** `window.navigation`, where the browser has it. */
  navigation?: LeavingNavigation | undefined;
  now?: () => number;
}): { leaving: () => boolean; uninstall: () => void } {
  let leftAt: number | null = null;
  const leaving = () => leftAt !== null && now() - leftAt < LEAVING_MS;
  const onLeave = () => {
    // A "Leave site?" prompt can stay open for any time and holds timers back,
    // so the wait starts once it is answered.
    leftAt = Infinity;
    setTimeout(() => {
      if (leftAt === Infinity) leftAt = now();
    }, 0);
  };
  const onNavigate: EventListener = (event) => {
    if (leavesDocument(event)) onLeave();
  };
  // Back from the back/forward cache.
  const onShow = () => {
    leftAt = null;
  };
  const onPreloadError: EventListener = (event) => {
    if (!leaving()) return;
    event.stopImmediatePropagation();
    // Vite puts the import error on the event as `payload`.
    markCutOff((event as Event & { payload?: unknown }).payload);
  };
  target.addEventListener("beforeunload", onLeave);
  navigation?.addEventListener("navigate", onNavigate);
  target.addEventListener("pageshow", onShow);
  target.addEventListener("vite:preloadError", onPreloadError);
  return {
    leaving,
    uninstall: () => {
      target.removeEventListener("beforeunload", onLeave);
      navigation?.removeEventListener("navigate", onNavigate);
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
