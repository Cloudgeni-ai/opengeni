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

/** Full access in a session's own workspace, as the viewer sees it. */
export const SessionWorkspaceAccess = /* @__PURE__ */ defineSchema(() =>
  z.object({
    active: primitives.boolean,
    grantedBy: z
      .object({ subjectId: primitives.string, name: primitives.nullableString })
      .nullable(),
    grantedAt: primitives.nullableString,
    /** While active: when it ends by itself, or null for no time limit. */
    expiresAt: primitives.nullableString,
    /**
     * The viewer may give it with their yes to one waiting action, in one
     * request that does both or neither. Left out where they can't, and by an
     * API that doesn't have that request.
     */
    withApproval: z.literal(true).optional(),
  }),
);

export type SessionWorkspaceAccess = z.infer<typeof SessionWorkspaceAccess>;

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
    /** The viewer may turn it off, here and in the workspace. */
    canRevoke: primitives.boolean,
    /**
     * Full access in this session's own workspace only: while `active`, changes
     * there run without asking and everything that reaches further asks. It
     * never makes `active` above true, and counts once that one is off. The
     * same people may give and end it. Null from an API that doesn't have it.
     */
    workspaceAccess: SessionWorkspaceAccess.nullable().default(null),
    /**
     * Full access the viewer gave this session that reached its time limit in
     * the last seven days, until they dismiss it or give it again; null
     * otherwise. `reach` says which: everywhere, or in the session's workspace.
     */
    ended: z
      .object({ reach: z.enum(["everywhere", "workspace"]), endedAt: primitives.string })
      .nullable()
      .default(null),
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

/**
 * How long a session's full access in its own workspace lasts from now: whole
 * hours, or null for no time limit, which is also what omitting it means.
 */
export const GrantSessionWorkspaceAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      durationHours: z
        .number()
        .int()
        .min(1)
        .max(MAX_SESSION_ADMIN_ACCESS_HOURS)
        .nullable()
        .default(null)
        .describe(
          "Hours until full access in the workspace ends by itself (1 to 720), or null for no time limit. Defaults to no time limit.",
        ),
    })
    .strict(),
);

export type GrantSessionWorkspaceAccessRequest = z.input<typeof GrantSessionWorkspaceAccessRequest>;

/**
 * Approve one waiting action and give the session full access in its workspace,
 * with no time limit: both, or neither. The same `clientEventId` again returns
 * what was recorded the first time.
 */
export const ApproveWithWorkspaceAccessRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      approvalId: z.string().min(1).max(1_000),
      clientEventId: z.string().min(1).max(200),
    })
    .strict(),
);

export type ApproveWithWorkspaceAccessRequest = z.infer<typeof ApproveWithWorkspaceAccessRequest>;

/**
 * The viewer's own choice for one workspace: whether sessions they start there
 * get full access in it from the start. It covers top-level sessions their own
 * agents create for them too, never anyone else's.
 */
export const SessionAccessDefault = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** The organization allows full access for sessions; without it the choice is off. */
    allowed: primitives.boolean,
    workspaceAccess: primitives.boolean,
  }),
);

export type SessionAccessDefault = z.infer<typeof SessionAccessDefault>;

export const UpdateSessionAccessDefaultRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceAccess: primitives.boolean.describe(
        "Whether sessions you start in this workspace get full access in it from the start.",
      ),
    })
    .strict(),
);

export type UpdateSessionAccessDefaultRequest = z.infer<typeof UpdateSessionAccessDefaultRequest>;
