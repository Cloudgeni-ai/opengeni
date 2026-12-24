import { z } from "zod";
import {
  DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS,
  DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS,
} from "../defaults";
import { EnvBoolean } from "./env-values";

export const workerAndObservabilityFields = {
  turnWorkerConcurrencyMode: z.enum(["fixed", "resource-based"]).default("fixed"),
  turnWorkerMaxConcurrentTurns: z.coerce.number().int().positive().max(2_000).default(16),
  turnWorkerTargetCpuUsage: z.coerce.number().positive().max(1).default(0.8),
  turnWorkerTargetMemoryUsage: z.coerce.number().positive().max(0.8).default(0.75),
  // Admission and emergency recovery are deliberately separate control loops.
  // The Temporal tuner stops polling at the lower target; only genuine danger
  // may invoke the disruptive graceful-drain fallback.
  turnWorkerEmergencyMemoryUsage: z.coerce.number().min(0.85).max(0.95).default(0.9),
  turnWorkerMemoryGuardIntervalMs: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
  turnWorkerMemoryGuardSustainMs: z.coerce.number().int().min(5_000).max(300_000).default(30_000),
  // Graceful turn-worker shutdown (rolling deploy, scale-down, memory guard).
  // After the worker stops polling, in-flight turns may finish naturally for
  // the grace; the rest are cancelled with WORKER_SHUTDOWN (recoverable
  // checkpoint) and the SDK force-stops at the force time. Keep the force time
  // inside the pod's termination grace; the standalone process exits at most
  // ten seconds after it. The worker keeps at least a ten-second checkpoint
  // window between grace and force, shortening the grace when needed.
  turnWorkerShutdownGraceMs: z.coerce
    .number()
    .int()
    .min(0)
    .max(3_600_000)
    .default(DEFAULT_TURN_WORKER_SHUTDOWN_GRACE_MS),
  turnWorkerShutdownForceMs: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(3_600_000)
    .default(DEFAULT_TURN_WORKER_SHUTDOWN_FORCE_MS),
  observabilityStructuredLogs: EnvBoolean.default(false),
  observabilityMetricsEnabled: EnvBoolean.default(true),
  observabilityOtlpEndpoint: z.string().url().optional(),
  observabilityOtlpHeaders: z.string().default(""),
  /**
   * Continue a request's incoming W3C `traceparent` as the parent of the API's
   * request span. Off by default: the request span then starts its own trace
   * and links to the caller's context. Turn it on only when every caller that
   * can reach the API is trusted (behind an embedding backend or trusted edge).
   */
  observabilityTrustIncomingTraceContext: EnvBoolean.default(false),
  observabilityDiagnosticsEndpoint: z.string().url().optional(),
  observabilityDiagnosticsHeaders: z.string().default(""),
};
