import type {
  RecordingChunk,
  RecordingChunkStore,
  StoredRecording,
  StoredRecordingChunk,
} from "./upload-types";

/**
 * The recordings this device still holds for `ownerId` (theirs, and those
 * with no owner), or for everyone when it is null: audio not on the server
 * yet, or a capture still going. Empty means signing them out loses nothing.
 */
export async function localRecordingsOf(
  store: RecordingChunkStore,
  ownerId: string | null,
): Promise<StoredRecording[]> {
  const recordings = await store.listRecordings();
  return ownerId === null
    ? recordings
    : recordings.filter((recording) => !recording.ownerId || recording.ownerId === ownerId);
}

/**
 * Remove from this device what {@link localRecordingsOf} finds for
 * `ownerId`: each recording and every chunk it still has. The server keeps
 * what it already received. Returns the ids removed.
 */
export async function discardLocalRecordingsOf(
  store: RecordingChunkStore,
  ownerId: string | null,
): Promise<string[]> {
  const removed: string[] = [];
  for (const recording of await localRecordingsOf(store, ownerId)) {
    await store.deleteRecording(recording.recordingId);
    removed.push(recording.recordingId);
  }
  return removed;
}

// --- Local stores -------------------------------------------------------------

/** A store that lives only as long as the page or process. For tests and short captures. */
export function createMemoryRecordingChunkStore(): RecordingChunkStore {
  const recordings = new Map<string, StoredRecording>();
  const chunks = new Map<string, RecordingChunk>();
  const key = (recordingId: string, track: number, chunk: number) =>
    `${recordingId}:${track}:${chunk}`;
  return {
    async putRecording(recording) {
      recordings.set(recording.recordingId, structuredClone(recording));
    },
    async getRecording(recordingId) {
      const found = recordings.get(recordingId);
      return found ? structuredClone(found) : null;
    },
    async listRecordings() {
      return [...recordings.values()].map((recording) => structuredClone(recording));
    },
    async deleteRecording(recordingId) {
      recordings.delete(recordingId);
      for (const [id, chunk] of chunks) if (chunk.recordingId === recordingId) chunks.delete(id);
    },
    async putChunk(chunk) {
      chunks.set(key(chunk.recordingId, chunk.trackNumber, chunk.chunkNumber), chunk);
    },
    async listChunks(recordingId) {
      return [...chunks.values()]
        .filter((chunk) => chunk.recordingId === recordingId)
        .sort((a, b) => a.trackNumber - b.trackNumber || a.chunkNumber - b.chunkNumber)
        .map(({ bytes, ...chunk }) => ({
          ...chunk,
          byteLength: bytes.byteLength,
        }));
    },
    async readChunk(recordingId, trackNumber, chunkNumber) {
      return chunks.get(key(recordingId, trackNumber, chunkNumber))?.bytes ?? null;
    },
    async deleteChunks(recordingId, trackNumber, chunkNumbers) {
      for (const chunk of chunkNumbers) chunks.delete(key(recordingId, trackNumber, chunk));
    },
  };
}

// Version 2 keeps chunk bytes apart from chunk details, so listing never reads audio.
const IDB_VERSION = 2;

/**
 * A browser store in IndexedDB that survives reloads, crashes and closed tabs.
 * Asks the browser to keep it from eviction where it can.
 */
export function createIndexedDbRecordingChunkStore(
  options: { databaseName?: string; indexedDB?: IDBFactory } = {},
): RecordingChunkStore {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory)
    throw new Error("IndexedDB is not available here; use another RecordingChunkStore.");
  const name = options.databaseName ?? "opengeni-recordings";
  let opening: Promise<IDBDatabase> | null = null;
  const open = () =>
    (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(name, IDB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (!db.objectStoreNames.contains("recordings")) {
          db.createObjectStore("recordings", { keyPath: "recordingId" });
        }
        if (!db.objectStoreNames.contains("chunks")) {
          const chunks = db.createObjectStore("chunks", {
            keyPath: ["recordingId", "trackNumber", "chunkNumber"],
          });
          chunks.createIndex("recordingId", "recordingId");
        }
        if (!db.objectStoreNames.contains("chunkBytes")) {
          db.createObjectStore("chunkBytes");
        }
        if (event.oldVersion === 1) {
          // Version 1 kept the bytes on the chunk record: move them out.
          const tx = request.transaction!;
          const bytesStore = tx.objectStore("chunkBytes");
          const cursor = tx.objectStore("chunks").openCursor();
          cursor.onsuccess = () => {
            const current = cursor.result;
            if (!current) return;
            const { bytes, ...chunk } = current.value as RecordingChunk;
            if (bytes) {
              bytesStore.put(bytes, [chunk.recordingId, chunk.trackNumber, chunk.chunkNumber]);
              current.update({ ...chunk, byteLength: bytes.byteLength });
            }
            current.continue();
          };
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        opening = null;
        reject(request.error);
      };
      void globalThis.navigator?.storage?.persist?.().catch(() => false);
    }));
  const run = async <T>(
    stores: string[],
    mode: IDBTransactionMode,
    work: (tx: IDBTransaction) => IDBRequest<T> | void,
  ): Promise<T> => {
    const db = await open();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      const request = work(tx);
      tx.oncomplete = () => resolve((request ? request.result : undefined) as T);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  };
  return {
    async putRecording(recording) {
      await run(["recordings"], "readwrite", (tx) => tx.objectStore("recordings").put(recording));
    },
    async getRecording(recordingId) {
      const found = await run<StoredRecording | undefined>(["recordings"], "readonly", (tx) =>
        tx.objectStore("recordings").get(recordingId),
      );
      return found ?? null;
    },
    async listRecordings() {
      return await run<StoredRecording[]>(["recordings"], "readonly", (tx) =>
        tx.objectStore("recordings").getAll(),
      );
    },
    async deleteRecording(recordingId) {
      await run(["recordings", "chunks", "chunkBytes"], "readwrite", (tx) => {
        const chunks = tx.objectStore("chunks");
        const bytes = tx.objectStore("chunkBytes");
        const keys = chunks.index("recordingId").getAllKeys(recordingId);
        keys.onsuccess = () => {
          for (const key of keys.result) {
            chunks.delete(key);
            bytes.delete(key);
          }
        };
        tx.objectStore("recordings").delete(recordingId);
      });
    },
    async putChunk(chunk) {
      const { bytes, ...details } = chunk;
      await run(["chunks", "chunkBytes"], "readwrite", (tx) => {
        tx.objectStore("chunkBytes").put(bytes, [
          chunk.recordingId,
          chunk.trackNumber,
          chunk.chunkNumber,
        ]);
        tx.objectStore("chunks").put({
          ...details,
          byteLength: bytes.byteLength,
        });
      });
    },
    async listChunks(recordingId) {
      // The index orders equal keys by primary key: track number, then chunk number.
      return await run<StoredRecordingChunk[]>(["chunks"], "readonly", (tx) =>
        tx.objectStore("chunks").index("recordingId").getAll(recordingId),
      );
    },
    async readChunk(recordingId, trackNumber, chunkNumber) {
      const found = await run<Uint8Array | undefined>(["chunkBytes"], "readonly", (tx) =>
        tx.objectStore("chunkBytes").get([recordingId, trackNumber, chunkNumber]),
      );
      return found ?? null;
    },
    async deleteChunks(recordingId, trackNumber, chunkNumbers) {
      await run(["chunks", "chunkBytes"], "readwrite", (tx) => {
        const chunks = tx.objectStore("chunks");
        const bytes = tx.objectStore("chunkBytes");
        for (const chunk of chunkNumbers) {
          chunks.delete([recordingId, trackNumber, chunk]);
          bytes.delete([recordingId, trackNumber, chunk]);
        }
      });
    },
  };
}
