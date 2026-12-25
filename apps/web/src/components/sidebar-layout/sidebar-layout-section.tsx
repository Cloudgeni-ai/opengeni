// The rail's customizable part (docs/sidebar-layout.md): the workspace's
// default links and groups, with each person's own changes on top. Its
// top-level items share one list with the rail's own entries (primary-nav.tsx
// places them, in the person's order). Phones show groups flattened and live
// lists shortened; the icon rail leaves it out. It's edited in place: a
// group's "+" adds an app, each row's menu renames, sets the icon or a list's
// size, and removes it, right-click (or a long press) removes it too, and rows
// drag to another place (an app dragged from the Sessions list is added where
// it's dropped). A quiet Customize row under it opens the Sidebar page.
import { Link, useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import {
  AppWindowIcon,
  ArrowUpRightIcon,
  ChevronRightIcon,
  LinkIcon,
  MoreHorizontalIcon,
  PlusIcon,
} from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type {
  ArtifactCatalogItem,
  ResolvedSidebarChild,
  ResolvedSidebarItem,
  SessionAvatar as SessionAvatarValue,
  SidebarLayoutChange,
} from "@opengeni/sdk";
import {
  flattenSidebarItemsForMobile,
  NewSidebarItem,
  SIDEBAR_LABEL_MAX_CHARS,
  sidebarItemsShown,
  sidebarNavItemId,
  sidebarNavItemKey,
} from "@opengeni/contracts/sidebar-layout";
import { useAppContext } from "@opengeni/react/app/app-context";
import {
  readSiteRowDragPayload,
  SITE_DRAG_TYPE,
} from "@opengeni/react/app/components/rail/site-session-group-heading";
import { useRail } from "@opengeni/react/app/components/rail/rail-context";
import { useAppPin } from "@opengeni/react/app/components/artifacts/site-header-controls";
import { CountBadge, countBadgeAriaLabel } from "@opengeni/react/app/components/rail/count-badge";
import { useAppBadge } from "@opengeni/react/app/lib/app-badges";
import {
  APP_DRAG_TYPE,
  APP_HREF_DRAG_TYPE,
  SESSION_WORKSPACE_DRAG_TYPE,
} from "@opengeni/react/app/lib/workbench";
import { AppAvatar } from "@opengeni/react/app/components/artifacts/app-avatar";
import { SessionAvatar } from "@opengeni/react/app/components/session/session-avatar";
import { cn } from "@opengeni/react/app/lib/utils";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { pathHasAppPage } from "@/lib/onboarding-return";
import { SidebarEntryMenu } from "@/components/rail/sidebar-entry-menu";
import { restoreNavKey } from "@/components/rail/nav-order";
import { appPageLocation, appPagePathname, appRowActive } from "./app-page-location";
import { MoveToGroupMenu, type SidebarGroupChoice } from "./group-menu";
import { inAppLinkPath } from "./in-app-link";
import { IconMenu, SidebarIcon, useLinkIcon } from "./sidebar-icons";
import { listedApp, useSidebarLayout } from "./use-sidebar-layout";

const GROUPS_OPEN_KEY = "opengeni.rail.sidebar-groups";

function readOpenGroups(): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(GROUPS_OPEN_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

const ROW =
  "group/row relative flex h-8 min-w-0 items-center gap-2.5 rounded-md px-2.5 text-sm font-normal text-fg-label transition-colors hover:bg-hover hover:text-fg pointer-coarse:h-10 data-[active=true]:bg-selection data-[active=true]:text-fg";

/** A quiet button at a row's right end, shown while the pointer is over the row. */
const ROW_BUTTON =
  "absolute top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-fg-subtle opacity-0 transition-opacity hover:bg-surface-3 hover:text-fg focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100";

/** A sidebar item being dragged to another place. */
export const ITEM_DRAG_TYPE = "application/x-opengeni-sidebar-item";

export type DraggedItem = { id: string; parentId: string | null; origin: string; type: string };

/** Read a dragged sidebar item, or null. */
export function readDraggedItem(raw: string): DraggedItem | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DraggedItem>;
    return typeof parsed.id === "string" && typeof parsed.type === "string"
      ? {
          id: parsed.id,
          parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
          origin: typeof parsed.origin === "string" ? parsed.origin : "workspace",
          type: parsed.type,
        }
      : null;
  } catch {
    return null;
  }
}

const LIST_SIZES = [3, 5, 10, 20] as const;

/** Move up and Move down for a top-level item: through the rail's one order. */
type Moves = { up?: (() => void) | undefined; down?: (() => void) | undefined };

type RowActions = {
  change: (changes: SidebarLayoutChange[]) => void;
  /** Remove an item from this person's sidebar (hides a default one), at once. */
  remove: (item: ResolvedSidebarItem) => void;
  canChange: boolean;
  /** The item whose name is being edited in place. */
  renaming: string | null;
  setRenaming: (id: string | null) => void;
  /** The rows just before and after an item in its group, for Move up and Move down. */
  neighbors?: (id: string) => { previous?: string; next?: string };
  /** The groups shown, for Move to group. */
  groups?: readonly SidebarGroupChoice[];
  /** An item's group, or null at the top level. */
  parentOf?: (id: string) => string | null;
  /** Whether the workspace pinned an app; undefined when the server didn't say. */
  pinned: (appId: string) => boolean | undefined;
  /** The app's own icon, when it has one. */
  avatar: (appId: string) => SessionAvatarValue | undefined;
};

/** Whether this person edits the item itself (their own), rather than hiding it. */
function editable(item: ResolvedSidebarItem, actions: RowActions): boolean {
  return actions.canChange && item.origin === "personal";
}

function RowMenu({
  item,
  actions,
  moves,
  pin,
}: {
  item: ResolvedSidebarItem;
  actions: RowActions;
  moves?: Moves | undefined;
  /** The app's own pin, first in an app's menu. */
  pin?: ReturnType<typeof useAppPin> | undefined;
}) {
  const navigate = useNavigate();
  const rail = useRail();
  const own = editable(item, actions);
  const hasIcon = item.type === "app" || item.type === "link" || item.type === "group";
  const near = actions.neighbors?.(item.id);
  const up =
    moves?.up ??
    (!moves && near?.previous
      ? () => actions.change([{ op: "move", itemId: item.id, beforeId: near.previous! }])
      : undefined);
  const down =
    moves?.down ??
    (!moves && near?.next
      ? () => actions.change([{ op: "move", itemId: item.id, afterId: near.next! }])
      : undefined);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`More for ${item.label}`}
          className={cn(ROW_BUTTON, "right-1")}
        >
          <MoreHorizontalIcon className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="right"
        className="min-w-44"
        onCloseAutoFocus={(event) => {
          // Rename focuses its field instead.
          if (actions.renaming === item.id) event.preventDefault();
        }}
      >
        {pin ? <PinItem pin={pin} /> : null}
        {own ? (
          <DropdownMenuItem onSelect={() => actions.setRenaming(item.id)}>Rename</DropdownMenuItem>
        ) : null}
        {own && hasIcon ? (
          <IconMenu
            value={"icon" in item ? item.icon : undefined}
            onSelect={(icon) => actions.change([{ op: "update", itemId: item.id, icon }])}
          />
        ) : null}
        {own && item.type === "live_list" ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Show</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-28">
              {LIST_SIZES.map((size) => (
                <DropdownMenuItem
                  key={size}
                  aria-current={item.limit === size ? "true" : undefined}
                  onSelect={() => actions.change([{ op: "update", itemId: item.id, limit: size }])}
                >
                  <span className="flex-1">{size} apps</span>
                  <DropdownMenuCheck checked={item.limit === size} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {own && item.type !== "group" && actions.groups && actions.parentOf ? (
          <MoveToGroupMenu
            groups={actions.groups}
            current={actions.parentOf(item.id)}
            onSelect={(groupId) => actions.change([{ op: "move", itemId: item.id, groupId }])}
          />
        ) : null}
        {actions.canChange && up ? (
          <DropdownMenuItem onSelect={up}>Move up</DropdownMenuItem>
        ) : null}
        {actions.canChange && down ? (
          <DropdownMenuItem onSelect={down}>Move down</DropdownMenuItem>
        ) : null}
        {actions.canChange ? (
          <DropdownMenuItem onSelect={() => actions.remove(item)}>
            Remove from sidebar
          </DropdownMenuItem>
        ) : null}
        {item.type === "app" ? (
          <AppBadgeMuteItem
            workspaceId={rail.workspaceId}
            appId={item.appId}
            separated={!actions.canChange}
          />
        ) : null}
        {actions.canChange ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem
          onSelect={() => {
            rail.setDrawerOpen(false);
            void navigate({
              to: "/workspaces/$workspaceId/sidebar",
              params: { workspaceId: rail.workspaceId },
            });
          }}
        >
          Customize sidebar
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Pin or Unpin an app for the workspace: the same pin as on its page and in Apps. */
function PinItem({ pin }: { pin: NonNullable<ReturnType<typeof useAppPin>> }) {
  return (
    <DropdownMenuItem disabled={pin.busy} onSelect={pin.toggle}>
      {pin.pinned ? "Unpin app" : "Pin app"}
    </DropdownMenuItem>
  );
}

/** An item's name, edited in place: Enter or leaving the field saves, Escape cancels. */
function RenameRow({
  item,
  actions,
  indent,
}: {
  item: ResolvedSidebarItem;
  actions: RowActions;
  indent?: boolean | undefined;
}) {
  const [value, setValue] = useState(item.label);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  // The menu that opened it hands focus back to its button as it closes; take it after that.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  const finish = (next: string | null) => {
    if (finished.current) return;
    finished.current = true;
    if (next && next !== item.label)
      actions.change([{ op: "update", itemId: item.id, label: next }]);
    actions.setRenaming(null);
  };
  return (
    <div className={cn("flex h-8 items-center px-1 pointer-coarse:h-10", indent && "pl-3")}>
      <input
        ref={input}
        aria-label="Name"
        value={value}
        maxLength={SIDEBAR_LABEL_MAX_CHARS}
        onChange={(event) => setValue(event.target.value)}
        onBlur={() => finish(value.trim())}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            finish(value.trim());
          } else if (event.key === "Escape") {
            event.preventDefault();
            finish(null);
          }
        }}
        className="h-7 w-full min-w-0 rounded-md border border-border-strong bg-surface px-1.5 text-sm text-fg outline-none focus-visible:ring-2 focus-visible:ring-ring"
      />
    </div>
  );
}

/** Apps to add, by title; the newest first until the person types. */
function useAppSearch(workspaceId: string, query: string, enabled: boolean) {
  const { client } = useAppContext();
  const [apps, setApps] = useState<ArtifactCatalogItem[]>([]);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void client
        .listArtifactCatalog(workspaceId, {
          kind: "site",
          status: "active",
          sort: "updated",
          limit: 8,
          ...(query.trim() ? { q: query.trim() } : {}),
          signal: abort.signal,
        })
        .then((page) => setApps(page.items))
        .catch(() => undefined);
    }, 150);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [client, enabled, query, workspaceId]);
  return apps;
}

/** "+" on a group: add an app to it. */
function AddAppButton({ group, actions }: { group: ResolvedSidebarItem; actions: RowActions }) {
  const rail = useRail();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const apps = useAppSearch(rail.workspaceId, query, open);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Add an app to ${group.label}`}
          className={cn(ROW_BUTTON, "right-7")}
        >
          <PlusIcon className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="right" className="w-60">
        <input
          aria-label="Search apps"
          placeholder="Search apps"
          value={query}
          autoFocus
          onChange={(event) => setQuery(event.target.value)}
          // Typing searches; the menu's own type-ahead would jump between items.
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "Escape") event.stopPropagation();
          }}
          className="mb-1 h-8 w-full rounded-md border border-border bg-surface px-2 text-sm text-fg outline-none placeholder:text-fg-subtle focus-visible:ring-2 focus-visible:ring-ring"
        />
        {apps.map((app) => (
          <DropdownMenuItem
            key={app.id}
            onSelect={() =>
              actions.change([
                { op: "add", item: { type: "app", appId: app.id }, groupId: group.id },
              ])
            }
          >
            <AppAvatar
              app={app}
              workspaceId={rail.workspaceId}
              size="xs"
              fallback={<AppWindowIcon aria-hidden="true" className="size-4" />}
            />
            <span className="min-w-0 flex-1 truncate">{app.title}</span>
          </DropdownMenuItem>
        ))}
        {apps.length === 0 ? (
          <div className="px-2 py-1.5 text-xs text-fg-muted">No apps found</div>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The change a drop makes: a sidebar item moves before or after `target`
 * (into its level when it's the person's own), or into the group `target`
 * when dropped on a group's name; an app dragged from the Sessions list is
 * added there.
 */
export function dropChange(
  data: DataTransfer,
  target: ResolvedSidebarItem,
  parentId: string | null,
  at: "before" | "after" | "into",
): SidebarLayoutChange | null {
  const raw = data.getData(ITEM_DRAG_TYPE);
  const place = at === "before" ? { beforeId: target.id } : { afterId: target.id };
  if (raw) {
    let dragged: DraggedItem;
    try {
      dragged = JSON.parse(raw) as DraggedItem;
    } catch {
      return null;
    }
    if (dragged.id === target.id) return null;
    if (at === "into") {
      // Groups don't nest.
      if (
        dragged.parentId === target.id ||
        dragged.origin !== "personal" ||
        dragged.type === "group"
      )
        return null;
      return { op: "move", itemId: dragged.id, groupId: target.id };
    }
    if (dragged.parentId === parentId) return { op: "move", itemId: dragged.id, ...place };
    // Default items stay in the group the admin put them in; groups don't nest.
    if (dragged.origin !== "personal" || (dragged.type === "group" && parentId !== null))
      return null;
    return { op: "move", itemId: dragged.id, groupId: parentId, ...place };
  }
  const site = readSiteRowDragPayload(data.getData(SITE_DRAG_TYPE));
  if (!site) return null;
  const item = { type: "app" as const, appId: site.siteId };
  if (at === "into") return { op: "add", item, groupId: target.id };
  return { op: "add", item, ...(parentId ? { groupId: parentId } : {}), ...place };
}

/** A row that can be dragged to another place, and dropped on. */
function DragRow({
  item,
  parentId,
  actions,
  group,
  children,
}: {
  item: ResolvedSidebarItem;
  parentId: string | null;
  actions: RowActions;
  /** A group's name: the middle of it drops into the group. */
  group?: boolean;
  children: React.ReactNode;
}) {
  const [over, setOver] = useState<"before" | "after" | "into" | null>(null);
  if (!actions.canChange) return <>{children}</>;
  const zone = (event: React.DragEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const y = (event.clientY - box.top) / Math.max(box.height, 1);
    if (group && y > 0.25 && y < 0.75) return "into" as const;
    return y < 0.5 ? ("before" as const) : ("after" as const);
  };
  const accepts = (event: React.DragEvent<HTMLDivElement>) =>
    event.dataTransfer.types.includes(ITEM_DRAG_TYPE) ||
    event.dataTransfer.types.includes(SITE_DRAG_TYPE);
  return (
    <div
      className="relative"
      draggable={actions.renaming !== item.id}
      onDragStart={(event) => {
        event.stopPropagation();
        const dragged: DraggedItem = {
          id: item.id,
          parentId,
          origin: item.origin,
          type: item.type,
        };
        event.dataTransfer.setData(ITEM_DRAG_TYPE, JSON.stringify(dragged));
        event.dataTransfer.effectAllowed = "move";
      }}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(zone(event));
      }}
      onDragLeave={() => setOver(null)}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(null);
        const change = dropChange(event.dataTransfer, item, parentId, zone(event));
        if (change) actions.change([change]);
      }}
      data-drop={over ?? undefined}
    >
      {over === "before" || over === "after" ? (
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-brand",
            over === "before" ? "-top-px" : "-bottom-px",
          )}
        />
      ) : null}
      {over === "into" ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-10 rounded-md ring-2 ring-brand"
        />
      ) : null}
      {children}
    </div>
  );
}

function AppRow({
  workspaceId,
  appId,
  path,
  label,
  icon,
  avatar,
  pathname,
  menu,
  indent,
}: {
  workspaceId: string;
  appId: string;
  path: string | null;
  label: string;
  /** The link's own icon; without one the app's shows. */
  icon?: string | undefined;
  avatar?: SessionAvatarValue | undefined;
  pathname: string;
  menu?: React.ReactNode;
  indent?: boolean | undefined;
}) {
  const rail = useRail();
  const location = appPageLocation(path);
  const active = appRowActive(pathname, workspaceId, appId, location.splat);
  // The app is open on any of its pages, or in its Site view.
  const badge = useAppBadge(workspaceId, appId, {
    active:
      pathname.startsWith(appPagePathname(workspaceId, appId)) ||
      pathname.startsWith(`/workspaces/${workspaceId}/sites/${appId}`),
  });
  return (
    <div className="relative">
      <Link
        to="/workspaces/$workspaceId/apps/$appId/$"
        params={{ workspaceId, appId, _splat: location.splat }}
        search={location.at ? { at: location.at } : {}}
        data-active={active ? "true" : undefined}
        aria-label={badge ? countBadgeAriaLabel(label, badge.count, badge.dot) : undefined}
        className={cn(ROW, menu && "pr-8", indent && "pl-4")}
        onClick={() => rail.setDrawerOpen(false)}
        // Dragged onto the canvas, the app opens beside what's there; the
        // row around it adds where it goes in the sidebar.
        draggable
        data-app-drag={appId}
        data-app-href={
          location.splat || location.at ? `/${location.splat}${location.at ?? ""}` : undefined
        }
        onDragStart={(event) => {
          event.dataTransfer.setData(APP_DRAG_TYPE, appId);
          // An entry for one of the app's pages opens that page in a pane too.
          const page = `/${location.splat}${location.at ?? ""}`;
          if (page !== "/") event.dataTransfer.setData(APP_HREF_DRAG_TYPE, page);
          event.dataTransfer.setData(SESSION_WORKSPACE_DRAG_TYPE, workspaceId);
          event.dataTransfer.effectAllowed = "move";
        }}
      >
        {icon ? (
          <SidebarIcon name={icon} fallback={AppWindowIcon} />
        ) : (
          <AppAvatar
            app={{ id: appId, title: label, avatar }}
            workspaceId={workspaceId}
            size="xs"
            fallback={<AppWindowIcon aria-hidden="true" className="size-4 shrink-0" />}
          />
        )}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {badge ? <CountBadge count={badge.count} dot={badge.dot} /> : null}
      </Link>
      {menu}
    </div>
  );
}

/**
 * Mute or unmute an app's sidebar badge, for this person only. Shown only
 * for an app with badge rules; `separated` adds the separator the menu would
 * otherwise lack before Customize sidebar.
 */
function AppBadgeMuteItem({
  workspaceId,
  appId,
  separated,
}: {
  workspaceId: string;
  appId: string;
  separated: boolean;
}) {
  const badge = useAppBadge(workspaceId, appId);
  if (!badge) return null;
  return (
    <>
      <DropdownMenuItem
        data-app-badge-mute={appId}
        onSelect={() =>
          void badge.setMuted(!badge.muted).catch((error: unknown) =>
            toast.error(badge.muted ? "Couldn't unmute the badge." : "Couldn't mute the badge.", {
              description: userErrorText(error),
            }),
          )
        }
      >
        {badge.muted ? "Unmute badge" : "Mute badge"}
      </DropdownMenuItem>
      {separated ? <DropdownMenuSeparator /> : null}
    </>
  );
}

/** An app link's menu: the item's, with the app's pin. */
function AppLinkMenu({
  item,
  actions,
  moves,
}: {
  item: Extract<ResolvedSidebarChild, { type: "app" }>;
  actions: RowActions;
  moves?: Moves | undefined;
}) {
  const pin = useAppPin(useRail().workspaceId, item.appId, actions.pinned(item.appId));
  return <RowMenu item={item} actions={actions} moves={moves} pin={pin} />;
}

/** An app in a live list (Pinned apps, Recent apps), with its pin in a menu for those who can change it. */
function ListedAppRow({
  app,
  workspaceId,
  pathname,
  indent,
  actions,
}: {
  app: { appId: string; title: string };
  workspaceId: string;
  pathname: string;
  indent?: boolean | undefined;
  actions: RowActions;
}) {
  const pin = useAppPin(workspaceId, app.appId, actions.pinned(app.appId));
  return (
    <AppRow
      workspaceId={workspaceId}
      appId={app.appId}
      path={null}
      label={app.title}
      avatar={actions.avatar(app.appId)}
      pathname={pathname}
      indent={indent}
      menu={
        pin ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`More for ${app.title}`}
                className={cn(ROW_BUTTON, "right-1")}
              >
                <MoreHorizontalIcon className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="right" className="min-w-36">
              <PinItem pin={pin} />
            </DropdownMenuContent>
          </DropdownMenu>
        ) : undefined
      }
    />
  );
}

/** An agent's page, with its avatar; opens in place. */
function AgentRow({
  workspaceId,
  agentId,
  avatar,
  label,
  pathname,
  menu,
  indent,
}: {
  workspaceId: string;
  agentId: string;
  avatar: Extract<ResolvedSidebarChild, { type: "agent" }>["avatar"];
  label: string;
  pathname: string;
  menu?: React.ReactNode;
  indent?: boolean | undefined;
}) {
  const rail = useRail();
  const active = pathname.startsWith(agentPagePathname(workspaceId, agentId));
  return (
    <div className="relative">
      <Link
        to="/workspaces/$workspaceId/agents/$agentId"
        params={{ workspaceId, agentId }}
        data-active={active ? "true" : undefined}
        className={cn(ROW, menu && "pr-8", indent && "pl-4")}
        onClick={() => rail.setDrawerOpen(false)}
        draggable={false}
      >
        <SessionAvatar
          avatar={avatar}
          name={label}
          workspaceId={workspaceId}
          seed={agentId}
          size="xs"
        />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </Link>
      {menu}
    </div>
  );
}

/** An agent page's path, without a trailing slash. */
export function agentPagePathname(workspaceId: string, agentId: string): string {
  return `/workspaces/${workspaceId}/agents/${agentId}`;
}

/** An outside link: its own icon, else its site's, else an arrow. Opens in a new tab. */
function ExternalLinkRow({
  item,
  workspaceId,
  menu,
  indent,
}: {
  item: Extract<ResolvedSidebarChild, { type: "link" }>;
  workspaceId: string;
  menu: React.ReactNode;
  indent?: boolean | undefined;
}) {
  const siteIcon = useLinkIcon(workspaceId, item.url, !item.icon);
  return (
    <div className="relative">
      <a
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(ROW, "pr-8", indent && "pl-4")}
        title={item.url}
        draggable={false}
      >
        {item.icon || !siteIcon ? (
          <SidebarIcon name={item.icon} fallback={ArrowUpRightIcon} />
        ) : (
          <img alt="" src={siteIcon} className="size-4 shrink-0 rounded-sm object-contain" />
        )}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        <span className="sr-only">(opens in a new tab)</span>
      </a>
      {menu}
    </div>
  );
}

function ChildRows({
  item,
  parentId,
  workspaceId,
  pathname,
  actions,
  indent,
  renderWrap,
  moves,
}: {
  item: ResolvedSidebarChild;
  parentId: string | null;
  workspaceId: string;
  pathname: string;
  actions: RowActions;
  indent?: boolean;
  /** Wraps the row in the rail's one list (top-level items), in place of its own drag row. */
  renderWrap?: ((row: ReactNode) => ReactNode) | undefined;
  moves?: Moves | undefined;
}) {
  const router = useRouter();
  if (actions.renaming === item.id)
    return <RenameRow item={item} actions={actions} indent={indent} />;
  const menu =
    item.type === "app" ? (
      <AppLinkMenu item={item} actions={actions} moves={moves} />
    ) : (
      <RowMenu item={item} actions={actions} moves={moves} />
    );
  let row: React.ReactNode;
  if (item.type === "app")
    row = (
      <AppRow
        workspaceId={workspaceId}
        appId={item.appId}
        path={item.path}
        label={item.label}
        icon={item.icon}
        avatar={actions.avatar(item.appId)}
        pathname={pathname}
        menu={menu}
        indent={indent}
      />
    );
  else if (item.type === "agent")
    row = (
      <AgentRow
        workspaceId={workspaceId}
        agentId={item.agentId}
        avatar={item.avatar}
        label={item.label}
        pathname={pathname}
        menu={menu}
        indent={indent}
      />
    );
  else if (item.type === "link") {
    const inApp = inAppLinkPath(item.url, window.location.origin, (path) =>
      pathHasAppPage(router, path),
    );
    row =
      inApp !== null ? (
        <InAppLinkRow
          path={inApp}
          label={item.label}
          icon={item.icon}
          pathname={pathname}
          menu={menu}
          indent={indent}
        />
      ) : (
        <ExternalLinkRow item={item} workspaceId={workspaceId} menu={menu} indent={indent} />
      );
  } else
    // A live list: its label, then its apps. An empty list isn't shown (see
    // sidebarItemsShown); the Sidebar page still lists it.
    row = (
      <div className="grid gap-0.5">
        <div className="group/row relative">
          <div
            className={cn(
              "flex h-7 items-center px-2.5 text-xs font-medium text-fg-subtle",
              indent && "pl-4",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
          </div>
          {menu}
        </div>
        {item.apps.map((app) => (
          <ListedAppRow
            key={app.appId}
            app={app}
            workspaceId={workspaceId}
            pathname={pathname}
            indent={indent}
            actions={actions}
          />
        ))}
      </div>
    );
  const entry = (
    <SidebarEntryMenu
      entry={sidebarNavItemKey(item.id)}
      onRemove={actions.canChange ? () => actions.remove(item) : undefined}
      // A list's apps come and go with the list: it is what leaves.
      removeLabel={item.type === "live_list" ? `Remove ${item.label} from sidebar` : undefined}
      onMoveUp={actions.canChange ? moves?.up : undefined}
      onMoveDown={actions.canChange ? moves?.down : undefined}
    >
      {row}
    </SidebarEntryMenu>
  );
  return renderWrap ? (
    renderWrap(entry)
  ) : (
    <DragRow item={item} parentId={parentId} actions={actions}>
      {entry}
    </DragRow>
  );
}

/** A link to a page of this Opengeni: opens in place, like the rail's own links. */
function InAppLinkRow({
  path,
  label,
  icon,
  pathname,
  menu,
  indent,
}: {
  path: string;
  label: string;
  icon?: string | undefined;
  pathname: string;
  menu: React.ReactNode;
  indent?: boolean | undefined;
}) {
  const router = useRouter();
  const rail = useRail();
  const active = pathname === new URL(path, window.location.origin).pathname;
  return (
    <div className="relative">
      <a
        href={path}
        data-active={active ? "true" : undefined}
        aria-current={active ? "page" : undefined}
        className={cn(ROW, "pr-8", indent && "pl-4")}
        draggable={false}
        onClick={(event) => {
          // Let the browser open a new tab or window when asked to.
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          rail.setDrawerOpen(false);
          router.history.push(path);
        }}
      >
        <SidebarIcon name={icon} fallback={LinkIcon} />
        <span className="min-w-0 flex-1 truncate">{label}</span>
      </a>
      {menu}
    </div>
  );
}

/**
 * Opens the Sidebar page from the section itself: quiet until the pointer is
 * over the section (always shown on touch screens and to the keyboard).
 */
export function CustomizeRow() {
  const navigate = useNavigate();
  const rail = useRail();
  return (
    <button
      type="button"
      onClick={() => {
        rail.setDrawerOpen(false);
        void navigate({
          to: "/workspaces/$workspaceId/sidebar",
          params: { workspaceId: rail.workspaceId },
        });
      }}
      className="flex h-6 items-center self-start rounded-md px-2.5 text-xs text-fg-subtle opacity-0 transition-opacity hover:text-fg focus-visible:opacity-100 group-hover/layout:opacity-100 group-focus-within/layout:opacity-100 pointer-coarse:opacity-100"
    >
      Customize
    </button>
  );
}

/** How an item's rows sit in the rail's one list (primary-nav.tsx). */
export type SidebarItemRowOptions = {
  /** Wraps the row a drag moves: the item's row, or a group's name. */
  renderWrap: (row: ReactNode) => ReactNode;
  /** Move up and Move down through the rail's order. */
  moves?: Moves | undefined;
  /** Phones: a group's items without its name, a list's first apps. */
  mobile?: boolean | undefined;
};

export type SidebarLayoutRows = {
  /** The top-level items as rail keys (`item:<id>`), in the layout's order, shown or not. */
  keys: string[];
  /** The item a key names, as the sidebar shows it; null while it doesn't show. */
  shown: (key: string) => ResolvedSidebarItem | null;
  render: (key: string, options: SidebarItemRowOptions) => ReactNode;
  /** The change a drop onto a group's name makes, or null when it can't go there. */
  dropInto: (key: string, data: DataTransfer) => SidebarLayoutChange | null;
  /** Whether this person has a sidebar of their own to change. */
  canChange: boolean;
  /** The quiet Customize row, when there is something to customize. */
  customize: ReactNode;
};

/** `items` without the ones `ids` names, in groups too. */
function without(
  items: readonly ResolvedSidebarItem[],
  ids: ReadonlySet<string>,
): ResolvedSidebarItem[] {
  if (ids.size === 0) return [...items];
  return items.flatMap((item): ResolvedSidebarItem[] =>
    ids.has(item.id)
      ? []
      : item.type === "group"
        ? [{ ...item, items: item.items.filter((child) => !ids.has(child.id)) }]
        : [item],
  );
}

/** A person's own item as an add brings it back, with its id (a group with its items), or null. */
export function restorable(
  item: ResolvedSidebarItem | ResolvedSidebarChild,
): NewSidebarItem | null {
  const icon = "icon" in item && item.icon ? { icon: item.icon } : {};
  const candidate = (() => {
    switch (item.type) {
      case "app":
        return {
          id: item.id,
          type: "app",
          appId: item.appId,
          ...(item.path ? { path: item.path } : {}),
          ...(item.renamed ? { label: item.label } : {}),
          ...icon,
        };
      case "link":
        return { id: item.id, type: "link", url: item.url, label: item.label, ...icon };
      case "agent":
        return {
          id: item.id,
          type: "agent",
          agentId: item.agentId,
          ...(item.renamed ? { label: item.label } : {}),
        };
      case "live_list":
        return {
          id: item.id,
          type: "live_list",
          list: item.list,
          label: item.label,
          limit: item.limit,
        };
      case "group": {
        // Only a group that comes back whole: none of its items left out
        // (ones this person can't open) or unknown to this version.
        if (item.incomplete) return null;
        const children = item.items.map((child) => restorable(child));
        if (children.some((child) => child === null)) return null;
        return {
          id: item.id,
          type: "group",
          label: item.label,
          ...(item.collapsed ? { collapsed: true } : {}),
          ...icon,
          items: children,
        };
      }
      default:
        return null;
    }
  })();
  // Only what the API takes back (an icon or list kind this version knows).
  const parsed = NewSidebarItem.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * The change that puts a removed item's key back in the rail's order
 * (`current`, as saved when Undo's turn comes), if it had one (`before`).
 */
export function restoreNavOrder(
  current: readonly string[] | null,
  before: readonly string[] | null,
  id: string,
): SidebarLayoutChange[] {
  const navOrder = before && restoreNavKey(current ?? [], before, sidebarNavItemKey(id));
  return navOrder ? [{ op: "options", navOrder }] : [];
}

/**
 * The add change that puts a removed item of a person's own back where it
 * was, made from the items as they are when Undo is clicked: before the
 * first of its old next neighbours still there, else after the nearest
 * earlier one, else at the end of its level (the top level if its group is
 * gone). Null when it can't come back whole.
 */
export function addBack(
  item: ResolvedSidebarItem,
  items: readonly ResolvedSidebarItem[],
): ((current: readonly ResolvedSidebarItem[]) => SidebarLayoutChange) | null {
  const restored = restorable(item);
  if (!restored) return null;
  const group = items.find(
    (each) => each.type === "group" && each.items.some((child) => child.id === item.id),
  );
  const level: readonly { id: string }[] = group?.type === "group" ? group.items : items;
  const index = level.findIndex((each) => each.id === item.id);
  const later = level.slice(index + 1).map((each) => each.id);
  const earlier = level
    .slice(0, Math.max(index, 0))
    .map((each) => each.id)
    .reverse();
  return (current) => {
    const into = group && current.find((each) => each.id === group.id && each.type === "group");
    const ids = new Set(
      (into?.type === "group" ? into.items : (current as readonly { id: string }[])).map(
        (each) => each.id,
      ),
    );
    const next = later.find((id) => ids.has(id));
    const previous = next === undefined ? earlier.find((id) => ids.has(id)) : undefined;
    return {
      op: "add",
      item: restored,
      ...(into ? { groupId: into.id } : {}),
      ...(next ? { beforeId: next } : previous ? { afterId: previous } : {}),
    };
  };
}

/** What Undo of a removal sends, made from the order and items saved when its turn comes. */
export type SidebarUndo = (
  latest: { navOrder?: readonly string[] | null } | null,
  items: readonly ResolvedSidebarItem[],
) => SidebarLayoutChange[];

/**
 * Undo for removing `item`, from where it is just before it goes (`navOrder`
 * and `items` as saved once the changes before the removal did, a move of
 * it among them). Null when it can't come back whole.
 */
export function undoOfRemoval(
  item: ResolvedSidebarItem,
  navOrder: readonly string[] | null,
  items: readonly ResolvedSidebarItem[],
): SidebarUndo | null {
  const saved = findSidebarItem(items, item.id) ?? item;
  if (saved.origin === "workspace") return () => [{ op: "show", itemId: item.id }];
  const add = addBack(saved, items);
  // Made when Undo's turn to save comes: a Meetings pin or a move saved since stays.
  return (
    add &&
    ((now, savedItems) => [
      add(savedItems),
      ...restoreNavOrder(now?.navOrder ?? null, navOrder, item.id),
    ])
  );
}

/** The item `id`, at the top level or inside a group. */
function findSidebarItem(
  items: readonly ResolvedSidebarItem[],
  id: string,
): ResolvedSidebarItem | undefined {
  for (const each of items) {
    if (each.id === id) return each;
    if (each.type === "group") {
      const child = each.items.find((inner) => inner.id === id);
      if (child) return child as ResolvedSidebarItem;
    }
  }
  return undefined;
}

/**
 * The sidebar's items for the rail's one list: their rows (each with its
 * menus and drag), and what removing one does. Removing shows at once and
 * says so, with Undo where the item can come back as it was.
 */
export function useSidebarLayoutRows(): SidebarLayoutRows {
  const rail = useRail();
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { layout, updateFrom } = useSidebarLayout(rail.workspaceId);
  // The items as they are now, for an Undo clicked later.
  const latestItems = useRef<readonly ResolvedSidebarItem[]>([]);
  const [openGroups, setOpenGroups] = useState(readOpenGroups);
  // Groups closed while they hold the open page, until the page changes: such
  // a group opens by itself, as before, and the person can still close it.
  const [closedHere, setClosedHere] = useState<{ path: string; ids: ReadonlySet<string> }>({
    path: "",
    ids: new Set(),
  });
  useEffect(() => {
    setClosedHere((current) =>
      current.path === pathname ? current : { path: pathname, ids: new Set() },
    );
  }, [pathname]);
  const [renaming, setRenaming] = useState<string | null>(null);
  // Items being removed leave at once; one that can't be removed comes back.
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const items = without(layout?.items ?? [], removing);
  // Without rows still being removed, so Undo never names one as a neighbour.
  latestItems.current = items;
  const shownItems = layout && !rail.collapsed ? sidebarItemsShown(items) : [];
  const canChange = layout?.personal.available === true;
  // Each change waits its turn behind the sidebar's other edits (the rail's
  // moves, the Meetings switch, Remove from sidebar), so none undoes another.
  const send = (
    compose: (
      latest: { navOrder?: readonly string[] | null } | null,
      items: readonly ResolvedSidebarItem[],
    ) => SidebarLayoutChange[],
  ) =>
    updateFrom((latest, latestLayout) => ({
      scope: "personal",
      changes: compose(latest, latestLayout?.items ?? latestItems.current),
    }));
  const change = (changes: SidebarLayoutChange[]) =>
    void send(() => changes).catch((error: unknown) =>
      toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
    );
  const remove = (item: ResolvedSidebarItem) => {
    // Removing a person's own item deletes it, and its place among the
    // entries with it; Undo puts both back.
    let undo: SidebarUndo | null = null;
    setRemoving((current) => new Set([...current, item.id]));
    void send((latest, current) => {
      undo = undoOfRemoval(item, latest?.navOrder ?? null, current);
      return [{ op: "remove", itemId: item.id }];
    })
      .then(() => {
        const restore = undo;
        toast(`Removed ${item.label} from your sidebar`, {
          ...(restore
            ? {
                action: {
                  label: "Undo",
                  onClick: () =>
                    void send(restore).catch((error: unknown) =>
                      toast.error("Couldn't change the sidebar", {
                        description: userErrorText(error),
                      }),
                    ),
                },
              }
            : {}),
        });
      })
      .catch((error: unknown) =>
        toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
      )
      .finally(() =>
        setRemoving((current) => {
          const next = new Set(current);
          next.delete(item.id);
          return next;
        }),
      );
  };
  const toggle = (id: string, open: boolean) => {
    const next = { ...openGroups, [id]: open };
    setOpenGroups(next);
    try {
      window.localStorage.setItem(GROUPS_OPEN_KEY, JSON.stringify(next));
    } catch {
      // Keep the in-memory choice when storage is unavailable.
    }
  };
  const neighbors = (id: string) => {
    for (const each of shownItems) {
      if (each.type !== "group") continue;
      const index = each.items.findIndex((child) => child.id === id);
      if (index >= 0)
        return { previous: each.items[index - 1]?.id, next: each.items[index + 1]?.id };
    }
    return {};
  };
  const groups = shownItems.flatMap((each) =>
    each.type === "group" ? [{ id: each.id, label: each.label }] : [],
  );
  const parentOf = (id: string) =>
    shownItems.find((each) => each.type === "group" && each.items.some((child) => child.id === id))
      ?.id ?? null;
  const actions: RowActions = {
    change,
    remove,
    canChange,
    renaming,
    setRenaming,
    neighbors,
    groups,
    parentOf,
    pinned: (appId) => listedApp(layout, appId)?.pinned,
    avatar: (appId) => listedApp(layout, appId)?.avatar,
  };
  const shown = (key: string) => {
    const id = sidebarNavItemId(key);
    return shownItems.find((item) => item.id === id) ?? null;
  };
  const render = (key: string, { renderWrap, moves, mobile }: SidebarItemRowOptions): ReactNode => {
    const item = shown(key);
    if (!item) return null;
    const rows = (child: ResolvedSidebarChild, parentId: string | null, top: boolean) => (
      <ChildRows
        key={child.id}
        item={child}
        parentId={parentId}
        workspaceId={rail.workspaceId}
        pathname={pathname}
        actions={actions}
        indent={!top && !mobile}
        renderWrap={top ? renderWrap : undefined}
        moves={top ? moves : undefined}
      />
    );
    if (item.type !== "group") {
      const [child] = mobile ? flattenSidebarItemsForMobile([item]) : [item];
      return child ? rows(child, null, true) : null;
    }
    // Phones show a group's items in its place, without its name.
    if (mobile)
      return (
        <Fragment key={key}>
          {flattenSidebarItemsForMobile([item]).map((child) => rows(child, item.id, false))}
        </Fragment>
      );
    const holdsActive = item.items.some(
      (child) =>
        (child.type === "app" &&
          pathname.startsWith(appPagePathname(rail.workspaceId, child.appId))) ||
        (child.type === "agent" &&
          pathname.startsWith(agentPagePathname(rail.workspaceId, child.agentId))) ||
        (child.type === "link" &&
          inAppLinkPath(child.url, window.location.origin, (path) =>
            pathHasAppPage(router, path),
          )?.split(/[?#]/)[0] === pathname),
    );
    const open = holdsActive
      ? !(closedHere.path === pathname && closedHere.ids.has(item.id))
      : (openGroups[item.id] ?? !item.collapsed);
    return (
      <div key={key} className="grid gap-0.5">
        {renaming === item.id ? (
          <RenameRow item={item} actions={actions} />
        ) : (
          renderWrap(
            <SidebarEntryMenu
              entry={key}
              onRemove={canChange ? () => remove(item) : undefined}
              onMoveUp={canChange ? moves?.up : undefined}
              onMoveDown={canChange ? moves?.down : undefined}
            >
              <div className="group/row relative">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => {
                    if (!holdsActive) return toggle(item.id, !open);
                    const ids = new Set(closedHere.path === pathname ? closedHere.ids : []);
                    if (open) ids.add(item.id);
                    else ids.delete(item.id);
                    setClosedHere({ path: pathname, ids });
                  }}
                  className={cn(ROW, "w-full text-left", canChange ? "pr-14" : "pr-8")}
                >
                  {item.icon ? (
                    <SidebarIcon name={item.icon} fallback={ChevronRightIcon} />
                  ) : (
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")}
                    />
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.icon ? (
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={cn(
                        "size-3.5 shrink-0 text-fg-subtle transition-[transform,opacity] group-hover/row:opacity-0",
                        open && "rotate-90",
                      )}
                    />
                  ) : null}
                </button>
                {canChange ? <AddAppButton group={item} actions={actions} /> : null}
                <RowMenu item={item} actions={actions} moves={moves} />
              </div>
            </SidebarEntryMenu>,
          )
        )}
        {open ? item.items.map((child) => rows(child, item.id, false)) : null}
      </div>
    );
  };
  const dropInto = (key: string, data: DataTransfer) => {
    const item = shown(key);
    return item?.type === "group" ? dropChange(data, item, null, "into") : null;
  };
  return {
    keys: items.map((item) => sidebarNavItemKey(item.id)),
    shown,
    render,
    dropInto,
    canChange,
    customize:
      shownItems.length > 0 && !rail.isMobile && (canChange || layout?.workspace.canEdit) ? (
        <CustomizeRow />
      ) : null,
  };
}
