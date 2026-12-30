// opengeni:test-bounds-tolerate-load: the bounds are bytes, pages, statements and index rows
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { acquireSearchTestDatabase } from "./session-message-search-fixture";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  grantWorkspaceAccess,
  searchSessionMessagesForSubject,
  searchSessionMessagesInReadableSession,
  requestSessionArchive,
  SessionListAccessError,
  SessionMessageSearchCursorError,
  ensureManagedAccessForUser,
  transitionSessionVisibility,
  getOrganizationPrivateSessionSettings,
  updateOrganizationPrivateSessionSettings,
  withWorkspaceSubjectRls,
} from "../src";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/schema";
import {
  SESSION_MESSAGE_SEARCH_WINDOW,
  rankCandidatesSql,
  recencyOrder,
  sessionMessagePostgresPattern,
  walkChunkSql,
} from "../src/session-message-search";
import { toPostgresLosslessJson, LOSSLESS_JSON_STRING_PREFIX } from "../src/lossless-json";
import type {
  SessionMessageSearchRequest,
  SessionMessageSearchResponse,
} from "@opengeni/contracts";

const TRIGRAM_INDEX = "session_message_search_texts_trgm_idx";
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let workspaceId: string;
let accountId: string;
const subjectId = `user:search-${crypto.randomUUID()}`;
beforeAll(async () => {
  shared = await acquireSearchTestDatabase("session-message-search");
  client = createDb(shared.appUrl, { max: 2 });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Search",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Search",
    subjectId,
  });
  ({ workspaceId, accountId } = access.workspaceGrants[0]!);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);
const makeSession = () =>
  createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "initial title only",
    resources: [],
    metadata: {},
    model: "test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
async function insert(
  sessionId: string,
  sequence: number,
  type: string,
  payload: unknown,
  extra: {
    turnId?: string;
    codec?: number | null;
    duplicate?: string;
    association?: string;
  } = {},
) {
  const [event] =
    await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload, payload_codec_version, turn_id, duplicate_of_event_id, turn_association, duplicate_reason)
    values (${accountId}, ${workspaceId}, ${sessionId}, ${sequence}, ${type}, ${shared.admin.json(payload as never)}, ${extra.codec ?? null}, ${extra.turnId ?? null}, ${extra.duplicate ?? null}, ${extra.association ?? (extra.duplicate ? "duplicate" : null)}, ${extra.duplicate ? "duplicate_provider_response_usage" : null}) returning id`;
  return event!.id as string;
}
async function collect(
  request: SessionMessageSearchRequest,
  authority: Parameters<typeof searchSessionMessagesForSubject>[3] = {
    subjectId,
  },
) {
  const matches: SessionMessageSearchResponse["matches"] = [];
  let page: SessionMessageSearchResponse;
  let cursor: string | undefined;
  let pages = 0;
  do {
    page = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { ...request, ...(cursor ? { cursor } : {}) },
      authority,
    );
    matches.push(...page.matches);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128 * 1024);
    expect(page.hasMore).toBe(page.nextCursor !== null);
    cursor = page.nextCursor ?? undefined;
    expect(++pages).toBeLessThan(1000);
  } while (cursor);
  expect(page.countIsExact).toBe(true);
  expect(page.matchedOccurrenceCount).toBe(matches.length);
  expect(page.matchedMessageCount).toBe(new Set(matches.map((m) => m.eventId)).size);
  return { matches, pages, page };
}

test("old messages paginate without a recent-history cap, tools/reasoning/context/deltas excluded", async () => {
  const session = await makeSession();
  const first = await insert(session.id, 1, "user.message", {
    text: "old needle",
    modelContext: "hidden-context",
  });
  for (let n = 2; n <= 70; n++) await insert(session.id, n, "user.message", { text: "unmatched" });
  await insert(session.id, 71, "agent.message.completed", {
    text: "new NEEDLE",
  });
  await insert(session.id, 72, "agent.message.delta", { delta: "needle" });
  await insert(session.id, 73, "agent.reasoning.delta", { text: "needle" });
  await insert(session.id, 74, "agent.toolCall.output", { text: "needle" });
  const result = await collect({
    query: "needle",
    sessionId: session.id,
    limit: 1,
  });
  expect(result.matches.map((m) => m.sequence)).toEqual([1, 71]);
  expect(result.matches[0]!.eventId).toBe(first);
  // The 69 unmatched messages between the hits cost no extra page.
  expect(result.pages).toBe(2);
  expect((await collect({ query: "hidden-context", sessionId: session.id })).matches).toHaveLength(
    0,
  );
}, 180_000);

test("literal wildcards and Unicode offsets survive SQL, codec text and multi-page scalar scans", async () => {
  const session = await makeSession();
  const needle = "%_\\🙂İ";
  const text = "a\u0000\ud800" + "x".repeat(1_100_000) + needle;
  await insert(session.id, 1, "agent.message.completed", toPostgresLosslessJson({ text }), {
    codec: 1,
  });
  const result = await collect({ query: needle, sessionId: session.id });
  expect(result.pages).toBeGreaterThan(1);
  expect(result.matches).toHaveLength(1);
  const match = result.matches[0]!;
  expect(match.messageMatchOffset).toBe(text.indexOf(needle));
  expect(match.snippet.text.slice(match.snippet.matchStart, match.snippet.matchEnd)).toBe(needle);
  expect((await collect({ query: "wildcard", sessionId: session.id })).matches).toHaveLength(0);
  // An unversioned codec-looking legacy value is literal, never decoded.
  await insert(session.id, 2, "user.message", {
    text: LOSSLESS_JSON_STRING_PREFIX + "YQA=",
  });
  expect(
    (
      await collect({
        query: LOSSLESS_JSON_STRING_PREFIX,
        sessionId: session.id,
      })
    ).matches.map((m) => m.sequence),
  ).toEqual([2]);
}, 180_000);

test("matches crossing plain Unicode and encoded scalar boundaries are not lost", async () => {
  const session = await makeSession();
  const needle = "a🙂BCDEF";
  for (const [index, prefix] of [
    "🙂".repeat(8190),
    "\u0000" + "x".repeat(8189),
    "🙂".repeat(32766),
    "\u0000" + "x".repeat(32765),
    "\u0000" + "x".repeat(32766),
  ].entries()) {
    const text = prefix + needle;
    await insert(session.id, index + 1, "user.message", toPostgresLosslessJson({ text }), {
      codec: 1,
    });
  }
  const result = await collect({
    query: needle.toLowerCase(),
    sessionId: session.id,
  });
  expect(result.matches.map((m) => m.messageMatchOffset)).toEqual([
    16380, 8190, 65532, 32766, 32767,
  ]);
}, 180_000);

test("long reads retain the 32-window budget and stop on between-read cancellation", async () => {
  const session = await makeSession();
  // Only the very end matches, so the whole message is a candidate whose text
  // must still be read in bounded windows.
  await insert(session.id, 1, "user.message", {
    text: "x".repeat(400_000) + "tail-token",
  });
  let scalarReads = 0;
  let cancelOnRead = false;
  const controller = new AbortController();
  const wire = postgres(shared.appUrl, {
    max: 1,
    debug: (_connection, query) => {
      if (query.includes("with source as")) {
        scalarReads++;
        if (cancelOnRead) controller.abort();
      }
    },
  });
  const observed = drizzle(wire, { schema });
  try {
    const page = await searchSessionMessagesForSubject(
      observed,
      workspaceId,
      { query: "tail-token", sessionId: session.id },
      { subjectId },
    );
    expect(page.matches).toHaveLength(0);
    expect(page.hasMore).toBe(true);
    expect(scalarReads).toBeGreaterThan(0);
    expect(scalarReads).toBeLessThanOrEqual(8);
    const cursor = JSON.parse(Buffer.from(page.nextCursor!, "base64url").toString("utf8"));
    expect(cursor.position.offset).toBeGreaterThan(0);
    expect(cursor.position.offset).toBeLessThanOrEqual(32 * 8192);
    scalarReads = 0;
    cancelOnRead = true;
    await expect(
      searchSessionMessagesForSubject(
        observed,
        workspaceId,
        { query: "tail-token", sessionId: session.id },
        { subjectId },
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(scalarReads).toBe(1);
  } finally {
    await wire.end();
  }
}, 180_000);

test("list scope, member removal, workspace and archived boundaries apply before counts", async () => {
  const allowed = await makeSession();
  const denied = await makeSession();
  await insert(allowed.id, 1, "user.message", { text: "isolated-token" });
  await insert(denied.id, 1, "user.message", { text: "isolated-token" });
  const authority = {
    subjectId,
    authorizationScope: {
      kind: "scoped" as const,
      sessionIds: [allowed.id],
      rootSessionIds: [],
    },
  };
  const scoped = await collect({ query: "isolated-token" }, authority);
  expect(scoped.matches.map((m) => m.sessionId)).toEqual([allowed.id]);
  expect(scoped.page.matchedMessageCount).toBe(1);
  expect(
    (await collect({ query: "isolated-token", sessionId: denied.id }, authority)).matches,
  ).toHaveLength(0);
  expect(
    (await collect({ query: "isolated-token", sessionId: crypto.randomUUID() })).matches,
  ).toHaveLength(0);
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "isolated-token" },
      { subjectId: "user:removed" },
    ),
  ).rejects.toBeInstanceOf(SessionListAccessError);
  await requestSessionArchive(client.db, {
    accountId: accountId,
    workspaceId,
    sessionId: allowed.id,
    subjectId,
  });
  expect((await collect({ query: "isolated-token", sessionId: allowed.id })).matches).toHaveLength(
    0,
  );
  expect(
    (
      await collect({
        query: "isolated-token",
        sessionId: allowed.id,
        archiveStatus: "archived",
      })
    ).matches,
  ).toHaveLength(1);
}, 180_000);

test("cursors bind subject, query and filters and cannot broaden authorization", async () => {
  const session = await makeSession();
  await insert(session.id, 1, "user.message", { text: "cursor token" });
  await insert(session.id, 2, "user.message", { text: "cursor token" });
  const page = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "cursor", sessionId: session.id, limit: 1 },
    { subjectId },
  );
  expect(page.nextCursor).not.toBeNull();
  for (const change of [
    { query: "different" },
    { archiveStatus: "all" as const },
    { sessionId: crypto.randomUUID() },
  ]) {
    await expect(
      searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        {
          query: "cursor",
          sessionId: session.id,
          cursor: page.nextCursor!,
          ...change,
        },
        { subjectId },
      ),
    ).rejects.toThrow("cursor");
  }
  const other = `user:other-${crypto.randomUUID()}`;
  await grantWorkspaceAccess(client.db, {
    accountId,
    workspaceId,
    subjectId: other,
    permissions: ["sessions:read"],
  });
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "cursor", sessionId: session.id, cursor: page.nextCursor! },
      { subjectId: other },
    ),
  ).rejects.toThrow("cursor");
}, 180_000);

test("every non-overlapping occurrence survives pagination within one message", async () => {
  const session = await makeSession();
  const text = "🙂 aa aaa AA aa aa";
  await insert(session.id, 1, "user.message", { text });
  await insert(session.id, 2, "agent.message.completed", { text: "aa aa" });
  const result = await collect({
    query: "aa",
    sessionId: session.id,
    limit: 1,
  });
  expect(result.matches.map((m) => [m.sequence, m.messageMatchOffset])).toEqual([
    [1, 3],
    [1, 6],
    [1, 10],
    [1, 13],
    [1, 16],
    [2, 0],
    [2, 3],
  ]);
  expect(result.page.matchedMessageCount).toBe(2);
  expect(result.page.matchedOccurrenceCount).toBe(7);
  expect(result.page.scannedMessages).toBe(2);
  // Newest first: the latest message comes first, each message's occurrences
  // stay in text order, and a page cut inside a message resumes inside it.
  const newest = await collect({ query: "aa", sessionId: session.id, limit: 1, order: "newest" });
  expect(newest.matches.map((m) => [m.sequence, m.messageMatchOffset])).toEqual([
    [2, 0],
    [2, 3],
    [1, 3],
    [1, 6],
    [1, 10],
    [1, 13],
    [1, 16],
  ]);
  expect(newest.page.matchedMessageCount).toBe(2);
  expect(newest.page.scannedMessages).toBe(2);
}, 180_000);

test("all occurrences cross scalar windows without repeat or loss", async () => {
  const session = await makeSession();
  const text = "\u0000🙂" + ("x".repeat(249) + "abAB").repeat(160);
  await insert(session.id, 1, "agent.message.completed", toPostgresLosslessJson({ text }), {
    codec: 1,
  });
  const result = await collect({
    query: "ab",
    sessionId: session.id,
    limit: 7,
  });
  expect(result.matches.map((m) => m.messageMatchOffset)).toEqual(
    [...text.matchAll(/ab/giu)].map((m) => m.index),
  );
  expect(result.page.matchedMessageCount).toBe(1);
  expect(result.page.matchedOccurrenceCount).toBe(320);
}, 180_000);

test("newest-first order keeps a long message's occurrences across scalar windows", async () => {
  const session = await makeSession();
  const text = "\u0000🙂" + ("x".repeat(249) + "abAB").repeat(160);
  await insert(session.id, 1, "agent.message.completed", toPostgresLosslessJson({ text }), {
    codec: 1,
  });
  await insert(session.id, 2, "user.message", { text: "latest ab" });
  await insert(session.id, 3, "user.message", { text: "no match" });
  const result = await collect({
    query: "ab",
    sessionId: session.id,
    limit: 7,
    order: "newest",
  });
  expect(result.matches.map((m) => [m.sequence, m.messageMatchOffset])).toEqual([
    [2, 7],
    ...[...text.matchAll(/ab/giu)].map((m) => [1, m.index]),
  ]);
  expect(result.page.matchedMessageCount).toBe(2);
  expect(result.page.matchedOccurrenceCount).toBe(321);
  // A newest-first cursor is bound to its order.
  const first = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "ab", sessionId: session.id, limit: 1, order: "newest" },
    { subjectId },
  );
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "ab", sessionId: session.id, limit: 1, cursor: first.nextCursor! },
      { subjectId },
    ),
  ).rejects.toThrow();
}, 180_000);

test("canonical completion copies, explicit duplicates, stale events and unclaimed prompts are excluded", async () => {
  const session = await makeSession();
  const triggerId = await insert(session.id, 1, "user.message", {
    text: "unclaimed keyword",
  });
  const [turn] = await shared.admin`insert into session_turns (
    account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
    status, source, position, prompt, model, reasoning_effort, sandbox_backend
  ) values (${accountId}, ${workspaceId}, ${session.id}, ${triggerId}, 'search-fixture',
    'cancelled', 'user', 1, 'unclaimed keyword', 'test', 'medium', 'none') returning id`;
  const turnId = turn!.id as string;
  const canonical = await insert(
    session.id,
    2,
    "agent.message.completed",
    { text: "keyword", messageId: "provider-1" },
    { turnId },
  );
  await insert(
    session.id,
    3,
    "agent.message.completed",
    { text: "keyword full-tail", messageId: "provider-1" },
    { turnId, codec: 1 },
  );
  await insert(session.id, 4, "agent.message.completed", { text: "keyword full-tail" }, { turnId });
  await insert(
    session.id,
    5,
    "agent.message.completed",
    { text: "keyword", messageId: "provider-2" },
    { turnId },
  );
  await insert(session.id, 6, "agent.model.usage", { text: "keyword" }, { duplicate: canonical });
  await insert(
    session.id,
    7,
    "agent.message.completed",
    { text: "keyword" },
    { association: "late_rejected" },
  );
  await insert(session.id, 8, "turn.completed", { output: "keyword" }, { turnId });
  const result = await collect({ query: "keyword", sessionId: session.id });
  expect(result.matches.map((m) => m.sequence)).toEqual([3, 5]);
  expect(
    (await collect({ query: "full-tail", sessionId: session.id })).matches.map((m) => m.sequence),
  ).toEqual([3]);
}, 180_000);

test("ordinary no-hit history uses batched scalar SQL rather than per-message reads", async () => {
  const session = await makeSession();
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
    select ${accountId}, ${workspaceId}, ${session.id}, n, 'user.message', jsonb_build_object('text', 'ordinary historical message ' || n)
    from generate_series(1, 1024) n`;
  let statements = 0;
  let messageQueries = 0;
  const wire = postgres(shared.appUrl, {
    max: 1,
    debug: (_connection, query) => {
      statements++;
      if (query.includes('from "session_message_search_texts"')) messageQueries++;
    },
  });
  const observed = drizzle(wire, { schema });
  const started = performance.now();
  let cursor: string | undefined;
  let page: SessionMessageSearchResponse;
  try {
    do {
      page = await searchSessionMessagesForSubject(
        observed,
        workspaceId,
        {
          query: "not-present",
          sessionId: session.id,
          ...(cursor ? { cursor } : {}),
        },
        { subjectId },
      );
      expect(page.matches).toHaveLength(0);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // The trigram index finds no candidate, so no message is visited at all.
    expect(page.scannedMessages).toBe(0);
    expect(messageQueries).toBe(1);
    expect(statements).toBeLessThan(600);
    console.info(
      `[session-search performance] 1024 no-hit messages: ${messageQueries} batched message queries, ${statements} total statements, ${Math.round(performance.now() - started)}ms`,
    );
  } finally {
    await wire.end();
  }
}, 180_000);

test("efficiency benchmark covers ordinary, long and multi-session complete traversals", async () => {
  // Keep performance volumes out of the authority regression workspace: list
  // scope tests deliberately exercise different recursive authorization plans.
  const benchmarkSubjectId = `user:search-benchmark-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Search benchmark",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Search benchmark",
    subjectId: benchmarkSubjectId,
  });
  const { workspaceId: benchmarkWorkspaceId, accountId: benchmarkAccountId } =
    access.workspaceGrants[0]!;
  const makeBenchmarkSession = (requestedSessionId: string) =>
    createSession(client.db, {
      requestedSessionId,
      accountId: benchmarkAccountId,
      workspaceId: benchmarkWorkspaceId,
      initialMessage: "benchmark",
      resources: [],
      metadata: {},
      model: "test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const scenarios: { name: string; ids: string[]; count: number }[] = [];
  let fixtureId = 1;
  for (const [name, sessionCount, messageCount, text] of [
    ["ordinary", 1, 1024, "ordinary historical text"],
    ["long-plain", 1, 1, "🙂ordinary text ".repeat(40_000)],
    ["long-lossless", 1, 1, "\u0000🙂ordinary text ".repeat(40_000)],
    ["multi-session", 8, 64, "ordinary historical text"],
  ] as const) {
    const ids: string[] = [];
    for (let i = 0; i < sessionCount; i++) {
      const session = await makeBenchmarkSession(
        `10000000-0000-4000-8000-${String(fixtureId++).padStart(12, "0")}`,
      );
      ids.push(session.id);
      const payload = toPostgresLosslessJson({ text });
      await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload, payload_codec_version)
        select ${benchmarkAccountId}, ${benchmarkWorkspaceId}, ${session.id}, n, 'user.message', ${shared.admin.json(payload as never)}, 1
        from generate_series(1, ${messageCount}) n`;
    }
    scenarios.push({ name, ids, count: sessionCount * messageCount });
  }
  let statements = 0;
  let messageQueries = 0;
  const wire = postgres(shared.appUrl, {
    max: 1,
    debug: (_connection, query) => {
      statements++;
      if (query.includes('from "session_message_search_texts"')) messageQueries++;
    },
  });
  const observed = drizzle(wire, { schema });
  try {
    for (const scenario of scenarios) {
      const samples = [];
      for (let run = 0; run < 3; run++) {
        statements = messageQueries = 0;
        const started = performance.now();
        let cursor: string | undefined;
        let pages = 0;
        let page: SessionMessageSearchResponse;
        do {
          page = await searchSessionMessagesForSubject(
            observed,
            benchmarkWorkspaceId,
            { query: "never-present-token", ...(cursor ? { cursor } : {}) },
            {
              subjectId: benchmarkSubjectId,
              authorizationScope: {
                kind: "scoped",
                sessionIds: scenario.ids,
                rootSessionIds: [],
              },
            },
          );
          expect(page.matches).toHaveLength(0);
          expect(page.hasMore).toBe(page.nextCursor !== null);
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128 * 1024);
          cursor = page.nextCursor ?? undefined;
          expect(++pages).toBeLessThan(1000);
        } while (cursor);
        // Only losslessly encoded text is a candidate the index cannot rule out.
        expect(page.scannedMessages).toBe(scenario.name === "long-lossless" ? scenario.count : 0);
        expect(page.countIsExact).toBe(true);
        if (scenario.name.startsWith("long-")) {
          // Slow CI may exhaust the time budget before the window budget. Each
          // extra page needs ordinary authority/identity setup, not more scalar
          // reads. Guard round trips without imposing a wall-clock threshold.
          expect(messageQueries - pages).toBeLessThanOrEqual(21);
          expect(statements).toBeLessThanOrEqual(pages * 15 + 22);
        }
        samples.push({
          pages,
          messageQueries,
          statements,
          ms: Math.round(performance.now() - started),
        });
      }
      console.info(`[session-search efficiency] ${scenario.name}: ${JSON.stringify(samples)}`);
    }
  } finally {
    await wire.end();
  }
}, 180_000);

test("a search reads its own chat's rows, not every match in the workspace or every event of the chat", async () => {
  // The planner prices a walk through one chat, and the check for a later copy
  // of a hit, at a single row. A bitmap scan then looked as cheap, but read
  // its whole index range first: all matches of the workspace, and for each
  // hit every event of a long chat, until the statement timed out.
  const planSubjectId = `user:search-bitmap-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Search bitmap",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Search bitmap",
    subjectId: planSubjectId,
  });
  const { workspaceId: planWorkspaceId, accountId: planAccountId } = access.workspaceGrants[0]!;
  // One long chat, mostly events that are not messages, and 20 short ones.
  // Every message is about 1.8 kB and holds one common phrase; one message
  // holds a rare literal. At that size the planner prefers the trigram index
  // for the rare literal by far, as it does on a real table.
  const events = 60_000;
  let long = "";
  for (let i = 0; i < 21; i++) {
    const session = await createSession(client.db, {
      accountId: planAccountId,
      workspaceId: planWorkspaceId,
      initialMessage: "plan",
      resources: [],
      metadata: {},
      model: "test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    long ||= session.id;
    const [count, every] = i === 0 ? [events, 60] : [1_000, 1];
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into session_events
          (account_id, workspace_id, session_id, sequence, type, payload, turn_id, turn_association)
        select ${planAccountId}, ${planWorkspaceId}, ${session.id}, n,
          case when n % ${every}::int = 0 then 'agent.message.completed' else 'agent.message.delta' end,
          jsonb_build_object('messageId', 'm' || n, 'text',
            case when n = ${events}::int / 2 then 'only once' else repeat('the common phrase ', 100) || n end),
          md5(${session.id} || n / (${every}::int * 100))::uuid, 'current'
        from generate_series(1, ${count}::int) n`;
      await tx`insert into session_message_search_texts
        select account_id, workspace_id, session_id, sequence, false, payload ->> 'text'
        from session_events
        where session_id = ${session.id} and type = 'agent.message.completed'`;
    });
  }
  await shared.admin`vacuum analyze session_events`;
  await shared.admin`vacuum analyze session_message_search_texts`;

  // PostgreSQL's own count of index entries read, flushed when a client closes.
  const entriesRead = async (search: (db: typeof client.db) => Promise<unknown>) => {
    const read = async () => {
      const rows = await shared.admin<{ name: string; read: number }[]>`
        select indexrelname as name, idx_tup_read::int as read from pg_stat_user_indexes
        where relname in ('session_events', 'session_message_search_texts')`;
      return new Map(rows.map((row) => [row.name, row.read]));
    };
    const before = await read();
    const own = createDb(shared.appUrl, { max: 1 });
    await search(own.db);
    await own.close();
    // The closed connection's process reports its counts as it exits.
    let after = await read();
    for (let i = 0; i < 100 && [...after].every(([k, v]) => v === before.get(k)); i++) {
      await Bun.sleep(50);
      after = await read();
    }
    return {
      trigram: after.get(TRIGRAM_INDEX)! - before.get(TRIGRAM_INDEX)!,
      all: [...after].reduce((sum, [name, value]) => sum + value - before.get(name)!, 0),
    };
  };
  const inChat = await entriesRead(async (db) => {
    const page = await searchSessionMessagesInReadableSession(db, planWorkspaceId, long, {
      query: "common phrase",
    });
    expect(page.matches).toHaveLength(20);
  });
  expect(inChat.trigram).toBe(0);
  expect(inChat.all).toBeLessThan(events / 2);

  const workspace = await entriesRead(async (db) => {
    const page = await searchSessionMessagesForSubject(
      db,
      planWorkspaceId,
      { query: "common phrase", order: "newest" },
      { subjectId: planSubjectId },
    );
    expect(page.matches).toHaveLength(20);
  });
  expect(workspace.all).toBeLessThan(events / 2);

  // A rare literal still finds its few candidates through the trigram index.
  const rare = await entriesRead(async (db) => {
    const page = await searchSessionMessagesForSubject(
      db,
      planWorkspaceId,
      { query: "only once" },
      { subjectId: planSubjectId },
    );
    expect(page.matches.map((match) => match.sessionId)).toEqual([long]);
  });
  expect(rare.trigram).toBeGreaterThan(0);
}, 180_000);

test("walk and rank statements choose their candidates once, however many chats the workspace holds", async () => {
  // As plain subqueries joined to the display rows, the chosen candidates
  // could be rescanned once per event or chat of the workspace (a nested loop
  // driven by the display tables): each long text was then detoasted and
  // pattern-tested that many times, and a one-message walk outran the 5 s
  // statement timeout. Generic plans also read every event of the workspace
  // to rank a short candidate list.
  const planSubjectId = `user:search-plan-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Search plan",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Search plan",
    subjectId: planSubjectId,
  });
  const { workspaceId: planWorkspaceId, accountId: planAccountId } = access.workspaceGrants[0]!;
  const sessionIds: string[] = [];
  for (let i = 0; i < 12; i++) {
    const session = await createSession(client.db, {
      accountId: planAccountId,
      workspaceId: planWorkspaceId,
      initialMessage: "plan",
      resources: [],
      metadata: {},
      model: "test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    sessionIds.push(session.id);
    const [count, text] =
      i === 0 ? [1, "🙂ordinary text ".repeat(40_000)] : [8, "ordinary historical text"];
    await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      select ${planAccountId}, ${planWorkspaceId}, ${session.id}, n, 'user.message', jsonb_build_object('text', ${text}::text)
      from generate_series(1, ${count}) n`;
  }
  const long = sessionIds[0]!;
  const dialect = new PgDialect();
  const statements = [
    {
      name: "search_walk_plan",
      cte: "CTE chosen",
      query: dialect.sqlToQuery(
        walkChunkSql(planWorkspaceId, {
          ranges: [{ sessionId: long, lo: 1, hi: 2_147_483_647 }],
          newest: false,
          perHit: 33,
        }),
      ),
    },
    {
      name: "search_rank_plan",
      cte: "CTE ranked",
      query: dialect.sqlToQuery(
        rankCandidatesSql(planWorkspaceId, [], {
          candidates: { sessionIds: [long], sequences: [1], encoded: [false] },
          position: null,
          newest: false,
          grouped: false,
          order: recencyOrder(false, false, null),
          edge: null,
        }),
      ),
    },
  ];
  const literal = (value: unknown) =>
    typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
  for (const mode of ["force_generic_plan", "force_custom_plan"] as const) {
    for (const { name, cte, query } of statements) {
      await withWorkspaceSubjectRls(client.db, planWorkspaceId, planSubjectId, async (tx) => {
        await tx.execute(sql`select pg_catalog.set_config('opengeni.session_message_search_pattern',
          ${sessionMessagePostgresPattern("never-present-token")}, true)`);
        await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
        // PREPARE exercises the generic/custom plan choice the driver's
        // prepared statements make.
        await tx.execute(sql.raw(`prepare ${name} as ${query.sql}`));
        let plan: unknown;
        try {
          const rows = await tx.execute(
            sql.raw(
              `explain (analyze, buffers, format json) execute ${name}(${query.params.map(literal).join(",")})`,
            ),
          );
          plan = rows[0]?.["QUERY PLAN"];
          // Every read of the candidate list or of the search texts runs once:
          // the statement names one candidate (one chunk range). Each read
          // sits inside the materialized CTE, so no later rescan repeats it.
          const reads: { node: Record<string, unknown>; inCte: boolean }[] = [];
          const walk = (value: unknown, inCte: boolean): void => {
            if (Array.isArray(value)) {
              for (const item of value) walk(item, inCte);
              return;
            }
            if (!value || typeof value !== "object") return;
            const node = value as Record<string, unknown>;
            const within = inCte || node["Subplan Name"] === cte;
            if (
              (node["Node Type"] === "Function Scan" &&
                (node["Alias"] === "chunk" || node["Alias"] === "candidate")) ||
              node["Relation Name"] === "session_message_search_texts"
            )
              reads.push({ node, inCte: within });
            for (const child of Object.values(node)) walk(child, within);
          };
          walk(plan, false);
          expect(reads.length).toBeGreaterThan(0);
          for (const read of reads) {
            expect(read.inCte).toBe(true);
            expect(read.node["Actual Loops"]).toBe(1);
          }
        } catch (error) {
          console.error(
            "session-search plan failure",
            JSON.stringify({ mode, name, error: String(error), plan }),
          );
          throw error;
        } finally {
          // Best effort: after a failed statement the transaction is aborted,
          // and the deallocate error must not hide the real one.
          await tx.execute(sql.raw(`deallocate ${name}`)).catch(() => undefined);
        }
      });
    }
  }
}, 180_000);

test("private sessions stay owner-only under the real production RLS role", async () => {
  const ownerUserId = `search-owner-${crypto.randomUUID()}`;
  const owner = `user:${ownerUserId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId: ownerUserId,
    email: `${ownerUserId}@example.test`,
    name: "Search owner",
  });
  const grant = access.workspaceGrants[0]!;
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${grant.accountId}, 1, ${"0".repeat(64)}, ${"1".repeat(64)}, 'search-test') on conflict (account_id) do nothing`;
  const settings = await getOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: owner,
  });
  await updateOrganizationPrivateSessionSettings(client.db, {
    organizationId: grant.accountId,
    actorSubjectId: owner,
    enabled: true,
    expectedVersion: settings.version,
    operationId: crypto.randomUUID(),
  });
  const other = `user:search-other-${crypto.randomUUID()}`;
  const personalId = crypto.randomUUID();
  await shared.admin`insert into workspaces (id, account_id, name) values (${personalId}, ${grant.accountId}, 'Other personal')`;
  await shared.admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${other}, 'active', ${personalId})`;
  await shared.admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions) values (${grant.accountId}, ${grant.workspaceId}, ${other}, 'member', '["sessions:read"]'::jsonb)`;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "private",
    resources: [],
    metadata: {},
    model: "test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: owner },
    createdByContext: {},
  });
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
    values (${grant.accountId}, ${grant.workspaceId}, ${session.id}, 1, 'user.message',
      jsonb_build_object('text', repeat('x', 40000) || 'private-search-token'))`;
  await transitionSessionVisibility(client.db, {
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    actorSubjectId: owner,
    targetVisibility: "user_private",
    expectedAuthorityEpoch: 1,
    operationKey: crypto.randomUUID(),
  });
  const ownerPage = await searchSessionMessagesForSubject(
    client.db,
    grant.workspaceId,
    { query: "private-search-token" },
    { subjectId: owner, personalWorkspaceOwnerException: true },
  );
  expect(ownerPage.matches.map((m) => m.sessionId)).toEqual([session.id]);
  expect(ownerPage.matches[0]!.messageMatchOffset).toBe(40000);
  for (const request of [
    { query: "private-search-token" },
    { query: "private-search-token", sessionId: session.id },
  ]) {
    const denied = await searchSessionMessagesForSubject(client.db, grant.workspaceId, request, {
      subjectId: other,
    });
    expect(denied.matches).toHaveLength(0);
    expect(denied.matchedMessageCount).toBe(0);
    expect(denied.scannedMessages).toBe(0);
  }
  // A foreign workspace cannot disclose even an exact known session UUID.
  expect(
    (await collect({ query: "private-search-token", sessionId: session.id })).matches,
  ).toHaveLength(0);
}, 180_000);

test("aborted requests stop before scanning", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "x" },
      { subjectId },
      { signal: controller.signal },
    ),
  ).rejects.toThrow();
}, 180_000);

test("agent list reach intersects host scope before messages and counts", async () => {
  const own = await makeSession();
  const peer = await makeSession();
  await insert(own.id, 1, "user.message", { text: "agent-reach-token" });
  await insert(peer.id, 1, "user.message", { text: "agent-reach-token" });
  const viewer = {
    callerRootSessionId: own.id,
    agentAccess: "session" as const,
    scopeSubjectId: null,
  };
  const withinTree = await collect(
    { query: "agent-reach-token" },
    {
      subjectId,
      authorizationScope: { kind: "all", agentAccessViewer: viewer },
    },
  );
  expect(withinTree.matches.map((m) => m.sessionId)).toEqual([own.id]);
  const intersected = await collect(
    { query: "agent-reach-token" },
    {
      subjectId,
      authorizationScope: {
        kind: "scoped",
        sessionIds: [peer.id],
        rootSessionIds: [],
        agentAccessViewer: viewer,
      },
    },
  );
  expect(intersected.matches).toHaveLength(0);
  expect(intersected.page.scannedMessages).toBe(0);
}, 180_000);

test("searches read bounded windows and resume exactly across window boundaries", async () => {
  const sessions = await Promise.all([makeSession(), makeSession(), makeSession()]);
  const [first, second, third] = sessions.sort((a, b) => (a.id < b.id ? -1 : 1));
  const authority = {
    subjectId,
    authorizationScope: {
      kind: "scoped" as const,
      sessionIds: sessions.map((s) => s.id),
      rootSessionIds: [],
    },
  };
  // The first session spans more than two windows with hits at both ends; the
  // second has none; the third hits only after its own full window of misses.
  // Plain misses are never index candidates, so the misses that fill windows
  // are prompts that contain the literal but were never claimed by a turn:
  // candidates the reader visits and then excludes.
  const unclaimedPrompts = async (sessionId: string, from: number, to: number) =>
    shared.admin`with prompt as (
        insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
        select ${accountId}, ${workspaceId}, ${sessionId}, n, 'user.message',
          jsonb_build_object('text', 'window-needle never claimed ' || n)
        from generate_series(${from}::int, ${to}::int) n
        returning id, sequence
      )
      insert into session_turns (
        account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
        status, source, position, prompt, model, reasoning_effort, sandbox_backend
      )
      select ${accountId}, ${workspaceId}, ${sessionId}, prompt.id, 'search-fixture-' || prompt.sequence,
        'cancelled', 'user', prompt.sequence, 'window-needle', 'test', 'medium', 'none'
      from prompt`;
  const span = SESSION_MESSAGE_SEARCH_WINDOW * 2 + 17;
  await insert(first!.id, 1, "user.message", { text: "window-needle start" });
  await unclaimedPrompts(first!.id, 2, span);
  await insert(first!.id, span + 1, "agent.message.completed", { text: "end window-needle" });
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
    select ${accountId}, ${workspaceId}, ${second!.id}, n, 'user.message', jsonb_build_object('text', 'unrelated ' || n)
    from generate_series(1, ${SESSION_MESSAGE_SEARCH_WINDOW + 3}::int) n`;
  await unclaimedPrompts(third!.id, 1, SESSION_MESSAGE_SEARCH_WINDOW - 1);
  await insert(third!.id, SESSION_MESSAGE_SEARCH_WINDOW, "user.message", {
    text: "WINDOW-NEEDLE last",
  });
  // Thousands of fresh fixture rows have no planner statistics until
  // autovacuum gets to them. Without statistics the window statements can
  // pick plans that exceed the request's statement timeout, so analyze now
  // instead of depending on autovacuum timing.
  await shared.admin`analyze sessions, session_events, session_turns, session_message_search_texts`;
  // Workspace order: chats by creation (oldest) or activity (newest), here
  // both first, second, third.
  await pinTimes([first!, second!, third!], [10, 20, 30], [10, 20, 30]);
  // Workspace search counts the searchable messages it visited: the
  // never-claimed prompts are left out in the database.
  const total = 3;
  const every = await collect({ query: "window-needle" }, authority);
  expect(every.matches.map((m) => [m.sessionId, m.sequence])).toEqual([
    [first!.id, 1],
    [first!.id, span + 1],
    [third!.id, SESSION_MESSAGE_SEARCH_WINDOW],
  ]);
  expect(every.page.scannedMessages).toBe(total);
  const grouped = await collect({ query: "window-needle", groupBy: "session" }, authority);
  expect(grouped.matches.map((m) => [m.sessionId, m.sequence])).toEqual([
    [first!.id, 1],
    [third!.id, SESSION_MESSAGE_SEARCH_WINDOW],
  ]);
  // Grouped newest first: the most recently active chat first, each with its
  // newest hit.
  const groupedNewest = await collect(
    { query: "window-needle", groupBy: "session", order: "newest" },
    authority,
  );
  expect(groupedNewest.matches.map((m) => [m.sessionId, m.sequence])).toEqual([
    [third!.id, SESSION_MESSAGE_SEARCH_WINDOW],
    [first!.id, span + 1],
  ]);
  // One hit per page still resumes after each window without repeating or
  // skipping a hit, and a grouped session stays skipped past its window.
  const paged = await collect({ query: "window-needle", limit: 1 }, authority);
  expect(paged.matches.map((m) => m.sequence)).toEqual([
    1,
    span + 1,
    SESSION_MESSAGE_SEARCH_WINDOW,
  ]);
  const pagedGroups = await collect(
    { query: "window-needle", groupBy: "session", limit: 1 },
    authority,
  );
  expect(pagedGroups.matches.map((m) => m.sessionId)).toEqual([first!.id, third!.id]);
  // Ungrouped newest first keeps the documented session id order, walking it
  // backwards and visiting every candidate once, with or without a page cut
  // after each hit.
  const newest = await collect({ query: "window-needle", order: "newest" }, authority);
  expect(newest.matches.map((m) => [m.sessionId, m.sequence])).toEqual([
    [third!.id, SESSION_MESSAGE_SEARCH_WINDOW],
    [first!.id, span + 1],
    [first!.id, 1],
  ]);
  expect(newest.page.scannedMessages).toBe(total);
  const pagedNewest = await collect(
    { query: "window-needle", order: "newest", limit: 1 },
    authority,
  );
  expect(pagedNewest.matches.map((m) => m.sequence)).toEqual([
    SESSION_MESSAGE_SEARCH_WINDOW,
    span + 1,
    1,
  ]);
  expect(pagedNewest.page.scannedMessages).toBe(total);
  const inSession = await collect(
    { query: "window-needle", sessionId: first!.id, order: "newest", limit: 1 },
    authority,
  );
  expect(inSession.matches.map((m) => m.sequence)).toEqual([span + 1, 1]);
}, 180_000);

test("workspace grouping skips prolific sessions in both buffered results and continuation", async () => {
  const sessions = await Promise.all([makeSession(), makeSession()]);
  const [first, second] = sessions.sort((a, b) => (a.id < b.id ? -1 : 1));
  const authority = {
    subjectId,
    authorizationScope: {
      kind: "scoped" as const,
      sessionIds: sessions.map((s) => s.id),
      rootSessionIds: [],
    },
  };
  await insert(first!.id, 1, "user.message", {
    text: "group-token ".repeat(1000),
  });
  await insert(second!.id, 1, "agent.message.completed", {
    text: "group-token group-token",
  });
  // Both identities fit one batch: only the first occurrence of each is returned.
  const together = await collect({ query: "group-token", groupBy: "session" }, authority);
  expect(together.matches.map((m) => [m.sessionId, m.sequence, m.messageMatchOffset])).toEqual([
    [first!.id, 1, 0],
    [second!.id, 1, 0],
  ]);
  expect(together.page.matchedMessageCount).toBe(2);
  expect(together.page.matchedOccurrenceCount).toBe(2);
  expect(together.page.scannedMessages).toBe(2);
  // Fill the first session beyond the candidate batch. Continuation must skip
  // the whole session, not scan its 80 remaining messages or 999 occurrences.
  for (let sequence = 2; sequence <= 81; sequence++)
    await insert(first!.id, sequence, "user.message", { text: "group-token" });
  const request = {
    query: "group-token",
    groupBy: "session" as const,
    limit: 1,
  };
  const page = await searchSessionMessagesForSubject(client.db, workspaceId, request, authority);
  expect(page.matches.map((m) => m.sessionId)).toEqual([first!.id]);
  expect(page.hasMore).toBe(true);
  const next = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    // Room for one more: the page also learns the traversal ended.
    { ...request, limit: 2, cursor: page.nextCursor! },
    authority,
  );
  expect(next.matches.map((m) => m.sessionId)).toEqual([second!.id]);
  expect(next.matchedOccurrenceCount).toBe(2);
  expect(next.matchedMessageCount).toBe(2);
  expect(next.scannedMessages).toBe(2);
  expect(next.countIsExact).toBe(true);
  // With a larger/default result limit, the 81 matching messages of the first
  // session do not crowd the second session out of the same request: grouping
  // takes only each session's first hit from the database.
  for (const limit of [undefined, 50]) {
    const grouped = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      {
        query: "group-token",
        groupBy: "session",
        ...(limit === undefined ? {} : { limit }),
      },
      authority,
    );
    expect(grouped.matches.map((m) => m.sessionId)).toEqual([first!.id, second!.id]);
    expect(grouped.matchedOccurrenceCount).toBe(2);
    expect(grouped.scannedMessages).toBe(2);
    expect(grouped.countIsExact).toBe(true);
    expect(grouped.hasMore).toBe(false);
  }
  // Grouping participates in cursor identity in both directions.
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "group-token", cursor: page.nextCursor! },
      authority,
    ),
  ).rejects.toThrow("cursor");
  const ordinary = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "group-token", limit: 1 },
    authority,
  );
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { ...request, cursor: ordinary.nextCursor! },
      authority,
    ),
  ).rejects.toThrow("cursor");
  const unchangedFind = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "group-token", sessionId: first!.id, limit: 50 },
    { subjectId },
  );
  expect(unchangedFind.matches).toHaveLength(50);
  expect(unchangedFind.matches[49]!.messageMatchOffset).toBe(49 * "group-token ".length);
}, 180_000);

test("grouping a prolific session finishes in one request at any message count", async () => {
  for (const messageCount of [33, 66]) {
    const session = await makeSession();
    for (let sequence = 1; sequence <= messageCount; sequence++)
      await insert(session.id, sequence, "user.message", {
        text: "exact-batch-token",
      });
    const authority = {
      subjectId,
      authorizationScope: {
        kind: "scoped" as const,
        sessionIds: [session.id],
        rootSessionIds: [],
      },
    };
    const request = {
      query: "exact-batch-token",
      groupBy: "session" as const,
      limit: 50,
    };
    const first = await searchSessionMessagesForSubject(client.db, workspaceId, request, authority);
    expect(first.matches.map((match) => match.sessionId)).toEqual([session.id]);
    expect(first.hasMore).toBe(false);
    expect(first.nextCursor).toBeNull();
    expect(first.countIsExact).toBe(true);
    // Only the hit is read: the rest of a grouped session is never visited.
    expect(first.scannedMessages).toBe(1);
    expect(first.matchedMessageCount).toBe(1);
    expect(first.matchedOccurrenceCount).toBe(1);
  }
}, 180_000);

test("grouping returns a full batch of sessions per request, and encoded text never hides a later hit", async () => {
  const sessions = await Promise.all(Array.from({ length: 40 }, () => makeSession()));
  sessions.sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const [index, session] of sessions.entries()) {
    // Encoded text that does not contain the literal precedes the real hit.
    await insert(
      session.id,
      1,
      "user.message",
      index === 0 ? toPostgresLosslessJson({ text: "\u0000none" }) : { text: "filler" },
      { codec: index === 0 ? 1 : null },
    );
    for (let sequence = 2; sequence <= 4; sequence++)
      await insert(session.id, sequence, "agent.message.completed", {
        text: `many-session-token ${sequence}`,
        messageId: `m-${sequence}`,
      });
  }
  const authority = {
    subjectId,
    authorizationScope: {
      kind: "scoped" as const,
      sessionIds: sessions.map((s) => s.id),
      rootSessionIds: [],
    },
  };
  // Creation and activity both follow the sorted order.
  const times = sessions.map((_, index) => index);
  await pinTimes(sessions, times, times);
  // Fresh fixture rows have no planner statistics until autovacuum runs;
  // the page-count expectations below need ordinary plans.
  await shared.admin`analyze sessions, session_events, session_event_cursors, session_message_search_texts`;
  // Oldest first meets the encoded message before each first chat's hit.
  const request = {
    query: "MANY-session-token",
    groupBy: "session" as const,
    order: "oldest" as const,
    limit: 50,
  };
  const first = await searchSessionMessagesForSubject(client.db, workspaceId, request, authority);
  // One request carries a full window budget of sessions (the encoded
  // message takes one window), not one session per request.
  expect(first.matches.length).toBeGreaterThanOrEqual(31);
  expect(first.matches.every((m) => m.sequence === 2)).toBe(true);
  expect(first.hasMore).toBe(true);
  const rest = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { ...request, cursor: first.nextCursor! },
    authority,
  );
  expect([...first.matches, ...rest.matches].map((m) => m.sessionId)).toEqual(
    sessions.map((s) => s.id),
  );
  expect(rest.hasMore).toBe(false);
  expect(rest.matchedMessageCount).toBe(40);
  // Filler is never a candidate and a grouped session is left at its hit:
  // 40 hits + 1 encoded.
  expect(rest.scannedMessages).toBe(41);
  // Newest first takes each chat's latest message, most recently active chat
  // first, with the same per-request batch.
  const newest = await collect({ ...request, order: "newest" }, authority);
  expect(newest.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
    [...sessions].reverse().map((s) => [s.id, 4]),
  );
  expect(newest.pages).toBe(2);
}, 180_000);

test("grouped workspace counts still exclude sessions outside authorization scope", async () => {
  const permitted = await makeSession();
  const hidden = await makeSession();
  await insert(permitted.id, 1, "user.message", { text: "group-isolation" });
  await insert(hidden.id, 1, "user.message", {
    text: "group-isolation ".repeat(1000),
  });
  const page = await collect(
    { query: "group-isolation", groupBy: "session" },
    {
      subjectId,
      authorizationScope: {
        kind: "scoped",
        rootSessionIds: [],
        sessionIds: [permitted.id],
      },
    },
  );
  expect(page.matches.map((m) => m.sessionId)).toEqual([permitted.id]);
  expect(page.page.matchedMessageCount).toBe(1);
  expect(page.page.scannedMessages).toBe(1);
}, 180_000);

test("a later text-less completion copy never hides earlier retained text", async () => {
  const session = await makeSession();
  const triggerId = await insert(session.id, 1, "user.message", {
    text: "start",
  });
  const [turn] = await shared.admin`insert into session_turns (
    account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
    status, source, position, prompt, model, reasoning_effort, sandbox_backend
  ) values (${accountId}, ${workspaceId}, ${session.id}, ${triggerId}, 'search-fixture',
    'cancelled', 'user', 1, 'start', 'test', 'medium', 'none') returning id`;
  const turnId = turn!.id as string;
  // A failed/empty retry completion can share the provider message id without
  // retaining any text. It must not suppress the earlier complete copy.
  await insert(
    session.id,
    2,
    "agent.message.completed",
    { text: "kept needle", messageId: "retry-shared-id" },
    { turnId },
  );
  await insert(
    session.id,
    3,
    "agent.message.completed",
    { messageId: "retry-shared-id" },
    { turnId },
  );
  await insert(
    session.id,
    4,
    "agent.message.completed",
    { text: null, messageId: "retry-shared-id" },
    { turnId },
  );
  await insert(
    session.id,
    5,
    "agent.message.completed",
    { text: 42, messageId: "retry-shared-id" },
    { turnId },
  );
  const result = await collect({ query: "kept needle", sessionId: session.id });
  expect(result.matches.map((m) => m.sequence)).toEqual([2]);
}, 180_000);

test("cursor binding canonicalizes authorization scope id order", async () => {
  const first = await makeSession();
  const second = await makeSession();
  await insert(first.id, 1, "user.message", { text: "order-canonical-token" });
  await insert(second.id, 1, "user.message", { text: "order-canonical-token" });
  const ids = [first.id, second.id].sort();
  const ascending = {
    kind: "scoped" as const,
    sessionIds: ids,
    rootSessionIds: ids,
  };
  const descending = {
    kind: "scoped" as const,
    sessionIds: [...ids].reverse().concat(ids[0]!),
    rootSessionIds: [...ids].reverse().concat(ids[0]!),
  };
  const page = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "order-canonical-token", limit: 1 },
    { subjectId, authorizationScope: ascending },
  );
  expect(page.matches).toHaveLength(1);
  expect(page.nextCursor).not.toBeNull();
  // Same semantic scope, different id order across pages: still one traversal
  // (a larger page lets it reach the end).
  const next = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "order-canonical-token", limit: 2, cursor: page.nextCursor! },
    { subjectId, authorizationScope: descending },
  );
  expect(next.matches).toHaveLength(1);
  expect(next.countIsExact).toBe(true);
  expect(next.matchedOccurrenceCount).toBe(2);
  // A genuinely narrower scope is still a changed scope.
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "order-canonical-token", limit: 1, cursor: page.nextCursor! },
      {
        subjectId,
        authorizationScope: {
          kind: "scoped",
          sessionIds: [first.id],
          rootSessionIds: [],
        },
      },
    ),
  ).rejects.toThrow("cursor");
}, 180_000);

test("Slack-private sessions stay owner-only in message search", async () => {
  const slackOwner = `user:slack-owner-${crypto.randomUUID()}`;
  const slackPeer = `user:slack-peer-${crypto.randomUUID()}`;
  for (const member of [slackOwner, slackPeer])
    await grantWorkspaceAccess(client.db, {
      accountId,
      workspaceId,
      subjectId: member,
      permissions: ["sessions:read"],
    });
  const session = await makeSession();
  await insert(session.id, 1, "user.message", {
    text: "slack-private-search-token",
  });
  const [connection] = await shared.admin`insert into connections (
    account_id, workspace_id, origin_workspace_id, provider_domain, kind,
    credential_encrypted, status
  ) values (${accountId}, ${workspaceId}, ${workspaceId}, 'slack.test', 'oauth2',
    'ciphertext-never-read-by-search-test', 'active') returning id`;
  await shared.admin`insert into slack_interactions (
    account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
    slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
    visibility, session_reservation_id, session_id
  ) values (
    ${accountId}, ${workspaceId}, ${connection!.id}, 'TSEARCH', 'CSEARCH',
    '1700000000.0099', ${`route-${crypto.randomUUID()}`}, ${`Ev-${crypto.randomUUID()}`},
    ${slackOwner}, 'private', ${session.id}, ${session.id}
  )`;
  const ownerResult = await collect(
    { query: "slack-private-search-token", sessionId: session.id },
    { subjectId: slackOwner },
  );
  expect(ownerResult.matches.map((m) => m.sessionId)).toEqual([session.id]);
  const peerResult = await collect(
    { query: "slack-private-search-token" },
    { subjectId: slackPeer },
  );
  expect(peerResult.matches).toHaveLength(0);
  expect(peerResult.page.matchedMessageCount).toBe(0);
  expect(peerResult.page.matchedOccurrenceCount).toBe(0);
  // Other shared messages in this workspace can still be scanned. Narrowing
  // to the known private session proves it contributes no scans or counts.
  const narrowed = await collect(
    { query: "slack-private-search-token", sessionId: session.id },
    { subjectId: slackPeer },
  );
  expect(narrowed.matches).toHaveLength(0);
  expect(narrowed.page.scannedMessages).toBe(0);
  expect(narrowed.page.matchedMessageCount).toBe(0);
  expect(narrowed.page.matchedOccurrenceCount).toBe(0);
}, 180_000);

test("cross-account workspaces are fenced before any message is scanned", async () => {
  const foreignSubject = `user:foreign-${crypto.randomUUID()}`;
  const foreign = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Foreign",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Foreign",
    subjectId: foreignSubject,
  });
  const foreignGrant = foreign.workspaceGrants[0]!;
  const foreignSession = await createSession(client.db, {
    accountId: foreignGrant.accountId,
    workspaceId: foreignGrant.workspaceId,
    initialMessage: "foreign",
    resources: [],
    metadata: {},
    model: "test",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
    values (${foreignGrant.accountId}, ${foreignGrant.workspaceId}, ${foreignSession.id}, 1, 'user.message', '{"text":"cross-tenant-search-token"}'::jsonb)`;
  // The same token exists in our workspace: a correct search returns only ours.
  const ownSession = await makeSession();
  await insert(ownSession.id, 1, "user.message", {
    text: "cross-tenant-search-token",
  });
  const ours = await collect({ query: "cross-tenant-search-token" });
  expect(ours.matches.map((m) => m.sessionId)).toEqual([ownSession.id]);
  // Our member has no authority in the foreign workspace at all.
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      foreignGrant.workspaceId,
      { query: "cross-tenant-search-token" },
      { subjectId },
    ),
  ).rejects.toBeInstanceOf(SessionListAccessError);
  // The foreign subject sees only its own workspace's copy.
  const theirs = await searchSessionMessagesForSubject(
    client.db,
    foreignGrant.workspaceId,
    { query: "cross-tenant-search-token" },
    { subjectId: foreignSubject },
  );
  expect(theirs.matches.map((m) => m.sessionId)).toEqual([foreignSession.id]);
}, 180_000);

const scopedTo = (sessions: Array<{ id: string }>) => ({
  subjectId,
  authorizationScope: {
    kind: "scoped" as const,
    sessionIds: sessions.map((s) => s.id).sort(),
    rootSessionIds: [] as string[],
  },
});
/** Pins each session's recency (activity) and creation time. */
async function pinTimes(sessions: Array<{ id: string }>, activity: number[], created: number[]) {
  const base = Date.parse("2026-01-01T00:00:00.000Z");
  for (const [index, session] of sessions.entries()) {
    await shared.admin`update session_event_cursors
      set activity_at = ${new Date(base + activity[index]! * 60_000).toISOString()}::timestamptz
      where session_id = ${session.id}`;
    await shared.admin`update sessions
      set created_at = ${new Date(base + created[index]! * 60_000).toISOString()}::timestamptz
      where id = ${session.id}`;
  }
}

test("the workspace picker returns the most recently active matching chats first", async () => {
  const sessions = await Promise.all(Array.from({ length: 5 }, () => makeSession()));
  for (const [index, session] of sessions.entries()) {
    if (index === 4) {
      await insert(session.id, 1, "user.message", { text: "nothing to see" });
      continue;
    }
    await insert(session.id, 1, "user.message", { text: "first recent-chat-token" });
    await insert(session.id, 2, "agent.message.completed", { text: "unrelated", messageId: "a" });
    await insert(session.id, 3, "agent.message.completed", {
      text: "latest recent-chat-token",
      messageId: "b",
    });
  }
  // Activity: 2 newest, then 0, 4 (no match), 3, 1. Oldest first keeps the
  // documented session id order, whatever the creation times.
  await pinTimes(sessions, [40, 10, 50, 20, 30], [40, 20, 50, 10, 30]);
  const byActivity = [2, 0, 3, 1].map((index) => sessions[index]!.id);
  const byId = [0, 1, 2, 3].map((index) => sessions[index]!.id).sort();
  const authority = scopedTo(sessions);
  // ⌘K asks for groupBy with order newest (old main rejected it with 400).
  // "recent-chat-token" is rare (ranked from the index); "ch" has no trigram
  // and walks chats in chunks. Both give the same exact order.
  for (const query of ["recent-chat-token", "ch"]) {
    const request = { query, groupBy: "session" as const, order: "newest" as const };
    const first = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { ...request, limit: 2 },
      authority,
    );
    expect(first.matches.map((m) => m.sessionId)).toEqual(byActivity.slice(0, 2));
    expect(first.matches.map((m) => m.sequence)).toEqual([3, 3]);
    expect(first.hasMore).toBe(true);
    const all = await collect(request, authority);
    expect(all.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      byActivity.map((id) => [id, 3]),
    );
    const paged = await collect({ ...request, limit: 1 }, authority);
    expect(paged.matches.map((m) => m.sessionId)).toEqual(byActivity);
    // Without an order, grouping keeps its documented default: oldest first,
    // session id order.
    const defaultGroups = await collect({ query, groupBy: "session" }, authority);
    expect(defaultGroups.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      byId.map((id) => [id, 1]),
    );
  }
  for (const query of ["recent-chat-token", "ch"]) {
    const oldestGroups = await collect({ query, groupBy: "session", order: "oldest" }, authority);
    expect(oldestGroups.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      byId.map((id) => [id, 1]),
    );
    // Ungrouped newest keeps its documented order from main: session id
    // descending, each chat's messages newest first.
    const newest = await collect({ query, order: "newest", limit: 3 }, authority);
    expect(newest.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      [...byId].reverse().flatMap((id) => [
        [id, 3],
        [id, 1],
      ]),
    );
    // With recentSessions it follows recency.
    const recentMessages = await collect(
      { query, order: "newest", recentSessions: 500, limit: 3 },
      authority,
    );
    expect(recentMessages.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      byActivity.flatMap((id) => [
        [id, 3],
        [id, 1],
      ]),
    );
    const oldest = await collect({ query, limit: 3 }, authority);
    expect(oldest.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      byId.flatMap((id) => [
        [id, 1],
        [id, 3],
      ]),
    );
  }
  // Activity deliberately opposite to session id order: the lowest id is the
  // most recently active. An existing `{order: "newest", limit: 1}` caller
  // still gets the highest session id first.
  const rank = sessions.map((s) => byId.indexOf(s.id));
  await pinTimes(
    sessions,
    rank.map((r) => (r < 0 ? 1 : 100 - r * 10)),
    [40, 20, 50, 10, 30],
  );
  for (const query of ["recent-chat-token", "ch"]) {
    const legacy = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query, order: "newest", limit: 1 },
      authority,
    );
    expect(legacy.matches.map((m) => m.sessionId)).toEqual([byId.at(-1)!]);
    const grouped = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query, groupBy: "session", order: "newest", limit: 1 },
      authority,
    );
    expect(grouped.matches.map((m) => m.sessionId)).toEqual([byId[0]!]);
  }
}, 180_000);

test("common literals walk chats in bounded chunks and still reach every match exactly", async () => {
  const [recent, big, old] = await Promise.all([makeSession(), makeSession(), makeSession()]);
  // More candidates than one exact ranking reads, in a chat longer than one
  // chunk's span, so the walk splits it across statements.
  const bigCount = 4_500;
  await shared.admin`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
    select ${accountId}, ${workspaceId}, ${big!.id}, n, 'user.message',
      jsonb_build_object('text', case when n % 3 = 0 then 'filler ' || n else 'dense-token ' || n end)
    from generate_series(1, ${bigCount}::int) n`;
  await insert(recent!.id, 1, "user.message", { text: "dense-token a" });
  await insert(recent!.id, 2, "user.message", { text: "dense-token b" });
  // Encoded text that does not contain the literal is a candidate the walk
  // must step past without losing the chat's real hit.
  await insert(old!.id, 1, "user.message", { text: "dense-token old" });
  await insert(old!.id, 2, "user.message", toPostgresLosslessJson({ text: "\u0000none" }), {
    codec: 1,
  });
  await pinTimes([recent!, big!, old!], [30, 20, 10], [30, 20, 10]);
  await shared.admin`analyze sessions, session_events, session_event_cursors, session_message_search_texts`;
  const authority = scopedTo([recent!, big!, old!]);
  const bigHits = Array.from({ length: bigCount }, (_, i) => i + 1).filter((n) => n % 3 !== 0);
  const newest = await collect(
    { query: "dense-token", order: "newest", recentSessions: 500, limit: 50 },
    authority,
  );
  expect(newest.matches.map((m) => [m.sessionId, m.sequence])).toEqual([
    [recent!.id, 2],
    [recent!.id, 1],
    ...[...bigHits].reverse().map((n) => [big!.id, n]),
    [old!.id, 1],
  ]);
  expect(newest.page.scannedMessages).toBe(2 + bigHits.length + 2);
  // Oldest first keeps the documented session id order.
  const oldestHits = new Map<string, number[]>([
    [old!.id, [1]],
    [big!.id, bigHits],
    [recent!.id, [1, 2]],
  ]);
  const byId = [old!.id, big!.id, recent!.id].sort();
  const oldest = await collect({ query: "dense-token", limit: 50 }, authority);
  expect(oldest.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
    byId.flatMap((id) => oldestHits.get(id)!.map((n) => [id, n])),
  );
  for (const order of ["newest", "oldest"] as const) {
    const grouped = await collect({ query: "dense-token", groupBy: "session", order }, authority);
    expect(grouped.matches.map((m) => [m.sessionId, m.sequence])).toEqual(
      order === "newest"
        ? [
            [recent!.id, 2],
            [big!.id, bigHits.at(-1)!],
            [old!.id, 1],
          ]
        : byId.map((id) => [id, 1]),
    );
    expect(grouped.pages).toBe(1);
  }
  // Without three consecutive letters or digits the literal has no usable
  // trigram: the same walk, the same result.
  const short = await collect({ query: "e-t", groupBy: "session", order: "newest" }, authority);
  expect(short.matches.map((m) => m.sessionId)).toEqual([recent!.id, big!.id, old!.id]);
}, 300_000);

test("workspace cursors from before the recency order still finish in session id order", async () => {
  const sessions = await Promise.all([makeSession(), makeSession(), makeSession()]);
  for (const session of sessions)
    await insert(session.id, 1, "user.message", { text: "legacy-cursor-token" });
  const authority = scopedTo(sessions);
  const binding = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        workspaceId,
        [subjectId, authority.authorizationScope],
        "legacy-cursor-token",
        null,
        "active",
      ]),
    )
    .digest("hex");
  // A v1 cursor positioned before every session id: what an older server
  // returned for a traversal that has not yet passed any session.
  const legacy = Buffer.from(
    JSON.stringify({
      version: 1,
      binding,
      position: {
        sessionId: "00000000-0000-4000-8000-000000000000",
        sequence: 1,
        offset: 0,
        utf16Offset: 0,
        minimumMatchOffset: 0,
        matched: false,
        done: true,
      },
      scanned: 0,
      matched: 0,
      occurrences: 0,
    }),
  ).toString("base64url");
  const ids: string[] = [];
  let cursor: string | undefined = legacy;
  while (cursor) {
    const page = await searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "legacy-cursor-token", limit: 1, cursor },
      authority,
    );
    ids.push(...page.matches.map((m) => m.sessionId));
    if (page.nextCursor)
      expect(JSON.parse(Buffer.from(page.nextCursor, "base64url").toString()).version).toBe(1);
    cursor = page.nextCursor ?? undefined;
  }
  expect(ids).toEqual(sessions.map((s) => s.id).sort());
  // A v1 newest-first cursor above every session id continues on its own;
  // adding recentSessions, which older servers never had, makes it a
  // different search.
  const newestBinding = new Bun.CryptoHasher("sha256")
    .update(
      JSON.stringify([
        workspaceId,
        [subjectId, authority.authorizationScope],
        "legacy-cursor-token",
        null,
        "active",
        { order: "newest" },
      ]),
    )
    .digest("hex");
  const legacyNewest = Buffer.from(
    JSON.stringify({
      version: 1,
      binding: newestBinding,
      position: {
        sessionId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
        sequence: 1,
        offset: 0,
        utf16Offset: 0,
        minimumMatchOffset: 0,
        matched: false,
        done: true,
      },
      scanned: 0,
      matched: 0,
      occurrences: 0,
    }),
  ).toString("base64url");
  const newestRequest = { query: "legacy-cursor-token", order: "newest" as const, limit: 1 };
  const continued = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { ...newestRequest, cursor: legacyNewest },
    authority,
  );
  expect(continued.matches.map((m) => m.sessionId)).toEqual([
    sessions
      .map((s) => s.id)
      .sort()
      .at(-1)!,
  ]);
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { ...newestRequest, recentSessions: 500, cursor: legacyNewest },
      authority,
    ),
  ).rejects.toThrow("cursor");
  // A recency cursor is bound to its order and grouping.
  const grouped = await searchSessionMessagesForSubject(
    client.db,
    workspaceId,
    { query: "legacy-cursor-token", groupBy: "session", order: "newest", limit: 1 },
    authority,
  );
  for (const changed of [{ groupBy: "session" as const }, { order: "newest" as const }, {}])
    await expect(
      searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        { query: "legacy-cursor-token", limit: 1, ...changed, cursor: grouped.nextCursor! },
        authority,
      ),
    ).rejects.toThrow("cursor");
}, 180_000);

const decodeCursor = (cursor: string) =>
  JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown> & {
    position: Record<string, unknown> | null;
  };
const encodeCursor = (cursor: unknown) => Buffer.from(JSON.stringify(cursor)).toString("base64url");

test("recentSessions searches only the most recently active sessions", async () => {
  const sessions = await Promise.all(Array.from({ length: 6 }, () => makeSession()));
  for (const [index, session] of sessions.entries())
    await insert(session.id, 1, "user.message", {
      text: index === 1 ? "nothing here" : "recent-only-token",
    });
  // Newest first: 0, 1 (no match), 2, 3, 4, 5.
  await pinTimes(sessions, [60, 50, 40, 30, 20, 10], [1, 2, 3, 4, 5, 6]);
  const authority = scopedTo(sessions);
  const ids = (indexes: number[]) => indexes.map((index) => sessions[index]!.id);
  let sequence = 1;
  // "recent-only-token" is ranked from the index; "y-t" has no trigram and
  // walks chats.
  for (const query of ["recent-only-token", "y-t"])
    for (const groupBy of ["session", undefined] as const) {
      const request = {
        query,
        order: "newest" as const,
        recentSessions: 4,
        ...(groupBy ? { groupBy } : {}),
      };
      const all = await collect(request, authority);
      expect(all.matches.map((m) => m.sessionId)).toEqual(ids([0, 2, 3]));
      const paged = await collect({ ...request, limit: 1 }, authority);
      expect(paged.matches.map((m) => m.sessionId)).toEqual(ids([0, 2, 3]));
      // A recent session not yet reached and one outside the set both become
      // active after the first page: the first is still reached, and the
      // second, now among the most recent, is searched too.
      const first = await searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        { ...request, limit: 1 },
        authority,
      );
      expect(first.matches.map((m) => m.sessionId)).toEqual(ids([0]));
      sequence++;
      for (const index of [3, 5])
        await insert(sessions[index]!.id, sequence, "user.message", { text: "unrelated" });
      const seen = first.matches.map((m) => m.sessionId);
      let last = first;
      for (let cursor = first.nextCursor; cursor;) {
        const page = await searchSessionMessagesForSubject(
          client.db,
          workspaceId,
          { ...request, limit: 1, cursor },
          authority,
        );
        seen.push(...page.matches.map((m) => m.sessionId));
        cursor = page.nextCursor;
        last = page;
      }
      // Main pass (2), then the changed chats in session id order.
      expect(seen.slice(0, 2)).toEqual(ids([0, 2]));
      expect(new Set(seen.slice(2))).toEqual(new Set(ids([3, 5])));
      expect(seen).toHaveLength(4);
      expect(last.countIsExact).toBe(false);
      await pinTimes(sessions, [60, 50, 40, 30, 20, 10], [1, 2, 3, 4, 5, 6]);
      // Fewer sessions than asked for: all of them.
      const wide = await collect({ ...request, recentSessions: 500 }, authority);
      expect(wide.matches.map((m) => m.sessionId)).toEqual(ids([0, 2, 3, 4, 5]));
    }
  await expect(
    searchSessionMessagesForSubject(
      client.db,
      workspaceId,
      { query: "recent-only-token", recentSessions: 4 },
      authority,
    ),
  ).rejects.toThrow("recentSessions");
}, 180_000);

test("a chat that becomes active while a newest-first search pages is still reached", async () => {
  const sessions = await Promise.all(Array.from({ length: 4 }, () => makeSession()));
  for (const session of sessions)
    await insert(session.id, 1, "user.message", { text: "moving-chat-token" });
  await pinTimes(sessions, [40, 30, 20, 10], [1, 2, 3, 4]);
  const authority = scopedTo(sessions);
  // Each chat's events continue its own sequence.
  const lastSequence = new Map(sessions.map((s) => [s.id, 1]));
  // "moving-chat-token" is ranked from the index; "g-c" has no trigram and
  // walks chats.
  for (const query of ["moving-chat-token", "g-c"]) {
    for (const groupBy of ["session", undefined] as const) {
      const request = {
        query,
        order: "newest" as const,
        limit: 1,
        ...(groupBy ? { groupBy } : {}),
      };
      const first = await searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        request,
        authority,
      );
      const returned = first.matches[0]!.sessionId;
      if (groupBy) expect(returned).toBe(sessions[0]!.id);
      // The last chat, not yet reached, becomes the most recently active, and
      // so does the chat the first page returned.
      const moved = groupBy ? sessions[3]! : sessions.find((s) => s.id !== returned)!;
      for (const id of new Set([moved.id, returned])) {
        const sequence = lastSequence.get(id)! + 1;
        lastSequence.set(id, sequence);
        await insert(id, sequence, "user.message", { text: "unrelated new message" });
      }
      const seen = first.matches.map((m) => m.sessionId);
      let cursor = first.nextCursor;
      let page = first;
      while (cursor) {
        page = await searchSessionMessagesForSubject(
          client.db,
          workspaceId,
          { ...request, cursor },
          authority,
        );
        seen.push(...page.matches.map((m) => m.sessionId));
        cursor = page.nextCursor;
      }
      expect(new Set(seen)).toEqual(new Set(sessions.map((s) => s.id)));
      if (groupBy) {
        // Activity order, then the changed chats: the returned one again.
        expect(seen.slice(0, 3)).toEqual(sessions.slice(0, 3).map((s) => s.id));
        expect(seen.filter((id) => id === returned)).toHaveLength(2);
        expect(page.matchedMessageCount).toBe(5);
        expect(page.countIsExact).toBe(false);
      } else {
        // Ungrouped newest keeps session id order: each occurrence once, and
        // the exact count holds.
        expect(seen).toEqual(
          sessions
            .map((s) => s.id)
            .sort()
            .reverse(),
        );
        expect(page.matchedOccurrenceCount).toBe(4);
        expect(page.countIsExact).toBe(true);
      }
      await pinTimes(sessions, [40, 30, 20, 10], [1, 2, 3, 4]);
    }
  }
}, 180_000);

test("tampered recency cursors are rejected as invalid cursors", async () => {
  const sessions = await Promise.all([makeSession(), makeSession()]);
  for (const session of sessions)
    await insert(session.id, 1, "user.message", { text: "tampered-cursor-token" });
  await pinTimes(sessions, [20, 10], [1, 2]);
  const authority = scopedTo(sessions);
  const request = {
    query: "tampered-cursor-token",
    groupBy: "session" as const,
    order: "newest" as const,
    limit: 1,
  };
  const first = await searchSessionMessagesForSubject(client.db, workspaceId, request, authority);
  const cursor = decodeCursor(first.nextCursor!);
  expect(cursor.position!.key).toMatch(/^2026-01-01T00:[12]0:00\.000000Z$/);
  for (const tampered of [
    { ...cursor, position: { ...cursor.position, key: "2026-99-01T00:00:00.000000Z" } },
    { ...cursor, position: { ...cursor.position, key: "2026-02-30T00:00:00.000000Z" } },
    { ...cursor, position: { ...cursor.position, key: "0000-06-01T00:00:00.000000Z" } },
    { ...cursor, since: "9:3:" },
    { ...cursor, since: null },
    { ...cursor, window: "0" },
    { ...cursor, phase: "changed" },
    { ...cursor, revisited: true },
  ])
    await expect(
      searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        { ...request, cursor: encodeCursor(tampered) },
        authority,
      ),
    ).rejects.toBeInstanceOf(SessionMessageSearchCursorError);
}, 180_000);

test("chat windows bound each statement by key range and stay exact across window boundaries", async () => {
  // Visible chats spread over months, with many chats the searcher cannot
  // see (outside its scope) in between: windows that hold no visible chat
  // still advance.
  const visible = await Promise.all(Array.from({ length: 6 }, () => makeSession()));
  const hidden = await Promise.all(Array.from({ length: 30 }, () => makeSession()));
  for (const session of [...visible, ...hidden])
    await insert(session.id, 1, "user.message", { text: "window-bound-token" });
  const day = 24 * 60;
  await pinTimes(
    [...visible, ...hidden],
    [
      ...visible.map((_, i) => 300 * day - i * 40 * day),
      ...hidden.map((_, i) => 300 * day - i * 9 * day - 7),
    ],
    [...visible, ...hidden].map((_, i) => i),
  );
  const authority = scopedTo(visible);
  const byActivity = visible.map((s) => s.id);
  const byId = [...byActivity].sort();
  for (const query of ["window-bound-token", "w-b"])
    for (const order of ["newest", "oldest"] as const) {
      const request = { query, groupBy: "session" as const, order, limit: 1 };
      const first = await searchSessionMessagesForSubject(
        client.db,
        workspaceId,
        request,
        authority,
      );
      const ids = first.matches.map((m) => m.sessionId);
      // Small windows: one minute of activity, or 2^-20 of the session ids,
      // growing at most fourfold per statement.
      let cursor: string | null = encodeCursor({
        ...decodeCursor(first.nextCursor!),
        window: order === "newest" ? String(60_000_000) : (1n << 108n).toString(),
      });
      let pages = 1;
      while (cursor) {
        const page = await searchSessionMessagesForSubject(
          client.db,
          workspaceId,
          { ...request, cursor },
          authority,
        );
        ids.push(...page.matches.map((m) => m.sessionId));
        cursor = page.nextCursor;
        if (!cursor) expect(page.countIsExact).toBe(true);
        expect(++pages).toBeLessThan(100);
      }
      expect(ids).toEqual(order === "newest" ? byActivity : byId);
    }
}, 180_000);

test("the changed-chats pass reads bounded session id windows and stays exact", async () => {
  // A cursor resumed long after its first page can find most of the
  // workspace changed: the pass over those chats reads session id windows
  // like the main pass, instead of one statement over the whole changed set.
  const visible = await Promise.all(Array.from({ length: 6 }, () => makeSession()));
  const hidden = await Promise.all(Array.from({ length: 30 }, () => makeSession()));
  const all = [...visible, ...hidden];
  for (const session of all)
    await insert(session.id, 1, "user.message", { text: "changed-window-token" });
  await pinTimes(
    all,
    all.map((_, i) => 1_000 - i),
    all.map((_, i) => i),
  );
  const authority = scopedTo(visible);
  const request = {
    query: "changed-window-token",
    groupBy: "session" as const,
    order: "newest" as const,
    limit: 1,
  };
  const changedReads: string[] = [];
  const wire = postgres(shared.appUrl, {
    max: 1,
    debug: (_connection, query) => {
      if (query.includes("pg_visible_in_snapshot")) changedReads.push(query);
    },
  });
  const observed = drizzle(wire, { schema });
  try {
    const first = await searchSessionMessagesForSubject(observed, workspaceId, request, authority);
    const ids = first.matches.map((m) => m.sessionId);
    // Every chat changes after the first page.
    await shared.admin`update session_event_cursors set activity_xid = pg_current_xact_id()
      where session_id = any(${all.map((s) => s.id)}::uuid[])`;
    let cursor = first.nextCursor;
    let forced = false;
    let pages = 1;
    let last = first;
    while (cursor) {
      const decoded = decodeCursor(cursor);
      if (decoded.phase === "changed" && !forced) {
        // Small windows: 2^-20 of the session ids, growing at most fourfold
        // per statement.
        cursor = encodeCursor({ ...decoded, window: (1n << 108n).toString() });
        forced = true;
        changedReads.length = 0;
      }
      last = await searchSessionMessagesForSubject(
        observed,
        workspaceId,
        { ...request, cursor },
        authority,
      );
      ids.push(...last.matches.map((m) => m.sessionId));
      cursor = last.nextCursor;
      expect(++pages).toBeLessThan(200);
    }
    expect(forced).toBe(true);
    const bounded = changedReads.filter((query) =>
      query.includes('"session_event_cursors"."session_id" >= '),
    );
    expect(bounded.length).toBeGreaterThanOrEqual(3);
    // The main pass in activity order, then every changed chat again in
    // session id order, descending.
    expect(ids).toEqual([
      ...visible.map((s) => s.id),
      ...visible
        .map((s) => s.id)
        .sort()
        .reverse(),
    ]);
    expect(last.countIsExact).toBe(false);
  } finally {
    await wire.end();
  }
}, 180_000);
