import type { Database } from "@opengeni/db";
import type { OrchestratorObservability } from "../metrics";
import { describeOrchestratorError, type OrchestratorBackend } from "../sql/sessions";
import { orchestratorStartsInFlight, type OrchestratorStartsInFlight } from "./workspace-starts";
import {
  acknowledgeOrchestratorWorkspaceMoves,
  listOrchestratorWorkspaceEngines,
  ORCHESTRATOR_WORKSPACE_REFRESH_MS,
  orchestratorWorkspaceMoveWaiting,
  registerOrchestratorProcess,
  type OrchestratorProcess,
  type OrchestratorWorkspaceEngineRow,
} from "../sql/workspaces";

/**
 * Which engine new work of a workspace goes to (docs/postgres-orchestrator.md
 * §3.1). With the Temporal default, workspaces listed in
 * orchestrator_workspace_engines with engine 'postgres' (once effective) go
 * to Postgres; everything else, including work tied to no workspace, goes to
 * the deployment's primary.
 */
export type OrchestratorWorkspaceRouting = {
  primaryFor(workspaceId: string | null | undefined): OrchestratorBackend;
  /** Workspaces routed to Postgres now (empty unless the primary is Temporal). */
  postgresWorkspaces(): string[];
  /** The listed rows as last read, moves in progress included. */
  rows(): readonly OrchestratorWorkspaceEngineRow[];
  /** Whether the workspace is listed (any engine or state) in the last view: its route can change. */
  listed(workspaceId: string): boolean;
  /**
   * Whether Temporal peeks of the workspace's sessions need the ownership
   * fence: the cutover marker exists, or the workspace is listed (any engine
   * or state). Always true with a Postgres primary. A view older than
   * ORCHESTRATOR_LIST_STALE_MS is read again first (one read shared by every
   * caller); only a failed read fences every workspace.
   */
  fences(workspaceId: string): boolean | Promise<boolean>;
  /** Re-read the table now (it is re-read every few seconds anyway). */
  refresh(): Promise<void>;
  /**
   * Routing made with `awaitPublish`: the process now routes its starts
   * through it, so it may acknowledge moves (after the starts in flight
   * end); it reads the list again now.
   */
  publish?(): Promise<void>;
  close(): void;
};

/** Routing without per-workspace selection: everything to `primary`. */
export function fixedOrchestratorRouting(
  primary: OrchestratorBackend,
): OrchestratorWorkspaceRouting {
  return {
    primaryFor: () => primary,
    postgresWorkspaces: () => [],
    rows: () => [],
    listed: () => false,
    fences: () => true,
    refresh: async () => undefined,
    close: () => undefined,
  };
}

export { ORCHESTRATOR_WORKSPACE_REFRESH_MS };
/** How often it registers in orchestrator_processes (every refresh while a move waits). */
export const ORCHESTRATOR_PROCESS_REGISTER_MS = 30_000;
/**
 * A process whose last successful read of the workspace list (or the
 * dormant check) is older than this reads it again before a Temporal peek,
 * and fences every workspace if that read fails: a move it missed must not
 * leave a Temporal peek unfenced.
 */
export const ORCHESTRATOR_LIST_STALE_MS = 60_000;
/**
 * How long a read that found a waiting move waits for the process's unfenced
 * starts in flight before acknowledging it (OrchestratorStartsInFlight);
 * if they are still going, the next refresh tries again.
 */
export const ORCHESTRATOR_MOVE_ACK_STARTS_WAIT_MS = 3_000;

/**
 * The process's cached view of the workspace list, re-read every
 * `refreshMs`. A failed read keeps the last view. Processes can disagree for
 * a few seconds; routing stays safe because ownership only changes by
 * compare-and-set (§3), so a stale view at worst moves a session once more.
 *
 * With `process`, it registers the process (engine running, when it last read
 * the list) every 30 s, and on every refresh while a move to Postgres waits
 * for acknowledgement; while one waits it also tries to make it effective
 * (acknowledgeOrchestratorWorkspaceMoves). With a Postgres primary the list
 * is not read (every workspace is on Postgres); the process only registers.
 *
 * A read that finds a waiting move acknowledges it only once the process's
 * starts in flight then (`startsInFlight`, routed starts that took no fence
 * and plain Temporal starts) have ended: a start that passed the unlisted
 * check before the read could otherwise land after the switch, beside one
 * routed to the new engine. Starts after the read see the move and take the
 * fence. While one is still going after `startsWaitMs`, the read registers
 * only the moves it already acknowledged, so only the new move waits for a
 * later read; an acknowledgement is never withdrawn while its move waits.
 *
 * With `awaitPublish` (an engine started in place, while the process still
 * starts work through its plain Temporal client), no move is acknowledged
 * until `publish()`: a start through that client takes no fence and does not
 * see the move. Publish is called once every start goes through the routed
 * client; its read waits for the plain starts still in flight.
 */
export async function createOrchestratorWorkspaceRouting(input: {
  db: Database;
  primary: OrchestratorBackend;
  process?: OrchestratorProcess;
  refreshMs?: number;
  observability?: OrchestratorObservability;
  startsInFlight?: OrchestratorStartsInFlight;
  startsWaitMs?: number;
  awaitPublish?: boolean;
}): Promise<OrchestratorWorkspaceRouting> {
  const { db, process } = input;
  const startsInFlight = input.startsInFlight ?? orchestratorStartsInFlight;
  const startsWaitMs = input.startsWaitMs ?? ORCHESTRATOR_MOVE_ACK_STARTS_WAIT_MS;
  let published = input.awaitPublish !== true;
  let ackHeld = false;
  // Waiting moves this process has acknowledged; kept while they wait.
  const acked = new Set<string>();
  let failing = false;
  const report = (error: unknown) => {
    if (failing) return;
    failing = true;
    input.observability?.warn?.(
      `Postgres orchestrator could not read the workspace list or register this process; routing keeps its last view: ${describeOrchestratorError(error)}`,
      { surface: "postgres_orchestrator" },
    );
  };
  const recovered = () => {
    if (!failing) return;
    failing = false;
    input.observability?.info?.("Postgres orchestrator workspace list read again", {
      surface: "postgres_orchestrator",
    });
  };
  let registeredAtMs = 0;
  const register = async (listReadAtMs: number | "now", movesSeen: readonly string[] = []) => {
    if (!process) return;
    await registerOrchestratorProcess(db, process, {
      engineRunning: true,
      listReadAtMs,
      movesSeen,
    });
    registeredAtMs = Date.now();
  };
  const registerDue = () => Date.now() - registeredAtMs >= ORCHESTRATOR_PROCESS_REGISTER_MS;

  if (input.primary === "postgres") {
    // Every workspace is on Postgres: this process acknowledges any move.
    const beat = () => void register("now").then(recovered, report);
    beat();
    const timer = process ? setInterval(beat, ORCHESTRATOR_PROCESS_REGISTER_MS) : undefined;
    timer?.unref?.();
    return { ...fixedOrchestratorRouting("postgres"), close: () => clearInterval(timer) };
  }

  let rows: OrchestratorWorkspaceEngineRow[] = [];
  let byWorkspace = new Map<string, OrchestratorWorkspaceEngineRow>();
  let marker = false;
  // The database clock at the last read, and the local clock then.
  let dbNowMs = Date.now();
  let readAtMs = performance.now();
  let closed = false;
  const read = async () => {
    const listed = await listOrchestratorWorkspaceEngines(db);
    rows = listed.rows;
    byWorkspace = new Map(rows.map((row) => [row.workspaceId, row]));
    marker = listed.marker;
    dbNowMs = listed.nowMs;
    readAtMs = performance.now();
  };
  const stale = () => performance.now() - readAtMs > ORCHESTRATOR_LIST_STALE_MS;
  // One re-read of a stale view for every caller waiting on it; true once read.
  let rereading: Promise<boolean> | null = null;
  const reread = () =>
    (rereading ??= read()
      .then(
        () => (recovered(), true),
        (error: unknown) => (report(error), false),
      )
      .finally(() => {
        rereading = null;
      }));
  const refresh = async () => {
    try {
      await read();
      // Acknowledge the waiting moves this read saw, once the starts in
      // flight from before it have ended. Moves acknowledged earlier stay
      // acknowledged; only newly seen ones wait for those starts.
      const waiting = rows.filter(orchestratorWorkspaceMoveWaiting).map((row) => row.moveKey);
      for (const key of acked) if (!waiting.includes(key)) acked.delete(key);
      const fresh = waiting.filter((key) => !acked.has(key));
      const startsHold =
        fresh.length > 0 && published && !(await startsInFlight.settled(startsWaitMs));
      if (startsHold && !ackHeld) {
        input.observability?.warn?.(
          `Postgres orchestrator holds its acknowledgement of a workspace move until ${startsInFlight.count()} workflow start(s) in flight end`,
          { surface: "postgres_orchestrator" },
        );
      }
      ackHeld = startsHold;
      if (published && !startsHold) for (const key of fresh) acked.add(key);
      const seen = waiting.filter((key) => acked.has(key));
      if (waiting.length > 0 || registerDue()) await register(dbNowMs, seen);
      if (seen.length > 0 && (await acknowledgeOrchestratorWorkspaceMoves(db)).length > 0) {
        await read();
      }
      recovered();
    } catch (error) {
      report(error);
    }
  };
  await refresh();
  const timer = setInterval(() => {
    if (!closed) void refresh();
  }, input.refreshMs ?? ORCHESTRATOR_WORKSPACE_REFRESH_MS);
  timer.unref?.();
  // A move switches at its effective_at on the database clock (estimated from
  // the last read), in every process at the same moment: to Postgres from
  // then on, back to Temporal from then on.
  const onPostgres = (row: OrchestratorWorkspaceEngineRow | undefined) => {
    if (!row) return false;
    const nowMs = dbNowMs + (performance.now() - readAtMs);
    return row.engine === "postgres" ? row.effectiveAtMs <= nowMs : nowMs < row.effectiveAtMs;
  };
  return {
    primaryFor: (workspaceId) =>
      workspaceId && onPostgres(byWorkspace.get(workspaceId)) ? "postgres" : "temporal",
    postgresWorkspaces: () => rows.filter((row) => onPostgres(row)).map((row) => row.workspaceId),
    rows: () => rows,
    listed: (workspaceId) => byWorkspace.has(workspaceId),
    fences: (workspaceId) => {
      if (marker || byWorkspace.has(workspaceId)) return true;
      if (!stale()) return false;
      return reread().then((ok) => !ok || marker || byWorkspace.has(workspaceId));
    },
    refresh,
    publish: async () => {
      if (published || closed) return;
      published = true;
      await refresh();
    },
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}
