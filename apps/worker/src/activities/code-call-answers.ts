import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codemodeAnswerPages,
  readCodemodeAnswerFile,
  writeCodemodeAnswerFile,
} from "@opengeni/core";
import {
  beginCodemodeAnswerFile,
  codemodeAnswerChatIsLive,
  CodemodeAnswerMismatchError,
  codemodeAnswerWorkAvailable,
  discardCodemodeAnswerFile,
  expireCodemodeAnswerFiles,
  jsonObjectMembers,
  linkCodemodeAnswerFile,
  listCodemodeAnswerFiles,
  listCodemodeAnswersToStore,
  listCodemodeAnswerWork,
  moveCodemodeAnswerFile,
  nestedPostgresSqlState,
  readCodemodeAnswersToStore,
  replaceJsonMembers,
  type CodemodeAnswerFile,
  type Database,
  type SessionArchiveScope,
} from "@opengeni/db";
import {
  downloadWorkspaceArchiveSpool,
  uploadWorkspaceArchiveSpool,
  type ObjectStorage,
} from "@opengeni/storage";
import { withActivityLivenessHeartbeat, type ActivityLivenessOptions } from "./activity-liveness";
import type { ControlActivityServices } from "./types";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

/** Shares the storage maintenance run, like the archive pass before it. */
export const CODE_CALL_ANSWERS_TIME_BUDGET_MS = 10 * 60 * 1_000;
export const CODE_CALL_ANSWERS_PER_FILE = 1_000;
/** As PostgreSQL holds them, compressed; one larger answer still gets a file. */
export const CODE_CALL_ANSWER_STORED_BYTES_PER_FILE = 4 * 1024 * 1024;
/** The same answers as text: this much in one file at most, or one larger answer. */
export const CODE_CALL_ANSWER_CHARS_PER_FILE = 64 * 1024 * 1024;
const UNFINISHED_SECONDS = 2 * 60 * 60;
const CHATS_PER_LISTING = 100;

export type StoreCodeCallAnswersResult = {
  storage: "off" | "compare" | "move";
  /** Files written, read back and compared, with their answers. */
  comparedFiles: number;
  comparedAnswers: number;
  comparedChars: number;
  /** Answers that weren't the same in both places. Their rows are untouched. */
  differentAnswers: number;
  movedFiles: number;
  movedAnswers: number;
  expiredFiles: number;
  unfinishedFiles: number;
  failedChats: number;
};

export type CodeCallAnswerActivityOptions = {
  timeBudgetMs?: number;
  answersPerFile?: number;
  charsPerFile?: number;
  now?: () => number;
  liveness?: ActivityLivenessOptions;
};

/**
 * Moves the answers of finished code calls out of PostgreSQL
 * (docs/session-storage-lifecycle.md). Files past their time and unfinished
 * ones are removed even when it is off.
 */
export function createCodeCallAnswerActivities(
  services: () => Promise<ControlActivityServices>,
  options: CodeCallAnswerActivityOptions = {},
) {
  const now = options.now ?? Date.now;
  const timeBudgetMs = options.timeBudgetMs ?? CODE_CALL_ANSWERS_TIME_BUDGET_MS;
  const answersPerFile = options.answersPerFile ?? CODE_CALL_ANSWERS_PER_FILE;
  const charsPerFile = options.charsPerFile ?? CODE_CALL_ANSWER_CHARS_PER_FILE;

  async function storeCodeCallAnswers(): Promise<StoreCodeCallAnswersResult> {
    const { settings } = await services();
    const result: StoreCodeCallAnswersResult = {
      storage: settings.codeCallAnswerStorage,
      comparedFiles: 0,
      comparedAnswers: 0,
      comparedChars: 0,
      differentAnswers: 0,
      movedFiles: 0,
      movedAnswers: 0,
      expiredFiles: 0,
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

  async function pass(result: StoreCodeCallAnswersResult): Promise<void> {
    const { db, objectStorage, observability, settings } = await services();
    if (!(await codemodeAnswerWorkAvailable(db))) {
      if (result.storage !== "off") {
        observability.warn("code call answers stay in the database: the list is not granted yet");
      }
      return;
    }
    if (result.storage !== "off" && !objectStorage) {
      observability.warn("code call answers stay in the database: no object storage is configured");
    }
    const storage = result.storage === "off" ? null : (objectStorage ?? null);
    const deadline = now() + timeBudgetMs;
    const endedBefore = new Date(now() - settings.codeCallAnswerAfterHours * HOUR_MS);
    const move = result.storage === "move" && storage !== null;
    // A chat is taken once per pass, so one that fails doesn't hold up the rest.
    const taken = new Set<string>();
    while (now() < deadline) {
      const chats = await listCodemodeAnswerWork(db, {
        endedBefore: storage ? endedBefore : null,
        move,
        skip: taken,
        limit: CHATS_PER_LISTING,
      });
      if (chats.length === 0) break;
      for (const chat of chats) {
        if (now() >= deadline) break;
        taken.add(chat.sessionId);
        try {
          const removed = await expireCodemodeAnswerFiles(db, chat, {
            unfinishedSeconds: UNFINISHED_SECONDS,
          });
          result.expiredFiles += removed.expired;
          result.unfinishedFiles += removed.unfinished;
          if (!storage) continue;
          const expiresAt = new Date(now() + settings.codeCallAnswerRetentionDays * DAY_MS);
          while (now() < deadline) {
            if (!(await storeNext(db, storage, chat, { endedBefore, expiresAt }, result))) break;
          }
          if (move) await moveCompared(db, storage, chat, deadline, result);
        } catch (error) {
          if (await isGone(db, chat)) continue;
          if (error instanceof CodemodeAnswerMismatchError) {
            result.differentAnswers += error.answers;
          }
          result.failedChats += 1;
          observability.warn("code call answers could not be stored; they stay in the database", {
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
      observability.info("code call answers pass finished", { storage: mode, ...counts });
    }
  }

  /** Write one file, read it back from storage and compare it. False when there is nothing left. */
  async function storeNext(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    input: { endedBefore: Date; expiresAt: Date },
    result: StoreCodeCallAnswersResult,
  ): Promise<boolean> {
    const due = await listCodemodeAnswersToStore(db, chat, {
      endedBefore: input.endedBefore,
      limit: answersPerFile,
      storedBytes: CODE_CALL_ANSWER_STORED_BYTES_PER_FILE,
    });
    if (due.length === 0) return false;
    const id = randomUUID();
    const { objectKey } = await beginCodemodeAnswerFile(db, chat, {
      id,
      expiresAt: input.expiresAt,
    });
    const directory = await mkdtemp(join(tmpdir(), "opengeni-code-call-answers-"));
    try {
      const spool = await writeCodemodeAnswerFile(
        join(directory, "answers.jsonl.zst"),
        readCodemodeAnswersToStore(db, chat, due, { textChars: charsPerFile }),
      );
      await uploadWorkspaceArchiveSpool(storage, objectKey, spool);
      const stored = { bytes: spool.byteSize, sha256: spool.sha256 };
      const linked = await withStoredFile(storage, { objectKey, ...stored }, (path) =>
        linkCodemodeAnswerFile(
          db,
          chat,
          { id, ...stored },
          codemodeAnswerPages(readCodemodeAnswerFile(path)),
        ),
      );
      result.comparedFiles += 1;
      result.comparedAnswers += linked.answers;
      result.comparedChars += linked.answerChars;
      return true;
    } catch (error) {
      // Nothing refers to the object. A lost acknowledgement can mean the link
      // did commit, and then the rows are unlinked before the object goes.
      if (await discardCodemodeAnswerFile(db, chat, id)) {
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
    result: StoreCodeCallAnswersResult,
  ): Promise<void> {
    for (const file of await listCodemodeAnswerFiles(db, chat)) {
      if (now() >= deadline) return;
      if (file.movedAt) continue;
      try {
        const moved = await withStoredFile(storage, file, (path) =>
          moveCodemodeAnswerFile(db, chat, file, codemodeAnswerPages(readCodemodeAnswerFile(path))),
        );
        if (moved === 0) continue;
        result.movedFiles += 1;
        result.movedAnswers += moved;
      } catch (error) {
        if (!(error instanceof CodemodeAnswerMismatchError)) throw error;
        // The rows are right and still whole: write them again in a later pass.
        if (!(await isGone(db, chat))) result.differentAnswers += error.answers;
        await discardCodemodeAnswerFile(db, chat, file.id);
      }
    }
  }

  return { storeCodeCallAnswers };
}

/** Deleted or being archived meanwhile, so nothing is wrong with its answers. */
async function isGone(db: Database, chat: SessionArchiveScope): Promise<boolean> {
  return !(await codemodeAnswerChatIsLive(db, chat).catch(() => true));
}

/** Downloads a file, checked against its size and digest, for as long as `read` runs. */
export async function withStoredFile<T>(
  storage: ObjectStorage,
  file: Pick<CodemodeAnswerFile, "objectKey" | "bytes" | "sha256">,
  read: (path: string) => Promise<T>,
): Promise<T> {
  const spool = await downloadWorkspaceArchiveSpool(storage, file.objectKey, {
    bytes: file.bytes,
    sha256: file.sha256,
  });
  try {
    return await read(spool.path);
  } finally {
    await spool.dispose();
  }
}

/** How a row of an answer that was never moved ends, in the order of the columns. */
const NOT_MOVED = '"result_file_id":null,"result_expired_at":null}';

/**
 * Puts moved answers back into the rows of a chat's archive bundle, which then
 * holds everything by itself. Each file is fetched once; the answers wait on
 * disk, since the bundle takes them in another order.
 */
export function createMovedAnswerReader(
  db: Database,
  storage: ObjectStorage,
  chat: SessionArchiveScope,
  directory: string,
) {
  let files: Map<string, CodemodeAnswerFile> | null = null;
  let plain: FileHandle | null = null;
  let size = 0;
  const loaded = new Set<string>();
  const places = new Map<string, { start: number; length: number }>();

  async function load(fileId: string): Promise<void> {
    files ??= new Map((await listCodemodeAnswerFiles(db, chat)).map((file) => [file.id, file]));
    const file = files.get(fileId);
    if (!file) throw new Error("a moved code call answer has no file");
    plain ??= await open(join(directory, "moved-answers"), "wx+", 0o600);
    const target = plain;
    await withStoredFile(storage, file, async (path) => {
      for await (const { id, answer } of readCodemodeAnswerFile(path)) {
        const bytes = Buffer.from(answer, "utf8");
        await target.writeFile(bytes);
        places.set(id, { start: size, length: bytes.length });
        size += bytes.length;
      }
    });
    loaded.add(fileId);
  }

  return {
    async fill(row: string): Promise<string> {
      if (row.endsWith(NOT_MOVED)) return row;
      const members = new Map(jsonObjectMembers(row).map((member) => [member.key, member]));
      const text = (key: string) => {
        const member = members.get(key);
        return member ? row.slice(member.start, member.end) : "null";
      };
      if (text("result") !== "null" || text("result_file_id") === "null") return row;
      const fileId = JSON.parse(text("result_file_id")) as string;
      if (!loaded.has(fileId)) await load(fileId);
      const place = places.get(JSON.parse(text("operation_id")) as string);
      if (!place) throw new Error("a moved code call answer is not in its file");
      const bytes = Buffer.alloc(place.length);
      let read = 0;
      while (read < place.length) {
        const { bytesRead } = await plain!.read(
          bytes,
          read,
          place.length - read,
          place.start + read,
        );
        if (bytesRead === 0) throw new Error("a moved code call answer was cut short");
        read += bytesRead;
      }
      return replaceJsonMembers(row, [
        { member: members.get("result")!, text: bytes.toString("utf8") },
        { member: members.get("result_file_id")!, text: "null" },
      ]);
    },
    async dispose(): Promise<void> {
      await plain?.close();
    },
  };
}
