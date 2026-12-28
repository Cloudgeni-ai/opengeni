import { type ReactNode, useContext } from "react";
import { t } from "../../../lib/console-text";
import { useRouterState } from "../../../lib/navigation";
import { railRouteSelection } from "../../../lib/routes";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import { visualTreeDepth } from "../../../lib/session-rail";
import { sessionDisplayTitle } from "../../../lib/session-rename";
import {
  SCHEDULED_RUNS_STEP,
  type SessionTreeNode,
  expandedRowChildren,
  parseSiteRowKey,
  relativeTimeLabel,
  scheduledRunsBranchKey,
  scheduledRunsOf,
  scheduledTaskIdOf,
  selectedDescendantNode,
  siteRowConversationCount,
  summarizeRailNodes,
  summarizeRailRow,
} from "../../../lib/sessions-group";
import type { Channel } from "../../../types";
import { SiteSessionGroupHeading } from "../site-session-group-heading";
import type {
  ArchiveFn,
  MoveToChannelFn,
  PinFn,
  RenameFn,
  RequestDeleteFn,
  UpdateAttentionFn,
} from "./actions";
import type { ChildPageState } from "./pages";
import { ShowLessContextMenu } from "./pagination-control";
import { SessionRow } from "./row";
import { ScheduledRunsReveal } from "./row-context";

/**
 * A Site row. Its conversations stay nested under it whichever session is
 * open: collapsed it shows only the selected one, expanded it lists them all.
 */
function SiteSessionGroupRow(props: Parameters<typeof SessionTreeRow>[0]) {
  const { node } = props;
  const origin = node.siteGroup!;
  const key = node.session.id;
  const expanded = props.expanded.has(key);
  const summary = summarizeRailNodes([node], props.localDeliveryAttention);
  const selected = selectedDescendantNode(node, props.activeSessionId);
  const children = expanded ? node.children : selected ? [selected] : [];
  const page = props.childPages.get(key);
  const count = siteRowConversationCount(node);
  const activeSiteId = useRouterState({
    select: (state): string | null => railRouteSelection(state.location).siteId,
  });
  return (
    <div role="listitem" className="min-w-0">
      <SiteSessionGroupHeading
        origin={origin}
        workspaceId={node.session.workspaceId}
        active={activeSiteId === origin.siteId && props.activeSessionId === null}
        expanded={expanded}
        onToggle={() => props.onToggleExpand(key)}
        summary={summary}
        count={count}
        relativeTime={relativeTimeLabel(t, node.session.updatedAt)}
        depth={props.depth}
        pinned={node.session.pinned === true}
        channelId={parseSiteRowKey(key)?.channelId}
        channels={props.channels}
      />
      {children.length > 0 || (expanded && page) ? (
        <div role="list" aria-label={`Conversations from ${origin.title}`}>
          {children.map((child) => (
            <SessionTreeRow
              key={child.session.id}
              {...props}
              node={child}
              depth={props.depth + 1}
              nestedInSiteId={origin.siteId}
            />
          ))}
          {expanded && page?.loading && page.feedbackVisible ? (
            <TreeLoadRow depth={props.depth + 1} text="Loading conversations…" />
          ) : null}
          {expanded && page?.failed && page.feedbackVisible ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Retry loading conversations"
              onClick={() => void props.onLoadMoreChildren(key, page.retryCursor ?? undefined)}
            />
          ) : null}
          {expanded && !page?.loading && !page?.failed && page?.nextCursor ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Show more"
              onClick={() => void props.onLoadMoreChildren(key, page.nextCursor!)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function SessionTreeRow(props: {
  node: SessionTreeNode;
  localDeliveryAttention: ReadonlyMap<string, number>;
  depth: number;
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
  /** Listed under its Site row: opens in that Site's view, which names the Site. */
  nestedInSiteId?: string | undefined;
  /** Listed among the runs of this automation, under its newest run. */
  nestedInRunsOf?: string | null | undefined;
}) {
  const { node } = props;
  if (node.siteGroup) return <SiteSessionGroupRow {...props} />;
  const index = props.flat.indexOf(node.session);
  const directChildCount = node.session.treeStats?.directChildren ?? node.children.length;
  // An automation row stands for its older runs too: those a folded list read
  // counted, and those folded in client-side (take whichever is larger).
  const taskId = scheduledTaskIdOf(node.session);
  const scheduledRuns =
    taskId !== null && taskId === props.nestedInRunsOf ? null : scheduledRunsOf(node.session);
  const olderRuns = Math.max(0, (scheduledRuns?.count ?? 1) - 1);
  const runsKey = olderRuns > 0 && taskId ? scheduledRunsBranchKey(taskId) : null;
  const runsPage = runsKey ? props.childPages.get(runsKey) : undefined;
  // Server treeStats only counts spawned descendants.
  const childCount = Math.max(
    (node.session.treeStats?.totalDescendants ?? 0) + olderRuns,
    node.children.length,
  );
  const childCountTruncated =
    (node.session.treeStats?.truncated ?? false) || scheduledRuns?.truncated === true;
  const hasChildren = directChildCount > 0 || node.children.length > 0 || olderRuns > 0;
  const aggregateStatus = summarizeRailRow(node, props.localDeliveryAttention);
  const isExpanded = props.expanded.has(node.session.id);
  const childPage = props.childPages.get(node.session.id);
  // A collapsed branch keeps only its selected descendant visible, rendered as
  // the same ordinary row used by the expanded list. This preserves context
  // without opening the whole branch or introducing a second navigation shape.
  const collapsedSelectedNode = !isExpanded
    ? selectedDescendantNode(node, props.activeSessionId)
    : null;
  const title = sessionDisplayTitle(node.session);
  const hasVisibleChildRegion = Boolean(collapsedSelectedNode || (isExpanded && childCount > 0));
  // Its own spawned sessions, then the older runs revealed so far; keyboard
  // order walks the same rows.
  const runsReveal = useContext(ScheduledRunsReveal);
  const {
    spawned: spawnedChildren,
    runs: runChildren,
    shownRuns,
  } = expandedRowChildren(
    node,
    props.nestedInRunsOf ?? null,
    runsReveal?.revealed.get(node.session.id) ?? SCHEDULED_RUNS_STEP,
    props.activeSessionId,
  );
  // Show less, in the row's and the control's context menus, goes back to the
  // first step, and is offered only when that hides runs: the open run always
  // stays shown, and with every run shown the control is gone.
  const runsShowLess =
    isExpanded &&
    runsKey &&
    runsReveal &&
    expandedRowChildren(
      node,
      props.nestedInRunsOf ?? null,
      SCHEDULED_RUNS_STEP,
      props.activeSessionId,
    ).shownRuns.length < shownRuns.length
      ? () => runsReveal.reveal(node.session.id, SCHEDULED_RUNS_STEP)
      : undefined;
  const renderChild = (child: SessionTreeNode) => (
    <SessionTreeRow
      key={child.session.id}
      node={child}
      localDeliveryAttention={props.localDeliveryAttention}
      depth={props.depth + 1}
      flat={props.flat}
      activeSessionId={props.activeSessionId}
      focusIndex={props.focusIndex}
      onFocusSession={props.onFocusSession}
      expanded={props.expanded}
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
      nestedInRunsOf={taskId}
    />
  );
  return (
    <div role="listitem" className="min-w-0">
      <SessionRow
        session={node.session}
        runOfAutomation={taskId !== null && taskId === props.nestedInRunsOf}
        index={index}
        depth={props.depth}
        childCount={childCount}
        childCountTruncated={childCountTruncated}
        hasChildren={hasChildren}
        expanded={isExpanded}
        aggregateStatus={aggregateStatus}
        onToggleExpand={() => props.onToggleExpand(node.session.id)}
        active={node.session.id === props.activeSessionId}
        focused={index >= 0 && index === props.focusIndex}
        onFocus={() => props.onFocusSession(node.session.id)}
        onRename={props.onRename}
        onPin={props.onPin}
        channels={props.channels}
        onMoveToChannel={props.onMoveToChannel}
        onUpdateAttention={props.onUpdateAttention}
        onArchive={props.onArchive}
        onRequestDelete={props.onRequestDelete}
        nestedInSiteId={props.nestedInSiteId}
        onShowLessRuns={runsShowLess}
      />
      {hasVisibleChildRegion ? (
        <div role="list" aria-label={`Spawned sessions from ${title}`}>
          {collapsedSelectedNode ? (
            <SessionTreeRow
              node={collapsedSelectedNode}
              localDeliveryAttention={props.localDeliveryAttention}
              depth={props.depth + 1}
              flat={props.flat}
              activeSessionId={props.activeSessionId}
              focusIndex={props.focusIndex}
              onFocusSession={props.onFocusSession}
              expanded={props.expanded}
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
              nestedInRunsOf={taskId}
            />
          ) : null}
          {childCount > 0 && isExpanded ? spawnedChildren.map(renderChild) : null}
          {isExpanded && childPage?.loading && childPage.feedbackVisible ? (
            <TreeLoadRow depth={props.depth + 1} text="Loading sessions…" />
          ) : null}
          {isExpanded && childPage?.failed && childPage.feedbackVisible ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Retry loading sessions"
              onClick={() =>
                void props.onLoadMoreChildren(node.session.id, childPage.retryCursor ?? undefined)
              }
            />
          ) : null}
          {isExpanded && !childPage?.loading && !childPage?.failed && childPage?.nextCursor ? (
            <TreeLoadRow
              depth={props.depth + 1}
              text="Show more"
              onClick={() => void props.onLoadMoreChildren(node.session.id, childPage.nextCursor!)}
            />
          ) : null}
          {isExpanded && runsKey ? (
            <ScheduledRunsBranch
              depth={props.depth + 1}
              title={title}
              runs={runChildren}
              shown={shownRuns}
              onReveal={(count) => runsReveal?.reveal(node.session.id, count)}
              onShowLess={runsShowLess}
              page={runsPage}
              olderRuns={scheduledRuns?.truncated ? undefined : olderRuns}
              onLoad={(cursor) => void props.onLoadMoreChildren(runsKey, cursor)}
              renderRun={renderChild}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The older runs of an expanded automation row, revealed a group step at a
 * time under the group's "Show N more" control, indented under the run and
 * saying "Loading…" and "Retry" in place. Runs are read fifty at a time behind
 * it. The list keeps how many are shown (`expandedRowChildren`), so keyboard
 * order matches; closing the row with its chevron forgets it.
 */
function ScheduledRunsBranch(props: {
  depth: number;
  title: string;
  /** Every loaded older run, in listed order. */
  runs: readonly SessionTreeNode[];
  /** The runs revealed so far: a prefix of `runs`. */
  shown: readonly SessionTreeNode[];
  onReveal: (count: number) => void;
  /** Back to the first step; absent when that would hide nothing. */
  onShowLess: (() => void) | undefined;
  page: ChildPageState | undefined;
  /** Older runs the row's count stands for, unless the count is a lower bound. */
  olderRuns: number | undefined;
  onLoad: (cursor?: string) => void;
  renderRun: (run: SessionTreeNode) => ReactNode;
}) {
  const { page, shown } = props;
  // A quiet refresh keeps the control as it was.
  const loading = page?.loading === true && page.feedbackVisible;
  const failed = !loading && page?.failed === true && page.feedbackVisible;
  const moreListed = props.runs.length > shown.length;
  // A row opened without a click (an active route below it) has read nothing yet.
  const moreToRead = !page || Boolean(page.nextCursor);
  const remaining =
    props.olderRuns !== undefined ? Math.max(0, props.olderRuns - shown.length) : undefined;
  const offered = loading || failed || moreListed || (moreToRead && remaining !== 0);
  // Never promise more than the count, or the loaded runs, can still add.
  const count = Math.min(
    SCHEDULED_RUNS_STEP,
    remaining === undefined
      ? SCHEDULED_RUNS_STEP
      : Math.max(remaining, props.runs.length - shown.length),
  );
  return (
    <>
      {shown.map(props.renderRun)}
      {offered ? (
        <div role="listitem" style={{ paddingLeft: 20 + visualTreeDepth(props.depth) * 12 }}>
          {/* Show less, back to the first step, is in its context menu. */}
          <ShowLessContextMenu onShowLess={props.onShowLess} disabled={loading}>
            <button
              type="button"
              disabled={loading}
              aria-label={
                loading
                  ? `Loading runs of ${props.title}`
                  : failed
                    ? `Retry runs of ${props.title}`
                    : `Show ${count} more runs of ${props.title}`
              }
              onClick={() => {
                if (failed) return props.onLoad(page?.retryCursor ?? undefined);
                props.onReveal(shown.length + count);
                if (props.runs.length < shown.length + count && moreToRead)
                  props.onLoad(page?.nextCursor ?? undefined);
              }}
              className="min-h-8 rounded-og-md px-2 text-xs font-normal text-og-fg-muted hover:bg-og-hover hover:text-og-fg disabled:opacity-60 pointer-coarse:min-h-11"
            >
              {loading ? "Loading…" : failed ? "Retry" : `Show ${count} more`}
            </button>
          </ShowLessContextMenu>
        </div>
      ) : null}
    </>
  );
}

function TreeLoadRow({
  depth,
  text,
  onClick,
}: {
  depth: number;
  text: string;
  onClick?: (() => void) | undefined;
}) {
  const style = { paddingLeft: 26 + visualTreeDepth(depth) * 12 };
  return onClick ? (
    <div role="listitem">
      <button
        type="button"
        onClick={onClick}
        style={style}
        className="h-8 w-full rounded-og-md pr-2 text-left text-xs text-og-fg-muted hover:bg-og-hover hover:text-og-fg pointer-coarse:h-11"
      >
        {text}
      </button>
    </div>
  ) : (
    <div role="listitem">
      <div style={style} className="flex h-8 items-center text-xs text-og-fg-subtle" role="status">
        {text}
      </div>
    </div>
  );
}
