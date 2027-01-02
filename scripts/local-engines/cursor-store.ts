import type {
  LocalAgentDocument,
  LocalAgentRunDocument,
  LocalAgentRunFilter,
  LocalAgentStore,
} from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

type Pages = Pick<
  typeof import("@cursor/sdk"),
  "paginateAgentDocuments" | "paginateCheckpointBlobIds" | "paginateRunDocuments"
>;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const wanted = (ids: readonly string[] | undefined, id: string) => !ids?.length || ids.includes(id);

/** Writes to one file, in order. Different files never wait for each other. */
const writing = new Map<string, Promise<void>>();
async function inOrder(path: string, write: () => Promise<void>) {
  const turn = (writing.get(path) ?? Promise.resolve()).then(write);
  const settled = turn.catch(() => {});
  writing.set(path, settled);
  try {
    await turn;
  } finally {
    if (writing.get(path) === settled) writing.delete(path);
  }
}

/** One file per entry. A reader sees the whole old file or the whole new one. */
function folder(directory: string) {
  const file = (id: string) => join(directory, `${encodeURIComponent(id)}.entry`);
  return {
    async get(id: string) {
      try {
        return await readFile(file(id));
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    put: (id: string, data: string | Uint8Array) =>
      inOrder(file(id), async () => {
        const temporary = join(directory, `${randomUUID()}.tmp`);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, data, { mode: 0o600 });
        await rename(temporary, file(id));
      }),
    remove: (id: string) => inOrder(file(id), () => rm(file(id), { force: true })),
    async ids() {
      try {
        return (await readdir(directory))
          .filter((name) => name.endsWith(".entry"))
          .map((name) => decodeURIComponent(name.slice(0, -".entry".length)));
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },
  };
}

/** JSON documents in a folder. */
function documents<T>(directory: string) {
  const files = folder(directory);
  const get = async (id: string) => {
    const data = await files.get(id);
    return data && (JSON.parse(data.toString("utf8")) as T);
  };
  return {
    get,
    remove: files.remove,
    async put(id: string, document: T) {
      await files.put(id, JSON.stringify(document));
      return structuredClone(document);
    },
    async all() {
      const found = await Promise.all((await files.ids()).map(get));
      return found.filter((document) => document !== null);
    },
  };
}

/**
 * Where Cursor's SDK keeps one chat. Its own JSONL store rewrites a whole file
 * for every piece of streamed text, one write at a time for the whole process,
 * so many chats at once slow each other down. Here each entry is its own file,
 * and run events are not kept: answers are read from `onDelta`, never replayed.
 *
 * Files are not synced to disk. After a power loss a chat may not resume, and
 * the host's history then rebuilds it.
 */
export function cursorStore(root: string, pages: Pages): LocalAgentStore {
  const agents = documents<LocalAgentDocument>(join(root, "agents"));
  const runs = documents<LocalAgentRunDocument>(join(root, "runs"));
  // Checkpoint ids are hashes, so a chat's blobs are kept apart by agent.
  const blobs = (agentId: string) => folder(join(root, "checkpoints", encodeURIComponent(agentId)));
  const matching = async (filter?: LocalAgentRunFilter) =>
    (await runs.all()).filter(
      (run) => wanted(filter?.agentIds, run.agentId) && wanted(filter?.runIds, run.runId),
    );
  const owners = async (ids?: readonly string[]) =>
    ids?.length ? ids : (await agents.all()).map((agent) => agent.agentId);
  return {
    persistRunEvents: false,
    agents: {
      get: ({ agentId }) => agents.get(agentId),
      create: ({ agent }) => agents.put(agent.agentId, agent),
      update: ({ agent }) => agents.put(agent.agentId, agent),
      async delete({ filter }) {
        for (const agent of await agents.all())
          if (
            wanted(filter.agentIds, agent.agentId) &&
            (filter.cwd === undefined || filter.cwd === agent.cwd)
          )
            await agents.remove(agent.agentId);
      },
      list: async (input) => pages.paginateAgentDocuments(await agents.all(), input?.filter),
    },
    runs: {
      async get({ agentId, runId }) {
        const run = await runs.get(runId);
        return run?.agentId === agentId ? run : null;
      },
      create: ({ run }) => runs.put(run.runId, run),
      update: ({ run }) => runs.put(run.runId, run),
      async delete({ filter }) {
        for (const run of await matching(filter)) await runs.remove(run.runId);
      },
      list: async (input) =>
        pages.paginateRunDocuments(await matching(input?.filter), input?.filter),
    },
    checkpoints: {
      get: ({ agentId, blobId }) => blobs(agentId).get(blobId),
      create: ({ agentId, blobId, data }) => blobs(agentId).put(blobId, data),
      update: ({ agentId, blobId, data }) => blobs(agentId).put(blobId, data),
      async delete({ filter }) {
        for (const agentId of await owners(filter.agentIds))
          for (const blobId of await blobs(agentId).ids())
            if (wanted(filter.blobIds, blobId)) await blobs(agentId).remove(blobId);
      },
      async list(input) {
        const ids = await Promise.all(
          (await owners(input?.filter?.agentIds)).map((agentId) => blobs(agentId).ids()),
        );
        return pages.paginateCheckpointBlobIds(
          ids.flat().filter((blobId) => wanted(input?.filter?.blobIds, blobId)),
          input?.filter,
        );
      },
    },
    runEvents: {
      async append() {
        throw new Error("This store keeps no run events");
      },
      list: async () => ({ items: [] }),
      delete: async () => {},
    },
  };
}
