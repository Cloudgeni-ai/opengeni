import { openGeniConsolePath, parseOpenGeniLink } from "@opengeni/sdk";
import { OPENGENI_WEB_PATHS } from "@opengeni/sdk/app-links";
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

/** Paths on the app's origin that are not pages: its API and the Sites gateway's own. */
const NOT_A_PAGE = /^\/(?:api|_og)(?:\/|$)/iu;
/** The workspace of the page showing the link (also the phone app's views of it). */
const PAGE_WORKSPACE = /^\/(?:native-view\/)?workspaces\/([^/?#]+)/u;

/**
 * The path a link opens in this app, or null when it isn't one of its pages:
 * an absolute address on the page's origin (never the API), or a chat or
 * meeting reference (`session:<id>`, `meeting:<id>`), which belongs to the
 * workspace of the page showing it. Relative addresses are the linking
 * content's own and never count.
 */
export function appLinkPath(
  href: string,
  page: { origin: string; pathname: string },
): string | null {
  const value = href.trim();
  if (/^(?:session|meeting):/iu.test(value)) {
    const target = parseOpenGeniLink(value);
    if (target?.kind !== "session" && target?.kind !== "meeting") return null;
    const workspaceId = target.workspaceId ?? pageWorkspace(page.pathname);
    return workspaceId ? openGeniConsolePath(target, workspaceId) : null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.origin !== page.origin || url.username || url.password) return null;
  if (NOT_A_PAGE.test(url.pathname)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

function pageWorkspace(pathname: string): string | null {
  const segment = PAGE_WORKSPACE.exec(pathname)?.[1];
  if (!segment) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * {@link appLinkPath} for a chat or a workspace's home only, the pages an
 * agent links in its replies. Other pages (an artifact, which the chat's
 * dock opens itself) are left to their own handling.
 */
export function appChatLinkPath(
  href: string,
  page: { origin: string; pathname: string },
): string | null {
  if (/^(?:session|meeting):/iu.test(href.trim())) return null;
  const path = appLinkPath(href, page);
  if (!path) return null;
  const url = new URL(path, page.origin);
  return OPENGENI_WEB_PATHS.match(url.pathname, url.search) ? path : null;
}
