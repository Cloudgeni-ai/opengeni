/**
 * Knowledge search at scale, on a local disposable real PostgreSQL. Never
 * point this at production: it creates accounts and tens of thousands of rows.
 *
 *   bun scripts/operator/bench-knowledge-search-scale.ts \
 *     [--entries 5000,20000] [--chunks 4] [--samples 30] [--out <dir>]
 *
 * Each size gets its own database. Entries, their keyword projection and
 * their vector chunks (default 3,072 dimensions, the default embedding size)
 * are seeded with SQL; searches then run through `searchKnowledgeEntries`,
 * the function the Knowledge tools and routes call, as the restricted
 * application role. Output is one JSON line per measurement. Results and how
 * to read them: docs/benchmarks/knowledge-search-scale.md.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { searchKnowledgeEntries } from "@opengeni/core";
import { createDb, type KnowledgeContext } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";

const DIMENSIONS = 3072;
const MODEL = "bench-synthetic-3072";
const TOPICS = 64;
// Chunks as `knowledgeIndexChunks` cuts them: 1,200 characters, 160 shared.
const CHUNK_SIZE = 1200;
const CHUNK_STEP = 1040;
const WARMUPS = 3;

type Options = { entries: number[]; chunks: number; samples: number; out: string | null };

function parseOptions(argv: string[]): Options {
  const options: Options = { entries: [5_000, 20_000], chunks: 4, samples: 30, out: null };
  const whole = (flag: string, value: string, max: number) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > max)
      throw new Error(`${flag} takes whole numbers from 1 to ${max}`);
    return parsed;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--entries")
      options.entries = value.split(",").map((size) => whole(flag, size, 200_000));
    else if (flag === "--chunks") options.chunks = whole(flag, value, 16);
    else if (flag === "--samples") options.samples = whole(flag, value, 1_000);
    else if (flag === "--out") options.out = value;
    else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

type Fixture = { accountId: string; workspaceId: string; context: KnowledgeContext };

/**
 * One workspace of `entries` published notes in 64 topics. An entry of topic
 * k holds the two marker words `alphak` and `betak` among skewed filler words,
 * and each of its chunk vectors is its topic's centre plus equal-sized noise:
 * about 0.5 cosine similarity to a query for that topic, about 0 to any other.
 * So a topic query matches one entry in 64 by keyword and by meaning.
 */
async function seed(shared: SharedTestDatabase, entries: number, chunks: number): Promise<Fixture> {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const contentLength = CHUNK_STEP * (chunks - 1) + CHUNK_SIZE - 100;
  const words = Math.ceil(contentLength / 5);
  await shared.admin.begin(async (admin) => {
    await admin`SELECT set_config('opengeni.account_id',${accountId},true),
      set_config('opengeni.workspace_id',${workspaceId},true)`;
    await admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge search scale benchmark')`;
    await admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Disposable search fixture')`;
    await admin`INSERT INTO workspace_inference_controls(workspace_id,account_id) VALUES(${workspaceId},${accountId})`;
    await admin`CREATE TEMP TABLE bench_entries ON COMMIT DROP AS
      SELECT gen_random_uuid() AS id, gen_random_uuid() AS revision_id, n, n % ${TOPICS} AS topic,
        left((SELECT string_agg(CASE WHEN w % 23 = 0 THEN 'alpha' || (n % ${TOPICS})
            WHEN w % 23 = 11 THEN 'beta' || (n % ${TOPICS})
            ELSE 'w' || floor(5000 * power(random(), 3))::int END, ' ' ORDER BY w)
          FROM generate_series(1, ${words}::int) w WHERE n IS NOT NULL), ${contentLength}::int) AS content
      FROM generate_series(1, ${entries}::int) n`;
    await admin`CREATE TEMP TABLE bench_topics ON COMMIT DROP AS
      SELECT k AS topic, (SELECT array_agg(random() - 0.5) FROM generate_series(1, ${DIMENSIONS}::int)
        WHERE k IS NOT NULL)::vector AS centre
      FROM generate_series(0, ${TOPICS - 1}::int) k`;
    await admin`INSERT INTO knowledge_entries(id,account_id,origin_workspace_id,scope,scope_workspace_id)
      SELECT id,${accountId},${workspaceId},'workspace',${workspaceId} FROM bench_entries`;
    // The revision insert also queues each revision's index job.
    await admin`INSERT INTO knowledge_entry_revisions(id,account_id,entry_id,number,body,preview,actor)
      SELECT revision_id,${accountId},id,1,jsonb_build_object('kind','note',
        'title','Topic ' || topic || ' note ' || n,'content',content,
        'groupIds','[]'::jsonb,'relationships','[]'::jsonb,'evidence','[]'::jsonb),left(content,512),'{}'
      FROM bench_entries`;
    await admin`INSERT INTO knowledge_entry_decisions(account_id,entry_id,revision_id,version,outcome,actor)
      SELECT ${accountId},id,revision_id,1,'published','{}' FROM bench_entries`;
    await admin`UPDATE knowledge_entries e SET version=1,published_revision_id=b.revision_id,
        latest_revision_id=b.revision_id
      FROM bench_entries b WHERE e.account_id=${accountId} AND e.id=b.id`;
    // The keyword projection, built by the function every save uses.
    await admin`SELECT knowledge_index_revision(${accountId},id,revision_id,
        'Topic ' || topic || ' note ' || n || E'\n' || content) FROM bench_entries`;
    await admin`INSERT INTO knowledge_entry_vectors(account_id,entry_id,revision_id,generation,chunk_index,
        model,dimensions,field,start_offset,end_offset,text,text_codec_version,embedding)
      SELECT ${accountId},b.id,b.revision_id,1,i,${MODEL},${DIMENSIONS},'content',${CHUNK_STEP}*i,
        least(${CHUNK_STEP}*i+${CHUNK_SIZE},length(b.content)),
        substring(b.content FROM ${CHUNK_STEP}*i+1 FOR ${CHUNK_SIZE}),1,
        l2_normalize(t.centre + (SELECT array_agg(random() - 0.5)
          FROM generate_series(1, ${DIMENSIONS}::int) WHERE b.n IS NOT NULL AND i IS NOT NULL)::vector)
      FROM bench_entries b JOIN bench_topics t ON t.topic=b.topic
      CROSS JOIN generate_series(0, ${chunks - 1}::int) i`;
    await admin`UPDATE knowledge_index_jobs SET state='ready',model=${MODEL},dimensions=${DIMENSIONS},
        generation=1,completed_generation=1,next_index=${chunks}
      WHERE account_id=${accountId}`;
    // One query vector per topic, kept beyond this transaction.
    await admin`CREATE TABLE IF NOT EXISTS bench_queries(account_id uuid, topic integer, embedding vector)`;
    await admin`INSERT INTO bench_queries SELECT ${accountId},topic,
        l2_normalize(centre + (SELECT array_agg(random() - 0.5)
          FROM generate_series(1, ${DIMENSIONS}::int) WHERE topic IS NOT NULL)::vector)
      FROM bench_topics`;
  });
  for (const table of [
    "knowledge_entries",
    "knowledge_entry_revisions",
    "knowledge_entry_decisions",
    "knowledge_entry_search",
    "knowledge_entry_vectors",
    "knowledge_index_jobs",
  ])
    await shared.admin.unsafe(`ANALYZE ${table}`);
  return {
    accountId,
    workspaceId,
    context: {
      accountId,
      workspaceId,
      // A workspace member without review rights: the reader most searches have.
      actor: {
        kind: "human",
        principalKind: "human_session",
        subjectId: `user:${crypto.randomUUID()}`,
        writeScopes: ["workspace"],
        settingsScopes: [],
        review: false,
      },
    },
  };
}

function percentile(sorted: number[], share: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]!;
}

const SHAPES = [
  { shape: "keyword", mode: "keyword", query: (topic: number) => `alpha${topic} beta${topic}` },
  { shape: "hybrid", mode: "hybrid", query: (topic: number) => `alpha${topic} beta${topic}` },
  { shape: "vector", mode: "vector", query: (topic: number) => `alpha${topic} beta${topic}` },
] as const;

const options = parseOptions(process.argv.slice(2));
if (options.out) await mkdir(options.out, { recursive: true });

for (const entries of options.entries) {
  const shared = await acquireSharedTestDatabase("knowledge-search-scale");
  if (!shared)
    throw new Error(
      "The Knowledge search benchmark needs a disposable PostgreSQL with pgvector: start Docker, or set OPENGENI_TEST_PG_URL or OPENGENI_TEST_PG_NATIVE=1.",
    );
  const client = createDb(shared.appUrl, { max: 1 });
  try {
    const seedStarted = performance.now();
    const fixture = await seed(shared, entries, options.chunks);
    const seedSeconds = (performance.now() - seedStarted) / 1_000;
    const queryVectors = new Map<number, number[]>();
    for (const row of await shared.admin<{ topic: number; embedding: string }[]>`
      SELECT topic,embedding::text AS embedding FROM bench_queries WHERE account_id=${fixture.accountId}`)
      queryVectors.set(row.topic, JSON.parse(row.embedding) as number[]);
    const [sizes] = await shared.admin<
      { server: string; vectors: number; vectorBytes: string; searchRows: number }[]
    >`SELECT current_setting('server_version') AS server,
        (SELECT count(*)::int FROM knowledge_entry_vectors WHERE account_id=${fixture.accountId}) AS vectors,
        pg_total_relation_size('knowledge_entry_vectors')::text AS "vectorBytes",
        (SELECT count(*)::int FROM knowledge_entry_search WHERE account_id=${fixture.accountId}) AS "searchRows"`;
    const [pgvector] = await shared.admin<{ version: string }[]>`
      SELECT extversion AS version FROM pg_extension WHERE extname='vector'`;
    console.log(
      JSON.stringify({
        entries,
        chunksPerEntry: options.chunks,
        dimensions: DIMENSIONS,
        vectors: sizes!.vectors,
        vectorTableBytes: Number(sizes!.vectorBytes),
        keywordRows: sizes!.searchRows,
        seedSeconds: Number(seedSeconds.toFixed(1)),
        postgres: sizes!.server,
        pgvector: pgvector?.version ?? null,
      }),
    );

    let topic = 0;
    const embedder = {
      model: MODEL,
      dimensions: DIMENSIONS,
      // The query vector is precomputed: no provider time is measured.
      local: true as const,
      embedMany: async () => [],
      embedQuery: async () => queryVectors.get(topic)!,
    };
    const search = (shape: (typeof SHAPES)[number]) =>
      searchKnowledgeEntries(
        client.db,
        fixture.context,
        { query: shape.query(topic), mode: shape.mode, limit: 5 },
        () => embedder,
      );

    for (const shape of SHAPES) {
      const times: number[] = [];
      const returned: number[] = [];
      for (let sample = -WARMUPS; sample < options.samples; sample += 1) {
        // A different topic each time, so no sample repeats the previous query.
        topic = (sample + WARMUPS) % TOPICS;
        const started = performance.now();
        const result = await search(shape);
        const elapsed = performance.now() - started;
        if (result.searchMode !== shape.mode)
          throw new Error(`${shape.shape} ran as ${result.searchMode} (${result.fallbackReason})`);
        if (sample >= 0) {
          times.push(elapsed);
          returned.push(result.entries.length);
        }
      }
      times.sort((left, right) => left - right);
      console.log(
        JSON.stringify({
          entries,
          shape: shape.shape,
          samples: options.samples,
          p50Ms: Number(percentile(times, 0.5).toFixed(1)),
          p95Ms: Number(percentile(times, 0.95).toFixed(1)),
          minMs: Number(times[0]!.toFixed(1)),
          maxMs: Number(times.at(-1)!.toFixed(1)),
          resultsPerSearch:
            Math.min(...returned) === Math.max(...returned) ? returned[0] : returned,
        }),
      );
    }

    // The plan of the statement inside `knowledge_entry_read`, as the
    // restricted application role. Statements under 2 ms (the per-row
    // visibility helpers) are left out.
    for (const shape of SHAPES) {
      const plans: string[] = [];
      const instrument = postgres(shared.adminUrl, {
        max: 1,
        onnotice: (notice) => {
          if (notice.message?.includes("plan:\n")) plans.push(notice.message);
        },
      });
      try {
        topic = 7;
        const lexical =
          shape.mode === "hybrid"
            ? shape
                .query(topic)
                .split(" ")
                .map((term) => `"${term}"`)
                .join(" OR ")
            : shape.query(topic);
        const request = {
          operation: "list",
          order: "updated",
          view: "published",
          limit: 5,
          mode: shape.mode,
          query: lexical,
          ...(shape.mode === "keyword"
            ? {}
            : { embedding: queryVectors.get(topic)!, embeddingModel: MODEL }),
        };
        await instrument.begin(async (tx) => {
          await tx`LOAD 'auto_explain'`;
          await tx`SET LOCAL auto_explain.log_min_duration='2ms'`;
          await tx`SET LOCAL auto_explain.log_analyze=true`;
          await tx`SET LOCAL auto_explain.log_buffers=true`;
          await tx`SET LOCAL auto_explain.log_nested_statements=true`;
          await tx`SET LOCAL client_min_messages='log'`;
          await tx`SET LOCAL ROLE ${tx(decodeURIComponent(new URL(shared.appUrl).username))}`;
          const actor = fixture.context.actor as Extract<
            KnowledgeContext["actor"],
            { kind: "human" }
          >;
          await tx`SELECT set_config('opengeni.account_id',${fixture.accountId},true),
            set_config('opengeni.workspace_id',${fixture.workspaceId},true),
            set_config('opengeni.subject_id',${actor.subjectId},true),
            set_config('opengeni.principal_kind',${actor.principalKind},true)`;
          await tx`SELECT knowledge_entry_read(${fixture.accountId},${fixture.workspaceId},
            ${tx.json(actor)},${tx.json(request)}) AS result`;
        });
      } finally {
        await instrument.end();
      }
      const main = plans.find((plan) => plan.includes("candidate_rows")) ?? plans[0];
      if (!main) {
        // No plan was logged (auto_explain unavailable, or the statement ran
        // under 2 ms). Say so instead of writing an empty plan file.
        console.error(`No plan was captured for ${shape.shape} at ${entries} entries.`);
        console.log(
          JSON.stringify({ entries, shape: shape.shape, plannedStatementMs: null, planFile: null }),
        );
        continue;
      }
      const text = main
        .slice(main.indexOf("plan:\n") + 6)
        // The query text repeats the whole function body, and plan nodes the
        // query vector's 3,072 numbers.
        .replace(/^Query Text:[\s\S]*?\n(?=[A-Z][A-Za-z ]+ {2}\(cost=)/u, "")
        .replace(/'\[[-0-9.e,]{200,}\]'/gu, "'[query vector]'");
      if (options.out)
        await writeFile(join(options.out, `plan-${entries}-${shape.shape}.txt`), text);
      const execution = /actual time=[\d.]+\.\.([\d.]+)/u.exec(text);
      console.log(
        JSON.stringify({
          entries,
          shape: shape.shape,
          plannedStatementMs: execution ? Number(execution[1]) : null,
          planFile: options.out ? `plan-${entries}-${shape.shape}.txt` : null,
        }),
      );
    }
  } finally {
    await client.close();
    await shared.release();
  }
}
