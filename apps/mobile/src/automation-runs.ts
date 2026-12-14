/**
 * Every run of one automation, newest first: what a folded row in the chats
 * menu stands for. The web rail expands the row into these; the phone lists
 * them on their own page. Runs in any project are listed, as the row's count
 * counts them, and so are runs of an automation since deleted.
 */
import { scheduledTaskIdOf } from "@opengeni/react/session-list-model";
import type { ChatSession as Session, SessionListPageOptions } from "@opengeni/sdk";

/** Runs one page reads. */
export const RUNS_STEP = 25;
/** The largest page the server reads. */
const MAX_PAGE = 500;

/** One page of an automation's runs: top-level chats, pins in among them. */
export function runsQuery(taskId: string, cursor: string | undefined): SessionListPageOptions {
  return {
    scheduledTaskId: taskId,
    parentSessionId: null,
    limit: RUNS_STEP,
    ...(cursor ? { cursor, includePinned: false } : {}),
  };
}

/**
 * The runs listed so far with a page added: its pinned runs of this automation
 * join its rows, each run once (its newer copy), newest first.
 */
export function withRunsPage(
  shown: readonly Session[],
  page: { sessions: readonly Session[]; pinned?: readonly Session[] | undefined },
  taskId: string,
): Session[] {
  const byId = new Map<string, Session>();
  const pins = (page.pinned ?? []).filter((pin) => scheduledTaskIdOf(pin) === taskId);
  for (const run of [...shown, ...page.sessions, ...pins]) {
    const kept = byId.get(run.id);
    if (!kept || Date.parse(run.updatedAt) > Date.parse(kept.updatedAt)) byId.set(run.id, run);
  }
  return [...byId.values()].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
}

type RunsRead = {
  sessions: readonly Session[];
  pinned?: readonly Session[] | undefined;
  nextCursor: string | null;
};

/**
 * The newest `shown` runs again (at least a page), in pages of up to 500,
 * with the first page's pins: a refresh that keeps what the page lists, its
 * cursor after the last run read.
 */
export async function readRunsWindow(
  list: (options: SessionListPageOptions) => Promise<RunsRead>,
  taskId: string,
  shown: number,
): Promise<RunsRead & { pinned: readonly Session[] }> {
  const wanted = Math.max(RUNS_STEP, shown);
  const sessions: Session[] = [];
  let pinned: readonly Session[] = [];
  let cursor: string | undefined;
  let nextCursor: string | null = null;
  let page: RunsRead;
  do {
    page = await list({
      ...runsQuery(taskId, cursor),
      limit: Math.min(MAX_PAGE, wanted - sessions.length),
    });
    if (!cursor) pinned = page.pinned ?? [];
    sessions.push(...page.sessions);
    nextCursor = page.nextCursor;
    cursor = nextCursor ?? undefined;
  } while (nextCursor && sessions.length < wanted && page.sessions.length > 0);
  return { sessions, pinned, nextCursor };
}

/**
 * Show more from `after`, with `read` unpinned runs read so far. Runs are
 * ordered by activity, so a run not yet listed that gets new activity moves
 * above the cursor, and a continuation that reaches the end never meets it.
 * So when one ends, the newest runs are read again, as many as were read,
 * which brings that run in and leaves Show more for any older one it pushed
 * out. If that reread fails, `recheckFailed`: the page applies, its cursor
 * stays, and Retry repeats only that reread of the newest runs.
 */
export async function readMoreRuns(
  list: (options: SessionListPageOptions) => Promise<RunsRead>,
  taskId: string,
  after: string,
  read: number,
): Promise<
  | { kind: "page"; page: RunsRead; read: number }
  | { kind: "window"; window: RunsRead & { pinned: readonly Session[] }; read: number }
  | { kind: "recheckFailed"; page: RunsRead; read: number }
> {
  const page = await list(runsQuery(taskId, after));
  const total = read + page.sessions.length;
  if (page.nextCursor !== null) return { kind: "page", page, read: total };
  try {
    const window = await readRunsWindow(list, taskId, total);
    return { kind: "window", window, read: window.sessions.length };
  } catch {
    return { kind: "recheckFailed", page, read: total };
  }
}
