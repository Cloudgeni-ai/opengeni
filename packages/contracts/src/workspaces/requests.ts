import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { Workspace } from "./workspaces";

export const CreateWorkspaceRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accountId: primitives.optionalUuid,
    name: primitives.nonEmptyString,
    slug: z.string().min(1).optional(),
    externalSource: z.string().min(1).optional(),
    externalId: z.string().min(1).optional(),
    // White-label persona override for this workspace's agent. null/omitted uses
    // the deployment default template.
    agentInstructions: z.string().min(1).nullable().optional(),
  }),
);

export type CreateWorkspaceRequest = z.infer<typeof CreateWorkspaceRequest>;

export const EnsureWorkspaceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // Owning organization. An organization API key may omit it: the key's own
      // organization is the only one it can create workspaces in. Every other
      // caller (a human may belong to several organizations) must send it.
      accountId: primitives.optionalUuid,
      externalSource: primitives.string.trim().min(1).max(200),
      externalId: primitives.string.trim().min(1).max(1024),
      name: primitives.string.trim().min(1).max(200),
      slug: primitives.string.trim().min(1).max(200).optional(),
      // White-label persona override for this workspace's agent. null/omitted uses
      // the deployment default template.
      agentInstructions: z.string().min(1).nullable().optional(),
    })
    .strict(),
);

export type EnsureWorkspaceRequest = z.infer<typeof EnsureWorkspaceRequest>;

export const EnsureWorkspaceResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspace: Workspace,
      created: primitives.boolean,
    })
    .strict(),
);

export type EnsureWorkspaceResponse = z.infer<typeof EnsureWorkspaceResponse>;

export const UpdateWorkspaceRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      name: z.string().min(1).optional(),
      slug: z.string().min(1).nullable().optional(),
      // White-label persona override. Pass null to clear it back to the deployment
      // default; omit to leave it unchanged.
      agentInstructions: z.string().min(1).nullable().optional(),
    })
    .strict(),
);

export type UpdateWorkspaceRequest = z.infer<typeof UpdateWorkspaceRequest>;
