/**
 * Which links open in place when a page configures app links (see
 * `app-links.ts`). Kept apart from that setting, which the web app loads on
 * every page, so the link parsers load only with the chats and apps that use
 * them.
 */
import { openGeniConsolePath, parseOpenGeniLink } from "@opengeni/sdk";
import { workspacePagePath } from "@opengeni/sdk/app-links";

/** The workspace of the page showing the link (also the phone app's views of it). */
const PAGE_WORKSPACE = /^\/(?:native-view\/)?workspaces\/([^/?#]+)/u;

/**
 * The path a link opens in this app, or null when it isn't one of its pages:
 * an absolute address of a workspace page or chat on the page's origin (see
 * `workspacePagePath`), or a chat or meeting reference (`session:<id>`,
 * `meeting:<id>`), which belongs to the workspace of the page showing it.
 * Relative addresses are the linking content's own and never count.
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
  return workspacePagePath(value, page.origin);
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
