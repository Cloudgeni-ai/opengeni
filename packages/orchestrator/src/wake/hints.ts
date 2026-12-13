import { sql } from "drizzle-orm";
import { type Database } from "@opengeni/db";
import { rawRows } from "@opengeni/db/raw-rows";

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
const ORCHESTRATOR_HINT_WINDOW_MS = 3;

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

/** What one send attempt did: one statement with its hints, or one failure. */
export type OrchestratorHintDelta = { statements: number; hints: number; failures: number };

const listeners = new Set<(delta: OrchestratorHintDelta) => void>();

/** Observe every send attempt (metrics); returns the unsubscribe. */
function observeOrchestratorHints(listener: (delta: OrchestratorHintDelta) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function report(delta: OrchestratorHintDelta): void {
  for (const listener of listeners) {
    try {
      listener(delta);
    } catch {
      // Metrics are diagnostics only.
    }
  }
}

/** Hint statements sent, by `outcome` (`sent` or `failed`). */
const ORCHESTRATOR_HINT_STATEMENTS_METRIC = "opengeni_orchestrator_hint_statements_total";
/** Hints sent (one statement carries every hint of its window). */
const ORCHESTRATOR_HINTS_METRIC = "opengeni_orchestrator_hints_total";

type CounterSink = {
  incrementCounter?: (input: {
    name: string;
    help?: string;
    labels?: Record<string, string>;
    amount?: number;
  }) => void;
};

const bound = new Map<CounterSink, { refs: number; unsubscribe: () => void }>();

/**
 * Count this process's hint statements, hints and failed statements on a
 * metrics sink. Binding one sink twice counts once; returns the unbind.
 */
export function bindOrchestratorHintCounters(sink: CounterSink): () => void {
  const increment = sink.incrementCounter?.bind(sink);
  if (!increment) return () => undefined;
  const existing = bound.get(sink);
  if (existing) {
    existing.refs += 1;
  } else {
    bound.set(sink, {
      refs: 1,
      unsubscribe: observeOrchestratorHints((delta) => {
        if (delta.statements > 0) {
          increment({
            name: ORCHESTRATOR_HINT_STATEMENTS_METRIC,
            help: "Postgres orchestrator NOTIFY hint statements by outcome (one per process and hint window).",
            labels: { outcome: "sent" },
            amount: delta.statements,
          });
        }
        if (delta.failures > 0) {
          increment({
            name: ORCHESTRATOR_HINT_STATEMENTS_METRIC,
            help: "Postgres orchestrator NOTIFY hint statements by outcome (one per process and hint window).",
            labels: { outcome: "failed" },
            amount: delta.failures,
          });
        }
        if (delta.hints > 0) {
          increment({
            name: ORCHESTRATOR_HINTS_METRIC,
            help: "Postgres orchestrator NOTIFY hints sent (identical hints in one window count once).",
            amount: delta.hints,
          });
        }
      }),
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = bound.get(sink);
    if (!entry) return;
    entry.refs -= 1;
    if (entry.refs <= 0) {
      entry.unsubscribe();
      bound.delete(sink);
    }
  };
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
      report({ statements: 1, hints: batch.length, failures: 0 });
    } catch {
      // A hint is never needed for correctness: the polls deliver the work.
      failedStatements += 1;
      report({ statements: 0, hints: 0, failures: 1 });
    }
  })();
  state.flushing = run;
  try {
    await run;
  } finally {
    if (state.flushing === run) state.flushing = undefined;
  }
}
