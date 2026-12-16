import { desktopBridge } from "./desktop";

type WarmablePage = {
  /** The page module's own import, from `warmablePageImport`. */
  load: (() => Promise<unknown>) & { warmOnly?: () => Promise<unknown> };
  /** The router's lazy page, handed the module once it has loaded. */
  page: { preload?: (() => unknown) | undefined };
};

const QUIET_MS = 1_500;
const INPUT_EVENTS = ["pointerdown", "touchstart", "scroll", "wheel", "keydown"] as const;
const STYLESHEET_TRIES = 3;
/** How long a navigation waits for missed stylesheets fetched again. */
const RESTORE_WAIT_MS = 2_500;

/**
 * A stylesheet a warm-up missed: its current link, how often it was fetched
 * again, the fetch under way, and whether that fetch outlasted a navigation's wait.
 */
type MissedStylesheet = {
  link: HTMLLinkElement;
  tries: number;
  loading: Promise<boolean> | null;
  stalled: boolean;
};

let warmupsInFlight = 0;
/** The warm-up fetching a page's code right now, settled once its misses are kept. */
let warmupFetch: { page: PageImport; done: Promise<unknown>; late: boolean } | null = null;
const heldFailures = new Set<{ error: unknown }>();
/** Stylesheet links that failed to load while a warm-up ran. */
const missedStylesheets = new Set<HTMLLinkElement>();
/** Fresh copies already being fetched again, so they are not counted twice. */
const refetching = new WeakSet<HTMLLinkElement>();
let watchingStylesheets = false;
/**
 * Stylesheets warm-ups missed that are still missing. Pages share
 * stylesheets, and Vite asks for each one once, so a page warmed or opened
 * after a miss can't tell whether it needed one: `sharingPages` fetches them
 * all again when opened. `ownMisses` are those a page's own warm-up missed.
 */
const stillMissing = new Set<MissedStylesheet>();
type PageImport = () => Promise<unknown>;
const ownMisses = new WeakMap<PageImport, MissedStylesheet[]>();
const sharingPages = new WeakSet<PageImport>();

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
  window.addEventListener("online", () => void restoreMissedStylesheets());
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
function fetchStylesheetAgain(missed: MissedStylesheet): Promise<boolean> {
  // Already back, for example when a page opened before an idle retry ran.
  if (!stillMissing.has(missed)) return Promise.resolve(true);
  if (missed.loading) return missed.loading;
  if (!missed.link.isConnected) {
    stillMissing.delete(missed);
    return Promise.resolve(true);
  }
  missed.tries += 1;
  missed.stalled = false;
  const fresh = missed.link.cloneNode() as HTMLLinkElement;
  refetching.add(fresh);
  const loading = new Promise<boolean>((resolve) => {
    fresh.addEventListener("load", () => resolve(true), { once: true });
    fresh.addEventListener("error", () => resolve(false), { once: true });
  }).then((loaded) => {
    missed.loading = null;
    if (loaded) stillMissing.delete(missed);
    return loaded;
  });
  missed.loading = loading;
  missed.link.replaceWith(fresh);
  missed.link = fresh;
  return loading;
}

/** Fetch a missed stylesheet again once the browser is online and idle, a few times. */
function retryStylesheet(missed: MissedStylesheet, whenIdle: (task: () => void) => void): void {
  const later = (task: () => void) => {
    if (navigator.onLine === false) window.addEventListener("online", task, { once: true });
    else whenIdle(task);
  };
  later(() => {
    if (!stillMissing.has(missed)) return;
    void fetchStylesheetAgain(missed).then((loaded) => {
      if (!loaded && missed.tries < STYLESHEET_TRIES) retryStylesheet(missed, whenIdle);
    });
  });
}

/** Keep the stylesheets that failed during a warm-up, and retry them when idle. */
function keepMissedStylesheets(whenIdle: (task: () => void) => void): MissedStylesheet[] {
  const kept: MissedStylesheet[] = [];
  for (const link of missedStylesheets) {
    const missed: MissedStylesheet = { link, tries: 0, loading: null, stalled: false };
    stillMissing.add(missed);
    kept.push(missed);
    retryStylesheet(missed, whenIdle);
  }
  missedStylesheets.clear();
  return kept;
}

/**
 * For a host's navigations and the browser coming back online: fetch again
 * every stylesheet a warm-up missed that is still missing. Other pages and
 * panels share them, and Vite never asks for them again. Null when none is
 * missing. Otherwise it waits a short while at most, so a stalled connection
 * never holds a navigation (the fetches carry on), and settles "restored"
 * once all are back, "failed" if one failed, or "pending" if some are still
 * loading. With `probe`, a failure also asks the server whether that
 * stylesheet is gone: "gone" then settles at once. The fetches and that
 * question share one deadline.
 */
export function restoreMissedStylesheets(probe?: {
  signal: AbortSignal;
}): Promise<StylesheetRestore> | null {
  if (stillMissing.size === 0) return null;
  // Fetches that already outlasted one wait aren't waited on again; they carry on.
  const missed = Array.from(stillMissing).filter(
    (stylesheet) => !(stylesheet.loading && stylesheet.stalled),
  );
  if (missed.length === 0) return null;
  let failed = false;
  let goneCheck: Promise<boolean> | null = null;
  // The gone check stops with the navigation, or at the deadline.
  const probing = probe ? new AbortController() : null;
  const stopProbing = () => probing?.abort();
  if (probe?.signal.aborted) stopProbing();
  else probe?.signal.addEventListener("abort", stopProbing, { once: true });
  let confirmGone!: (outcome: "gone") => void;
  const gone = new Promise<"gone">((resolve) => {
    confirmGone = resolve;
  });
  const fetched = Promise.all(
    missed.map((stylesheet) =>
      fetchStylesheetAgain(stylesheet).then((loaded) => {
        if (loaded) return;
        failed = true;
        // Ask at once; only a confirmed "gone" cuts the wait short.
        if (probing && !goneCheck) {
          goneCheck = missedStylesheetGone(probing.signal);
          void goneCheck.then((isGone) => isGone && confirmGone("gone"));
        }
      }),
    ),
  );
  const answered = fetched.then(async (): Promise<StylesheetRestore> => {
    if (!failed) return stillMissing.size === 0 || missed.every(isBack) ? "restored" : "pending";
    return goneCheck && (await goneCheck) ? "gone" : "failed";
  });
  // One deadline from the start, for the fetches and the gone check alike.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<StylesheetRestore>((resolve) => {
    timer = setTimeout(() => {
      for (const stylesheet of missed) if (stylesheet.loading) stylesheet.stalled = true;
      resolve(failed ? "failed" : "pending");
    }, RESTORE_WAIT_MS);
  });
  return Promise.race([answered, gone, deadline]).finally(() => {
    clearTimeout(timer);
    stopProbing();
    probe?.signal.removeEventListener("abort", stopProbing);
  });
}

export type StylesheetRestore = "restored" | "failed" | "gone" | "pending";

function isBack(stylesheet: MissedStylesheet): boolean {
  return !stillMissing.has(stylesheet);
}

/**
 * Whether the server says a missed stylesheet is gone (404 or 410): this
 * tab's build is no longer served, so a reload, not a retry, recovers it. An
 * outage (an error status, offline, aborted) is not that. The caller bounds
 * the wait.
 */
function missedStylesheetGone(signal: AbortSignal): Promise<boolean> {
  const hrefs = Array.from(stillMissing, (stylesheet) => stylesheet.link.href);
  if (hrefs.length === 0) return Promise.resolve(false);
  // True as soon as one is gone, so an unanswered probe doesn't hide it.
  return firstAnswer(
    hrefs.map((href) =>
      fetch(href, { method: "HEAD", cache: "no-store", signal }).then(
        (response) => response.status === 404 || response.status === 410,
        () => false,
      ),
    ),
    (isGone) => isGone,
    false,
  );
}

/** The first answer `decides` accepts, or `otherwise` once all answered without one. */
function firstAnswer(
  answers: Promise<boolean>[],
  decides: (answer: boolean) => boolean,
  otherwise: boolean,
): Promise<boolean> {
  return new Promise((resolve) => {
    let pending = answers.length;
    if (pending === 0) resolve(otherwise);
    for (const answer of answers) {
      void answer.then((value) => {
        if (decides(value)) resolve(value);
        else if (--pending === 0) resolve(otherwise);
      });
    }
  });
}

/** `promise`, or null once a navigation has waited long enough for it. */
function briefly<T>(promise: Promise<T>, onLate?: () => void): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      onLate?.();
      resolve(null);
    }, RESTORE_WAIT_MS);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * A page's import, for both its warm-up and the router. Opening a warmed page
 * first waits for a warm-up fetching code right then: Vite asks for each
 * stylesheet once, so the page's import can finish before a stylesheet the
 * warm-up asked for fails. Then the stylesheets the page may need that are
 * still missing are fetched again, and the page waits for them. If those its
 * own warm-up missed still fail, that goes the way Vite reports a failed load,
 * so the app's usual reload recovers the page; a shared one that fails is left
 * to the host's navigations (`restoreMissedStylesheets`) and the retries. The
 * warm-up itself only fetches the code (`warmOnly`).
 */
export function warmablePageImport<T>(
  importer: () => Promise<T>,
): (() => Promise<T>) & { warmOnly: () => Promise<T> } {
  const load = async (): Promise<T> => {
    const warming = warmupFetch;
    const module = await importer();
    // Its own warm-up in full, as Vite waits for a page's stylesheets; another
    // page's only briefly, and once.
    if (warming?.page === load) await warming.done;
    else if (warming && !warming.late)
      await briefly(warming.done, () => {
        warming.late = true;
      });
    if (stillMissing.size === 0) return module;
    const own = ownMisses.get(load) ?? [];
    const mayShare = warming !== null || sharingPages.has(load);
    // Its own, as Vite waits for a page's stylesheets; shared ones briefly.
    await Promise.all([
      Promise.all(own.map(fetchStylesheetAgain)),
      mayShare ? restoreMissedStylesheets() : null,
    ]);
    const failed = own.find((stylesheet) => stillMissing.has(stylesheet));
    if (!failed) return module;
    const error = new Error(`Unable to preload CSS for ${failed.link.href}`);
    // As Vite's import helper does: a listener that cancels it reloads the page.
    const event = Object.assign(new Event("vite:preloadError", { cancelable: true }), {
      payload: error,
    });
    window.dispatchEvent(event);
    if (!event.defaultPrevented) throw error;
    return module;
  };
  return Object.assign(load, { warmOnly: importer });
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
    // on its first visit; a stylesheet it missed is fetched again. While a
    // missed stylesheet is still missing, the page is left for its first
    // visit too, which fetches the stylesheet again before it draws.
    warmupsInFlight += 1;
    const fetched = Promise.resolve()
      .then(() => (page.load.warmOnly ?? page.load)())
      .then(
        () => true,
        (error: unknown) => {
          claimWarmupFailure(error);
          return false;
        },
      )
      .then((loaded) => {
        // Vite settles an import only once all its stylesheets have loaded
        // or failed, so every miss is noted by now.
        const kept = keepMissedStylesheets(host.whenIdle);
        if (!loaded) ownMisses.set(page.load, kept);
        else if (stillMissing.size > 0) sharingPages.add(page.load);
        return loaded;
      });
    const current = { page: page.load, done: fetched, late: false };
    warmupFetch = current;
    void fetched
      .then((loaded) => {
        if (warmupFetch === current) warmupFetch = null;
        return loaded && stillMissing.size === 0 ? page.page.preload?.() : undefined;
      })
      .catch((error: unknown) => {
        claimWarmupFailure(error);
      })
      .then(() => {
        warmupsInFlight -= 1;
        keepMissedStylesheets(host.whenIdle);
        host.whenIdle(() => warm(index + 1));
      });
  };
  host.whenIdle(() => warm(0));
}
