import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/**
 * Where an organization machine or rig works: always in the workspace it was
 * connected from or made in (`homeWorkspaceId`), plus every shared workspace
 * of the organization (`allowedWorkspaceIds: null`) or the listed ones, and
 * members' Personal workspaces when `allowPersonalWorkspaces` is on, and every
 * workspace the organization's product manages (including ones it creates
 * later) when `allowManagedWorkspaces` is on (migration 1512; servers before
 * it omit the field). Only organization machines and rigs have it.
 */
export const OrganizationComputeReach = /* @__PURE__ */ defineSchema(() =>
  z.object({
    homeWorkspaceId: primitives.uuid,
    allowedWorkspaceIds: z.array(primitives.uuid).nullable(),
    allowPersonalWorkspaces: primitives.boolean,
    /** Absent (older servers) means off. */
    allowManagedWorkspaces: primitives.boolean.optional(),
  }),
);

export type OrganizationComputeReach = z.infer<typeof OrganizationComputeReach>;

/**
 * PUT /v1/workspaces/:workspaceId/machines/:enrollmentId/reach and
 * PUT /v1/workspaces/:workspaceId/rigs/:rigId/reach: an organization owner or
 * admin changes where an organization machine or rig works. The ids are the
 * organization's shared workspaces; its home workspace always has it.
 * `allowManagedWorkspaces` omitted keeps the current setting.
 */
export const UpdateOrganizationComputeReachRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      allowedWorkspaceIds: z.array(primitives.uuid).max(1000).nullable(),
      allowPersonalWorkspaces: primitives.boolean,
      allowManagedWorkspaces: primitives.boolean.optional(),
    })
    .strict(),
);

export type UpdateOrganizationComputeReachRequest = z.infer<
  typeof UpdateOrganizationComputeReachRequest
>;

/** The reach an organization machine or rig has after the change. */
export const OrganizationComputeReachResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ reach: OrganizationComputeReach }),
);

export type OrganizationComputeReachResponse = z.infer<typeof OrganizationComputeReachResponse>;

/**
 * An organization machine or rig, wherever it works: its name and where it
 * works, for Organization settings > Shared. Machines carry the id of their
 * sandbox, which machine pages open by.
 */
export const OrganizationComputeSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    name: primitives.string,
    sandboxId: primitives.uuid.nullable().optional(),
    reach: OrganizationComputeReach,
  }),
);

export type OrganizationComputeSummary = z.infer<typeof OrganizationComputeSummary>;

/**
 * GET /v1/workspaces/:workspaceId/organization-machines: every organization
 * machine, wherever it works, for organization owners and admins. `complete`
 * is always true; servers before migration 1272 could list only the ones that
 * work in the requested workspace and sent false.
 */
export const ListOrganizationMachinesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ machines: z.array(OrganizationComputeSummary), complete: primitives.boolean }),
);

export type ListOrganizationMachinesResponse = z.infer<typeof ListOrganizationMachinesResponse>;

/**
 * GET /v1/workspaces/:workspaceId/organization-rigs: every organization
 * sandbox environment, wherever it works, for organization owners and admins.
 * `complete` as for machines.
 */
export const ListOrganizationRigsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ rigs: z.array(OrganizationComputeSummary), complete: primitives.boolean }),
);

export type ListOrganizationRigsResponse = z.infer<typeof ListOrganizationRigsResponse>;
