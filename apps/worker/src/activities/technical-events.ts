import { readSessionEventFile, sessionEventPages, writeSessionEventFile } from "@opengeni/core";
import {
  listSessionEventsToStore,
  readSessionEventsToStore,
  sessionEventFiles,
  type StoredSessionEvent,
} from "@opengeni/db";
import { type ChatRowsKind, createChatRowsPass, type StoreChatRowsOptions } from "./chat-rows-pass";
import type { ControlActivityServices } from "./types";

const TECHNICAL_EVENTS: ChatRowsKind<StoredSessionEvent> = {
  name: "technical events",
  files: sessionEventFiles,
  setting: (settings) => ({
    storage: settings.technicalEventStorage,
    afterDays: settings.technicalEventAfterDays,
  }),
  storedBytesPerFile: 4 * 1024 * 1024,
  minRowsPerFile: 200,
  listDue: listSessionEventsToStore,
  read: readSessionEventsToStore,
  write: writeSessionEventFile,
  pages: (path) => sessionEventPages(readSessionEventFile(path)),
};

/** Old technical events of live chats (docs/session-storage-lifecycle.md). */
export const createTechnicalEventActivities = (
  services: () => Promise<ControlActivityServices>,
  options?: StoreChatRowsOptions,
) => ({ storeTechnicalEvents: createChatRowsPass(TECHNICAL_EVENTS, services, options) });
