import type { Settings } from "@opengeni/config";
import type { Database } from "@opengeni/db";
import type { OrchestratorObservability } from "./metrics";
import {
  describeOrchestratorError,
  orchestratorPostgresOverdueWork,
  orchestratorPostgresOwnedTotal,
  orchestratorPostgresOwnedWork,
  type OrchestratorPostgresOwnedWork,
} from "./sql/sessions";
import { ORCHESTRATOR_LIST_STALE_MS } from "./sessions/workspaces";
import { orchestratorEngineActivation, type OrchestratorProcess } from "./sql/workspaces";

/**
 * Process wiring the worker and the API share (docs/postgres-orchestrator.md
 * §3, §3.1): the dormant engine of a Temporal-primary process that starts in
 * place, and the owned and overdue work reports.
 */

const SURFACE = "postgres_orchestrator";

/**
 * How often a process without the Postgres engine checks the cutover marker
 * and the workspace list (OPENGENI_ORCHESTRATOR_DRAIN=auto), or the work
 * Postgres still owns (DRAIN=false): its engine starts within this long.
 */
export const ORCHESTRATOR_ACTIVATION_RECHECK_MS = 30_000;

/** Postgres-owned schedules and jobs overdue by more than five minutes, by kind. */
export const ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC =
  "opengeni_orchestrator_postgres_overdue_work";
const OVERDUE_GRACE_MS = 5 * 60_000;
/**
 * 1 while the cutover marker exists or workspaces are listed but this
 * process's Postgres engine is not running (it failed to start): moves to
 * Postgres wait for it, and its Temporal peeks of listed workspaces use the
 * database-only fence.
 */
export const ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC = "opengeni_orchestrator_engine_not_running";

export type OrchestratorActivation<R> = {
  /** The engine started in place, while it runs. */
  readonly active: R | undefined;
  /** Workspaces listed at the last check while the engine was not running. */
  listed(): ReadonlySet<string>;
  /**
   * Workspaces whose new work must not start on Temporal unrouted, at the
   * last check (OrchestratorEngineActivationState.heldWorkspaceIds).
   */
  held(): ReadonlySet<string>;
  /** The cutover marker existed at the last check. */
  marker(): boolean;
  /**
   * The last successful check is older than ORCHESTRATOR_LIST_STALE_MS: a
   * move may have been missed.
   */
  stale(): boolean;
  /**
   * Whether Temporal peeks of the workspace's sessions need the
   * database-only fence while the engine is not running: the cutover marker
   * exists (every workspace) or the workspace is listed. A
   * stale view is read again first (one read shared by every caller, no
   * registration); only a failed read fences every workspace.
   */
  fences(workspaceId: string): boolean | Promise<boolean>;
  /** Run `whileActive` now when the engine runs and no check is in flight. */
  kick(): void;
  /** Stop checking. The caller closes `active`. */
  close(): Promise<void>;
};

/**
 * A Temporal-primary process without the Postgres engine. Mode `marker`
 * (OPENGENI_ORCHESTRATOR_DRAIN=auto) reads the cutover marker and the
 * workspace list every `recheckMs` (one statement) and starts the engine in
 * place through `open` once the marker exists or a workspace is listed. Each
 * check also registers the process (orchestrator_processes, engine not
 * running), so moves to Postgres wait until its engine runs.
 * It stops again once the marker is gone (marker clear, §3), the list is
 * empty and Postgres owns nothing. Mode `drain_disabled`
 * (OPENGENI_ORCHESTRATOR_DRAIN=false) makes the same check (and reads the
 * work Postgres owns) but never starts the engine: its `held` and `fences`
 * follow the list as in mode `marker` while the engine is not running, so
 * the process refuses a held workspace's new work and fences its sessions'
 * Temporal peeks; its first check throws on a failed read, as the startup
 * read of mode `marker` does. It logs an error while Postgres owns open work
 * or a workspace is listed, and a warning once while only the marker remains.
 */
export async function startOrchestratorActivation<R extends { close(): Promise<void> }>(input: {
  db: Database;
  mode: "marker" | "drain_disabled";
  recheckMs: number;
  /** This process in orchestrator_processes. */
  process?: OrchestratorProcess;
  /** Workspaces the startup read found listed: the engine starts at once for them. */
  listed?: readonly string[];
  /** Of those, the ones the startup read found held (heldWorkspaceIds). */
  held?: readonly string[];
  /**
   * The startup read found the cutover marker: the engine starts at once,
   * in place like any other start here, so it never writes the marker and
   * stops again once the marker is cleared (§3 Rollback).
   */
  marker?: boolean;
  /** Where the engine runs, in log lines ("this process", "this API"). */
  where: string;
  observability?: OrchestratorObservability;
  open(by: "marker" | "workspaces"): Promise<R>;
  /** The engine started. */
  started?(runtime: R): void;
  /** After the start and at each check while the engine runs. */
  whileActive?(): Promise<void>;
  /** Before the engine stops again. */
  beforeStop?(): Promise<void>;
  /** Database ownership may end before a local activity finishes unwinding. */
  hasLocalWork?(): boolean;
  /** Mode `drain_disabled`: each owned-work check. */
  ownedWork?(owned: OrchestratorPostgresOwnedWork): void;
}): Promise<OrchestratorActivation<R>> {
  const { db, observability, recheckMs, where } = input;
  const every = `every ${Math.round(recheckMs / 1000)} s`;
  let active: R | undefined;
  let activating: Promise<void> | null = null;
  let closed = false;
  let consecutiveFailures = 0;
  let listed: ReadonlySet<string> = new Set(input.listed ?? []);
  let held: ReadonlySet<string> = new Set(input.held ?? []);
  let markerSeen = input.marker === true;
  let markerOnlyLogged = false;
  let checkedAtMs = performance.now();
  const warn = (message: string) => observability?.warn?.(message, { surface: SURFACE });
  // Mode drain_disabled reports listed workspaces only: a marker left after
  // the rollback drain (§3) needs a marker clear, not this process's engine.
  const reportNotRunning = () =>
    observability?.setGauge?.({
      name: ORCHESTRATOR_ENGINE_NOT_RUNNING_METRIC,
      help: "1 while the cutover marker exists or workspaces are listed to run on the Postgres orchestrator but this process's Postgres engine is not running (moves to Postgres wait for it).",
      value: !active && ((input.mode === "marker" && markerSeen) || listed.size > 0) ? 1 : 0,
    });
  const guarded = (work: () => Promise<void>) => {
    activating = work().finally(() => {
      activating = null;
    });
    return activating;
  };
  // The first failure of a check is expected in one window (the migration
  // created the orchestrator tables before role provisioning granted them,
  // SQLSTATE 42501) or is transient: info, then a warning while it persists.
  const reportFailure = (what: string, error: unknown) => {
    consecutiveFailures += 1;
    const message = `Postgres orchestrator ${what} failed (${consecutiveFailures} in a row; retrying ${every}): ${describeOrchestratorError(error)}`;
    if (consecutiveFailures === 1) observability?.info?.(message, { surface: SURFACE });
    else observability?.warn?.(message, { surface: SURFACE });
  };
  const reportSuccess = () => {
    if (consecutiveFailures > 0) {
      observability?.info?.(
        `Postgres orchestrator checks succeed again after ${consecutiveFailures} ${consecutiveFailures === 1 ? "failure" : "failures"}`,
        { surface: SURFACE },
      );
    }
    consecutiveFailures = 0;
  };

  // Found by the startup read: the normal state of a restart while the marker
  // exists or workspaces are listed (info). Found by a later check: a change
  // the operator should see (warning).
  const activate = (by: "marker" | "workspaces", atStartup = false) =>
    guarded(async () => {
      try {
        const runtime = await input.open(by);
        if (closed) {
          await runtime.close();
          return;
        }
        active = runtime;
        reportSuccess();
        const found =
          by === "marker"
            ? `Postgres orchestrator cutover marker ${atStartup ? "present" : "appeared"}`
            : `Workspaces are listed to run on the Postgres orchestrator`;
        (atStartup ? observability?.info : observability?.warn)?.call(
          observability,
          `${found}: started the Postgres engine in ${where}`,
          { surface: SURFACE },
        );
        input.started?.(runtime);
        await input.whileActive?.();
      } catch (error) {
        observability?.warn?.(
          `Postgres orchestrator could not start in ${where}; retrying on the next check (${every}): ${describeOrchestratorError(error)}`,
          { surface: SURFACE },
        );
      }
    });

  // No marker (never written or cleared), no listed workspace and nothing
  // left on Postgres stops it.
  const recheckActive = () =>
    guarded(async () => {
      try {
        const activation = await orchestratorEngineActivation(db, { warn });
        reportSuccess();
        checkedAtMs = performance.now();
        listed = new Set(activation.workspaceIds);
        held = new Set(activation.heldWorkspaceIds);
        markerSeen = activation.marker;
        if (
          !activation.marker &&
          activation.workspaceIds.length === 0 &&
          orchestratorPostgresOwnedTotal(await orchestratorPostgresOwnedWork(db)) === 0 &&
          !input.hasLocalWork?.()
        ) {
          const runtime = active!;
          observability?.warn?.(
            `No cutover marker and no workspace is listed to run on the Postgres orchestrator, and it owns no work: stopping it in ${where}`,
            { surface: SURFACE },
          );
          await input.beforeStop?.();
          active = undefined;
          await runtime.close();
          return;
        }
      } catch (error) {
        reportFailure("workspace list check", error);
      }
      await input.whileActive?.();
    });

  // The startup check of mode drain_disabled throws, as mode marker's startup
  // read does, so the process never serves before it knows which workspaces
  // to hold and fence.
  const recheck = async (atStartup = false) => {
    if (closed || activating) return;
    if (active) return await recheckActive();
    let activation = { marker: false, workspaceIds: [] as string[] };
    try {
      const read = await orchestratorEngineActivation(db, {
        ...(input.process ? { process: input.process } : {}),
        warn,
      });
      activation = read;
      listed = new Set(activation.workspaceIds);
      held = new Set(read.heldWorkspaceIds);
      markerSeen = activation.marker;
      checkedAtMs = performance.now();
      if (input.mode === "drain_disabled") {
        const owned = await orchestratorPostgresOwnedWork(db);
        input.ownedWork?.(owned);
        const waiting = [...listed].filter((workspaceId) => !held.has(workspaceId)).sort();
        const problems = [
          ...(orchestratorPostgresOwnedTotal(owned) > 0
            ? [
                `the Postgres orchestrator still owns open work (${orchestratorOwnedWorkText(owned)})`,
              ]
            : []),
          ...(held.size > 0
            ? [
                `workspaces run on it (${[...held].sort().join(", ")}): their new work is refused here and their sessions' Temporal turns are fenced`,
              ]
            : []),
          ...(waiting.length > 0
            ? [
                `workspaces are listed for a move (${waiting.join(", ")}): they start on Temporal here, and a move to Postgres waits for this process`,
              ]
            : []),
        ];
        if (problems.length > 0) {
          (observability?.error ?? observability?.warn)?.call(
            observability,
            `OPENGENI_ORCHESTRATOR_DRAIN=false but ${problems.join("; ")}; this process never runs the Postgres engine (set OPENGENI_ORCHESTRATOR_DRAIN=auto)`,
            { surface: SURFACE },
          );
        } else if (markerSeen && !markerOnlyLogged) {
          warn(
            "OPENGENI_ORCHESTRATOR_DRAIN=false and the cutover marker exists: this process fences every session's Temporal turns; the Postgres orchestrator owns nothing, so clear the marker (orchestrator-workspace-engine.ts marker clear)",
          );
        }
        markerOnlyLogged = markerSeen && problems.length === 0;
      }
      reportSuccess();
    } catch (error) {
      if (atStartup) throw error;
      reportFailure(
        input.mode === "marker" ? "cutover marker check" : "Postgres orchestrator check",
        error,
      );
      return;
    }
    if (input.mode === "drain_disabled") {
      reportNotRunning();
      return;
    }
    if (activation.marker) await activate("marker");
    else if (activation.workspaceIds.length > 0) await activate("workspaces");
    reportNotRunning();
  };
  if (input.mode === "drain_disabled") await recheck(true);
  else if (markerSeen || listed.size > 0) {
    await activate(markerSeen ? "marker" : "workspaces", true);
    reportNotRunning();
  }
  // One check at a time: a check slower than the interval (a slow database)
  // must not open a second engine next to the first.
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void recheck().finally(() => {
      checking = false;
    });
  }, recheckMs);
  timer.unref?.();
  const stale = () => performance.now() - checkedAtMs > ORCHESTRATOR_LIST_STALE_MS;
  let rereading: Promise<boolean> | null = null;
  const reread = () =>
    (rereading ??= orchestratorEngineActivation(db, { warn })
      .then(
        (activation) => {
          reportSuccess();
          listed = new Set(activation.workspaceIds);
          held = new Set(activation.heldWorkspaceIds);
          markerSeen = activation.marker;
          checkedAtMs = performance.now();
          return true;
        },
        (error: unknown) => {
          reportFailure("workspace list check", error);
          return false;
        },
      )
      .finally(() => {
        rereading = null;
      }));
  return {
    get active() {
      return active;
    },
    listed: () => listed,
    held: () => held,
    marker: () => markerSeen,
    stale,
    fences: (workspaceId) => {
      if (markerSeen || listed.has(workspaceId)) return true;
      if (!stale()) return false;
      return reread().then((ok) => !ok || markerSeen || listed.has(workspaceId));
    },
    kick: () => {
      if (active && !activating && input.whileActive) void guarded(input.whileActive);
    },
    close: async () => {
      closed = true;
      clearInterval(timer);
      await activating?.catch(() => undefined);
    },
  };
}

/**
 * Run `check` now and every `everyMs`, skipping a beat while the previous
 * run is still going. `check` handles its own errors. Returns the stop.
 */
export function repeatOrchestratorCheck(check: () => Promise<void>, everyMs: number): () => void {
  let running = false;
  const beat = () => {
    if (running) return;
    running = true;
    void check().finally(() => {
      running = false;
    });
  };
  beat();
  const timer = setInterval(beat, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** "2 sessions, 1 unprocessed turn, 3 schedules, 4 unfinished jobs" (nonzero kinds only). */
export function orchestratorOwnedWorkText(owned: OrchestratorPostgresOwnedWork): string {
  const count = (n: number, one: string, many: string) =>
    n === 0 ? "" : `${n} ${n === 1 ? one : many}`;
  return [
    count(owned.sessions, "session", "sessions"),
    count(owned.dispatches, "unprocessed turn", "unprocessed turns"),
    count(owned.schedules, "schedule", "schedules"),
    count(owned.jobs, "unfinished job", "unfinished jobs"),
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Gauge Postgres-owned schedule fires and job starts overdue by more than
 * five minutes, and log an error while any are: no process runs the engine's
 * schedule tick or job lanes, or they are far behind. Not a readiness
 * failure: every replica would fail together, and restarting does not help.
 */
export async function reportOrchestratorOverdueWork(
  db: Database,
  observability: OrchestratorObservability | undefined,
): Promise<void> {
  const overdue = await orchestratorPostgresOverdueWork(db, { graceMs: OVERDUE_GRACE_MS });
  for (const kind of ["schedules", "jobs"] as const) {
    observability?.setGauge?.({
      name: ORCHESTRATOR_POSTGRES_OVERDUE_WORK_METRIC,
      help: "Postgres-owned user schedules past their fire time and pg-boss jobs waiting to start, both by more than five minutes (nonzero: no process runs the Postgres engine's schedule tick or job lanes, or they are far behind).",
      labels: { kind },
      value: overdue[kind],
    });
  }
  if (overdue.schedules + overdue.jobs === 0) return;
  const minutes = (ms: number | null) => Math.round((ms ?? 0) / 60_000);
  const parts = [
    ...(overdue.schedules > 0
      ? [
          `${overdue.schedules} Postgres-owned schedule fires (oldest ${minutes(overdue.oldestScheduleAgeMs)} min late)`,
        ]
      : []),
    ...(overdue.jobs > 0
      ? [`${overdue.jobs} queued jobs (oldest ${minutes(overdue.oldestJobAgeMs)} min waiting)`]
      : []),
  ];
  (observability?.error ?? observability?.warn)?.call(
    observability,
    `Postgres orchestrator work is overdue: ${parts.join(", ")}. Check that control workers run this release with OPENGENI_ORCHESTRATOR_DRAIN=auto (or OPENGENI_ORCHESTRATOR=postgres), with the schedule tick and job lanes, and are not saturated.`,
    { surface: SURFACE },
  );
}

/**
 * A process that drains Temporal could not reach it: name the drain, so an
 * operator who set OPENGENI_ORCHESTRATOR=postgres sees why Temporal is needed.
 */
export function temporalDrainConnectError(
  settings: Pick<Settings, "temporalHost" | "temporalHostConfigured" | "orchestrator">,
  error: unknown,
): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const host = settings.temporalHostConfigured
    ? `OPENGENI_TEMPORAL_HOST=${settings.temporalHost}`
    : `the built-in Temporal address ${settings.temporalHost} (OPENGENI_TEMPORAL_HOST is not set)`;
  const why =
    settings.orchestrator === "postgres"
      ? "the Temporal drain (OPENGENI_ORCHESTRATOR=postgres with OPENGENI_ORCHESTRATOR_DRAIN=true or auto with a host) needs it to finish the work Temporal still owns; once the drain check is 0, unset OPENGENI_TEMPORAL_HOST"
      : "the Postgres drain needs it while Temporal is primary";
  return new Error(`Cannot reach Temporal at ${host}: ${why}. ${detail}`, { cause: error });
}
