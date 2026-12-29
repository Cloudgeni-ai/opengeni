import { readSessionEventFile, sessionEventPages, writeSessionEventFile } from "@opengeni/core";
import {
  listSessionCommandOutputToStore,
  readSessionEventsToStore,
  sessionCommandOutputFiles,
  type StoredSessionEvent,
} from "@opengeni/db";
import { type ChatRowsKind, createChatRowsPass, type StoreChatRowsOptions } from "./chat-rows-pass";
import type { ControlActivityServices } from "./types";

const OLD_COMMAND_OUTPUT: ChatRowsKind<StoredSessionEvent> = {
  name: "old command output",
  files: sessionCommandOutputFiles,
  setting: (settings) => ({
    storage: settings.commandOutputStorage,
    afterDays: settings.commandOutputAfterDays,
  }),
  // Small, since a command read downloads whole files.
  storedBytesPerFile: 1024 * 1024,
  minRowsPerFile: 200,
  listDue: listSessionCommandOutputToStore,
  read: readSessionEventsToStore,
  write: writeSessionEventFile,
  pages: (path) => sessionEventPages(readSessionEventFile(path)),
};

/** Old command output of live chats (docs/session-storage-lifecycle.md). */
export const createOldCommandOutputActivities = (
  services: () => Promise<ControlActivityServices>,
  options?: StoreChatRowsOptions,
) => ({ storeOldCommandOutput: createChatRowsPass(OLD_COMMAND_OUTPUT, services, options) });
