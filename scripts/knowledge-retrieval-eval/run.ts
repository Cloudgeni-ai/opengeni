#!/usr/bin/env bun
/**
 * Knowledge retrieval eval. Saves a fixed synthetic corpus into a disposable
 * real PostgreSQL, indexes it, and asks about 50 questions through the same
 * `searchKnowledgeEntries` the Knowledge tools and routes call.
 *
 *   bun scripts/knowledge-retrieval-eval/run.ts [--out <dir>] \
 *     [--modes hybrid,keyword,vector] [--limit 5] [--embeddings deterministic|configured]
 *
 * On demand only; it is not a CI gate. See README.md.
 *
 * This measures retrieval only. It calls the embedder and the search function
 * directly, without the deployment's settings, so none of the product's
 * billing, credit, usage-allowance, rate-limit, metering or EU-only residency
 * checks run. With `--embeddings configured` the provider calls are real and
 * can cost money.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSettings } from "@opengeni/config";
import { KnowledgeSearchToolRequest, type KnowledgeEntryListResponse } from "@opengeni/contracts";
import { searchKnowledgeEntries } from "@opengeni/core";
import {
  createDb,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDocumentEmbedder,
  DeterministicEmbeddingProvider,
  type DocumentEmbedder,
} from "../../packages/documents/src/index";
import { projectKnowledgeToolResultForModel } from "../../packages/runtime/src/knowledge-model-projection";
import { buildCorpus, CORPUS_VERSION, type CorpusEntry, type CorpusQuestion } from "./corpus";
import { databaseIndexStore, indexCorpus } from "./indexing";
import { markdownReport, type ModeResult, type QuestionRecord } from "./report";
import {
  contractShownTexts,
  modelCardShownTexts,
  scoreQuestion,
  summarize,
  type RankedResult,
} from "./scoring";

const MODES = ["hybrid", "keyword", "vector"] as const;
type Mode = (typeof MODES)[number];

type Options = {
  out: string;
  modes: Mode[];
  limit: number;
  embeddings: "deterministic" | "configured";
  saveResponses: string | null;
};

const USAGE = `Knowledge retrieval eval: a fixed synthetic corpus, about 50 questions, real PostgreSQL.

  bun scripts/knowledge-retrieval-eval/run.ts [options]

  --out <dir>                  Where report.md and results.json go (default: a new temporary directory).
  --modes hybrid,keyword,vector  Search modes to ask for (default: all three).
  --limit <1-50>               Results per search (default 5).
  --embeddings deterministic   Default. Local token-hash vectors: no provider, no cost.
  --embeddings configured      The embedding provider from the deployment settings.
  --save-responses <file>      Also write every search response, with the expected entry when it
                               was returned, as JSON lines (input for card-budget.ts).
  --help                       Show this text.

This is a retrieval-quality eval only. It calls the embedder and the search
function directly and skips the product's billing, credit, usage-allowance,
rate-limit, metering and EU-only residency checks. With --embeddings configured
every call goes to the real provider and can cost money: the whole corpus
(about 1.4 million characters) and each question once per hybrid or vector mode.
`;

function parseOptions(argv: string[]): Options {
  const options: Options = {
    out: join(tmpdir(), `knowledge-retrieval-eval-${Date.now()}`),
    modes: [...MODES],
    limit: 5,
    embeddings: "deterministic",
    saveResponses: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--out") options.out = value;
    else if (flag === "--save-responses") options.saveResponses = value;
    else if (flag === "--limit") {
      options.limit = Number(value);
      if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 50)
        throw new Error("--limit must be a whole number from 1 to 50");
    } else if (flag === "--modes") {
      const modes = value.split(",").map((mode) => mode.trim());
      const unknown = modes.filter((mode) => !MODES.includes(mode as Mode));
      if (unknown.length || modes.length === 0)
        throw new Error(`--modes takes a comma-separated list of ${MODES.join(", ")}`);
      options.modes = modes as Mode[];
    } else if (flag === "--embeddings") {
      if (value !== "deterministic" && value !== "configured")
        throw new Error("--embeddings takes deterministic or configured");
      options.embeddings = value;
    } else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

function stableEntryId(key: string): string {
  const bytes = createHash("sha256").update(`knowledge-retrieval-eval:${key}`).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function modelCards(response: KnowledgeEntryListResponse): { cards: unknown[]; bytes: number } {
  const projected = projectKnowledgeToolResultForModel(
    { serverId: "opengeni", toolName: "knowledge_search" },
    { content: [{ type: "text", text: JSON.stringify(response) }] },
  );
  const [content] = projected.content;
  const text = content?.type === "text" ? content.text : "{}";
  const value = JSON.parse(text) as { entries?: unknown };
  return { cards: Array.isArray(value.entries) ? value.entries : [], bytes: text.length };
}

function cardEntryId(card: unknown): string {
  const record = (card ?? {}) as Record<string, unknown>;
  const id = record.id ?? record.entryId;
  return typeof id === "string" ? id : "";
}

const options = parseOptions(process.argv.slice(2));
const embedder: DocumentEmbedder =
  options.embeddings === "configured"
    ? createDocumentEmbedder(getSettings())
    : new DeterministicEmbeddingProvider();
const corpus = buildCorpus();
if (options.embeddings === "configured" && embedder.local === true)
  console.error(
    `The configured embedding provider is local (${embedder.model}): no provider is called and the numbers measure mechanics only.`,
  );
else if (options.embeddings === "configured") {
  const vectorModes = options.modes.filter((mode) => mode !== "keyword").length;
  console.error(
    [
      `Using the configured embedding provider (${embedder.model}). These are real provider calls and can cost money:`,
      `  ${corpus.entries.length} entries, ${corpus.entries.reduce((total, entry) => total + entry.content.length, 0).toLocaleString("en-US")} characters, and ${corpus.questions.length * vectorModes} query embeddings.`,
      "  Retrieval only: the product's billing, credit, usage-allowance, rate-limit, metering and EU-only residency checks are skipped.",
    ].join("\n"),
  );
}
const shared = await acquireSharedTestDatabase("knowledge-retrieval-eval");
if (!shared)
  throw new Error(
    "The Knowledge retrieval eval needs a disposable PostgreSQL with pgvector: start Docker, or set OPENGENI_TEST_PG_URL or OPENGENI_TEST_PG_NATIVE=1 (see README.md).",
  );
const client = createDb(shared.appUrl, { max: 4 });
let responses: Bun.FileSink | null = null;
try {
  // Opened here so a path that cannot be written still releases the database.
  responses = options.saveResponses ? Bun.file(options.saveResponses).writer() : null;
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge retrieval eval')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Synthetic corpus')`;
  const context: KnowledgeContext = {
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

  const entryIds = new Map<string, string>();
  const entriesById = new Map<string, CorpusEntry>();
  for (const entry of corpus.entries) {
    const receipt = await saveKnowledgeEntry(client.db, context, {
      operationId: crypto.randomUUID(),
      // Results that tie are ordered by entry id, so ids are fixed per entry.
      entryId: stableEntryId(entry.key),
      expectedVersion: 0,
      scope: "workspace",
      entry: {
        kind: entry.kind,
        title: entry.title,
        content: entry.content,
        ...(entry.kind === "source"
          ? { source: { kind: "manual" as const, purpose: "reference" as const } }
          : {}),
      },
    });
    entryIds.set(entry.key, receipt.entryId);
    entriesById.set(receipt.entryId, entry);
  }
  const indexStarted = performance.now();
  const indexed = await indexCorpus(databaseIndexStore(client.db), embedder, corpus.entries.length);
  const chunkCount = indexed.chunks;
  const indexSeconds = (performance.now() - indexStarted) / 1_000;
  // Nothing was due any more. Make sure that means "all indexed", not "some
  // jobs are leased or deferred": a search over a partly indexed corpus would
  // quietly score lower.
  const [unfinished] = await shared.admin<{ count: number }[]>`
    SELECT count(*)::int AS count FROM knowledge_index_jobs
    WHERE account_id=${accountId} AND state NOT IN ('ready','obsolete')`;
  if (indexed.jobs !== corpus.entries.length || (unfinished?.count ?? 0) > 0)
    throw new Error(
      `Indexed ${indexed.jobs} of ${corpus.entries.length} entries and ${unfinished?.count ?? "an unknown number of"} index jobs are still unfinished. The eval needs the whole corpus indexed.`,
    );
  console.error(
    `Saved ${corpus.entries.length} entries, indexed ${chunkCount} chunks with ${embedder.model} in ${indexSeconds.toFixed(1)} s.`,
  );

  const ranked = (
    response: KnowledgeEntryListResponse,
    question: CorpusQuestion,
  ): { contract: RankedResult[]; model: RankedResult[]; modelBytes: number } => {
    const expectedId = entryIds.get(question.entryKey)!;
    const content = entriesById.get(expectedId)!.content;
    const model = modelCards(response);
    return {
      // Only the expected entry's texts are placed; other rows only hold a rank.
      contract: response.entries.map((entry) => ({
        entryId: entry.id,
        shown: entry.id === expectedId ? contractShownTexts(content, entry) : [],
      })),
      model: model.cards.map((card) => ({
        entryId: cardEntryId(card),
        shown: cardEntryId(card) === expectedId ? modelCardShownTexts(content, card) : [],
      })),
      modelBytes: model.bytes,
    };
  };

  const results: ModeResult[] = [];
  for (const mode of options.modes) {
    const records: QuestionRecord[] = [];
    for (const question of corpus.questions) {
      const expectedEntryId = entryIds.get(question.entryKey)!;
      const started = performance.now();
      // No settings are passed on purpose: this is the retrieval path alone,
      // without billing, allowance, credit, metering or residency admission.
      // Passages are requested as both knowledge_search tools request them,
      // so the response is the tool's complete contract and the model copy is
      // projected from the same bytes a model call projects.
      // Hybrid mode answers a provider failure with keyword results, which the
      // report counts as a fallback; vector mode throws it.
      let response: KnowledgeEntryListResponse;
      try {
        response = await searchKnowledgeEntries(
          client.db,
          context,
          KnowledgeSearchToolRequest.parse({ query: question.query, mode, limit: options.limit }),
          () => embedder,
          undefined,
          undefined,
          { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
        );
      } catch (error) {
        throw new Error(
          `Search failed for question ${question.id} in ${mode} mode: ${
            error instanceof Error ? error.message : String(error)
          }. No report was written.`,
          { cause: error },
        );
      }
      const elapsedMs = performance.now() - started;
      if (responses) {
        const returned = response.entries.some((entry) => entry.id === expectedEntryId);
        await responses.write(
          `${JSON.stringify({
            dataset: "synthetic",
            mode,
            query: question.id,
            relevant: returned
              ? [
                  {
                    entryId: expectedEntryId,
                    content: entriesById.get(expectedEntryId)!.content,
                    range: question.range,
                    answer: question.answer,
                  },
                ]
              : [],
            response,
          })}\n`,
        );
      }
      const views = ranked(response, question);
      const scoring = { expectedEntryId, range: question.range, answer: question.answer };
      records.push({
        id: question.id,
        query: question.query,
        tags: question.tags,
        expected: { entry: question.entryKey, range: question.range, answer: question.answer },
        usedMode: response.searchMode ?? "keyword",
        fallbackReason: response.fallbackReason ?? null,
        elapsedMs,
        returned: response.entries.map((entry) => ({
          entry: entriesById.get(entry.id)?.key ?? entry.id,
          score: entry.score ?? null,
          excerpts: entry.excerpts.map(({ field, start, end }) => ({ field, start, end })),
        })),
        contractBytes: JSON.stringify(response).length,
        modelBytes: views.modelBytes,
        contract: scoreQuestion({ ...scoring, results: views.contract }),
        model: scoreQuestion({ ...scoring, results: views.model }),
      });
    }
    results.push({
      mode,
      records,
      contract: summarize(records.map((record) => record.contract)),
      model: summarize(records.map((record) => record.model)),
    });
  }

  const commit = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
  const run = {
    corpusVersion: CORPUS_VERSION,
    commit: commit || null,
    ranAt: new Date().toISOString(),
    limit: options.limit,
    embedder: {
      model: embedder.model,
      dimensions: embedder.dimensions,
      deterministic: embedder.local === true,
    },
    corpus: {
      entries: corpus.entries.length,
      longDocuments: corpus.entries.filter((entry) => entry.content.length >= 100_000).length,
      characters: corpus.entries.reduce((total, entry) => total + entry.content.length, 0),
      chunks: chunkCount,
      questions: corpus.questions.length,
    },
  };
  // The export is closed before the report is written: a close can still fail
  // (a full disk, a size limit), and a report must not stand beside a cut-off
  // export. The finally below then has nothing left to close.
  if (responses) {
    const sink = responses;
    responses = null;
    await sink.end();
  }
  await mkdir(options.out, { recursive: true });
  const report = markdownReport(run, results);
  await writeFile(join(options.out, "report.md"), report);
  await writeFile(join(options.out, "results.json"), JSON.stringify({ run, results }, null, 2));
  console.log(report);
  console.error(`Wrote ${join(options.out, "report.md")} and results.json`);
} finally {
  try {
    await responses?.end();
  } finally {
    await client.close();
    await shared.release();
  }
}
