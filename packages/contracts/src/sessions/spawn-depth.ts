import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { MAX_NESTED_AGENT_DEPTH, NestedAgentDepthValue } from "../session-topology-primitives";

/** A denied child can be one greater than the persisted PostgreSQL int ceiling. */
export const NestedAgentDepthAttemptValue = /* @__PURE__ */ defineSchema(() =>
  primitives.nonnegativeInteger.max(MAX_NESTED_AGENT_DEPTH + 1),
);

export const NestedAgentDepthPolicySource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["session", "workspace", "deployment", "default"]),
);

export type NestedAgentDepthPolicySource = z.infer<typeof NestedAgentDepthPolicySource>;

/** Durable evidence for a session-create denial at the database admission boundary. */
export const SessionSpawnDenial = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    parentSessionId: primitives.nullableUuid,
    rootSessionId: primitives.nullableUuid,
    currentDepth: NestedAgentDepthValue,
    attemptedDepth: NestedAgentDepthAttemptValue,
    effectiveMaxNestedAgentDepth: NestedAgentDepthValue,
    requestedMaxNestedAgentDepthOverride: NestedAgentDepthValue.nullable(),
    policySource: NestedAgentDepthPolicySource,
    policySessionId: primitives.nullableUuid,
    subjectId: primitives.nullableString,
    code: z.enum(["nested_agent_depth_exceeded", "nested_agent_depth_override_forbidden"]),
    idempotencyKey: primitives.nullableString,
    createdAt: primitives.string,
  }),
);

export type SessionSpawnDenial = z.infer<typeof SessionSpawnDenial>;
