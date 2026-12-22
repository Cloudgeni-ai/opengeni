import { ReasoningEffort } from "@opengeni/contracts";
import { modelLogoUrl } from "@opengeni/contracts/model-display";
import { z } from "zod";
import { ModelPricingScheduleSchema, ModelPricingSchema } from "../billing/pricing-schemas";
import { ModelCapabilitiesV1Schema } from "./capabilities";

/** A single model exposed by a registry provider. */
export const ModelLogoUrlSchema = z
  .string()
  .refine(
    (value) => modelLogoUrl({ id: "", logoUrl: value }) !== null,
    "model logoUrl must be an HTTPS URL without embedded credentials, at most 2048 characters",
  );

// The model this one replaces on the same provider: its id, an alias, or its
// exact upstream model id. Lenient on purpose: a reference that names no model
// on the provider is ignored, never a catalog error.
export const ModelSupersedesSchema = z.string().min(1).max(256);

/**
 * Claude Messages wire features one model supports. Each is an existing
 * runtime behaviour a model opts into; a wire feature the runtime has never
 * implemented still needs code. See docs/model-providers.md, "Live model
 * definitions".
 */
export const ClaudeModelProtocolSchema = z
  .object({
    /** Signed thinking is bound to the exact earlier prefix (`drop_block`, replay scope). */
    prefixBoundThinking: z.boolean().optional(),
    /** The model may write its notes between tool calls as progress-update thinking. */
    progressUpdates: z.boolean().optional(),
    /** The model accepts `role: "system"` messages inside `messages`. */
    conversationSystemMessages: z.boolean().optional(),
  })
  .strict();

export type ClaudeModelProtocol = z.infer<typeof ClaudeModelProtocolSchema>;

export const ModelDefinitionTokenCount = z.number().int().positive().max(100_000_000);

type ModelDefinitionLimits = {
  contextWindowTokens?: number | undefined;
  effectiveContextWindowTokens?: number | undefined;
  autoCompactTokenLimit?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoningEfforts?: readonly string[] | undefined;
  defaultReasoningEffort?: string | null | undefined;
};

/** Consistency problems of one definition or of a resolved model, as path + message. */
export function modelDefinitionShapeProblems(
  definition: ModelDefinitionLimits,
): Array<{ path: string; message: string }> {
  const problems: Array<{ path: string; message: string }> = [];
  const window = definition.contextWindowTokens;
  if (window !== undefined) {
    if (
      definition.effectiveContextWindowTokens !== undefined &&
      definition.effectiveContextWindowTokens > window
    )
      problems.push({
        path: "effectiveContextWindowTokens",
        message: "the effective context window cannot exceed the context window",
      });
    if (
      definition.autoCompactTokenLimit !== undefined &&
      definition.autoCompactTokenLimit >= window
    )
      problems.push({
        path: "autoCompactTokenLimit",
        message: "the automatic compaction limit must be below the context window",
      });
    if (definition.maxOutputTokens !== undefined && definition.maxOutputTokens >= window)
      problems.push({
        path: "maxOutputTokens",
        message: "the output limit must be below the context window",
      });
  }
  const efforts = definition.reasoningEfforts;
  if (efforts && new Set(efforts).size !== efforts.length)
    problems.push({
      path: "reasoningEfforts",
      message: "reasoning efforts must be unique",
    });
  if (
    efforts &&
    definition.defaultReasoningEffort !== undefined &&
    definition.defaultReasoningEffort !== null &&
    !efforts.includes(definition.defaultReasoningEffort)
  )
    problems.push({
      path: "defaultReasoningEffort",
      message: "the default reasoning effort must be one of reasoningEfforts",
    });
  return problems;
}

const ModelDefinitionFieldsShape = {
  label: z.string().min(1).max(256).optional(),
  shortLabel: z.string().min(1).max(64).optional(),
  logoUrl: ModelLogoUrlSchema.optional(),
  contextWindowTokens: ModelDefinitionTokenCount.optional(),
  effectiveContextWindowTokens: ModelDefinitionTokenCount.optional(),
  autoCompactTokenLimit: ModelDefinitionTokenCount.optional(),
  toolOutputTruncationTokens: ModelDefinitionTokenCount.optional(),
  /** Claude Messages only: the model's own output limit (`max_tokens` cap). */
  maxOutputTokens: ModelDefinitionTokenCount.optional(),
  /** A complete V1 capability declaration that replaces the model's own. */
  capabilities: ModelCapabilitiesV1Schema.optional(),
  /** Patch on `capabilities.reasoning`: the efforts the model accepts ([] = none). */
  reasoningEfforts: z.array(ReasoningEffort).max(16).optional(),
  /** Patch on `capabilities.reasoning.defaultEffort`. */
  defaultReasoningEffort: ReasoningEffort.nullable().optional(),
  /** Claude Messages only: wire features this model supports. */
  claude: ClaudeModelProtocolSchema.optional(),
};

function refineModelDefinition(definition: ModelDefinitionLimits, ctx: z.RefinementCtx): void {
  for (const problem of modelDefinitionShapeProblems(definition))
    ctx.addIssue({
      code: "custom",
      path: [problem.path],
      message: problem.message,
    });
}

/**
 * A live model definition an organization or workspace stores on its own
 * custom model. Every field is optional and wins over the deployment catalog
 * and the compiled profile of the same model. Prices are never set here.
 */
export const ModelDefinitionSchema = z
  .object(ModelDefinitionFieldsShape)
  .strict()
  .superRefine(refineModelDefinition);

export type ModelDefinition = z.infer<typeof ModelDefinitionSchema>;

/**
 * A live model definition in the deployment catalog (`modelDefinitions`).
 * Operators may also set the model's price, with the authority of
 * OPENGENI_MODEL_PRICING_JSON.
 */
export const CatalogModelDefinitionSchema = z
  .object({
    ...ModelDefinitionFieldsShape,
    pricing: z.union([ModelPricingSchema, ModelPricingScheduleSchema]).optional(),
  })
  .strict()
  .superRefine(refineModelDefinition);

export type CatalogModelDefinition = z.infer<typeof CatalogModelDefinitionSchema>;

/** The `claude/<upstream id>` key that defines a Claude model on every Claude route. */
export const CLAUDE_MODEL_DEFINITION_KEY_PREFIX = "claude/" as const;

/**
 * `modelDefinitions`: product model id (or `claude/<upstream id>`) to its
 * live definition.
 */
export const ModelDefinitionsMapSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(512)
      .regex(
        /^[^\u0000-\u001f|]+$/u,
        "model definition keys must not contain control characters or |",
      ),
    CatalogModelDefinitionSchema,
  )
  .superRefine((map, ctx) => {
    if (Object.keys(map).length > 1_000)
      ctx.addIssue({
        code: "custom",
        message: "at most 1000 model definitions",
      });
  });

export type ModelDefinitionsMap = z.infer<typeof ModelDefinitionsMapSchema>;
