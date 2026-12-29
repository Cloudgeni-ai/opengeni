import {
  type SessionTurnSource,
  StatelessModelUsage,
  type TurnInitiator,
  type TurnInitiatorContext,
  type UsageEvent,
} from "@opengeni/contracts";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import * as schema from "../schema";
import { type Database, rlsContextForWorkspace, withRlsContext } from "../database";
import { usageInitiatorColumns } from "../turn-initiator";
import { VOICE_TRANSCRIPTION_SOURCE_TYPE } from "../voice-transcription-settlement";

/** The residency claim a side-feature usage event records (never evidence). */
export type UsageEventProcessingResidency = {
  geography: string;
  deploymentType: string;
  regions: readonly string[];
};

export async function recordUsageEvent(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId?: string | null;
    eventType: string;
    quantity: number;
    unit: string;
    sourceResourceType?: string | null;
    sourceResourceId?: string | null;
    sessionId?: string | null;
    turnId?: string | null;
    turnAttemptId?: string | null;
    initiator?: TurnInitiator | null;
    initiatorContext?: TurnInitiatorContext;
    origin?: SessionTurnSource | null;
    idempotencyKey: string;
    /**
     * For events keyed by a model response: when a later attempt of the same
     * turn records the key again (a provider can repeat a response id), keep
     * the first event, with the attempt that recorded it. The session, turn,
     * initiator and origin must still match.
     */
    keepFirstAttempt?: boolean;
    occurredAt?: Date;
    /**
     * Where a model-backed side feature processed the call: its route's
     * residency claim (never evidence). See docs/eu-only-inference.md.
     */
    processingResidency?: UsageEventProcessingResidency | null;
  },
): Promise<UsageEvent> {
  if (input.turnId && !input.sessionId) {
    throw new Error("recordUsageEvent: turnId requires sessionId");
  }
  if (input.turnAttemptId && !input.turnId) {
    throw new Error("recordUsageEvent: turnAttemptId requires turnId");
  }
  if (input.initiatorContext && !input.initiator) {
    throw new Error("recordUsageEvent: initiatorContext requires initiator");
  }
  const attribution = input.initiator
    ? usageInitiatorColumns({
        initiator: input.initiator,
        context: input.initiatorContext ?? {},
      })
    : {
        initiatorKind: null,
        initiatorSubjectId: null,
        initiatorContext: {},
      };
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.usageEvents)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId ?? null,
          eventType: input.eventType,
          quantity: input.quantity,
          unit: input.unit,
          sourceResourceType: input.sourceResourceType ?? null,
          sourceResourceId: input.sourceResourceId ?? null,
          sessionId: input.sessionId ?? null,
          turnId: input.turnId ?? null,
          turnAttemptId: input.turnAttemptId ?? null,
          ...attribution,
          origin: input.origin ?? null,
          idempotencyKey: input.idempotencyKey,
          occurredAt: input.occurredAt ?? new Date(),
          ...(input.processingResidency
            ? {
                processingResidency: {
                  geography: input.processingResidency.geography,
                  deploymentType: input.processingResidency.deploymentType,
                  regions: [...input.processingResidency.regions],
                },
              }
            : {}),
        })
        .onConflictDoUpdate({
          target: schema.usageEvents.idempotencyKey,
          set: {
            sessionId: sql`coalesce(${schema.usageEvents.sessionId}, excluded.session_id)`,
            turnId: sql`coalesce(${schema.usageEvents.turnId}, excluded.turn_id)`,
            turnAttemptId: sql`coalesce(${schema.usageEvents.turnAttemptId}, excluded.turn_attempt_id)`,
            initiatorKind: sql`coalesce(${schema.usageEvents.initiatorKind}, excluded.initiator_kind)`,
            initiatorSubjectId: sql`coalesce(${schema.usageEvents.initiatorSubjectId}, excluded.initiator_subject_id)`,
            initiatorContext: sql`case
              when ${schema.usageEvents.initiatorKind} is null then excluded.initiator_context
              else ${schema.usageEvents.initiatorContext}
            end`,
            origin: sql`coalesce(${schema.usageEvents.origin}, excluded.origin)`,
          },
        })
        .returning();
      if (row) {
        const expectedContext = [
          ["sessionId", input.sessionId, row.sessionId],
          ["turnId", input.turnId, row.turnId],
          ["turnAttemptId", input.keepFirstAttempt ? null : input.turnAttemptId, row.turnAttemptId],
        ] as const;
        for (const [field, expected, actual] of expectedContext) {
          if (expected && actual !== expected) {
            throw new Error(`recordUsageEvent: idempotency key resolved to a different ${field}`);
          }
        }
        if (
          input.initiator &&
          (row.initiatorKind !== input.initiator.kind ||
            row.initiatorSubjectId !== input.initiator.subjectId)
        ) {
          throw new Error("recordUsageEvent: idempotency key resolved to a different initiator");
        }
        if (input.origin && row.origin !== input.origin) {
          throw new Error("recordUsageEvent: idempotency key resolved to a different origin");
        }
        return mapUsageEvent(row);
      }
      throw new Error("Failed to record usage event");
    },
  );
}

export async function listUsageEvents(
  db: Database,
  input: {
    accountId: string;
    workspaceId?: string;
    limit?: number;
  },
): Promise<UsageEvent[]> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId ?? null },
    async (scopedDb) => {
      const rows = await scopedDb
        .select()
        .from(schema.usageEvents)
        .where(
          input.workspaceId
            ? and(
                eq(schema.usageEvents.accountId, input.accountId),
                eq(schema.usageEvents.workspaceId, input.workspaceId),
              )
            : eq(schema.usageEvents.accountId, input.accountId),
        )
        .orderBy(desc(schema.usageEvents.occurredAt), desc(schema.usageEvents.recordedAt))
        .limit(input.limit ?? 100);
      return rows.map(mapUsageEvent);
    },
  );
}

export async function sumUsageQuantity(
  db: Database,
  input: {
    accountId?: string;
    workspaceId?: string;
    eventType: string;
    since?: Date;
  },
): Promise<number> {
  const context = input.workspaceId
    ? await rlsContextForWorkspace(db, input.workspaceId)
    : input.accountId
      ? { accountId: input.accountId, workspaceId: null }
      : null;
  if (!context) {
    throw new Error("Usage quantity queries require accountId or workspaceId");
  }
  return await withRlsContext(db, context, async (scopedDb) => {
    const clauses = [
      eq(schema.usageEvents.eventType, input.eventType),
      ...(input.accountId ? [eq(schema.usageEvents.accountId, input.accountId)] : []),
      ...(input.workspaceId ? [eq(schema.usageEvents.workspaceId, input.workspaceId)] : []),
      ...(input.since ? [gt(schema.usageEvents.occurredAt, input.since)] : []),
    ];
    const [{ total } = { total: 0 }] = await scopedDb
      .select({
        total: sql<number>`coalesce(sum(${schema.usageEvents.quantity}), 0)`,
      })
      .from(schema.usageEvents)
      .where(and(...clauses));
    return Number(total);
  });
}

function mapUsageEvent(row: typeof schema.usageEvents.$inferSelect): UsageEvent {
  // Project only the settlement snapshot. Never return arbitrary caller
  // context, decision-provider metadata or a second copy on a cap event.
  const snapshot = row.initiatorContext?.statelessUsage;
  // A stateless model call, or a speech-to-text call (its receipt, charged
  // or not, is written only by the server).
  const source =
    (row.sourceResourceType === "model_response" &&
      row.sourceResourceId?.startsWith("model_call:")) ||
    (row.sourceResourceType === VOICE_TRANSCRIPTION_SOURCE_TYPE &&
      typeof snapshot === "object" &&
      snapshot !== null &&
      (snapshot as { kind?: unknown }).kind === "transcription");
  const modelCall =
    row.eventType === "model.cost" &&
    source &&
    !row.sessionId &&
    snapshot &&
    typeof snapshot === "object"
      ? StatelessModelUsage.safeParse({ ...snapshot, model: row.initiatorContext.model })
      : null;
  return {
    ...(modelCall?.success ? { modelCall: modelCall.data } : {}),
    ...(typeof row.initiatorContext?.tenantLabel === "string"
      ? { tenantLabel: row.initiatorContext.tenantLabel }
      : {}),
    id: row.id,
    workspaceId: row.workspaceId,
    accountId: row.accountId,
    subjectId: row.subjectId,
    eventType: row.eventType as UsageEvent["eventType"],
    quantity: row.quantity,
    unit: row.unit,
    sourceResourceType: row.sourceResourceType,
    sourceResourceId: row.sourceResourceId,
    idempotencyKey: row.idempotencyKey,
    occurredAt: row.occurredAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    exportedToBillingAt: row.exportedToBillingAt ? row.exportedToBillingAt.toISOString() : null,
    billingProviderEventId: row.billingProviderEventId,
  };
}
