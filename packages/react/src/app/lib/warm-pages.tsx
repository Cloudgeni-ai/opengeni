import { desktopBridge } from "./desktop";

type WarmablePage = {
  /** The page module's own import. */
  load: () => Promise<unknown>;
  /** The router's lazy page, handed the module once it has loaded. */
  page: { preload?: (() => unknown) | undefined };
};

const QUIET_MS = 1_500;
const INPUT_EVENTS = ["pointerdown", "touchstart", "scroll", "wheel", "keydown"] as const;

let warmupsInFlight = 0;

/**
 * True while an idle warm-up is fetching a page. The person did not ask for
 * that page, so the web app's stale-asset reload ignores a failure then
 * (`apps/web/src/lib/vite-preload-recovery.ts`); the page loads, and recovers,
 * on its first visit.
 */
export function pageWarmupInFlight(): boolean {
  return warmupsInFlight > 0;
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
  const warm = (index: number) => {
    const page = pages[index];
    if (!page) return;
    // Fetch through the module's own import first: the router's lazy page
    // keeps a failed load and throws it on the first visit, so it is only
    // asked once the code is here. A page that fails now loads (and reports)
    // on its first visit.
    warmupsInFlight += 1;
    void Promise.resolve()
      .then(page.load)
      .then(() => page.page.preload?.())
      .catch(() => undefined)
      .then(() => {
        warmupsInFlight -= 1;
        host.whenIdle(() => warm(index + 1));
      });
  };
  host.whenIdle(() => warm(0));
}
