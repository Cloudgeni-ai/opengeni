import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/** Review controls publication. It never grants content or external-action authority. */
export const AgentLearningMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["automatic", "review_first", "off"]),
);
export type AgentLearningMode = z.infer<typeof AgentLearningMode>;

export const AgentLearningCategory = /* @__PURE__ */ defineSchema(() =>
  z.enum(["knowledge", "instructions", "skills"]),
);
export type AgentLearningCategory = z.infer<typeof AgentLearningCategory>;

export const AgentLearningDefaults = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      knowledge: AgentLearningMode,
      instructions: AgentLearningMode,
      skills: AgentLearningMode,
    })
    .strict(),
);
export type AgentLearningDefaults = z.infer<typeof AgentLearningDefaults>;

export const DEFAULT_AGENT_LEARNING: Readonly<AgentLearningDefaults> = Object.freeze({
  knowledge: "automatic",
  instructions: "automatic",
  skills: "automatic",
});

/** An absent category inherits. `inherit` is a reset request, not persisted policy. */
export const AgentLearningOverrides = /* @__PURE__ */ defineSchema(() =>
  AgentLearningDefaults.partial(),
);
export type AgentLearningOverrides = z.infer<typeof AgentLearningOverrides>;

export const AgentLearningOverridePatch = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      knowledge: AgentLearningMode.or(z.literal("inherit")).optional(),
      instructions: AgentLearningMode.or(z.literal("inherit")).optional(),
      skills: AgentLearningMode.or(z.literal("inherit")).optional(),
    })
    .strict(),
);
export type AgentLearningOverridePatch = z.infer<typeof AgentLearningOverridePatch>;

export const AgentLearningContext = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("chat"), id: z.uuid() }).strict(),
    z.object({ kind: z.literal("scheduled_task"), id: z.uuid() }).strict(),
  ]),
);
export type AgentLearningContext = z.infer<typeof AgentLearningContext>;

/** Versioned settings returned by both central and contextual editors. */
export const AgentLearningSettingsRecord = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ownerKey: primitives.string,
    contextKey: primitives.string,
    version: primitives.nonnegativeInteger,
    settings: AgentLearningOverrides,
  }),
);
export type AgentLearningSettingsRecord = z.infer<typeof AgentLearningSettingsRecord>;
export const AgentLearningOverrideRecord = /* @__PURE__ */ defineSchema(() =>
  z.object({
    contextKey: primitives.string,
    version: primitives.positiveInteger,
    settings: AgentLearningOverrides,
    updatedAt: primitives.string,
    label: primitives.string,
  }),
);
export type AgentLearningOverrideRecord = z.infer<typeof AgentLearningOverrideRecord>;
export type SaveAgentLearningSettingsRequest = {
  scope: "workspace" | "personal";
  source?: AgentLearningContext;
  operationId: string;
  expectedVersion: number;
  settings: AgentLearningOverridePatch;
};
