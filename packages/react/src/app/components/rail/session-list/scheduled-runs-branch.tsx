import type { ReactNode } from "react";
import { visualTreeDepth } from "../../../lib/session-rail";
import { SCHEDULED_RUNS_STEP, type SessionTreeNode } from "../../../lib/sessions-group";
import type { ChildPageState } from "./pages";
import { ShowLessContextMenu } from "./pagination-control";

/**
 * The older runs of an expanded automation row, revealed a group step at a
 * time under the group's "Show N more" control, indented under the run and
 * saying "Loading…" and "Retry" in place. Runs are read fifty at a time behind
 * it. The list keeps how many are shown (`expandedRowChildren`), so keyboard
 * order matches; closing the row with its chevron forgets it.
 */
export function ScheduledRunsBranch(props: {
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
