import { z } from "zod";
import * as primitives from "../primitives";
import { defineSkillContractSchema } from "../installed-skills/session-skills";

const flag = /* @__PURE__ */ defineSkillContractSchema(() => z.literal(true).optional());

/**
 * What one chat adds to the totals of a chat list for one person. A field that
 * is absent adds nothing.
 */
export const SessionListChatCount = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    id: primitives.uuid,
    running: flag,
    queued: flag,
    failed: flag,
    /** Idle until its own wake-up. */
    waiting: flag,
    /** Waits for a person: a question no agent holds, or a connection card. */
    needsPerson: flag,
    attentionSince: z.string().datetime().optional(),
    /** Unread, and not a failure its parent agent already took over. */
    unread: flag,
    activeWork: flag,
    /**
     * The revision of the pause that holds it, its own or inherited; null when
     * none does. Absent on a sub-chat in a tree: the same as its top-level chat.
     */
    pauseRevision: z.number().nullable().optional(),
    /** Held by a pause with work left to do. */
    pausedWork: flag,
    /** Pinned; on a sub-chat also when it is below a pinned sub-chat. */
    pinned: flag,
  }),
);

export type SessionListChatCount = z.infer<typeof SessionListChatCount>;

export type SessionListChatPause = Pick<SessionListChatCount, "pauseRevision">;

/** What a listed top-level chat adds besides its {@link SessionListChatCount}. */
const TopLevelFacts = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    channelId: primitives.nullableUuid,
    /** Only for a conversation that runs inside a Site. */
    siteId: primitives.optionalUuid,
    scheduledTaskId: z.string().optional(),
    /** It asks for this person itself; its sub-chats may also. */
    needsYou: flag,
  }),
);

/** One listed top-level chat with its sub-chats. */
export const SessionListTreeCount = /* @__PURE__ */ defineSkillContractSchema(() =>
  TopLevelFacts.extend({
    root: SessionListChatCount,
    /** Every sub-chat, at any depth. */
    descendants: primitives.nonnegativeInteger,
    /** The direct ones. */
    children: primitives.nonnegativeInteger,
    /** The sub-chats that add more than being there. */
    chats: z.array(SessionListChatCount),
    /** The sub-chats created after `after`, which a later answer may name as new. */
    recent: z.array(primitives.uuid),
  }),
);

export type SessionListTreeCount = z.infer<typeof SessionListTreeCount>;

/**
 * What a chat list's totals are summed from, instead of the totals. Answers
 * `counts`: every listed tree, or the named chats and trees.
 */
export const SessionListCounts = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    /** Opaque; send it back with every request that builds on this answer. */
    after: primitives.string,
    /**
     * Stands for the Sites whose conversations this person hides from the list.
     * Another value than the complete answer gave: read `all` again.
     */
    hiddenSites: primitives.string,
    trees: z.array(SessionListTreeCount),
    /**
     * The named chats as they are now, and the sub-chats whose numbers depend
     * on them. `pauseRevision` is always given here.
     */
    changed: z.array(
      z.object({
        rootId: primitives.uuid,
        chat: SessionListChatCount,
        /** Only for a top-level chat. */
        top: TopLevelFacts.optional(),
        /** A direct sub-chat of its top-level chat. */
        direct: flag,
        /** It has sub-chats. */
        parent: flag,
        /** Created after `after`. */
        recent: flag,
      }),
    ),
    /**
     * The named chats this list doesn't hold (any more): archived, moved,
     * deleted or out of reach. `rootId` is null when the server can't say
     * which tree it was in.
     */
    gone: z.array(z.object({ id: primitives.uuid, rootId: primitives.nullableUuid })),
  }),
);

export type SessionListCounts = z.infer<typeof SessionListCounts>;

/**
 * `all`, or the chats that changed and the trees to read again, for a client
 * that builds on the answer which gave `after`.
 */
export type SessionListCountsRequest =
  | "all"
  | { after: string; changed: readonly string[]; trees: readonly string[] };
