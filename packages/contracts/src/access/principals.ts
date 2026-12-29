import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { OrganizationAccessPolicy, OrganizationWorkspaceScope } from "../organization-access";
import { Permission } from "../permissions";
import { ProductAccessMode } from "./deployment-modes";
import { AccountRole } from "./roles";

const turnInitiatorIdentityFields = {
  subjectId: primitives.nonEmptyString,
  /** Immutable display snapshot; never an authorization input. */
  label: z.string().min(1).optional(),
} as const;

/** Reserved creator/initiator id used only by legacy-row migration defaults. */
export const UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID = "unattributed-legacy" as const;

/**
 * A named machine/service principal asserted by a trusted embedding host. This
 * deliberately excludes `kind: "subject"`: a delegated service assertion may
 * describe causal machine work, but it is not a generic human-impersonation
 * mechanism. The authenticated grant remains the authorization boundary.
 */
export const ServiceTurnInitiator = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.literal("service"),
    subjectId: z
      .string()
      .min(1)
      .max(1024)
      .refine((value) => value !== UNATTRIBUTED_LEGACY_INITIATOR_SUBJECT_ID, {
        message: "unattributed-legacy is reserved for migrated rows",
      }),
    /** Immutable display snapshot; never an authorization input. */
    label: z.string().min(1).max(256).optional(),
  }),
);

export type ServiceTurnInitiator = z.infer<typeof ServiceTurnInitiator>;

/**
 * Immutable, non-secret provenance captured with an initiator. This is audit
 * context (for example an external occurrence id), not a second identity or
 * authorization surface.
 */
export const TurnInitiatorContext = /* @__PURE__ */ defineSchema(() =>
  z.record(primitives.string, z.unknown()),
);

export type TurnInitiatorContext = z.infer<typeof TurnInitiatorContext>;

/**
 * Set (to `true`) on the initiator context of work a person sent with a
 * credential limited to selected workspaces, and carried by everything that
 * work starts. It only restricts: such work never uses a chat's full access.
 */
export const LIMITED_CREDENTIAL_CONTEXT_KEY = "opengeniLimitedCredential";

/** Initiator context keys only Opengeni writes; they carry provenance and authority. */
export const reservedServiceTurnInitiatorContextKeys: ReadonlySet<string> = new Set([
  "backfill",
  "credentialRestriction",
  "label",
  LIMITED_CREDENTIAL_CONTEXT_KEY,
  "provenanceError",
  "opengeniSiteAuthConnectionId",
  "opengeniSiteAuthMaintenanceOperationId",
  "via",
  "viaTruncated",
]);

/** Bounded host provenance that cannot forge Opengeni-owned lineage fields. */
export const ServiceTurnInitiatorContext = /* @__PURE__ */ defineSchema(() =>
  TurnInitiatorContext.superRefine((value, ctx) => {
    for (const key of reservedServiceTurnInitiatorContextKeys) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is reserved Opengeni initiator context`,
        });
      }
    }
    try {
      if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 4096) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "service initiator context exceeds 4096 UTF-8 bytes",
        });
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "service initiator context must be JSON-serializable",
      });
    }
  }),
);

export type ServiceTurnInitiatorContext = z.infer<typeof ServiceTurnInitiatorContext>;

export const DelegatedAccessPrincipalKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["human_session", "agent_attempt", "service"]),
);

export type DelegatedAccessPrincipalKind = z.infer<typeof DelegatedAccessPrincipalKind>;

export const AccessPrincipalKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([...DelegatedAccessPrincipalKind.options, "api_key", "configured_key"]),
);

export type AccessPrincipalKind = z.infer<typeof AccessPrincipalKind>;

export const AccountGrant = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.uuid,
    subjectId: primitives.nonEmptyString,
    subjectLabel: z.string().optional(),
    role: AccountRole.optional(),
    permissions: z.array(Permission),
    metadata: z.record(primitives.string, z.unknown()).optional(),
  }),
);

export type AccountGrant = z.infer<typeof AccountGrant>;

export const AccessGrant = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    accountId: primitives.uuid,
    subjectId: primitives.nonEmptyString,
    subjectLabel: z.string().optional(),
    permissions: z.array(Permission),
    /** Explicit policies do not expand workspace:admin into unselected permissions. */
    permissionMode: z.enum(["legacy", "explicit"]).optional(),
    // Trusted principal provenance. Delegated grants copy this from the signed
    // token claim; managed/local grants derive it from their authenticated path.
    principalKind: AccessPrincipalKind.optional(),
    metadata: z.record(primitives.string, z.unknown()).optional(),
    // Optional trusted causal principal for a command submitted by an embedding
    // host. Authorization still uses subjectId + permissions above.
    serviceInitiator: ServiceTurnInitiator.optional(),
    serviceInitiatorContext: ServiceTurnInitiatorContext.optional(),
  }),
);

export type AccessGrant = z.infer<typeof AccessGrant>;

/**
 * Organization API key access tier. `full` keys administer the organization
 * (create workspaces, mint keys, run sessions in every shared workspace);
 * `read` keys only inventory shared workspaces and read their sessions, events,
 * and files. Developer setup keys configure workspaces and budgets without key
 * management or credential delegation. The tier is derived from stored permissions, never
 * stored separately: a key whose permissions omit `workspace:admin` is `read`.
 */
export const OrganizationApiKeyAccess = /* @__PURE__ */ defineSchema(() =>
  z.enum(["full", "read", "developer_setup"]),
);

export type OrganizationApiKeyAccess = z.infer<typeof OrganizationApiKeyAccess>;

/** Informational projection of direct API-key authority, not an authorization grant. */
export const AccessCredential = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["organization_api_key", "workspace_api_key"]),
    /** Organization access tier; workspace keys instead carry explicit permissions. */
    access: OrganizationApiKeyAccess.optional(),
    accountId: primitives.uuid,
    /** Null for organization keys: authority applies to all same-organization shared workspaces. */
    workspaceId: primitives.nullableUuid,
    /**
     * Workspace permissions resolved by authorization, including wildcard expansion.
     * A full organization key can provision workspaces, members and asUser sessions;
     * user requests still require user authority. Personal workspaces are excluded
     * from organization-key authority. Account permissions remain in accountGrants.
     */
    effectiveWorkspacePermissions: z.array(Permission),
    policy: OrganizationAccessPolicy.optional(),
    workspaceScope: OrganizationWorkspaceScope.optional(),
    note: primitives.string,
  }),
);

export type AccessCredential = z.infer<typeof AccessCredential>;

export const AccessContext = /* @__PURE__ */ defineSchema(() =>
  z.object({
    mode: ProductAccessMode,
    subjectId: primitives.nonEmptyString,
    subjectLabel: z.string().optional(),
    accountGrants: z.array(AccountGrant),
    workspaceGrants: z.array(AccessGrant),
    defaultAccountId: primitives.nullableUuid,
    defaultWorkspaceId: primitives.nullableUuid,
    /** Direct API-key authority only; omitted for human, delegated and asUser contexts. */
    credential: AccessCredential.optional(),
  }),
);

export type AccessContext = z.infer<typeof AccessContext>;

/**
 * The principal whose authority accepted a session or turn. `subjectId` is an
 * opaque host/standalone identity and therefore must never encode `kind` by
 * convention: embedding hosts own their subject namespace.
 */
export const TurnInitiator = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.enum(["subject", "service"]),
    ...turnInitiatorIdentityFields,
  }),
);

export type TurnInitiator = z.infer<typeof TurnInitiator>;
