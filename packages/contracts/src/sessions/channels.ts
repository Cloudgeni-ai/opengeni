import { z } from "zod";
import * as primitives from "../primitives";
import { SessionAvatar } from "../bots";
import { defineSchema } from "../define-schema";

// Workspace-shared channels organize root sessions ("workstreams") by work
// type in the rail. Pure organizational metadata: filing a session into a
// channel never affects execution, authority, memory, or history.
// A project's description and avatar are its profile, the same display
// metadata a chat carries (see ./bots): shown to people in the sidebar and
// never part of an agent's context.
export const Channel = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    accountId: primitives.uuid,
    workspaceId: primitives.uuid,
    name: primitives.string,
    description: primitives.nullableString,
    /** Shown instead of the folder icon; absent from servers that predate it. */
    avatar: SessionAvatar.nullable().default(null),
    pinned: primitives.boolean,
    sortOrder: primitives.nonnegativeInteger,
    /**
     * Who sees it, like a chat: the workspace, or only its owner ("private",
     * Only me). Only its owner sees an Only me project, which holds only their
     * own Only me chats and Sites. Absent from servers that predate it.
     */
    visibility: z.enum(["private", "workspace"]).default("workspace"),
    createdBy: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type Channel = z.infer<typeof Channel>;

export const CreateChannelRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string.trim().min(1).max(80),
    description: z.string().max(2000).optional(),
    avatar: SessionAvatar.nullable().optional(),
    /**
     * Omitted, a person's project is shared with the workspace and an agent's
     * follows its chat: Only me when made in an Only me chat.
     */
    visibility: z.enum(["private", "workspace"]).optional(),
  }),
);

export type CreateChannelRequest = z.infer<typeof CreateChannelRequest>;

export const UpdateChannelRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string.trim().min(1).max(80).optional(),
    description: z.string().max(2000).nullable().optional(),
    /** null clears it; omitted keeps it. */
    avatar: SessionAvatar.nullable().optional(),
    pinned: primitives.optionalBoolean,
    /**
     * "workspace" shares the owner's Only me project with the workspace. A
     * shared project cannot be made Only me; only its owner, signed in,
     * changes it.
     */
    visibility: z.literal("workspace").optional(),
  }),
);

export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequest>;

/** Complete workspace project order. It is replaced atomically after a drag. */
export const ReorderChannelsRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ channelIds: z.array(primitives.uuid).min(1).max(200) }).strict(),
);

export type ReorderChannelsRequest = z.infer<typeof ReorderChannelsRequest>;

// Re-files one session (rail organization only). null moves it back to the
// unfiled inbox.
export const UpdateSessionChannelRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    channelId: primitives.nullableUuid,
  }),
);

export type UpdateSessionChannelRequest = z.infer<typeof UpdateSessionChannelRequest>;
