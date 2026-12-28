/**
 * Organization profile (company profile) contracts.
 *
 * @deprecated The organization profile is retired: it no longer reaches agents
 * and the Opengeni app no longer edits it. The REST routes stay for existing
 * callers; use workspace instructions instead.
 */
import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { HumanInputQuestion } from "./sessions/human-input";

export const COMPANY_PROFILE_SCALAR_MAX_CHARS = 2_048;
export const COMPANY_PROFILE_ENTRY_MAX_CHARS = 1_024;
export const COMPANY_PROFILE_ENTRY_MAX_COUNT = 16;
export const COMPANY_PROFILE_STABLE_KEY_MAX_CHARS = 96;
export const COMPANY_PROFILE_REASON_MAX_CHARS = 4_096;
export const COMPANY_PROFILE_SOURCE_ID_MAX_CHARS = 512;
export const COMPANY_PROFILE_CONTENT_MAX_UTF8_BYTES = 28_672;
export const CompanyProfileStableKey = /* @__PURE__ */ defineSchema(() =>
  primitives.nonEmptyString
    .max(COMPANY_PROFILE_STABLE_KEY_MAX_CHARS)
    .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/),
);
export type CompanyProfileStableKey = z.infer<typeof CompanyProfileStableKey>;

export function normalizeCompanyProfileStableKey(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase().replace(/\s+/gu, "-").replace(/-+/g, "-");
}

export const CompanyProfileStableKeyInput = /* @__PURE__ */ defineSchema(() =>
  primitives.string.transform(normalizeCompanyProfileStableKey).pipe(CompanyProfileStableKey),
);

export const CompanyProfileEntry = /* @__PURE__ */ defineSchema(() =>
  z.object({
    key: CompanyProfileStableKeyInput,
    content: primitives.nonEmptyString
      .max(COMPANY_PROFILE_ENTRY_MAX_CHARS)
      .refine((value) => value.trim().length > 0, "company-profile entries must not be blank"),
  }),
);
export type CompanyProfileEntry = z.infer<typeof CompanyProfileEntry>;

function boundedScalar() {
  return primitives.nonEmptyString
    .max(COMPANY_PROFILE_SCALAR_MAX_CHARS)
    .refine((value) => value.trim().length > 0, "company-profile scalar content must not be blank")
    .nullable();
}

function uniqueEntryKeys(
  entries: CompanyProfileEntry[],
  field: "products" | "customers" | "goals" | "constraints",
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (seen.has(entry.key)) {
      context.addIssue({
        code: "custom",
        path: [field, index, "key"],
        message: `duplicate company-profile ${field} key`,
      });
    }
    seen.add(entry.key);
  }
}

export const CompanyProfileContent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      identity: boundedScalar(),
      mission: boundedScalar(),
      products: z.array(CompanyProfileEntry).max(COMPANY_PROFILE_ENTRY_MAX_COUNT),
      customers: z.array(CompanyProfileEntry).max(COMPANY_PROFILE_ENTRY_MAX_COUNT),
      goals: z.array(CompanyProfileEntry).max(COMPANY_PROFILE_ENTRY_MAX_COUNT),
      constraints: z.array(CompanyProfileEntry).max(COMPANY_PROFILE_ENTRY_MAX_COUNT),
    })
    .strict()
    .superRefine((value, context) => {
      uniqueEntryKeys(value.products, "products", context);
      uniqueEntryKeys(value.customers, "customers", context);
      uniqueEntryKeys(value.goals, "goals", context);
      uniqueEntryKeys(value.constraints, "constraints", context);
      if (
        value.identity === null &&
        value.mission === null &&
        value.products.length === 0 &&
        value.customers.length === 0 &&
        value.goals.length === 0 &&
        value.constraints.length === 0
      ) {
        context.addIssue({
          code: "custom",
          message: "a company profile must contain at least one field",
        });
      }
      const contentBytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
      if (contentBytes > COMPANY_PROFILE_CONTENT_MAX_UTF8_BYTES) {
        context.addIssue({
          code: "custom",
          message: `company profile is ${contentBytes} UTF-8 bytes; limit is ${COMPANY_PROFILE_CONTENT_MAX_UTF8_BYTES}`,
        });
      }
    }),
);
export type CompanyProfileContent = z.infer<typeof CompanyProfileContent>;

export const CompanyProfileRevisionIntent = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "proposal"]),
);
export type CompanyProfileRevisionIntent = z.infer<typeof CompanyProfileRevisionIntent>;

export const CompanyProfileProvenanceSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human", "agent_admin", "durable_learning", "migration"]),
);
export type CompanyProfileProvenanceSource = z.infer<typeof CompanyProfileProvenanceSource>;

export const CompanyProfilePrincipalKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human_session", "agent_attempt", "service"]),
);
export type CompanyProfilePrincipalKind = z.infer<typeof CompanyProfilePrincipalKind>;

export const CompanyProfileActivationType = /* @__PURE__ */ defineSchema(() =>
  z.enum(["activate", "rollback"]),
);
export type CompanyProfileActivationType = z.infer<typeof CompanyProfileActivationType>;

export const CompanyProfileRevisionIdentity = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    revision: primitives.positiveInteger,
    contentHash: primitives.string.regex(/^[0-9a-f]{64}$/),
  }),
);
export type CompanyProfileRevisionIdentity = z.infer<typeof CompanyProfileRevisionIdentity>;

export const CompanyProfileRevision = /* @__PURE__ */ defineSchema(() =>
  CompanyProfileRevisionIdentity.extend({
    operationId: primitives.uuid,
    accountId: primitives.uuid,
    intent: CompanyProfileRevisionIntent,
    profile: CompanyProfileContent,
    provenance: z.object({
      source: CompanyProfileProvenanceSource,
      sourceId: primitives.nonEmptyString.max(COMPANY_PROFILE_SOURCE_ID_MAX_CHARS).nullable(),
    }),
    supersedesRevisionId: primitives.nullableUuid,
    createdBySubjectId: z.string().min(1).max(1_024),
    createdAt: primitives.dateTime,
  }),
);
export type CompanyProfileRevision = z.infer<typeof CompanyProfileRevision>;

export const CompanyProfileHead = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.uuid,
    revisionId: primitives.uuid,
    revision: primitives.positiveInteger,
    contentHash: primitives.string.regex(/^[0-9a-f]{64}$/),
    activationVersion: primitives.positiveInteger,
    activatedAt: primitives.dateTime,
  }),
);
export type CompanyProfileHead = z.infer<typeof CompanyProfileHead>;

export const CompanyProfileActivationEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    operationId: primitives.uuid,
    accountId: primitives.uuid,
    type: CompanyProfileActivationType,
    activationVersion: primitives.positiveInteger,
    oldRevision: CompanyProfileRevisionIdentity.nullable(),
    newRevision: CompanyProfileRevisionIdentity.nullable(),
    actorSubjectId: z.string().min(1).max(1_024),
    reason: primitives.nonEmptyString.max(COMPANY_PROFILE_REASON_MAX_CHARS),
    createdAt: primitives.dateTime,
  }),
);
export type CompanyProfileActivationEvent = z.infer<typeof CompanyProfileActivationEvent>;

export const CompanyProfileSnapshotEntry = /* @__PURE__ */ defineSchema(() =>
  CompanyProfileRevisionIdentity.extend({
    activationVersion: primitives.positiveInteger,
    activatedAt: primitives.dateTime,
    provenance: z.object({
      source: CompanyProfileProvenanceSource,
      sourceIdHash: primitives.string.regex(/^[0-9a-f]{64}$/).nullable(),
    }),
  }),
);
export type CompanyProfileSnapshotEntry = z.infer<typeof CompanyProfileSnapshotEntry>;

export const CompanyProfileSnapshot = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    turnId: primitives.uuid,
    attemptId: primitives.uuid,
    executionGeneration: primitives.positiveInteger,
    profile: CompanyProfileSnapshotEntry.nullable(),
    snapshotHash: primitives.string.regex(/^[0-9a-f]{64}$/),
    createdAt: primitives.dateTime,
  }),
);
export type CompanyProfileSnapshot = z.infer<typeof CompanyProfileSnapshot>;

export const ResolvedCompanyProfileSnapshot = /* @__PURE__ */ defineSchema(() =>
  CompanyProfileSnapshot.extend({
    profile: CompanyProfileSnapshotEntry.extend({ profile: CompanyProfileContent }).nullable(),
  }),
);
export type ResolvedCompanyProfileSnapshot = z.infer<typeof ResolvedCompanyProfileSnapshot>;

export const CompanyProfileListQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    afterRevision: z.coerce.number().int().positive().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  }),
);
export type CompanyProfileListQuery = z.infer<typeof CompanyProfileListQuery>;

export const CompanyProfileListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    current: CompanyProfileHead.nullable(),
    activeRevision: CompanyProfileRevision.nullable(),
    revisions: z.array(CompanyProfileRevision),
    activationEvents: z.array(CompanyProfileActivationEvent),
    nextAfterRevision: z.number().int().positive().nullable(),
  }),
);
export type CompanyProfileListResponse = z.infer<typeof CompanyProfileListResponse>;

export const UpdateCompanyProfileRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.optionalUuid,
    profile: CompanyProfileContent,
    expectedCurrentRevisionId: primitives.nullableUuid,
    expectedActivationVersion: primitives.nonnegativeInteger,
    reason: primitives.string.trim().min(1).max(COMPANY_PROFILE_REASON_MAX_CHARS),
  }),
);
export type UpdateCompanyProfileRequest = z.infer<typeof UpdateCompanyProfileRequest>;

export const ActivateCompanyProfileRevisionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.optionalUuid,
    expectedCurrentRevisionId: primitives.nullableUuid,
    expectedActivationVersion: primitives.nonnegativeInteger,
    reason: primitives.string.trim().min(1).max(COMPANY_PROFILE_REASON_MAX_CHARS),
  }),
);
export type ActivateCompanyProfileRevisionRequest = z.infer<
  typeof ActivateCompanyProfileRevisionRequest
>;

export const RollbackCompanyProfileRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.optionalUuid,
    targetRevisionId: primitives.uuid,
    expectedCurrentRevisionId: primitives.uuid,
    expectedActivationVersion: primitives.positiveInteger,
    reason: primitives.string.trim().min(1).max(COMPANY_PROFILE_REASON_MAX_CHARS),
  }),
);
export type RollbackCompanyProfileRequest = z.infer<typeof RollbackCompanyProfileRequest>;

export const CompanyProfileMutationResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    revision: CompanyProfileRevision.nullable(),
    head: CompanyProfileHead.nullable(),
    event: CompanyProfileActivationEvent.nullable(),
  }),
);
export type CompanyProfileMutationResponse = z.infer<typeof CompanyProfileMutationResponse>;

export const CompanyProfileAgentPolicyMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["off", "suggest", "automatic"]),
);
export type CompanyProfileAgentPolicyMode = z.infer<typeof CompanyProfileAgentPolicyMode>;

export const CompanyProfileAgentPolicy = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationId: primitives.uuid,
    mode: CompanyProfileAgentPolicyMode,
    version: primitives.nonnegativeInteger,
    updatedAt: primitives.string.datetime({ offset: true }),
    changed: primitives.optionalBoolean,
  }),
);
export type CompanyProfileAgentPolicy = z.infer<typeof CompanyProfileAgentPolicy>;

export const UpdateCompanyProfileAgentPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      mode: CompanyProfileAgentPolicyMode,
      expectedVersion: primitives.nonnegativeInteger,
      operationId: primitives.uuid,
    })
    .strict(),
);
export type UpdateCompanyProfileAgentPolicyRequest = z.infer<
  typeof UpdateCompanyProfileAgentPolicyRequest
>;

// z.lazy avoids an import cycle because HumanInputQuestion is declared in the
// root contracts module that re-exports this file.
export const CompanyProfileAgentHumanInputPrompt = /* @__PURE__ */ defineSchema(() =>
  z.object({
    questions: z.array(z.lazy(() => HumanInputQuestion)).length(1),
    allowSkip: z.literal(false),
  }),
);
export type CompanyProfileAgentHumanInputPrompt = z.infer<
  typeof CompanyProfileAgentHumanInputPrompt
>;

export const CompanyProfileDiffRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({ fromRevisionId: primitives.uuid, toRevisionId: primitives.uuid })
    .refine((value) => value.fromRevisionId !== value.toRevisionId, {
      path: ["toRevisionId"],
      message: "diff revisions must be different",
    }),
);
export type CompanyProfileDiffRequest = z.infer<typeof CompanyProfileDiffRequest>;

export const CompanyProfileDiffResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    from: CompanyProfileRevision,
    to: CompanyProfileRevision,
    format: z.literal("unified_json"),
    diff: primitives.string,
  }),
);
export type CompanyProfileDiffResponse = z.infer<typeof CompanyProfileDiffResponse>;

export const CompanyProfileConflictResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    code: z.literal("COMPANY_PROFILE_CONFLICT"),
    message: primitives.string,
    currentHead: CompanyProfileHead.nullable(),
  }),
);

export const CompanyProfileOperationReuseResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    code: z.literal("COMPANY_PROFILE_OPERATION_REUSED"),
    message: primitives.string,
  }),
);
