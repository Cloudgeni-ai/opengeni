import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ComputerActionCommand, ComputerActionReceipt } from "./computer-actions";
import { ComputerObservation } from "./computer-sessions";
import { INTERACTION_PROTOCOL_VERSION } from "./constants";
import { InteractionError } from "./errors";
import { InteractionActor, InteractionOperationState, opaqueGeneration } from "./primitives";
import { InteractionSecretValues } from "./secret-values";

/** Native desktop calls share ComputerSession authority and its operation journal.
 * CUA owns argument schemas; session/lifecycle authority never comes from callers. */
export const ComputerNativeCallRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      operationId: primitives.uuid,
      tool: primitives.string.regex(/^[a-z_]+$/).max(80),
      arguments: z.record(primitives.string, z.unknown()),
    })
    .strict(),
);

export type ComputerNativeCallRequest = z.infer<typeof ComputerNativeCallRequest>;

export const ComputerNativeCommand = /* @__PURE__ */ defineSchema(() =>
  ComputerNativeCallRequest.extend({
    protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
    computerSessionId: primitives.uuid,
    controllerGeneration: opaqueGeneration,
    targetId: z.null(),
    actor: InteractionActor,
    /** Controller-private; see BrowserActionCommand.secretValues. */
    secretValues: InteractionSecretValues.optional(),
  }).strict(),
);

export type ComputerNativeCommand = z.infer<typeof ComputerNativeCommand>;

export const ComputerNativeResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      target: z.null(),
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      tool: primitives.string,
      // Original MCP content, including partial/refusal evidence and images.
      result: z
        .object({
          content: z.array(z.record(primitives.string, z.unknown())),
          structuredContent: z.unknown().optional(),
          isError: primitives.optionalBoolean,
        })
        .passthrough(),
      outcome: z.enum(["completed", "failed", "outcome_unknown"]),
      error: InteractionError.nullable(),
    })
    .strict(),
);

export type ComputerNativeResult = z.infer<typeof ComputerNativeResult>;

export const ComputerNativeReceipt = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      protocolVersion: z.literal(INTERACTION_PROTOCOL_VERSION),
      operationId: primitives.uuid,
      computerSessionId: primitives.uuid,
      controllerGeneration: opaqueGeneration,
      targetId: z.null(),
      state: InteractionOperationState,
      dispatchedAt: primitives.string.datetime({ offset: true }).nullable(),
      settledAt: primitives.string.datetime({ offset: true }).nullable(),
      observation: ComputerNativeResult.nullable(),
      error: InteractionError.nullable(),
    })
    .strict(),
);

export type ComputerNativeReceipt = z.infer<typeof ComputerNativeReceipt>;

export const ComputerOperationCommand = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeCommand, ComputerActionCommand]),
);

export type ComputerOperationCommand = z.infer<typeof ComputerOperationCommand>;

export const ComputerOperationReceipt = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeReceipt, ComputerActionReceipt]),
);

export type ComputerOperationReceipt = z.infer<typeof ComputerOperationReceipt>;

export const ComputerOperationObservation = /* @__PURE__ */ defineSchema(() =>
  z.union([ComputerNativeResult, ComputerObservation]),
);

export type ComputerOperationObservation = z.infer<typeof ComputerOperationObservation>;
