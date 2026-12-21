#!/usr/bin/env bun
/**
 * Knowledge search quality on real data: BEIR's FiQA and Natural Questions.
 *
 *   bun --env-file=<your .env> scripts/knowledge-retrieval-eval/beir.ts --dataset fiqa [options]
 *
 * Passages are saved as Knowledge entries with `saveKnowledgeEntry`, indexed
 * by the real worker pass, and searched through `searchKnowledgeEntries`, as
 * the Knowledge tools do (3 passages per entry). Embeddings come from the
 * configured provider, are made once at 3,072 dimensions and cached on disk
 * outside the repository; the 1,536 and 1,024 runs are cut from the cache.
 * Paid calls are counted and priced first and refused past the budget.
 *
 * On demand only; not a CI gate. See README.md, "Real data: BEIR".
 */
import { join } from "node:path";
import { homedir } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { getSettings, type Settings } from "@opengeni/config";
import { KnowledgeSearchToolRequest, type KnowledgeEntryListResponse } from "@opengeni/contracts";
import { searchKnowledgeEntries } from "@opengeni/core";
import {
  createDb,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "@opengeni/db";
import {
  createDocumentEmbedder,
  DeterministicEmbeddingProvider,
  knowledgeIndexChunks,
  type DocumentEmbedder,
  type DocumentServices,
} from "../../packages/documents/src/index";
import { withEmbeddingUsageSink } from "../../packages/documents/src/embedding-usage";
import { projectKnowledgeToolResultForModel } from "../../packages/runtime/src/knowledge-model-projection";
import { createKnowledgeIndexingActivities } from "../../apps/worker/src/activities/knowledge-indexing";
import type { ControlActivityServices } from "../../apps/worker/src/activities/types";
import {
  isCancelledSearch,
  openTarget,
  startSearchWatchdog,
  type BenchTarget,
} from "../operator/bench-knowledge-scale-target";
import { parseTierSizes, summarizeLatencies } from "../operator/bench-knowledge-scale-shape";
import {
  checkBudget,
  costUsd,
  countedTokens,
  DEFAULT_BUDGET_USD,
  pricePerMillion,
  SpendLedger,
  tokenPacer,
  tokensOf,
} from "./beir-budget";
import {
  DATASETS,
  ensureDataset,
  parseCorpusLine,
  parseQrels,
  parseQueryLine,
  readLines,
  type DatasetName,
  type Passage,
} from "./beir-datasets";
import { cacheKey, EmbeddingCache } from "./beir-embedding-cache";
import {
  ExactTopK,
  meanMetrics,
  queryMetrics,
  type QueryMetrics,
  type Qrels,
} from "./beir-metrics";
import { nestedCorpora, sampleIds, titleFromText } from "./beir-sampling";
import { contractShownTexts, modelCardShownTexts, shownCharacters } from "./scoring";

const MODES = ["keyword", "vector", "hybrid"] as const;
type Mode = (typeof MODES)[number];
const FULL_DIMENSIONS = 3072;

const USAGE = `Knowledge retrieval eval on BEIR data (FiQA, Natural Questions).

  bun --env-file=<.env with the embedding provider> scripts/knowledge-retrieval-eval/beir.ts --dataset fiqa|nq [options]

  --dataset fiqa|nq           Required.
  --sizes 100k,300k           nq only: corpus sizes, each holding every relevant passage of the
                              sampled queries plus random other passages (default 100k,300k).
  --queries all|<n>           Test queries to ask (default: fiqa all 648, nq 300).
  --seed 1                    Query and passage sampling seed.
  --dimensions 3072,1536,1024 Vector sizes to search with, cut from one 3,072 embedding.
  --modes keyword,vector,hybrid
  --limit 10                  Results per search (recall@10 and nDCG@10 need 10).
  --parallel 8                Searches at once.
  --save-parallel 8           Entries saved at once.
  --index-passes 8            Indexing passes at once (the worker runs one; more only load faster).
  --timeout-seconds 300       A search running longer is cancelled and scored as returning nothing.
  --no-exact                  Skip the exact nearest-neighbour reference computed from the cache.
  --budget-usd 25             Refuse paid embedding calls past this cumulative spend.
  --price-per-million <usd>   Price for a model the guard does not know.
  --estimate-only             Count tokens and price the uncached texts; call nothing.
  --embed-only                Fill the cache; no database.
  --embed-concurrency 4       Embedding requests at once (64 texts each).
  --max-tokens-per-minute 0   Pace embedding requests to at most this many tokens in any minute
                              (default 0, no pacing). Set it below the deployment's limit when
                              other work shares that deployment: a 429 slows everyone on it.
  --embeddings configured     Default: the provider and model of the deployment settings.
  --embeddings deterministic  Local token-hash vectors: free, and only a check of the mechanics.
                              Vector and hybrid numbers from it say nothing about quality.
  --cache-dir <dir>           Default ~/.cache/opengeni-knowledge-eval.
  --out <dir>                 Where report.md and results.json go.

Runs on a disposable database from the shared test harness only: indexing uses
the worker's claim, which takes every organization's due jobs.`;

type Options = {
  dataset: DatasetName;
  sizes: number[];
  queries: number | null;
  seed: number;
  dimensions: number[];
  modes: Mode[];
  limit: number;
  parallel: number;
  saveParallel: number;
  indexPasses: number;
  timeoutMs: number;
  exact: boolean;
  budgetUsd: number;
  pricePerMillion: number | undefined;
  estimateOnly: boolean;
  embedOnly: boolean;
  embedConcurrency: number;
  maxTokensPerMinute: number;
  embeddings: "configured" | "deterministic";
  cacheDir: string;
  out: string;
};

function parseOptions(argv: string[]): Options {
  const whole = (flag: string, value: string, min: number, max: number) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max)
      throw new Error(`${flag} takes whole numbers from ${min} to ${max}`);
    return parsed;
  };
  let dataset: DatasetName | null = null;
  let queries: number | null | undefined;
  const options: Omit<Options, "dataset" | "queries"> = {
    sizes: [100_000, 300_000],
    seed: 1,
    dimensions: [3072, 1536, 1024],
    modes: [...MODES],
    limit: 10,
    parallel: 8,
    saveParallel: 8,
    indexPasses: 8,
    timeoutMs: 300_000,
    exact: true,
    budgetUsd: DEFAULT_BUDGET_USD,
    pricePerMillion: undefined,
    estimateOnly: false,
    embedOnly: false,
    embedConcurrency: 4,
    maxTokensPerMinute: 0,
    embeddings: "configured",
    cacheDir: join(homedir(), ".cache", "opengeni-knowledge-eval"),
    out: join(process.cwd(), `beir-eval-${Date.now()}`),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!;
    if (flag === "--help" || flag === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    if (flag === "--no-exact") {
      options.exact = false;
      continue;
    }
    if (flag === "--estimate-only") {
      options.estimateOnly = true;
      continue;
    }
    if (flag === "--embed-only") {
      options.embedOnly = true;
      continue;
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--dataset") {
      if (value !== "fiqa" && value !== "nq") throw new Error("--dataset takes fiqa or nq");
      dataset = value;
    } else if (flag === "--sizes") options.sizes = parseTierSizes(value).sort((a, b) => a - b);
    else if (flag === "--queries")
      queries = value === "all" ? null : whole(flag, value, 1, 1_000_000);
    else if (flag === "--seed") options.seed = whole(flag, value, 0, 2 ** 31);
    else if (flag === "--dimensions") {
      options.dimensions = value.split(",").map((part) => whole(flag, part, 1, FULL_DIMENSIONS));
    } else if (flag === "--modes") {
      const modes = value.split(",").map((mode) => mode.trim());
      if (!modes.length || modes.some((mode) => !MODES.includes(mode as Mode)))
        throw new Error(`--modes takes a comma-separated list of ${MODES.join(", ")}`);
      options.modes = modes as Mode[];
    } else if (flag === "--limit") options.limit = whole(flag, value, 1, 50);
    else if (flag === "--parallel") options.parallel = whole(flag, value, 1, 64);
    else if (flag === "--save-parallel") options.saveParallel = whole(flag, value, 1, 64);
    else if (flag === "--index-passes") options.indexPasses = whole(flag, value, 1, 64);
    else if (flag === "--timeout-seconds")
      options.timeoutMs = whole(flag, value, 1, 86_400) * 1_000;
    else if (flag === "--budget-usd") {
      options.budgetUsd = Number(value);
      if (!(options.budgetUsd >= 0)) throw new Error("--budget-usd takes a number of dollars");
    } else if (flag === "--price-per-million") options.pricePerMillion = Number(value);
    else if (flag === "--embed-concurrency") options.embedConcurrency = whole(flag, value, 1, 32);
    else if (flag === "--max-tokens-per-minute")
      options.maxTokensPerMinute = whole(flag, value, 0, 100_000_000);
    else if (flag === "--embeddings") {
      if (value !== "configured" && value !== "deterministic")
        throw new Error("--embeddings takes configured or deterministic");
      options.embeddings = value;
    } else if (flag === "--cache-dir") options.cacheDir = value;
    else if (flag === "--out") options.out = value;
    else throw new Error(`unknown option ${flag}`);
  }
  if (!dataset) throw new Error("--dataset is required (fiqa or nq); see --help");
  return {
    ...options,
    dataset,
    queries: queries === undefined ? (dataset === "nq" ? 300 : null) : queries,
  };
}

/** Runs `work` over `items` with at most `limit` at once, in order of start. */
async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

function stableEntryId(dataset: string, passageId: string): string {
  const bytes = createHash("sha256").update(`knowledge-beir-eval:${dataset}:${passageId}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The entry a passage becomes: its own title, or its first words when it has none. */
function passageEntry(passage: Passage): { title: string; content: string } {
  return {
    title: passage.title.trim() || titleFromText(passage.text),
    content: passage.text,
  };
}

function embeddingInputs(passage: Passage): string[] {
  return [...knowledgeIndexChunks(passageEntry(passage))].map((chunk) => chunk.embeddingInput);
}

/** Streams the passages at the marked corpus positions, in batches. */
async function* passagesAt(
  corpusPath: string,
  marked: (position: number) => boolean,
  batch = 2_000,
): AsyncGenerator<Passage[]> {
  let position = 0;
  let current: Passage[] = [];
  for await (const line of readLines(corpusPath)) {
    if (marked(position)) {
      current.push(parseCorpusLine(line));
      if (current.length >= batch) {
        yield current;
        current = [];
      }
    }
    position += 1;
  }
  if (current.length) yield current;
}

type Provider = { embedder: DocumentEmbedder; model: string };

function configuredProvider(kind: Options["embeddings"]): Provider {
  if (kind === "deterministic") {
    const embedder = new DeterministicEmbeddingProvider(FULL_DIMENSIONS);
    return { embedder, model: embedder.model };
  }
  const settings = getSettings();
  if (settings.documentEmbeddingProvider !== "openai")
    throw new Error(
      `No embedding provider is configured (OPENGENI_DOCUMENT_EMBEDDING_PROVIDER is ${settings.documentEmbeddingProvider}). This eval needs real embeddings; it stops here.`,
    );
  const embedder = createDocumentEmbedder({
    ...settings,
    documentEmbeddingDimensions: FULL_DIMENSIONS,
  } as Settings);
  if (embedder.available === false)
    throw new Error(
      "The configured embedding provider has no credential. This eval needs real embeddings; it stops here.",
    );
  return { embedder, model: embedder.model };
}

/** Embeds every text not in the cache, within the budget. */
async function fillCache(input: {
  texts: AsyncIterable<string[]>;
  cache: EmbeddingCache;
  options: Options;
  ledger: SpendLedger;
  label: string;
  provider: () => Provider;
}): Promise<{
  texts: number;
  uncached: number;
  tokens: number;
  estimateUsd: number;
  spentUsd: number;
}> {
  const { cache, options, ledger } = input;
  // A local embedder sends nothing and costs nothing.
  const local = options.embeddings === "deterministic";
  const price = local ? 0 : pricePerMillion(cache.model, options.pricePerMillion);
  // First pass: what is missing, and what it costs.
  const missing = new Map<string, string>();
  let texts = 0;
  let tokens = 0;
  for await (const batch of input.texts)
    for (const text of batch) {
      texts += 1;
      const key = cacheKey(cache.model, text);
      if (cache.has(key) || missing.has(key)) continue;
      missing.set(key, text);
      if (!local) tokens += tokensOf(text);
    }
  const estimateUsd = costUsd(tokens, price);
  const decision = checkBudget({
    spentUsd: ledger.total(),
    estimateUsd,
    budgetUsd: options.budgetUsd,
  });
  console.error(
    `${input.label}: ${texts} texts, ${missing.size} not cached, ${tokens.toLocaleString("en-US")} tokens at $${price}/M. ${decision.message}`,
  );
  if (missing.size === 0 || options.estimateOnly)
    return { texts, uncached: missing.size, tokens, estimateUsd, spentUsd: 0 };
  if (!decision.allowed) throw new Error(decision.message);
  const { embedder } = input.provider();
  if (embedder.model !== cache.model)
    throw new Error(`the provider embeds with ${embedder.model}, the cache is for ${cache.model}`);
  const pending = [...missing.entries()];
  const batches: [string, string][][] = [];
  for (let start = 0; start < pending.length; start += 64)
    batches.push(pending.slice(start, start + 64));
  let spentUsd = 0;
  let done = 0;
  const started = performance.now();
  const reserve = tokenPacer(local ? 0 : options.maxTokensPerMinute);
  await pool(batches, options.embedConcurrency, async (batch) => {
    const estimateTokens = local ? 0 : batch.reduce((sum, [, text]) => sum + tokensOf(text), 0);
    const estimate = costUsd(estimateTokens, price);
    const check = checkBudget({
      spentUsd: ledger.total(),
      estimateUsd: estimate,
      budgetUsd: options.budgetUsd,
    });
    if (!check.allowed) throw new Error(check.message);
    // One entry per provider usage report; null when a response carried no count.
    const reports: (number | null)[] = [];
    for (let attempt = 0; ; attempt += 1) {
      // Every attempt counts against the pace: a refused request was still sent.
      await reserve(estimateTokens);
      try {
        const vectors = await withEmbeddingUsageSink(
          (usage) => {
            reports.push(usage.inputTokens ?? null);
          },
          () => embedder.embedMany(batch.map(([, text]) => text)),
        );
        cache.putMany(batch.map(([key], index) => ({ key, vector: vectors[index]! })));
        break;
      } catch (error) {
        const status = (error as { status?: unknown }).status;
        const retryable = status === 429 || (typeof status === "number" && status >= 500);
        if (!retryable || attempt >= 8) throw error;
        await Bun.sleep(Math.min(60_000, 2_000 * 2 ** attempt));
      }
    }
    const counted = countedTokens(reports, estimateTokens);
    const usd = local ? 0 : costUsd(counted.tokens, price);
    if (!local)
      ledger.record({
        model: cache.model,
        tokens: counted.tokens,
        counted: counted.counted,
        usd,
        note: input.label,
      });
    spentUsd += usd;
    done += batch.length;
    if (done % 6_400 < batch.length || done === pending.length)
      console.error(
        `${input.label}: embedded ${done} of ${pending.length} (${((performance.now() - started) / 1_000).toFixed(0)} s, $${spentUsd.toFixed(2)})`,
      );
  });
  return { texts, uncached: missing.size, tokens, estimateUsd, spentUsd };
}

/** An embedder that serves only from the cache, at one size. A miss is an error, never a paid call. */
function cachedEmbedder(cache: EmbeddingCache, dimensions: number): DocumentServices["embedder"] {
  const lookup = (text: string) => {
    const vector = cache.get(cacheKey(cache.model, text), dimensions);
    if (!vector)
      throw new Error("a text is not in the embedding cache; run the embedding step first");
    return Array.from(vector);
  };
  return {
    model: cache.model,
    dimensions,
    endpoint: "embedding-cache",
    embedQuery: async (text) => lookup(text),
    embedMany: async (texts) => texts.map(lookup),
  };
}

async function indexAll(
  target: BenchTarget,
  db: ReturnType<typeof createDb>["db"],
  embedder: DocumentServices["embedder"],
  passes: number,
): Promise<{ seconds: number; completed: number }> {
  const settings = {
    billingMode: "none",
    usageLimitsMode: "none",
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "usage_only",
    knowledgeIndexMaxChunksPerMinute: 0,
    knowledgeIndexJobsPerRound: 20,
    knowledgeIndexChunksPerRequest: 64,
  } as unknown as Settings;
  const warnings = new Set<string>();
  const worker = createKnowledgeIndexingActivities(
    async () =>
      ({
        db,
        settings,
        observability: {
          warn: (message: string) => warnings.add(message),
          incrementCounter: () => undefined,
          setGauge: () => undefined,
        },
      }) as unknown as ControlActivityServices,
    async () => ({ embedder }) as DocumentServices,
    { liveness: { context: null } },
  );
  const started = performance.now();
  let completed = 0;
  await Promise.all(
    Array.from({ length: passes }, async () => {
      for (;;) {
        const result = await worker.indexKnowledge();
        completed += result.completed;
        if (result.completed + result.advanced + result.deferred + result.unavailable === 0) return;
      }
    }),
  );
  const [state] = await target.admin<{ unfinished: number; other: number }[]>`
    SELECT count(*) FILTER (WHERE state NOT IN ('ready','obsolete'))::int AS unfinished,
      count(*) FILTER (WHERE state='ready' AND (model<>${embedder.model} OR dimensions<>${embedder.dimensions}))::int AS other
    FROM knowledge_index_jobs`;
  if ((state?.unfinished ?? 0) > 0 || (state?.other ?? 0) > 0)
    throw new Error(
      `indexing left ${state?.unfinished} jobs unfinished and ${state?.other} at another size (${[...warnings].join("; ")}). Results from a partly indexed corpus would not be comparable.`,
    );
  return { seconds: (performance.now() - started) / 1_000, completed };
}

function modelCards(response: KnowledgeEntryListResponse): unknown[] {
  const projected = projectKnowledgeToolResultForModel(
    { serverId: "opengeni", toolName: "knowledge_search" },
    { content: [{ type: "text", text: JSON.stringify(response) }] },
  );
  const [content] = projected.content;
  const value = JSON.parse(content?.type === "text" ? content.text : "{}") as {
    entries?: unknown;
  };
  return Array.isArray(value.entries) ? value.entries : [];
}

function cardEntryId(card: unknown): string {
  const record = (card ?? {}) as Record<string, unknown>;
  const id = record.id ?? record.entryId;
  return typeof id === "string" ? id : "";
}

type ShownStats = {
  /** A relevant passage is among the model copy's cards. */
  modelHasRelevant: boolean;
  /** Largest share of one relevant passage's text the model copy shows (0 when none). */
  modelShownShare: number;
  /** The same in the complete tool response. */
  fullShownShare: number;
};

type ModeRun = {
  dataset: DatasetName;
  corpus: number;
  dimensions: number | null;
  mode: Mode | "exact";
  queries: number;
  metrics: QueryMetrics;
  latency?: ReturnType<typeof summarizeLatencies> | undefined;
  timeouts: number;
  fallbacks: number;
  modelHasRelevant?: number;
  modelHalfShown?: number;
  meanModelShownShare?: number;
  meanFullShownShare?: number;
};

async function main() {
  const options = parseOptions(process.argv.slice(2));
  const info = DATASETS[options.dataset];
  console.error(`${info.title}. License: ${info.license}`);
  const directory = await ensureDataset(options.cacheDir, options.dataset);
  const corpusPath = join(directory, "corpus.jsonl");
  const qrels: Qrels = parseQrels(readFileSync(join(directory, "qrels", "test.tsv"), "utf8"));
  const queryTexts = new Map<string, string>();
  for await (const line of readLines(join(directory, "queries.jsonl"))) {
    const query = parseQueryLine(line);
    if (qrels.has(query.id)) queryTexts.set(query.id, query.text);
  }
  const askedIds = sampleIds(
    [...qrels.keys()].filter((id) => queryTexts.has(id)),
    options.queries,
    options.seed,
  );
  const relevantIds = new Set(askedIds.flatMap((id) => [...qrels.get(id)!.keys()]));

  // Corpus positions: every passage for FiQA, nested samples for NQ.
  const relevantPositions: number[] = [];
  let total = 0;
  for await (const line of readLines(corpusPath)) {
    const id = /"_id":\s*"([^"]*)"/.exec(line)?.[1];
    if (id !== undefined && relevantIds.has(id)) relevantPositions.push(total);
    total += 1;
  }
  const sizes = options.dataset === "fiqa" ? [total] : options.sizes;
  const plan =
    options.dataset === "fiqa"
      ? null
      : nestedCorpora({
          total,
          relevant: relevantPositions,
          sizes,
          seed: options.seed,
        });
  const largest = Math.max(...sizes);
  const largestMarks = new Uint8Array(total);
  if (plan) for (const position of plan.positionsFor(largest)) largestMarks[position] = 1;
  else largestMarks.fill(1);
  console.error(
    `${options.dataset}: ${askedIds.length} queries, ${relevantPositions.length} relevant passages found of ${relevantIds.size} judged, corpus sizes ${sizes.join(", ")} of ${total}.`,
  );

  // Embeddings: every chunk of the largest corpus, and the queries.
  // The model names the cache; the provider itself is built only when a text is missing.
  const cacheModel =
    options.embeddings === "deterministic"
      ? new DeterministicEmbeddingProvider(FULL_DIMENSIONS).model
      : getSettings().documentEmbeddingModel;
  const cache = new EmbeddingCache(options.cacheDir, cacheModel, FULL_DIMENSIONS);
  const ledger = new SpendLedger(join(options.cacheDir, "spend-ledger.jsonl"));
  let provider: Provider | null = null;
  const lazyProvider = () => (provider ??= configuredProvider(options.embeddings));
  // Keyword search needs no vectors: a keyword-only run embeds and indexes nothing.
  const needsVectors = options.exact || options.modes.some((mode) => mode !== "keyword");
  // The exact reference reads the cache only; the database needs vectors only
  // for vector and hybrid searches.
  const searchesVectors = options.modes.some((mode) => mode !== "keyword");
  const nothing = {
    texts: 0,
    uncached: 0,
    tokens: 0,
    estimateUsd: 0,
    spentUsd: 0,
  };
  const passageSpend = !needsVectors
    ? nothing
    : await fillCache({
        label: `${options.dataset} passages`,
        texts: (async function* () {
          for await (const batch of passagesAt(
            corpusPath,
            (position) => largestMarks[position] === 1,
          ))
            yield batch.flatMap(embeddingInputs);
        })(),
        cache,
        options,
        ledger,
        provider: lazyProvider,
      });
  const querySpend = !needsVectors
    ? nothing
    : await fillCache({
        label: `${options.dataset} queries`,
        texts: (async function* () {
          yield askedIds.map((id) => queryTexts.get(id)!);
        })(),
        cache,
        options,
        ledger,
        provider: lazyProvider,
      });
  console.error(`Spend ledger total: $${ledger.total().toFixed(2)} of $${options.budgetUsd}.`);
  if (options.estimateOnly || options.embedOnly) {
    cache.close();
    return;
  }

  // Relevant passages' text, for what the responses show.
  const relevantContent = new Map<string, string>();
  const relevantSet = new Set(relevantPositions);
  for await (const batch of passagesAt(corpusPath, (position) => relevantSet.has(position)))
    for (const passage of batch) relevantContent.set(passage.id, passage.text);

  const target = await openTarget(`knowledge-beir-${options.dataset}`, {});
  const client = createDb(target.appUrl, {
    serviceName: target.serviceName,
    max: Math.max(options.parallel, options.saveParallel, options.indexPasses * 2) + 2,
  });
  const stopWatchdog = startSearchWatchdog(target, options.timeoutMs);
  const runs: ModeRun[] = [];
  const loads: Record<string, unknown>[] = [];
  try {
    const accountId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    await target.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge BEIR eval')`;
    await target.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},${info.title})`;
    const writer: KnowledgeContext = {
      accountId,
      workspaceId,
      actor: {
        kind: "human",
        principalKind: "human_session",
        subjectId: `user:${crypto.randomUUID()}`,
        writeScopes: ["workspace", "personal"],
        settingsScopes: ["workspace", "personal"],
        review: true,
      },
    };
    const reader: KnowledgeContext = {
      accountId,
      workspaceId,
      actor: {
        kind: "human",
        principalKind: "human_session",
        subjectId: `user:${crypto.randomUUID()}`,
        writeScopes: ["workspace"],
        settingsScopes: [],
        review: false,
      },
    };
    const docByEntry = new Map<string, string>();
    const saved = new Uint8Array(total);
    let indexedAt: number | null = null;
    for (const size of sizes) {
      const marks = new Uint8Array(total);
      if (plan) for (const position of plan.positionsFor(size)) marks[position] = 1;
      else marks.fill(1);
      // Save what this corpus adds to the last one.
      const saveStarted = performance.now();
      let added = 0;
      for await (const batch of passagesAt(
        corpusPath,
        (position) => marks[position] === 1 && saved[position] === 0,
      )) {
        await pool(batch, options.saveParallel, async (passage) => {
          const entryId = stableEntryId(options.dataset, passage.id);
          await saveKnowledgeEntry(client.db, writer, {
            operationId: crypto.randomUUID(),
            entryId,
            expectedVersion: 0,
            scope: "workspace",
            entry: {
              kind: "source",
              ...passageEntry(passage),
              source: { kind: "manual", purpose: "reference" },
            },
          });
          docByEntry.set(entryId, passage.id);
        });
        added += batch.length;
        console.error(
          `${options.dataset} ${size}: saved ${added} entries (${((performance.now() - saveStarted) / 1_000).toFixed(0)} s)`,
        );
      }
      for (let position = 0; position < total; position += 1)
        if (marks[position]) saved[position] = 1;
      const saveSeconds = (performance.now() - saveStarted) / 1_000;

      // Exact nearest neighbours from the cache, at every size, in one pass.
      if (options.exact) {
        const queryVectors = options.dimensions.map((dimensions) =>
          askedIds.map((id) => cache.get(cacheKey(cache.model, queryTexts.get(id)!), dimensions)!),
        );
        const exact = options.dimensions.map(
          (_, index) => new ExactTopK(queryVectors[index]!, options.limit),
        );
        const exactStarted = performance.now();
        for await (const batch of passagesAt(corpusPath, (position) => marks[position] === 1))
          for (const passage of batch)
            for (const text of embeddingInputs(passage)) {
              const full = cache.get(cacheKey(cache.model, text), FULL_DIMENSIONS)!;
              options.dimensions.forEach((dimensions, index) =>
                exact[index]!.add(
                  passage.id,
                  dimensions === FULL_DIMENSIONS
                    ? full
                    : cache.get(cacheKey(cache.model, text), dimensions)!,
                ),
              );
            }
        options.dimensions.forEach((dimensions, index) => {
          runs.push({
            dataset: options.dataset,
            corpus: size,
            dimensions,
            mode: "exact",
            queries: askedIds.length,
            metrics: meanMetrics(
              askedIds.map((id, query) =>
                queryMetrics(exact[index]!.ranked(query), qrels.get(id)!),
              ),
            ),
            timeouts: 0,
            fallbacks: 0,
          });
          console.error(JSON.stringify(runs.at(-1)));
        });
        console.error(
          `exact reference took ${((performance.now() - exactStarted) / 1_000).toFixed(0)} s`,
        );
      }

      for (const [dimensionIndex, dimensions] of options.dimensions.entries()) {
        const embedder = cachedEmbedder(cache, dimensions);
        if (!searchesVectors && dimensionIndex > 0) break;
        const index =
          !searchesVectors || (indexedAt === dimensions && dimensionIndex > 0)
            ? { seconds: 0, completed: 0 }
            : await indexAll(target, client.db, embedder, options.indexPasses);
        indexedAt = dimensions;
        const [chunks] = await target.admin<{ chunks: number; bytes: string }[]>`
          SELECT count(*)::int AS chunks, pg_total_relation_size('knowledge_entry_vectors')::text AS bytes
          FROM knowledge_entry_vectors WHERE account_id=${accountId}`;
        loads.push({
          dataset: options.dataset,
          corpus: size,
          dimensions,
          savedEntries: added,
          saveSeconds: Number(saveSeconds.toFixed(1)),
          indexSeconds: Number(index.seconds.toFixed(1)),
          indexedJobs: index.completed,
          chunks: chunks?.chunks,
          vectorTableBytes: Number(chunks?.bytes),
        });
        console.error(JSON.stringify(loads.at(-1)));
        for (const mode of options.modes) {
          // Keyword search does not depend on the vector size: once per corpus.
          if (mode === "keyword" && dimensionIndex > 0) continue;
          const perQuery: QueryMetrics[] = [];
          const shown: ShownStats[] = [];
          const times: number[] = [];
          let timeouts = 0;
          let fallbacks = 0;
          await pool(askedIds, options.parallel, async (id) => {
            const judged = qrels.get(id)!;
            const started = performance.now();
            let response: KnowledgeEntryListResponse | null = null;
            try {
              response = await searchKnowledgeEntries(
                client.db,
                reader,
                KnowledgeSearchToolRequest.parse({
                  query: queryTexts.get(id)!,
                  mode,
                  limit: options.limit,
                }),
                () => embedder,
                undefined,
                undefined,
                { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
              );
            } catch (error) {
              if (!isCancelledSearch(error)) throw error;
              timeouts += 1;
            }
            if (response) times.push(performance.now() - started);
            if (response && response.searchMode !== mode) fallbacks += 1;
            const entries = response?.entries ?? [];
            const ranked = entries.map((entry) => docByEntry.get(entry.id) ?? entry.id);
            perQuery.push(queryMetrics(ranked, judged));
            const cards = response ? modelCards(response) : [];
            let modelShare = 0;
            let fullShare = 0;
            let modelHas = false;
            for (const card of cards) {
              const docId = docByEntry.get(cardEntryId(card));
              if (!docId || !((judged.get(docId) ?? 0) > 0)) continue;
              modelHas = true;
              const content = relevantContent.get(docId) ?? "";
              if (content)
                modelShare = Math.max(
                  modelShare,
                  shownCharacters(modelCardShownTexts(content, card)) / content.length,
                );
            }
            for (const entry of entries) {
              const docId = docByEntry.get(entry.id);
              if (!docId || !((judged.get(docId) ?? 0) > 0)) continue;
              const content = relevantContent.get(docId) ?? "";
              if (content)
                fullShare = Math.max(
                  fullShare,
                  shownCharacters(contractShownTexts(content, entry)) / content.length,
                );
            }
            shown.push({
              modelHasRelevant: modelHas,
              modelShownShare: modelShare,
              fullShownShare: fullShare,
            });
          });
          const share = (pick: (stats: ShownStats) => boolean) =>
            shown.filter(pick).length / Math.max(1, shown.length);
          const mean = (pick: (stats: ShownStats) => number) =>
            shown.reduce((sum, stats) => sum + pick(stats), 0) / Math.max(1, shown.length);
          runs.push({
            dataset: options.dataset,
            corpus: size,
            dimensions: mode === "keyword" ? null : dimensions,
            mode,
            queries: askedIds.length,
            metrics: meanMetrics(perQuery),
            latency: times.length ? summarizeLatencies(times) : undefined,
            timeouts,
            fallbacks,
            modelHasRelevant: share((stats) => stats.modelHasRelevant),
            modelHalfShown: share((stats) => stats.modelShownShare >= 0.5),
            meanModelShownShare: mean((stats) => stats.modelShownShare),
            meanFullShownShare: mean((stats) => stats.fullShownShare),
          });
          console.error(JSON.stringify(runs.at(-1)));
        }
      }
    }
  } finally {
    await stopWatchdog();
    await client.close();
    await target.release();
    cache.close();
  }

  const commit = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const run = {
    dataset: options.dataset,
    license: info.license,
    commit: commit || null,
    ranAt: new Date().toISOString(),
    queries: askedIds.length,
    seed: options.seed,
    limit: options.limit,
    passagesPerEntry: KNOWLEDGE_SEARCH_MAX_PASSAGES,
    embeddingModel: cache.model,
    embeddings: options.embeddings,
    spend: {
      passages: passageSpend,
      queries: querySpend,
      ledgerTotalUsd: Number(ledger.total().toFixed(4)),
      budgetUsd: options.budgetUsd,
    },
  };
  await mkdir(options.out, { recursive: true });
  await writeFile(join(options.out, "results.json"), JSON.stringify({ run, loads, runs }, null, 2));
  const report = beirReport(run, loads, runs);
  await writeFile(join(options.out, "report.md"), report);
  console.log(report);
  console.error(`Wrote ${join(options.out, "report.md")} and results.json`);
}

function beirReport(
  run: {
    dataset: string;
    queries: number;
    commit: string | null;
    ranAt: string;
    limit: number;
    embeddingModel: string;
    embeddings: string;
    spend: { ledgerTotalUsd: number };
  },
  loads: Record<string, unknown>[],
  runs: ModeRun[],
): string {
  const percent = (value: number | undefined) =>
    value === undefined ? "" : `${(value * 100).toFixed(1)}%`;
  const out = [
    `# BEIR ${run.dataset}: Knowledge search quality`,
    "",
    `${run.queries} test queries, top ${run.limit}, ${run.embeddingModel}, commit ${run.commit}, ${run.ranAt}. Spend ledger total $${run.spend.ledgerTotalUsd.toFixed(2)}.`,
    "",
    ...(run.embeddings === "deterministic"
      ? [
          "Deterministic token-hash vectors: the vector, hybrid and exact rows check the mechanics only and say nothing about quality.",
          "",
        ]
      : []),
    "| Corpus | Dims | Search | Recall@5 | Recall@10 | nDCG@10 | MRR@10 | p50 ms | p95 ms | Timeouts | Relevant in model copy | Model copy shows half of it | Mean shown, model copy | Mean shown, full response |",
    "| ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const item of runs)
    out.push(
      `| ${item.corpus} | ${item.dimensions ?? "-"} | ${item.mode} | ${percent(item.metrics.recallAt5)} | ${percent(item.metrics.recallAt10)} | ${item.metrics.ndcgAt10.toFixed(3)} | ${item.metrics.mrrAt10.toFixed(3)} | ${item.latency?.p50Ms ?? "-"} | ${item.latency?.p95Ms ?? "-"} | ${item.mode === "exact" ? "-" : item.timeouts} | ${percent(item.modelHasRelevant)} | ${percent(item.modelHalfShown)} | ${percent(item.meanModelShownShare)} | ${percent(item.meanFullShownShare)} |`,
    );
  out.push(
    "",
    "| Corpus | Dims | Saved | Save s | Index s | Chunks | Vector table |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const load of loads)
    out.push(
      `| ${load.corpus} | ${load.dimensions} | ${load.savedEntries} | ${load.saveSeconds} | ${load.indexSeconds} | ${load.chunks} | ${((load.vectorTableBytes as number) / 1e9).toFixed(2)} GB |`,
    );
  out.push(
    "",
    "`exact` is a reference computed in memory from the cached vectors (best chunk per passage by cosine similarity), not the product's read path.",
  );
  return out.join("\n");
}

await main();
