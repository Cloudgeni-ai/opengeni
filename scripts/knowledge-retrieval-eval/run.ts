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
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSettings } from "@opengeni/config";
import { KnowledgeSearchToolRequest, type KnowledgeEntryListResponse } from "@opengeni/contracts";
import { searchKnowledgeEntries } from "@opengeni/core";
import {
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  completeKnowledgeIndexJob,
  createDb,
  readKnowledgeIndexSource,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "@opengeni/db";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDocumentEmbedder,
  DeterministicEmbeddingProvider,
  knowledgeIndexChunks,
  type DocumentEmbedder,
  type KnowledgeIndexChunk,
} from "../../packages/documents/src/index";
import { projectKnowledgeToolResultForModel } from "../../packages/runtime/src/knowledge-model-projection";
import { buildCorpus, CORPUS_VERSION, type CorpusEntry, type CorpusQuestion } from "./corpus";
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
};

function parseOptions(argv: string[]): Options {
  const options: Options = {
    out: join(tmpdir(), `knowledge-retrieval-eval-${Date.now()}`),
    modes: [...MODES],
    limit: 5,
    embeddings: "deterministic",
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[++index];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === "--out") options.out = value;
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

/** Index every queued revision the way the worker does: same chunks, same inputs. */
async function indexCorpus(db: ReturnType<typeof createDb>["db"], embedder: DocumentEmbedder) {
  let chunks = 0;
  for (;;) {
    const claims = await claimKnowledgeIndexJobs(db, {
      model: embedder.model,
      dimensions: embedder.dimensions,
      limit: 20,
    });
    if (claims.length === 0) return chunks;
    for (const claim of claims) {
      const source = await readKnowledgeIndexSource(db, claim);
      if (!source) continue;
      let nextIndex = source.nextIndex;
      let batch: KnowledgeIndexChunk[] = [];
      const flush = async () => {
        if (batch.length === 0) return;
        const vectors = await embedder.embedMany(batch.map((chunk) => chunk.embeddingInput));
        await appendKnowledgeIndexChunks(
          db,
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
        if (batch.length === 32) await flush();
      }
      await flush();
      const completed = await completeKnowledgeIndexJob(db, claim, nextIndex);
      if (completed.status !== "ready")
        throw new Error(`Knowledge index job ended ${completed.status}, expected ready`);
    }
  }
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
const shared = await acquireSharedTestDatabase("knowledge-retrieval-eval");
if (!shared)
  throw new Error(
    "The Knowledge retrieval eval needs a disposable PostgreSQL with pgvector: start Docker, or set OPENGENI_TEST_PG_URL or OPENGENI_TEST_PG_NATIVE=1 (see README.md).",
  );
const client = createDb(shared.appUrl, { max: 4 });
try {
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
  const chunkCount = await indexCorpus(client.db, embedder);
  const indexSeconds = (performance.now() - indexStarted) / 1_000;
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
      const response = await searchKnowledgeEntries(
        client.db,
        context,
        KnowledgeSearchToolRequest.parse({ query: question.query, mode, limit: options.limit }),
        () => embedder,
      );
      const elapsedMs = performance.now() - started;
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
  await mkdir(options.out, { recursive: true });
  const report = markdownReport(run, results);
  await writeFile(join(options.out, "report.md"), report);
  await writeFile(join(options.out, "results.json"), JSON.stringify({ run, results }, null, 2));
  console.log(report);
  console.error(`Wrote ${join(options.out, "report.md")} and results.json`);
} finally {
  await client.close();
  await shared.release();
}
