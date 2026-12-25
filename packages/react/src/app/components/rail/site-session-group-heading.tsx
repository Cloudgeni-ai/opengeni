import { createContext, useContext } from "react";
import { Link } from "../../lib/navigation";
import {
  ChevronRightIcon,
  CopyIcon,
  CopyPlusIcon,
  EllipsisIcon,
  EyeOffIcon,
  FolderIcon,
  InfoIcon,
  LinkIcon,
  PanelsTopLeftIcon,
  PanelLeftIcon,
  PinIcon,
  BellOffIcon,
  BellIcon,
} from "lucide-react";
import { useAppBadge } from "../../lib/app-badges";
import { toast } from "../../lib/toast";
import { userErrorText } from "../../../ui/api-error";
import { CountBadge, countBadgeLabel } from "./count-badge";
import { AppAvatar } from "../artifacts/app-avatar";
import { OpenPublishedSiteItem, useSiteActions, type SiteActions } from "../artifacts/site-actions";
import { RailTrailingMetadata } from "./session-row-content";
import {
  PIN_QUICK_ACTION_ICON,
  RAIL_ROW_OVERFLOW_TRIGGER_CLASS,
  RAIL_ROW_QUICK_ACTIONS_CLASS,
  RailRowQuickAction,
  UNPIN_QUICK_ACTION_ICON,
} from "./rail-row-quick-actions";
import { Button } from "../../../ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../../../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { cn } from "../../lib/utils";
import { APP_DRAG_TYPE, SESSION_WORKSPACE_DRAG_TYPE } from "../../lib/workbench";
import { visualTreeDepth } from "../../lib/session-rail";
import type { RailAggregateStatus } from "../../lib/sessions-group";
import type { SessionSiteOrigin } from "../../lib/session-site-origin";
import type { Channel } from "../../types";

/**
 * Pin and hide (`archive`) an app's chats in this person's own Sessions list;
 * the app and its own pin stay as they are. Absent where the client cannot
 * change sidebar state, and then the row offers no actions. Move files the
 * row in another project (null is Default), like a chat; absent where the
 * client predates it.
 */
export type SiteRowActions = {
  pin: (origin: SessionSiteOrigin, pinned: boolean) => void;
  archive: (origin: SessionSiteOrigin) => void;
  move?:
    | ((origin: SessionSiteOrigin, fromChannelId: string | null, channelId: string | null) => void)
    | undefined;
  /** Add the app to the person's sidebar; `has` leaves the item out once it's there. */
  sidebar?: { has: (appId: string) => boolean; add: (appId: string) => void } | undefined;
};
export const SiteRowActionsContext = createContext<SiteRowActions | null>(null);

/** Pin and Hide say they're about the chats; an app without any has only its place in the list. */
function rowActionLabels(count: number, pinned: boolean): { pin: string; hide: string } {
  return {
    pin: `${pinned ? "Unpin" : "Pin"} ${count > 0 ? "chats" : "in list"}`,
    hide: count > 0 ? "Hide chats" : "Hide from list",
  };
}

/** Drag payload of a Site row: `{ siteId, title, channelId }` as JSON. */
export const SITE_DRAG_TYPE = "application/x-opengeni-site";

export type SiteRowDragPayload = { siteId: string; title: string; channelId: string | null };

export function readSiteRowDragPayload(value: string): SiteRowDragPayload | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const { siteId, title, channelId } = parsed as Record<string, unknown>;
    if (
      typeof siteId !== "string" ||
      typeof title !== "string" ||
      (channelId !== null && typeof channelId !== "string")
    )
      return null;
    return { siteId, title, channelId };
  } catch {
    return null;
  }
}

/** A Site's row in the rail: open the Site view, or disclose its conversations. */
export function SiteSessionGroupHeading({
  origin,
  workspaceId,
  expanded,
  onToggle,
  summary,
  count,
  relativeTime,
  depth = 0,
  active = false,
  pinned = false,
  channelId,
  channels,
}: {
  origin: SessionSiteOrigin;
  workspaceId: string;
  expanded: boolean;
  onToggle: () => void;
  summary: RailAggregateStatus;
  /** Conversations behind the row, loaded or not. */
  count: number;
  relativeTime?: string | undefined;
  depth?: number | undefined;
  active?: boolean | undefined;
  /** This person pinned the row (the app's chats) in their list. */
  pinned?: boolean | undefined;
  /** The project this row is in (null is Default); undefined when it stands for every project. */
  channelId?: string | null | undefined;
  /** Projects it can move to, as offered for chats. */
  channels?: readonly Channel[] | undefined;
}) {
  const actions = useContext(SiteRowActionsContext);
  // Held by the row, not its menu, so a duplicate still running when the
  // menu closes stays busy the next time it opens.
  const site = useSiteActions(workspaceId, origin);
  const move = actions?.move;
  // As for a chat row: listed only when there is a project to choose.
  const moveTargets =
    move && channelId !== undefined && channels && channels.length > 0
      ? [{ id: null, name: "Default" }, ...channels]
      : [];
  const canMove = moveTargets.length > 0;
  const conversations = `${count} ${count === 1 ? "conversation" : "conversations"}`;
  // A Site without conversations is a plain row: nothing to disclose.
  const disclosable = count > 0 || expanded;
  const labels = rowActionLabels(count, pinned);
  const badge = useAppBadge(workspaceId, origin.siteId, { active });
  const badgeLabel = badge
    ? badge.count > 0
      ? `, ${countBadgeLabel(badge.count)} waiting`
      : badge.dot
        ? ", new changes"
        : ""
    : "";
  const row = (
    <div
      data-site-row={origin.siteId}
      data-site-pinned={pinned ? "" : undefined}
      className={cn(
        "group relative flex h-8 w-full items-center gap-1.5 rounded-og-md border py-1 pr-1 pl-1.5 text-left text-sm pointer-coarse:h-11 pointer-coarse:py-0",
        active
          ? "border-og-accent/20 bg-og-selection text-og-fg"
          : "border-transparent text-og-fg-label hover:bg-og-hover hover:text-og-fg",
      )}
    >
      <span
        className="flex w-4 shrink-0 items-center"
        style={depth > 0 ? { marginLeft: visualTreeDepth(depth) * 12 } : undefined}
      >
        {disclosable ? (
          <button
            type="button"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${conversations} from ${origin.title}`}
            aria-expanded={expanded}
            onClick={onToggle}
            // The touch area is centred on the arrow, so it doesn't push it onto the icon.
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-og-md text-og-fg-muted outline-hidden hover:text-og-fg focus-visible:ring-1 focus-visible:ring-og-accent pointer-coarse:-mx-3.5 pointer-coarse:h-11 pointer-coarse:w-11"
          >
            <ChevronRightIcon
              className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
            />
          </button>
        ) : null}
      </span>
      <Link
        to="/workspaces/$workspaceId/sites/$siteId"
        params={{ workspaceId, siteId: origin.siteId }}
        // The Site is the open page only while none of its conversations is.
        activeOptions={{ exact: true, includeSearch: true }}
        aria-current={active ? "page" : undefined}
        // Without conversations there is no status to announce.
        aria-label={`Open ${origin.title}${badgeLabel}. App${pinned ? ". Pinned" : ""}${count > 0 ? `, ${conversations}. ${summary.label}` : ""}`}
        // Drag onto a project to move the row there, like a chat row, or onto
        // the canvas to open the app beside what's there.
        draggable
        data-app-drag={origin.siteId}
        onDragStart={(event) => {
          event.stopPropagation();
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(APP_DRAG_TYPE, origin.siteId);
          event.dataTransfer.setData(SESSION_WORKSPACE_DRAG_TYPE, workspaceId);
          if (!canMove) return;
          event.dataTransfer.setData(
            SITE_DRAG_TYPE,
            JSON.stringify({
              siteId: origin.siteId,
              title: origin.title,
              channelId: channelId ?? null,
            } satisfies SiteRowDragPayload),
          );
        }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-og-sm outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-1 focus-visible:ring-offset-og-surface-1"
      >
        <AppAvatar
          app={{ id: origin.siteId, title: origin.title, avatar: origin.avatar }}
          workspaceId={workspaceId}
          size="xs"
          fallback={
            <PanelsTopLeftIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-fg-muted" />
          }
        />
        <span className="min-w-0 truncate">{origin.title}</span>
        {count > 0 ? (
          <span aria-hidden="true" className="shrink-0 text-xs tabular-nums text-og-fg-subtle">
            {count}
          </span>
        ) : null}
        <span className="min-w-0 flex-1" />
        <RailTrailingMetadata
          summary={summary}
          relativeTime={relativeTime}
          // In the row's reserved metadata slots, so the title keeps its width.
          badge={
            badge && (badge.count > 0 || badge.dot) ? (
              <CountBadge count={badge.count} dot={badge.dot} className="ml-0" />
            ) : undefined
          }
          quickActionSlots={actions ? 2 : 0}
        />
      </Link>
      {actions ? (
        <>
          <div className={RAIL_ROW_QUICK_ACTIONS_CLASS} data-site-quick-actions={origin.siteId}>
            <RailRowQuickAction
              label={`${labels.pin}: ${origin.title}`}
              tooltip={labels.pin}
              data-site-actions={origin.siteId}
              data-site-action="pin"
              onActivate={() => actions.pin(origin, !pinned)}
            >
              {pinned ? UNPIN_QUICK_ACTION_ICON : PIN_QUICK_ACTION_ICON}
            </RailRowQuickAction>
            <RailRowQuickAction
              label={`${labels.hide}: ${origin.title}`}
              tooltip={labels.hide}
              data-site-actions={origin.siteId}
              data-site-action="archive"
              onActivate={() => actions.archive(origin)}
            >
              <EyeOffIcon className="size-3.5" />
            </RailRowQuickAction>
          </div>
          {/* Touch has no hover or right-click: the same actions in a menu. */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Actions for ${origin.title}`}
                data-site-actions={origin.siteId}
                data-site-actions-mode="overflow"
                className={RAIL_ROW_OVERFLOW_TRIGGER_CLASS}
              >
                <EllipsisIcon className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-40" data-site-menu={origin.siteId}>
              <SiteRowMenuItems
                menu="dropdown"
                origin={origin}
                site={site}
                workspaceId={workspaceId}
                pinned={pinned}
                labels={labels}
                actions={actions}
                moveTargets={moveTargets}
                channelId={channelId}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      ) : null}
    </div>
  );
  if (!actions) return row;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-40" data-site-menu={origin.siteId}>
        <SiteRowMenuItems
          menu="context"
          origin={origin}
          site={site}
          workspaceId={workspaceId}
          pinned={pinned}
          labels={labels}
          actions={actions}
          moveTargets={moveTargets}
          channelId={channelId}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * A Site row's menu, the same for right-click and "…": what a chat row
 * offers that fits a Site (Copy link, Copy title, Pin and Hide for its chats,
 * Move to project), plus the Site's own: Duplicate, Site details and, once known to
 * be on the web, Open published Site (last, so nothing moves when it shows). Renaming has no place here: a Site is
 * named by what it publishes.
 */
function SiteRowMenuItems({
  menu,
  origin,
  site,
  workspaceId,
  pinned,
  labels,
  actions,
  moveTargets,
  channelId,
}: {
  menu: "context" | "dropdown";
  origin: SessionSiteOrigin;
  site: SiteActions;
  workspaceId: string;
  pinned: boolean;
  labels: { pin: string; hide: string };
  actions: SiteRowActions;
  moveTargets: readonly { id: string | null; name: string }[];
  channelId: string | null | undefined;
}) {
  const Item = (menu === "context" ? ContextMenuItem : DropdownMenuItem) as typeof DropdownMenuItem;
  const Separator = menu === "context" ? ContextMenuSeparator : DropdownMenuSeparator;
  const Label = menu === "context" ? ContextMenuLabel : DropdownMenuLabel;
  return (
    <>
      <Item data-site-action="copy-link" onSelect={site.copyLink}>
        <LinkIcon className="size-4" />
        Copy link
      </Item>
      <Item data-site-action="copy-title" onSelect={site.copyTitle}>
        <CopyIcon className="size-4" />
        Copy title
      </Item>
      <Item onSelect={() => actions.pin(origin, !pinned)}>
        <PinIcon className={pinned ? "size-4 fill-current" : "size-4"} />
        {labels.pin}
      </Item>
      {actions.sidebar && !actions.sidebar.has(origin.siteId) ? (
        <Item
          data-site-action="add-to-sidebar"
          onSelect={() => actions.sidebar?.add(origin.siteId)}
        >
          <PanelLeftIcon className="size-4" />
          Add to sidebar
        </Item>
      ) : null}
      {site.duplicate ? (
        <Item
          data-site-action="duplicate"
          disabled={site.duplicate.busy}
          onSelect={site.duplicate.run}
        >
          <CopyPlusIcon className="size-4" />
          {site.duplicate.busy ? "Duplicating…" : "Duplicate"}
        </Item>
      ) : null}
      <Item asChild data-site-action="details">
        <Link {...site.details}>
          <InfoIcon className="size-4" />
          App details
        </Link>
      </Item>
      <Item onSelect={() => actions.archive(origin)}>
        <EyeOffIcon className="size-4" />
        {labels.hide}
      </Item>
      {/* Last, as these show once loaded: nothing above moves. */}
      <AppBadgeMuteItem item={Item} workspaceId={workspaceId} origin={origin} />
      <OpenPublishedSiteItem item={Item} workspaceId={workspaceId} siteId={origin.siteId} />
      {moveTargets.length > 0 ? (
        <>
          <Separator />
          <Label>Move to project</Label>
          {moveTargets.map((channel) => {
            const current = (channelId ?? null) === channel.id;
            return (
              <Item
                key={channel.id ?? "default"}
                aria-current={current ? "true" : undefined}
                onSelect={() => {
                  if (!current) actions.move?.(origin, channelId ?? null, channel.id);
                }}
              >
                <FolderIcon aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                <DropdownMenuCheck checked={current} />
              </Item>
            );
          })}
        </>
      ) : null}
    </>
  );
}

/** Mute or unmute the app's sidebar badge for this person; only for an app with badge rules. */
function AppBadgeMuteItem({
  item: Item,
  workspaceId,
  origin,
}: {
  item: typeof DropdownMenuItem;
  workspaceId: string;
  origin: SessionSiteOrigin;
}) {
  const badge = useAppBadge(workspaceId, origin.siteId);
  if (!badge) return null;
  const muted = badge.muted;
  return (
    <Item
      data-site-action="badge-mute"
      onSelect={() =>
        void badge.setMuted(!muted).catch((error: unknown) =>
          toast.error(muted ? "Couldn't unmute the badge." : "Couldn't mute the badge.", {
            description: userErrorText(error),
          }),
        )
      }
    >
      {muted ? <BellIcon className="size-4" /> : <BellOffIcon className="size-4" />}
      {muted ? "Unmute badge" : "Mute badge"}
    </Item>
  );
}
