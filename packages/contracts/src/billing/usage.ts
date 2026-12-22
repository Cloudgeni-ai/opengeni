import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { StatelessModelUsage } from "../model-inference";

export const UsageEventType = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "agent_run.created",
    "agent_run.completed",
    "model.tokens",
    "model.cost",
    "model.provider_cost",
    "model.estimated_provider_cost",
    "file.uploaded",
    "file.deleted",
    "document.indexed",
    "scheduled_task.fired",
    "knowledge_source_sync.fired",
    "knowledge_source_sync.completed",
    "knowledge_source_sync.items",
    "knowledge_source_sync.bytes",
    "api_key.request",
    // --- sandbox warm-time metering (P2.1) ---
    // Wall-clock seconds a box was warm — the billable warm-time meter. Accrued on
    // the two stateless ticks (turn heartbeat + reaper sweep), idempotent on
    // (sandbox_group_id, lease_epoch, tick) so a shared box (N sessions) is metered
    // EXACTLY ONCE per tick (N sessions != N x bill). Orthogonal to model.tokens /
    // model.cost (model API cost vs provider compute cost — both real, no overlap).
    "sandbox.warm_seconds",
    // usd_micros: warm-seconds x the per-provider per-second warm rate.
    "sandbox.warm_cost",
  ]),
);

export type UsageEventType = z.infer<typeof UsageEventType>;

export const UsageEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    accountId: primitives.uuid,
    subjectId: primitives.nullableString,
    eventType: UsageEventType,
    quantity: z.number(),
    unit: primitives.string,
    sourceResourceType: primitives.nullableString,
    sourceResourceId: primitives.nullableString,
    idempotencyKey: primitives.string,
    occurredAt: primitives.string,
    recordedAt: primitives.string,
    exportedToBillingAt: primitives.nullableString,
    billingProviderEventId: primitives.nullableString,
    /** Caller attribution only; does not select the payer or workspace. */
    tenantLabel: z.string().optional(),
    /** Only on a stateless, internal or speech-to-text model.cost marker, never on token-cap events. */
    modelCall: StatelessModelUsage.optional(),
  }),
);

export type UsageEvent = z.infer<typeof UsageEvent>;
