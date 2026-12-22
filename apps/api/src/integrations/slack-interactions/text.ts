import type { AccessGrant, FileResourceRef, HumanInputQuestion } from "@opengeni/contracts";
import { type ApiRouteDeps, resolveWorkspaceCatalogSettings } from "@opengeni/core";
import type {
  SlackInteraction,
  SlackInteractionActionKind,
  SlackInteractionInboxEntry,
} from "@opengeni/db";
import { createHash } from "node:crypto";
import type { ImportedSlackReactionImage } from "../../slack-reaction-files";
import type { OpenGeniSlackBotClient } from "../slack-bot/client";
import { slackTextAuthoredByInvoker } from "../slack-routing";

export const MAX_SLACK_TEXT_CHARS = 3_500;

export const MAX_SLACK_INPUT_CHARS = 8_000;

/** An inbox entry fails after this many attempts. */
export const INBOX_MAX_ATTEMPTS = 5;

export const SLACK_INTERACTION_BOT_SUBJECT_ID = "service:slack-interaction";

export const SLACK_ACTION_TTL_MS = 7 * 24 * 60 * 60_000;

export function slackChannelIsDirectMessage(channelId: string): boolean {
  return channelId.startsWith("D");
}

export async function withCatalogSettings(
  deps: ApiRouteDeps,
  grant: Pick<AccessGrant, "accountId" | "workspaceId">,
  /** The Slack entry whose text the message carries, when it sends one. */
  entry?: { triggerKind: string },
): Promise<ApiRouteDeps> {
  const catalogSourceSettings = deps.catalogSourceSettings ?? deps.settings;
  return {
    ...deps,
    // Repositories named in text the invoking person didn't write (a reaction
    // or message shortcut on someone else's message) attach nothing.
    ...(entry && !slackTextAuthoredByInvoker(entry.triggerKind)
      ? { messageRepositories: null }
      : {}),
    catalogSourceSettings,
    settings: (
      await resolveWorkspaceCatalogSettings(deps.db, catalogSourceSettings, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
      })
    ).settings,
  };
}

/**
 * The workspace line a message other than the first one carries.
 *
 * Only the previous format repeats it. A compact task states its workspace in
 * the first message's opening sentence, and every later task message is posted
 * in that message's thread, so repeating it would be noise.
 */
export function slackMessageWorkspaceLabel(
  interaction: Pick<SlackInteraction, "routedWorkspaceLabel" | "startMessageLine">,
): string | null {
  return interaction.startMessageLine === null ? interaction.routedWorkspaceLabel : null;
}

export type SlackReactionMessageContext = Awaited<
  ReturnType<OpenGeniSlackBotClient["reactionMessageContext"]>
>;

export type PreparedSlackReactionTask = Readonly<{
  resources: FileResourceRef[];
  attachments: ImportedSlackReactionImage[];
  omissionCodes: string[];
  omittedCount: number;
}>;

export const SLACK_ACTION_ID_BY_KIND: Record<SlackInteractionActionKind, string> = {
  approval_approve: "opengeni.approval.approve",
  approval_reject: "opengeni.approval.reject",
  human_input_select: "opengeni.human_input.select",
  human_input_skip: "opengeni.human_input.skip",
  session_status: "opengeni.session.status",
  session_pause: "opengeni.session.pause",
  session_resume: "opengeni.session.resume",
  shared_result_publish: "opengeni.shared_result.publish",
};

export function slackRequesterMention(
  interaction: Pick<SlackInteraction, "initiatingSlackUserId">,
) {
  return interaction.initiatingSlackUserId &&
    /^[UW][A-Z0-9]{1,63}$/.test(interaction.initiatingSlackUserId)
    ? `<@${interaction.initiatingSlackUserId}> `
    : "";
}

export function hasSecretQuestion(questions: readonly HumanInputQuestion[]): boolean {
  return questions.some((question) => question.kind === "secret");
}

export function slackRouteKey(channelId: string, threadTs: string) {
  return `${channelId}:${threadTs}`;
}

export function isDirectMessageShortcut(
  entry: Pick<SlackInteractionInboxEntry, "triggerKind" | "slackChannelId">,
) {
  return entry.triggerKind === "message_shortcut" && entry.slackChannelId.startsWith("D");
}

export function deterministicUuid(value: string) {
  const bytes = createHash("sha256").update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function boundedString(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= max
    ? value
    : null;
}

export function boundedText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_SLACK_INPUT_CHARS);
}

export function boundedOutput(value: string, limit = MAX_SLACK_TEXT_CHARS) {
  return value.length <= limit ? value : `${value.slice(0, limit - 20)}\n… output truncated`;
}

export function safePayloadText(payload: unknown, field: string) {
  const value = record(payload)?.[field];
  return typeof value === "string" ? boundedOutput(value) : "";
}
