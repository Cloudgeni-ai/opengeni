import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { Permission } from "../permissions";

// A person (or API key) with access to a workspace: one workspace_memberships
// row. `subjectId` is `user:<betterAuthUserId>` or `api_key:<id>`; the People
// surface lists the `user:` subjects (api_key subjects belong to API keys).
export const WorkspaceMember = /* @__PURE__ */ defineSchema(() =>
  z.object({
    subjectId: primitives.nonEmptyString,
    subjectLabel: primitives.nullableString,
    role: primitives.string,
    permissions: z.array(Permission),
    createdAt: primitives.string,
  }),
);

export type WorkspaceMember = z.infer<typeof WorkspaceMember>;

export const ListWorkspaceMembersResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    members: z.array(WorkspaceMember),
  }),
);

export type ListWorkspaceMembersResponse = z.infer<typeof ListWorkspaceMembersResponse>;

export const WorkspaceMemberCandidate = /* @__PURE__ */ defineSchema(() =>
  z.object({
    organizationMembershipId: primitives.uuid,
    subjectId: primitives.nonEmptyString,
    name: z.string().min(1).max(1024).nullable(),
    email: z.string().email().max(320).nullable(),
    organizationRole: z.enum(["owner", "admin", "member"]),
  }),
);

export type WorkspaceMemberCandidate = z.infer<typeof WorkspaceMemberCandidate>;

export const ListWorkspaceMemberCandidatesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    members: z.array(WorkspaceMemberCandidate).max(1000),
  }),
);

export type ListWorkspaceMemberCandidatesResponse = z.infer<
  typeof ListWorkspaceMemberCandidatesResponse
>;

export const AddWorkspaceMemberRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    // The candidate inventory exposes this opaque organization-local identifier.
    // Organization invitations stay in the organization-admin lifecycle.
    organizationMembershipId: primitives.uuid,
    role: z.string().min(1).optional(),
    permissions: z.array(Permission),
  }),
);

export type AddWorkspaceMemberRequest = z.infer<typeof AddWorkspaceMemberRequest>;

export const UpdateWorkspaceMemberRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    role: z.string().min(1).optional(),
    permissions: z.array(Permission),
  }),
);

export type UpdateWorkspaceMemberRequest = z.infer<typeof UpdateWorkspaceMemberRequest>;
