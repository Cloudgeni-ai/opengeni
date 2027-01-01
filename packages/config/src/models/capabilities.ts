import { ReasoningEffort } from "@opengeni/contracts";
import { z } from "zod";
import type { ModelProviderApi } from "./provider-kinds";

export const CapabilitySupportV1 = z.enum(["supported", "unsupported", "unknown"]);

export type CapabilitySupportV1 = z.infer<typeof CapabilitySupportV1>;

export const CapabilityStateV1Schema = z
  .object({
    upstream: CapabilitySupportV1,
    runnable: z.boolean(),
  })
  .superRefine((state, ctx) => {
    if (state.upstream === "unsupported" && state.runnable) {
      ctx.addIssue({
        code: "custom",
        path: ["runnable"],
        message: "an upstream-unsupported capability cannot be runnable",
      });
    }
  });

export type CapabilityStateV1 = z.infer<typeof CapabilityStateV1Schema>;

const ModelModalityV1 = z.enum(["text", "image", "audio"]);

export const ModelLatencyModeV1 = z.enum(["standard", "priority", "fast", "ultrafast"]);

export const ModelCapabilitiesV1Schema = z
  .object({
    reasoning: CapabilityStateV1Schema.safeExtend({
      efforts: z.array(ReasoningEffort),
      defaultEffort: ReasoningEffort.nullable(),
      required: z.boolean(),
    }),
    functionCalling: CapabilityStateV1Schema,
    structuredOutput: CapabilityStateV1Schema,
    hostedTools: z.object({
      webSearch: CapabilityStateV1Schema,
      xSearch: CapabilityStateV1Schema,
      codeExecution: CapabilityStateV1Schema,
      imageGeneration: CapabilityStateV1Schema.default({
        upstream: "unknown",
        runnable: false,
      }),
    }),
    inputModalities: z.array(ModelModalityV1).min(1),
    /** Exact MIME types accepted as typed `input_file`; `text/*` is allowed. */
    inputFileMediaTypes: z.array(z.string()).default([]),
    outputModalities: z.array(ModelModalityV1).min(1),
    transports: z.object({
      sse: CapabilityStateV1Schema,
      responsesWebSocket: CapabilityStateV1Schema,
      realtimeAudio: CapabilityStateV1Schema,
    }),
    promptCaching: CapabilityStateV1Schema.safeExtend({
      mode: z.enum(["implicit", "automatic", "none"]),
    }).optional(),
    latencyModes: z
      .array(
        z.object({
          id: ModelLatencyModeV1,
          upstream: CapabilitySupportV1,
          runnable: z.boolean(),
          billingMultiplierBps: z.number().int().positive().optional(),
        }),
      )
      .min(1),
  })
  .superRefine((capabilities, ctx) => {
    const efforts = new Set(capabilities.reasoning.efforts);
    if (efforts.size !== capabilities.reasoning.efforts.length) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "efforts"],
        message: "reasoning efforts must be unique",
      });
    }
    if (
      capabilities.reasoning.defaultEffort !== null &&
      !efforts.has(capabilities.reasoning.defaultEffort)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "defaultEffort"],
        message: "the default reasoning effort must be one of the supported efforts",
      });
    }
    if (capabilities.reasoning.runnable && capabilities.reasoning.efforts.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["reasoning", "efforts"],
        message: "a runnable reasoning capability must declare at least one effort",
      });
    }
    for (const field of ["inputModalities", "outputModalities"] as const) {
      if (new Set(capabilities[field]).size !== capabilities[field].length) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} must be unique`,
        });
      }
    }
    const latencyIds = new Set<string>();
    for (const [index, mode] of capabilities.latencyModes.entries()) {
      if (latencyIds.has(mode.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["latencyModes", index, "id"],
          message: "latency mode ids must be unique",
        });
      }
      latencyIds.add(mode.id);
      if (mode.upstream === "unsupported" && mode.runnable) {
        ctx.addIssue({
          code: "custom",
          path: ["latencyModes", index, "runnable"],
          message: "an upstream-unsupported latency mode cannot be runnable",
        });
      }
    }
  });

export type ModelCapabilitiesV1 = z.infer<typeof ModelCapabilitiesV1Schema>;

export type ModelDeploymentV1 = {
  upstreamModelId: string;
  wireApi: ModelProviderApi;
};

export type ModelExecutionLimitsV1 = {
  contextWindowTokens: number | null;
  effectiveContextWindowTokens: number | null;
  autoCompactTokenLimit: number | null;
  toolOutputTruncationTokens: number | null;
};

export type CredentialSourceV1 =
  | {
      kind: "deployment";
      mechanism: "api_key" | "azure_ad_bearer" | "aws_iam" | "none";
    }
  | {
      kind: "connected_subscription";
      provider: "codex" | "xai" | "claude" | "antigravity" | "cursor";
    }
  | { kind: "workspace_connection"; mechanism: "api_key" }
  | { kind: "organization_connection"; mechanism: "api_key" };

export type BillingAttributionV1 = {
  upstreamPayer: "deployment" | "workspace" | "organization" | "connected_subscription";
  metering: "opengeni_credits" | "external";
};
