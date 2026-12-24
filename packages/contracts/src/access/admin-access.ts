import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/**
 * What agents may do in the app for a person, organization-wide.
 * `sessionAdminAccessAllowed`: members may give a session they started their
 * own full access. Off by default; turning it off ends every session's full
 * access. `chatActionsAllowed`: in a chat a person started, the agent may do
 * what that person could do in the app's pages and settings, each change only
 * after the person confirms it in the chat. On by default.
 */
export const OrganizationAgentAdminAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    sessionAdminAccessAllowed: primitives.boolean,
    chatActionsAllowed: primitives.boolean,
    updatedAt: primitives.nullableString,
  }),
);

export type OrganizationAgentAdminAccess = z.infer<typeof OrganizationAgentAdminAccess>;

/** Change either choice; an omitted one stays as it is. */
export const UpdateOrganizationAgentAdminAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sessionAdminAccessAllowed: primitives.optionalBoolean,
      chatActionsAllowed: primitives.optionalBoolean,
    })
    .strict()
    .refine(
      (value) =>
        value.sessionAdminAccessAllowed !== undefined || value.chatActionsAllowed !== undefined,
      { message: "Change at least one setting." },
    ),
);

export type UpdateOrganizationAgentAdminAccessRequest = z.infer<
  typeof UpdateOrganizationAgentAdminAccessRequest
>;

/**
 * A session's admin access as the viewer sees it. While `active`, the agent
 * in this session can do what `grantedBy` can do, checked live on every
 * action.
 */
export const SessionAdminAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    active: primitives.boolean,
    grantedBy: z
      .object({ subjectId: primitives.string, name: primitives.nullableString })
      .nullable(),
    grantedAt: primitives.nullableString,
    /** While active: when it ends by itself, or null for no time limit. */
    expiresAt: primitives.nullableString.default(null),
    /** The organization allows admin access for sessions. */
    allowed: primitives.boolean,
    /**
     * The viewer may turn it on, or choose a new time limit while it is on: an
     * member, in person, on a session they started.
     */
    canGrant: primitives.boolean,
    /** The viewer may turn it off. */
    canRevoke: primitives.boolean,
  }),
);

export type SessionAdminAccess = z.infer<typeof SessionAdminAccess>;

/** The longest time limit for a session's admin access, in hours (30 days). */
export const MAX_SESSION_ADMIN_ACCESS_HOURS = 720;

/**
 * How long a session's admin access lasts from now: whole hours, or null for
 * no time limit. Omitted means one hour.
 */
export const GrantSessionAdminAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      durationHours: z
        .number()
        .int()
        .min(1)
        .max(MAX_SESSION_ADMIN_ACCESS_HOURS)
        .nullable()
        .default(1)
        .describe(
          "Hours until admin access ends by itself (1 to 720), or null for no time limit. Defaults to 1.",
        ),
    })
    .strict(),
);

export type GrantSessionAdminAccessRequest = z.input<typeof GrantSessionAdminAccessRequest>;
