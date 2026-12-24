import { withSharedReads } from "@opengeni/db";
import {
  turnExecutionTelemetryKey,
  withMcpTelemetry,
  withTraceContext,
} from "@opengeni/observability";
import { withInferenceResidency } from "@opengeni/runtime";
import { createHash } from "node:crypto";
import { recordTurnStartupPhase } from "../../observability-metrics/turn-startup";
import { runningTurnChecks } from "../running-turn-checks";
import { shareSessionLiveEvents, type SessionLiveEvents } from "../session-live-events";
import type { TurnHeartbeat } from "../turn-heartbeat";
import type {
  RunAgentTurnInput,
  RunAgentTurnResult,
  TurnActivityServices as ActivityServices,
} from "../types";
import { safeErrorDiagnostic } from "./errors/diagnostics";

/**
 * Child (database) spans for a deterministic sample of segments: the same
 * statement names the API's request spans export, so heavy queries map to the
 * worker code path that ran them. Only exported when OTLP is configured.
 */
const SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT = 5;

const SEGMENT_DATABASE_CHILD_SPAN_LIMIT = 2_048;

export function sampleSegmentDatabaseSpans(attemptId: string): boolean {
  const bucket = createHash("sha256").update(attemptId).digest().readUInt16BE(0) % 100;
  return bucket < SEGMENT_DATABASE_SPAN_SAMPLE_PERCENT;
}

export type RunAgentTurn = (
  input: RunAgentTurnInput,
  services: ActivityServices,
  activitySpan: ReturnType<ActivityServices["observability"]["startSpan"]>,
  /** Time this activity already spent before the claim (services start). */
  startupMs: number,
  heartbeat: TurnHeartbeat,
  liveEvents: SessionLiveEvents,
) => Promise<RunAgentTurnResult>;

/** Runs one turn attempt inside its span, its correlation and its shared reads. */
export async function runSegment(
  input: RunAgentTurnInput,
  resolvedServices: ActivityServices,
  heartbeat: TurnHeartbeat,
  servicesStartedAt: number,
  runAgentTurn: RunAgentTurn,
): Promise<RunAgentTurnResult> {
  const servicesDurationSeconds = (performance.now() - servicesStartedAt) / 1_000;
  const liveEvents = shareSessionLiveEvents(
    resolvedServices.bus,
    input.workspaceId,
    input.sessionId,
  );
  // Until this subscribes, and if it cannot, the turn keeps the fast rate.
  void heartbeat.listen(liveEvents, input.attemptId).catch((error: unknown) => {
    resolvedServices.observability.warn("turn heartbeat has no live events", {
      sessionId: input.sessionId,
      ...safeErrorDiagnostic(error),
    });
  });
  heartbeat.checkWith(
    runningTurnChecks(resolvedServices.db, resolvedServices.observability),
    input,
  );
  const correlationId = turnExecutionTelemetryKey(
    input.workspaceId,
    input.sessionId,
    input.attemptId,
  );
  const span = resolvedServices.observability.startSpan(
    "worker.run_agent_segment",
    {
      "opengeni.trigger_kind": input.trigger.kind,
      correlationId,
    },
    {
      parent: null,
      ...(sampleSegmentDatabaseSpans(input.attemptId)
        ? { childSpanLimit: SEGMENT_DATABASE_CHILD_SPAN_LIMIT }
        : {}),
    },
  );
  try {
    return await withMcpTelemetry(resolvedServices.observability, correlationId, () =>
      withTraceContext(span, () => {
        try {
          recordTurnStartupPhase(resolvedServices.observability, {
            phase: "services_initialization",
            provider: "unresolved",
            backend: "unresolved",
            outcome: "completed",
            durationSeconds: servicesDurationSeconds,
          });
        } catch {
          // Service initialization telemetry never gates a claimed attempt.
        }
        try {
          resolvedServices.observability.info("worker execution started", { correlationId });
        } catch {
          // Correlation diagnostics never affect execution or admission.
        }
        // EU-only inference: model requests are refused until the claim
        // binds this context to the turn's settings.
        // Its reads of a few rows share transactions (see shared-reads.ts).
        return withInferenceResidency(null, () =>
          withSharedReads(() =>
            runAgentTurn(
              input,
              resolvedServices,
              span,
              servicesDurationSeconds * 1_000,
              heartbeat,
              liveEvents,
            ),
          ),
        );
      }),
    );
  } catch (error) {
    span.end({ error });
    throw error;
  } finally {
    span.end();
  }
}
