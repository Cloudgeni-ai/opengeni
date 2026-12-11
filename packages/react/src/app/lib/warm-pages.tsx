import { desktopBridge } from "./desktop";

type WarmablePage = {
  /** The page module's own import. */
  load: () => Promise<unknown>;
  /** The router's lazy page, handed the module once it has loaded. */
  page: { preload?: (() => unknown) | undefined };
};

const QUIET_MS = 1_500;
const INPUT_EVENTS = ["pointerdown", "touchstart", "scroll", "wheel", "keydown"] as const;
const STYLESHEET_TRIES = 3;

let warmupsInFlight = 0;
const heldFailures = new Set<{ error: unknown }>();
/** Stylesheet links that failed to load while a warm-up ran. */
const missedStylesheets = new Set<HTMLLinkElement>();
/** Fresh copies already being fetched again, so they are not counted twice. */
const refetching = new WeakSet<HTMLLinkElement>();
let watchingStylesheets = false;

/**
 * For a host's failed-lazy-load listener: while a warm-up is fetching a page,
 * hold `error` for a moment. The warm-up's own failure is claimed below and
 * dropped: the person did not ask for that page. Its code loads, and recovers,
 * on its first visit, and a stylesheet it missed is fetched again below. Any
 * other failure (a panel the person opened) is handed to `release` right after.
 * Returns false when nothing is warming, so the host handles the failure as
 * usual (`apps/web/src/lib/vite-preload-recovery.ts`).
 */
export function holdDuringPageWarmup(error: unknown, release: () => void): boolean {
  if (warmupsInFlight === 0) return false;
  const held = { error };
  heldFailures.add(held);
  // A failed import hands its error to the warm-up's catch below in the same
  // round of promise callbacks, so whatever is still held after it is not the
  // warm-up's.
  setTimeout(() => {
    if (heldFailures.delete(held)) release();
  }, 0);
  return true;
}

/** Claim one held failure: the warm-up's own. */
function claimWarmupFailure(error: unknown): void {
  for (const held of heldFailures) {
    if (held.error !== error) continue;
    heldFailures.delete(held);
    return;
  }
}

/**
 * Note each stylesheet that fails while a warm-up runs. Vite reports only the
 * first of a page's failed stylesheets, so the warm-up's error can't name them
 * all. Load errors don't bubble, but the capture phase sees them.
 */
function watchStylesheets(): void {
  if (watchingStylesheets || typeof document === "undefined") return;
  watchingStylesheets = true;
  document.addEventListener(
    "error",
    (event) => {
      const link = event.target;
      if (
        warmupsInFlight > 0 &&
        link instanceof HTMLLinkElement &&
        link.rel === "stylesheet" &&
        !refetching.has(link)
      ) {
        missedStylesheets.add(link);
      }
    },
    { capture: true },
  );
}

/**
 * Vite asks for each stylesheet once, so one that failed during a warm-up
 * would leave its page unstyled for the visit. Put a fresh copy of its link in
 * place once the browser is online and idle, as Vite would have added it.
 */
function refetchStylesheet(link: HTMLLinkElement, whenIdle: (task: () => void) => void): void {
  let current = link;
  let tries = 0;
  const later = (task: () => void) => {
    if (navigator.onLine === false) window.addEventListener("online", task, { once: true });
    else whenIdle(task);
  };
  const retry = () => {
    if (!current.isConnected) return;
    tries += 1;
    const fresh = current.cloneNode() as HTMLLinkElement;
    refetching.add(fresh);
    fresh.addEventListener(
      "error",
      () => {
        if (tries < STYLESHEET_TRIES) later(retry);
      },
      { once: true },
    );
    current.replaceWith(fresh);
    current = fresh;
  };
  later(retry);
}

/**
 * Safari has no idle callback: run `task` once the person has not touched,
 * scrolled or typed for a moment, so warming never competes with a scroll.
 */
function whenQuiet(task: () => void): void {
  let timer = 0;
  const run = () => {
    for (const type of INPUT_EVENTS) window.removeEventListener(type, reset, { capture: true });
    task();
  };
  function reset() {
    window.clearTimeout(timer);
    timer = window.setTimeout(run, QUIET_MS);
  }
  for (const type of INPUT_EVENTS) {
    window.addEventListener(type, reset, { capture: true, passive: true });
  }
  reset();
}

type WarmHost = {
  /** The desktop app always warms: it is one long-lived window. */
  desktop: boolean;
  /** The browser asks to save data (`navigator.connection.saveData`). */
  saveData: boolean;
  /** Runs `task` when the page is idle. */
  whenIdle: (task: () => void) => void;
};

function browserWarmHost(): WarmHost {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return {
    desktop: desktopBridge !== null,
    saveData: connection?.saveData === true,
    whenIdle: (task) => {
      if (typeof window.requestIdleCallback === "function") {
        window.requestIdleCallback(task, { timeout: 3_000 });
      } else {
        whenQuiet(task);
      }
    },
  };
}

/**
 * Once the app is idle after opening, fetch the code for the pages people move
 * between, one page per idle moment, so the first visit to each one renders at
 * once instead of blanking to a loading state. The desktop app, the browser
 * and the phone browser all do this; only a browser that asks to save data
 * skips it.
 */
export function warmAppPages(
  pages: readonly WarmablePage[],
  host: WarmHost = browserWarmHost(),
): void {
  if (!host.desktop && host.saveData) return;
  watchStylesheets();
  const warm = (index: number) => {
    const page = pages[index];
    if (!page) return;
    // Fetch through the module's own import first: the router's lazy page
    // keeps a failed load and throws it on the first visit, so it is only
    // asked once the code is here. A page that fails now loads (and reports)
    // on its first visit; a stylesheet it missed is fetched again.
    warmupsInFlight += 1;
    void Promise.resolve()
      .then(page.load)
      .then(() => page.page.preload?.())
      .catch((error: unknown) => {
        claimWarmupFailure(error);
      })
      .then(() => {
        warmupsInFlight -= 1;
        const missed = Array.from(missedStylesheets);
        missedStylesheets.clear();
        for (const link of missed) refetchStylesheet(link, host.whenIdle);
        host.whenIdle(() => warm(index + 1));
      });
  };
  host.whenIdle(() => warm(0));
}
