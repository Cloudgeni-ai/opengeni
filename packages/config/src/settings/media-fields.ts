import { z } from "zod";
import { EnvBoolean, EnvRetainedImageWorkspaceQuotaOverrides } from "./env-values";

export const mediaFields = {
  openaiProvider: z.enum(["openai", "azure"]).default("openai"),
  openaiApiKey: z.string().optional(),
  openaiBaseUrl: z.string().optional(),
  openaiModel: z.string().default("gpt-6.3-astra"),
  openaiAllowedModels: z
    .string()
    .default("gpt-6.3-astra,gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna"),
  // Opengeni-managed Vercel AI Gateway. When configured, the two reviewed
  // Gateway models below are added to the managed-credit catalog. Workspace
  // Gateway keys use the encrypted connection broker and never this secret.
  vercelAiGatewayApiKey: z.string().optional(),
  /** Image adapter route; native hosted providers ignore this model. */
  imageGenerationModel: z.string().trim().min(1).max(256).default("openai/gpt-image-2.6-sunburst"),
  // Offer image generation on Opengeni credits through the deployment's
  // Gateway key when no turn-native, subscription or workspace route applies.
  // On by default once the Gateway key and a price exist; false turns it off.
  imageGenerationOpengeniCreditsEnabled: EnvBoolean.default(true),
  // Opengeni's customer price for one credit-funded generated image. Unset uses
  // the reviewed price of `imageGenerationModel`; a model without one is never
  // offered on Opengeni credits. The operation freezes the price before dispatch.
  imageGenerationCreditMicrosPerImage: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .optional(),
  /** Durable video generation uses the workspace-owned Gateway credential. */
  videoGenerationPollIntervalMs: z.coerce.number().int().min(1_000).max(60_000).default(5_000),
  videoGenerationRecoveryDeadlineMs: z.coerce
    .number()
    .int()
    .min(60_000)
    .max(24 * 60 * 60_000)
    .default(2 * 60 * 60_000),
  videoGenerationReferenceUrlTtlSeconds: z.coerce
    .number()
    .int()
    .min(300)
    .max(6 * 60 * 60)
    .default(60 * 60),
  videoGenerationMaxConcurrentPerWorkspace: z.coerce.number().int().min(1).max(16).default(2),
  videoGenerationWorkspaceQuotaBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(20 * 1024 * 1024 * 1024),
  // Bytes of retained session images (screenshots, viewed images) a workspace
  // keeps. When a new image does not fit, the workspace's oldest images are
  // evicted to make room; a new image is only refused when it is larger than
  // the whole limit. The overrides map a workspace id to its own limit.
  retainedImageWorkspaceQuotaBytes: z.coerce
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .default(5 * 1024 * 1024 * 1024),
  retainedImageWorkspaceQuotaOverrides: EnvRetainedImageWorkspaceQuotaOverrides,
  videoGenerationTempDirectory: z.string().trim().min(1).max(1_024).default("/tmp/opengeni-video"),
  videoGenerationFfprobePath: z.string().trim().min(1).max(1_024).default("ffprobe"),
  // Opengeni's customer price, not a claim about the provider's delayed cost report.
  // The durable operation freezes the exact resulting price before provider submit.
  videoGenerationCredit480pMicrosPerSecond: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .default(155_000),
  videoGenerationCredit720pMicrosPerSecond: z.coerce
    .number()
    .int()
    .positive()
    .max(10_000_000)
    .default(350_000),
};
