import { listenToPage } from "./page-listener";

/**
 * Run `listener` as the page is closed, reloaded or navigated away from. React
 * does not unmount anything then, so an edit still waiting to be saved has to
 * go out here, in a request that outlives the page (`keepalive`). Native apps
 * have no such page.
 */
export function onPageLeave(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  return listenToPage(window, "pagehide", listener);
}
