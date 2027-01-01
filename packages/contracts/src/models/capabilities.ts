import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ReasoningEffort } from "../reasoning-effort";

/**
 * Keep this server-facing schema graph eager when imported while allowing
 * browser bundlers to discard it when contracts is used only for unrelated
 * helpers. Keep each call site annotated as pure; the factory argument itself
 * is side-effect-free until invoked.
 */
export function defineModelContractSchema<Schema>(factory: () => Schema): Schema {
  return factory();
}

export const ModelCapabilitySupportV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["supported", "unsupported", "unknown"]),
);

export type ModelCapabilitySupportV1 = z.infer<typeof ModelCapabilitySupportV1>;

export const ModelCapabilityStateV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    upstream: ModelCapabilitySupportV1,
    runnable: primitives.boolean,
  }),
);

export type ModelCapabilityStateV1 = z.infer<typeof ModelCapabilityStateV1>;

export const ModelCapabilitiesV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.object({
    reasoning: ModelCapabilityStateV1.extend({
      efforts: z.array(ReasoningEffort),
      defaultEffort: ReasoningEffort.nullable(),
      required: primitives.boolean,
    }),
    functionCalling: ModelCapabilityStateV1,
    structuredOutput: ModelCapabilityStateV1,
    hostedTools: z.object({
      webSearch: ModelCapabilityStateV1,
      xSearch: ModelCapabilityStateV1,
      codeExecution: ModelCapabilityStateV1,
    }),
    inputModalities: z.array(z.enum(["text", "image", "audio"])),
    inputFileMediaTypes: z.array(primitives.string).optional(),
    outputModalities: z.array(z.enum(["text", "image", "audio"])),
    transports: z.object({
      sse: ModelCapabilityStateV1,
      responsesWebSocket: ModelCapabilityStateV1,
      realtimeAudio: ModelCapabilityStateV1,
    }),
    promptCaching: ModelCapabilityStateV1.extend({
      mode: z.enum(["implicit", "automatic", "none"]),
    }).optional(),
    latencyModes: z.array(
      z.object({
        id: z.enum(["standard", "priority", "fast", "ultrafast"]),
        upstream: ModelCapabilitySupportV1,
        runnable: primitives.boolean,
        billingMultiplierBps: z.number().int().positive().optional(),
      }),
    ),
  }),
);

export type ModelCapabilitiesV1 = z.infer<typeof ModelCapabilitiesV1>;

export const ModelCredentialSourceV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.union([
    z
      .object({
        kind: z.literal("deployment"),
        mechanism: z.enum(["api_key", "azure_ad_bearer", "aws_iam"]),
      })
      .strict(),
    z
      .object({
        kind: z.literal("connected_subscription"),
        provider: z.enum(["codex", "xai", "claude", "antigravity", "cursor"]),
      })
      .strict(),
    z
      .object({
        kind: z.literal("workspace_connection"),
        mechanism: z.literal("api_key"),
      })
      .strict(),
    z
      .object({
        kind: z.literal("organization_connection"),
        mechanism: z.literal("api_key"),
      })
      .strict(),
  ]),
);

export type ModelCredentialSourceV1 = z.infer<typeof ModelCredentialSourceV1>;

export const TurnExecutionCredentialSourceV1 = /* @__PURE__ */ defineSchema(() =>
  z.union([
    ModelCredentialSourceV1,
    z
      .object({
        kind: z.literal("deployment"),
        mechanism: z.literal("none"),
      })
      .strict(),
  ]),
);

export const ModelBillingAttributionV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z
    .object({
      upstreamPayer: z.enum(["deployment", "workspace", "organization", "connected_subscription"]),
      metering: z.enum(["opengeni_credits", "external"]),
    })
    .strict(),
);

export type ModelBillingAttributionV1 = z.infer<typeof ModelBillingAttributionV1>;

export const ModelCostClassV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["free", "credits", "subscription", "workspace", "organization"]),
);

export type ModelCostClassV1 = z.infer<typeof ModelCostClassV1>;
