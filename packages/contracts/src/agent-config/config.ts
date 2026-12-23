import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { FeatureUnavailableReason } from "../inference-residency";
import { VaultPolicy } from "../vaults";
import {
  AGENT_CAPABILITY_IDS,
  AgentCapabilities,
  AgentCapabilityId,
  AgentCapabilityStartingPoint,
  ResolvedAgentCapabilities,
  withStoredLaterCapabilities,
} from "./capabilities";

/** `opengeni` emits `sandbox:`/`artifact:` links and inline visuals; `markdown` does not. */
export const AgentRenderer = /* @__PURE__ */ defineSchema(() => z.enum(["opengeni", "markdown"]));

export type AgentRenderer = z.infer<typeof AgentRenderer>;

export const AGENT_IDENTITY_MAX_CHARACTERS = 8_000;

/** Same bound as `SESSION_INSTRUCTIONS_MAX_CHARACTERS` (asserted by test). */
export const AGENT_INSTRUCTIONS_MAX_CHARACTERS = 65_536;

export const AgentIdentity = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS),
);

/**
 * How the host wants this chat's automatic titles written, for example "If the
 * messages have no clear language, write the title in Norwegian bokmål." The
 * title request appends it after its fixed rules. Same bound as an identity.
 */
export const AgentTitleInstructions = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(AGENT_IDENTITY_MAX_CHARACTERS),
);

/** The request-side agent object. Every field is optional. */
export const AgentConfigRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: AgentCapabilities.optional(),
      /** Replaces only Opengeni's identity lines; null selects the default identity. */
      identity: AgentIdentity.nullable().optional(),
      /** Alias of the session `instructions` field (same column, same bound). */
      instructions: primitives.string
        .trim()
        .min(1)
        .max(AGENT_INSTRUCTIONS_MAX_CHARACTERS)
        .optional(),
      renderer: AgentRenderer.optional(),
      /** Added after the automatic title request's fixed rules; null clears it. */
      titleInstructions: AgentTitleInstructions.nullable().optional(),
      /**
       * Vaults this session may use (input only, Q-08). Intersected with the
       * parent's policy and any session-level `vaultPolicy`.
       */
      vaultPolicy: VaultPolicy.optional(),
    })
    .strict(),
);

export type AgentConfigRequest = z.infer<typeof AgentConfigRequest>;

/** Workspace "Defaults for new sessions" agent part (no instructions alias). */
export const WorkspaceAgentDefaults = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilities: AgentCapabilities.optional(),
      /**
       * @deprecated Accepted but ignored: new chats no longer take a workspace
       * agent identity. Standing guidance belongs in workspace instructions; a
       * distinct agent gets its own identity through Agents or `agent.identity`.
       */
      identity: AgentIdentity.nullable().optional(),
      renderer: AgentRenderer.optional(),
    })
    .strict(),
);

export type WorkspaceAgentDefaults = z.infer<typeof WorkspaceAgentDefaults>;

export const ResolvedAgentConfigSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["request", "workspace_default", "deployment_default", "inherited", "legacy_conversion"]),
);

export type ResolvedAgentConfigSource = z.infer<typeof ResolvedAgentConfigSource>;

export const ResolvedAgentConfig = /* @__PURE__ */ defineSchema(() =>
  z.preprocess(
    withStoredLaterCapabilities,
    z
      .object({
        version: z.literal(1),
        from: AgentCapabilityStartingPoint,
        capabilities: ResolvedAgentCapabilities,
        unavailable: z.array(AgentCapabilityId).max(AGENT_CAPABILITY_IDS.length).default([]),
        /**
         * Why each `unavailable` capability is off, keyed by capability. Present
         * whenever `unavailable` is non-empty; absent on historical configurations.
         */
        unavailableReasons: z.partialRecord(AgentCapabilityId, primitives.string).optional(),
        identity: AgentIdentity.nullable(),
        renderer: AgentRenderer,
        source: ResolvedAgentConfigSource,
        /** Absent when the host set none. */
        titleInstructions: AgentTitleInstructions.optional(),
      })
      .strict(),
  ),
);

export type ResolvedAgentConfig = z.infer<typeof ResolvedAgentConfig>;

/** `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/agent`. Omitted fields keep current values. */
export const UpdateSessionAgentRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      agent: AgentConfigRequest,
      expectedVersion: primitives.positiveInteger,
    })
    .strict(),
);

export type UpdateSessionAgentRequest = z.infer<typeof UpdateSessionAgentRequest>;

/** Client-safe agent-configuration projection. */
export const ClientAgentConfig = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** @deprecated Agent configuration is always on; servers always report `true`. */
      enabled: primitives.boolean,
      /** @deprecated Omitted `agent` always resolves `{ capabilities: "all" }`; always `true`. */
      defaultForNewSessions: primitives.boolean,
      capabilities: z.array(
        z
          .object({
            id: AgentCapabilityId,
            available: primitives.boolean,
            reason: z.string().max(200).optional(),
            /** `region_restricted` when EU-only inference switched it off ("Not supported in EU"). */
            code: FeatureUnavailableReason.optional(),
          })
          .strict(),
      ),
    })
    .strict(),
);

export type ClientAgentConfig = z.infer<typeof ClientAgentConfig>;

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export const AgentConfigErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["agent_capability_unavailable", "agent_config_conflict", "agent_config_widening"]),
);

export type AgentConfigErrorCode = z.infer<typeof AgentConfigErrorCode>;

/** Typed resolution failure. Transports render it as 422 with `details.code`. */
export class AgentConfigError extends Error {
  readonly code: AgentConfigErrorCode;
  readonly capability: AgentCapabilityId | undefined;

  constructor(code: AgentConfigErrorCode, message: string, capability?: AgentCapabilityId) {
    super(message);
    this.name = "AgentConfigError";
    this.code = code;
    this.capability = capability;
  }
}

export function isAgentConfigError(error: unknown): error is AgentConfigError {
  return error instanceof AgentConfigError;
}
