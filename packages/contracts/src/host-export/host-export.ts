import { z } from "zod";
import * as primitives from "../primitives";
import { TurnInitiator, TurnInitiatorContext } from "../access/principals";
import { UsageEvent } from "../billing/usage";
import { defineSchema } from "../define-schema";
import { AnalyticsModelProvider, SessionTurnSurface, ToolFamily } from "../product-analytics";
import { PRODUCT_LIFECYCLE_SUBJECT_ID_PATTERN } from "../product-lifecycle-facts";
import { SessionEvent } from "../sessions/events";
import { SessionTurnSource } from "../sessions/lifecycle";

// --- Durable host export ------------------------------------------------------

/** Wire revision for the durable host event/usage export stream. */
export const OPENGENI_HOST_EXPORT_SCHEMA_REVISION = "2026-07-host-export-v1" as const;

/**
 * Decimal string rather than a JavaScript number: export cursors are PostgreSQL
 * bigint values and must remain exact beyond Number.MAX_SAFE_INTEGER.
 */
export const HostExportCursor = /* @__PURE__ */ defineSchema(() =>
  primitives.string.regex(/^(0|[1-9][0-9]*)$/),
);

export type HostExportCursor = z.infer<typeof HostExportCursor>;

export const HostExportConsumerId = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
);

export type HostExportConsumerId = z.infer<typeof HostExportConsumerId>;

export const HostExportInitiator = /* @__PURE__ */ defineSchema(() =>
  TurnInitiator.extend({
    subjectId: z.string().min(1).max(1024),
    label: z.string().min(1).max(256).optional(),
  }),
);

export type HostExportInitiator = z.infer<typeof HostExportInitiator>;

export const HostExportInitiatorContext = /* @__PURE__ */ defineSchema(() =>
  TurnInitiatorContext.refine(
    (value) => {
      try {
        return new TextEncoder().encode(JSON.stringify(value)).byteLength <= 4096;
      } catch {
        return false;
      }
    },
    { message: "Host export initiator context exceeds 4096 UTF-8 bytes" },
  ),
);

export type HostExportInitiatorContext = z.infer<typeof HostExportInitiatorContext>;

const HostExportAttribution = {
  initiator: HostExportInitiator.nullable(),
  initiatorContext: HostExportInitiatorContext,
  origin: SessionTurnSource.nullable(),
  /**
   * Product surface of the attributed turn (see `SessionTurnSurface`). Null
   * for facts without a turn and for turns captured before surfaces existed.
   * Optional so an older writer's batch still parses during a rolling upgrade.
   */
  surface: SessionTurnSurface.nullable().optional(),
  /** Model provider family of the attributed turn's accepted execution policy. */
  modelProvider: AnalyticsModelProvider.nullable().optional(),
} as const;

/**
 * Host streams are deliberately forward-tolerant across rolling upgrades.
 * Opengeni's application contract enumerates the event types known to this
 * build, while the durable export may be read by an older host consumer after
 * a newer writer has committed a bounded type. The database remains the
 * authority for the byte bounds on these persisted strings.
 */
export const HostSessionEvent = /* @__PURE__ */ defineSchema(() =>
  SessionEvent.extend({
    type: z.string().min(1).max(256),
    clientEventId: z.string().max(1024).nullable().optional(),
    turnAssociation: z.string().min(1).max(64).nullable().optional(),
    duplicateReason: z.string().max(4096).nullable().optional(),
  }),
);

export type HostSessionEvent = z.infer<typeof HostSessionEvent>;

/** Export-bounded usage fact; custom bounded metric names remain supported. */
export const HostUsageEvent = /* @__PURE__ */ defineSchema(() =>
  UsageEvent.extend({
    subjectId: z.string().max(1024).nullable(),
    eventType: z.string().min(1).max(256),
    unit: z.string().min(1).max(128),
    sourceResourceType: z.string().max(256).nullable(),
    sourceResourceId: z.string().max(2048).nullable(),
    idempotencyKey: z.string().min(1).max(2048),
    billingProviderEventId: z.string().max(2048).nullable(),
  }),
);

export type HostUsageEvent = z.infer<typeof HostUsageEvent>;

/**
 * One immutable, bounded session-event snapshot from the transactional host
 * outbox. Cross-session cursor order is stable but deliberately non-causal;
 * within a session, `event.sequence` remains authoritative and monotonic.
 */
export const HostEventExport = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    cursor: HostExportCursor,
    idempotencyKey: z.string().min(1).max(2048),
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    /**
     * Immutable root of event.sessionId's session lineage at capture time. Null
     * only for an unresolved pre-lineage/legacy export row.
     */
    rootSessionId: primitives.nullableUuid,
    ...HostExportAttribution,
    /**
     * Content-free family of an `agent.toolCall.created` event's tool (see
     * `ToolFamily`). Null for every other event type and for older rows.
     */
    toolFamily: ToolFamily.nullable().optional(),
    event: HostSessionEvent,
  }),
);

export type HostEventExport = z.infer<typeof HostEventExport>;

/** One exact, idempotency-keyed usage fact from the same ordered outbox. */
export const HostUsageExport = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    cursor: HostExportCursor,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.nullableUuid,
    /** Null when sessionId is null or an unresolved pre-lineage legacy row. */
    rootSessionId: primitives.nullableUuid,
    turnId: primitives.nullableUuid,
    turnAttemptId: primitives.nullableUuid,
    ...HostExportAttribution,
    usage: HostUsageEvent,
  }),
);

export type HostUsageExport = z.infer<typeof HostUsageExport>;

export const HostEventExportBatch = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    consumerId: HostExportConsumerId,
    leaseToken: primitives.uuid,
    checkpoint: HostExportCursor,
    throughCursor: HostExportCursor,
    events: z.array(HostEventExport).min(1).max(256),
  }),
);

export type HostEventExportBatch = z.infer<typeof HostEventExportBatch>;

export const HostUsageExportBatch = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    consumerId: HostExportConsumerId,
    leaseToken: primitives.uuid,
    checkpoint: HostExportCursor,
    throughCursor: HostExportCursor,
    events: z.array(HostUsageExport).min(1).max(256),
  }),
);

export type HostUsageExportBatch = z.infer<typeof HostUsageExportBatch>;

/**
 * One content-free per-person lifecycle fact (`lifecycle_fact` export kind).
 * `accountId` is null for facts that belong to a person rather than an
 * organization (sign-up, email verification, sign-in); `workspaceId` is set
 * only for workspace-scoped setup facts. `subjectId` is present only for opaque
 * managed-user and API-key subjects. Type and attribute are bounded tokens so an
 * older consumer can carry a newer writer's fact during a rolling upgrade; the
 * known values are `PRODUCT_LIFECYCLE_FACT_ATTRIBUTES`.
 */
export const HostLifecycleFact = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    type: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z_]*\.[a-z][a-z_]*$/),
    attribute: z
      .string()
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/)
      .nullable(),
    subjectKind: z
      .string()
      .max(32)
      .regex(/^[a-z][a-z_]*$/),
    subjectId: primitives.string.regex(PRODUCT_LIFECYCLE_SUBJECT_ID_PATTERN).nullable(),
    occurredAt: primitives.string,
  }),
);

export type HostLifecycleFact = z.infer<typeof HostLifecycleFact>;

export const HostLifecycleFactExport = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    cursor: HostExportCursor,
    idempotencyKey: z.string().min(1).max(2048),
    accountId: primitives.nullableUuid,
    workspaceId: primitives.nullableUuid,
    fact: HostLifecycleFact,
  }),
);

export type HostLifecycleFactExport = z.infer<typeof HostLifecycleFactExport>;

export const HostLifecycleFactExportBatch = /* @__PURE__ */ defineSchema(() =>
  z.object({
    schemaRevision: z.literal(OPENGENI_HOST_EXPORT_SCHEMA_REVISION),
    consumerId: HostExportConsumerId,
    leaseToken: primitives.uuid,
    checkpoint: HostExportCursor,
    throughCursor: HostExportCursor,
    events: z.array(HostLifecycleFactExport).min(1).max(256),
  }),
);

export type HostLifecycleFactExportBatch = z.infer<typeof HostLifecycleFactExportBatch>;

/**
 * Optional embedded-host sinks. Delivery is at least once: the same batch may
 * be repeated after a process dies between sink success and checkpoint commit,
 * so sinks must deduplicate by event/usage/fact idempotency key.
 */
export type HostEventSink = {
  consumerId: HostExportConsumerId;
  deliverEvents: (batch: HostEventExportBatch) => Promise<void>;
};

export type HostUsageSink = {
  consumerId: HostExportConsumerId;
  deliverUsage: (batch: HostUsageExportBatch) => Promise<void>;
};

export type HostLifecycleFactSink = {
  consumerId: HostExportConsumerId;
  deliverLifecycleFacts: (batch: HostLifecycleFactExportBatch) => Promise<void>;
};
