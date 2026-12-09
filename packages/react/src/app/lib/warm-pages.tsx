import { desktopBridge } from "./desktop";

type WarmablePage = { preload?: (() => unknown) | undefined };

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
        // Safari has no idle callback.
        window.setTimeout(task, 1_500);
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
    let loading: Promise<unknown>;
    try {
      loading = Promise.resolve(page.preload?.());
    } catch {
      // A page that fails to load now loads (and reports) on its first visit.
      loading = Promise.resolve();
    }
    void loading.catch(() => undefined).then(() => host.whenIdle(() => warm(index + 1)));
  };
  host.whenIdle(() => warm(0));
}
