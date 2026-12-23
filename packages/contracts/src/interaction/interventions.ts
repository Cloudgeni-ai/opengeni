import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { BrowserObservation } from "./browser-sessions";
import { ComputerObservation } from "./computer-sessions";
import { boundedOpaqueId, opaqueGeneration } from "./primitives";

export const InteractionInterventionStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["open", "completed", "dismissed", "expired", "cancelled"]),
);

export type InteractionInterventionStatus = z.infer<typeof InteractionInterventionStatus>;

export const InteractionIntervention = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      accountId: primitives.uuid,
      workspaceId: primitives.uuid,
      resourceKind: z.enum(["browser_session", "computer_session"]),
      resourceId: primitives.uuid,
      targetId: boundedOpaqueId,
      controllerGeneration: opaqueGeneration,
      targetGeneration: opaqueGeneration,
      documentGeneration: opaqueGeneration.nullable(),
      kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
      reason: primitives.string.trim().min(1).max(2_048),
      status: InteractionInterventionStatus,
      authRunId: primitives.nullableUuid,
      originatingSessionId: primitives.uuid,
      originatingTurnId: primitives.nullableUuid,
      originatingAttemptId: primitives.nullableUuid,
      originatingToolOperationId: primitives.nullableUuid,
      responseActorSubjectId: z.string().min(1).max(1_024).nullable(),
      version: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      operationId: primitives.uuid,
      expiresAt: primitives.string.datetime({ offset: true }),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
    })
    .strict(),
);

export type InteractionIntervention = z.infer<typeof InteractionIntervention>;

export const InteractionInterventionListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ interventions: z.array(InteractionIntervention).max(10_000) }).strict(),
);

export type InteractionInterventionListResponse = z.infer<
  typeof InteractionInterventionListResponse
>;

export const CreateInteractionInterventionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      resourceKind: z.enum(["browser_session", "computer_session"]),
      resourceId: primitives.uuid,
      targetId: boundedOpaqueId,
      expectedControllerGeneration: opaqueGeneration,
      expectedTargetGeneration: opaqueGeneration,
      expectedDocumentGeneration: opaqueGeneration.nullable(),
      kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
      reason: primitives.string.trim().min(1).max(2_048),
      authRunId: primitives.optionalUuid,
      expiresInSeconds: z.number().int().min(30).max(86_400).default(900),
    })
    .strict(),
);

export type CreateInteractionInterventionRequest = z.infer<
  typeof CreateInteractionInterventionRequest
>;

export const ResolveInteractionInterventionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      expectedVersion: primitives.positiveInteger.max(Number.MAX_SAFE_INTEGER),
      outcome: z.enum(["completed", "dismissed"]),
    })
    .strict(),
);

export type ResolveInteractionInterventionRequest = z.infer<
  typeof ResolveInteractionInterventionRequest
>;

export const InteractionInterventionMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      intervention: InteractionIntervention,
      operationId: primitives.uuid,
      replayed: primitives.boolean,
    })
    .strict(),
);

export type InteractionInterventionMutationResponse = z.infer<
  typeof InteractionInterventionMutationResponse
>;

/** Canonical model/Codemode input for one typed browser/computer human wait. */
export const INTERACTION_REQUEST_HUMAN_MODEL_TOOL_NAME = "interaction__interaction_request_human";

/**
 * A request may name the generations its caller observed. Omitted ones are
 * read from the target as it is when the turn pauses (or from the auth run
 * it names), so an agent that never saw them can still hand a target over.
 */
export const RequestHumanInteractionToolInput = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("operation", [
    z.object({ operation: z.literal("wait"), interventionId: primitives.uuid }).strict(),
    z
      .object({
        operation: z.literal("request"),
        resourceKind: z.enum(["browser_session", "computer_session"]),
        resourceId: primitives.uuid,
        targetId: boundedOpaqueId,
        expectedControllerGeneration: opaqueGeneration.optional(),
        expectedTargetGeneration: opaqueGeneration.optional(),
        expectedDocumentGeneration: opaqueGeneration.nullable().optional(),
        kind: z.enum(["manual_login", "mfa", "external_action", "confirmation", "other"]),
        reason: primitives.string.trim().min(1).max(2_048),
        authRunId: primitives.optionalUuid,
        expiresInSeconds: z.number().int().min(30).max(86_400).default(900),
      })
      .strict(),
  ]),
);

export type RequestHumanInteractionToolInput = z.infer<typeof RequestHumanInteractionToolInput>;

export const RequestHumanInteractionToolOutput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      intervention: InteractionIntervention,
      observation: z.lazy(() => z.union([BrowserObservation, ComputerObservation])).nullable(),
      observationErrorCode: z.string().min(1).max(128).nullable(),
    })
    .strict(),
);

export type RequestHumanInteractionToolOutput = z.infer<typeof RequestHumanInteractionToolOutput>;
