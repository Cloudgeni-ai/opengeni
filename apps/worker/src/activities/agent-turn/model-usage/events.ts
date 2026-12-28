import {
  type PromptCacheObservation,
  type PromptCacheRequestFingerprint,
  type SessionEvent,
  parsePromptCacheObservation,
} from "@opengeni/contracts";
import type {
  AppendEventInput,
  CanonicalTurnStartupMilestoneReceipt,
  SessionEventMutation,
  SessionEventProjection,
} from "@opengeni/db";
import type { ModelResponseUsage } from "@opengeni/runtime";
import type { TurnActivityServices as ActivityServices } from "../../types";

export type TurnEventPublisher = (
  events: Array<Omit<AppendEventInput, "producerId" | "producerSeq" | "turnId">>,
  immediate?: boolean,
  mutate?: SessionEventMutation<"event">,
  project?: SessionEventProjection,
) => Promise<{
  events: SessionEvent[];
  accepted: boolean;
  canonicalStartupMilestones: CanonicalTurnStartupMilestoneReceipt[];
}>;

/** Issues progress receipts in order without waiting for them (turn-event-lane.ts). */
export type TurnBackgroundEventPublisher = (
  events: Parameters<TurnEventPublisher>[0],
  options?: {
    measureDelivery?: <T>(work: () => Promise<T>) => Promise<T>;
    /** Only shows startup progress: it may wait a moment to share an append. */
    startupReceipt?: boolean;
  },
) => void;

/** A startup progress receipt nothing reads back before the first model
 * request. Uses the background lane when the attempt wired one; otherwise it
 * is an ordinary awaited append. */
export async function publishStartupProgress(
  eventing: {
    publish: TurnEventPublisher | null;
    publishInBackground: TurnBackgroundEventPublisher | null;
  },
  events: Parameters<TurnEventPublisher>[0],
): Promise<void> {
  if (eventing.publishInBackground) {
    const observedAt = new Date();
    eventing.publishInBackground(
      events.map((event) => ({ ...event, occurredAt: event.occurredAt ?? observedAt })),
      { startupReceipt: true },
    );
    return;
  }
  await eventing.publish!(events);
}

/**
 * Model request phases that only describe a stream already under way: headers,
 * the first byte or event, and progress. Nothing reads them back while the
 * request runs, and the provider is already answering, so the dispatch custody
 * they could witness is held by the awaited "started" audit before it. The
 * terminal phase stays awaited: it resets provider recovery and, through the
 * lane, still commits after every receipt issued before it.
 */
const STREAMING_MODEL_REQUEST_PHASES: ReadonlySet<string> = new Set([
  "headers",
  "first_byte",
  "first_event",
  "progress",
]);

/** Publish one model request audit. A streaming phase goes out in the
 * background, stamped with the moment it was observed, so the provider's bytes
 * never wait on a database round trip; every other phase is awaited. */
export async function publishModelRequestAudit(
  eventing: {
    publish: TurnEventPublisher | null;
    publishInBackground: TurnBackgroundEventPublisher | null;
  },
  phase: string,
  events: Parameters<TurnEventPublisher>[0],
): Promise<void> {
  if (STREAMING_MODEL_REQUEST_PHASES.has(phase) && eventing.publishInBackground) {
    const observedAt = new Date();
    eventing.publishInBackground(
      events.map((event) => ({ ...event, occurredAt: event.occurredAt ?? observedAt })),
    );
    return;
  }
  await eventing.publish!(events);
}

/**
 * Log a model request that ended without a response (failed or timed out),
 * with what the stream sent before it stopped. It carries the attempt's hashed
 * `correlationId` (the key every other worker line for the attempt logs), never
 * raw session, turn or attempt IDs, which stay out of public logs. Best effort:
 * never throws.
 */
export function logIncompleteModelRequest(
  observability: Pick<ActivityServices["observability"], "warn">,
  input: {
    correlationId: string;
    provider: string;
    model?: string | undefined;
    transportAttempt: number;
    outcome: "failed" | "timed_out";
    durationMs: number;
    timeoutClass?: string | undefined;
    transport?: string | undefined;
    stream?:
      | {
          events: number;
          progressEvents?: number | undefined;
          lastEventType?: string | undefined;
          msSinceProgress?: number | undefined;
        }
      | undefined;
  },
): void {
  try {
    observability.warn("model request did not complete", {
      correlationId: input.correlationId,
      provider: input.provider,
      ...(input.model ? { model: input.model } : {}),
      attempt: input.transportAttempt,
      outcome: input.outcome,
      durationMs: Math.round(input.durationMs),
      ...(input.timeoutClass ? { timeoutClass: input.timeoutClass } : {}),
      ...(input.transport ? { transport: input.transport } : {}),
      ...(input.stream
        ? {
            streamEvents: input.stream.events,
            ...(input.stream.progressEvents !== undefined
              ? { streamProgressEvents: input.stream.progressEvents }
              : {}),
            ...(input.stream.lastEventType
              ? { lastStreamEventType: input.stream.lastEventType }
              : {}),
            ...(input.stream.msSinceProgress !== undefined
              ? { msSinceProgress: input.stream.msSinceProgress }
              : {}),
          }
        : {}),
    });
  } catch {
    // Logging never affects the request or the turn.
  }
}

export type CompactionModelUsageEventState = {
  usageCount: number;
  claimedSourceKeys: Set<string>;
};

/**
 * Why the worker made a model call. The durable `agent.model.usage` payload
 * records it so a reader can tell the turn's own inference (`main`, including
 * the aggregate billing fallback) from the auxiliary context summarizer and
 * session-title calls. Only the worker sets it, at the call site; it changes no
 * source key, billing, credit, idempotency or metric label.
 */
export type ModelCallPurpose = "main" | "compaction" | "session-title";

/**
 * What the call itself reported plus the wire fingerprint of its request and
 * the deployment that built it, so a prompt a release changed is told apart
 * from one a session changed.
 */
export async function promptCacheObservation(
  usage: ModelResponseUsage | null,
  request: Promise<PromptCacheRequestFingerprint | null> | null,
  release: string | null | undefined,
): Promise<PromptCacheObservation | null> {
  const fingerprint = request ? await request.catch(() => null) : null;
  return parsePromptCacheObservation({
    ...(usage?.thinkingBlocksDropped ? { thinkingBlocksDropped: usage.thinkingBlocksDropped } : {}),
    ...(fingerprint ? { request: fingerprint, ...(release ? { release } : {}) } : {}),
  });
}
