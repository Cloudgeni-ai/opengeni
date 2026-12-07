import { sql } from "drizzle-orm";
import { rawRows, type Database } from "./database";

/**
 * Post-commit NOTIFY hints for the Postgres orchestrator.
 *
 * A transaction that calls NOTIFY takes a database-wide lock in its commit
 * and holds it until the commit's WAL flush, so every notifying commit in the
 * database runs one at a time. The orchestrator's state changes (signals,
 * dispatch inserts, completions, cancel requests) therefore commit without
 * NOTIFY; their hints are queued here and sent after a short window as one
 * autocommit statement per process and window, with `synchronous_commit` off
 * for that statement only (a hint lost in a crash costs one poll interval).
 * Identical hints in a window are sent once.
 *
 * Hints only shorten waits: every consumer also polls, so a hint that is
 * lost, late or sent before a caller's own transaction commits delays work
 * and never loses it. Callers pass the process's database (the pool), not a
 * transaction.
 */

/** How long hints are collected before one statement sends them. */
export const ORCHESTRATOR_HINT_WINDOW_MS = 10;

type HintPayload = Record<string, string | boolean | undefined>;

type HintState = {
  pending: Map<string, { channel: string; payload: Record<string, string | boolean> }>;
  timer: ReturnType<typeof setTimeout> | undefined;
  flushing: Promise<void> | undefined;
};

const states = new WeakMap<object, HintState>();

let sentStatements = 0;
let sentHints = 0;
let failedStatements = 0;

/** Totals for this process (the orchestrator status gauges read them). */
export function orchestratorHintStats(): {
  statements: number;
  hints: number;
  failures: number;
} {
  return { statements: sentStatements, hints: sentHints, failures: failedStatements };
}

/** Queue one hint; it is sent within `ORCHESTRATOR_HINT_WINDOW_MS`. */
export function sendOrchestratorHint(db: Database, channel: string, payload: HintPayload): void {
  const clean: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(payload)) if (value !== undefined) clean[key] = value;
  let state = states.get(db);
  if (!state) {
    state = { pending: new Map(), timer: undefined, flushing: undefined };
    states.set(db, state);
  }
  state.pending.set(`${channel}\u0000${JSON.stringify(clean)}`, { channel, payload: clean });
  if (!state.timer) {
    const current = state;
    current.timer = setTimeout(() => void flush(db, current), ORCHESTRATOR_HINT_WINDOW_MS);
    current.timer.unref?.();
  }
}

/** Send the queued hints now (shutdown, or a caller about to wait on them). */
export async function flushOrchestratorHints(db: Database): Promise<void> {
  const state = states.get(db);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  await flush(db, state);
}

async function flush(db: Database, state: HintState): Promise<void> {
  state.timer = undefined;
  // One statement at a time per process: hints queued meanwhile go out in the
  // next one.
  while (state.flushing) await state.flushing;
  if (state.pending.size === 0) return;
  const batch = [...state.pending.values()];
  state.pending.clear();
  const run = (async () => {
    try {
      await rawRows(
        db,
        sql`select set_config('synchronous_commit', 'off', true) as commit_mode,
            pg_notify(h->>'channel', ((h->'payload') || jsonb_build_object('schema', current_schema()))::text)
          from jsonb_array_elements(${JSON.stringify(batch)}::jsonb) h`,
      );
      sentStatements += 1;
      sentHints += batch.length;
    } catch {
      // A hint is never needed for correctness: the polls deliver the work.
      failedStatements += 1;
    }
  })();
  state.flushing = run;
  try {
    await run;
  } finally {
    if (state.flushing === run) state.flushing = undefined;
  }
}
