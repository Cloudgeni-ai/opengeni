import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendKnowledgeIndexChunks,
  claimKnowledgeIndexJobs,
  completeKnowledgeIndexJob,
  createDb,
  KNOWLEDGE_SEARCH_MAX_PASSAGES,
  listKnowledgeEntries,
  saveKnowledgeEntry,
  type KnowledgeContext,
} from "../src";

// Migration 2029: a searched entry returns up to `passages` matching excerpts.
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("knowledge-search-passages");
  if (!acquired) throw new Error("Knowledge passage verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const MODEL = "passages";
const QUERY = { model: MODEL, values: [1, 0, 0] };
// Five passages of one long source. Similarity to the query is the first
// component; only the first passage contains the keyword.
const PASSAGES = [
  { text: "renewal happens every March. ", embedding: [0, 1, 0] },
  { text: "The notice period is ninety days. ", embedding: [1, 0, 0] },
  { text: "Either party may end the agreement. ", embedding: [0.8, 0.6, 0] },
  { text: "Fees are reviewed once a year. ", embedding: [0.6, 0.8, 0] },
  { text: "The office is closed on public holidays.", embedding: [0.1, 0.995, 0] },
];

type Chunk = {
  field?: "content" | "title";
  start: number;
  end: number;
  text: string;
  embedding: number[];
};

function contiguous(passages: readonly { text: string; embedding: number[] }[]): Chunk[] {
  let start = 0;
  return passages.map((passage) => {
    const chunk = { start, end: start + passage.text.length, ...passage };
    start = chunk.end;
    return chunk;
  });
}

async function indexedSource(
  source: { title: string; content: string; chunks: Chunk[] } = {
    title: "Supplier agreement",
    content: PASSAGES.map((passage) => passage.text).join(""),
    chunks: contiguous(PASSAGES),
  },
) {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Knowledge passages')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Passages')`;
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
  const { content } = source;
  const saved = await saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "personal",
    entry: { kind: "fact", title: source.title, content },
  });
  const other = await saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "personal",
    entry: { kind: "fact", title: "Travel policy", content: "Book trains where possible." },
  });
  const claims = await claimKnowledgeIndexJobs(client.db, {
    model: MODEL,
    dimensions: 3,
    limit: 20,
  });
  const claim = claims.find((item) => item.revisionId === saved.revisionId)!;
  await appendKnowledgeIndexChunks(
    client.db,
    claim,
    0,
    source.chunks.map((chunk, index) => ({ index, field: "content" as const, ...chunk })),
  );
  await completeKnowledgeIndexJob(client.db, claim, source.chunks.length);
  const otherClaim = claims.find((item) => item.revisionId === other.revisionId)!;
  await appendKnowledgeIndexChunks(client.db, otherClaim, 0, [
    {
      index: 0,
      field: "content",
      start: 0,
      end: 27,
      text: "Book trains where possible.",
      embedding: [0.5, 0.866, 0],
    },
  ]);
  await completeKnowledgeIndexJob(client.db, otherClaim, 1);
  return { context, content, entryId: saved.entryId, otherId: other.entryId };
}

const texts = (entry: { excerpts: { text: string }[] }) =>
  entry.excerpts.map((excerpt) => excerpt.text);
const starts = (entry: { excerpts: { field: string; start: number }[] }) =>
  entry.excerpts.map((excerpt) => `${excerpt.field}:${excerpt.start}`);

test("a search returns one passage unless more are asked for, without changing the ranking", async () => {
  const f = await indexedSource();
  const request = { query: "renewal", mode: "vector" as const, limit: 1 };
  const one = await listKnowledgeEntries(client.db, f.context, request, QUERY);
  expect(one.entries.map((entry) => entry.id)).toEqual([f.entryId]);
  expect(texts(one.entries[0]!)).toEqual([PASSAGES[1]!.text]);

  const three = await listKnowledgeEntries(client.db, f.context, request, QUERY, {
    passages: KNOWLEDGE_SEARCH_MAX_PASSAGES,
  });
  // Best first by similarity; the weak last passage and the keyword-only
  // first passage do not displace a closer one in vector mode.
  expect(texts(three.entries[0]!)).toEqual([
    PASSAGES[1]!.text,
    PASSAGES[2]!.text,
    PASSAGES[3]!.text,
  ]);
  const [second] = three.entries[0]!.excerpts.slice(1);
  expect(f.content.slice(second!.start, second!.end)).toBe(PASSAGES[2]!.text);
  // Same entry, same score, same continuation.
  expect(three.entries[0]!.id).toBe(one.entries[0]!.id);
  expect(three.entries[0]!.score).toBe(one.entries[0]!.score);
  expect(three.nextCursor).toBe(one.nextCursor);
  const next = await listKnowledgeEntries(
    client.db,
    f.context,
    { ...request, cursor: three.nextCursor! },
    QUERY,
    { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
  );
  expect(next.entries.map((entry) => entry.id)).toEqual([f.otherId]);

  const two = await listKnowledgeEntries(client.db, f.context, request, QUERY, { passages: 2 });
  expect(texts(two.entries[0]!)).toEqual([PASSAGES[1]!.text, PASSAGES[2]!.text]);
}, 180_000);

test("a keyword match leads in hybrid mode and unmatched passages are never listed", async () => {
  const f = await indexedSource();
  const hybrid = await listKnowledgeEntries(
    client.db,
    f.context,
    { query: "renewal", mode: "hybrid", limit: 5 },
    QUERY,
    { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
  );
  const entry = hybrid.entries.find((item) => item.id === f.entryId)!;
  expect(texts(entry)).toEqual([PASSAGES[0]!.text, PASSAGES[1]!.text, PASSAGES[2]!.text]);

  // Keyword mode has no query embedding: only the passage holding the word.
  const keyword = await listKnowledgeEntries(
    client.db,
    f.context,
    { query: "renewal", mode: "keyword", limit: 5 },
    undefined,
    { passages: KNOWLEDGE_SEARCH_MAX_PASSAGES },
  );
  expect(keyword.entries.map((item) => item.id)).toEqual([f.entryId]);
  expect(texts(keyword.entries[0]!)).toEqual([PASSAGES[0]!.text]);
}, 180_000);

test("more passages than the limit are refused before the read", async () => {
  const f = await indexedSource();
  await expect(
    listKnowledgeEntries(client.db, f.context, { query: "renewal" }, QUERY, { passages: 4 }),
  ).rejects.toBeDefined();
}, 180_000);

test("a chunk that overlaps a chosen passage does not use up a place", async () => {
  // Index chunks are 1,200 characters with 160 of overlap. The two neighbours
  // of the best chunk rank next and share text with it; the distinct passages
  // further on must still be reported.
  const content = Array.from({ length: 2_700 }, (_, index) => `w${index % 97} clause. `)
    .join("")
    .slice(0, 32_400);
  const chunk = (start: number, embedding: number[]): Chunk => ({
    start,
    end: start + 1_200,
    text: content.slice(start, start + 1_200),
    embedding,
  });
  const f = await indexedSource({
    title: "Framework agreement",
    content,
    chunks: [
      chunk(0, [0.9, 0.436, 0]),
      chunk(1_040, [1, 0, 0]),
      chunk(2_080, [0.8, 0.6, 0]),
      chunk(10_000, [0.3, 0.954, 0]),
      chunk(31_200, [0.6, 0.8, 0]),
    ],
  });
  const request = { query: "indemnity", mode: "vector" as const, limit: 1 };
  const read = async (passages?: number) =>
    (await listKnowledgeEntries(client.db, f.context, request, QUERY, passages ? { passages } : {}))
      .entries[0]!;
  expect(starts(await read())).toEqual(["content:1040"]);
  expect(starts(await read(2))).toEqual(["content:1040", "content:31200"]);
  const three = await read(KNOWLEDGE_SEARCH_MAX_PASSAGES);
  expect(starts(three)).toEqual(["content:1040", "content:31200", "content:10000"]);
  expect(three.score).toBe((await read()).score);
}, 180_000);

test("the title is listed only when no passage of the text matches", async () => {
  const passages = [
    { text: "The notice period is ninety days. ", embedding: [0.8, 0.6, 0] },
    { text: "Fees are reviewed once a year.", embedding: [0.6, 0.8, 0] },
  ];
  const title = "Supplier agreement";
  const f = await indexedSource({
    title,
    content: passages.map((passage) => passage.text).join(""),
    chunks: [
      { field: "title", start: 0, end: title.length, text: title, embedding: [1, 0, 0] },
      ...contiguous(passages),
    ],
  });
  const read = async (
    request: { query: string; mode: "hybrid" | "keyword" },
    passageCount?: number,
  ) =>
    (
      await listKnowledgeEntries(
        client.db,
        f.context,
        { ...request, limit: 5 },
        request.mode === "keyword" ? undefined : QUERY,
        passageCount ? { passages: passageCount } : {},
      )
    ).entries.find((entry) => entry.id === f.entryId)!;
  // One excerpt: the best chunk, which is the title, exactly as before.
  const hybrid = { query: "supplier", mode: "hybrid" as const };
  expect(starts(await read(hybrid))).toEqual(["title:0"]);
  // Several: the passages of the text, which is what a reader can open.
  expect(starts(await read(hybrid, KNOWLEDGE_SEARCH_MAX_PASSAGES))).toEqual([
    "content:0",
    `content:${passages[0]!.text.length}`,
  ]);
  // Only the title holds the word and nothing is close enough: the title.
  const keyword = { query: "supplier", mode: "keyword" as const };
  expect(starts(await read(keyword, KNOWLEDGE_SEARCH_MAX_PASSAGES))).toEqual(["title:0"]);
}, 180_000);
