import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chatFiles,
  codemodeAnswerChatIsLive,
  nestedPostgresSqlState,
  StoredFileMismatchError,
  type Database,
  type DueRow,
  type RowPlace,
  type RowRange,
  type SessionArchiveScope,
} from "@opengeni/db";
import {
  uploadWorkspaceArchiveSpool,
  type ObjectStorage,
  type WorkspaceArchiveSpool,
} from "@opengeni/storage";
import { withActivityLivenessHeartbeat, type ActivityLivenessOptions } from "./activity-liveness";
import { withStoredFile } from "./code-call-answers";
import type { ControlActivityServices } from "./types";

const DAY_MS = 24 * 60 * 60 * 1_000;

/** Shares the storage maintenance run, like the passes before it. */
const TIME_BUDGET_MS = 10 * 60 * 1_000;
/** Rows walked over for one file. */
const SCAN = 20_000;
const LOOK_AGAIN_DAYS = 7;
const UNFINISHED_SECONDS = 2 * 60 * 60;
const CHATS_PER_LISTING = 100;

export type StoreChatRowsResult = {
  storage: "off" | "compare" | "move";
  /** Chats walked to the end of what is old enough. */
  chats: number;
  /** Files written, read back and compared, with their rows. */
  comparedFiles: number;
  comparedRows: number;
  comparedChars: number;
  /** Rows that weren't the same in both places. They are untouched. */
  differentRows: number;
  movedFiles: number;
  movedRows: number;
  unfinishedFiles: number;
  failedChats: number;
};

export type StoreChatRowsOptions = {
  timeBudgetMs?: number;
  scan?: number;
  minRowsPerFile?: number;
  now?: () => number;
  liveness?: ActivityLivenessOptions;
};

/** One kind of rows that leave live chats once they are old. */
export type ChatRowsKind<Row> = {
  /** In log lines: "technical events". */
  name: string;
  files: ReturnType<typeof chatFiles<Row>>;
  setting: (settings: ControlActivityServices["settings"]) => {
    storage: StoreChatRowsResult["storage"];
    afterDays: number;
  };
  /** Of the due rows, as PostgreSQL holds their content. */
  storedBytesPerFile: number;
  /** A chat's last few wait for more, so that storage isn't filled with tiny files. */
  minRowsPerFile: number;
  listDue: (
    db: Database,
    chat: SessionArchiveScope,
    input: { after: RowPlace; before: Date; scan: number; storedBytes: number },
  ) => Promise<{ due: DueRow[]; through: RowPlace; ended: boolean }>;
  read: (db: Database, chat: SessionArchiveScope, due: readonly DueRow[]) => AsyncIterable<Row>;
  write: (path: string, rows: AsyncIterable<Row>) => Promise<WorkspaceArchiveSpool>;
  pages: (path: string) => AsyncIterable<Row[]>;
};

/**
 * Moves old rows of live chats out of PostgreSQL
 * (docs/session-storage-lifecycle.md). Unfinished files are removed even when
 * it is off.
 */
export function createChatRowsPass<Row>(
  kind: ChatRowsKind<Row>,
  services: () => Promise<ControlActivityServices>,
  options: StoreChatRowsOptions = {},
) {
  const now = options.now ?? Date.now;
  const timeBudgetMs = options.timeBudgetMs ?? TIME_BUDGET_MS;
  const scan = options.scan ?? SCAN;
  const minRowsPerFile = options.minRowsPerFile ?? kind.minRowsPerFile;

  async function run(): Promise<StoreChatRowsResult> {
    const { settings } = await services();
    const result: StoreChatRowsResult = {
      storage: kind.setting(settings).storage,
      chats: 0,
      comparedFiles: 0,
      comparedRows: 0,
      comparedChars: 0,
      differentRows: 0,
      movedFiles: 0,
      movedRows: 0,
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

  async function pass(result: StoreChatRowsResult): Promise<void> {
    const { db, objectStorage, observability, settings } = await services();
    if (!(await kind.files.workAvailable(db))) {
      if (result.storage !== "off") {
        observability.warn(`${kind.name} stay in the database: the list is not granted yet`);
      }
      return;
    }
    if (result.storage !== "off" && !objectStorage) {
      observability.warn(`${kind.name} stay in the database: no object storage is configured`);
    }
    const storage = result.storage === "off" ? null : (objectStorage ?? null);
    const deadline = now() + timeBudgetMs;
    const before = new Date(now() - kind.setting(settings).afterDays * DAY_MS);
    const move = result.storage === "move" && storage !== null;
    // A chat is taken once per pass, so one that fails doesn't hold up the rest.
    const taken = new Set<string>();
    while (now() < deadline) {
      const chats = await kind.files.listWork(db, {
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
          result.unfinishedFiles += await kind.files.removeUnfinished(db, chat, UNFINISHED_SECONDS);
          if (!storage) continue;
          // Moved first, so a file that differs is written again right away.
          if (move) await moveCompared(db, storage, chat, { before, deadline }, result);
          await storeChat(db, storage, chat, { before, deadline }, result);
          if (move) await moveCompared(db, storage, chat, { before, deadline }, result);
        } catch (error) {
          // Deleted or being archived meanwhile, so nothing is wrong with its rows.
          if (!(await codemodeAnswerChatIsLive(db, chat).catch(() => true))) continue;
          if (error instanceof StoredFileMismatchError) {
            result.differentRows += error.rows;
          }
          result.failedChats += 1;
          observability.warn(`${kind.name} could not be stored; they stay in the database`, {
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
      observability.info(`${kind.name} pass finished`, { storage: mode, ...counts });
    }
  }

  /** Walk the chat from where it was stored to, one file at a time. */
  async function storeChat(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    input: { before: Date; deadline: number },
    result: StoreChatRowsResult,
  ): Promise<void> {
    let after = await kind.files.storedThrough(db, chat);
    while (now() < input.deadline) {
      const { due, through, ended } = await kind.listDue(db, chat, {
        after,
        before: input.before,
        scan,
        storedBytes: kind.storedBytesPerFile,
      });
      const waits = ended && due.length > 0 && due.length < minRowsPerFile;
      if (!waits && String(through) !== String(after)) {
        const range = { after, through, rows: due.length };
        if (due.length > 0) await storeFile(db, storage, chat, due, range, result);
        else if (!(await kind.files.passOver(db, chat, range))) return;
        after = through;
      }
      if (!ended) continue;
      await kind.files.postpone(db, chat, new Date(now() + LOOK_AGAIN_DAYS * DAY_MS));
      result.chats += 1;
      return;
    }
  }

  /** Write one file, read it back from storage and compare it. */
  async function storeFile(
    db: Database,
    storage: ObjectStorage,
    chat: SessionArchiveScope,
    due: DueRow[],
    range: RowRange,
    result: StoreChatRowsResult,
  ): Promise<void> {
    const id = randomUUID();
    const { objectKey } = await kind.files.begin(db, chat, {
      id,
      first: due[0]!.place,
      last: due.at(-1)!.place,
    });
    const directory = await mkdtemp(join(tmpdir(), "opengeni-chat-rows-"));
    try {
      const spool = await kind.write(join(directory, "rows.jsonl.zst"), kind.read(db, chat, due));
      await uploadWorkspaceArchiveSpool(storage, objectKey, spool);
      const stored = { bytes: spool.byteSize, sha256: spool.sha256 };
      const linked = await withStoredFile(storage, { objectKey, ...stored }, (path) =>
        kind.files.link(db, chat, { id, ...stored }, range, kind.pages(path)),
      );
      result.comparedFiles += 1;
      result.comparedRows += linked.rows;
      result.comparedChars += linked.chars;
    } catch (error) {
      // Unless the link did commit and only its acknowledgement was lost.
      if (await kind.files.discard(db, chat, id)) {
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
    input: { before: Date; deadline: number },
    result: StoreChatRowsResult,
  ): Promise<void> {
    for (const file of await kind.files.list(db, chat)) {
      if (now() >= input.deadline) return;
      if (file.movedAt || (file.putBackAt && file.putBackAt >= input.before)) continue;
      try {
        const moved = await withStoredFile(storage, file, (path) =>
          kind.files.move(db, chat, file, kind.pages(path)),
        );
        if (moved === 0) return;
        result.movedFiles += 1;
        result.movedRows += moved;
      } catch (error) {
        if (!(error instanceof StoredFileMismatchError)) throw error;
        if (!(await codemodeAnswerChatIsLive(db, chat))) return;
        // The rows are right and still there: write them again.
        result.differentRows += error.rows;
        await kind.files.storeAgain(db, chat, file.id);
        return;
      }
    }
  }

  return run;
}
