import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { ConnectionKind } from "./connections/connections";
import { SessionTenancyVisibility } from "./access/user-resources";

export const ConnectionAuthoritySelectionSource = /* @__PURE__ */ defineSchema(() =>
  z.enum(["explicit_workspace", "sender"]),
);
export type ConnectionAuthoritySelectionSource = z.infer<typeof ConnectionAuthoritySelectionSource>;

export const ConnectionUseSelectionSource = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9](?:[a-z0-9._:-]*[a-z0-9])?$/u),
);
export type ConnectionUseSelectionSource = z.infer<typeof ConnectionUseSelectionSource>;

const AcceptedConnectionWork = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("turn"),
        turnId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        kind: z.literal("scheduled_task"),
        taskId: primitives.uuid,
        taskAuthorityRevision: primitives.positiveInteger,
        runId: primitives.uuid,
      })
      .strict(),
  ]),
);

/**
 * Internal, credential-free authority frozen when work is accepted. Personal
 * owner identity is retained only for live authorization and usage/audit
 * attribution; it is never part of the public delegation envelope.
 */
export const ConnectionUseAuthoritySnapshot = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      organizationId: primitives.uuid,
      originWorkspaceId: primitives.uuid,
      targetWorkspaceId: primitives.uuid,
      targetSessionId: primitives.uuid,
      targetSessionVisibility: SessionTenancyVisibility,
      targetSessionAuthorityEpoch: primitives.positiveInteger,
      acceptedWork: AcceptedConnectionWork,
      connectionId: primitives.uuid,
      connectionGeneration: primitives.positiveInteger,
      connectionStatus: z.literal("active"),
      providerDomain: z.string().min(1).max(2048),
      connectionKind: ConnectionKind,
      scope: z.enum(["workspace", "user"]),
      ownerSubjectId: z.string().min(1).max(512).nullable(),
      ownerOrganizationMembershipId: primitives.nullableUuid,
      ownerMembershipAuthorizationRevision: z.number().int().positive().nullable().default(null),
      authoritySource: ConnectionAuthoritySelectionSource,
      selectionSources: z.array(ConnectionUseSelectionSource).min(1).max(128),
      userDelegation: z.null(),
    })
    .strict()
    .superRefine((value, context) => {
      const ownedBySubject = value.scope !== "workspace";
      const delegated = value.scope === "user";
      if (ownedBySubject !== (value.ownerSubjectId !== null)) {
        context.addIssue({
          code: "custom",
          path: ["ownerSubjectId"],
          message: "personal connections retain an owner subject",
        });
      }
      if (delegated !== (value.ownerOrganizationMembershipId !== null)) {
        context.addIssue({
          code: "custom",
          path: ["ownerOrganizationMembershipId"],
          message: "only user connections retain an owner membership",
        });
      }
      if (delegated !== (value.ownerMembershipAuthorizationRevision !== null)) {
        context.addIssue({
          code: "custom",
          path: ["ownerMembershipAuthorizationRevision"],
          message: "only user connections retain an owner membership revision",
        });
      }
      if (delegated && value.authoritySource !== "sender") {
        context.addIssue({
          code: "custom",
          path: ["authoritySource"],
          message: "user connections require authenticated sender provenance",
        });
      }
      if (!delegated && value.authoritySource === "sender") {
        context.addIssue({
          code: "custom",
          path: ["authoritySource"],
          message: "workspace connections cannot claim sender provenance",
        });
      }
      if (!delegated && value.originWorkspaceId !== value.targetWorkspaceId) {
        context.addIssue({
          code: "custom",
          path: ["originWorkspaceId"],
          message: "workspace connections must be owned by the target workspace",
        });
      }
    }),
);
export type ConnectionUseAuthoritySnapshot = z.infer<typeof ConnectionUseAuthoritySnapshot>;

export const ConnectionUseDenialReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "tenant_mismatch",
    "workspace_access_inactive",
    "session_inactive",
    "session_identity_changed",
    "session_visibility_changed",
    "session_authority_epoch_changed",
    "accepted_attempt_authority_required",
    "accepted_snapshot_digest_changed",
    "connection_missing",
    "connection_identity_changed",
    "connection_generation_changed",
    "connection_status_inactive",
    "connection_owner_changed",
    "owner_membership_inactive",
    "authority_missing",
    "authority_identity_changed",
    "authority_generation_changed",
    "authority_status_inactive",
    "grant_missing",
    "grant_identity_changed",
    "grant_generation_changed",
    "grant_status_inactive",
    "grant_expired",
    "grant_already_consumed",
  ]),
);
export type ConnectionUseDenialReason = z.infer<typeof ConnectionUseDenialReason>;

const ConnectionUseAttributionFields = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      organizationId: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.uuid,
      connectionId: primitives.uuid,
      connectionGeneration: primitives.positiveInteger,
      scope: z.enum(["workspace", "user", "legacy_user"]),
      ownerSubjectId: z.string().min(1).max(512).nullable(),
      authorityId: primitives.nullableUuid,
      grantId: primitives.nullableUuid,
    })
    .strict(),
);

function refineConnectionUseAttribution(
  value: z.infer<typeof ConnectionUseAttributionFields>,
  context: z.RefinementCtx,
): void {
  const personal = value.scope !== "workspace";
  for (const field of ["ownerSubjectId"] as const) {
    if (personal !== (value[field] !== null)) {
      context.addIssue({
        code: "custom",
        path: [field],
        message: personal
          ? `personal attribution requires ${field}`
          : `workspace attribution cannot carry ${field}`,
      });
    }
  }
  const owned = value.scope === "user";
  for (const field of ["authorityId"] as const) {
    if (owned !== (value[field] !== null)) {
      context.addIssue({
        code: "custom",
        path: [field],
        message: owned
          ? `personal attribution requires ${field}`
          : `non-personal attribution cannot carry ${field}`,
      });
    }
  }
  if (!owned && value.grantId !== null) {
    context.addIssue({
      code: "custom",
      path: ["grantId"],
      message: "only historical personal attribution can carry a grant",
    });
  }
}

/** Metadata-only attribution emitted after pre-use authorization. */
export const ConnectionUseAttribution = /* @__PURE__ */ defineSchema(() =>
  ConnectionUseAttributionFields.extend({
    scope: z.enum(["workspace", "user"]),
    grantId: z.null(),
  }).superRefine(refineConnectionUseAttribution),
);
export type ConnectionUseAttribution = z.infer<typeof ConnectionUseAttribution>;

export const ConnectionUseAuditFact = /* @__PURE__ */ defineSchema(() =>
  ConnectionUseAttributionFields.extend({
    outcome: z.enum(["authorized", "denied"]),
    denialReason: ConnectionUseDenialReason.nullable(),
    occurredAt: primitives.string.datetime({ offset: true }),
  }).superRefine((value, context) => {
    refineConnectionUseAttribution(value, context);
    if ((value.outcome === "denied") !== (value.denialReason !== null)) {
      context.addIssue({
        code: "custom",
        path: ["denialReason"],
        message: "only denied connection use carries a denial reason",
      });
    }
  }),
);
export type ConnectionUseAuditFact = z.infer<typeof ConnectionUseAuditFact>;

export const ConnectionUseAuthorizationResult = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("status", [
    z.object({ status: z.literal("authorized"), attribution: ConnectionUseAttribution }).strict(),
    z.object({ status: z.literal("denied"), reason: ConnectionUseDenialReason }).strict(),
  ]),
);
export type ConnectionUseAuthorizationResult = z.infer<typeof ConnectionUseAuthorizationResult>;
