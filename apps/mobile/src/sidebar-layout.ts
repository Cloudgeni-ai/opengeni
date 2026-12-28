import {
  isSidebarItemIcon,
  readResolvedSidebarOptions,
  readResolvedSidebarItems,
  SIDEBAR_LIVE_LIST_MOBILE_LIMIT,
  sidebarItemsShown,
  sidebarLayoutIsOlder,
  type SidebarItemIcon,
} from "@opengeni/contracts/sidebar-layout";
import type {
  ResolvedSidebarChild,
  ResolvedSidebarItem,
  SessionAvatar,
  SidebarLayoutResponse,
} from "@opengeni/sdk";

/*
 * The sidebar's links and groups (docs/sidebar-layout.md) in the side menu:
 * the same layout the web rail shows, read only here (it's changed on the web
 * Sidebar page or by agents). Groups are headed sections, like the menu's
 * projects, and live lists show at most 3 apps. An agent opens its page on
 * the web, where agents are managed.
 */

export type SidebarMenuRow =
  | {
      key: string;
      kind: "app";
      appId: string;
      path: string | null;
      label: string;
      icon?: SidebarItemIcon;
      /** The app's own icon, shown when the link has none. */
      avatar?: SessionAvatar;
    }
  | { key: string; kind: "link"; url: string; label: string; icon?: SidebarItemIcon }
  | {
      key: string;
      kind: "agent";
      agentId: string;
      label: string;
      avatar: Extract<ResolvedSidebarChild, { type: "agent" }>["avatar"];
    };

/** What an app row shows of its sidebar badge: a count, a dot, or nothing (none or muted). */
export function appRowBadge(badge: { count: number; dot: boolean; muted: boolean } | undefined): {
  count: string | null;
  dot: boolean;
} {
  if (!badge || badge.muted) return { count: null, dot: false };
  if (badge.count > 0) return { count: badge.count > 99 ? "99+" : String(badge.count), dot: false };
  return { count: null, dot: badge.dot };
}

/** A person's app badges by app; older clients and servers have none. */
export type AppBadgesClient = {
  listAppBadges?: (
    workspaceId: string,
  ) => Promise<{ badges: Array<{ appId: string; count: number; dot: boolean; muted: boolean }> }>;
};

export async function loadAppBadges(
  client: AppBadgesClient | null | undefined,
  workspaceId: string,
): Promise<Map<string, { count: number; dot: boolean; muted: boolean }>> {
  const list = client?.listAppBadges;
  if (typeof list !== "function") return new Map();
  try {
    const { badges } = await list.call(client, workspaceId);
    return new Map(Array.isArray(badges) ? badges.map((badge) => [badge.appId, badge]) : []);
  } catch {
    return new Map();
  }
}

export type SidebarMenuSection = {
  key: string;
  /** A group's or live list's name; null for top-level links. */
  heading: string | null;
  /** The group's own icon, beside its heading. */
  icon?: SidebarItemIcon;
  rows: SidebarMenuRow[];
};

/** An icon this version draws; anything else falls back to the row's usual icon. */
function iconOf(item: { icon?: string | undefined }): { icon?: SidebarItemIcon } {
  return isSidebarItemIcon(item.icon) ? { icon: item.icon } : {};
}

type AppAvatars = ReadonlyMap<string, SessionAvatar>;

function avatarOf(avatars: AppAvatars, appId: string): { avatar?: SessionAvatar } {
  const avatar = avatars.get(appId.toLowerCase());
  return avatar ? { avatar } : {};
}

function childRows(item: ResolvedSidebarChild, avatars: AppAvatars): SidebarMenuRow[] {
  switch (item.type) {
    case "app":
      return [
        {
          key: item.id,
          kind: "app",
          appId: item.appId,
          path: item.path,
          label: item.label,
          ...iconOf(item),
          ...avatarOf(avatars, item.appId),
        },
      ];
    case "link":
      // Only https links open (the server allows nothing else).
      return /^https:\/\//iu.test(item.url)
        ? [{ key: item.id, kind: "link", url: item.url, label: item.label, ...iconOf(item) }]
        : [];
    case "agent":
      return [
        {
          key: item.id,
          kind: "agent",
          agentId: item.agentId,
          label: item.label,
          avatar: item.avatar,
        },
      ];
    case "live_list":
      return item.apps
        .slice(0, Math.min(item.limit, SIDEBAR_LIVE_LIST_MOBILE_LIMIT))
        .map((app) => ({
          key: `${item.id}/${app.appId}`,
          kind: "app" as const,
          appId: app.appId,
          path: null,
          label: app.title,
          ...avatarOf(avatars, app.appId),
        }));
    default:
      return [];
  }
}

/** The layout as the side menu's sections, in order. Empty ones are left out. */
export function sidebarMenuSections(
  items: readonly ResolvedSidebarItem[] | null | undefined,
  apps?: SidebarLayoutResponse["apps"],
): SidebarMenuSection[] {
  const avatars: AppAvatars = new Map(
    (apps ?? []).flatMap((app) =>
      app.avatar ? [[app.appId.toLowerCase(), app.avatar] as const] : [],
    ),
  );
  const sections: SidebarMenuSection[] = [];
  let loose: SidebarMenuSection | null = null;
  for (const item of sidebarItemsShown(items ?? [])) {
    if (item.type === "app" || item.type === "link" || item.type === "agent") {
      // Consecutive top-level links share one unheaded section.
      if (!loose) {
        loose = { key: `links/${item.id}`, heading: null, rows: [] };
        sections.push(loose);
      }
      loose.rows.push(...childRows(item, avatars));
      continue;
    }
    loose = null;
    const children = item.type === "group" ? item.items : [item];
    const rows = children.flatMap((child) => childRows(child, avatars));
    if (rows.length)
      sections.push({
        key: item.id,
        heading: item.label,
        rows,
        ...(item.type === "group" ? iconOf(item) : {}),
      });
  }
  return sections.filter((section) => section.rows.length > 0);
}

/** Lenient, as every client must be: item types this version doesn't know are left out. */
export function readSidebarLayout(value: SidebarLayoutResponse): SidebarLayoutResponse {
  return {
    ...value,
    items: readResolvedSidebarItems(value?.items) as SidebarLayoutResponse["items"],
  };
}

/** The built-in entries the layout hides (`hiddenNavEntries`); none until it loads. */
export function sidebarHiddenEntries(layout: SidebarLayoutResponse | null | undefined): string[] {
  return readResolvedSidebarOptions(layout?.options).hiddenNavEntries;
}

export type SidebarLinkIconClient = {
  getSidebarLinkIcon?: (workspaceId: string, url: string) => Promise<Blob | null>;
};

/*
 * Outside links without an icon show their site's icon, read through the API
 * (as on the web) once per site and workspace for the app's lifetime. A site
 * without one, a failed read or a server without the route keeps the arrow.
 */
const linkIcons = new Map<string, Promise<string | null>>();

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

export function loadSidebarLinkIcon(
  client: SidebarLinkIconClient | null | undefined,
  workspaceId: string,
  url: string,
  toDataUrl: (blob: Blob) => Promise<string | null> = blobToDataUrl,
): Promise<string | null> {
  const getIcon = client?.getSidebarLinkIcon;
  if (typeof getIcon !== "function") return Promise.resolve(null);
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return Promise.resolve(null);
  }
  const key = `${workspaceId}\n${origin}`;
  let entry = linkIcons.get(key);
  if (!entry) {
    entry = Promise.resolve()
      .then(() => getIcon.call(client, workspaceId, url))
      .then((blob) => (blob ? toDataUrl(blob) : null))
      .catch(() => null);
    linkIcons.set(key, entry);
  }
  return entry;
}

type SidebarClient = {
  getSidebarLayout?: (workspaceId: string) => Promise<SidebarLayoutResponse>;
};

/*
 * The last layout per account and workspace, for the app's lifetime, so the
 * menu paints at once and refreshes quietly behind. Reads can overlap (focus
 * and pull to refresh) and finish out of order; an older answer never
 * replaces a newer one.
 */
const layouts = new Map<string, SidebarLayoutResponse>();
const listeners = new Map<string, Set<(layout: SidebarLayoutResponse) => void>>();

export function sidebarLayoutKey(accountId: string, workspaceId: string): string {
  return `${accountId}\n${workspaceId}`;
}

export function cachedSidebarLayout(key: string): SidebarLayoutResponse | null {
  return layouts.get(key) ?? null;
}

/** Keep `layout` unless a newer one is already kept; returns what is kept. */
export function rememberSidebarLayout(
  key: string,
  layout: SidebarLayoutResponse,
): SidebarLayoutResponse {
  const kept = layouts.get(key);
  if (kept && sidebarLayoutIsOlder(layout, kept)) return kept;
  layouts.set(key, layout);
  for (const listener of [...(listeners.get(key) ?? [])]) listener(layout);
  return layout;
}

export function subscribeSidebarLayout(
  key: string,
  listener: (layout: SidebarLayoutResponse) => void,
): () => void {
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(key);
  };
}

/**
 * Read the layout and keep it. A server without the sidebar, or a failed
 * read, keeps what is shown (nothing, the first time): the menu never shows
 * an error for it.
 */
export async function refreshSidebarLayout(
  client: SidebarClient,
  key: string,
  workspaceId: string,
): Promise<SidebarLayoutResponse | null> {
  if (typeof client.getSidebarLayout !== "function") return cachedSidebarLayout(key);
  try {
    const layout = readSidebarLayout(await client.getSidebarLayout(workspaceId));
    return rememberSidebarLayout(key, layout);
  } catch {
    return cachedSidebarLayout(key);
  }
}

/** For tests: forget every kept layout and site icon. */
export function resetSidebarLayouts(): void {
  layouts.clear();
  listeners.clear();
  linkIcons.clear();
}
