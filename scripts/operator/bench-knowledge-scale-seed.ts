/**
 * Bulk seeding for the tiered Knowledge scale benchmark. Everything is built
 * inside PostgreSQL with set-based statements (no row is sent from the
 * client), in batches of entries, so a million-chunk tier loads in minutes.
 *
 * The rows are the ones the product writes: an entry, its first revision and
 * publication decision, the keyword projection built by the production
 * function `knowledge_index_revision`, and one vector per chunk where
 * `knowledgeIndexChunks` would cut it, with the index job marked ready. When
 * the storage of Knowledge changes, this file is the one place to change.
 */
import type postgres from "postgres";
import {
  CHUNK_SIZE,
  CHUNK_STEP,
  layoutBounds,
  topicExpression,
  type TierShape,
  type VisibilityLayout,
} from "./bench-knowledge-scale-shape";

export type SeedOptions = {
  shape: TierShape;
  layout: VisibilityLayout;
  topics: number;
  dimensions: number;
  model: string;
  /** Entries per batch (one transaction each). */
  batchEntries: number;
  /** Leave vectors out and the index jobs queued (the indexing benchmark embeds them). */
  queueOnly?: boolean;
  /**
   * The organization to create. The caller picks it so it can delete the
   * organization even when seeding fails partway.
   */
  accountId?: string;
  onProgress?: (done: number, total: number) => void;
};

export type SeededTier = {
  accountId: string;
  /** One per layout workspace, in layout order. */
  workspaceIds: string[];
  timings: {
    setupSeconds: number;
    rowsSeconds: number;
    analyzeSeconds: number;
  };
  counts: { entries: number; chunks: number };
  /** One query vector per topic: its centre plus fresh noise, normalized. */
  queryVectors: Map<number, number[]>;
};

const NOISE_VECTORS = 1024;

/** Every organization the seeder creates has this name, so a leftover is easy to find. */
export const BENCHMARK_ORGANIZATION_NAME = "Knowledge scale benchmark";

/** A reserved connection has no `begin`, so its transactions are spelled out. */
async function inTransaction(
  conn: postgres.ReservedSql,
  work: (tx: postgres.ReservedSql) => Promise<void>,
): Promise<void> {
  await conn`BEGIN`;
  try {
    await work(conn);
    await conn`COMMIT`;
  } catch (error) {
    await conn`ROLLBACK`.catch(() => undefined);
    throw error;
  }
}

/**
 * Runs `work` in a transaction that can see the benchmark organization's
 * Knowledge rows. Those tables FORCE row-level security on the
 * `opengeni.account_id` setting, which binds their owner too: a seed role
 * without BYPASSRLS (a staging table owner) sees none of the rows outside a
 * transaction that sets it, so its counts read zero and its deletes match
 * nothing.
 */
export async function asBenchmarkAccount<T>(
  admin: postgres.Sql,
  accountId: string,
  work: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<T> {
  return (await admin.begin(async (tx) => {
    await tx`SELECT set_config('opengeni.account_id',${accountId},true)`;
    return work(tx);
  })) as T;
}

/** The vectors stored for a benchmark organization. */
export async function countSeededVectors(admin: postgres.Sql, accountId: string): Promise<number> {
  const [row] = await asBenchmarkAccount(
    admin,
    accountId,
    (tx) => tx<{ count: number }[]>`
      SELECT count(*)::int AS count FROM knowledge_entry_vectors WHERE account_id=${accountId}`,
  );
  return row?.count ?? 0;
}

const PARAGRAPHS = 4096;

/** The SQL CASE that maps an entry's layout fraction to its layout index (-1: organization). */
function scopeCase(layout: VisibilityLayout): string {
  const fraction = "((b.n::bigint * 2654435761) % 4294967296) / 4294967296.0";
  const arms = layoutBounds(layout)
    .slice(0, -1)
    .map(
      (bound) =>
        `WHEN ${fraction} < ${bound.to} THEN ${bound.scope === "organization" ? -1 : bound.scope}`,
    );
  const last = layoutBounds(layout).at(-1)!;
  const fallback = last.scope === "organization" ? -1 : last.scope;
  return arms.length === 0 ? String(fallback) : `CASE ${arms.join(" ")} ELSE ${fallback} END`;
}

/**
 * Every topic searched needs entries, or its queries match nothing and the
 * match rate drifts. Indexing (`queueOnly`) runs no topic queries, so any
 * topic count is fine there.
 */
export function checkTopicsFit(options: Pick<SeedOptions, "shape" | "topics" | "queueOnly">): void {
  if (!options.queueOnly && options.topics > options.shape.entries)
    throw new Error(
      `--topics ${options.topics} is more than the ${options.shape.entries} entries of this tier: some topics would have none`,
    );
}

export async function seedTier(admin: postgres.Sql, options: SeedOptions): Promise<SeededTier> {
  const { shape, layout, topics, dimensions } = options;
  checkTopicsFit(options);
  const accountId = options.accountId ?? crypto.randomUUID();
  const workspaceIds = layout.workspaces.map(() => crypto.randomUUID());
  const span = shape.documentChunks.max - shape.documentChunks.min + 1;
  const started = performance.now();
  // Temporary tables live on one session, so the whole seed holds one connection.
  const conn = await admin.reserve();
  try {
    await inTransaction(conn, async (tx) => {
      await tx`SELECT set_config('opengeni.account_id',${accountId},true)`;
      await tx`INSERT INTO managed_accounts(id,name) VALUES(${accountId},${BENCHMARK_ORGANIZATION_NAME})`;
      for (const [index, workspaceId] of workspaceIds.entries()) {
        await tx`SELECT set_config('opengeni.workspace_id',${workspaceId},true)`;
        await tx`INSERT INTO workspaces(id,account_id,name)
          VALUES(${workspaceId},${accountId},${`Benchmark ${layout.workspaces[index]!.name}`})`;
        await tx`INSERT INTO workspace_inference_controls(workspace_id,account_id)
          VALUES(${workspaceId},${accountId})`;
      }
    });
    // Filler paragraphs of skewed words, reused by every entry: generating
    // every word of a 4-million-chunk corpus would take longer than storing it.
    await conn`CREATE TEMP TABLE bench_paragraphs AS
      SELECT k, left((SELECT string_agg('w' || floor(5000 * power(random(), 3))::int, ' ')
          FROM generate_series(1, 260) w WHERE k IS NOT NULL), ${CHUNK_STEP - 6}::int) AS text
      FROM generate_series(0, ${PARAGRAPHS - 1}::int) k`;
    await conn`CREATE UNIQUE INDEX ON bench_paragraphs(k)`;
    // Topic centres and a pool of noise vectors. A chunk is its topic's centre
    // plus two pool vectors, normalized: about 0.3 cosine similarity to a
    // query for its topic and about 0 to any other.
    await conn`CREATE TEMP TABLE bench_noise AS
      SELECT k, (SELECT array_agg(random() - 0.5) FROM generate_series(1, ${dimensions}::int)
        WHERE k IS NOT NULL)::vector AS v
      FROM generate_series(0, ${NOISE_VECTORS - 1}::int) k`;
    await conn`CREATE UNIQUE INDEX ON bench_noise(k)`;
    await conn`CREATE TEMP TABLE bench_topics AS
      SELECT k AS topic, (SELECT array_agg(random() - 0.5) FROM generate_series(1, ${dimensions}::int)
        WHERE k IS NOT NULL)::vector AS centre
      FROM generate_series(0, ${topics - 1}::int) k`;
    await conn`CREATE UNIQUE INDEX ON bench_topics(topic)`;
    // Entries 1..documents are long documents, the rest one-chunk notes. The
    // products are bigint: from the 4M tier on, n * 40503 passes 2^31. The
    // stride shares no factor with the topic count (topicOf), so every topic
    // gets entries.
    await conn.unsafe(`CREATE TEMP TABLE bench_entries AS
      SELECT b.n, gen_random_uuid() AS id, gen_random_uuid() AS revision_id,
        ${topicExpression("b.n", topics)} AS topic,
        CASE WHEN b.n <= ${shape.documents} THEN ${shape.documentChunks.min} + ((b.n::bigint * 7919) % ${span})::int ELSE 1 END AS chunks,
        ${scopeCase(layout)} AS place
      FROM generate_series(1, ${shape.entries}) b(n)`);
    await conn`CREATE INDEX ON bench_entries(place, n)`;
    await conn`ANALYZE bench_entries`;
    const setupSeconds = (performance.now() - started) / 1_000;

    const rowsStarted = performance.now();
    let done = 0;
    // Batches never span a scope, so each one can name its own workspace.
    for (let place = -1; place < layout.workspaces.length; place += 1) {
      const [range] = await conn<{ first: number | null; last: number | null }[]>`
        SELECT min(n) AS first, max(n) AS last FROM bench_entries WHERE place=${place}`;
      if (range?.first === null || range?.first === undefined) continue;
      // Organization-wide entries were written from the first workspace.
      const workspaceId = workspaceIds[place < 0 ? 0 : place]!;
      let cursor = range.first - 1;
      while (cursor < range.last!) {
        const [next] = await conn<{ n: number | null; count: number }[]>`
          SELECT max(n) AS n, count(*)::int AS count FROM (
            SELECT n FROM bench_entries WHERE place=${place} AND n>${cursor}
            ORDER BY n LIMIT ${options.batchEntries}) s`;
        const upTo = next!.n!;
        await seedBatch(conn, {
          accountId,
          workspaceId,
          place,
          from: cursor,
          to: upTo,
          options,
        });
        cursor = upTo;
        done += next!.count;
        options.onProgress?.(done, shape.entries);
      }
    }
    const rowsSeconds = (performance.now() - rowsStarted) / 1_000;
    const analyzeStarted = performance.now();
    for (const table of [
      "knowledge_entries",
      "knowledge_entry_revisions",
      "knowledge_entry_decisions",
      "knowledge_entry_search",
      "knowledge_entry_vectors",
      "knowledge_index_jobs",
    ])
      await conn.unsafe(`ANALYZE ${table}`);
    const analyzeSeconds = (performance.now() - analyzeStarted) / 1_000;
    const [counts] = await conn<{ entries: number; chunks: number }[]>`
      SELECT count(*)::int AS entries, coalesce(sum(chunks),0)::int AS chunks FROM bench_entries`;
    const queries = await conn<{ topic: number; embedding: string }[]>`
      SELECT topic, l2_normalize(centre + (SELECT array_agg((random() - 0.5) * 1.4142)
        FROM generate_series(1, ${dimensions}::int) WHERE topic IS NOT NULL)::vector)::text AS embedding
      FROM bench_topics`;
    return {
      accountId,
      workspaceIds,
      timings: { setupSeconds, rowsSeconds, analyzeSeconds },
      counts: counts!,
      queryVectors: new Map(
        queries.map((row) => [row.topic, JSON.parse(row.embedding) as number[]]),
      ),
    };
  } finally {
    await conn`DROP TABLE IF EXISTS bench_paragraphs, bench_noise, bench_topics, bench_entries`.catch(
      () => undefined,
    );
    conn.release();
  }
}

async function seedBatch(
  conn: postgres.ReservedSql,
  input: {
    accountId: string;
    workspaceId: string;
    place: number;
    from: number;
    to: number;
    options: SeedOptions;
  },
): Promise<void> {
  const { accountId, workspaceId, place, from, to, options } = input;
  const { model, dimensions } = options;
  await inTransaction(conn, async (tx) => {
    await tx`SELECT set_config('opengeni.account_id',${accountId},true),
      set_config('opengeni.workspace_id',${workspaceId},true)`;
    // Content: paragraphs of the pool, with the topic's two marker words at
    // the start of every fourth one, cut to a length that makes exactly the
    // entry's chunk count.
    await tx`CREATE TEMP TABLE bench_batch ON COMMIT DROP AS
      SELECT e.n, e.id, e.revision_id, e.topic, e.chunks, e.place,
        left(c.text, CASE WHEN e.chunks = 1 THEN 700
          ELSE ${CHUNK_STEP}::int * (e.chunks - 1) + ${CHUNK_SIZE - 100}::int END) AS content
      FROM bench_entries e
      CROSS JOIN LATERAL (
        SELECT string_agg(CASE WHEN i % 4 = 0 THEN 'alpha' || e.topic || ' beta' || e.topic || ' ' ELSE '' END
          || p.text, ' ' ORDER BY i) AS text
        FROM generate_series(0, e.chunks + 1) i
        JOIN bench_paragraphs p ON p.k = (e.n * 31 + i * 977) % ${PARAGRAPHS}::int
      ) c
      WHERE e.place=${place} AND e.n>${from} AND e.n<=${to}`;
    await tx`INSERT INTO knowledge_entries(id,account_id,origin_workspace_id,scope,scope_workspace_id)
      SELECT id,${accountId},${workspaceId},
        CASE WHEN place < 0 THEN 'organization' ELSE 'workspace' END,
        CASE WHEN place < 0 THEN NULL ELSE ${workspaceId}::uuid END
      FROM bench_batch`;
    // The revision insert also queues each revision's index job.
    await tx`INSERT INTO knowledge_entry_revisions(id,account_id,entry_id,number,body,preview,actor)
      SELECT revision_id,${accountId},id,1,jsonb_build_object('kind','note',
          'title',CASE WHEN chunks = 1 THEN 'Note ' ELSE 'Document ' END || n || ' on topic ' || topic,
          'content',content,'groupIds','[]'::jsonb,'relationships','[]'::jsonb,'evidence','[]'::jsonb),
        left(content,512),'{}'
      FROM bench_batch`;
    await tx`INSERT INTO knowledge_entry_decisions(account_id,entry_id,revision_id,version,outcome,actor)
      SELECT ${accountId},id,revision_id,1,'published','{}' FROM bench_batch`;
    await tx`UPDATE knowledge_entries e SET version=1,published_revision_id=b.revision_id,
        latest_revision_id=b.revision_id
      FROM bench_batch b WHERE e.account_id=${accountId} AND e.id=b.id`;
    // The keyword projection, built by the function every save uses.
    await tx`SELECT knowledge_index_revision(${accountId},id,revision_id,
        (CASE WHEN chunks = 1 THEN 'Note ' ELSE 'Document ' END || n || ' on topic ' || topic) || E'\n' || content)
      FROM bench_batch`;
    if (options.queueOnly) return;
    await tx`INSERT INTO knowledge_entry_vectors(account_id,entry_id,revision_id,generation,chunk_index,
        model,dimensions,field,start_offset,end_offset,text,text_codec_version,embedding)
      SELECT ${accountId},b.id,b.revision_id,1,i,${model},${dimensions},'content',${CHUNK_STEP}::int*i,
        least(${CHUNK_STEP}::int*i+${CHUNK_SIZE}::int,length(b.content)),
        substring(b.content FROM ${CHUNK_STEP}::int*i+1 FOR ${CHUNK_SIZE}::int),1,
        l2_normalize(t.centre + na.v + nb.v)
      FROM bench_batch b
      JOIN bench_topics t ON t.topic=b.topic
      CROSS JOIN LATERAL generate_series(0, b.chunks - 1) i
      JOIN bench_noise na ON na.k = (b.n * 31 + i * 7) % ${NOISE_VECTORS}::int
      JOIN bench_noise nb ON nb.k = (b.n * 17 + i * 131 + 500) % ${NOISE_VECTORS}::int`;
    await tx`UPDATE knowledge_index_jobs j SET state='ready',model=${model},dimensions=${dimensions},
        generation=1,completed_generation=1,next_index=b.chunks
      FROM bench_batch b WHERE j.account_id=${accountId} AND j.revision_id=b.revision_id`;
  });
}

/**
 * Takes the session-tenancy fence of every workspace of the organization,
 * shared, as `withWorkspaceRls` does for the product's own deletes (the key
 * `session-tenancy:<workspace id>` through `hashtextextended`). Deleting the
 * organization cascades to its workspaces, and the tenancy triggers on the
 * tables under them reject a change whose backend does not hold that fence.
 * Taken in workspace id order, before any row lock, like every application
 * transaction.
 */
export async function holdWorkspaceTenancyFences(
  tx: postgres.TransactionSql,
  accountId: string,
): Promise<string[]> {
  const workspaces = await tx<{ id: string }[]>`
    SELECT id::text AS id FROM workspaces WHERE account_id=${accountId} ORDER BY id`;
  for (const { id } of workspaces)
    await tx`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`session-tenancy:${id}`}::text, 0))`;
  return workspaces.map(({ id }) => id);
}

/** Runs `work` again after a deadlock, serialization failure or lock timeout. */
async function retryingLocks<T>(label: string, work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (!(code === "40P01" || code === "40001" || code === "55P03") || attempt >= 10) throw error;
      console.error(`${label}: ${String(code)}, retrying (attempt ${attempt})`);
      await Bun.sleep(2_000 * attempt);
    }
  }
}

/**
 * Deletes a benchmark organization and everything under it, in short
 * transactions, so a shared database's other work never waits long on it.
 *
 * - Its index jobs go first: a worker indexing one of them writes usage rows
 *   for the organization, which would deadlock with the deletes below.
 * - Then its entries, a few hundred per transaction; each cascades to the
 *   entry's revisions, keyword projection and vectors.
 * - Then the organization itself, which is small by then. One cascading
 *   delete of a whole tier held the organization's row for minutes on
 *   staging: a worker's insert that references the organization waited on it,
 *   and other workers queued behind that worker's advisory lock.
 *   It holds the session-tenancy fence of each of its workspaces first
 *   (holdWorkspaceTenancyFences), as the product's deletes do; the
 *   cascade-root inventory in packages/db/test/session-event-writer-audit.test.ts
 *   pins that.
 */
export async function deleteBenchmarkOrganization(
  admin: postgres.Sql,
  accountId: string,
  name: string,
): Promise<void> {
  const label = `deleting ${accountId}`;
  // Nothing is deleted from an organization that is not the benchmark's. An
  // id with no organization has no rows (every row references it): done.
  const [organization] = await admin<{ name: string }[]>`
    SELECT name FROM managed_accounts WHERE id=${accountId}`;
  if (!organization) return;
  if (organization.name !== name)
    throw new Error(
      `organization ${accountId} is named "${organization.name}", not "${name}": it is not a benchmark organization, so nothing was deleted`,
    );
  // Every step sets the organization: see asBenchmarkAccount.
  await retryingLocks(label, () =>
    asBenchmarkAccount(
      admin,
      accountId,
      (tx) => tx`DELETE FROM knowledge_index_jobs WHERE account_id=${accountId}`,
    ),
  );
  for (;;) {
    const deleted = await retryingLocks(label, () =>
      asBenchmarkAccount(
        admin,
        accountId,
        (tx) => tx`DELETE FROM knowledge_entries WHERE account_id=${accountId} AND id IN (
          SELECT id FROM knowledge_entries WHERE account_id=${accountId} LIMIT 300)`,
      ),
    );
    if (deleted.count === 0) break;
  }
  // The organization's delete would otherwise cascade to whatever the batches
  // missed, in the one long transaction the batches exist to avoid.
  const [rest] = await asBenchmarkAccount(
    admin,
    accountId,
    (tx) => tx<{ jobs: number; entries: number }[]>`
      SELECT (SELECT count(*)::int FROM knowledge_index_jobs WHERE account_id=${accountId}) AS jobs,
        (SELECT count(*)::int FROM knowledge_entries WHERE account_id=${accountId}) AS entries`,
  );
  if ((rest?.jobs ?? 0) + (rest?.entries ?? 0) > 0)
    throw new Error(
      `organization ${accountId} still has ${rest?.entries} entries and ${rest?.jobs} index jobs after the batched delete`,
    );
  await retryingLocks(label, () =>
    asBenchmarkAccount(admin, accountId, async (tx) => {
      await tx`SET LOCAL lock_timeout = '20s'`;
      await holdWorkspaceTenancyFences(tx, accountId);
      await tx`DELETE FROM managed_accounts WHERE id=${accountId} AND name=${name}`;
    }),
  );
  const [left] = await admin<{ count: number }[]>`
    SELECT count(*)::int AS count FROM managed_accounts WHERE id=${accountId}`;
  if ((left?.count ?? 0) > 0)
    throw new Error(`organization ${accountId} is still there after its delete`);
}
