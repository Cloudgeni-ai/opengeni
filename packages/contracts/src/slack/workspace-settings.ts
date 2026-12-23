import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

export const SlackReactionEmojiName = /* @__PURE__ */ defineSchema(() => z.literal("genie"));

export type SlackReactionEmojiName = z.infer<typeof SlackReactionEmojiName>;

export const WorkspaceSlackReactionChannelPolicy = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("bot_member") }).strict(),
    z
      .object({
        mode: z.literal("allowlist"),
        channelIds: z.array(primitives.string.trim().min(1).max(64)).max(100),
      })
      .strict(),
  ]),
);

export type WorkspaceSlackReactionChannelPolicy = z.infer<
  typeof WorkspaceSlackReactionChannelPolicy
>;

export const WorkspaceSlackReactionSummonSettings = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      enabled: primitives.boolean,
      emoji: SlackReactionEmojiName,
      channelPolicy: WorkspaceSlackReactionChannelPolicy,
    })
    .strict(),
);

export type WorkspaceSlackReactionSummonSettings = z.infer<
  typeof WorkspaceSlackReactionSummonSettings
>;

export const SlackReactionChannel = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).max(64),
    name: z.string().min(1).max(256).nullable(),
    isPrivate: primitives.boolean,
  }),
);

export type SlackReactionChannel = z.infer<typeof SlackReactionChannel>;

export const SlackReactionChannelListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    channels: z.array(SlackReactionChannel).max(200),
    nextCursor: z.string().max(1_024).nullable(),
  }),
);

export type SlackReactionChannelListResponse = z.infer<typeof SlackReactionChannelListResponse>;

/** Active, non-shared channels the bot belongs to, offered as a task's fixed destination. */
export const ScheduledTaskSlackChannelListResponse = SlackReactionChannelListResponse;

export type ScheduledTaskSlackChannelListResponse = SlackReactionChannelListResponse;

/** Where one Slack channel starts work. */
export const SlackChannelRoute = /* @__PURE__ */ defineSchema(() =>
  z.object({
    slackChannelId: z.string().min(1).max(64),
    targetWorkspaceId: primitives.uuid,
    // Unbounded like `Workspace.name` itself: a cap here would reject a row the
    // database happily holds.
    targetWorkspaceName: z.string().min(1).nullable(),
    /** Set when a Slack agent answers in this channel. */
    slackAgentId: primitives.nullableUuid.default(null),
    slackAgentName: z.string().min(1).nullable().default(null),
    source: z.enum(["picker", "admin"]),
    updatedAt: primitives.string,
  }),
);

export type SlackChannelRoute = z.infer<typeof SlackChannelRoute>;

export const SlackChannelRouteListResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Every stored route. Bounded in practice by the channels the bot is in. */
    routes: z.array(SlackChannelRoute),
    /**
     * Whether routing is switched on for this deployment. With it off the stored
     * routes are inert, so the surface says so instead of implying they apply.
     */
    routingEnabled: primitives.boolean,
  }),
);

export type SlackChannelRouteListResponse = z.infer<typeof SlackChannelRouteListResponse>;

export const UpdateSlackChannelRoutesRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connectionId: primitives.uuid,
    routes: z
      .array(
        z.object({
          slackChannelId: z.string().min(1).max(64),
          /** Null clears the route, so the channel asks once again. */
          targetWorkspaceId: primitives.nullableUuid,
          /**
           * A Slack agent that answers in this channel. Its own workspace must
           * equal `targetWorkspaceId`. Omitted or null: plain Opengeni.
           */
          slackAgentId: primitives.nullableUuid.optional(),
        }),
      )
      .max(200),
  }),
);

export type UpdateSlackChannelRoutesRequest = z.infer<typeof UpdateSlackChannelRoutesRequest>;

export const DEFAULT_WORKSPACE_SLACK_REACTION_SUMMON_SETTINGS = {
  enabled: false,
  emoji: "genie",
  channelPolicy: { mode: "bot_member" },
} as const satisfies WorkspaceSlackReactionSummonSettings;

/**
 * Per-workspace switches for the two Slack orchestration notices: a pointer
 * card when a child worker of a Slack-originated session blocks on human input
 * or a tool approval, and a one-line notice when that session's goal pauses for
 * budget or the continuation cap.
 *
 * Both are OFF unless this workspace explicitly turned them on. An unsolicited
 * Slack post is worse than a missed one, and the in-app rail and priority feed
 * already surface a blocked child, so an absent, malformed, or partially
 * invalid setting resolves to both disabled - see
 * `resolveWorkspaceSlackOrchestrationNoticeSettings`.
 *
 * Deliberately not `.strict()`: this is a KNOWN key of the stored settings bag,
 * so rejecting it rejects the whole bag and silently reverts memoryEnabled,
 * agentHumanInputEnabled, codexCompactionDefault, voiceInput, and the Slack
 * reaction shortcut to their defaults too. An unknown key here is a notice a
 * newer release added, and a rollback must not cost five unrelated settings.
 * An invalid VALUE still fails the bag, and therefore fails closed to silence.
 */
export const WorkspaceSlackOrchestrationNoticeSettings = /* @__PURE__ */ defineSchema(() =>
  z.object({
    childRequiresAction: primitives.optionalBoolean,
    goalPaused: primitives.optionalBoolean,
  }),
);

export type WorkspaceSlackOrchestrationNoticeSettings = z.infer<
  typeof WorkspaceSlackOrchestrationNoticeSettings
>;

/**
 * The resolved answer: every notice is an explicit boolean, never absent.
 * Spelled out rather than derived with `Required<>`, which would keep the
 * `| undefined` that the optional zod fields carry into their inferred type.
 */
export type ResolvedWorkspaceSlackOrchestrationNoticeSettings = {
  childRequiresAction: boolean;
  goalPaused: boolean;
};

export const DEFAULT_WORKSPACE_SLACK_ORCHESTRATION_NOTICE_SETTINGS = {
  childRequiresAction: false,
  goalPaused: false,
} as const satisfies ResolvedWorkspaceSlackOrchestrationNoticeSettings;
