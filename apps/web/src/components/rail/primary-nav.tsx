import { useRouterState } from "@tanstack/react-router";
import { ChevronDownIcon, EllipsisIcon } from "lucide-react";
import { Fragment, useState } from "react";
import { toast } from "sonner";
import type { NewSidebarItem, SidebarLayoutChange, SidebarLayoutResponse } from "@opengeni/sdk";
import { sidebarNavItemId, sidebarNavItemKey } from "@opengeni/contracts/sidebar-layout";
import {
  readSiteRowDragPayload,
  SITE_DRAG_TYPE,
} from "@opengeni/react/app/components/rail/site-session-group-heading";

import {
  navEntryKey,
  removableNavEntry,
  useHiddenNavEntries,
  useRemoveNavEntry,
} from "./hidden-nav-entries";
import {
  arrangeNav,
  itemIdsIn,
  itemsInOrderOf,
  layoutPlacement,
  moveNavEntry,
  NAV_GROUP_KEY,
  navArrangementToSave,
  replayNavMove,
  placeSidebarItems,
  stepNavEntry,
  storedNavOrder,
  type NavArrangement,
} from "./nav-order";
import { SidebarEntryMenu } from "./sidebar-entry-menu";
import { useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";
import {
  ITEM_DRAG_TYPE,
  readDraggedItem,
  useSidebarLayoutRows,
  type DraggedItem,
} from "@/components/sidebar-layout/sidebar-layout-section";
import { RailNewSessionLink } from "@opengeni/react/app/components/rail/rail-sections";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { useKnowledgeReviewIndicator } from "./use-knowledge-review-indicator";
import { useScheduledTaskAttentionIndicator } from "./use-scheduled-task-attention";
import { useMeetingRecorderState } from "@opengeni/react/meetings";
import { InboxLink } from "@/components/rail/inbox-link";
import { useRail } from "@opengeni/react/app/components/rail/rail-context";
import { WorkspaceConfigLink } from "@/components/rail/workspace-config-link";
import {
  automationsUnderCapabilities,
  groupedWorkspaceItems,
  isNavItemActive,
  navItemKey,
  PRIMARY_WORKSPACE_ITEMS,
  primaryWorkspaceItems,
  type WorkspaceConfigItem,
} from "@/components/rail/workspace-nav-data";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { Button } from "@opengeni/react/ui/button";
import { cn } from "@opengeni/react/app/lib/utils";

/** Whether the simplified interface's "Advanced" group is open. */
const GROUP_EXPANDED_KEY = "opengeni.rail.advanced";

function initialGroupExpanded(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

const MEETINGS = "/workspaces/$workspaceId/meetings";

/** The current page, as the rail's entries tell theirs apart (Apps is Artifacts' Apps tab). */
function useNavLocation(): { pathname: string; kind: string | undefined } {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const kind = useRouterState({
    select: (state) => {
      const value = (state.location.search as { kind?: unknown } | undefined)?.kind;
      return typeof value === "string" ? value : undefined;
    },
  });
  return { pathname, kind };
}

export function WorkspaceShortcutLinks({
  className,
  pending,
  scheduleAttention,
  entries,
  layout = false,
  routes = true,
}: {
  className?: string;
  pending?: boolean;
  scheduleAttention?: boolean;
  /** Entries placed among the shortcuts in the person's order: "New session" and Inbox. */
  entries?: Readonly<Record<string, React.ReactNode>>;
  /** The sidebar's own items (apps, links, groups), placed among the entries in the person's order. */
  layout?: boolean;
  /** False on the phone's Sessions tab: only `entries` and the sidebar's items show. */
  routes?: boolean;
}) {
  const rail = useRail();
  const fetchedPending = useKnowledgeReviewIndicator(
    rail.workspaceId,
    routes && pending === undefined,
  );
  const pendingKnowledge = pending ?? fetchedPending;
  const fetchedAttention = useScheduledTaskAttentionIndicator(
    rail.workspaceId,
    routes && scheduleAttention === undefined,
  );
  const schedulesNeedAttention = scheduleAttention ?? fetchedAttention;
  const recorderState = useMeetingRecorderState();
  const recording = recorderState === "recording" || recorderState === "paused";
  const location = useNavLocation();
  const { simplified } = useSimplifiedInterface();
  const hiddenEntries = useHiddenNavEntries(rail.workspaceId);
  const removeEntry = useRemoveNavEntry(rail.workspaceId);
  const rows = useSidebarLayoutRows();
  // Items are always arranged, so a move where they don't show (the phone's
  // Workspace tab) keeps their places; only `layout` shows them.
  const itemKeys = rows.keys;
  const order = useNavOrder(rail.workspaceId);
  // Meetings is one of the Apps in the full console: it has a line of its own
  // only once this person pins it (the Meetings card on the Apps page).
  const meetingsPinned = !simplified && order.names("meetings");
  const front = primaryWorkspaceItems(simplified, meetingsPinned);
  // The full console has no folded group.
  const group = groupedWorkspaceItems(simplified);
  const groupKey = GROUP_EXPANDED_KEY;
  const [expandedByKey, setExpandedByKey] = useState<Record<string, boolean>>({});
  const groupExpanded = expandedByKey[groupKey] ?? initialGroupExpanded(groupKey);
  const setGroupExpanded = (next: boolean) => {
    setExpandedByKey((current) => ({ ...current, [groupKey]: next }));
    try {
      window.localStorage.setItem(groupKey, String(next));
    } catch {
      // Keep the in-memory choice when storage is unavailable.
    }
  };
  // Automations is a tab of Capabilities in the full console: Capabilities is
  // the page you are on there, and carries its attention mark. Meetings,
  // unpinned, is one of the Apps (a recording keeps its own link, below).
  const automationsTab = automationsUnderCapabilities(simplified);
  // Switched off on the Apps page, a Meetings the order names stays there,
  // hidden, keeping its place (and the places of what follows it).
  const meetingsShown = meetingsPinned && !hiddenEntries.targets.has(MEETINGS);
  const meetingsInApps = !simplified && !meetingsShown && !recording;
  const active = (item: WorkspaceConfigItem) =>
    isNavItemActive(location, rail.workspaceId, item, {
      automationsInCapabilities: automationsTab,
      meetingsInApps,
    });
  const needsReview = (item: WorkspaceConfigItem) =>
    item.to === "/workspaces/$workspaceId/state" && pendingKnowledge;
  const needsAttention = (item: WorkspaceConfigItem) =>
    item.to ===
      (automationsTab
        ? "/workspaces/$workspaceId/plugins"
        : "/workspaces/$workspaceId/automations") && schedulesNeedAttention;
  const recordingHere = (item: WorkspaceConfigItem) => recording && item.to === MEETINGS;
  // An entry this person hid still shows while it's the page they're on or
  // something waits for them there.
  const shown = (item: WorkspaceConfigItem) =>
    !hiddenEntries.targets.has(navItemKey(item)) ||
    active(item) ||
    needsReview(item) ||
    needsAttention(item) ||
    recordingHere(item);
  // A meeting being recorded keeps its link even where the interface leaves
  // Meetings out, so the recording can always be reached and stopped.
  const unlistedRecording =
    routes && recording && ![...front, ...(group?.items ?? [])].some((item) => item.to === MEETINGS)
      ? PRIMARY_WORKSPACE_ITEMS.filter((item) => item.to === MEETINGS)
      : [];
  const link = (item: WorkspaceConfigItem) => (
    <WorkspaceConfigLink
      key={navItemKey(item)}
      item={item}
      needsReview={needsReview(item)}
      needsAttention={needsAttention(item)}
      recording={recordingHere(item)}
      workspaceId={rail.workspaceId}
      variant="rail"
      collapsed={rail.collapsed}
      active={active(item)}
      onNavigate={() => rail.setDrawerOpen(false)}
    />
  );
  // The person's order: the extra entries first, as the rail always had them,
  // then the shortcuts and the group, with the sidebar's items among them.
  const items = new Map<string, WorkspaceConfigItem>();
  for (const item of [...front, ...(group?.items ?? [])])
    items.set(navEntryKey(navItemKey(item)), item);
  const extraKeys = Object.keys(entries ?? {});
  /** The rail's own arrangement, with Meetings among the entries once it is pinned (in `saved`). */
  const defaultsFor = (saved: readonly string[] | null): NavArrangement => ({
    top: [
      ...extraKeys,
      ...primaryWorkspaceItems(simplified, !simplified && (saved ?? []).includes("meetings")).map(
        (item) => navEntryKey(navItemKey(item)),
      ),
      ...(group ? [NAV_GROUP_KEY] : []),
    ],
    group: (group?.items ?? []).map((item) => navEntryKey(navItemKey(item))),
  });
  const arrangement = order.arrange(
    defaultsFor(meetingsPinned ? ["meetings"] : null),
    itemKeys,
    group !== null,
  );
  const isItem = (key: string) => sidebarNavItemId(key) !== null;
  const visible = (key: string) =>
    isItem(key)
      ? layout && rows.shown(key) !== null
      : key in (entries ?? {}) || (routes && items.has(key) && shown(items.get(key)!));
  const grouped = routes ? arrangement.group.filter(visible) : [];
  const surfacedKeys = grouped.filter((key) => {
    const item = items.get(key);
    return (
      !!item && (active(item) || needsReview(item) || needsAttention(item) || recordingHere(item))
    );
  });
  // The group opens and closes only when asked. Closed, it still shows the
  // page you are on and anything waiting for you, so nothing is folded away.
  const groupOpen = groupExpanded;
  const canMove = order.canChange && !rail.collapsed;
  // What the rail shows right now, so a keyboard move always moves past
  // something you can see.
  const onScreen = (key: string) =>
    key === NAV_GROUP_KEY
      ? grouped.length > 0
      : arrangement.group.includes(key)
        ? groupOpen
          ? visible(key)
          : surfacedKeys.includes(key)
        : key === "inbox" && hiddenEntries.inbox
          ? // A hidden Inbox shows only while something waits there.
            Boolean(document.querySelector('[data-sidebar-entry="inbox"] a'))
          : visible(key);
  const [moved, setMoved] = useState("");
  // An empty group keeps its name while an entry is dragged, to drop it back in.
  const [dragging, setDragging] = useState(false);
  const labelOf = (key: string) =>
    key === NAV_GROUP_KEY
      ? (group?.label ?? key)
      : (rows.shown(key)?.label ??
        items.get(key)?.label ??
        EXTRA_ENTRY_LABELS[key] ??
        key.replace(/_/g, " "));
  /**
   * Save a move. A sidebar item that moved also takes its place in the
   * layout's own order (what the Sidebar page lists), in the same change;
   * `extra` brings an item in from a group or the Sessions list.
   */
  const commit = (
    move: (arrangement: NavArrangement) => NavArrangement | null,
    key: string,
    extra?: { fromGroup: true } | { add: NewSidebarItem },
  ) => {
    const next = move(arrangement);
    if (!next) return;
    const id = sidebarNavItemId(key);
    // The item's place in the layout's own order, from the arrangement the
    // move is made on when it saves (`after` null: it no longer moves).
    const itemChanges = (
      before: NavArrangement,
      after: NavArrangement | null,
    ): SidebarLayoutChange[] => {
      if (id === null) return [];
      const place = after ? layoutPlacement(after.top, itemIdsIn(before.top), id) : null;
      if (extra && "add" in extra) return [{ op: "add", item: extra.add, ...place }];
      if (!place) return [];
      return [
        {
          op: "move",
          itemId: id,
          ...(extra && "fromGroup" in extra ? { groupId: null } : {}),
          ...place,
        },
      ];
    };
    order.save(
      next,
      move,
      { defaultsFor, items: itemKeys, withGroup: group !== null },
      itemChanges,
    );
  };
  const step = (key: string, direction: -1 | 1) => {
    const move = (current: NavArrangement) =>
      stepNavEntry(current, key, direction, groupOpen, onScreen);
    if (!move(arrangement)) return;
    commit(move, key);
    // A changed text each time, so the same move twice is announced twice.
    const text = `Moved ${labelOf(key)} ${direction < 0 ? "up" : "down"}.`;
    setMoved((current) => (current === text ? `${text}\u200b` : text));
  };
  const moves = (key: string) =>
    canMove
      ? {
          up: stepNavEntry(arrangement, key, -1, groupOpen, onScreen)
            ? () => step(key, -1)
            : undefined,
          down: stepNavEntry(arrangement, key, 1, groupOpen, onScreen)
            ? () => step(key, 1)
            : undefined,
        }
      : undefined;
  /** A drop on `target`: an entry, an item of the sidebar or one of its groups, or an app from the Sessions list. */
  const drop = (target: string, data: DataTransfer, at: "before" | "after" | "into") => {
    const dragged = data.getData(NAV_DRAG_TYPE);
    if (at === "into" && isItem(target)) {
      // Into one of the sidebar's groups: its own rules (items, apps; not entries).
      const change = rows.dropInto(target, data);
      if (change) order.change([change]);
      return;
    }
    if (dragged) return commit((current) => moveNavEntry(current, dragged, target, at), dragged);
    if (at === "into") return;
    // An entry the rail doesn't show yet, added last and then moved.
    const withKey = (key: string) => (current: NavArrangement) =>
      moveNavEntry({ top: [...current.top, key], group: current.group }, key, target, at);
    const child = readDraggedItem(data.getData(ITEM_DRAG_TYPE));
    if (child) {
      // Out of a group to the top: only a person's own items change group.
      if (child.origin !== "personal" || child.type === "group") return;
      const key = sidebarNavItemKey(child.id);
      return commit(withKey(key), key, { fromGroup: true });
    }
    const site = readSiteRowDragPayload(data.getData(SITE_DRAG_TYPE));
    if (site) {
      // Its id is chosen here, so its place among the entries saves with it.
      const id = `my-app-${randomItemSuffix()}`;
      const key = sidebarNavItemKey(id);
      commit(withKey(key), key, {
        add: { id, type: "app", appId: site.siteId },
      });
    }
  };
  const entry = (key: string) => {
    if (isItem(key)) {
      const item = rows.shown(key);
      if (!item) return null;
      return (
        <Fragment key={key}>
          {rows.render(key, {
            mobile: rail.isMobile,
            moves: moves(key),
            renderWrap: (row) => (
              <NavDragRow
                entryKey={key}
                canMove={canMove}
                group={item.type === "group"}
                item={{ id: item.id, parentId: null, origin: item.origin, type: item.type }}
                onDrop={(data, at) => drop(key, data, at)}
                onStep={(direction) => step(key, direction)}
                onDragging={setDragging}
              >
                {row}
              </NavDragRow>
            ),
          })}
        </Fragment>
      );
    }
    const content = entries?.[key] ?? (items.has(key) ? link(items.get(key)!) : null);
    if (!content) return null;
    const entryMoves = moves(key);
    return (
      <NavDragRow
        key={key}
        entryKey={key}
        canMove={canMove}
        onDrop={(data, at) => drop(key, data, at)}
        onStep={(direction) => step(key, direction)}
        onDragging={setDragging}
      >
        <SidebarEntryMenu
          entry={key}
          onRemove={
            removeEntry && removableNavEntry(key) ? () => removeEntry(key, labelOf(key)) : undefined
          }
          onMoveUp={entryMoves?.up}
          onMoveDown={entryMoves?.down}
        >
          {content}
        </SidebarEntryMenu>
      </NavDragRow>
    );
  };
  const groupMoves = moves(NAV_GROUP_KEY);
  const groupBlock =
    !group || (grouped.length === 0 && !(canMove && dragging && routes)) ? null : rail.collapsed ? (
      // The icon rail has no room for a group: its pages keep their icons.
      <Fragment key={NAV_GROUP_KEY}>{grouped.map(entry)}</Fragment>
    ) : (
      <Fragment key={NAV_GROUP_KEY}>
        <NavDragRow
          entryKey={NAV_GROUP_KEY}
          canMove={canMove}
          group
          onDrop={(data, at) => drop(NAV_GROUP_KEY, data, at)}
          onStep={(direction) => step(NAV_GROUP_KEY, direction)}
          onDragging={setDragging}
        >
          <SidebarEntryMenu
            entry={NAV_GROUP_KEY}
            onMoveUp={groupMoves?.up}
            onMoveDown={groupMoves?.down}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={groupOpen}
              onClick={() => setGroupExpanded(!groupOpen)}
              className="h-8 w-full justify-start gap-2.5 rounded-md px-2.5 font-normal text-fg-label hover:text-fg pointer-coarse:h-10"
            >
              <EllipsisIcon aria-hidden="true" className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">{group.label}</span>
              <ChevronDownIcon
                aria-hidden="true"
                className={cn("size-3.5 shrink-0 transition-transform", groupOpen && "rotate-180")}
              />
            </Button>
          </SidebarEntryMenu>
        </NavDragRow>
        {groupOpen || surfacedKeys.length > 0 ? (
          <div className="grid gap-0.5 pl-3">{(groupOpen ? grouped : surfacedKeys).map(entry)}</div>
        ) : null}
      </Fragment>
    );
  const place = (key: string) =>
    key === NAV_GROUP_KEY ? groupBlock : visible(key) ? entry(key) : null;
  const List = layout ? "nav" : "div";
  // Items after the last entry come after everything the rail has, as the
  // sidebar's items always did, and so does Customize.
  let lastEntry = arrangement.top.length - 1;
  while (lastEntry >= 0 && isItem(arrangement.top[lastEntry]!)) lastEntry -= 1;
  return (
    <List
      // With the sidebar's own links it is the rail's links landmark, as their section was.
      {...(layout ? { "aria-label": "Workspace links" } : {})}
      className={cn("grid gap-0.5", layout && "group/layout", className)}
    >
      {arrangement.top.slice(0, lastEntry + 1).map(place)}
      {unlistedRecording.map(link)}
      {arrangement.top.slice(lastEntry + 1).map(place)}
      {layout ? rows.customize : null}
      {canMove ? (
        <span aria-live="polite" className="sr-only">
          {moved}
        </span>
      ) : null}
    </List>
  );
}

/** A short random id part for an item added here (`my-app-…`). */
function randomItemSuffix(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return [...bytes]
    .map((byte) => byte.toString(36).padStart(2, "0"))
    .join("")
    .slice(0, 10);
}

const EXTRA_ENTRY_LABELS: Readonly<Record<string, string>> = {
  new_session: "New session",
  inbox: "Inbox",
};

const NAV_DRAG_TYPE = "application/x-opengeni-rail-entry";

/**
 * One rail entry the person can drag to another place (onto the group's name
 * to put it inside), or move with Alt+ArrowUp and Alt+ArrowDown. A sidebar
 * item's row is one too, and also carries the item, so a group of the
 * sidebar can take it; rows take apps dragged from the Sessions list.
 */
function NavDragRow({
  entryKey,
  canMove,
  group,
  item,
  onDrop,
  onStep,
  onDragging,
  children,
}: {
  entryKey: string;
  canMove: boolean;
  /** A group's name: the middle of it drops into the group. */
  group?: boolean;
  /** The sidebar item this row is, if it is one. */
  item?: DraggedItem;
  onDrop: (data: DataTransfer, at: "before" | "after" | "into") => void;
  onStep: (direction: -1 | 1) => void;
  onDragging: (dragging: boolean) => void;
  children: React.ReactNode;
}) {
  const [over, setOver] = useState<"before" | "after" | "into" | null>(null);
  if (!canMove) return <>{children}</>;
  const zone = (event: React.DragEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const y = (event.clientY - box.top) / Math.max(box.height, 1);
    if (group && y > 0.25 && y < 0.75) return "into" as const;
    return y < 0.5 ? ("before" as const) : ("after" as const);
  };
  const accepts = (event: React.DragEvent<HTMLDivElement>) =>
    [NAV_DRAG_TYPE, ITEM_DRAG_TYPE, SITE_DRAG_TYPE].some((type) =>
      event.dataTransfer.types.includes(type),
    );
  return (
    <div
      className="relative"
      data-nav-entry={entryKey}
      draggable
      onDragStart={(event) => {
        event.stopPropagation();
        event.dataTransfer.setData(NAV_DRAG_TYPE, entryKey);
        if (item) event.dataTransfer.setData(ITEM_DRAG_TYPE, JSON.stringify(item));
        event.dataTransfer.effectAllowed = "move";
        onDragging(true);
      }}
      onDragEnd={() => onDragging(false)}
      onDragOver={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(zone(event));
      }}
      onDragLeave={(event) => {
        // Moving onto the row's own link or icon isn't leaving it.
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(null);
      }}
      onDrop={(event) => {
        if (!accepts(event)) return;
        event.preventDefault();
        event.stopPropagation();
        setOver(null);
        // The dragged row may move to another parent and never see its dragend.
        onDragging(false);
        onDrop(event.dataTransfer, zone(event));
      }}
      onKeyDown={(event) => {
        if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const focused = event.currentTarget;
        onStep(event.key === "ArrowUp" ? -1 : 1);
        // Keep the moved entry focused once it renders in its new place.
        requestAnimationFrame(() =>
          focused.ownerDocument
            .querySelector<HTMLElement>(
              `[data-nav-entry="${entryKey}"] a, [data-nav-entry="${entryKey}"] button`,
            )
            ?.focus(),
        );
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

/**
 * The person's own order of the rail's entries and the sidebar's items: the
 * saved one (or the default's), and while a change saves, that change, so a
 * drop shows at once.
 */
function useNavOrder(workspaceId: string) {
  const { layout, options, updateFrom } = useSidebarLayout(workspaceId);
  // A change saving; its group is null where the rail shows none (and keeps what was saved).
  const [pending, setPending] = useState<{ top: string[]; group: string[] | null } | null>(null);
  const savedOrder = options?.navOrder ?? null;
  const savedGroup = options?.navSetup ?? null;
  // One save at a time, shared with the Apps page's Meetings switch, each
  // built from what the one before it saved, so they never undo each other.
  const queue = (
    compose: (
      latest: { navOrder?: string[] | null; navSetup?: string[] | null } | null,
      layout: SidebarLayoutResponse | null,
    ) => SidebarLayoutChange[],
  ) =>
    updateFrom((latest, latestLayout) => {
      const changes = compose(latest, latestLayout);
      return changes.length > 0 ? { scope: "personal", changes } : null;
    }).catch((error: unknown) => {
      toast.error("Couldn't change the sidebar", { description: userErrorText(error) });
    });
  return {
    canChange: layout?.personal.available === true,
    /** Whether the person's order (or the change saving) names `key`. */
    names: (key: string) => (pending?.top ?? savedOrder ?? []).includes(key),
    /**
     * The arrangement: the entries in order, the sidebar's items (`items`, in
     * their order) placed among them. Without a group (`withGroup` false, the
     * full console) every entry shows at the top.
     */
    arrange: (
      defaults: NavArrangement,
      items: readonly string[],
      withGroup: boolean,
    ): NavArrangement => {
      const order = pending?.top ?? savedOrder;
      const entries = arrangeNav(
        defaults,
        order,
        withGroup ? (pending ? pending.group : savedGroup) : [],
      );
      return {
        top: placeSidebarItems(
          entries.top,
          order,
          pending ? itemsInOrderOf(items, pending.top) : items,
        ),
        group: entries.group,
      };
    },
    /**
     * Save a move: `moved` shows at once, and `move` is made again on what
     * is saved when its turn comes (`replayNavMove`, with the items in the
     * layout's order by then), so a change saved in between stays.
     * `itemChanges` (to the items' own order) are made from that replay and
     * go in the same request. Without a group on screen (`withGroup` false)
     * only the order changes: what is inside the group stays as it was.
     */
    save: (
      moved: NavArrangement,
      move: (arrangement: NavArrangement) => NavArrangement | null,
      rail: {
        defaultsFor: (saved: readonly string[] | null) => NavArrangement;
        items: readonly string[];
        withGroup: boolean;
      },
      itemChanges: (before: NavArrangement, after: NavArrangement | null) => SidebarLayoutChange[],
    ) => {
      // Entries this interface doesn't show, and items it doesn't (hidden,
      // or ones the person can't open now), keep their saved places; the
      // server drops keys of items that are gone.
      const next = navArrangementToSave(
        moved,
        pending?.top ?? savedOrder,
        pending ? pending.group : savedGroup,
        rail.withGroup,
      );
      setPending(next);
      void queue((latest, latestLayout) => {
        const { before, after, saved } = replayNavMove(
          latest ?? null,
          rail.defaultsFor,
          latestLayout ? latestLayout.items.map((item) => sidebarNavItemKey(item.id)) : rail.items,
          rail.withGroup,
          move,
        );
        const changes = itemChanges(before, after);
        if (!saved) return changes;
        return [
          ...changes,
          {
            op: "options",
            navOrder: storedNavOrder(saved.top),
            ...(saved.group ? { navSetup: saved.group } : {}),
          },
        ];
      }).finally(() => setPending((current) => (current === next ? null : current)));
    },
    /** A change to the items alone (into a group). */
    change: (changes: SidebarLayoutChange[]) => void queue(() => changes),
  };
}

/**
 * The web app's primary navigation: "New session", the inbox and the
 * workspace shortcuts in the person's order, kept separate from workspace
 * administration.
 */
export function PrimaryNavExtras() {
  const rail = useRail();
  const pendingKnowledge = useKnowledgeReviewIndicator(rail.workspaceId);
  const schedulesNeedAttention = useScheduledTaskAttentionIndicator(rail.workspaceId);
  const hiddenEntries = useHiddenNavEntries(rail.workspaceId);
  const entries = {
    new_session: <RailNewSessionLink />,
    inbox: <InboxLink hiddenUnlessNeeded={hiddenEntries.inbox} />,
  };
  // A few entries up front (the rest under Advanced in the simplified
  // interface), so no short-screen fold,
  // with the sidebar's own items among them. Phones list the rest of the
  // entries on their Workspace tab.
  return (
    <WorkspaceShortcutLinks
      pending={pendingKnowledge}
      scheduleAttention={schedulesNeedAttention}
      entries={entries}
      layout
      routes={!rail.isMobile}
    />
  );
}
