import { type EnvironmentsEncryptionKey, acceptedEncryptionKeys } from "@opengeni/config";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  MAX_PROJECTED_TEXT,
  MAX_REACTION_CONTEXT_MESSAGES,
  type SlackBotContext,
  SlackBotProviderError,
  slackRecord,
} from "./api";
import type { projectMessage } from "./messages";

const MAX_REACTION_CONTEXT_PAGES = 8;

const MAX_REACTION_CONTEXT_SEEN_MESSAGES =
  MAX_REACTION_CONTEXT_MESSAGES * MAX_REACTION_CONTEXT_PAGES;

// Leave headroom for PostgreSQL jsonb's canonical text spacing under the
// database's independent 128 KiB CHECK constraint.
const MAX_REACTION_CONTEXT_CHECKPOINT_BYTES = 120 * 1024;

const MAX_REACTION_CONTEXT_CHECKPOINT_AGE_MS = 24 * 60 * 60_000;

const MAX_REACTION_CONTEXT_CHECKPOINT_CLOCK_SKEW_MS = 5 * 60_000;

const MAX_REACTION_CONTEXT_CHECKPOINT_FILE_LABEL_CHARS = 1_500;

const MAX_REACTION_CONTEXT_CHECKPOINT_FILES = 16;

const SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION = 1;

export type SlackReactionContextCheckpointBinding = {
  inboxId: string;
  accountId: string;
  workspaceId: string;
  connectionId: string;
  providerEventId: string;
  providerMessageId: string;
  slackTeamId: string;
  slackChannelId: string;
  slackMessageTs: string;
};

type SlackReactionCheckpointMessage = {
  timestamp: string;
  userId: string;
  botId: string;
  threadTimestamp: string;
  text: string;
  files: Array<{ id: string; label: string }>;
};

type SlackReactionContextCheckpointUnsigned = {
  version: typeof SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION;
  binding: SlackReactionContextCheckpointBinding;
  state: {
    createdAtMs: number;
    pageCount: number;
    nextCursor: string;
    seenCursors: string[];
    seenMessageTimestamps: string[];
    threadTimestamp: string | null;
    messages: SlackReactionCheckpointMessage[];
  };
};

export type SlackReactionContextCheckpoint = SlackReactionContextCheckpointUnsigned & {
  signature: string;
};

export function assertSlackReactionCheckpointBinding(
  binding: SlackReactionContextCheckpointBinding,
  context: SlackBotContext,
  connectionId: string,
  slackTeamId: string,
  channelId: string,
  messageTimestamp: string,
): void {
  if (
    binding.accountId !== context.accountId ||
    binding.workspaceId !== context.workspaceId ||
    binding.connectionId !== connectionId ||
    binding.slackTeamId !== slackTeamId ||
    binding.slackChannelId !== channelId ||
    binding.slackMessageTs !== messageTimestamp
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
}

export function parseSlackReactionContextCheckpoint(
  value: unknown,
  expectedBinding: SlackReactionContextCheckpointBinding,
  key: EnvironmentsEncryptionKey,
  nowMs = Date.now(),
): SlackReactionContextCheckpoint {
  const checkpoint = slackRecord(value);
  if (
    !checkpoint ||
    !hasExactSlackCheckpointKeys(checkpoint, ["binding", "signature", "state", "version"]) ||
    Buffer.byteLength(JSON.stringify(checkpoint), "utf8") > MAX_REACTION_CONTEXT_CHECKPOINT_BYTES ||
    checkpoint.version !== SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const bindingValue = slackRecord(checkpoint.binding);
  const stateValue = slackRecord(checkpoint.state);
  const signature = exactSlackCheckpointString(checkpoint.signature, 64);
  if (
    !bindingValue ||
    !stateValue ||
    !signature ||
    !/^[0-9a-f]{64}$/.test(signature) ||
    !hasExactSlackCheckpointKeys(bindingValue, [
      "accountId",
      "connectionId",
      "inboxId",
      "providerEventId",
      "providerMessageId",
      "slackChannelId",
      "slackMessageTs",
      "slackTeamId",
      "workspaceId",
    ]) ||
    !hasExactSlackCheckpointKeys(stateValue, [
      "createdAtMs",
      "messages",
      "nextCursor",
      "pageCount",
      "seenCursors",
      "seenMessageTimestamps",
      "threadTimestamp",
    ])
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const binding: SlackReactionContextCheckpointBinding = {
    inboxId: requiredSlackCheckpointString(bindingValue.inboxId, 64),
    accountId: requiredSlackCheckpointString(bindingValue.accountId, 64),
    workspaceId: requiredSlackCheckpointString(bindingValue.workspaceId, 64),
    connectionId: requiredSlackCheckpointString(bindingValue.connectionId, 64),
    providerEventId: requiredSlackCheckpointString(bindingValue.providerEventId, 256),
    providerMessageId: requiredSlackCheckpointString(bindingValue.providerMessageId, 256),
    slackTeamId: requiredSlackCheckpointString(bindingValue.slackTeamId, 64),
    slackChannelId: requiredSlackCheckpointString(bindingValue.slackChannelId, 64),
    slackMessageTs: requiredSlackCheckpointString(bindingValue.slackMessageTs, 64),
  };
  if (!slackReactionCheckpointBindingMatches(binding, expectedBinding)) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const createdAtMs = stateValue.createdAtMs;
  const pageCount = stateValue.pageCount;
  const nextCursor = exactSlackCheckpointString(stateValue.nextCursor, 1_024);
  const threadTimestamp =
    stateValue.threadTimestamp === null
      ? null
      : exactSlackCheckpointString(stateValue.threadTimestamp, 64);
  if (
    typeof createdAtMs !== "number" ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs > nowMs + MAX_REACTION_CONTEXT_CHECKPOINT_CLOCK_SKEW_MS ||
    createdAtMs < nowMs - MAX_REACTION_CONTEXT_CHECKPOINT_AGE_MS ||
    typeof pageCount !== "number" ||
    !Number.isSafeInteger(pageCount) ||
    pageCount < 1 ||
    pageCount >= MAX_REACTION_CONTEXT_PAGES ||
    !nextCursor ||
    (threadTimestamp === "" && stateValue.threadTimestamp !== null) ||
    !Array.isArray(stateValue.seenCursors) ||
    !Array.isArray(stateValue.seenMessageTimestamps) ||
    !Array.isArray(stateValue.messages)
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const seenCursors = stateValue.seenCursors.map((cursor) =>
    requiredSlackCheckpointString(cursor, 1_024),
  );
  const seenMessageTimestamps = stateValue.seenMessageTimestamps.map((timestamp) =>
    requiredSlackCheckpointString(timestamp, 64),
  );
  if (
    seenCursors.length !== pageCount ||
    seenCursors.length > MAX_REACTION_CONTEXT_PAGES ||
    new Set(seenCursors).size !== seenCursors.length ||
    seenCursors.at(-1) !== nextCursor ||
    seenMessageTimestamps.length > MAX_REACTION_CONTEXT_SEEN_MESSAGES ||
    new Set(seenMessageTimestamps).size !== seenMessageTimestamps.length ||
    seenMessageTimestamps.includes(expectedBinding.slackMessageTs) ||
    stateValue.messages.length > MAX_REACTION_CONTEXT_MESSAGES
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const messages = stateValue.messages.map(parseSlackReactionCheckpointMessage);
  const seenTimestampIndexes = messages.map((message) =>
    seenMessageTimestamps.indexOf(message.timestamp),
  );
  if (
    (seenMessageTimestamps.length > 0 && messages.length === 0) ||
    (messages.length > 0 && threadTimestamp === null) ||
    (messages.length > 0 && messages[0]!.timestamp !== seenMessageTimestamps[0]) ||
    seenTimestampIndexes.some(
      (index, position) =>
        index < 0 || (position > 0 && index <= seenTimestampIndexes[position - 1]!),
    )
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const unsigned: SlackReactionContextCheckpointUnsigned = {
    version: SLACK_REACTION_CONTEXT_CHECKPOINT_VERSION,
    binding,
    state: {
      createdAtMs,
      pageCount,
      nextCursor,
      seenCursors,
      seenMessageTimestamps,
      threadTimestamp,
      messages,
    },
  };
  const actualBytes = Buffer.from(signature, "utf8");
  const verified = acceptedEncryptionKeys(key).some((candidate) => {
    const expected = Buffer.from(
      slackReactionContextCheckpointSignature(unsigned, candidate),
      "utf8",
    );
    return actualBytes.length === expected.length && timingSafeEqual(actualBytes, expected);
  });
  if (!verified) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  return { ...unsigned, signature };
}

function slackReactionContextCheckpointSignature(
  checkpoint: SlackReactionContextCheckpointUnsigned,
  key: Uint8Array,
): string {
  return createHmac("sha256", key).update(JSON.stringify(checkpoint)).digest("hex");
}

function slackReactionCheckpointBindingMatches(
  left: SlackReactionContextCheckpointBinding,
  right: SlackReactionContextCheckpointBinding,
): boolean {
  return (
    left.inboxId === right.inboxId &&
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.connectionId === right.connectionId &&
    left.providerEventId === right.providerEventId &&
    left.providerMessageId === right.providerMessageId &&
    left.slackTeamId === right.slackTeamId &&
    left.slackChannelId === right.slackChannelId &&
    left.slackMessageTs === right.slackMessageTs
  );
}

function parseSlackReactionCheckpointMessage(value: unknown): SlackReactionCheckpointMessage {
  const message = slackRecord(value);
  if (
    !message ||
    !hasExactSlackCheckpointKeys(message, [
      "botId",
      "files",
      "text",
      "threadTimestamp",
      "timestamp",
      "userId",
    ]) ||
    !Array.isArray(message.files) ||
    message.files.length > MAX_REACTION_CONTEXT_CHECKPOINT_FILES ||
    typeof message.timestamp !== "string" ||
    message.timestamp.length < 1 ||
    message.timestamp.length > 64 ||
    typeof message.userId !== "string" ||
    message.userId.length > 64 ||
    typeof message.botId !== "string" ||
    message.botId.length > 64 ||
    typeof message.threadTimestamp !== "string" ||
    message.threadTimestamp.length > 64 ||
    typeof message.text !== "string" ||
    message.text.length > MAX_PROJECTED_TEXT
  ) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  const files = message.files.map((candidate) => {
    const file = slackRecord(candidate);
    if (!file || !hasExactSlackCheckpointKeys(file, ["id", "label"])) {
      throw new SlackBotProviderError("reaction_checkpoint_invalid");
    }
    return {
      id: requiredSlackCheckpointString(file.id, 64),
      label: requiredSlackCheckpointString(file.label, 512),
    };
  });
  let fileLabelChars = 0;
  for (const file of files) {
    fileLabelChars += file.label.length + (fileLabelChars > 0 ? 2 : 0);
  }
  if (fileLabelChars > MAX_REACTION_CONTEXT_CHECKPOINT_FILE_LABEL_CHARS) {
    throw new SlackBotProviderError("reaction_checkpoint_invalid");
  }
  return {
    timestamp: message.timestamp,
    userId: message.userId,
    botId: message.botId,
    threadTimestamp: message.threadTimestamp,
    text: message.text,
    files,
  };
}

function hasExactSlackCheckpointKeys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join(",") === [...expected].sort().join(",");
}

function exactSlackCheckpointString(value: unknown, max: number): string {
  return typeof value === "string" && value.length <= max ? value : "";
}

function requiredSlackCheckpointString(value: unknown, max: number): string {
  const result = exactSlackCheckpointString(value, max);
  if (!result) throw new SlackBotProviderError("reaction_checkpoint_invalid");
  return result;
}

export function selectSlackReactionContextMessages(
  messages: ReturnType<typeof projectMessage>[],
  reactedTimestamp: string,
) {
  if (messages.length <= MAX_REACTION_CONTEXT_MESSAGES) return messages;
  const reactedIndex = messages.findIndex((message) => message.timestamp === reactedTimestamp);
  if (reactedIndex < 0) return [];

  const selected = new Set<number>([0, reactedIndex]);
  for (
    let distance = 1;
    selected.size < MAX_REACTION_CONTEXT_MESSAGES && distance < messages.length;
    distance += 1
  ) {
    const before = reactedIndex - distance;
    const after = reactedIndex + distance;
    if (before > 0) selected.add(before);
    if (selected.size < MAX_REACTION_CONTEXT_MESSAGES && after < messages.length) {
      selected.add(after);
    }
  }
  for (let index = 0; selected.size < MAX_REACTION_CONTEXT_MESSAGES; index += 1) {
    if (index >= messages.length) break;
    selected.add(index);
  }
  return [...selected].sort((left, right) => left - right).map((index) => messages[index]!);
}
