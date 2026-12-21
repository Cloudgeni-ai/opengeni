import {
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  completeKnowledgeIndexJob,
  readKnowledgeIndexSource,
  type Database,
  type KnowledgeIndexClaim,
  type KnowledgeIndexProjectionChunk,
} from "@opengeni/db";
import {
  knowledgeIndexChunks,
  type DocumentEmbedder,
  type KnowledgeIndexChunk,
} from "../../packages/documents/src/index";

/** Chunks per embedding request, as the worker sends them by default. */
export const INDEX_BATCH_CHUNKS = 32;

/** The four index-job operations the eval uses, so a test can stand in for the database. */
export type IndexStore = {
  /** Claims at most one due job: a claim is a five-minute lease. */
  claimOne(model: string, dimensions: number): Promise<KnowledgeIndexClaim | null>;
  /** The claimed revision's text, or null when it can no longer be indexed. Renews the lease. */
  read(
    claim: KnowledgeIndexClaim,
  ): Promise<{ entry: Parameters<typeof knowledgeIndexChunks>[0]; nextIndex: number } | null>;
  /** Stores the next chunks and renews the lease. */
  append(
    claim: KnowledgeIndexClaim,
    expectedNextIndex: number,
    chunks: KnowledgeIndexProjectionChunk[],
  ): Promise<unknown>;
  complete(claim: KnowledgeIndexClaim, expectedNextIndex: number): Promise<{ status: string }>;
};

export function databaseIndexStore(db: Database): IndexStore {
  return {
    claimOne: async (model, dimensions) =>
      (await claimKnowledgeIndexJobs(db, { model, dimensions, limit: 1 }))[0] ?? null,
    read: (claim) => readKnowledgeIndexSource(db, claim),
    append: (claim, expectedNextIndex, chunks) =>
      appendKnowledgeIndexChunks(db, claim, expectedNextIndex, chunks),
    complete: (claim, expectedNextIndex) => completeKnowledgeIndexJob(db, claim, expectedNextIndex),
  };
}

/**
 * Index every queued revision with the worker's chunks and inputs.
 *
 * One job is claimed at a time, when the eval is ready to start it. A claim is
 * a five-minute lease that only reading and appending renew, so jobs claimed
 * together would sit leased and untouched behind the ones before them and
 * could expire before their turn.
 *
 * Each pass either completes its job or throws, and a job claimed beyond the
 * number of saved entries throws too, so the loop always ends. The caller
 * still checks that no job was left queued: "nothing is due" also describes a
 * job that is leased or deferred.
 */
export async function indexCorpus(
  store: IndexStore,
  embedder: Pick<DocumentEmbedder, "model" | "dimensions" | "embedMany">,
  entries: number,
): Promise<{ jobs: number; chunks: number }> {
  let jobs = 0;
  let chunks = 0;
  for (;;) {
    const claim = await store.claimOne(embedder.model, embedder.dimensions);
    if (!claim) return { jobs, chunks };
    // The database is this run's own and holds one revision per saved entry.
    if (jobs >= entries)
      throw new Error(
        `Claimed index job ${jobs + 1} for ${entries} saved entries (entry ${claim.entryId}): a completed job became due again.`,
      );
    try {
      const source = await store.read(claim);
      if (!source)
        throw new Error("its source could not be read (the revision is obsolete or unavailable)");
      let nextIndex = source.nextIndex;
      let batch: KnowledgeIndexChunk[] = [];
      const flush = async () => {
        if (batch.length === 0) return;
        const vectors = await embedder.embedMany(batch.map((chunk) => chunk.embeddingInput));
        if (vectors.length !== batch.length)
          throw new Error(
            `the provider returned ${vectors.length} vectors for ${batch.length} chunks`,
          );
        // A provider request slower than the lease fails here, at the append,
        // instead of writing under a lease another claimant may now hold.
        await store.append(
          claim,
          nextIndex,
          batch.map((chunk, position) => ({
            index: chunk.index,
            field: chunk.field,
            start: chunk.start,
            end: chunk.end,
            text: chunk.text,
            embedding: vectors[position]!,
          })),
        );
        nextIndex += batch.length;
        chunks += batch.length;
        batch = [];
      };
      for (const chunk of knowledgeIndexChunks(source.entry)) {
        if (chunk.index < nextIndex) continue;
        batch.push(chunk);
        if (batch.length === INDEX_BATCH_CHUNKS) await flush();
      }
      await flush();
      const completed = await store.complete(claim, nextIndex);
      if (completed.status !== "ready")
        throw new Error(`it ended ${completed.status}, expected ready`);
    } catch (error) {
      throw new Error(
        `Indexing entry ${claim.entryId} failed after ${jobs} of ${entries} entries: ${
          error instanceof Error ? error.message : String(error)
        }. The eval stops here: results from a partly indexed corpus would not be comparable.`,
        { cause: error },
      );
    }
    jobs += 1;
  }
}
