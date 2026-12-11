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

type PageImport = () => Promise<unknown>;
/** A stylesheet a warm-up missed: its current link and how often it was fetched again. */
type MissedStylesheet = { link: HTMLLinkElement; tries: number; loading: Promise<boolean> | null };

let warmupsInFlight = 0;
const heldFailures = new Set<{ error: unknown }>();
/** Stylesheet links that failed to load while a warm-up ran. */
const missedStylesheets = new Set<HTMLLinkElement>();
/** Fresh copies already being fetched again, so they are not counted twice. */
const refetching = new WeakSet<HTMLLinkElement>();
let watchingStylesheets = false;
/** Per page import, the stylesheets its warm-up missed that are still missing. */
const unstyledPages = new Map<PageImport, Set<MissedStylesheet>>();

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
 * place, as Vite would have added it; true once it has loaded.
 */
function fetchStylesheetAgain(
  missed: MissedStylesheet,
  owner: Set<MissedStylesheet>,
): Promise<boolean> {
  if (missed.loading) return missed.loading;
  if (!missed.link.isConnected) {
    owner.delete(missed);
    return Promise.resolve(true);
  }
  missed.tries += 1;
  const fresh = missed.link.cloneNode() as HTMLLinkElement;
  refetching.add(fresh);
  const loading = new Promise<boolean>((resolve) => {
    fresh.addEventListener("load", () => resolve(true), { once: true });
    fresh.addEventListener("error", () => resolve(false), { once: true });
  }).then((loaded) => {
    missed.loading = null;
    if (loaded) owner.delete(missed);
    return loaded;
  });
  missed.loading = loading;
  missed.link.replaceWith(fresh);
  missed.link = fresh;
  return loading;
}

/** Fetch a missed stylesheet again once the browser is online and idle, a few times. */
function retryStylesheet(
  missed: MissedStylesheet,
  owner: Set<MissedStylesheet>,
  whenIdle: (task: () => void) => void,
): void {
  const later = (task: () => void) => {
    if (navigator.onLine === false) window.addEventListener("online", task, { once: true });
    else whenIdle(task);
  };
  later(() => {
    void fetchStylesheetAgain(missed, owner).then((loaded) => {
      if (!loaded && missed.tries < STYLESHEET_TRIES) retryStylesheet(missed, owner, whenIdle);
    });
  });
}

/**
 * A page's import, for both its warm-up and the router. Opening a page whose
 * stylesheets its warm-up missed first fetches them again and waits for them.
 * If they still fail, that goes the way Vite reports a failed load, so the
 * app's usual reload recovers the page.
 */
export function warmablePageImport<T>(importer: () => Promise<T>): () => Promise<T> {
  const load = async (): Promise<T> => {
    const module = await importer();
    const missed = unstyledPages.get(load);
    if (!missed || missed.size === 0) return module;
    const loaded = await Promise.all(
      Array.from(missed, (stylesheet) => fetchStylesheetAgain(stylesheet, missed)),
    );
    if (loaded.every(Boolean)) return module;
    const [failed] = missed;
    const error = new Error(`Unable to preload CSS for ${failed?.link.href ?? "a page"}`);
    // As Vite's import helper does: a listener that cancels it reloads the page.
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: error,
    });
    window.dispatchEvent(event);
    if (!event.defaultPrevented) throw error;
    return module;
  };
  return load;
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
        if (missedStylesheets.size > 0) {
          const owner = unstyledPages.get(page.load) ?? new Set<MissedStylesheet>();
          unstyledPages.set(page.load, owner);
          for (const link of missedStylesheets) {
            const missed: MissedStylesheet = { link, tries: 0, loading: null };
            owner.add(missed);
            retryStylesheet(missed, owner, host.whenIdle);
          }
          missedStylesheets.clear();
        }
        host.whenIdle(() => warm(index + 1));
      });
  };
  host.whenIdle(() => warm(0));
}
