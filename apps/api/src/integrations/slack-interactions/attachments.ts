import type { ApiRouteDeps } from "@opengeni/core";
import type { SlackInteractionInboxEntry } from "@opengeni/db";
import {
  type ImportedSlackReactionImage,
  importSlackReactionImage,
} from "../../slack-reaction-files";
import { type OpenGeniSlackBotClient } from "../slack-bot/client";
import { SLACK_REACTION_IMAGE_MAX_BYTES } from "../slack-bot/files";
import { SlackBotProviderError } from "../slack-bot/api";
import type { PreparedSlackReactionTask } from "./text";

const MAX_SLACK_REACTION_IMAGES = 4;

const MAX_SLACK_REACTION_IMAGE_AGGREGATE_BYTES = 16 * 1024 * 1024;

export async function prepareSlackMessageAttachments(
  deps: ApiRouteDeps,
  client: OpenGeniSlackBotClient,
  entry: SlackInteractionInboxEntry,
  target: { accountId: string; workspaceId: string },
  exactFiles: readonly { id: string; name: string; title: string }[],
  authorizeSharedRead: (() => Promise<void>) | undefined,
  privateOwnerSubjectId: string | null,
): Promise<PreparedSlackReactionTask> {
  if (exactFiles.length === 0) {
    return { resources: [], attachments: [], omissionCodes: [], omittedCount: 0 };
  }
  const selected = exactFiles.slice(0, MAX_SLACK_REACTION_IMAGES);
  const omissionCodes: string[] = [];
  let omittedCount = Math.max(0, exactFiles.length - selected.length);
  if (omittedCount > 0) omissionCodes.push("attachment_limit");

  // Complete every provider authorization/file-share preflight before any
  // download or workspace mutation. A revocation or exact-channel failure
  // therefore leaves zero imported objects even when it affects a later file.
  const prepared = await client.prepareReactionImageDownloads({
    channelId: entry.slackChannelId,
    files: selected.map((file) => ({
      id: file.id,
      name: file.name,
      title: file.title,
    })),
    ...(authorizeSharedRead ? { authorizeSharedRead } : {}),
  });
  const downloaded: Awaited<ReturnType<OpenGeniSlackBotClient["downloadReactionImage"]>>[] = [];
  let aggregateBytes = 0;
  for (const image of prepared) {
    try {
      const value = await client.downloadReactionImage(image, authorizeSharedRead);
      if (
        value.bytes.byteLength > SLACK_REACTION_IMAGE_MAX_BYTES ||
        aggregateBytes + value.bytes.byteLength > MAX_SLACK_REACTION_IMAGE_AGGREGATE_BYTES
      ) {
        omittedCount += 1;
        omissionCodes.push("attachment_size_limit");
        continue;
      }
      aggregateBytes += value.bytes.byteLength;
      downloaded.push(value);
    } catch (error) {
      if (slackReactionAuthorizationFailure(error)) throw error;
      omittedCount += 1;
      omissionCodes.push(slackReactionOmissionCode(error));
    }
  }

  if (!deps.objectStorage) {
    return {
      resources: [],
      attachments: [],
      omissionCodes: [...omissionCodes, "storage_unavailable"],
      omittedCount: omittedCount + downloaded.length,
    };
  }
  const attachments: ImportedSlackReactionImage[] = [];
  for (const image of downloaded) {
    try {
      attachments.push(
        await importSlackReactionImage(
          { db: deps.db, objectStorage: deps.objectStorage },
          {
            accountId: target.accountId,
            workspaceId: target.workspaceId,
            connectionId: entry.connectionId,
            slackTeamId: entry.slackTeamId,
            slackChannelId: entry.slackChannelId,
            slackMessageTs: entry.slackMessageTs,
            privateOwnerSubjectId,
          },
          image,
          attachments.length + 1,
        ),
      );
    } catch {
      omittedCount += 1;
      omissionCodes.push("storage_failed");
    }
  }
  return {
    resources: attachments.map((attachment) => attachment.resource),
    attachments,
    omissionCodes,
    omittedCount,
  };
}

export function slackReactionAttachmentManifest(prepared: PreparedSlackReactionTask): string {
  return slackAttachmentManifest(
    prepared,
    "Imported reacted-message attachments",
    "reacted-message",
  );
}

export function slackAttachmentManifest(
  prepared: PreparedSlackReactionTask,
  heading: string,
  sourceLabel: string,
): string {
  const lines = prepared.attachments.map(
    (attachment, index) =>
      `${index + 1}. ${attachment.resource.mountPath} (${attachment.contentType}, ${attachment.sizeBytes} bytes)`,
  );
  const omission =
    prepared.omittedCount > 0
      ? `Some ${sourceLabel} attachments were omitted (${prepared.omittedCount}; ${
          [...new Set(prepared.omissionCodes)].slice(0, 4).join(", ") || "unavailable"
        }). Continue with the available attachments and text.`
      : "";
  if (lines.length === 0) return omission;
  return [
    `${heading} (Slack order; aligned to attached resources):`,
    ...lines,
    ...(omission ? [omission] : []),
  ].join("\n");
}

function slackReactionAuthorizationFailure(error: unknown): boolean {
  if (!(error instanceof SlackBotProviderError)) return true;
  return new Set([
    "account_inactive",
    "channel_not_found",
    "file_not_found",
    "file_not_shared_to_channel",
    "http_401",
    "http_403",
    "invalid_auth",
    "missing_scope",
    "not_authed",
    "not_in_channel",
    "slack_connect_unsupported",
    "token_revoked",
  ]).has(error.code);
}

function slackReactionOmissionCode(error: unknown): string {
  if (!(error instanceof SlackBotProviderError)) return "attachment_unavailable";
  if (error.code === "unsupported_file_type" || error.code === "file_content_type_mismatch") {
    return "unsupported_image";
  }
  if (error.code.includes("size")) return "attachment_size_limit";
  return "attachment_unavailable";
}
