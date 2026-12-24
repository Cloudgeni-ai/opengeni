import {
  ArchiveIcon,
  ArchiveXIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  Columns2Icon,
  EllipsisIcon,
  FolderIcon,
  LinkIcon,
  MailIcon,
  MailOpenIcon,
  PencilIcon,
  PinIcon,
  Trash2Icon,
  UserRoundPenIcon,
} from "lucide-react";
import { useContext, useEffect, useId, useRef, useState } from "react";
import { sessionAutomationWaitWords } from "../../../../components/automations/automation-model";
import { Button } from "../../../../ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "../../../../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "../../../../ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../../../../ui/hover-card";
import { formatAbsoluteTime } from "../../../../ui/time-format";
import { useAppContext } from "../../../app-context";
import { useActionShortcut } from "../../../lib/actions/actions-provider";
import { useChatOperations } from "../../../lib/actions/chat-operations";
import { archiveActionLabel, NEVER_ARCHIVE_LABEL } from "../../../lib/archive-session";
import { t } from "../../../lib/console-text";
import { railRowCreator } from "../../../lib/creator-initials";
import { useResolvedCreator } from "../../../lib/creator-labels";
import { formatWaitingSince } from "../../../lib/format";
import { isPersonalWorkspace } from "../../../lib/managed-self-context";
import { Link } from "../../../lib/navigation";
import {
  type SessionAttentionProjection,
  notifySessionAttentionChanged,
} from "../../../lib/session-attention";
import { requestSessionComposerFocus } from "../../../lib/session-focus";
import { sessionHoverDescription, sessionHoverFacts } from "../../../lib/session-hover-facts";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { useSessionOpenPrefetch } from "../../../lib/session-open-prefetch";
import {
  MAX_VISUAL_TREE_DEPTH,
  sessionInputWait,
  sessionStateLabel,
  visualTreeDepth,
} from "../../../lib/session-rail";
import {
  SESSION_TITLE_MAX_LENGTH,
  sessionDisplayTitle,
  useInlineRename,
} from "../../../lib/session-rename";
import {
  sessionDescendantCountAria,
  sessionDescendantCountText,
} from "../../../lib/session-tree-count";
import { type RailAggregateStatus, relativeTimeLabel } from "../../../lib/sessions-group";
import { useUiEventTarget } from "../../../lib/ui-events";
import { cn } from "../../../lib/utils";
import { useWaitingOnLabel } from "../../../lib/waiting-on";
import { SESSION_DRAG_TYPE, SESSION_WORKSPACE_DRAG_TYPE } from "../../../lib/workbench";
import type { Channel } from "../../../types";
import { ChatAvatar } from "../../session/chat-avatar";
import {
  SessionProfileEditorDialog,
  useCanEditSessionProfile,
} from "../../session/session-profile-editor";
import { SiteOriginLink } from "../../session/site-origin-link";
import { ProjectGlyph } from "../project-glyph";
import { useRail } from "../rail-context";
import {
  ARCHIVE_QUICK_ACTION_ICON,
  PIN_QUICK_ACTION_ICON,
  RAIL_ROW_OVERFLOW_TRIGGER_CLASS,
  RAIL_ROW_QUICK_ACTIONS_CLASS,
  RailRowQuickAction,
  UNPIN_QUICK_ACTION_ICON,
} from "../rail-row-quick-actions";
import {
  ActiveWorkMark,
  RailTrailingMetadata,
  SessionRowContent,
  sessionRowAccessibleName,
} from "../session-row-content";
import { SessionRowHoverDetails } from "../session-row-hover-details";
import type {
  ArchiveFn,
  MoveToChannelFn,
  PinFn,
  RenameFn,
  RequestDeleteFn,
  UpdateAttentionFn,
} from "./actions";
import {
  OPEN_TO_SIDE_KEYS,
  isModifiedNavigationClick,
  isOpenToSideClick,
  useOpenToSide,
} from "./open-to-side";
import { PinnedParentTitles, WorkstreamRootsContext, usePinnedJumpKey } from "./row-context";

export function SessionRow(props: {
  session: Session;
  index: number;
  /** Nesting depth; children indent one step per level. */
  depth: number;
  /** Spawned-child count; a chevron + badge appear when > 0. */
  childCount: number;
  /** True when childCount is a server traversal lower bound. */
  childCountTruncated: boolean;
  hasChildren: boolean;
  expanded: boolean;
  /** One status for this session and every hidden descendant. */
  aggregateStatus: RailAggregateStatus;
  onToggleExpand: () => void;
  active: boolean;
  focused: boolean;
  onFocus: () => void;
  onRename: RenameFn;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
  nestedInSiteId?: string | undefined;
  /** Listed among its automation's runs: named by when it ran, not the automation. */
  runOfAutomation?: boolean | undefined;
  /** Back to the first step of the automation's revealed runs, when that hides any. */
  onShowLessRuns?: (() => void) | undefined;
}) {
  const rail = useRail();
  const context = useAppContext();
  const title = sessionDisplayTitle(props.session);
  const runLabel = props.runOfAutomation ? formatAbsoluteTime(props.session.createdAt) : null;
  const archiveTarget = useWorkstreamArchiveTarget(props.session);
  const rename = useInlineRename(props.session, props.onRename);
  const canEditProfile = useCanEditSessionProfile();
  const [profileOpen, setProfileOpen] = useState(false);
  const contextPinSelection = useRef(false);
  const chatOps = useChatOperations();
  const neverArchive = chatOps.neverArchive?.(props.session) ?? null;
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const pinKeys = useActionShortcut("chat.pin");
  const renameKeys = useActionShortcut("chat.rename");
  const unreadKeys = useActionShortcut("chat.unread");
  const hasChildren = props.hasChildren;
  const focusEvents = useUiEventTarget("window");
  const creator = useResolvedCreator(props.session.workspaceId, railRowCreator(props.session));
  const jumpKey = usePinnedJumpKey(props.session.id, props.depth, rail.isMobile);
  // Resting on the row reads the chat ahead, so it opens with its content.
  const openPrefetch = useSessionOpenPrefetch(
    context.client,
    rail.workspaceId,
    props.session.id,
    !props.active && !props.nestedInSiteId,
  );
  const pinnedParentTitles = useContext(PinnedParentTitles);
  const parentTitle =
    props.depth === 0 ? (pinnedParentTitles?.get(props.session.id) ?? null) : null;
  // A key press puts the person's attention elsewhere (⌘K right after opening a
  // chat, with the pointer still on its row), so the hover card gives way, as
  // tooltips do.
  const [hoverOpen, setHoverOpen] = useState(false);
  // Dragging the row (to split it beside a pane) is no hover. The card stays
  // closed from the drag's start until the pointer really moves over the row
  // again: after a drop the browser reports the pointer entering the row it
  // left, with no move, and the card would open there and stay.
  const hoverHeld = useRef(false);
  useEffect(() => {
    if (!hoverOpen || typeof document === "undefined") return;
    const close = () => setHoverOpen(false);
    document.addEventListener("keydown", close, true);
    return () => document.removeEventListener("keydown", close, true);
  }, [hoverOpen]);
  // The right-click menu replaces the preview: it would otherwise stay drawn
  // over the menu, since the pointer is still on the row.
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  // Who started a session only adds information where other people work too.
  const personalWorkspace = isPersonalWorkspace(
    context.workspaces?.find((workspace) => workspace.id === rail.workspaceId) ?? null,
    null,
  );
  const waitingOnLabel = useWaitingOnLabel(rail.workspaceId, props.session.waitingOn);
  const stateLabel = sessionStateLabel(props.session, waitingOnLabel);
  const hoverDescendantCount = props.session.treeStats?.totalDescendants ?? props.childCount;
  const hoverDescendantCountTruncated =
    props.session.treeStats?.truncated ?? props.childCountTruncated;
  // The hover card is pointer/focus-only and not announced, so the row also
  // describes the same facts to assistive technology.
  const hoverDescriptionId = `session-hover-${useId().replaceAll(":", "")}`;
  const hoverDescription = sessionHoverDescription(
    sessionHoverFacts(props.session, {
      descendantCount: hoverDescendantCount,
      descendantCountTruncated: hoverDescendantCountTruncated,
    }),
  );
  const waiting = Boolean(sessionInputWait(props.session));
  const openToSide = useOpenToSide(props.session);
  const [, refreshWaitClock] = useState(0);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => refreshWaitClock(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, [waiting]);
  const descendantLabel = sessionDescendantLabel(props.session);
  const childCountAria = sessionDescendantCountAria(props.childCount, props.childCountTruncated);
  const depthLabel = props.depth > MAX_VISUAL_TREE_DEPTH ? `Level ${props.depth + 1}` : null;
  const relativeTime = relativeTimeLabel(t, props.session.updatedAt);
  const automationWait = sessionAutomationWaitWords(t, props.session, { now: new Date() });
  // Indent nested rows without changing the root title column. Parents and
  // leaves reserve the same compact disclosure slot, so the chevron does not
  // push a parent title away from the leaf titles beside it.
  const indentStyle =
    props.depth > 0 ? { marginLeft: visualTreeDepth(props.depth) * 12 } : undefined;

  // The open session is a selected row: the selection fill, full-strength
  // text and a faint accent edge. The border is always present (transparent
  // otherwise) so selecting a row never shifts its contents.
  const rowClassName = cn(
    "group relative flex h-8 w-full items-center gap-1.5 rounded-og-md border py-1 pl-1.5 pr-1 text-left text-sm pointer-coarse:h-11 pointer-coarse:py-0",
    rail.isMobile && "h-12 py-1.5 pointer-coarse:h-12",
    props.active
      ? "border-og-accent/20 bg-og-selection text-og-fg"
      : "border-transparent text-og-fg-label hover:bg-og-hover hover:text-og-fg",
    // The roving tab stop shows the hover wash only while it holds keyboard
    // focus; otherwise it would read as a stray hover.
    !props.active && "has-[[data-session-focus]:focus-visible]:bg-og-hover",
  );

  const lead = (
    <span className="flex w-4 shrink-0 items-center" style={indentStyle}>
      {hasChildren ? (
        <button
          type="button"
          aria-label={props.expanded ? "Collapse spawned sessions" : "Expand spawned sessions"}
          aria-expanded={props.expanded}
          onClick={(event) => {
            event.stopPropagation();
            props.onToggleExpand();
          }}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-og-md text-og-fg-muted outline-hidden hover:text-og-fg focus-visible:ring-1 focus-visible:ring-og-accent pointer-coarse:h-11 pointer-coarse:w-11"
        >
          <ChevronRightIcon
            className={cn("size-3 shrink-0 transition-transform", props.expanded && "rotate-90")}
          />
        </button>
      ) : null}
    </span>
  );

  // While renaming, the row body becomes an inline input. SessionTreeRow owns
  // the listitem semantics so its spawned-session list can remain nested.
  if (rename.editing) {
    return (
      <div className={rowClassName}>
        {lead}
        <input
          ref={rename.inputRef}
          data-session-index={props.index}
          data-session-focus
          tabIndex={props.focused ? 0 : -1}
          onFocus={props.onFocus}
          value={rename.draft}
          onChange={(event) => rename.setDraft(event.target.value)}
          onBlur={() => void rename.commit()}
          onKeyDown={(event) => {
            // Keep keystrokes (incl. Arrow/Enter/Esc) inside the field, away
            // from the list's keyboard navigation.
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              void rename.commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              rename.cancel();
            }
          }}
          maxLength={SESSION_TITLE_MAX_LENGTH}
          aria-label="Session title"
          className="min-w-0 flex-1 truncate rounded-og-sm bg-transparent text-sm outline-hidden ring-1 ring-og-accent/40 focus-visible:ring-og-accent"
        />
        <RailTrailingMetadata
          summary={props.aggregateStatus}
          automationWait={automationWait?.kind ?? null}
          automationWaitLabel={automationWait?.label}
          relativeTime={rail.isMobile ? undefined : relativeTime}
          creator={creator}
        />
      </div>
    );
  }

  return (
    <ContextMenu
      onOpenChange={(open) => {
        setContextMenuOpen(open);
        if (open) setHoverOpen(false);
      }}
    >
      <ContextMenuTrigger asChild>
        <div className={rowClassName}>
          {lead}
          {props.nestedInSiteId ? null : <SiteOriginLink session={props.session} compact />}
          <HoverCard
            openDelay={100}
            closeDelay={80}
            open={hoverOpen && !contextMenuOpen}
            onOpenChange={(open) => setHoverOpen(open && !contextMenuOpen && !hoverHeld.current)}
          >
            <HoverCardTrigger asChild>
              <Link
                {...(props.nestedInSiteId
                  ? {
                      to: "/workspaces/$workspaceId/sites/$siteId",
                      params: { workspaceId: rail.workspaceId, siteId: props.nestedInSiteId },
                      search: { conversation: props.session.id },
                    }
                  : {
                      to: "/workspaces/$workspaceId/sessions/$sessionId",
                      params: { workspaceId: rail.workspaceId, sessionId: props.session.id },
                    })}
                draggable={props.session.parentSessionId === null && !props.session.archived}
                onDragStart={(event) => {
                  if (props.session.parentSessionId !== null || props.session.archived) {
                    event.preventDefault();
                    return;
                  }
                  event.stopPropagation();
                  hoverHeld.current = true;
                  setHoverOpen(false);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(SESSION_DRAG_TYPE, props.session.id);
                  event.dataTransfer.setData(
                    SESSION_WORKSPACE_DRAG_TYPE,
                    props.session.workspaceId,
                  );
                }}
                onPointerMove={() => {
                  hoverHeld.current = false;
                }}
                {...openPrefetch}
                data-session-index={props.index}
                data-session-focus
                data-session-row={props.session.id}
                tabIndex={props.focused ? 0 : -1}
                aria-current={props.active ? "page" : undefined}
                aria-label={sessionRowAccessibleName({
                  title: runLabel
                    ? `${runLabel}, ${title}`
                    : parentTitle
                      ? `${title}, in ${parentTitle}`
                      : title,
                  stateLabel,
                  pinned: Boolean(props.session.pinned),
                  statusLabel: props.aggregateStatus.label,
                  spawnedLabel: hasChildren
                    ? childCountAria.replace("descendant", "spawned")
                    : null,
                  creator,
                })}
                aria-describedby={hoverDescription ? hoverDescriptionId : undefined}
                onFocus={props.onFocus}
                onClick={(event) => {
                  if (openToSide && isOpenToSideClick(event)) {
                    // Alt-click would otherwise download the link.
                    event.preventDefault();
                    openToSide();
                    return;
                  }
                  if (isModifiedNavigationClick(event)) return;
                  if (
                    props.session.unread &&
                    !props.session.archived &&
                    document.visibilityState === "visible" &&
                    document.hasFocus()
                  ) {
                    const projection: SessionAttentionProjection = {
                      id: props.session.id,
                      workspaceId: props.session.workspaceId,
                      unread: false,
                      ...(props.session.attentionVersion !== undefined
                        ? { attentionVersion: props.session.attentionVersion }
                        : {}),
                      lastSequence: props.session.lastSequence,
                    };
                    // A rail click is already a foreground view. Commit its exact
                    // known frontier before route data loads so a fast second
                    // navigation cannot cancel the read.
                    notifySessionAttentionChanged(projection);
                    const acceptedTransition = context.captureWorkspaceInvocation(
                      props.session.workspaceId,
                    );
                    if (acceptedTransition) {
                      const acknowledge = (retry: boolean): void => {
                        void context.client
                          .updateSessionAttention(props.session.workspaceId, props.session.id, {
                            unread: false,
                            acknowledgedThroughSequence: props.session.lastSequence,
                          })
                          .then((updated) => {
                            if (
                              context.ownsWorkspaceInvocation(
                                props.session.workspaceId,
                                acceptedTransition,
                              )
                            ) {
                              notifySessionAttentionChanged(updated);
                            }
                          })
                          .catch(() => {
                            if (
                              retry &&
                              context.ownsWorkspaceInvocation(
                                props.session.workspaceId,
                                acceptedTransition,
                              )
                            ) {
                              acknowledge(false);
                            }
                          });
                      };
                      acknowledge(true);
                    }
                  }
                  if (!rail.isMobile) {
                    requestSessionComposerFocus(focusEvents, rail.workspaceId, props.session.id);
                  }
                  rail.setDrawerOpen(false);
                }}
                className="flex h-full min-w-0 flex-1 items-center gap-1 rounded-og-sm text-left outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 focus-visible:ring-offset-1 focus-visible:ring-offset-og-surface-1"
              >
                <SessionRowContent
                  quickActionSlots={Number(!props.session.archived) + 1}
                  leading={<ChatAvatar chat={props.session} name={title} className="mr-0.5" />}
                  title={runLabel ?? title}
                  parentTitle={parentTitle}
                  stateLabel={stateLabel}
                  depthLabel={depthLabel}
                  descendantLabel={descendantLabel}
                  mobile={rail.isMobile}
                  summary={props.aggregateStatus}
                  automationWait={automationWait?.kind ?? null}
                  automationWaitLabel={automationWait?.label}
                  // A run is already named by when it ran.
                  relativeTime={rail.isMobile || runLabel ? undefined : relativeTime}
                  jumpKey={jumpKey}
                  creator={creator}
                />
              </Link>
            </HoverCardTrigger>
            <HoverCardContent
              // The narrow rail fills the screen, so there is no room beside it.
              side={rail.isMobile ? "bottom" : "right"}
              collisionPadding={8}
              className="w-80 max-w-[calc(100vw-16px)] p-3.5"
            >
              <SessionRowHoverDetails
                session={props.session}
                title={title}
                descendantCount={hoverDescendantCount}
                descendantCountTruncated={hoverDescendantCountTruncated}
                showCreator={!personalWorkspace}
              />
            </HoverCardContent>
          </HoverCard>
          {hoverDescription ? (
            <span id={hoverDescriptionId} hidden>
              {hoverDescription}
            </span>
          ) : null}
          <RowQuickActions
            session={props.session}
            onPin={props.onPin}
            onArchive={props.onArchive}
          />
          <RowActionsMenu
            session={props.session}
            onRename={rename.startEditing}
            onPin={props.onPin}
            channels={props.channels}
            onMoveToChannel={props.onMoveToChannel}
            onUpdateAttention={props.onUpdateAttention}
            onArchive={props.onArchive}
            onRequestDelete={props.onRequestDelete}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="min-w-40"
        data-session-menu={props.session.id}
        onCloseAutoFocus={(event) => {
          if (!contextPinSelection.current) return;
          // The original trigger is about to be unmounted by the optimistic
          // group move. SessionList restores the corresponding remounted row.
          event.preventDefault();
          contextPinSelection.current = false;
        }}
      >
        {props.onShowLessRuns ? (
          <>
            <ContextMenuItem onSelect={props.onShowLessRuns}>
              <ChevronsDownUpIcon aria-hidden="true" />
              Show less
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        {openToSide ? (
          <>
            <ContextMenuItem onSelect={openToSide}>
              <Columns2Icon className="size-4" />
              Open to the side
              <ContextMenuShortcut>{OPEN_TO_SIDE_KEYS}</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuItem aria-keyshortcuts={renameKeys?.ariaKeys} onSelect={rename.startEditing}>
          <PencilIcon className="size-4" />
          Rename
          {renameKeys ? <ContextMenuShortcut>{renameKeys.label}</ContextMenuShortcut> : null}
        </ContextMenuItem>
        {canEditProfile ? (
          <ContextMenuItem onSelect={() => setProfileOpen(true)}>
            <UserRoundPenIcon className="size-4" />
            Edit profile…
          </ContextMenuItem>
        ) : null}
        <ContextMenuItem
          aria-keyshortcuts={copyLinkKeys?.ariaKeys}
          onSelect={() => void chatOps.copyLink(props.session)}
        >
          <LinkIcon className="size-4" />
          Copy link
          {copyLinkKeys ? <ContextMenuShortcut>{copyLinkKeys.label}</ContextMenuShortcut> : null}
        </ContextMenuItem>
        {!props.session.archived ? (
          <>
            <ContextMenuItem
              aria-keyshortcuts={pinKeys?.ariaKeys}
              onSelect={() => {
                contextPinSelection.current = true;
                void props.onPin(props.session, !props.session.pinned, "row");
              }}
            >
              <PinIcon className={props.session.pinned ? "size-4 fill-current" : "size-4"} />
              {props.session.pinned ? "Unpin" : "Pin"}
              {pinKeys ? <ContextMenuShortcut>{pinKeys.label}</ContextMenuShortcut> : null}
            </ContextMenuItem>
            <ContextMenuItem
              aria-keyshortcuts={unreadKeys?.ariaKeys}
              onSelect={() =>
                void props.onUpdateAttention(props.session, { unread: !props.session.unread })
              }
            >
              {props.session.unread ? (
                <MailOpenIcon className="size-4" />
              ) : (
                <MailIcon className="size-4" />
              )}
              {props.session.unread ? "Mark as read" : "Mark as unread"}
              {unreadKeys ? <ContextMenuShortcut>{unreadKeys.label}</ContextMenuShortcut> : null}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() =>
                void props.onUpdateAttention(props.session, {
                  activelyWorking: !props.session.activelyWorking,
                })
              }
            >
              <ActiveWorkMark className="size-4" />
              {props.session.activelyWorking ? "Stop actively working" : "Mark as actively working"}
            </ContextMenuItem>
          </>
        ) : null}
        {rowArchiveLabel(context, props.session, archiveTarget) ? (
          <ContextMenuItem onSelect={() => void props.onArchive(archiveTarget, true)}>
            <ArchiveIcon className="size-4" />
            {rowArchiveLabel(context, props.session, archiveTarget)}
          </ContextMenuItem>
        ) : null}
        {neverArchive !== null ? (
          <ContextMenuItem
            role="menuitemcheckbox"
            aria-checked={neverArchive}
            onSelect={() => void chatOps.setNeverArchive?.(props.session, !neverArchive)}
          >
            <ArchiveXIcon className="size-4" />
            {NEVER_ARCHIVE_LABEL}
            <DropdownMenuCheck checked={neverArchive} />
          </ContextMenuItem>
        ) : null}
        {props.session.parentSessionId === null && props.session.archived ? (
          <ContextMenuItem
            variant="destructive"
            onSelect={() => props.onRequestDelete(props.session)}
          >
            <Trash2Icon className="size-4" />
            Delete chat
          </ContextMenuItem>
        ) : null}
        {props.channels.length > 0 &&
        props.session.parentSessionId === null &&
        !props.session.archived ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuLabel>Move to project</ContextMenuLabel>
            {[{ id: null, name: "Default" }, ...props.channels].map((channel) => {
              const current = props.session.channelId === channel.id;
              return (
                <ContextMenuItem
                  key={channel.id ?? "default"}
                  aria-current={current ? "true" : undefined}
                  onSelect={() => {
                    if (current) return;
                    contextPinSelection.current = true;
                    void props.onMoveToChannel(props.session, channel.id, "row");
                  }}
                >
                  {channel.id === null ? (
                    <FolderIcon aria-hidden="true" />
                  ) : (
                    <ProjectGlyph project={channel} className="size-4" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <DropdownMenuCheck checked={current} />
                </ContextMenuItem>
              );
            })}
          </>
        ) : null}
      </ContextMenuContent>
      {context.updateSessionProfile && profileOpen ? (
        <SessionProfileEditorDialog
          session={props.session}
          update={context.updateSessionProfile}
          open={profileOpen}
          onOpenChange={setProfileOpen}
        />
      ) : null}
    </ContextMenu>
  );
}

function sessionDescendantLabel(session: Session): string | null {
  const stats = session.treeStats;
  if (!stats || stats.totalDescendants === 0) return null;
  const live = stats.runningDescendants + stats.queuedDescendants;
  const total = sessionDescendantCountText(stats.totalDescendants, stats.truncated);
  if (stats.attentionDescendants > 0) {
    const waiting = stats.attentionSince ? formatWaitingSince(stats.attentionSince) : "";
    return `${stats.attentionDescendants} need you${waiting ? ` for ${waiting}` : ""} · ${total} total`;
  }
  if (live > 0) return `${live} active · ${total} total`;
  return `${total} session${stats.totalDescendants === 1 && !stats.truncated ? "" : "s"}`;
}

/**
 * What archive acts on for a row: a top-level session itself, a spawned one
 * its workstream's root (archive belongs to the whole workstream). The root
 * is the loaded one when known; otherwise the row, resolved on archive.
 */
function useWorkstreamArchiveTarget(session: Session): Session {
  const roots = useContext(WorkstreamRootsContext);
  return session.parentSessionId === null
    ? session
    : (roots?.get(session.rootSessionId) ?? session);
}

/** "Archive" (or "Archive workstream" on a spawned row) where allowed, otherwise null. */
function rowArchiveLabel(
  context: Parameters<typeof archiveActionLabel>[0],
  session: Session,
  target: Session,
): string | null {
  const label = archiveActionLabel(context, target);
  if (label === null || session.parentSessionId === null) return label;
  return `${label} workstream`;
}

/**
 * The two common row actions stay one click away on desktop, over the row's
 * time and status. Keyboard focus reveals the same controls as hover;
 * right-click still opens the complete context menu owned by SessionRow.
 */
export function RowQuickActions({
  session,
  onPin,
  onArchive,
}: {
  session: Session;
  onPin: PinFn;
  onArchive: ArchiveFn;
}) {
  const archiveContext = useAppContext();
  const target = useWorkstreamArchiveTarget(session);
  const canPin = !session.archived;
  const archiveLabel = rowArchiveLabel(archiveContext, session, target);

  return (
    <div className={RAIL_ROW_QUICK_ACTIONS_CLASS} data-session-quick-actions={session.id}>
      {canPin ? (
        <RailRowQuickAction
          label={session.pinned ? "Unpin session" : "Pin session"}
          tooltip={session.pinned ? "Unpin" : "Pin"}
          data-session-actions={session.id}
          data-session-actions-mode="quick"
          onActivate={() => void onPin(session, !session.pinned, "actions")}
        >
          {session.pinned ? UNPIN_QUICK_ACTION_ICON : PIN_QUICK_ACTION_ICON}
        </RailRowQuickAction>
      ) : null}
      {archiveLabel ? (
        <RailRowQuickAction
          label={session.parentSessionId !== null ? archiveLabel : "Archive session"}
          tooltip={archiveLabel}
          data-session-actions={session.id}
          data-session-actions-mode="quick"
          data-session-action="archive"
          onActivate={() => void onArchive(target, true, "actions")}
        >
          {ARCHIVE_QUICK_ACTION_ICON}
        </RailRowQuickAction>
      ) : null}
    </div>
  );
}

/**
 * Touch and other coarse pointers have no dependable hover or right-click, so
 * they retain the complete overflow menu as an always-visible fallback.
 */
function RowActionsMenu({
  session,
  onRename,
  onPin,
  channels,
  onMoveToChannel,
  onUpdateAttention,
  onArchive,
  onRequestDelete,
}: {
  session: Session;
  onRename: () => void;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
}) {
  const archiveContext = useAppContext();
  const archiveTarget = useWorkstreamArchiveTarget(session);
  const remountSelection = useRef(false);
  const chatOps = useChatOperations();
  const neverArchive = chatOps.neverArchive?.(session) ?? null;
  const copyLinkKeys = useActionShortcut("chat.copyLink");
  const pinKeys = useActionShortcut("chat.pin");
  const renameKeys = useActionShortcut("chat.rename");
  const unreadKeys = useActionShortcut("chat.unread");
  const openToSide = useOpenToSide(session);
  // Filing is a root-session concept: the rail groups a whole tree by its
  // root's channel, so children offer no move affordance.
  const canMove = channels.length > 0 && session.parentSessionId === null && !session.archived;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Actions for ${sessionDisplayTitle(session)}`}
          data-session-actions={session.id}
          data-session-actions-mode="overflow"
          onClick={(event) => event.stopPropagation()}
          className={RAIL_ROW_OVERFLOW_TRIGGER_CLASS}
        >
          <EllipsisIcon className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-40"
        data-session-menu={session.id}
        onClick={(event) => event.stopPropagation()}
        onCloseAutoFocus={(event) => {
          if (!remountSelection.current) return;
          // The optimistic projection remounts the trigger under another
          // SessionGroup; the list-level focus owner targets that new node.
          event.preventDefault();
          remountSelection.current = false;
        }}
      >
        {openToSide ? (
          <>
            <DropdownMenuItem onSelect={openToSide} onClick={(event) => event.stopPropagation()}>
              <Columns2Icon className="size-4" />
              Open to the side
              <DropdownMenuShortcut>{OPEN_TO_SIDE_KEYS}</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem
          aria-keyshortcuts={renameKeys?.ariaKeys}
          onSelect={onRename}
          // The menu item lives inside the row; stop the synthetic click from
          // activating the session link.
          onClick={(event) => event.stopPropagation()}
        >
          <PencilIcon className="size-4" />
          Rename
          {renameKeys ? <DropdownMenuShortcut>{renameKeys.label}</DropdownMenuShortcut> : null}
        </DropdownMenuItem>
        <DropdownMenuItem
          aria-keyshortcuts={copyLinkKeys?.ariaKeys}
          onSelect={() => void chatOps.copyLink(session)}
          onClick={(event) => event.stopPropagation()}
        >
          <LinkIcon className="size-4" />
          Copy link
          {copyLinkKeys ? <DropdownMenuShortcut>{copyLinkKeys.label}</DropdownMenuShortcut> : null}
        </DropdownMenuItem>
        {!session.archived ? (
          <>
            <DropdownMenuItem
              aria-keyshortcuts={pinKeys?.ariaKeys}
              onSelect={() => {
                remountSelection.current = true;
                void onPin(session, !session.pinned, "actions");
              }}
              onClick={(event) => event.stopPropagation()}
            >
              <PinIcon className={session.pinned ? "size-4 fill-current" : "size-4"} />
              {session.pinned ? "Unpin" : "Pin"}
              {pinKeys ? <DropdownMenuShortcut>{pinKeys.label}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              aria-keyshortcuts={unreadKeys?.ariaKeys}
              onSelect={() => void onUpdateAttention(session, { unread: !session.unread })}
              onClick={(event) => event.stopPropagation()}
            >
              {session.unread ? (
                <MailOpenIcon className="size-4" />
              ) : (
                <MailIcon className="size-4" />
              )}
              {session.unread ? "Mark as read" : "Mark as unread"}
              {unreadKeys ? <DropdownMenuShortcut>{unreadKeys.label}</DropdownMenuShortcut> : null}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                void onUpdateAttention(session, { activelyWorking: !session.activelyWorking })
              }
              onClick={(event) => event.stopPropagation()}
            >
              <ActiveWorkMark className="size-4" />
              {session.activelyWorking ? "Stop actively working" : "Mark as actively working"}
            </DropdownMenuItem>
          </>
        ) : null}
        {rowArchiveLabel(archiveContext, session, archiveTarget) ? (
          <DropdownMenuItem
            onSelect={() => void onArchive(archiveTarget, true)}
            onClick={(event) => event.stopPropagation()}
          >
            <ArchiveIcon className="size-4" />
            {rowArchiveLabel(archiveContext, session, archiveTarget)}
          </DropdownMenuItem>
        ) : null}
        {neverArchive !== null ? (
          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={neverArchive}
            onSelect={() => void chatOps.setNeverArchive?.(session, !neverArchive)}
            onClick={(event) => event.stopPropagation()}
          >
            <ArchiveXIcon className="size-4" />
            {NEVER_ARCHIVE_LABEL}
            <DropdownMenuCheck checked={neverArchive} />
          </DropdownMenuItem>
        ) : null}
        {session.parentSessionId === null && session.archived ? (
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => onRequestDelete(session)}
            onClick={(event) => event.stopPropagation()}
          >
            <Trash2Icon className="size-4" />
            Delete chat
          </DropdownMenuItem>
        ) : null}
        {canMove ? (
          // Flat section, deliberately not a Radix submenu: the Sub primitives
          // are otherwise unused in the shell graph and pulling them in
          // re-clusters ~470 KB of shared chunks into the startup bundle.
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Move to project</DropdownMenuLabel>
            {[{ id: null, name: "Default" }, ...channels].map((channel) => {
              const current = session.channelId === channel.id;
              return (
                <DropdownMenuItem
                  key={channel.id ?? "default"}
                  aria-current={current ? "true" : undefined}
                  onSelect={() => {
                    if (current) return;
                    remountSelection.current = true;
                    void onMoveToChannel(session, channel.id, "actions");
                  }}
                  onClick={(event) => event.stopPropagation()}
                >
                  {channel.id === null ? (
                    <FolderIcon aria-hidden="true" />
                  ) : (
                    <ProjectGlyph project={channel} className="size-4" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{channel.name}</span>
                  <DropdownMenuCheck checked={current} />
                </DropdownMenuItem>
              );
            })}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
