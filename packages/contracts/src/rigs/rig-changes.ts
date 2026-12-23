import { z } from "zod";
import * as primitives from "../primitives";
import { ResourceAuthorityScope } from "../access/roles";
import { defineSchema } from "../define-schema";
import { OrganizationComputeReach } from "../machines/organization-compute";
import { RigCheck, RigVerificationHealth, RigVersion } from "./rigs";

export const Rig = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    scope: ResourceAuthorityScope,
    generation: primitives.positiveInteger,
    status: z.enum(["active", "revoked"]),
    name: primitives.string,
    description: primitives.nullableString,
    createdBy: primitives.nullableString,
    // The rig's currently-active version (present after create; nullable so a
    // partial/list read can omit it without a schema change).
    activeVersion: RigVersion.nullable(),
    // Summary for the currently active version. null only when there is no active
    // version; otherwise "unknown" means the active version has no verification.
    activeVersionHealth: RigVerificationHealth.nullable(),
    versionCount: primitives.nonnegativeInteger,
    createdAt: primitives.string,
    updatedAt: primitives.string,
    /** Where it works; present only for organization rigs. */
    reach: OrganizationComputeReach.nullable().optional(),
  }),
);

export type Rig = z.infer<typeof Rig>;

export const RigChangeKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["setup_append", "definition_edit"]),
);

export type RigChangeKind = z.infer<typeof RigChangeKind>;

export const RigChangeStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["proposed", "verifying", "merged", "rejected", "failed"]),
);

export type RigChangeStatus = z.infer<typeof RigChangeStatus>;

// A single check's outcome inside a verification run (populated in M4).
export const RigCheckResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string,
    command: primitives.string,
    exitCode: z.number().int().nullable(),
    output: z.string().optional(),
  }),
);

export type RigCheckResult = z.infer<typeof RigCheckResult>;

// The verification record a rig-CI run writes onto a change (M4). Open-ended
// (passthrough) so M4 can enrich it without a contracts break.
export const RigChangeVerification = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      startedAt: z.string().optional(),
      finishedAt: z.string().optional(),
      log: z.string().optional(),
      platformCheckResults: z.array(RigCheckResult).optional(),
      checkResults: z.array(RigCheckResult).optional(),
    })
    .passthrough(),
);

export type RigChangeVerification = z.infer<typeof RigChangeVerification>;

export const RigChange = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    rigId: primitives.uuid,
    baseVersionId: primitives.nullableUuid,
    kind: RigChangeKind,
    payload: z.record(primitives.string, z.unknown()),
    status: RigChangeStatus,
    proposedBy: primitives.nullableString,
    verification: RigChangeVerification.nullable(),
    resultVersionId: primitives.nullableUuid,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type RigChange = z.infer<typeof RigChange>;

// Rig setup payloads are transferred to sandboxes in bounded chunks. Keep the
// public definition limit independent from provider command-argument ceilings.
export const RIG_SETUP_SCRIPT_MAX_CHARS = 1024 * 1024;

export const CreateRigRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // Omitted remains the compatibility workspace-owned creation path.
    scope: ResourceAuthorityScope.default("workspace"),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    // Initial (version 1) content, inline.
    // Explicit Rig base images are temporarily disabled. Rigs always compose on
    // the deployment-owned platform sandbox image so Computer, Browser, Terminal,
    // and the stock runtime cannot be replaced by a user definition. Keep an
    // explicit never-field instead of silently stripping `image` from older
    // clients: callers must receive a validation error and remove the override.
    image: z.never().optional(),
    setupScript: primitives.string.max(RIG_SETUP_SCRIPT_MAX_CHARS).optional(),
    checks: z.array(RigCheck).max(100).default([]),
    credentialHooks: z.array(z.string().min(1).max(200)).max(50).default([]),
  }),
);

export type CreateRigRequest = z.infer<typeof CreateRigRequest>;

export const UpdateRigRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).nullable().optional(),
  }),
);

export type UpdateRigRequest = z.infer<typeof UpdateRigRequest>;
