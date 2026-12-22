import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { Permission } from "../permissions";

export const SlackUserLinkAccessRequestStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["prepared", "pending", "completed", "denied", "cancelled", "expired"]),
);

export type SlackUserLinkAccessRequestStatus = z.infer<typeof SlackUserLinkAccessRequestStatus>;

/**
 * Durable, token-free projection of one signed Slack identity-link intent.
 * The original bearer and its digest are deliberately absent from every
 * public response.
 */
export const SlackUserLinkAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    workspaceDisplayName: z.string().min(1).max(256).nullable(),
    subjectLabel: z.string().min(1).max(512).nullable(),
    status: SlackUserLinkAccessRequestStatus,
    version: primitives.positiveInteger,
    expiresAt: primitives.string.datetime({ offset: true }),
    requestedAt: primitives.string.datetime({ offset: true }).nullable(),
    decidedAt: primitives.string.datetime({ offset: true }).nullable(),
    completedAt: primitives.string.datetime({ offset: true }).nullable(),
    createdAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
    /**
     * The Slack account this request links, shown to the person linking while
     * it is prepared so they see whose account it is. Names it by display
     * name, real name and unique Slack username plus the Slack workspace, when
     * Slack says who it is.
     */
    slackAccountLabel: z.string().min(1).max(256).nullable().optional(),
    /**
     * Whether the person linking may link this Slack account now by confirming
     * it (`POST …/user-link-intents/:requestId/link` with this request's
     * `version`). Preparing a request never links it, so a link someone else
     * sent can't attach the sender's Slack account to whoever opens it.
     */
    canLink: z.boolean().optional(),
    /**
     * @deprecated Use `canLink` and `slackAccountLabel`. Set when `canLink` is
     * true because the person is a member of the organization without access
     * to the workspace.
     */
    organizationMemberLink: z
      .object({ slackAccountLabel: z.string().min(1).max(256).nullable() })
      .nullable()
      .optional(),
  }),
);

export type SlackUserLinkAccessRequest = z.infer<typeof SlackUserLinkAccessRequest>;

export const PrepareSlackUserLinkAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    linkToken: z.string().min(1).max(2_048),
  }),
);

export type PrepareSlackUserLinkAccessRequest = z.infer<typeof PrepareSlackUserLinkAccessRequest>;

export const SlackUserLinkAccessMutationRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedVersion: primitives.positiveInteger,
    idempotencyKey: primitives.string.trim().min(1).max(200),
  }),
);

export type SlackUserLinkAccessMutationRequest = z.infer<typeof SlackUserLinkAccessMutationRequest>;

export const ApproveSlackUserLinkAccessRequest = /* @__PURE__ */ defineSchema(() =>
  SlackUserLinkAccessMutationRequest.extend({
    role: primitives.string.trim().min(1).max(128).optional(),
    permissions: z.array(Permission).min(1),
  }),
);

export type ApproveSlackUserLinkAccessRequest = z.infer<typeof ApproveSlackUserLinkAccessRequest>;

export const ListSlackUserLinkAccessRequestsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    requests: z.array(SlackUserLinkAccessRequest),
  }),
);

export type ListSlackUserLinkAccessRequestsResponse = z.infer<
  typeof ListSlackUserLinkAccessRequestsResponse
>;
