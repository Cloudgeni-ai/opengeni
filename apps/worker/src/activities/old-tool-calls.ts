import {
  readSessionToolCallFile,
  sessionToolCallPages,
  writeSessionToolCallFile,
} from "@opengeni/core";
import {
  listSessionToolCallsToStore,
  readSessionToolCallsToStore,
  sessionToolCallFiles,
  type StoredToolCall,
} from "@opengeni/db";
import { type ChatRowsKind, createChatRowsPass, type StoreChatRowsOptions } from "./chat-rows-pass";
import type { ControlActivityServices } from "./types";

const OLD_TOOL_CALLS: ChatRowsKind<StoredToolCall> = {
  name: "old tool calls",
  files: sessionToolCallFiles,
  setting: (settings) => ({
    storage: settings.toolCallStorage,
    afterDays: settings.toolCallAfterDays,
  }),
  // Small, since a reader has a whole file put back.
  storedBytesPerFile: 1024 * 1024,
  minRowsPerFile: 5,
  listDue: listSessionToolCallsToStore,
  read: readSessionToolCallsToStore,
  write: writeSessionToolCallFile,
  pages: (path) => sessionToolCallPages(readSessionToolCallFile(path)),
};

/** Large arguments and results of old tool calls (docs/session-storage-lifecycle.md). */
export const createOldToolCallActivities = (
  services: () => Promise<ControlActivityServices>,
  options?: StoreChatRowsOptions,
) => ({ storeOldToolCalls: createChatRowsPass(OLD_TOOL_CALLS, services, options) });
