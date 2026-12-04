import { useSyncExternalStore } from "react";

/**
 * How the page that owns the document opens a link to one of its own pages
 * that comes from content it doesn't draw itself, such as an app (Site).
 * Opt-in: with nothing configured (an embed, another product's page), those
 * links keep the browser's own handling.
 *
 * The Opengeni web app configures it with its router, so a chat link in an
 * app opens in place like the app's own links: in the same tab in a browser
 * and inside the desktop app's window. Its phone-app views leave the page,
 * so the phone app opens the chat on its own screen.
 */
export type AppLinksConfig = {
  /** Open a path on this page's origin (`/workspaces/…`, with its query and hash). */
  open: (path: string) => void;
};

let current: AppLinksConfig | null = null;
const listeners = new Set<() => void>();

/** Configure (or clear) how this page opens its own pages linked from apps. */
export function configureAppLinks(config: AppLinksConfig | null): void {
  current = config;
  for (const listener of listeners) listener();
}

export function appLinks(): AppLinksConfig | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppLinks(): AppLinksConfig | null {
  return useSyncExternalStore(subscribe, appLinks, appLinks);
}
