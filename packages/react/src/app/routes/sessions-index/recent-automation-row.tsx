import { ChevronRightIcon } from "lucide-react";
import { sessionAutomationWaitWords } from "../../../components/automations/automation-model";
import { relativeTimeLabel, scheduledRunsOf, scheduledTaskIdOf } from "../../../session-list-model";
import { formatAbsoluteTime } from "../../../ui/time-format";
import { ScheduledRunsBranch } from "../../components/rail/session-list/scheduled-runs-branch";
import { RailTrailingMetadata } from "../../components/rail/session-row-content";
import { t } from "../../lib/console-text";
import type { PickerModelRow } from "../../lib/model-policy";
import { Link } from "../../lib/navigation";
import type { RailSession } from "../../lib/session-list-entry";
import { sessionDisplayTitle } from "../../lib/session-rename";
import {
  expandedRowChildren,
  nodeIsActive,
  SCHEDULED_RUNS_STEP,
  type SessionTreeNode,
  summarizeRailRow,
} from "../../lib/sessions-group";
import { cn } from "../../lib/utils";
import type { Session } from "../../types";
import { RecentRowText } from "./recent-row-text";
import { useRecentAutomationRuns } from "./use-recent-automation-runs";

/**
 * An automation's one row in Recent chats: it opens the newest run, says how
 * many runs it stands for, and lists the older ones under its chevron with
 * the sidebar's own rules, status marks and "Show N more".
 */
export function RecentAutomationRow({
  workspaceId,
  taskId,
  session,
  listed,
  catalogRows,
}: {
  workspaceId: string;
  taskId: string;
  session: Session;
  /** Every row of the page; a server that doesn't group sends the older runs here. */
  listed: readonly Session[];
  catalogRows: readonly PickerModelRow[];
}) {
  const runs = scheduledRunsOf(session)!;
  const { expanded, page, revealed, toggle, reveal, load } = useRecentAutomationRuns({
    workspaceId,
    taskId,
    head: session,
  });
  const older = new Map<string, RailSession>();
  for (const run of [...(page?.sessions ?? []), ...listed]) {
    if (run.id !== session.id && !run.pinned && scheduledTaskIdOf(run) === taskId)
      older.set(run.id, run);
  }
  const children = [...older.values()].map(runNode);
  const node: SessionTreeNode = {
    session,
    children,
    hasActiveDescendant: children.some(nodeIsActive),
  };
  const listedRuns = expandedRowChildren(node, null, revealed, null);
  const title = sessionDisplayTitle(session);
  return (
    <li className="min-w-0">
      <div className="relative">
        {/* In the status dot's place, so titles stay aligned. */}
        <button
          type="button"
          aria-label={`Runs of ${title}`}
          aria-expanded={expanded}
          onClick={toggle}
          className="absolute top-1/2 left-2 z-10 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-og-md text-og-fg-muted outline-hidden hover:text-og-fg focus-visible:ring-1 focus-visible:ring-og-accent pointer-coarse:size-11"
        >
          <ChevronRightIcon
            aria-hidden="true"
            className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
          />
        </button>
        <Link
          to="/workspaces/$workspaceId/sessions/$sessionId"
          params={{ workspaceId, sessionId: session.id }}
          className="group flex items-center gap-3 rounded-og-md px-1 py-2.5 transition-colors hover:bg-og-hover"
        >
          <span aria-hidden className="inline-block size-2 shrink-0" />
          <RecentRowText
            session={session}
            catalogRows={catalogRows}
            runsLabel={t(
              runs.truncated
                ? "native.timeline.sessionList.runsAtLeast"
                : "native.timeline.sessionList.runs",
              { count: runs.count },
            )}
          />
          <RunStatus node={node} />
          <span className="shrink-0 text-og-2xs tabular-nums text-og-fg-subtle">
            {relativeTimeLabel(t, session.updatedAt)}
          </span>
        </Link>
      </div>
      {expanded ? (
        <div role="list" aria-label={`Runs of ${title}`} className="-ml-1 pb-1.5">
          <ScheduledRunsBranch
            depth={0}
            title={title}
            runs={listedRuns.runs}
            shown={listedRuns.shownRuns}
            onReveal={reveal}
            onShowLess={
              listedRuns.shownRuns.length > SCHEDULED_RUNS_STEP
                ? () => reveal(SCHEDULED_RUNS_STEP)
                : undefined
            }
            page={page}
            olderRuns={runs.truncated ? undefined : runs.count - 1}
            onLoad={load}
            renderRun={(run) => (
              <RunRow key={run.session.id} workspaceId={workspaceId} node={run} />
            )}
          />
        </div>
      ) : null}
    </li>
  );
}

function runNode(session: RailSession): SessionTreeNode {
  return { session, children: [], hasActiveDescendant: false };
}

/** An older run, named by when it ran, as in the sidebar. */
function RunRow({ workspaceId, node }: { workspaceId: string; node: SessionTreeNode }) {
  const { session } = node;
  const ranAt = formatAbsoluteTime(session.createdAt);
  return (
    <div role="listitem">
      <Link
        to="/workspaces/$workspaceId/sessions/$sessionId"
        params={{ workspaceId, sessionId: session.id }}
        className="group flex min-h-8 items-center gap-3 rounded-og-md pr-1 pl-7 transition-colors hover:bg-og-hover pointer-coarse:min-h-11"
      >
        <span className="min-w-0 flex-1 truncate text-xs text-og-fg-muted group-hover:text-og-fg">
          {ranAt}
          <span className="sr-only">{`, ${sessionDisplayTitle(session)}`}</span>
        </span>
        <RunStatus node={node} />
      </Link>
    </div>
  );
}

/** The sidebar's status marks, said in words for screen readers. */
function RunStatus({ node }: { node: SessionTreeNode }) {
  const summary = summarizeRailRow(node);
  const wait = sessionAutomationWaitWords(t, node.session, { now: new Date() });
  return (
    <>
      {summary.kind === "neutral" ? null : <span className="sr-only">{summary.label}</span>}
      <RailTrailingMetadata
        summary={summary}
        automationWait={wait?.kind ?? null}
        automationWaitLabel={wait?.label}
      />
    </>
  );
}
