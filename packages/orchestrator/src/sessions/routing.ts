import type { Database } from "@opengeni/db";
import {
  flipOrchestratorSessionToPostgres,
  flipOrchestratorSessionToTemporal,
  orchestratorDatabaseNowMs,
  orchestratorSessionHasUnprocessedDispatch,
  readOrchestratorSession,
  requestOrchestratorSessionHandover,
  settleOrchestratorTemporalStart,
  signalOrchestratorSession,
  type OrchestratorBackend,
  type OrchestratorQuiescenceProof,
  type OrchestratorSessionIdentity,
  type OrchestratorSessionSignalKind,
  withdrawOrchestratorSessionHandover,
} from "../sql/sessions";

/** A session-loop signal with the arguments the Temporal workflow takes. */
export type OrchestratorSessionSignal =
  | { kind: "queueChanged" | "sessionControl" }
  | { kind: "userMessage" | "approvalDecision"; eventId: string }
  | { kind: "codexCapacityChanged"; wakeRevision: number }
  | { kind: "sessionAttemptQuiesced"; proof: OrchestratorQuiescenceProof };

export function temporalSignalArgs(signal: OrchestratorSessionSignal): unknown[] {
  switch (signal.kind) {
    case "userMessage":
    case "approvalDecision":
      return [signal.eventId];
    case "codexCapacityChanged":
      return [signal.wakeRevision];
    case "sessionAttemptQuiesced":
      return [signal.proof];
    default:
      return [];
  }
}

/** How the router reaches Temporal (absent when this process runs no Temporal engine). */
export type TemporalSessionSignalPort = {
  /** signalWithStart `sessionWorkflow` (ALLOW_DUPLICATE), as today. */
  signalWithStart(
    target: OrchestratorSessionIdentity,
    signal: OrchestratorSessionSignal,
  ): Promise<void>;
  /** Signal the open run only; "not_found" when no run is open. */
  signal(
    target: OrchestratorSessionIdentity,
    signal: OrchestratorSessionSignal,
  ): Promise<"delivered" | "not_found">;
};

export type OrchestratorEnginesForRouting = {
  primary: OrchestratorBackend;
  temporal: boolean;
  postgres: boolean;
};

export type OrchestratorSessionRouter = {
  /** Deliver one signal to the engine that owns the session, starting a loop if none runs. */
  deliver(
    target: OrchestratorSessionIdentity,
    signal: OrchestratorSessionSignal,
  ): Promise<OrchestratorBackend>;
};

const MAX_ROUTING_ATTEMPTS = 4;

/**
 * Routes session signals by recorded ownership (docs/postgres-orchestrator.md
 * §3). With one engine every signal goes there. With both, a signal goes to
 * the owner while its loop is live; once that loop has closed (Temporal: a
 * signal without start finds no open run; Postgres: no lease and no turn
 * awaiting its loop) the owner flips to the primary by compare-and-set and the
 * signal starts the primary's loop. The two engines never run one session at
 * once: a flip to Postgres fails if a Temporal run peeked after the not-found
 * check, and a Temporal run that starts after the flip is ended by its peek
 * fence.
 */
export function createOrchestratorSessionRouter(input: {
  db: Database;
  engines: OrchestratorEnginesForRouting;
  temporal?: TemporalSessionSignalPort;
  /**
   * The primary for one workspace (per-workspace engine selection, §3.1);
   * defaults to `engines.primary`.
   */
  primaryFor?: (workspaceId: string) => OrchestratorBackend;
}): OrchestratorSessionRouter {
  const { db, engines } = input;
  const temporal = input.temporal;
  if (engines.temporal && !temporal) {
    throw new Error("the Temporal engine runs but no Temporal signal port was given");
  }
  // Signal-with-start on the Postgres side: creates the row when missing and
  // wakes a closed loop, but never touches a row Temporal owns.
  const signalPostgres = (target: OrchestratorSessionIdentity, signal: OrchestratorSessionSignal) =>
    signalOrchestratorSession(db, {
      ...target,
      kind: signal.kind as OrchestratorSessionSignalKind,
      ...(signal.kind === "sessionAttemptQuiesced" ? { proof: signal.proof } : {}),
      start: true,
    });

  return {
    async deliver(target, signal) {
      const primary = input.primaryFor?.(target.workspaceId) ?? engines.primary;
      if (!engines.postgres) {
        await temporal!.signalWithStart(target, signal);
        return "temporal";
      }
      if (!engines.temporal) {
        // Postgres only. A row left owned by Temporal from a transitional
        // period has no engine to run it any more: take it over.
        for (let attempt = 0; attempt < MAX_ROUTING_ATTEMPTS; attempt += 1) {
          const delivered = await signalPostgres(target, signal);
          if (delivered.delivered) return "postgres";
          await flipOrchestratorSessionToPostgres(db, {
            ...target,
            temporalCheckedAtMs: await orchestratorDatabaseNowMs(db),
          });
        }
        throw new Error(`could not take over session ${target.sessionId} for the Postgres engine`);
      }
      for (let attempt = 0; attempt < MAX_ROUTING_ATTEMPTS; attempt += 1) {
        const row = await readOrchestratorSession(db, target.sessionId);
        // No row: the session predates the Postgres engine (or never ran).
        const owner = row?.backend ?? "temporal";
        if (owner === "postgres") {
          const loopOpen =
            row !== null &&
            (row.leaseLive ||
              row.nextWakeAtMs !== null ||
              row.pendingQuiescenceProofs.length > 0 ||
              (await orchestratorSessionHasUnprocessedDispatch(db, target.sessionId)));
          if (primary === "postgres" || loopOpen) {
            if (primary === "postgres" && row?.handoverRequested) {
              await withdrawOrchestratorSessionHandover(db, {
                sessionId: target.sessionId,
                backend: "postgres",
              });
            }
            const delivered = await signalPostgres(target, signal);
            if (delivered.delivered) return "postgres";
            continue;
          }
          if (await flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId })) {
            await temporal!.signalWithStart(target, signal);
            await settleOrchestratorTemporalStart(db, { sessionId: target.sessionId });
            return "temporal";
          }
          continue;
        }
        if (primary === "temporal") {
          if (row?.handoverRequested) {
            await withdrawOrchestratorSessionHandover(db, {
              sessionId: target.sessionId,
              backend: "temporal",
            });
          }
          await temporal!.signalWithStart(target, signal);
          return "temporal";
        }
        // Temporal owns it and Postgres is primary: deliver to a live
        // Temporal run, otherwise move the session.
        const checkedAtMs = await orchestratorDatabaseNowMs(db);
        if ((await temporal!.signal(target, signal)) === "delivered") {
          // A workspace moved to Postgres (§3.1): a live run its migration
          // pass has not asked (one parked longer than the pass looks back)
          // is asked now, so the session moves at the run's next peek. A
          // Postgres primary's sweep lists every running loop instead.
          if (
            engines.primary === "temporal" &&
            !row?.handoverRequested &&
            (await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" }))
          ) {
            await temporal!.signal(target, { kind: "sessionControl" });
          }
          return "temporal";
        }
        if (
          await flipOrchestratorSessionToPostgres(db, {
            ...target,
            temporalCheckedAtMs: checkedAtMs,
          })
        ) {
          const delivered = await signalPostgres(target, signal);
          if (delivered.delivered) return "postgres";
        }
      }
      // Ownership kept moving under us. Temporal's signal-with-start is
      // always safe while it owns the session; otherwise Postgres takes it.
      const row = await readOrchestratorSession(db, target.sessionId);
      if ((row?.backend ?? "temporal") === "temporal") {
        await temporal!.signalWithStart(target, signal);
        return "temporal";
      }
      const delivered = await signalPostgres(target, signal);
      if (delivered.delivered) return "postgres";
      throw new Error(`could not route a signal for session ${target.sessionId}`);
    },
  };
}
