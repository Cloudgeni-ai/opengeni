import { z } from "zod";
import * as primitives from "../primitives";
import { ReasoningEffort } from "../reasoning-effort";
import {
  ModelBillingAttributionV1,
  TurnExecutionCredentialSourceV1,
  defineModelContractSchema,
} from "./capabilities";
import { LatencyMode } from "./latency";

export const TURN_EXECUTION_POLICY_METADATA_KEY = "turnExecutionPolicyV1" as const;

export const TurnExecutionModelSourceV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["explicit", "session", "deployment", "continuation"]),
);

export type TurnExecutionModelSourceV1 = z.infer<typeof TurnExecutionModelSourceV1>;

export const TurnExecutionReasoningSourceV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["explicit", "session", "deployment", "continuation"]),
);

export type TurnExecutionReasoningSourceV1 = z.infer<typeof TurnExecutionReasoningSourceV1>;

export const TurnExecutionLatencyModeSourceV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z.enum(["explicit", "session", "deployment", "continuation"]),
);

export type TurnExecutionLatencyModeSourceV1 = z.infer<typeof TurnExecutionLatencyModeSourceV1>;

/**
 * Secret-safe execution identity frozen onto one accepted logical turn.
 *
 * This is deliberately a strict, normalized reference to the deployment
 * definition rather than a serialized provider client. It must never contain
 * a key/token, concrete connected credential id, account label, authorization
 * header, or credential-bearing URL/query value.
 *
 * `latencyMode` / `latencyModeSource` default to standard/deployment so legacy
 * snapshots without those keys remain readable as Standard.
 */
export const TurnExecutionPolicyV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z
    .object({
      schemaVersion: z.literal(1),
      productModelId: primitives.nonEmptyString,
      requestedModelId: z.string().min(1).nullable(),
      modelSource: TurnExecutionModelSourceV1,
      reasoningEffort: ReasoningEffort,
      reasoningSource: TurnExecutionReasoningSourceV1,
      latencyMode: LatencyMode.default("standard"),
      latencyModeSource: TurnExecutionLatencyModeSourceV1.default("deployment"),
      providerId: primitives.nonEmptyString,
      upstreamModelId: primitives.nonEmptyString,
      wireApi: z.enum(["responses", "chat", "anthropic-messages"]),
      credentialSource: TurnExecutionCredentialSourceV1,
      billing: ModelBillingAttributionV1,
      definitionVersion: primitives.string.regex(/^sha256:[a-f0-9]{64}$/u),
      /** Immutable setup-key ceiling inherited by this session/turn. */
      credentialRestriction: z.literal("developer_setup").optional(),
    })
    .strict()
    .superRefine((policy, context) => {
      if (policy.modelSource === "explicit" && policy.requestedModelId === null) {
        context.addIssue({
          code: "custom",
          path: ["requestedModelId"],
          message: "an explicit model source requires a requested model id",
        });
      }
      if (policy.modelSource !== "explicit" && policy.requestedModelId !== null) {
        context.addIssue({
          code: "custom",
          path: ["requestedModelId"],
          message: "only an explicit model source may retain a requested model id",
        });
      }
    }),
);

export type TurnExecutionPolicyV1 = z.infer<typeof TurnExecutionPolicyV1>;

/**
 * Secret-safe Codex allocator policy accepted with the first durable lease of
 * a logical turn. Account ids are policy references only; credential material
 * and provider tokens must never be stored here.
 */
export const CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY =
  "codexCredentialPolicySnapshotV1" as const;

export const CodexCredentialPolicySnapshotV1 = /* @__PURE__ */ defineModelContractSchema(() =>
  z
    .object({
      schemaVersion: z.literal(1),
      activeCredentialId: z.string().min(1).max(256).nullable(),
      rotationEnabled: primitives.boolean,
      rotationStrategy: z.string().min(1).max(64),
      /** Effective allocator source; absent only on pre-source snapshots. */
      source: z.enum(["workspace", "organization", "disabled"]).optional(),
      pinnedCredentialId: z.string().min(1).max(256).nullable(),
      pinSource: z.enum(["manual", "policy"]).nullable(),
      lastCredentialId: z.string().min(1).max(256).nullable(),
    })
    .strict()
    .superRefine((policy, context) => {
      if ((policy.pinnedCredentialId === null) !== (policy.pinSource === null)) {
        context.addIssue({
          code: "custom",
          path: ["pinSource"],
          message: "pinnedCredentialId and pinSource must both be null or both be present",
        });
      }
    }),
);

export type CodexCredentialPolicySnapshotV1 = z.infer<typeof CodexCredentialPolicySnapshotV1>;

export type CodexCredentialPolicySnapshotReadV1 =
  | { kind: "absent" }
  | { kind: "valid"; policy: CodexCredentialPolicySnapshotV1 };

/**
 * Read the accepted Codex allocator policy from turn metadata. A present but
 * malformed snapshot fails closed; only a missing key is legacy metadata.
 */
export function readCodexCredentialPolicySnapshotV1(
  metadata: unknown,
): CodexCredentialPolicySnapshotReadV1 {
  if (metadata === null || metadata === undefined) {
    return { kind: "absent" };
  }
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error(
      "Malformed Codex credential policy snapshot metadata: turn metadata is not an object",
    );
  }
  const record = metadata as Record<string, unknown>;
  if (
    !Object.prototype.hasOwnProperty.call(record, CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY)
  ) {
    return { kind: "absent" };
  }
  const parsed = CodexCredentialPolicySnapshotV1.safeParse(
    record[CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY],
  );
  if (!parsed.success) {
    const paths = [
      ...new Set(
        parsed.error.issues.map((issue) =>
          issue.path.length === 0 ? "policy" : `policy.${issue.path.join(".")}`,
        ),
      ),
    ].join(", ");
    throw new Error(`Malformed Codex credential policy snapshot metadata at ${paths || "policy"}`);
  }
  return { kind: "valid", policy: parsed.data };
}

/** Merge a trusted Codex allocator policy snapshot into turn metadata. */
export function metadataWithCodexCredentialPolicySnapshotV1(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  policy: CodexCredentialPolicySnapshotV1,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [CODEX_CREDENTIAL_POLICY_SNAPSHOT_METADATA_KEY]: CodexCredentialPolicySnapshotV1.parse(policy),
  };
}

export type TurnExecutionPolicyReadV1 =
  | { kind: "absent" }
  | { kind: "valid"; policy: TurnExecutionPolicyV1 };

/**
 * Read the policy from turn metadata. Only a literally absent key is legacy;
 * null, undefined, an unknown schema version, extra fields, and every other
 * malformed present value fail closed. Error text reports paths only and never
 * reflects the untrusted value into logs or events.
 */
export function readTurnExecutionPolicyV1(metadata: unknown): TurnExecutionPolicyReadV1 {
  if (metadata === null || metadata === undefined) {
    return { kind: "absent" };
  }
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Malformed turn execution policy metadata: turn metadata is not an object");
  }
  const record = metadata as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, TURN_EXECUTION_POLICY_METADATA_KEY)) {
    return { kind: "absent" };
  }
  const parsed = TurnExecutionPolicyV1.safeParse(record[TURN_EXECUTION_POLICY_METADATA_KEY]);
  if (!parsed.success) {
    const paths = [
      ...new Set(
        parsed.error.issues.map((issue) =>
          issue.path.length === 0 ? "policy" : `policy.${issue.path.join(".")}`,
        ),
      ),
    ].join(", ");
    throw new Error(`Malformed turn execution policy metadata at ${paths || "policy"}`);
  }
  return { kind: "valid", policy: parsed.data };
}

/** Merge a trusted policy into metadata without disturbing dispatch/recovery state. */
export function metadataWithTurnExecutionPolicyV1(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  policy: TurnExecutionPolicyV1,
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    [TURN_EXECUTION_POLICY_METADATA_KEY]: TurnExecutionPolicyV1.parse(policy),
  };
}

/**
 * Minimal, stable evidence projection for command receipts and audit events.
 * It intentionally excludes aliases, URLs, request metadata, and all concrete
 * credential-selection identity.
 */
export function turnExecutionPolicyAuditMetadata(
  policy: TurnExecutionPolicyV1,
  turnId: string,
): Record<string, unknown> {
  const parsed = TurnExecutionPolicyV1.parse(policy);
  return {
    turnId,
    requestedModelId: parsed.requestedModelId,
    effectiveModelId: parsed.productModelId,
    modelSource: parsed.modelSource,
    effectiveReasoningEffort: parsed.reasoningEffort,
    reasoningSource: parsed.reasoningSource,
    effectiveLatencyMode: parsed.latencyMode,
    latencyModeSource: parsed.latencyModeSource,
    providerId: parsed.providerId,
    credentialSourceKind: parsed.credentialSource.kind,
    credentialSourceMechanism:
      parsed.credentialSource.kind === "connected_subscription"
        ? parsed.credentialSource.provider
        : parsed.credentialSource.mechanism,
    billingOwner: parsed.billing.upstreamPayer,
    billingMetering: parsed.billing.metering,
    definitionVersion: parsed.definitionVersion,
  };
}
