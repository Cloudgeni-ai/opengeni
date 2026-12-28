import {
  ChevronsDownUpIcon,
  EllipsisIcon,
  LockIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { type DragEvent, useContext, useId, useState } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../../ui/dropdown-menu";
import { OwnDescription } from "../../../../lib/own-description";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../../ui/tooltip";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import {
  type RailStatusCounts,
  type SessionTreeNode,
  summarizeRailNodes,
  summarizeRailStatusCounts,
} from "../../../lib/sessions-group";
import { cn } from "../../../lib/utils";
import { SESSION_DRAG_TYPE } from "../../../lib/workbench";
import type { Channel } from "../../../types";
import { ProjectGlyph } from "../project-glyph";
import { RailTrailingMetadata } from "../session-row-content";
import {
  SITE_DRAG_TYPE,
  SiteRowActionsContext,
  readSiteRowDragPayload,
} from "../site-session-group-heading";
import {
  type ArchiveFn,
  type MoveToChannelFn,
  PROJECT_DRAG_TYPE,
  type PinFn,
  type RenameFn,
  type RequestDeleteFn,
  type UpdateAttentionFn,
} from "./actions";
import { NewSessionLink } from "./open-to-side";
import { type ChildPageState, EMPTY_SESSION_IDS, findSessionTreeNode } from "./pages";
import {
  SessionGroupPaginationControl,
  type SessionGroupPaginationProps,
  ShowLessContextMenu,
  revealSessionGroupControl,
  sessionGroupSectionId,
} from "./pagination-control";
import { SessionTreeRow } from "./tree-row";

export function SessionGroup(props: {
  label: string;
  hideHeading?: boolean | undefined;
  /**
   * Stable DOM id suffix. Required for folder sections: labels are
   * user-controlled, so slugging them can collide with each other and with
   * the fixed groups ("Pinned", the synthetic "Recents").
   */
  sectionId?: string | undefined;
  /** Real folder id. Null identifies the synthetic Recents section. */
  channelId?: string | null | undefined;
  /** Folder-styled, collapsible header instead of the recency label. */
  channelHeader?: boolean | undefined;
  completeCounts?: RailStatusCounts | undefined;
  /** Archived folders are navigational only; new chats always start active. */
  allowNewSession?: boolean | undefined;
  project?: Channel | undefined;
  onToggleProjectPin?: ((project: Channel) => void) | undefined;
  onEditProject?: ((project: Channel) => void) | undefined;
  /** Offered on the owner's Only me project: share it with the workspace. */
  onShareProject?: ((project: Channel) => void) | undefined;
  onDeleteProject?: ((project: Channel) => void) | undefined;
  draggedProjectId?: string | null | undefined;
  dragOverProjectId?: string | null | undefined;
  onProjectDragStart?: ((projectId: string) => void) | undefined;
  onProjectDragOver?: ((projectId: string) => void) | undefined;
  onProjectDrop?: ((sourceProjectId: string, targetProjectId: string) => void) | undefined;
  onProjectDragEnd?: (() => void) | undefined;
  /** Archive is a destination, not an attention summary. */
  showSummary?: boolean | undefined;
  sectionExpanded?: boolean | undefined;
  onToggleSection?: (() => void) | undefined;
  nodes: SessionTreeNode[];
  /** Keyboard navigation uses this same disclosure window. Summaries retain all loaded nodes. */
  visibleNodes?: SessionTreeNode[] | undefined;
  emptyLabel?: string | undefined;
  pagination?: SessionGroupPaginationProps | undefined;
  localDeliveryAttention: ReadonlyMap<string, number>;
  flat: Session[];
  activeSessionId: string | null;
  focusIndex: number;
  onFocusSession: (sessionId: string) => void;
  expanded: ReadonlySet<string>;
  onToggleExpand: (sessionId: string) => void;
  childPages: ReadonlyMap<string, ChildPageState>;
  onLoadMoreChildren: (sessionId: string, cursor?: string) => Promise<void>;
  onRename: RenameFn;
  onPin: PinFn;
  channels: Channel[];
  onMoveToChannel: MoveToChannelFn;
  onUpdateAttention: UpdateAttentionFn;
  onArchive: ArchiveFn;
  onRequestDelete: RequestDeleteFn;
}) {
  const [sessionDragOver, setSessionDragOver] = useState(false);
  const moveSite = useContext(SiteRowActionsContext)?.move;
  const sectionId = sessionGroupSectionId(props.label, props.sectionId);
  const sectionExpanded = props.channelHeader ? Boolean(props.sectionExpanded) : true;
  const loadedSummary = summarizeRailNodes(props.nodes, props.localDeliveryAttention);
  const summary = props.completeCounts
    ? summarizeRailStatusCounts({
        ...props.completeCounts,
        sendFailed: loadedSummary.kind === "send_failed" ? loadedSummary.count : 0,
      })
    : loadedSummary;
  const collapsedSelection = props.channelHeader
    ? findSessionTreeNode(props.nodes, props.activeSessionId)
    : null;
  const renderedNodes = sectionExpanded
    ? (props.visibleNodes ?? props.nodes)
    : collapsedSelection
      ? [collapsedSelection]
      : [];
  const treeExpanded = sectionExpanded ? props.expanded : EMPTY_SESSION_IDS;
  const projectDescription = props.project?.description?.trim() || null;
  const projectDescriptionId = useId();
  const paginationShowLess = props.pagination?.onShowLess;
  const showLessDisabled = Boolean(props.pagination?.loading);
  // A collapsed section shows none of its rows, so there is nothing to hide.
  const showLess =
    paginationShowLess && sectionExpanded
      ? () => {
          paginationShowLess();
          revealSessionGroupControl(sectionId);
        }
      : undefined;
  const sectionToggle = (
    <ShowLessContextMenu
      onShowLess={showLess}
      disabled={showLessDisabled}
      aria-describedby={projectDescription ? projectDescriptionId : undefined}
    >
      <button
        id={sectionId}
        type="button"
        aria-expanded={sectionExpanded}
        aria-controls={renderedNodes.length > 0 ? `${sectionId}-sessions` : undefined}
        onClick={props.onToggleSection}
        // A described project explains itself in a tooltip instead.
        title={projectDescription ? undefined : `${summary.label} · ${summary.total} total`}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 py-1 pl-1.5 text-left text-sm font-normal text-og-fg"
      >
        <span className="flex w-4 shrink-0 items-center">
          <ProjectGlyph project={props.project} open={sectionExpanded} />
        </span>
        <span className="min-w-0 flex-1 truncate">{props.label}</span>
        {props.project?.visibility === "private" ? (
          <>
            <LockIcon aria-hidden="true" className="size-3 shrink-0 text-og-fg-subtle" />
            <span className="sr-only">Only me</span>
          </>
        ) : null}
        {props.showSummary !== false ? (
          // The row's actions sit where the summary is, on the translucent
          // hover wash, so the summary steps aside while they show.
          <span
            className={cn(
              "inline-flex shrink-0",
              (props.project || props.allowNewSession !== false) &&
                "group-hover/section:invisible group-focus-within/section:invisible pointer-coarse:invisible",
            )}
          >
            <RailTrailingMetadata summary={summary} />
          </span>
        ) : null}
      </button>
    </ShowLessContextMenu>
  );
  return (
    <div role="group" aria-label={props.label} className="mb-1.5 min-w-0">
      {props.channelHeader ? (
        <div
          draggable={Boolean(props.project)}
          onDragStart={(event: DragEvent<HTMLDivElement>) => {
            if (!props.project) return;
            event.dataTransfer.effectAllowed = "move";
            event.dataTransfer.setData(PROJECT_DRAG_TYPE, props.project.id);
            props.onProjectDragStart?.(props.project.id);
          }}
          onDragOver={(event: DragEvent<HTMLDivElement>) => {
            if (
              event.dataTransfer.types.includes(SESSION_DRAG_TYPE) ||
              (moveSite && event.dataTransfer.types.includes(SITE_DRAG_TYPE))
            ) {
              if (props.allowNewSession === false) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setSessionDragOver(true);
              return;
            }
            if (!props.project || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            props.onProjectDragOver?.(props.project.id);
          }}
          onDrop={(event: DragEvent<HTMLDivElement>) => {
            setSessionDragOver(false);
            if (moveSite && event.dataTransfer.types.includes(SITE_DRAG_TYPE)) {
              event.preventDefault();
              event.stopPropagation();
              if (props.allowNewSession === false) return;
              const dragged = readSiteRowDragPayload(event.dataTransfer.getData(SITE_DRAG_TYPE));
              const destination = props.channelId ?? null;
              if (dragged && dragged.channelId !== destination)
                moveSite(
                  { siteId: dragged.siteId, title: dragged.title },
                  dragged.channelId,
                  destination,
                );
              return;
            }
            if (event.dataTransfer.types.includes(SESSION_DRAG_TYPE)) {
              event.preventDefault();
              event.stopPropagation();
              if (props.allowNewSession === false) return;
              const session = props.flat.find(
                (candidate) => candidate.id === event.dataTransfer.getData(SESSION_DRAG_TYPE),
              );
              if (session && session.parentSessionId === null && !session.archived) {
                void props.onMoveToChannel(session, props.channelId ?? null, "row");
              }
              return;
            }
            if (!props.project || !event.dataTransfer.types.includes(PROJECT_DRAG_TYPE)) return;
            event.preventDefault();
            const sourceProjectId = event.dataTransfer.getData(PROJECT_DRAG_TYPE);
            if (sourceProjectId) props.onProjectDrop?.(sourceProjectId, props.project.id);
          }}
          onDragEnd={props.onProjectDragEnd}
          onDragLeave={() => setSessionDragOver(false)}
          className={cn(
            sessionDragOver && "bg-og-surface-2 ring-1 ring-og-accent",
            "group/section relative flex h-8 w-full min-w-0 items-center rounded-og-md pr-1 text-og-fg hover:bg-og-hover pointer-coarse:h-11",
            props.project && "cursor-grab active:cursor-grabbing",
            props.project && props.draggedProjectId === props.project.id && "opacity-45",
            props.project &&
              props.dragOverProjectId === props.project.id &&
              props.draggedProjectId !== props.project.id &&
              "ring-1 ring-inset ring-og-surface-2",
          )}
        >
          {projectDescription ? (
            <Tooltip delayDuration={400}>
              <TooltipTrigger asChild>
                <OwnDescription>{sectionToggle}</OwnDescription>
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-72 whitespace-pre-line text-pretty">
                {projectDescription}
              </TooltipContent>
            </Tooltip>
          ) : (
            sectionToggle
          )}
          {projectDescription ? (
            <span id={projectDescriptionId} hidden>
              {projectDescription}
            </span>
          ) : null}
          {props.project ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Actions for ${props.label}`}
                  className={cn(
                    "absolute top-1/2 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-og-md text-og-fg-subtle opacity-0 transition-opacity hover:bg-og-hover hover:text-og-fg focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-og-surface-2 group-hover/section:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100",
                    props.allowNewSession !== false ? "right-7" : "right-0.5",
                  )}
                >
                  <EllipsisIcon aria-hidden="true" className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="right">
                <DropdownMenuItem onSelect={() => props.onEditProject?.(props.project!)}>
                  <PencilIcon aria-hidden="true" />
                  Edit project…
                </DropdownMenuItem>
                {props.project.visibility === "private" && props.onShareProject ? (
                  <DropdownMenuItem onSelect={() => props.onShareProject?.(props.project!)}>
                    <UsersIcon aria-hidden="true" />
                    Share with workspace…
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem onSelect={() => props.onToggleProjectPin?.(props.project!)}>
                  <PinIcon
                    aria-hidden="true"
                    className={props.project.pinned ? "size-4 fill-current" : "size-4"}
                  />
                  {props.project.pinned ? "Unpin project" : "Pin project"}
                </DropdownMenuItem>
                {showLess && !showLessDisabled ? (
                  <DropdownMenuItem onSelect={showLess}>
                    <ChevronsDownUpIcon aria-hidden="true" />
                    Show less
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onSelect={() => props.onDeleteProject?.(props.project!)}
                >
                  <Trash2Icon aria-hidden="true" />
                  Delete project
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {props.allowNewSession !== false ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <NewSessionLink
                  channelId={props.channelId}
                  aria-label={`New chat in ${props.label}`}
                  className="absolute right-0.5 top-1/2 z-10 flex size-6 -translate-y-1/2 items-center justify-center rounded-og-md text-og-fg-subtle opacity-0 transition-opacity hover:bg-og-hover hover:text-og-fg focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-og-surface-2 group-hover/section:opacity-100 pointer-coarse:right-0 pointer-coarse:size-9 pointer-coarse:opacity-100"
                >
                  <PlusIcon aria-hidden="true" className="size-3.5" />
                </NewSessionLink>
              </TooltipTrigger>
              <TooltipContent side="right">New chat in {props.label}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      ) : (
        <ShowLessContextMenu onShowLess={showLess} disabled={showLessDisabled}>
          <p
            id={sectionId}
            // Reachable by Tab only while its menu has something to offer.
            tabIndex={showLess && !showLessDisabled && !props.hideHeading ? 0 : -1}
            className={
              props.hideHeading
                ? "sr-only"
                : "px-1.5 pb-0.5 pt-2 text-og-2xs font-normal uppercase tracking-wider text-og-fg-muted"
            }
          >
            {props.label}
          </p>
        </ShowLessContextMenu>
      )}
      {renderedNodes.length > 0 ? (
        <div
          id={`${sectionId}-sessions`}
          role="list"
          aria-label={`${props.label} sessions`}
          className="grid min-w-0 grid-cols-1 gap-px"
        >
          {renderedNodes.map((node) => (
            <SessionTreeRow
              key={node.session.id}
              node={node}
              localDeliveryAttention={props.localDeliveryAttention}
              depth={0}
              flat={props.flat}
              activeSessionId={props.activeSessionId}
              focusIndex={props.focusIndex}
              onFocusSession={props.onFocusSession}
              expanded={treeExpanded}
              onToggleExpand={props.onToggleExpand}
              childPages={props.childPages}
              onLoadMoreChildren={props.onLoadMoreChildren}
              onRename={props.onRename}
              onPin={props.onPin}
              channels={props.channels}
              onMoveToChannel={props.onMoveToChannel}
              onUpdateAttention={props.onUpdateAttention}
              onArchive={props.onArchive}
              onRequestDelete={props.onRequestDelete}
            />
          ))}
        </div>
      ) : null}
      {sectionExpanded && renderedNodes.length === 0 && props.emptyLabel && !props.pagination ? (
        <p className="px-6 py-2 text-xs text-og-fg-subtle">{props.emptyLabel}</p>
      ) : null}
      {sectionExpanded && props.pagination ? (
        <SessionGroupPaginationControl
          {...props.pagination}
          onShowLess={showLess}
          fallbackFocusId={sectionId}
        />
      ) : null}
    </div>
  );
}
