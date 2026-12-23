import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import {
  AGENT_PROMPT_MODULE_IDS,
  AgentPromptModuleId,
} from "./agent-config/capability-descriptions";

export const MODEL_CONTEXT_SNAPSHOT_VERSION = 1 as const;
export const MODEL_CONTEXT_INSTRUCTIONS_MAX_UTF8_BYTES = 8 * 1024 * 1024;
export const MODEL_CONTEXT_SNAPSHOT_MAX_UTF8_BYTES = 16 * 1024 * 1024;
export const MODEL_CONTEXT_LAYER_MAX_COUNT = 16;
export const MODEL_CONTEXT_TOOL_MAX_COUNT = 2_048;
export const MODEL_CONTEXT_SKILL_MAX_COUNT = 1_024;

export const ModelContextInstructionLayerId = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "skill_catalog",
    "operational_contract",
    "persona_and_core",
    "workspace_governance",
    "session_instructions",
    "workspace_memory",
    "codemode",
    "code_search",
    "git_bindings",
    "builtin_skills",
    "genesis_title",
    "sdk_capability_instructions",
    "sandbox_preamble",
    "sandbox_filesystem",
    "sent_system_instructions",
    "identity",
    "agent_instructions",
  ]),
);
export type ModelContextInstructionLayerId = z.infer<typeof ModelContextInstructionLayerId>;

/** One prompt module inside a layer (modular operational contract only). */
export const ModelContextInstructionModule = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: AgentPromptModuleId,
      chars: primitives.nonnegativeInteger,
    })
    .strict(),
);
export type ModelContextInstructionModule = z.infer<typeof ModelContextInstructionModule>;

export const ModelContextInstructionLayer = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: ModelContextInstructionLayerId,
      title: z.string().min(1).max(120),
      content: primitives.string,
      utf8Bytes: primitives.nonnegativeInteger,
      estimatedTokens: primitives.nonnegativeInteger,
      // Composition-order prompt modules of a modular operational contract.
      modules: z
        .array(ModelContextInstructionModule)
        .max(AGENT_PROMPT_MODULE_IDS.length)
        .optional(),
    })
    .strict(),
);
export type ModelContextInstructionLayer = z.infer<typeof ModelContextInstructionLayer>;

export const ModelContextToolVisibility = /* @__PURE__ */ defineSchema(() =>
  z.enum(["eager", "searchable"]),
);
export type ModelContextToolVisibility = z.infer<typeof ModelContextToolVisibility>;

export const ModelContextTool = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: z.string().min(1).max(256),
      type: z.string().min(1).max(64),
      visibility: ModelContextToolVisibility,
      description: z.string().max(16_384).optional(),
      namespace: z.string().max(256).optional(),
      schema: z.unknown().optional(),
      utf8Bytes: primitives.nonnegativeInteger,
      estimatedTokens: primitives.nonnegativeInteger,
    })
    .strict(),
);
export type ModelContextTool = z.infer<typeof ModelContextTool>;

export const ModelContextSkillKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["preference_descriptor", "runtime_skill", "native_tool_skill"]),
);
export type ModelContextSkillKind = z.infer<typeof ModelContextSkillKind>;

export const ModelContextSkill = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: ModelContextSkillKind,
      name: z.string().min(1).max(128),
      description: z.string().max(8_192),
      source: z.string().max(64).optional(),
      path: z.string().max(1_024).optional(),
    })
    .strict(),
);
export type ModelContextSkill = z.infer<typeof ModelContextSkill>;

export const ModelContextTokenCounts = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      instructions: primitives.nonnegativeInteger,
      tools: primitives.nonnegativeInteger,
      prefix: primitives.nonnegativeInteger,
    })
    .strict(),
);
export type ModelContextTokenCounts = z.infer<typeof ModelContextTokenCounts>;

export const ModelContextSnapshot = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(MODEL_CONTEXT_SNAPSHOT_VERSION),
      capturedAt: primitives.dateTime,
      source: z.literal("model_request"),
      requestIndex: primitives.nonnegativeInteger,
      instructions: primitives.string,
      // Absent on historical SDK-prefix captures. Never infer a wire payload.
      providerRequest: z
        .object({
          provider: primitives.string,
          body: primitives.nullableString,
          unavailableReason: z.string().optional(),
          parts: z.array(
            z
              .object({
                key: primitives.string,
                estimatedTokens: z.number().int().nonnegative().nullable(),
                utf8Bytes: primitives.nonnegativeInteger,
                itemEstimatedTokens: z.array(z.number().int().nonnegative().nullable()).optional(),
              })
              .strict(),
          ),
        })
        .strict()
        .optional(),
      layers: z.array(ModelContextInstructionLayer).max(MODEL_CONTEXT_LAYER_MAX_COUNT),
      tools: z.array(ModelContextTool).max(MODEL_CONTEXT_TOOL_MAX_COUNT),
      skills: z.array(ModelContextSkill).max(MODEL_CONTEXT_SKILL_MAX_COUNT),
      tokens: ModelContextTokenCounts,
    })
    .strict(),
);
export type ModelContextSnapshot = z.infer<typeof ModelContextSnapshot>;

export const SessionModelContextResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sessionId: primitives.uuid,
      attemptId: primitives.nullableUuid,
      turnId: primitives.nullableUuid,
      snapshot: ModelContextSnapshot.nullable(),
    })
    .strict(),
);
export type SessionModelContextResponse = z.infer<typeof SessionModelContextResponse>;

/**
 * What a share of a chat's context is spent on, for the chat's Details panel.
 * Append only: stored summaries are positional; never reorder or insert.
 */
export const SESSION_CONTEXT_PART_IDS = [
  "instructions",
  "tools",
  "skills",
  "conversation",
  "tool_results",
  "files",
  "other",
] as const;
export const SessionContextPartId = /* @__PURE__ */ defineSchema(() =>
  z.enum(SESSION_CONTEXT_PART_IDS),
);
export type SessionContextPartId = z.infer<typeof SessionContextPartId>;

/** One part's local estimate, before it is scaled to the provider's count. */
export type EstimatedContextPart = { id: SessionContextPartId; estimatedTokens: number };

/** Stored form of parts: estimates in `SESSION_CONTEXT_PART_IDS` order. */
export function encodeContextParts(parts: readonly EstimatedContextPart[]): number[] {
  const values = SESSION_CONTEXT_PART_IDS.map(() => 0);
  for (const part of parts) {
    const index = SESSION_CONTEXT_PART_IDS.indexOf(part.id);
    if (index >= 0) values[index]! += part.estimatedTokens;
  }
  return values;
}

/** Reads stored parts; values past the known ids (a later version's parts) are ignored. */
export function decodeContextParts(values: readonly number[]): EstimatedContextPart[] {
  return SESSION_CONTEXT_PART_IDS.slice(0, values.length).map((id, index) => ({
    id,
    estimatedTokens: values[index]!,
  }));
}

/**
 * Content-free summary of one model call's request, stored with the call's
 * usage so a chat's Details panel reads one small row. `inputTokens` is the
 * provider's count for that same request, which pairs the summary with the
 * chat's latest input tokens. `parts` are local estimates of the request
 * (items whose size cannot be measured, such as images or encrypted
 * reasoning, at a nominal size) in `SESSION_CONTEXT_PART_IDS` order (see
 * `encodeContextParts`), null when its body was unavailable. Readers accept
 * later versions' extra fields and extra trailing parts.
 */
export const ModelContextUsageSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    v: z.literal(1),
    /** Provider-reported input tokens of this request, cached included. */
    inputTokens: primitives.positiveInteger,
    /** The serving model's context window, as the run was configured. */
    windowTokens: primitives.positiveInteger.nullable(),
    /** The effective auto-compaction threshold of the run. */
    compactAtTokens: primitives.positiveInteger.nullable(),
    parts: z.array(primitives.nonnegativeInteger).max(32).nullable(),
  }),
);
export type ModelContextUsageSummary = z.infer<typeof ModelContextUsageSummary>;

export const SessionDetailsKnowledgeScope = /* @__PURE__ */ defineSchema(() =>
  z.enum(["organization", "workspace", "personal"]),
);
export type SessionDetailsKnowledgeScope = z.infer<typeof SessionDetailsKnowledgeScope>;

/**
 * A cheap summary of one chat for its Details panel, computed from stored data
 * without model calls. A field the server cannot know honestly is null.
 */
export const SessionDetailsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sessionId: primitives.uuid,
    /** Null until a model response of the chat reported its input tokens. */
    context: z
      .object({
        /** Provider-reported input tokens of the latest model response, cached included. */
        usedTokens: primitives.positiveInteger,
        windowTokens: primitives.positiveInteger.nullable(),
        compactAtTokens: primitives.positiveInteger.nullable(),
        /**
         * Largest first, summing exactly to `usedTokens`: local estimates of
         * the request `usedTokens` counts, scaled to the provider's count.
         * Null when that request could not be broken down or its breakdown
         * was not recorded with its count.
         */
        parts: z
          .array(z.object({ id: SessionContextPartId, tokens: primitives.positiveInteger }))
          .max(7)
          .nullable(),
        /** When the model call `parts` describes completed; null with `parts`. */
        capturedAt: primitives.dateTime.nullable(),
      })
      .nullable(),
    /** The chat's connectors, and how many have an account the reader must sign in to again. */
    connections: z
      .object({
        total: primitives.nonnegativeInteger,
        needsReconnect: primitives.nonnegativeInteger,
      })
      .nullable(),
    /** Instruction layers applied to the chat's latest model request. */
    instructions: z.object({ active: primitives.nonnegativeInteger }).nullable(),
    /**
     * The Knowledge scopes the chat's agent can search; `active` is the
     * number of scopes, not of Knowledge entries.
     */
    knowledge: z
      .object({
        active: primitives.nonnegativeInteger,
        scopes: z.array(SessionDetailsKnowledgeScope).max(3),
      })
      .nullable(),
  }),
);
export type SessionDetailsResponse = z.infer<typeof SessionDetailsResponse>;
