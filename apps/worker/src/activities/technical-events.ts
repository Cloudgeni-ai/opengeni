import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionEventFile, sessionEventPages, writeSessionEventFile } from "@opengeni/core";
import {
  beginSessionEventFile,
  codemodeAnswerChatIsLive,
  discardSessionEventFile,
  linkSessionEventFile,
  listSessionEventFiles,
  listSessionEventFileWork,
  listSessionEventsToStore,
  moveSessionEventFile,
  nestedPostgresSqlState,
  passOverSessionEvents,
  postponeSessionEventStorage,
  readSessionEventsStoredThrough,
  readSessionEventsToStore,
  removeUnfinishedSessionEventFiles,
  SessionEventFileMismatchError,
  sessionEventFileWorkAvailable,
  storeSessionEventsAgain,
  type Database,
  type SessionArchiveScope,
} from "@opengeni/db";
import { uploadWorkspaceArchiveSpool, type ObjectStorage } from "@opengeni/storage";
import { withActivityLivenessHeartbeat, type ActivityLivenessOptions } from "./activity-liveness";
import { withStoredFile } from "./code-call-answers";
import type { ControlActivityServices } from "./types";

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Shares the storage maintenance run, like the passes before it. */
export const TECHNICAL_EVENTS_TIME_BUDGET_MS = 10 * 60 * 1_000;
/** Events of any type walked over for one file. */
export const TECHNICAL_EVENT_SCAN = 20_000;
/** Of the technical ones among them, as PostgreSQL holds their payloads. */
export const TECHNICAL_EVENT_STORED_BYTES_PER_FILE = 4 * 1024 * 1024;
/** A chat's last few wait for more, so that storage isn't filled with tiny files. */
export const TECHNICAL_EVENTS_MIN_PER_FILE = 200;
const LOOK_AGAIN_DAYS = 7;
const UNFINISHED_SECONDS = 2 * 60 * 60;
const CHATS_PER_LISTING = 100;

export type StoreTechnicalEventsResult = {
  storage: "off" | "compare" | "move";
  /** Chats walked to the end of what is old enough. */
  chats: number;
  /** Files written, read back and compared, with their events. */
  comparedFiles: number;
  comparedEvents: number;
  comparedChars: number;
  /** Events that weren't the same in both places. Their rows are untouched. */
  differentEvents: number;
  movedFiles: number;
  movedEvents: number;
  unfinishedFiles: number;
  failedChats: number;
};

export type TechnicalEventActivityOptions = {
  timeBudgetMs?: number;
  scan?: number;
  minEventsPerFile?: number;
  now?: () => number;
  liveness?: ActivityLivenessOptions;
};

/**
 * Moves old technical events of live chats out of PostgreSQL
 * (docs/session-storage-lifecycle.md). Unfinished files are removed even when
 * it is off.
 */
export function createTechnicalEventActivities(
  services: () => Promise<ControlActivityServices>,
  options: TechnicalEventActivityOptions = {},
) {
  const now = options.now ?? Date.now;
  const timeBudgetMs = options.timeBudgetMs ?? TECHNICAL_EVENTS_TIME_BUDGET_MS;
  const scan = options.scan ?? TECHNICAL_EVENT_SCAN;
  const minEventsPerFile = options.minEventsPerFile ?? TECHNICAL_EVENTS_MIN_PER_FILE;

  async function storeTechnicalEvents(): Promise<StoreTechnicalEventsResult> {
    const { settings } = await services();
    const result: StoreTechnicalEventsResult = {
      storage: settings.technicalEventStorage,
      chats: 0,
      comparedFiles: 0,
      comparedEvents: 0,
      comparedChars: 0,
      differentEvents: 0,
      movedFiles: 0,
      movedEvents: 0,
      unfinishedFiles: 0,
      failedChats: 0,
    };
    return await withActivityLivenessHeartbeat(
      () => ({ ...result }),
      async () => {
        await pass(result);
        return result;
      },
      options.liveness,
    );
  }

  async function pass(result: StoreTechnicalEventsResult): Promise<void> {
    const { db, objectStorage, observability, settings } = await services();
    if (!(await sessionEventFileWorkAvailable(db))) {
      if (result.storage !== "off") {
        observability.warn("technical events stay in the database: the list is not granted yet");
      }
      return;
    }
    if (result.storage !== "off" && !objectStorage) {
      observability.warn("technical events stay in the database: no object storage is configured");
    }
    const storage = result.storage === "off" ? null : (objectStorage ?? null);
    const deadline = now() + timeBudgetMs;
    const before = new Date(now() - settings.technicalEventAfterDays * DAY_MS);
    const move = result.storage === "move" && storage !== null;
    // A chat is taken once per pass, so one that fails doesn't hold up the rest.
    const taken = new Set<string>();
    while (now() < deadline) {
      const chats = await listSessionEventFileWork(db, {
        before: storage ? before : null,
        move,
        skip: taken,
        limit: CHATS_PER_LISTING,
      });
      if (chats.length === 0) break;
      for (const chat of chats) {
        if (now() >= deadline) break;
        taken.add(chat.sessionId);
        try {
          result.unfinishedFiles += await removeUnfinishedSessionEventFiles(
            db,
            chat,
            UNFINISHED_SECONDS,
          );
          if (!storage) continue;
          // Moved first, so a file that differs is written again right away.
          if (move) await moveCompared(db, storage, chat, deadline, result);
          await storeChat(db, storage, chat, { before, deadline }, result);
          if (move) await moveCompared(db, storage, chat, deadline, result);
        } catch (error) {
          // Deleted or being archived meanwhile, so nothing is wrong with its events.
          if (!(await codemodeAnswerChatIsLive(db, chat).catch(() => true))) continue;
          if (error instanceof SessionEventFileMismatchError) {
            result.differentEvents += error.events;
          }
          result.failedChats += 1;
          observability.warn("technical events could not be stored; they stay in the database", {
            workspaceId: chat.workspaceId,
            sessionId: chat.sessionId,
            // Never the message: a database error can echo row values.
            errorName: error instanceof Error ? error.name : "unknown",
            sqlState: nestedPostgresSqlState(error) ?? undefined,
          });
        }
      }
    }
    const { storage: mode, ...counts } = result;
    if (Object.values(counts).some((count) => count > 0)) {
      observability.info("technical events pass finished", { storage: mode, ...counts });
    }
  }

  /** Walk the chat from where it was stored to, one file at a time. */
  async function storeChat(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    input: { before: Date; deadline: number },
    result: StoreTechnicalEventsResult,
  ): Promise<void> {
    let after = await readSessionEventsStoredThrough(db, chat);
    while (now() < input.deadline) {
      const { due, through, ended } = await listSessionEventsToStore(db, chat, {
        after,
        before: input.before,
        scan,
        storedBytes: TECHNICAL_EVENT_STORED_BYTES_PER_FILE,
      });
      const waits = ended && due.length > 0 && due.length < minEventsPerFile;
      if (!waits && through > after) {
        const range = { after, through, events: due.length };
        if (due.length > 0) await storeFile(db, storage, chat, due, range, result);
        else if (!(await passOverSessionEvents(db, chat, range))) return;
        after = through;
      }
      if (!ended) continue;
      await postponeSessionEventStorage(db, chat, new Date(now() + LOOK_AGAIN_DAYS * DAY_MS));
      result.chats += 1;
      return;
    }
  }

  /** Write one file, read it back from storage and compare it. */
  async function storeFile(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    due: Awaited<ReturnType<typeof listSessionEventsToStore>>["due"],
    range: { after: number; through: number; events: number },
    result: StoreTechnicalEventsResult,
  ): Promise<void> {
    const id = randomUUID();
    const { objectKey } = await beginSessionEventFile(db, chat, {
      id,
      firstSequence: due[0]!.sequence,
      lastSequence: due.at(-1)!.sequence,
    });
    const directory = await mkdtemp(join(tmpdir(), "opengeni-technical-events-"));
    try {
      const spool = await writeSessionEventFile(
        join(directory, "events.jsonl.zst"),
        readSessionEventsToStore(db, chat, due),
      );
      await uploadWorkspaceArchiveSpool(storage, objectKey, spool);
      const stored = { bytes: spool.byteSize, sha256: spool.sha256 };
      const linked = await withStoredFile(storage, { objectKey, ...stored }, (path) =>
        linkSessionEventFile(
          db,
          chat,
          { id, ...stored },
          range,
          sessionEventPages(readSessionEventFile(path)),
        ),
      );
      result.comparedFiles += 1;
      result.comparedEvents += linked.events;
      result.comparedChars += linked.eventChars;
    } catch (error) {
      // Unless the link did commit and only its acknowledgement was lost.
      if (await discardSessionEventFile(db, chat, id)) {
        await storage.deleteObject(objectKey).catch(() => undefined);
      }
      throw error;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function moveCompared(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    deadline: number,
    result: StoreTechnicalEventsResult,
  ): Promise<void> {
    for (const file of await listSessionEventFiles(db, chat)) {
      if (now() >= deadline) return;
      if (file.movedAt) continue;
      try {
        const moved = await withStoredFile(storage, file, (path) =>
          moveSessionEventFile(db, chat, file, sessionEventPages(readSessionEventFile(path))),
        );
        if (moved === 0) return;
        result.movedFiles += 1;
        result.movedEvents += moved;
      } catch (error) {
        if (!(error instanceof SessionEventFileMismatchError)) throw error;
        if (!(await codemodeAnswerChatIsLive(db, chat))) return;
        // The rows are right and still there: write them again.
        result.differentEvents += error.events;
        await storeSessionEventsAgain(db, chat, file);
        return;
      }
    }
  }

  return { storeTechnicalEvents };
}
