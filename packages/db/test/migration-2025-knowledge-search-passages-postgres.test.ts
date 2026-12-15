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

// Migration 2025: a searched entry returns up to `passages` matching excerpts.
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

async function indexedSource() {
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
  const content = PASSAGES.map((passage) => passage.text).join("");
  const saved = await saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "personal",
    entry: { kind: "fact", title: "Supplier agreement", content },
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
  let start = 0;
  await appendKnowledgeIndexChunks(
    client.db,
    claim,
    0,
    PASSAGES.map((passage, index) => {
      const chunk = {
        index,
        field: "content" as const,
        start,
        end: start + passage.text.length,
        text: passage.text,
        embedding: passage.embedding,
      };
      start = chunk.end;
      return chunk;
    }),
  );
  await completeKnowledgeIndexJob(client.db, claim, PASSAGES.length);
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
