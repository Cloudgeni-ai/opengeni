import { z } from "zod";
import * as primitives from "../primitives";
import { SessionAvatar, SessionDescription } from "../bots";
import { defineSchema } from "../define-schema";
import { LatencyMode } from "../models/latency";
import { Permission } from "../permissions";
import { ReasoningEffort } from "../reasoning-effort";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionExcludedMcpServerIds, ToolRef } from "../tools/tool-refs";

/**
 * Rename a chat or change its description or avatar. Only what is named
 * changes; null clears a description or avatar.
 */
export const UpdateSessionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      title: z.string().min(1).max(200).optional(),
      description: SessionDescription.nullable().optional(),
      avatar: SessionAvatar.nullable().optional(),
    })
    .refine(
      (value) =>
        value.title !== undefined || value.description !== undefined || value.avatar !== undefined,
      { message: "Name a title, description or avatar to change" },
    ),
);

export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequest>;

/** Explicit future defaults, not a message, wake, or queued-turn edit. */
export const SetSessionModelRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      model: z.string().min(1).max(512),
      reasoningEffort: ReasoningEffort,
      idempotencyKey: primitives.uuid,
    })
    .strict(),
);

export type SetSessionModelRequest = z.infer<typeof SetSessionModelRequest>;

export const SessionModelSettings = /* @__PURE__ */ defineSchema(() =>
  z.strictObject({
    model: z.string().min(1).max(512),
    reasoningEffort: ReasoningEffort,
    latencyMode: LatencyMode,
  }),
);

export type SessionModelSettings = z.infer<typeof SessionModelSettings>;

/** Replace the session defaults, optionally comparing fields from a session read. */
export const SetSessionModelSettingsRequest = /* @__PURE__ */ defineSchema(() =>
  SessionModelSettings.extend({
    expected: SessionModelSettings.partial().optional(),
    idempotencyKey: primitives.uuid,
  }),
);

export type SetSessionModelSettingsRequest = z.infer<typeof SetSessionModelSettingsRequest>;

export const SetSessionModelSettingsResponse = /* @__PURE__ */ defineSchema(() =>
  SessionModelSettings.extend({
    sessionId: primitives.uuid,
    effectiveFrom: z.literal("future_turns"),
    releasedCapacityWaitTurnId: primitives.uuid.nullable(),
  }),
);

export type SetSessionModelSettingsResponse = z.infer<typeof SetSessionModelSettingsResponse>;

/**
 * Replace the complete durable session tool policy, or explicitly opt back in
 * to current workspace defaults. MCP servers and individual Opengeni tools
 * advance atomically under one policy version.
 *
 * On a session that follows the built-in defaults, an `explicit` update that
 * repeats the shown `firstPartyMcpTools` with other `tools` is a connector edit
 * and leaves the built-in tools following (docs/mcp-surfaces.md).
 *
 * `firstPartyMcpPermissions`, when supplied, replaces the session's
 * first-party permission set under the same version, so a newly granted tool
 * and the permission it needs arrive together. The caller must hold every
 * permission; a child stays within its parent and an agent may only narrow.
 * Omission keeps the current set.
 */
export const UpdateSessionToolPolicyRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z
      .object({
        mode: z.literal("workspace_default"),
        // When supplied, edit only connector exclusions and preserve built-in tools.
        // Omission explicitly resets the complete policy to workspace defaults.
        excludedMcpServerIds: SessionExcludedMcpServerIds.optional(),
        firstPartyMcpPermissions: z.array(Permission).min(1).max(100).optional(),
        expectedVersion: primitives.positiveInteger,
      })
      .strict(),
    z
      .object({
        mode: z.literal("explicit"),
        tools: z.array(ToolRef).max(64),
        firstPartyMcpTools: z.array(FirstPartyMcpToolName),
        firstPartyMcpPermissions: z.array(Permission).min(1).max(100).optional(),
        expectedVersion: primitives.positiveInteger,
      })
      .strict(),
  ]),
);

export type UpdateSessionToolPolicyRequest = z.infer<typeof UpdateSessionToolPolicyRequest>;

/**
 * The person finished setup from a capability card the agent posted in this
 * chat (OAuth return, popup, API-key form, "use in this conversation"). The
 * server finds the latest card for this capability, checks the capability is
 * now usable in the chat and that the person has not written since, and then
 * wakes the agent once so it continues the request that needed it.
 *
 * `connectionId` instead names a connected account's own card (expired access,
 * or more access a tool needs) that the person just reconnected or allowed:
 * the server finds the latest card for that account and checks the account is
 * active with the access the card asked for.
 *
 * `alreadyDone` says the card found its setup already done when it loaded
 * (finished in another window, on another device, or after the card was
 * closed) while its chat still waited on it. The server then settles only
 * this chat, and only for the person the card asked.
 */
export const ContinueAfterCapabilitySetupRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    z
      .object({
        capabilityId: z.string().trim().min(1).max(512),
        alreadyDone: z.boolean().optional(),
      })
      .strict(),
    z
      .object({
        connectionId: z.string().trim().min(1).max(512),
        alreadyDone: z.boolean().optional(),
      })
      .strict(),
  ]),
);

export type ContinueAfterCapabilitySetupRequest = z.infer<
  typeof ContinueAfterCapabilitySetupRequest
>;

/** Why no continuation was sent. Each is a normal outcome, not an error. */
export const CapabilitySetupContinuationSkipReason = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    // No card for this capability was posted in this chat (for `alreadyDone`,
    // none the chat still waits on).
    "no_card",
    // The person already wrote after the card; their message carries on. Not
    // where decision cards are on and setup was just finished on the card.
    "later_message",
    // The capability is not yet usable in this chat.
    "not_ready",
    // This card completes through its own flow (it sends a message itself).
    "not_applicable",
    // The request that posted the card belongs to someone else, or the chat
    // has no request to continue.
    "not_requester",
    // The chat is closed or archived.
    "session_closed",
    // For `alreadyDone`: the chat no longer waits on the person, or the card
    // was too old to continue its agent and was only cleared.
    "not_waiting",
  ]),
);

export type CapabilitySetupContinuationSkipReason = z.infer<
  typeof CapabilitySetupContinuationSkipReason
>;

export const ContinueAfterCapabilitySetupResponse = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("outcome", [
    z
      .object({
        // `queued` the first time; `already_queued` for every repeat of the same card.
        outcome: z.enum(["queued", "already_queued"]),
        updateId: primitives.uuid,
      })
      .strict(),
    z
      .object({
        outcome: z.literal("not_needed"),
        reason: CapabilitySetupContinuationSkipReason,
      })
      .strict(),
  ]),
);

export type ContinueAfterCapabilitySetupResponse = z.infer<
  typeof ContinueAfterCapabilitySetupResponse
>;

/**
 * A member's personal pin preference for a session. `expectedVersion` is
 * optional: ordinary pin/unpin actions are idempotent last-write-wins, while a
 * client that has a known version can fail closed rather than overwrite a newer
 * action from another browser.
 */
export const UpdateSessionPinRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    pinned: primitives.boolean,
    expectedVersion: z.number().int().nonnegative().optional(),
  }),
);

export type UpdateSessionPinRequest = z.infer<typeof UpdateSessionPinRequest>;

/**
 * A member's durable follow-up state for one session. Reading the session does
 * not acknowledge it: `unread` changes only through this explicit mutation.
 * A foreground reader may provide `acknowledgedThroughSequence` with
 * `unread: false` so later server events remain unread instead of being
 * consumed by a delayed acknowledgement request.
 * `activelyWorking` is an independent personal label that survives read state.
 */
export const UpdateSessionAttentionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      unread: primitives.optionalBoolean,
      acknowledgedThroughSequence: z.number().int().nonnegative().optional(),
      activelyWorking: primitives.optionalBoolean,
      expectedVersion: z.number().int().nonnegative().optional(),
    })
    .strict()
    .refine((value) => value.unread !== undefined || value.activelyWorking !== undefined, {
      message: "unread or activelyWorking is required",
    })
    .refine((value) => value.acknowledgedThroughSequence === undefined || value.unread === false, {
      message: "acknowledgedThroughSequence requires unread false",
      path: ["acknowledgedThroughSequence"],
    }),
);

export type UpdateSessionAttentionRequest = z.infer<typeof UpdateSessionAttentionRequest>;

/**
 * Archive a root chat and its sub-chats for everyone (`archived: true`), or
 * bring it back (`archived: false`). A few seconds after archiving, the chat's
 * remaining work is stopped and its content moves to long-term storage; it
 * stays readable and searchable. Bringing it back within those seconds undoes
 * the Archive exactly; later, the chat and the sub-chats archived with it
 * become live again and stored content is restored in the background
 * (`retention.archive.restoring` until done). Archive is refused (409
 * `session_archive_blocked`, blockers of kind `active_sub_chat`) while a
 * sub-chat is still in use, unless every such sub-chat is listed in
 * `confirmActiveSubChats`. A chat marked keep-live refuses the same way
 * (blockers of kind `keep_live`) unless it is listed in `confirmKeepLive`.
 * Needs session control.
 */
export const UpdateSessionArchiveRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      archived: primitives.boolean,
      /**
       * Ids of sub-chats still in use that should be archived (and stopped)
       * too. Only after a refusal named them; ignored when unarchiving.
       */
      confirmActiveSubChats: z.array(primitives.uuid).max(1000).optional(),
      /**
       * Ids of chats marked keep-live (this one or its sub-chats) that a person
       * asked to archive. The mark stays, so a chat brought back is kept again.
       * Ignored when unarchiving.
       */
      confirmKeepLive: z
        .array(primitives.uuid)
        .max(1000)
        .optional()
        .describe("Only when a person asked to archive these kept chats: their ids."),
      /** Ignored; repeating an Archive changes nothing. Kept for older clients. */
      clientEventId: z.string().min(1).max(200).optional(),
      /** Ignored; there is one kind of archive. Kept for older clients. */
      mode: z.enum(["pause_and_archive", "hide_for_me"]).optional(),
      /** Ignored; archiving stops running work itself. Kept for older clients. */
      confirmPause: z.boolean().optional(),
      /** Ignored. Kept for older clients. */
      expectedVersion: z.number().int().nonnegative().optional(),
    })
    .strict(),
);

export type UpdateSessionArchiveRequest = z.infer<typeof UpdateSessionArchiveRequest>;

/**
 * Idle-session archive state (docs/session-storage-lifecycle.md). `archive` is
 * null while the session is live. An archived session keeps its readable
 * timeline but is read-only.
 */
export const SessionRetention = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Never archive this session, however long it stays idle. */
      keepLive: primitives.boolean,
      archive: z
        .object({
          state: z.enum(["archiving", "archived"]),
          archivedAt: primitives.nullableString,
          /** Someone restored the chat; its stored content is being put back. */
          restoring: z.literal(true).optional(),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);

export type SessionRetention = z.infer<typeof SessionRetention>;

export const UpdateSessionRetentionRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      keepLive: primitives.boolean,
    })
    .strict(),
);

export type UpdateSessionRetentionRequest = z.infer<typeof UpdateSessionRetentionRequest>;
