import { createHash, randomUUID } from "node:crypto";
import { FileAsset } from "@opengeni/contracts";
import type { DocumentParser } from "@opengeni/documents";
import { retryWhileMissing, type ObjectStorage } from "@opengeni/storage";
import { z } from "zod";
import type { SessionWorkflowClient } from "../dependencies";
import {
  KnowledgeFileRefusedError,
  KnowledgeFileRetryableError,
  knowledgeFileError,
  parserRefusal,
} from "./knowledge-file-errors";

/**
 * Reading a file for Knowledge in the worker, for an API that has no parser.
 *
 * One small note per file and parser version (`read.json`) says which read is
 * under way. The API creates it, atomically, and starts the job; the worker
 * leaves the text, or why there is none, next to it. Every request checks the
 * caller's access and saves with the caller's rights itself, so the worker
 * never writes Knowledge. Both objects are beside the original, never listed,
 * and deleted once saved, with the original, or by a deletion scheduled before
 * they are written.
 */

/**
 * Text read by another version of the parser is not reused. A test ties it to
 * the package; the last part counts our own changes to how files are read.
 */
export const KNOWLEDGE_FILE_PARSER_VERSION = "liteparse-2.14.2-2";

const MINUTE_MS = 60_000;
/** The worker stops this long after the read was asked for. */
export const KNOWLEDGE_FILE_READ_MS = 45 * MINUTE_MS;
/** Then the read has failed, which leaves the worker's last write time to land. */
const GIVE_UP_MS = 50 * MINUTE_MS;
/** And this is when whatever is left of it is deleted. */
const CLEAN_UP_MS = 75 * MINUTE_MS;
/** How long one request waits, well within every client's and proxy's limit. */
const REQUEST_WAIT_MS = 35_000;
const FIRST_POLL_MS = 250;
const LONGEST_POLL_MS = 2_000;

/** Reads the engine tries; the attempt after them only says that none finished. */
export const KNOWLEDGE_FILE_READ_ATTEMPTS = 3;
/** More than documents wait for, so neither kind of reading can shut the other out. */
const WORKER_WAIT = { milliseconds: 10 * MINUTE_MS, inLine: 24, inLinePerWorkspace: 20 };
/** Reads one worker takes on, waiting or not; its other places are for other work. */
const WORKER_READS = 6;
/** One being read and one next, so a busy workspace leaves places for the others. */
const WORKER_READS_PER_WORKSPACE = 2;

const ReadNote = z.object({
  readId: z.uuid(),
  startedAt: z.number(),
  /** The stored original's version when the read was asked for. */
  version: z.string(),
  file: FileAsset,
});
type ReadNote = z.infer<typeof ReadNote>;

const ReadResult = z.union([
  z.object({ text: z.string(), sourceVersion: z.string() }),
  z.object({ code: z.string() }),
]);
type ReadResult = z.infer<typeof ReadResult>;

export type KnowledgeFileReadInput = {
  workspaceId: string;
  fileId: string;
  readId: string;
  parserVersion: string;
};

const notePath = (folder: string, version = KNOWLEDGE_FILE_PARSER_VERSION) =>
  `${folder}text/${version}/read.json`;
const resultPath = (folder: string, readId: string, version = KNOWLEDGE_FILE_PARSER_VERSION) =>
  `${folder}text/${version}/${readId}.json`;
const fileFolder = (workspaceId: string, fileId: string) =>
  `workspaces/${workspaceId}/files/${fileId}/`;

async function loadJson<T>(
  storage: Pick<ObjectStorage, "getObjectBytes">,
  key: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  const object = await storage.getObjectBytes(key);
  return object ? schema.parse(JSON.parse(new TextDecoder().decode(object.bytes))) : null;
}

/** Deletes a read, the note first so nobody follows it to a missing text. */
async function discardRead(
  storage: Pick<ObjectStorage, "deleteObject" | "getObjectBytes">,
  folder: string,
  readId: string,
): Promise<void> {
  try {
    const note = await loadJson(storage, notePath(folder), ReadNote);
    // Another request may have discarded this read and started the next one.
    if (note?.readId === readId) await storage.deleteObject(notePath(folder));
    await storage.deleteObject(resultPath(folder, readId));
  } catch {
    // The deletion scheduled when the read began removes the rest.
  }
}

/** The original's bytes, once they are proven to be the uploaded ones. */
export async function loadKnowledgeFile(
  storage: Pick<ObjectStorage, "getObjectBytes">,
  file: FileAsset,
): Promise<{ bytes: Uint8Array; sourceVersion: string }> {
  const object = await retryWhileMissing(() => storage.getObjectBytes(file.objectKey));
  if (!object) throw new KnowledgeFileRefusedError("knowledge_file_missing");
  const sourceVersion = createHash("sha256").update(object.bytes).digest("hex");
  if (
    object.bytes.byteLength !== file.sizeBytes ||
    (file.sha256 && file.sha256.toLowerCase() !== sourceVersion)
  )
    throw new KnowledgeFileRefusedError("knowledge_file_changed");
  return { bytes: object.bytes, sourceVersion };
}

export type KnowledgeFileReader = {
  storage: ObjectStorage & Required<Pick<ObjectStorage, "headObject" | "putObjectIfAbsent">>;
  start: NonNullable<SessionWorkflowClient["startKnowledgeFileRead"]>;
  scheduleDeletion: NonNullable<SessionWorkflowClient["scheduleTransientObjectDeletion"]>;
};

/** What it takes to have the worker read this file, or null where that isn't possible. */
export function knowledgeFileReader(
  storage: ObjectStorage,
  workflowClient: Partial<SessionWorkflowClient> | undefined,
  workspaceId: string,
  file: FileAsset,
): KnowledgeFileReader | null {
  const start = workflowClient?.startKnowledgeFileRead;
  const scheduleDeletion = workflowClient?.scheduleTransientObjectDeletion;
  // Text stays with its original, in the workspace that asks for it.
  const own = file.objectKey.startsWith(fileFolder(workspaceId, file.id));
  if (!own || !start || !scheduleDeletion || !storage.headObject || !storage.putObjectIfAbsent)
    return null;
  return { storage: storage as KnowledgeFileReader["storage"], start, scheduleDeletion };
}

function sameFile(left: FileAsset, right: FileAsset): boolean {
  return (["objectKey", "sizeBytes", "sha256", "contentType", "filename"] as const).every(
    (field) => left[field] === right[field],
  );
}

/**
 * The file's text as the worker read it, after a short wait. Holds no database
 * connection. The caller has already checked access to the file, saves the
 * text, and then calls `discard`. `isSaved` says whether another request has
 * saved the file since that check.
 */
export async function readKnowledgeFileInWorker(
  reader: KnowledgeFileReader,
  workspaceId: string,
  file: FileAsset,
  isSaved: () => Promise<boolean>,
  waitMs: number = REQUEST_WAIT_MS,
): Promise<{ text: string; sourceVersion: string; discard: () => Promise<void> }> {
  const { storage } = reader;
  const folder = fileFolder(workspaceId, file.id);
  const versionNow = async () => {
    const head = await retryWhileMissing(() => storage.headObject(file.objectKey));
    if (!head) throw new KnowledgeFileRefusedError("knowledge_file_missing");
    return head.VersionToken ?? "";
  };
  const version = await versionNow();
  let note = await loadJson(storage, notePath(folder), ReadNote);
  if (note && (note.version !== version || !sameFile(note.file, file))) {
    await discardRead(storage, folder, note.readId);
    note = null;
  }
  const loadResult = (read: ReadNote) =>
    loadJson<ReadResult>(storage, resultPath(folder, read.readId), ReadResult);
  let result = note && (await loadResult(note));
  // Nobody waited for this answer, and it asks to try again: this is that try.
  if (
    note &&
    result &&
    "code" in result &&
    knowledgeFileError(result.code) instanceof KnowledgeFileRetryableError
  ) {
    await discardRead(storage, folder, note.readId);
    note = result = null;
  }
  if (note && !result && Date.now() >= note.startedAt + GIVE_UP_MS) {
    await discardRead(storage, folder, note.readId);
    throw new KnowledgeFileRefusedError("knowledge_file_timeout");
  }
  let created = false;
  if (!note) {
    ({ note, created } = await createRead(reader, workspaceId, folder, file, version));
    if (!sameFile(note.file, file) || note.version !== version)
      throw new KnowledgeFileRetryableError("knowledge_file_interrupted");
  }
  if (!result) {
    const { readId } = note;
    const interrupted = async (cause?: unknown) => {
      if (created) await discardRead(storage, folder, readId);
      return new KnowledgeFileRetryableError("knowledge_file_interrupted", { cause });
    };
    // The last read's note is deleted once it is saved, so a new one may be needless.
    try {
      if (await isSaved()) throw new Error("The file is already saved");
    } catch (cause) {
      throw await interrupted(cause);
    }
    try {
      // Asking again is a no-op, and starts a read whose first start was lost.
      await reader.start({
        workspaceId,
        fileId: file.id,
        readId,
        parserVersion: KNOWLEDGE_FILE_PARSER_VERSION,
      });
    } catch (cause) {
      if (created) throw await interrupted(cause);
    }
    result = await waitForResult(note);
  }
  const { readId } = note;
  const discard = () => discardRead(storage, folder, readId);
  if ("code" in result) {
    const error = knowledgeFileError(result.code);
    // A refusal holds until the note is deleted; anything else may pass next time.
    if (error instanceof KnowledgeFileRetryableError) await discard();
    throw error;
  }
  if ((await versionNow()) !== version) {
    await discard();
    throw new KnowledgeFileRetryableError("knowledge_file_interrupted");
  }
  return { ...result, discard };

  async function waitForResult(read: ReadNote): Promise<ReadResult> {
    const until = Date.now() + waitMs;
    for (let delay = FIRST_POLL_MS; ; delay = Math.min(delay * 1.5, LONGEST_POLL_MS)) {
      const found = await loadResult(read);
      if (found) return found;
      const current = await loadJson(storage, notePath(folder), ReadNote);
      // Another request saved the text, or the read was replaced or deleted.
      if (current?.readId !== read.readId)
        throw new KnowledgeFileRetryableError("knowledge_file_interrupted");
      const left = until - Date.now();
      if (left <= 0) throw new KnowledgeFileRetryableError("knowledge_file_reading");
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, left)));
    }
  }
}

async function createRead(
  { storage, scheduleDeletion }: KnowledgeFileReader,
  workspaceId: string,
  folder: string,
  file: FileAsset,
  version: string,
): Promise<{ note: ReadNote; created: boolean }> {
  const note: ReadNote = { readId: randomUUID(), startedAt: Date.now(), version, file };
  const key = notePath(folder);
  try {
    await scheduleDeletion({
      workspaceId,
      objectKeys: [key, resultPath(folder, note.readId)],
      deleteAfter: new Date(note.startedAt + CLEAN_UP_MS),
    });
  } catch (cause) {
    throw new KnowledgeFileRetryableError("knowledge_file_interrupted", { cause });
  }
  const body = new TextEncoder().encode(JSON.stringify(note));
  const created = await storage.putObjectIfAbsent({
    key,
    contentType: "application/json",
    body,
    sha256: createHash("sha256").update(body).digest("hex"),
  });
  if (created) return { note, created };
  // Another request asked first: wait for its read.
  const winner = await loadJson(storage, key, ReadNote);
  if (!winner) throw new KnowledgeFileRetryableError("knowledge_file_interrupted");
  return { note: winner, created };
}

/** The workspace of every read this worker has taken on. */
const workerReads: string[] = [];

/**
 * One attempt of the worker's read. Leaves the text or the reason there is
 * none, and throws only what another attempt may fix.
 */
export async function runKnowledgeFileRead(
  storage: ObjectStorage,
  parser: DocumentParser,
  { workspaceId, fileId, readId, parserVersion }: KnowledgeFileReadInput,
  { attempt, signal }: { attempt: number; signal?: AbortSignal | undefined },
): Promise<void> {
  const folder = fileFolder(workspaceId, fileId);
  const loadNote = async () => {
    const note = await loadJson(storage, notePath(folder, parserVersion), ReadNote);
    return note?.readId === readId &&
      note.file.workspaceId === workspaceId &&
      note.file.id === fileId &&
      note.file.objectKey.startsWith(folder)
      ? note
      : null;
  };
  const note = await loadNote();
  const resultKey = resultPath(folder, readId, parserVersion);
  if (!note || (await loadJson(storage, resultKey, ReadResult))) return;
  const write = async (result: ReadResult) => {
    // Deleted meanwhile, with its original or as given up: leave nothing behind.
    if (!(await loadNote())) return;
    const body = new TextEncoder().encode(JSON.stringify(result));
    await storage.putObject({
      key: resultKey,
      contentType: "application/json",
      body,
      sha256: createHash("sha256").update(body).digest("hex"),
    });
  };
  const left = note.startedAt + KNOWLEDGE_FILE_READ_MS - Date.now();
  if (left <= 0) return;
  if (attempt > KNOWLEDGE_FILE_READ_ATTEMPTS)
    return await write({ code: "knowledge_file_interrupted" });
  // Only during a rollout: another attempt may reach a worker of that version.
  if (parserVersion !== KNOWLEDGE_FILE_PARSER_VERSION)
    throw new Error("This worker has another version of the parser");
  if (
    workerReads.length >= WORKER_READS ||
    workerReads.filter((id) => id === workspaceId).length >= WORKER_READS_PER_WORKSPACE
  )
    return await write({ code: "knowledge_file_busy" });
  const deadline = AbortSignal.timeout(left);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const options = { signal: stop, wait: WORKER_WAIT };
  const read = async (): Promise<ReadResult> => {
    const { bytes, sourceVersion } = await loadKnowledgeFile(storage, note.file);
    const { text } = await parser.parse(bytes, note.file, options);
    return text.trim() ? { text, sourceVersion } : { code: "knowledge_file_no_text" };
  };
  let result: ReadResult;
  workerReads.push(workspaceId);
  try {
    result = await (parser.turn?.(note.file, options, read) ?? read());
  } catch (error) {
    if (deadline.aborted) return;
    const known =
      error instanceof KnowledgeFileRefusedError
        ? error
        : signal?.aborted
          ? null
          : parserRefusal(error);
    if (!known || known.code === "knowledge_file_interrupted") throw error;
    result = { code: known.code };
  } finally {
    workerReads.splice(workerReads.indexOf(workspaceId), 1);
  }
  await write(result);
}

/**
 * Deletes what a read left beside an original that is being deleted. Throws
 * when it can't, so the original's own deletion is tried again.
 */
export async function deleteKnowledgeFileText(
  storage: Pick<ObjectStorage, "deleteObject"> & Partial<Pick<ObjectStorage, "getObjectBytes">>,
  originalKey: string,
): Promise<void> {
  // Originals are kept under several names in their file's folder, not only `original/`.
  const folder = /^workspaces\/[^/]+\/files\/[^/]+\/(?!text\/)/u.exec(originalKey)?.[0];
  if (!folder || !storage.getObjectBytes) return;
  const object = await storage.getObjectBytes(notePath(folder));
  if (!object) return;
  let readId: string | undefined;
  try {
    readId = ReadNote.pick({ readId: true }).parse(
      JSON.parse(new TextDecoder().decode(object.bytes)),
    ).readId;
  } catch {
    // Not a note this version can follow; its scheduled deletion takes the text.
  }
  if (readId) await storage.deleteObject(resultPath(folder, readId));
  await storage.deleteObject(notePath(folder));
}
