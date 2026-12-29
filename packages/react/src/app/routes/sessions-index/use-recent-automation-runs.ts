import { useCallback, useEffect, useRef, useState } from "react";
import { useOpenGeni } from "../../../session-context";
import { scheduledRunsOf, scheduledTaskIdOf } from "../../../session-list-model";
import {
  beginSessionBranchRequest,
  commitSessionBranchPage,
  failSessionBranchRequest,
  readLoadedSessionBranchWindow,
  type SessionBranchPage,
  sessionBranchNeedsHydration,
} from "../../lib/session-branch-cache";
import type { RailSession } from "../../lib/session-list-entry";
import { SCHEDULED_RUNS_STEP } from "../../lib/sessions-group";

type RunPages = ReadonlyMap<string, SessionBranchPage<RailSession>>;

/**
 * The older runs behind an automation's row in Recent chats, read only once
 * the row is opened. As in the sidebar, a new run or a changed count re-reads
 * an open row quietly and a closed one when it is next opened.
 */
export function useRecentAutomationRuns({
  workspaceId,
  taskId,
  head,
}: {
  workspaceId: string;
  taskId: string;
  head: RailSession;
}) {
  const { client } = useOpenGeni();
  const [pages, setPages] = useState<RunPages>(new Map());
  const [expanded, setExpanded] = useState(false);
  const [revealed, setRevealed] = useState(SCHEDULED_RUNS_STEP);
  const lastRequest = useRef(0);
  const page = pages.get(taskId);
  const loaded = page?.sessions.length ?? 0;

  const load = useCallback(
    async (cursor?: string, options: { feedbackVisible?: boolean } = {}) => {
      const requestId = ++lastRequest.current;
      setPages((current) => beginSessionBranchRequest(current, taskId, requestId, cursor, options));
      try {
        const read = await readLoadedSessionBranchWindow<RailSession>(
          async (pageCursor) => {
            const next = await client.listSessionPage(workspaceId, {
              limit: 50,
              parentSessionId: null,
              scheduledTaskId: taskId,
              archiveStatus: "active",
              sortBy: "createdAt",
              ...(pageCursor ? { cursor: pageCursor } : {}),
            });
            return {
              // The row's count leaves out pinned runs; they are rows of their own.
              sessions: next.sessions.filter(
                (run) => !run.pinned && scheduledTaskIdOf(run) === taskId,
              ),
              pinned: [],
              nextCursor: next.nextCursor,
            };
          },
          cursor === undefined ? Math.max(50, loaded) : 1,
          cursor,
        );
        setPages((current) =>
          commitSessionBranchPage(current, taskId, read, {
            append: cursor !== undefined,
            replaceWindow: cursor === undefined,
            requestId,
          }),
        );
      } catch {
        setPages((current) => failSessionBranchRequest(current, taskId, requestId));
      }
    },
    [client, loaded, taskId, workspaceId],
  );

  const runs = scheduledRunsOf(head);
  const summaryKey = JSON.stringify([runs?.count, runs?.truncated === true]);
  const seen = useRef({ headId: head.id, summaryKey });
  useEffect(() => {
    // A read under way settles first; this runs again with its result.
    if (page?.loading) return;
    const { headId } = seen.current;
    if (headId === head.id && seen.current.summaryKey === summaryKey) return;
    seen.current = { headId: head.id, summaryKey };
    if (!page) return;
    if (!expanded) {
      setPages((current) => new Map(current).set(taskId, { ...page, stale: true }));
      return;
    }
    // The run the row showed joins the list below it; the others stay in view.
    if (headId !== head.id) setRevealed((count) => count + 1);
    void load(undefined, { feedbackVisible: false });
  }, [expanded, head.id, load, page, summaryKey, taskId]);

  const toggle = () => {
    setExpanded(!expanded);
    if (expanded) setRevealed(SCHEDULED_RUNS_STEP);
    else if (!page?.loading && sessionBranchNeedsHydration(page)) void load();
  };

  return {
    expanded,
    page,
    revealed,
    toggle,
    reveal: setRevealed,
    load: (cursor?: string) => void load(cursor),
  };
}
