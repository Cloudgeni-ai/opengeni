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
