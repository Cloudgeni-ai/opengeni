import { z } from "zod";
import type {
  DecisionAssets,
  DecisionQuestion,
  DecisionResult,
  DecisionUsage,
} from "./decision-types";

// These labels go to the ledger, not the provider. Reject strings that
// PostgreSQL JSON cannot store before dispatch, never during settlement.
export const ModelCallTenantLabel = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !value.includes("\u0000") && !/[\ud800-\udfff]/u.test(value),
    "Expected a Unicode label without NUL",
  );

const Count = z.number().int().nonnegative().nullable();
/**
 * Opengeni's own calls, as opposed to a caller's chat, embeddings, decisions
 * or dictation request: embedding Knowledge for indexing or search, and
 * ranking tools for tool search.
 */
export const InternalModelCallPurpose = z.enum([
  "knowledge_indexing",
  "knowledge_search",
  "tool_search",
]);
export type InternalModelCallPurpose = z.infer<typeof InternalModelCallPurpose>;

/** One reporting snapshot per stateless model.cost, independent of the charge. */
export const StatelessModelUsage = z.object({
  kind: z.enum(["chat", "embedding", "decision", "transcription"]),
  model: z.string(),
  inputTokens: Count,
  outputTokens: Count,
  totalTokens: Count,
  cachedTokens: Count,
  cacheWriteTokens: Count,
  reasoningTokens: Count,
  /** Transcription only: the audio length the call was measured or billed by. */
  audioMilliseconds: Count.optional(),
  /** USD micros. Null means unknown; estimates are not provider invoices. */
  providerCostMicros: Count,
  costSource: z.enum(["estimate", "provider-reported"]).nullable(),
  /** Set only on Opengeni's own calls; absent for a caller's request. */
  purpose: InternalModelCallPurpose.optional(),
});
export type StatelessModelUsage = z.infer<typeof StatelessModelUsage>;

const Instructions = z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]);
const Question = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("predicate"),
      instructions: Instructions,
      criteria: z
        .object({ true: Instructions.optional(), false: Instructions.optional() })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("choice"),
      instructions: Instructions,
      criteria: z
        .record(z.string().min(1), Instructions.nullable())
        .refine((value) => Object.keys(value).length > 0, "At least one choice is required"),
    })
    .strict(),
  z
    .object({
      type: z.literal("score"),
      instructions: Instructions,
      criteria: z.array(Instructions).min(1),
    })
    .strict(),
]);

/** Largest single decision image, decoded. */
export const DECISION_ASSET_MAX_BYTES = 4 * 1024 * 1024;
/** Largest total of a request's decision images, decoded (about 16 MiB as base64). */
export const DECISION_ASSETS_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const ASSET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

/** Decoded byte length of valid standard base64. */
export function decodedBase64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}

function fileSignatureMatches(format: "jpeg" | "png", data: string): boolean {
  let head: string;
  try {
    head = atob(data.slice(0, 12));
  } catch {
    return false;
  }
  const bytes = Array.from(head, (char) => char.charCodeAt(0));
  const signature =
    format === "jpeg" ? [0xff, 0xd8, 0xff] : [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return signature.every((byte, index) => bytes[index] === byte);
}

const ImageAsset = z
  .object({
    type: z.literal("image"),
    format: z.enum(["jpeg", "png"]),
    dataBase64: z.string().min(1),
  })
  .strict()
  .superRefine((asset, ctx) => {
    const data = asset.dataBase64;
    if (data.length % 4 !== 0 || !BASE64.test(data)) {
      ctx.addIssue({
        code: "custom",
        path: ["dataBase64"],
        message: "dataBase64 must be standard base64 without a data: prefix",
      });
      return;
    }
    if (decodedBase64Bytes(data) > DECISION_ASSET_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["dataBase64"],
        message: `An image may be at most ${DECISION_ASSET_MAX_BYTES} bytes`,
      });
      return;
    }
    if (!fileSignatureMatches(asset.format, data))
      ctx.addIssue({
        code: "custom",
        path: ["dataBase64"],
        message: `dataBase64 is not a ${asset.format === "jpeg" ? "JPEG" : "PNG"} file`,
      });
  });

const Assets = z
  .record(
    z.string().regex(ASSET_NAME, "Asset names are 1-64 letters, digits, '.', '_' or '-'"),
    ImageAsset,
  )
  .superRefine((assets, ctx) => {
    const total = Object.values(assets).reduce(
      (sum, asset) => sum + decodedBase64Bytes(asset.dataBase64),
      0,
    );
    if (total > DECISION_ASSETS_MAX_TOTAL_BYTES)
      ctx.addIssue({
        code: "custom",
        message: `A request's images may total at most ${DECISION_ASSETS_MAX_TOTAL_BYTES} bytes`,
      });
  });

/** No model/credential override: these endpoints use the deployment's configured categories. */
export const ModelDecisionRequest = z
  .object({
    tenantLabel: ModelCallTenantLabel.optional(),
    input: z.unknown().refine((value) => value !== undefined, "input is required"),
    questions: z
      .record(z.string().min(1), Question)
      .refine((value) => Object.keys(value).length > 0, "At least one question is required"),
    assets: Assets.optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    if (!request.assets) return;
    // A name is a reference wherever it is written; the provider resolves it.
    const written = JSON.stringify([request.input, request.questions]);
    for (const name of Object.keys(request.assets))
      if (!written.includes(name))
        ctx.addIssue({
          code: "custom",
          path: ["assets", name],
          message: `Asset "${name}" is not referenced; write its name in input or a question where the image belongs`,
        });
  });
export type ModelDecisionRequest<
  Q extends Record<string, DecisionQuestion> = Record<string, DecisionQuestion>,
> = {
  /** Reporting only: never changes caller identity, workspace or funding. */
  tenantLabel?: string;
  input: unknown;
  questions: Q;
  /** Images the input or questions refer to by name; only image-capable decision models accept them. */
  assets?: DecisionAssets;
};
export type ModelDecisionResponse<
  Q extends Record<string, DecisionQuestion> = Record<string, DecisionQuestion>,
> = {
  id: string;
  object: "decision";
  model: string;
  tenantLabel?: string;
  answers: DecisionResult<Q>["answers"];
  usage: DecisionUsage;
};

/** Most inputs one embeddings request may carry (the OpenAI and Azure OpenAI limit). */
export const EMBEDDING_INPUTS_MAX = 2048;
/**
 * Most characters one embeddings request may carry across its inputs. The
 * providers count tokens (8,192 per input and 300,000 per request); this
 * bound sits above anything those limits let through, at 10 characters per
 * token, so the provider's own token check decides every ordinary request.
 */
export const EMBEDDING_INPUT_MAX_CHARACTERS = 3_000_000;

const EmbeddingText = z.string().min(1, "An input must not be empty");

/**
 * The OpenAI embeddings request, on a workspace's organization OpenAI model
 * or Azure OpenAI embeddings deployment. Other OpenAI fields are ignored.
 */
export const ModelEmbeddingRequest = z
  .object({
    model: z.string().min(1),
    input: z.union([
      EmbeddingText,
      z
        .array(EmbeddingText)
        .min(1, "At least one input is required")
        .max(EMBEDDING_INPUTS_MAX, `A request may carry at most ${EMBEDDING_INPUTS_MAX} inputs`),
    ]),
    dimensions: z.number().int().positive().optional(),
    encoding_format: z.enum(["float", "base64"]).optional(),
    /** Reporting only: never changes caller identity, workspace or funding. */
    tenantLabel: ModelCallTenantLabel.optional(),
  })
  .superRefine((request, ctx) => {
    const inputs = typeof request.input === "string" ? [request.input] : request.input;
    const characters = inputs.reduce((sum, text) => sum + text.length, 0);
    if (characters > EMBEDDING_INPUT_MAX_CHARACTERS)
      ctx.addIssue({
        code: "custom",
        path: ["input"],
        message: `A request's inputs may total at most ${EMBEDDING_INPUT_MAX_CHARACTERS} characters`,
      });
  });
export type ModelEmbeddingRequest = {
  /** An embedding model id, such as `organization-azure-openai/<deployment>`. */
  model: string;
  input: string | string[];
  /** Forwarded unchanged; models that support it shorten their vectors. */
  dimensions?: number;
  /** Forwarded unchanged; the provider's default is `float`. */
  encoding_format?: "float" | "base64";
  /** Reporting only: never changes caller identity, workspace or funding. */
  tenantLabel?: string;
};
/** The provider's answer, byte for byte as it sent it. */
export type ModelEmbeddingResponse<Embedding = number[] | string> = {
  object: "list";
  data: { object: "embedding"; index: number; embedding: Embedding }[];
  /** The model the provider reported serving (an Azure deployment's base model). */
  model: string;
  usage: { prompt_tokens: number; total_tokens: number };
};

export type {
  DecisionAssets,
  DecisionImageAsset,
  DecisionQuestion,
  DecisionResult,
  DecisionUsage,
  DecisionAnswer,
  DecisionAnswerFor,
  DecisionRefusal,
  DecisionPredicateQuestion,
  DecisionChoiceQuestion,
  DecisionScoreQuestion,
} from "./decision-types";
