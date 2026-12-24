import { ChevronsDownUpIcon, FolderPlusIcon, ListFilterIcon, SearchIcon } from "lucide-react";
import { Button } from "../../../../ui/button";
import { ConfirmDialog } from "../../../../ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../../ui/tooltip";
import type { AppContextValue } from "../../../app-context";
import type { NavigateFunction } from "../../../lib/navigation";
import { cancelSessionRowRevealIntent } from "../../../lib/session-focus";
import { sessionPaginationProjectGroup } from "../../../lib/session-group-pagination";
import { sessionDisplayTitle } from "../../../lib/session-rename";
import { TooltipWithKeys } from "../../command-menu/keycaps";
import { ChannelCreateDialog } from "../channel-create-dialog";
import { ProjectProfileDialog } from "../project-profile";
import type { RailContextValue } from "../rail-context";
import { SessionBrowseOrderControls } from "../session-browse-order-controls";
import { SiteRowActionsContext } from "../site-session-group-heading";
import type { RailBranches } from "./branches";
import type { RailBrowsing } from "./browsing";
import { EmptySessions, SessionListSkeleton } from "./empty-states";
import type { GroupPagination, ViewportFill } from "./fill";
import type { RailFocus } from "./focus";
import { SessionGroup } from "./group";
import type { GroupWindows } from "./group-windows";
import type { RailOverrides } from "./overrides";
import { ARCHIVED_SESSION_GROUP, type RailPages } from "./pages";
import { SessionGroupPaginationControl, ShowLessContextMenu } from "./pagination-control";
import type { RailProjectActions } from "./project-actions";
import type { RailRowActions } from "./row-actions";
import { PinnedJumpNumbers, PinnedParentTitles, WorkstreamRowContexts } from "./row-context";
import type { RailRows } from "./rows";
import type { RailSessions } from "./sessions";
import type { RailTree } from "./tree";

/** The list itself. */
export function SessionListView({
  browsing,
  pages,
  windows,
  overrides,
  merged,
  tree,
  projectActions,
  rowActions,
  branches,
  rows,
  pagination,
  fill,
  focus,
  rail,
  context,
  navigate,
  activeSessionId,
}: {
  browsing: RailBrowsing;
  pages: RailPages;
  windows: GroupWindows;
  overrides: RailOverrides;
  merged: RailSessions;
  tree: RailTree;
  projectActions: RailProjectActions;
  rowActions: RailRowActions;
  branches: RailBranches;
  rows: RailRows;
  pagination: GroupPagination;
  fill: ViewportFill;
  focus: RailFocus;
  rail: RailContextValue;
  context: AppContextValue;
  navigate: NavigateFunction;
  activeSessionId: string | null;
}) {
  const {
    openSearchDialog,
    searchShortcut,
    search,
    browseGroupBy,
    browseSortBy,
    browseStatusPreference,
    mineOnly,
    showEmptyGroups,
    needsYouOnly,
    browseStatus,
    updateBrowsePreferences,
    hierarchyMode,
    shellSlots,
    appsPlacement,
    appRowsPending,
    appsSection,
    channelMode,
    clearBrowseControls,
    updateSearchDraft,
  } = browsing;
  const {
    channelsQuery,
    channels,
    channelDialogOpen,
    setChannelDialogOpen,
    channelNameDraft,
    setChannelNameDraft,
    channelAudienceDraft,
    setChannelAudienceDraft,
    canMakeOnlyMeProject,
    projectPendingEdit,
    setProjectPendingEdit,
    projectPendingDelete,
    setProjectPendingDelete,
    projectPendingShare,
    setProjectPendingShare,
    sessionPendingDelete,
    setSessionPendingDelete,
    draggedProjectId,
    setDraggedProjectId,
    dragOverProjectId,
    setDragOverProjectId,
    nextCursor,
    loading,
    error,
    refresh,
    pinnedTruncated,
  } = pages;
  const { pageGeneration, visibleNodesForGroup, setArchiveFolder, archiveExpanded, announcement } =
    windows;
  const { rowRevealIntent, childPages, localDeliveryAttention, listRef, appsListRef } = overrides;
  const { allSessions } = merged;
  const {
    workstreamRoots,
    browseControlsActive,
    needsYouCount,
    projectTotals,
    browseSessions,
    archivedNodes,
    forest,
    visibleForest,
    pinnedNodes,
    setAppsShowAll,
    appsSectionNodes,
  } = tree;
  const {
    collapsedChannelSections,
    toggleChannelSection,
    submitCreateChannel,
    onMoveToChannel,
    saveProjectProfile,
    onToggleProjectPin,
    onDeleteProject,
    onShareProject,
    onReorderProjects,
  } = projectActions;
  const { onUpdateAttention, onArchive, siteRowActions, onDeleteSession } = rowActions;
  const { scheduledRunsReveal, expanded, loadChildPage, toggleExpand } = branches;
  const { flat, pinnedJumpNumbers, pinnedParentTitles, onPin } = rows;
  const {
    paginationForGroup,
    paginationGroupForBucket,
    matchingResultsPagination,
    renderedChannelSections,
  } = pagination;
  const {
    renderedGroupedBuckets,
    ungroupedBucket,
    ungroupedPagination,
    ungroupedShowLess,
    appsSectionShown,
    workspacePagination,
    activePagination,
    creatorDiscoveryPagination,
  } = fill;
  const { setFocusedSessionId, focusIndex, onKeyDown, siteGroupsTruncatedNote, appsSectionId } =
    focus;

  const appsGroupProps = {
    localDeliveryAttention,
    flat,
    activeSessionId,
    focusIndex,
    onFocusSession: setFocusedSessionId,
    expanded,
    onToggleExpand: toggleExpand,
    childPages,
    onLoadMoreChildren: loadChildPage,
    onRename: context.updateSessionTitle,
    onPin,
    channels,
    onMoveToChannel,
    onUpdateAttention,
    onArchive,
    onRequestDelete: setSessionPendingDelete,
  };
  // Show less is in the Apps title's context menu, so the section keeps one
  // visible control.
  const appsShowLess = appsSectionNodes?.collapsible ? () => setAppsShowAll(false) : undefined;
  const appsSectionView =
    appsSectionShown && appsSectionNodes ? (
      <section
        aria-labelledby={`${appsSectionId}-title`}
        data-sessions-apps-section
        className="min-w-0 shrink-0"
      >
        <div className="mb-1 flex min-w-0 items-center gap-1 pl-[18px] pr-3 pt-1">
          <ShowLessContextMenu onShowLess={appsShowLess}>
            <span
              id={`${appsSectionId}-title`}
              // Reachable by Tab only while its menu has something to offer.
              tabIndex={appsShowLess ? 0 : -1}
              className="min-w-0 flex-1 truncate text-sm font-normal text-og-fg-label"
            >
              Apps
            </span>
          </ShowLessContextMenu>
        </div>
        <div ref={appsListRef} onKeyDown={onKeyDown} className="min-w-0 pl-2 pr-3">
          <SessionGroup
            label="Apps"
            hideHeading
            sectionId="apps"
            nodes={appsSectionNodes.shown}
            {...appsGroupProps}
          />
          {appsSectionNodes.more ? (
            <div className="px-2 text-center">
              <button
                type="button"
                aria-expanded={false}
                aria-label={`Show ${appsSectionNodes.hidden} more apps`}
                onClick={() => setAppsShowAll(true)}
                className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg pointer-coarse:min-h-11"
              >
                {`Show ${appsSectionNodes.hidden} more`}
              </button>
            </div>
          ) : null}
          {siteGroupsTruncatedNote}
        </div>
      </section>
    ) : null;

  return (
    <SiteRowActionsContext.Provider value={siteRowActions}>
      <WorkstreamRowContexts roots={workstreamRoots} runsReveal={scheduledRunsReveal}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="mb-1 flex min-w-0 shrink-0 items-center gap-1 pl-[18px] pr-3 pt-1">
            <span className="min-w-0 flex-1 truncate text-sm font-normal text-og-fg-label">
              {search ? "Search results" : browseControlsActive ? "Browse sessions" : "Sessions"}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={openSearchDialog}
                  aria-label="Search sessions"
                  aria-haspopup="dialog"
                  aria-keyshortcuts={searchShortcut?.ariaKeys}
                  className="shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                >
                  <SearchIcon aria-hidden="true" className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                <TooltipWithKeys label="Search sessions" shortcut={searchShortcut} />
              </TooltipContent>
            </Tooltip>
            {channelMode ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="New project"
                    onClick={() => setChannelDialogOpen(true)}
                    className="shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                  >
                    <FolderPlusIcon className="size-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="right">New project</TooltipContent>
              </Tooltip>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={
                    needsYouOnly
                      ? "Session view, showing sessions that need you"
                      : needsYouCount > 0
                        ? `Session view, ${needsYouCount} ${needsYouCount === 1 ? "session needs" : "sessions need"} you`
                        : browseControlsActive
                          ? "Session view, customized"
                          : "Session view"
                  }
                  className="relative shrink-0 text-og-fg-label hover:text-og-fg pointer-coarse:size-11"
                >
                  <ListFilterIcon className="size-3.5" />
                  {needsYouCount > 0 && !needsYouOnly ? (
                    <span
                      data-needs-you-dot
                      className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-og-status-waiting"
                    />
                  ) : browseControlsActive ? (
                    <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-og-accent" />
                  ) : null}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <SessionBrowseOrderControls
                  groupBy={browseGroupBy}
                  onGroupByChange={(groupBy) => updateBrowsePreferences({ groupBy })}
                  sortBy={browseSortBy}
                  onSortByChange={(sortBy) => updateBrowsePreferences({ sortBy })}
                  status={browseStatusPreference}
                  needsYouCount={needsYouCount}
                  onStatusChange={(status) => updateBrowsePreferences({ status })}
                  mineOnly={mineOnly}
                  onMineOnlyChange={(next) => updateBrowsePreferences({ mineOnly: next })}
                  showEmptyGroups={showEmptyGroups}
                  onShowEmptyGroupsChange={(show) =>
                    updateBrowsePreferences({ showEmptyGroups: show })
                  }
                  appsPlacement={appsPlacement ?? undefined}
                  onAppsPlacementChange={shellSlots.onAppsPlacementChange}
                />
                <DropdownMenuSeparator />
                {ungroupedShowLess ? (
                  <DropdownMenuItem onSelect={ungroupedShowLess}>
                    <ChevronsDownUpIcon aria-hidden="true" />
                    Show less
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuItem
                  onSelect={() =>
                    void navigate({
                      to: "/workspaces/$workspaceId/archived",
                      params: { workspaceId: rail.workspaceId },
                    })
                  }
                >
                  Archived
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div
            ref={listRef}
            role="region"
            tabIndex={-1}
            aria-label={search ? "Session search results" : "Sessions"}
            data-sessionpin-session-list
            onKeyDown={onKeyDown}
            onPointerDown={() => {
              // Direct reader input cancels a reveal whose target has not mounted
              // yet. A generic scroll handler cannot distinguish that input from
              // browser anchoring caused by page merges and other DOM reflow.
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            onTouchStart={() => {
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            onWheel={() => {
              cancelSessionRowRevealIntent(rowRevealIntent);
            }}
            className="min-w-0 pb-2 pl-2 pr-3"
          >
            <p className="sr-only" aria-live="polite" aria-atomic="true">
              {announcement}
            </p>
            {(loading && allSessions.length === 0) ||
            (channelMode && channelsQuery.loading && channels.length === 0) ||
            appRowsPending ? (
              // The second clause holds the skeleton until the initial channels
              // read resolves, so the rail paints Recents/workstreams directly
              // instead of flashing the old recency layout first. The third
              // holds it until the person's choice of app rows is known.
              <SessionListSkeleton />
            ) : error && allSessions.length === 0 ? (
              <div role="alert" className="px-2 py-3 text-xs text-og-fg-subtle">
                Session history is unavailable.{" "}
                <button
                  type="button"
                  className="underline hover:text-og-fg"
                  onClick={() => void refresh()}
                >
                  Retry
                </button>
              </div>
            ) : flat.length === 0 &&
              !showEmptyGroups &&
              (search || browseControlsActive) &&
              (search || browseStatus === "active") ? (
              <div className="px-2 py-4 text-center text-xs text-og-fg-subtle">
                <p>
                  {needsYouOnly && !search
                    ? "Nothing needs you right now."
                    : "No sessions match this view."}
                </p>
                {matchingResultsPagination ? (
                  <SessionGroupPaginationControl {...matchingResultsPagination} className="mt-2" />
                ) : null}
                <button
                  type="button"
                  className="mt-2 min-h-8 rounded-og-md px-2 underline hover:text-og-fg pointer-coarse:min-h-11"
                  onClick={() => {
                    updateSearchDraft("");
                    clearBrowseControls();
                  }}
                >
                  {needsYouOnly && !search ? "Show all sessions" : "Clear search and filters"}
                </button>
              </div>
            ) : (browseSessions.length === 0 && !hierarchyMode) ||
              (!search &&
                !browseControlsActive &&
                allSessions.length === 0 &&
                pinnedNodes.length === 0) ? (
              <EmptySessions />
            ) : (
              <>
                {pinnedNodes.length > 0 ? (
                  <>
                    <PinnedJumpNumbers.Provider value={pinnedJumpNumbers}>
                      <PinnedParentTitles.Provider value={pinnedParentTitles}>
                        <SessionGroup
                          label="Pinned"
                          nodes={pinnedNodes}
                          localDeliveryAttention={localDeliveryAttention}
                          flat={flat}
                          activeSessionId={activeSessionId}
                          focusIndex={focusIndex}
                          onFocusSession={setFocusedSessionId}
                          expanded={expanded}
                          onToggleExpand={toggleExpand}
                          childPages={childPages}
                          onLoadMoreChildren={loadChildPage}
                          onRename={context.updateSessionTitle}
                          onPin={onPin}
                          channels={channels}
                          onMoveToChannel={onMoveToChannel}
                          onUpdateAttention={onUpdateAttention}
                          onArchive={onArchive}
                          onRequestDelete={setSessionPendingDelete}
                        />
                      </PinnedParentTitles.Provider>
                    </PinnedJumpNumbers.Provider>
                    {pinnedTruncated ? (
                      <p className="px-2 pb-2 text-[11px] text-og-fg-subtle" role="status">
                        Showing the 100 most recently pinned sessions. Older pins are omitted.
                      </p>
                    ) : null}
                  </>
                ) : null}
                {appsSection ? null : siteGroupsTruncatedNote}
                {browseStatus === "archived" ? null : channelMode ? (
                  renderedChannelSections.map((section) => (
                    <SessionGroup
                      key={section.key}
                      label={section.name}
                      channelId={section.channelId}
                      sectionId={`channel-${section.key}`}
                      channelHeader
                      completeCounts={projectTotals?.get(section.channelId)}
                      project={
                        section.channelId
                          ? channels.find((project) => project.id === section.channelId)
                          : undefined
                      }
                      onToggleProjectPin={onToggleProjectPin}
                      onEditProject={setProjectPendingEdit}
                      onShareProject={setProjectPendingShare}
                      onDeleteProject={setProjectPendingDelete}
                      draggedProjectId={draggedProjectId}
                      dragOverProjectId={dragOverProjectId}
                      onProjectDragStart={setDraggedProjectId}
                      onProjectDragOver={setDragOverProjectId}
                      onProjectDrop={(sourceProjectId, targetProjectId) => {
                        void onReorderProjects(sourceProjectId, targetProjectId);
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }}
                      onProjectDragEnd={() => {
                        setDraggedProjectId(null);
                        setDragOverProjectId(null);
                      }}
                      sectionExpanded={!collapsedChannelSections.has(section.key)}
                      onToggleSection={() => toggleChannelSection(section.key)}
                      nodes={section.sessions}
                      visibleNodes={visibleNodesForGroup(
                        sessionPaginationProjectGroup(section.channelId, section.name).key,
                        section.sessions,
                      )}
                      pagination={
                        search
                          ? undefined
                          : paginationForGroup(
                              sessionPaginationProjectGroup(section.channelId, section.name),
                              null,
                              true,
                              section.sessions,
                            )
                      }
                      localDeliveryAttention={localDeliveryAttention}
                      flat={flat}
                      activeSessionId={activeSessionId}
                      focusIndex={focusIndex}
                      onFocusSession={setFocusedSessionId}
                      expanded={expanded}
                      onToggleExpand={toggleExpand}
                      childPages={childPages}
                      onLoadMoreChildren={loadChildPage}
                      onRename={context.updateSessionTitle}
                      onPin={onPin}
                      channels={channels}
                      onMoveToChannel={onMoveToChannel}
                      onUpdateAttention={onUpdateAttention}
                      onArchive={onArchive}
                      onRequestDelete={setSessionPendingDelete}
                    />
                  ))
                ) : (
                  <>
                    {browseGroupBy !== "none" &&
                    (forest.running.length > 0 || (showEmptyGroups && activePagination)) ? (
                      <SessionGroup
                        label="Active"
                        nodes={forest.running}
                        visibleNodes={visibleForest.running}
                        pagination={paginationForGroup(
                          {
                            key: "activity:active",
                            label: "Active",
                            kind: "activity",
                            group: "active",
                          },
                          nextCursor,
                          false,
                          forest.running,
                        )}
                        localDeliveryAttention={localDeliveryAttention}
                        flat={flat}
                        activeSessionId={activeSessionId}
                        focusIndex={focusIndex}
                        onFocusSession={setFocusedSessionId}
                        expanded={expanded}
                        onToggleExpand={toggleExpand}
                        childPages={childPages}
                        onLoadMoreChildren={loadChildPage}
                        onRename={context.updateSessionTitle}
                        onPin={onPin}
                        channels={channels}
                        onMoveToChannel={onMoveToChannel}
                        onUpdateAttention={onUpdateAttention}
                        onArchive={onArchive}
                        onRequestDelete={setSessionPendingDelete}
                      />
                    ) : null}
                    {renderedGroupedBuckets.map((bucket) => {
                      const paginationGroup = paginationGroupForBucket(bucket);
                      return (
                        <SessionGroup
                          key={bucket.group}
                          label={bucket.label}
                          hideHeading={browseGroupBy === "none"}
                          nodes={bucket.sessions}
                          visibleNodes={visibleNodesForGroup(
                            paginationGroup?.key ?? bucket.group,
                            bucket.sessions,
                          )}
                          pagination={
                            bucket === ungroupedBucket
                              ? ungroupedPagination
                              : paginationGroup
                                ? paginationForGroup(
                                    paginationGroup,
                                    nextCursor,
                                    browseGroupBy === "creator",
                                    bucket.sessions,
                                  )
                                : undefined
                          }
                          localDeliveryAttention={localDeliveryAttention}
                          flat={flat}
                          activeSessionId={activeSessionId}
                          focusIndex={focusIndex}
                          onFocusSession={setFocusedSessionId}
                          expanded={expanded}
                          onToggleExpand={toggleExpand}
                          childPages={childPages}
                          onLoadMoreChildren={loadChildPage}
                          onRename={context.updateSessionTitle}
                          onPin={onPin}
                          channels={channels}
                          onMoveToChannel={onMoveToChannel}
                          onUpdateAttention={onUpdateAttention}
                          onArchive={onArchive}
                          onRequestDelete={setSessionPendingDelete}
                        />
                      );
                    })}
                    {creatorDiscoveryPagination ? (
                      <SessionGroup
                        label="More creators"
                        nodes={[]}
                        pagination={creatorDiscoveryPagination}
                        localDeliveryAttention={localDeliveryAttention}
                        flat={flat}
                        activeSessionId={activeSessionId}
                        focusIndex={focusIndex}
                        onFocusSession={setFocusedSessionId}
                        expanded={expanded}
                        onToggleExpand={toggleExpand}
                        childPages={childPages}
                        onLoadMoreChildren={loadChildPage}
                        onRename={context.updateSessionTitle}
                        onPin={onPin}
                        channels={channels}
                        onMoveToChannel={onMoveToChannel}
                        onUpdateAttention={onUpdateAttention}
                        onArchive={onArchive}
                        onRequestDelete={setSessionPendingDelete}
                      />
                    ) : null}
                  </>
                )}
                {browseStatus !== "archived" &&
                browseGroupBy !== "none" &&
                browseGroupBy !== "creator" &&
                (!channelMode || search) &&
                workspacePagination ? (
                  <SessionGroupPaginationControl {...workspacePagination} />
                ) : null}
                {browseStatus !== "active" ? (
                  <SessionGroup
                    label="Archived"
                    sectionId="archived"
                    channelHeader
                    allowNewSession={false}
                    showSummary={false}
                    emptyLabel="No archived sessions"
                    sectionExpanded={archiveExpanded}
                    onToggleSection={() =>
                      setArchiveFolder({ generation: pageGeneration, expanded: !archiveExpanded })
                    }
                    nodes={archivedNodes}
                    visibleNodes={visibleNodesForGroup("archived", archivedNodes)}
                    pagination={paginationForGroup(
                      ARCHIVED_SESSION_GROUP,
                      null,
                      !search,
                      archivedNodes,
                    )}
                    localDeliveryAttention={localDeliveryAttention}
                    flat={flat}
                    activeSessionId={activeSessionId}
                    focusIndex={focusIndex}
                    onFocusSession={setFocusedSessionId}
                    expanded={expanded}
                    onToggleExpand={toggleExpand}
                    childPages={childPages}
                    onLoadMoreChildren={loadChildPage}
                    onRename={context.updateSessionTitle}
                    onPin={onPin}
                    channels={channels}
                    onMoveToChannel={onMoveToChannel}
                    onUpdateAttention={onUpdateAttention}
                    onArchive={onArchive}
                    onRequestDelete={setSessionPendingDelete}
                  />
                ) : null}
              </>
            )}
          </div>
          {appsSectionView}
          {projectPendingEdit ? (
            <ProjectProfileDialog
              key={projectPendingEdit.id}
              project={projectPendingEdit}
              open
              onOpenChange={(open) => {
                if (!open) setProjectPendingEdit(null);
              }}
              update={(change) => saveProjectProfile(projectPendingEdit, change)}
            />
          ) : null}
          <ChannelCreateDialog
            open={channelDialogOpen}
            name={channelNameDraft}
            busy={channelsQuery.mutating}
            audience={
              canMakeOnlyMeProject
                ? { value: channelAudienceDraft, onChange: setChannelAudienceDraft }
                : undefined
            }
            onNameChange={setChannelNameDraft}
            onOpenChange={(open) => {
              setChannelDialogOpen(open);
              if (!open) {
                setChannelNameDraft("");
                setChannelAudienceDraft("workspace");
              }
            }}
            onSubmit={() => void submitCreateChannel()}
          />
          <ConfirmDialog
            open={sessionPendingDelete !== null}
            onOpenChange={(open) => {
              if (!open) setSessionPendingDelete(null);
            }}
            title={
              <>Delete “{sessionPendingDelete ? sessionDisplayTitle(sessionPendingDelete) : ""}”?</>
            }
            description={
              sessionPendingDelete?.treeStats?.totalDescendants
                ? `This permanently deletes the chat and its ${sessionPendingDelete.treeStats.totalDescendants} sub-chats. A running chat is stopped first. This cannot be undone.`
                : "This permanently deletes the chat and its history. A running chat is stopped first. This cannot be undone."
            }
            confirmLabel="Delete"
            cancelAutoFocus
            onConfirm={onDeleteSession}
          />
          <ConfirmDialog
            open={projectPendingDelete !== null}
            onOpenChange={(open) => {
              if (!open) setProjectPendingDelete(null);
            }}
            title={<>Delete project “{projectPendingDelete?.name}”?</>}
            description="Its sessions will remain available in Default. This cannot be undone."
            confirmLabel="Delete project"
            cancelAutoFocus
            onConfirm={onDeleteProject}
          />
          <ConfirmDialog
            open={projectPendingShare !== null}
            onOpenChange={(open) => {
              if (!open) setProjectPendingShare(null);
            }}
            title={<>Share “{projectPendingShare?.name}” with the workspace?</>}
            description="Everyone in this workspace will see the project and can file their chats in it. Your Only me chats and apps in it stay Only me. A shared project can't be made Only me again."
            confirmLabel="Share project"
            cancelAutoFocus
            onConfirm={onShareProject}
          />
        </div>
      </WorkstreamRowContexts>
    </SiteRowActionsContext.Provider>
  );
}
