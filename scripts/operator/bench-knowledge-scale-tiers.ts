#!/usr/bin/env bun
/**
 * Knowledge at company scale: tiers of 100,000 to 4 million chunks.
 *
 *   bun scripts/operator/bench-knowledge-scale-tiers.ts search [options]
 *   bun scripts/operator/bench-knowledge-scale-tiers.ts indexing [options]
 *   bun scripts/operator/bench-knowledge-scale-tiers.ts cleanup --organization <id> [target]
 *
 * `search` seeds each tier (long documents of about 40 chunks plus short
 * notes, spread over an organization's workspaces and its organization-wide
 * scope), then times `searchKnowledgeEntries`, the function the Knowledge
 * tools and routes call, as the restricted application role: every mode, for
 * readers who see from all of the tier down to a tenth of it, alone and with
 * 4 and 16 searches at once.
 *
 * `indexing` queues index jobs and runs the real worker pass
 * (`createKnowledgeIndexingActivities().indexKnowledge`) against a stand-in
 * embedder with a set latency, to find what limits indexing apart from the
 * provider.
 *
 * `cleanup` deletes a benchmark organization a failed run left in a named
 * database, the way a finished tier deletes its own.
 *
 * Results and how to read them: docs/benchmarks/knowledge-search-scale.md.
 * Never point this at production.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "@opengeni/config";
import { searchKnowledgeEntries } from "@opengeni/core";
import { createDb, KNOWLEDGE_SEARCH_MAX_PASSAGES, type KnowledgeContext } from "@opengeni/db";
import type { DocumentServices } from "../../packages/documents/src/index";
import { createKnowledgeIndexingActivities } from "../../apps/worker/src/activities/knowledge-indexing";
import type { ControlActivityServices } from "../../apps/worker/src/activities/types";
import {
  DEFAULT_LAYOUT,
  DEFAULT_SHAPE,
  SINGLE_WORKSPACE_LAYOUT,
  keepSampling,
  parseTierSizes,
  pickReaders,
  summarizeLatencies,
  throughput,
  tierShape,
  visibleShares,
  type VisibilityLayout,
} from "./bench-knowledge-scale-shape";
import {
  asBenchmarkAccount,
  BENCHMARK_ORGANIZATION_NAME,
  countSeededVectors,
  deleteBenchmarkOrganization,
  seedTier,
} from "./bench-knowledge-scale-seed";
import {
  TARGET_USAGE,
  isCancelledSearch,
  knowledgeTableSizes,
  openTarget,
  sizeDelta,
  takeTargetFlags,
  type BenchTarget,
  type TargetOptions,
} from "./bench-knowledge-scale-target";

const MODES = ["keyword", "vector", "hybrid"] as const;
type Mode = (typeof MODES)[number];

const USAGE = `Knowledge scale tiers.

  bun scripts/operator/bench-knowledge-scale-tiers.ts search [options]
  bun scripts/operator/bench-knowledge-scale-tiers.ts indexing [options]
  bun scripts/operator/bench-knowledge-scale-tiers.ts cleanup --organization <id> [target options]

search:
  --tiers 100k,1m,4m          Chunk counts to seed, one tier at a time (default 100k).
  --document-chunks 40        Mean chunks of a long document (default 40).
  --notes-per-document 0.5    One-chunk notes per long document (default 0.5).
  --layout multi|single       multi (default): 10% organization-wide, workspaces of 60/20/9/1/0%.
                              single: every entry in one workspace.
  --readers large,small       Readers (workspace names) to time; default every one.
  --modes keyword,vector,hybrid
  --topics 256                Query topics; a topic's two marker words match 1 entry in this many.
  --dimensions 3072           Vector size (default 3072, the product default).
  --embedding-model <name>    The model name stored with the seeded vectors. Required with
                              --database-url, and must be the deployment's own embedding model
                              (OPENGENI_DOCUMENT_EMBEDDING_MODEL, default text-embedding-3-large)
                              at the deployment's dimensions: the worker re-embeds, with the real
                              provider, every vector stored under another model or size.
  --samples 20                Searches per reader and mode (default 20).
  --warmups 2                 Untimed searches before each reader and mode (default 2).
  --min-samples 3             Kept even when the cell's time budget runs out.
  --cell-budget-seconds 180   Time per reader and mode before sampling stops early.
  --timeout-seconds 120       A search running longer is cancelled and counted as timed out.
  --concurrency 1,4,16        Searches at once, for the concurrency reader (default 1,4,16).
  --concurrency-reader large  Whose searches run concurrently (default the first reader). It
                              must be one of --readers: its single-search p50 gates the runs.
  --concurrency-rounds 4      Searches each concurrent caller makes (default 4).
  --concurrency-max-p50-ms 15000  Skip a mode's concurrency runs when its alone p50 is above this.
  --batch-entries 500         Entries per seed transaction.
  --keep                      Keep the organization (only with --database-url).
  --out <dir>                 Also write results.json and summary.md here. A run that
                              stops early writes what it measured to results.incomplete.json
                              and summary.incomplete.md, and one that measured nothing
                              writes nothing, so earlier results stay.

indexing (disposable database only: the worker's claim takes every organization's jobs):
  --jobs 400                  Entries to queue per run (default 400).
  --entry documents|notes     40-chunk documents (default) or one-chunk notes.
  --latency-ms 0,250          Stand-in provider latency per request (default 0,250).
  --passes 1,4                Passes running at once (default 1,4). Production runs one.
  --max-chunks-per-minute 0   The pass's rate cap (default 0, none; production default is 256).
  --jobs-per-round 4          Claimed per round (default 4, the production default).
  --chunks-per-request 32     Chunks per embedding request (default 32, the production default).
  --out <dir>                 As for search.

cleanup (a named database only):
  --organization <id>         A benchmark organization a failed run left behind (its id is in
                              the run's error). Refused for an organization of any other name.

${TARGET_USAGE}
`;

type SearchOptions = {
  tiers: number[];
  documentChunks: number;
  notesPerDocument: number;
  layout: VisibilityLayout;
  readers: string[] | null;
  modes: Mode[];
  topics: number;
  dimensions: number;
  embeddingModel: string | null;
  samples: number;
  warmups: number;
  minSamples: number;
  cellBudgetMs: number;
  timeoutMs: number;
  concurrency: number[];
  concurrencyReader: string | null;
  concurrencyRounds: number;
  concurrencyMaxP50Ms: number;
  batchEntries: number;
  keep: boolean;
  out: string | null;
};

type IndexingOptions = {
  jobs: number;
  entry: "documents" | "notes";
  latencies: number[];
  passes: number[];
  maxChunksPerMinute: number;
  jobsPerRound: number;
  chunksPerRequest: number;
  out: string | null;
};

function whole(flag: string, value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max)
    throw new Error(`${flag} takes whole numbers from ${min} to ${max}`);
  return parsed;
}

function list(flag: string, value: string, min: number, max: number): number[] {
  return value.split(",").map((part) => whole(flag, part.trim(), min, max));
}

function parseSearch(argv: string[]): SearchOptions {
  const options: SearchOptions = {
    tiers: [100_000],
    documentChunks: DEFAULT_SHAPE.documentChunks,
    notesPerDocument: DEFAULT_SHAPE.notesPerDocument,
    layout: DEFAULT_LAYOUT,
    readers: null,
    modes: [...MODES],
    topics: 256,
    dimensions: 3072,
    embeddingModel: null,
    samples: 20,
    warmups: 2,
    minSamples: 3,
    cellBudgetMs: 180_000,
    timeoutMs: 120_000,
    concurrency: [1, 4, 16],
    concurrencyReader: null,
    concurrencyRounds: 4,
    concurrencyMaxP50Ms: 15_000,
    batchEntries: 500,
    keep: false,
    out: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--keep") {
      options.keep = true;
      continue;
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--tiers") options.tiers = parseTierSizes(value);
    else if (flag === "--document-chunks") options.documentChunks = whole(flag, value, 2, 400);
    else if (flag === "--notes-per-document") {
      options.notesPerDocument = Number(value);
      if (!(options.notesPerDocument >= 0 && options.notesPerDocument <= 1000))
        throw new Error(`${flag} takes a number from 0 to 1000`);
    } else if (flag === "--layout") {
      if (value !== "multi" && value !== "single")
        throw new Error("--layout takes multi or single");
      options.layout = value === "multi" ? DEFAULT_LAYOUT : SINGLE_WORKSPACE_LAYOUT;
    } else if (flag === "--readers") options.readers = value.split(",").map((name) => name.trim());
    else if (flag === "--modes") {
      const modes = value.split(",").map((mode) => mode.trim());
      if (!modes.length || modes.some((mode) => !MODES.includes(mode as Mode)))
        throw new Error(`--modes takes a comma-separated list of ${MODES.join(", ")}`);
      options.modes = modes as Mode[];
    } else if (flag === "--topics") options.topics = whole(flag, value, 1, 100_000);
    else if (flag === "--dimensions") options.dimensions = whole(flag, value, 2, 4096);
    else if (flag === "--embedding-model") options.embeddingModel = value;
    else if (flag === "--samples") options.samples = whole(flag, value, 1, 10_000);
    else if (flag === "--min-samples") options.minSamples = whole(flag, value, 1, 10_000);
    else if (flag === "--warmups") options.warmups = whole(flag, value, 0, 100);
    else if (flag === "--cell-budget-seconds")
      options.cellBudgetMs = whole(flag, value, 1, 86_400) * 1_000;
    else if (flag === "--timeout-seconds")
      options.timeoutMs = whole(flag, value, 1, 86_400) * 1_000;
    else if (flag === "--concurrency") options.concurrency = list(flag, value, 1, 256);
    else if (flag === "--concurrency-reader") options.concurrencyReader = value;
    else if (flag === "--concurrency-rounds")
      options.concurrencyRounds = whole(flag, value, 1, 1_000);
    else if (flag === "--concurrency-max-p50-ms")
      options.concurrencyMaxP50Ms = whole(flag, value, 0, 86_400_000);
    else if (flag === "--batch-entries") options.batchEntries = whole(flag, value, 1, 100_000);
    else if (flag === "--out") options.out = value;
    else throw new Error(`unknown option ${flag}`);
  }
  const picked = pickReaders(
    options.layout.workspaces.map((workspace) => workspace.name),
    options.readers,
    options.concurrencyReader,
  );
  options.concurrencyReader = picked.concurrencyReader;
  return options;
}

function parseIndexing(argv: string[]): IndexingOptions {
  const options: IndexingOptions = {
    jobs: 400,
    entry: "documents",
    latencies: [0, 250],
    passes: [1, 4],
    maxChunksPerMinute: 0,
    jobsPerRound: 4,
    chunksPerRequest: 32,
    out: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--jobs") options.jobs = whole(flag, value, 1, 10_000_000);
    else if (flag === "--entry") {
      if (value !== "documents" && value !== "notes")
        throw new Error("--entry takes documents or notes");
      options.entry = value;
    } else if (flag === "--latency-ms") options.latencies = list(flag, value, 0, 600_000);
    else if (flag === "--passes") options.passes = list(flag, value, 1, 64);
    else if (flag === "--max-chunks-per-minute")
      options.maxChunksPerMinute = whole(flag, value, 0, 1_000_000);
    else if (flag === "--jobs-per-round") options.jobsPerRound = whole(flag, value, 1, 20);
    else if (flag === "--chunks-per-request") options.chunksPerRequest = whole(flag, value, 1, 64);
    else if (flag === "--out") options.out = value;
    else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

const output: Record<string, unknown>[] = [];
function emit(line: Record<string, unknown>) {
  output.push(line);
  console.log(JSON.stringify(line));
}

function readerContext(accountId: string, workspaceId: string): KnowledgeContext {
  return {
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
  };
}

/**
 * A named database (`--database-url`) holds every tier in turn, one
 * organization each, deleted after its tier. The default disposable database
 * skips that delete, so each tier gets a fresh one: a second tier in the same
 * database would be searched and sized with the first tier's rows still there.
 */
async function runSearchTiers(targetOptions: TargetOptions, options: SearchOptions) {
  const named = targetOptions.databaseUrl
    ? await openTarget("knowledge-scale-search", targetOptions, options.timeoutMs)
    : null;
  try {
    for (const tier of options.tiers) {
      const target =
        named ??
        (await openTarget(`knowledge-scale-search-${tier}`, targetOptions, options.timeoutMs));
      try {
        await runSearchTier(target, tier, options);
      } finally {
        if (!named) await target.release();
      }
    }
  } finally {
    await named?.release();
  }
}

async function runSearchTier(target: BenchTarget, tier: number, options: SearchOptions) {
  // The worker's claim takes, for every organization, any ready index job
  // whose vectors were made with another model or size than the deployment's,
  // and rebuilds it with the real provider. On a shared database the seeded
  // vectors must therefore carry the deployment's own model and size, or the
  // worker would spend real embeddings on the benchmark (and contend for its rows).
  if (!target.disposable && !options.embeddingModel)
    throw new Error(
      "--database-url needs --embedding-model: the deployment's embedding model (OPENGENI_DOCUMENT_EMBEDDING_MODEL, default text-embedding-3-large), with --dimensions at its size. Seeded vectors under any other model are re-embedded by the deployment's worker.",
    );
  const model = options.embeddingModel ?? `bench-synthetic-${options.dimensions}`;
  const accountId = crypto.randomUUID();
  let failure: unknown = null;
  try {
    const shape = tierShape(tier, {
      documentChunks: options.documentChunks,
      notesPerDocument: options.notesPerDocument,
    });
    const before = await knowledgeTableSizes(target.admin);
    const seedStarted = performance.now();
    let reported = 0;
    const seeded = await seedTier(target.admin, {
      shape,
      layout: options.layout,
      topics: options.topics,
      dimensions: options.dimensions,
      model,
      accountId,
      batchEntries: options.batchEntries,
      onProgress: (done, total) => {
        if (done - reported >= total / 10 || done === total) {
          reported = done;
          console.error(
            `tier ${tier}: seeded ${done} of ${total} entries in ${((performance.now() - seedStarted) / 1_000).toFixed(0)} s`,
          );
        }
      },
    });
    const loadSeconds = (performance.now() - seedStarted) / 1_000;
    const sizes = sizeDelta(before, await knowledgeTableSizes(target.admin));
    const [server] = await target.admin<
      {
        postgres: string;
        pgvector: string | null;
        sharedBuffers: string;
      }[]
    >`SELECT current_setting('server_version') AS postgres,
        current_setting('shared_buffers') AS "sharedBuffers",
        (SELECT extversion FROM pg_extension WHERE extname='vector') AS pgvector`;
    const vectors = await countSeededVectors(target.admin, seeded.accountId);
    if (vectors !== seeded.counts.chunks)
      throw new Error(`seeded ${vectors} vectors for ${seeded.counts.chunks} chunks`);
    // A disposable database holds this tier alone, so its sizes and searches are the tier's.
    let databaseVectors: number | undefined;
    if (target.disposable) {
      const [all] = await target.admin<{ count: number }[]>`
          SELECT count(*)::int AS count FROM knowledge_entry_vectors`;
      databaseVectors = all?.count ?? 0;
      if (databaseVectors !== vectors)
        throw new Error(
          `the disposable database holds ${databaseVectors} vectors, not only this tier's ${vectors}`,
        );
    }
    emit({
      kind: "load",
      tier,
      entries: seeded.counts.entries,
      documents: shape.documents,
      notes: shape.notes,
      chunks: seeded.counts.chunks,
      ...(databaseVectors === undefined ? {} : { databaseVectors }),
      dimensions: options.dimensions,
      loadSeconds: Number(loadSeconds.toFixed(1)),
      phases: Object.fromEntries(
        Object.entries(seeded.timings).map(([key, value]) => [key, Number(value.toFixed(1))]),
      ),
      chunksPerSecond: Math.round(seeded.counts.chunks / loadSeconds),
      sizes,
      totalBytes: sizes.reduce((sum, row) => sum + row.totalBytes, 0),
      postgres: server?.postgres,
      pgvector: server?.pgvector,
      sharedBuffers: server?.sharedBuffers,
    });

    // Each connection's statement_timeout stops a search at --timeout-seconds.
    const client = createDb(target.searchUrl, {
      serviceName: target.serviceName,
      max: Math.max(4, ...options.concurrency),
      ...(target.searchPath ? { searchPath: target.searchPath } : {}),
    });
    try {
      const shares = visibleShares(options.layout);
      const readers = options.layout.workspaces
        .map((workspace, index) => ({
          name: workspace.name,
          workspaceId: seeded.workspaceIds[index]!,
          visibleShare: Number(shares[index]!.visibleShare.toFixed(3)),
        }))
        .filter((reader) => !options.readers || options.readers.includes(reader.name));
      const search = async (reader: (typeof readers)[number], mode: Mode, topic: number) => {
        const vector = seeded.queryVectors.get(topic)!;
        const embedder = {
          model,
          dimensions: options.dimensions,
          // The query vector is precomputed: no provider time is measured.
          local: true as const,
          embedMany: async () => [],
          embedQuery: async () => vector,
        };
        const started = performance.now();
        try {
          const result = await searchKnowledgeEntries(
            client.db,
            readerContext(seeded.accountId, reader.workspaceId),
            { query: `alpha${topic} beta${topic}`, mode, limit: 5 },
            () => embedder,
            undefined,
            undefined,
            { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
          );
          if (result.searchMode !== mode)
            throw new Error(`${mode} ran as ${result.searchMode} (${result.fallbackReason})`);
          return {
            ms: performance.now() - started,
            timedOut: false,
            results: result.entries.length,
          };
        } catch (error) {
          if (isCancelledSearch(error))
            return {
              ms: performance.now() - started,
              timedOut: true,
              results: 0,
            };
          throw error;
        }
      };

      let topicCursor = 0;
      const nextTopic = () => topicCursor++ % options.topics;
      const aloneP50 = new Map<Mode, number>();
      for (const reader of readers) {
        for (const mode of options.modes) {
          // Warmups, then samples until the count, the budget or a timeout.
          for (let warm = 0; warm < options.warmups; warm += 1) {
            const warmup = await search(reader, mode, nextTopic());
            if (warmup.timedOut) break;
          }
          const times: number[] = [];
          const returned: number[] = [];
          let timedOut = false;
          const cellStarted = performance.now();
          while (
            keepSampling({
              taken: times.length,
              samples: options.samples,
              minimum: options.minSamples,
              spentMs: performance.now() - cellStarted,
              budgetMs: options.cellBudgetMs,
              timedOut,
            })
          ) {
            const sample = await search(reader, mode, nextTopic());
            if (sample.timedOut) timedOut = true;
            else {
              times.push(sample.ms);
              returned.push(sample.results);
            }
          }
          const line = {
            kind: "search",
            tier,
            reader: reader.name,
            visibleShare: reader.visibleShare,
            visibleEntries: Math.round(reader.visibleShare * seeded.counts.entries),
            mode,
            ...(times.length ? summarizeLatencies(times) : { samples: 0 }),
            timedOut,
            timeoutMs: options.timeoutMs,
            meanResults: returned.length
              ? Number(
                  (returned.reduce((sum, value) => sum + value, 0) / returned.length).toFixed(1),
                )
              : null,
          };
          emit(line);
          if (reader.name === options.concurrencyReader)
            aloneP50.set(
              mode,
              timedOut || !times.length ? Infinity : (line as { p50Ms: number }).p50Ms,
            );
        }
      }

      const concurrencyReader = readers.find((reader) => reader.name === options.concurrencyReader);
      if (!concurrencyReader)
        throw new Error(`concurrency reader ${options.concurrencyReader} was not timed`);
      for (const mode of options.modes) {
        const p50 = aloneP50.get(mode) ?? Infinity;
        if (p50 > options.concurrencyMaxP50Ms) {
          emit({
            kind: "concurrency",
            tier,
            reader: concurrencyReader.name,
            mode,
            skipped: `alone p50 ${p50 === Infinity ? "timed out" : `${p50} ms`} is above --concurrency-max-p50-ms ${options.concurrencyMaxP50Ms}`,
          });
          continue;
        }
        for (const level of options.concurrency) {
          const times: number[] = [];
          let timeouts = 0;
          const started = performance.now();
          await Promise.all(
            Array.from({ length: level }, async () => {
              for (let round = 0; round < options.concurrencyRounds; round += 1) {
                const sample = await search(concurrencyReader, mode, nextTopic());
                if (sample.timedOut) timeouts += 1;
                else times.push(sample.ms);
              }
            }),
          );
          const elapsed = performance.now() - started;
          emit({
            kind: "concurrency",
            tier,
            reader: concurrencyReader.name,
            visibleShare: concurrencyReader.visibleShare,
            mode,
            concurrency: level,
            searches: level * options.concurrencyRounds,
            timeouts,
            elapsedMs: Math.round(elapsed),
            searchesPerSecond: throughput(times.length, elapsed),
            ...(times.length ? summarizeLatencies(times) : {}),
          });
        }
      }
    } finally {
      await client.close();
    }
  } catch (error) {
    failure = error;
  }
  // Also when seeding or a search failed partway.
  if (!target.disposable && !options.keep) {
    console.error(`tier ${tier}: removing the benchmark organization ${accountId}`);
    try {
      await deleteBenchmarkOrganization(target.admin, accountId, BENCHMARK_ORGANIZATION_NAME);
    } catch (removal) {
      // Neither error hides the other: the tier's failure, then the organization left behind.
      if (failure) console.error(`tier ${tier} failed:`, failure);
      throw new Error(
        `tier ${tier}: the benchmark organization ${accountId} was not removed. Remove it with: bun scripts/operator/bench-knowledge-scale-tiers.ts cleanup --organization ${accountId} and the same target options`,
        { cause: removal },
      );
    }
  }
  if (failure) throw failure;
}

/** A stand-in embedder: a fixed pool of unit vectors, after a set wait. */
function standInEmbedder(dimensions: number, latencyMs: number): DocumentServices["embedder"] {
  const pool = Array.from({ length: 64 }, () => {
    const vector = Array.from({ length: dimensions }, () => Math.random() - 0.5);
    const norm = Math.hypot(...vector);
    return vector.map((value) => value / norm);
  });
  let next = 0;
  return {
    model: `bench-stand-in-${dimensions}`,
    dimensions,
    embedQuery: async () => pool[0]!,
    embedMany: async (texts) => {
      if (latencyMs > 0) await Bun.sleep(latencyMs);
      return texts.map(() => pool[next++ % pool.length]!);
    },
  };
}

async function cleanup(targetOptions: TargetOptions, argv: string[]) {
  const [flag, organization, ...extra] = argv;
  if (flag !== "--organization" || !organization || extra.length)
    throw new Error("cleanup takes --organization <id> and the target options (see --help)");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organization))
    throw new Error(`--organization takes an organization id, not "${organization}"`);
  if (!targetOptions.databaseUrl)
    throw new Error("cleanup needs --database-url: a disposable database is removed whole");
  const target = await openTarget("knowledge-scale-cleanup", targetOptions);
  try {
    console.error(`removing the benchmark organization ${organization}`);
    await deleteBenchmarkOrganization(target.admin, organization, BENCHMARK_ORGANIZATION_NAME);
    console.error(`removed ${organization}`);
  } finally {
    await target.release();
  }
}

/** Each run in a fresh disposable database, so no run indexes, or shares tables with, another's. */
async function runIndexingRuns(targetOptions: TargetOptions, options: IndexingOptions) {
  // Refused before connecting anywhere.
  if (targetOptions.databaseUrl)
    throw new Error(
      "The indexing benchmark runs only on a disposable database: the worker's claim takes due jobs of every organization, so on a shared database it would index other organizations' entries with stand-in vectors.",
    );
  for (const latencyMs of options.latencies)
    for (const passes of options.passes) {
      const target = await openTarget(
        `knowledge-scale-indexing-${latencyMs}-${passes}`,
        targetOptions,
      );
      try {
        await runIndexing(target, options, latencyMs, passes);
      } finally {
        await target.release();
      }
    }
}

async function runIndexing(
  target: BenchTarget,
  options: IndexingOptions,
  latencyMs: number,
  passes: number,
) {
  if (!target.disposable) throw new Error("the indexing benchmark needs a disposable database");
  const dimensions = 3072;
  const client = createDb(target.appUrl, {
    serviceName: target.serviceName,
    max: passes * 2 + 2,
  });
  try {
    const documentChunks = 40;
    const shape =
      options.entry === "documents"
        ? {
            targetChunks: options.jobs * documentChunks,
            documents: options.jobs,
            notes: 0,
            entries: options.jobs,
            documentChunks: { min: documentChunks, max: documentChunks },
          }
        : {
            targetChunks: options.jobs,
            documents: 0,
            notes: options.jobs,
            entries: options.jobs,
            documentChunks: { min: documentChunks, max: documentChunks },
          };
    const seeded = await seedTier(target.admin, {
      shape,
      layout: SINGLE_WORKSPACE_LAYOUT,
      topics: 16,
      dimensions,
      model: "unused",
      batchEntries: 500,
      queueOnly: true,
    });
    const embedder = standInEmbedder(dimensions, latencyMs);
    let embedWaitMs = 0;
    let requests = 0;
    const timed: DocumentServices["embedder"] = {
      ...embedder,
      embedMany: async (texts, sent) => {
        const started = performance.now();
        try {
          return await embedder.embedMany(texts, sent);
        } finally {
          embedWaitMs += performance.now() - started;
          requests += 1;
        }
      },
    };
    const settings = {
      billingMode: "none",
      usageLimitsMode: "none",
      documentEmbeddingProvider: "openai",
      documentEmbeddingBillingMode: "usage_only",
      knowledgeIndexMaxChunksPerMinute: options.maxChunksPerMinute,
      knowledgeIndexJobsPerRound: options.jobsPerRound,
      knowledgeIndexChunksPerRequest: options.chunksPerRequest,
    } as unknown as Settings;
    const warnings: string[] = [];
    const worker = createKnowledgeIndexingActivities(
      async () =>
        ({
          db: client.db,
          settings,
          observability: {
            warn: (message: string) => warnings.push(message),
            incrementCounter: () => undefined,
            setGauge: () => undefined,
          },
        }) as unknown as ControlActivityServices,
      async () => ({ embedder: timed }) as DocumentServices,
      // No Temporal activity here: no heartbeat context.
      { liveness: { context: null } },
    );
    const totals = {
      completed: 0,
      advanced: 0,
      deferred: 0,
      unavailable: 0,
      passes: 0,
    };
    const started = performance.now();
    await Promise.all(
      Array.from({ length: passes }, async () => {
        for (;;) {
          const result = await worker.indexKnowledge();
          totals.passes += 1;
          totals.completed += result.completed;
          totals.advanced += result.advanced;
          totals.deferred += result.deferred;
          totals.unavailable += result.unavailable;
          if (result.completed + result.advanced + result.deferred + result.unavailable === 0)
            return;
        }
      }),
    );
    const elapsedMs = performance.now() - started;
    const [state] = await asBenchmarkAccount(
      target.admin,
      seeded.accountId,
      (tx) => tx<{ ready: number; unfinished: number; chunks: number }[]>`
            SELECT count(*) FILTER (WHERE state='ready')::int AS ready,
              count(*) FILTER (WHERE state NOT IN ('ready','obsolete'))::int AS unfinished,
              (SELECT count(*)::int FROM knowledge_entry_vectors WHERE account_id=${seeded.accountId}) AS chunks
            FROM knowledge_index_jobs WHERE account_id=${seeded.accountId}`,
    );
    // The pass claims every organization's due jobs: the database must hold this run's alone.
    const [others] = await target.admin<{ jobs: number }[]>`
      SELECT count(*)::int AS jobs FROM knowledge_index_jobs WHERE account_id <> ${seeded.accountId}`;
    if ((others?.jobs ?? 0) > 0)
      throw new Error(
        `the disposable database holds ${others?.jobs} index jobs of other organizations`,
      );
    emit({
      kind: "indexing",
      entry: options.entry,
      jobs: options.jobs,
      latencyMs,
      passes,
      maxChunksPerMinute: options.maxChunksPerMinute,
      jobsPerRound: options.jobsPerRound,
      chunksPerRequest: options.chunksPerRequest,
      elapsedSeconds: Number((elapsedMs / 1_000).toFixed(1)),
      readyJobs: state?.ready,
      unfinishedJobs: state?.unfinished,
      chunks: state?.chunks,
      chunksPerSecond: Number(((state?.chunks ?? 0) / (elapsedMs / 1_000)).toFixed(1)),
      jobsPerSecond: Number(((state?.ready ?? 0) / (elapsedMs / 1_000)).toFixed(2)),
      embeddingRequests: requests,
      // Summed over passes: with several passes it can exceed the elapsed time.
      embeddingWaitSeconds: Number((embedWaitMs / 1_000).toFixed(1)),
      // Elapsed time not spent waiting on the stand-in provider, per pass.
      otherSecondsPerPass: Number(((elapsedMs * passes - embedWaitMs) / passes / 1_000).toFixed(1)),
      warnings: [...new Set(warnings)],
    });
  } finally {
    await client.close();
  }
}

function markdownSummary(lines: Record<string, unknown>[], finished: boolean): string {
  const out: string[] = ["# Knowledge scale tiers", ""];
  if (!finished)
    out.push("The run stopped early: these are the measurements it made before it stopped.", "");
  const loads = lines.filter((line) => line.kind === "load");
  if (loads.length) {
    out.push(
      "| Tier | Entries | Chunks | Load | Chunks/s | Vector table | Keyword projection | All Knowledge tables |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const line of loads) {
      const sizes = line.sizes as { table: string; totalBytes: number }[];
      const size = (table: string) =>
        `${((sizes.find((row) => row.table === table)?.totalBytes ?? 0) / 1e9).toFixed(2)} GB`;
      out.push(
        `| ${line.tier} | ${line.entries} | ${line.chunks} | ${line.loadSeconds} s | ${line.chunksPerSecond} | ${size("knowledge_entry_vectors")} | ${size("knowledge_entry_search")} | ${((line.totalBytes as number) / 1e9).toFixed(2)} GB |`,
      );
    }
    out.push("");
  }
  const searches = lines.filter((line) => line.kind === "search");
  if (searches.length) {
    out.push(
      "| Tier | Reader | Visible | Mode | Samples | p50 ms | p95 ms | p99 ms | Timed out |",
      "| ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | --- |",
    );
    for (const line of searches)
      out.push(
        `| ${line.tier} | ${line.reader} | ${Math.round((line.visibleShare as number) * 100)}% | ${line.mode} | ${line.samples} | ${line.p50Ms ?? "-"} | ${line.p95Ms ?? "-"} | ${line.p99Ms ?? "-"} | ${line.timedOut ? "yes" : "no"} |`,
      );
    out.push("");
  }
  const concurrency = lines.filter((line) => line.kind === "concurrency");
  if (concurrency.length) {
    out.push(
      "| Tier | Mode | At once | Searches/s | p50 ms | p95 ms | p99 ms | Timeouts |",
      "| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const line of concurrency)
      out.push(
        line.skipped
          ? `| ${line.tier} | ${line.mode} | - | skipped: ${line.skipped} | | | | |`
          : `| ${line.tier} | ${line.mode} | ${line.concurrency} | ${line.searchesPerSecond} | ${line.p50Ms ?? "-"} | ${line.p95Ms ?? "-"} | ${line.p99Ms ?? "-"} | ${line.timeouts} |`,
      );
    out.push("");
  }
  const indexing = lines.filter((line) => line.kind === "indexing");
  if (indexing.length) {
    out.push(
      "| Entry | Jobs | Latency ms | Passes | Cap/min | Seconds | Chunks/s | Jobs/s | Provider wait s | Other s per pass |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const line of indexing)
      out.push(
        `| ${line.entry} | ${line.jobs} | ${line.latencyMs} | ${line.passes} | ${line.maxChunksPerMinute || "none"} | ${line.elapsedSeconds} | ${line.chunksPerSecond} | ${line.jobsPerSecond} | ${line.embeddingWaitSeconds} | ${line.otherSecondsPerPass} |`,
      );
    out.push("");
  }
  return out.join("\n");
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h") || argv.length === 0) {
  console.log(USAGE);
  process.exit(argv.length === 0 ? 1 : 0);
}
const [command, ...flags] = argv;
const { target: targetOptions, rest } = takeTargetFlags(flags);
if (command !== "search" && command !== "indexing" && command !== "cleanup")
  throw new Error(`unknown command "${command}": use search, indexing or cleanup (see --help)`);
const searchOptions = command === "search" ? parseSearch(rest) : null;
const indexingOptions = command === "indexing" ? parseIndexing(rest) : null;
const out = searchOptions?.out ?? indexingOptions?.out ?? null;
let complete = false;
try {
  if (searchOptions) await runSearchTiers(targetOptions, searchOptions);
  else if (indexingOptions) await runIndexingRuns(targetOptions, indexingOptions);
  else await cleanup(targetOptions, rest);
  complete = true;
} finally {
  // A run refused before it measured anything writes nothing, and one that
  // stopped early writes beside the results, so neither replaces a saved run.
  if (out && output.length > 0) await writeResults(out, complete);
}

async function writeResults(directory: string, finished: boolean): Promise<void> {
  const suffix = finished ? "" : ".incomplete";
  const results = join(directory, `results${suffix}.json`);
  const summary = join(directory, `summary${suffix}.md`);
  await mkdir(directory, { recursive: true });
  const commit = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  await writeAtomically(
    results,
    JSON.stringify(
      { command, commit, ranAt: new Date().toISOString(), complete: finished, lines: output },
      null,
      2,
    ),
  );
  await writeAtomically(summary, markdownSummary(output, finished));
  console.error(`Wrote ${results} and ${summary}`);
}

/** Writes beside the file and renames it into place, so a stopped run never leaves half a file. */
async function writeAtomically(path: string, content: string): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content);
  await rename(temporary, path);
}
