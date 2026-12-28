import {
  readSessionHistoryFile,
  sessionHistoryPages,
  writeSessionHistoryFile,
} from "@opengeni/core";
import {
  listSessionHistoryToStore,
  readSessionHistoryToStore,
  sessionHistoryFiles,
  type StoredHistoryItem,
} from "@opengeni/db";
import { type ChatRowsKind, createChatRowsPass, type StoreChatRowsOptions } from "./chat-rows-pass";
import type { ControlActivityServices } from "./types";

const OLD_MODEL_HISTORY: ChatRowsKind<StoredHistoryItem> = {
  name: "old model history items",
  files: sessionHistoryFiles,
  setting: (settings) => ({
    storage: settings.modelHistoryStorage,
    afterDays: settings.modelHistoryAfterDays,
  }),
  storedBytesPerFile: 8 * 1024 * 1024,
  minRowsPerFile: 50,
  listDue: listSessionHistoryToStore,
  read: readSessionHistoryToStore,
  write: writeSessionHistoryFile,
  pages: (path) => sessionHistoryPages(readSessionHistoryFile(path)),
};

/** Model history that live chats no longer send (docs/session-storage-lifecycle.md). */
export const createOldModelHistoryActivities = (
  services: () => Promise<ControlActivityServices>,
  options?: StoreChatRowsOptions,
) => ({ storeOldModelHistory: createChatRowsPass(OLD_MODEL_HISTORY, services, options) });
