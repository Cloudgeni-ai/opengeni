import { createHash } from "node:crypto";
import { MAX_PROJECTED_TEXT, boundedSlackString, slackArray } from "./api";
import { projectFile } from "./files";
import { recordOrNull, stringOrEmpty } from "@opengeni/contracts/values";

const MAX_SLACK_BLOCKS = 50;

const MAX_SLACK_BLOCK_BYTES = 32 * 1024;

export type SlackMessageBlock =
  | {
      type: "section";
      block_id?: string;
      text: { type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean };
      accessory?: { type: "image"; image_url: string; alt_text: string };
    }
  | {
      type: "actions";
      block_id: string;
      elements: Array<
        | {
            type: "button";
            action_id: string;
            value: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            /** A link button: Slack opens it and still sends the action. */
            url?: string;
            style?: "primary" | "danger";
          }
        | {
            type: "static_select";
            action_id: string;
            placeholder: { type: "plain_text"; text: string; emoji?: boolean };
            option_groups: Array<{
              label: { type: "plain_text"; text: string; emoji?: boolean };
              options: Array<{
                text: { type: "plain_text"; text: string; emoji?: boolean };
                value: string;
              }>;
            }>;
          }
      >;
    }
  | {
      type: "context";
      block_id?: string;
      elements: Array<{ type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean }>;
    }
  | { type: "divider" };

export type SlackHomeBlock =
  | {
      type: "header";
      block_id?: string;
      text: { type: "plain_text"; text: string; emoji?: boolean };
    }
  | {
      type: "section";
      block_id?: string;
      text: { type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean };
      accessory?:
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            url: string;
          }
        | { type: "image"; image_url: string; alt_text: string };
    }
  | {
      type: "context";
      block_id?: string;
      elements: Array<{ type: "mrkdwn" | "plain_text"; text: string; emoji?: boolean }>;
    }
  | {
      type: "actions";
      block_id: string;
      elements: Array<
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            url: string;
            style?: "primary" | "danger";
          }
        | {
            type: "button";
            action_id: string;
            text: { type: "plain_text"; text: string; emoji?: boolean };
            value: string;
            style?: "primary" | "danger";
          }
      >;
    }
  | { type: "divider" };

export function projectMessage(value: unknown) {
  const message = recordOrNull(value) ?? {};
  return {
    timestamp: boundedSlackString(message.ts, 64),
    userId: boundedSlackString(message.user, 64),
    botId: boundedSlackString(message.bot_id, 64),
    /** The app or bot name Slack shows for an app-posted message; empty otherwise. */
    botName: slackMessageBotName(message),
    threadTimestamp: boundedSlackString(message.thread_ts, 64),
    text: slackMessageText(message).slice(0, MAX_PROJECTED_TEXT),
    files: slackArray(message.files)
      .map(projectFile)
      .filter((file): file is NonNullable<typeof file> => file !== null),
  };
}

const MAX_SLACK_BOT_NAME = 80;

/** A bot message's own name (`username`), else its app's profile name, on one line. */
export function slackMessageBotName(message: Record<string, unknown>): string {
  const name =
    stringOrEmpty(message.username).trim() ||
    stringOrEmpty(recordOrNull(message.bot_profile)?.name);
  return name.replace(/\s+/gu, " ").trim().slice(0, MAX_SLACK_BOT_NAME);
}

/**
 * What a message says. Apps often put their content in attachments or blocks
 * and leave `text` empty or as a short fallback, so those parts are added when
 * they say something the text doesn't.
 */
export function slackMessageText(message: Record<string, unknown>): string {
  const text = stringOrEmpty(message.text).trim();
  const parts = text ? [text] : slackBlockTexts(message.blocks);
  for (const value of slackArray(message.attachments)) {
    const attachment = recordOrNull(value);
    if (!attachment) continue;
    const fields = slackArray(attachment.fields).flatMap((entry) => {
      const field = recordOrNull(entry);
      const title = stringOrEmpty(field?.title).trim();
      const fieldValue = stringOrEmpty(field?.value).trim();
      return fieldValue ? [title ? `${title}: ${fieldValue}` : fieldValue] : [];
    });
    const content = [
      stringOrEmpty(attachment.pretext).trim(),
      stringOrEmpty(attachment.title).trim(),
      stringOrEmpty(attachment.text).trim(),
      ...fields,
      ...slackBlockTexts(attachment.blocks),
    ].filter(Boolean);
    const fallback = stringOrEmpty(attachment.fallback).trim();
    parts.push(...(content.length > 0 ? content : fallback ? [fallback] : []));
  }
  const unique: string[] = [];
  for (const part of parts) if (!unique.includes(part)) unique.push(part);
  return unique.join("\n");
}

/** The readable text of section, header and context blocks. */
function slackBlockTexts(value: unknown): string[] {
  const blockText = (entry: unknown) => stringOrEmpty(recordOrNull(entry)?.text).trim();
  return slackArray(value).flatMap((entry) => {
    const block = recordOrNull(entry);
    if (!block) return [];
    const own = recordOrNull(block.text) ? blockText(block.text) : "";
    const fields = slackArray(block.fields).map(blockText);
    const elements =
      block.type === "context" ? slackArray(block.elements).map(blockText) : ([] as string[]);
    return [own, ...fields, ...elements].filter(Boolean);
  });
}

/**
 * Slack action IDs are unique within a block. Keep the logical card untouched
 * for the durable request digest, and partition repeated actions only on the
 * provider wire. In particular, a legacy invalid_blocks receipt can retry with
 * its original operation ID and digest; completed/uncertain posts keep their
 * existing replay/reconciliation path. Values and action IDs remain exact.
 */
export function slackMessageWireBlocks(
  blocks: SlackMessageBlock[] | undefined,
): SlackMessageBlock[] | undefined {
  if (!blocks) return undefined;
  const wire = blocks.flatMap((block, index): SlackMessageBlock[] => {
    if (
      block.type !== "actions" ||
      new Set(block.elements.map((e) => e.action_id)).size === block.elements.length
    )
      return [block];
    const id = createHash("sha256").update(`${index}:${block.block_id}`).digest("hex").slice(0, 24);
    return block.elements.map((element, position) => ({
      type: "actions",
      block_id: `opengeni_wire_${id}_${position}`,
      elements: [element],
    }));
  });
  return validateSlackMessageBlocks(wire);
}

export function validateSlackMessageBlocks(
  blocks: SlackMessageBlock[] | undefined,
): SlackMessageBlock[] | undefined {
  if (blocks === undefined) return undefined;
  if (blocks.length < 1 || blocks.length > MAX_SLACK_BLOCKS) {
    throw new RangeError("Slack message blocks exceed the supported count");
  }
  if (Buffer.byteLength(JSON.stringify(blocks), "utf8") > MAX_SLACK_BLOCK_BYTES) {
    throw new RangeError("Slack message blocks exceed the supported byte size");
  }
  return blocks;
}

export function validateSlackHomeBlocks(blocks: SlackHomeBlock[]): SlackHomeBlock[] {
  if (blocks.length < 1 || blocks.length > 100) {
    throw new RangeError("Slack App Home blocks exceed the supported count");
  }
  if (Buffer.byteLength(JSON.stringify(blocks), "utf8") > 48 * 1024) {
    throw new RangeError("Slack App Home blocks exceed the supported byte size");
  }
  return blocks;
}
