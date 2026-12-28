/**
 * Migration 1359: unreferenced session content blobs are collected. A
 * replaced model-request snapshot leaves the body chunks only it named; the
 * collector deletes exactly those, never a blob a snapshot or tool catalog
 * still names, never a recent one, never while a writer or reader holds the
 * session's content lock, and never in an archiving or other workspace's
 * session.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import type { ModelContextSnapshot } from "@opengeni/contracts";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  collectSessionContentGarbage,
  collectSessionContentGarbagePass,
  createDb,
  createSession,
  getAttemptToolCatalog,
  getLatestSessionModelContext,
  initializeSessionStartAtomically,
  listSessionContentGarbageCandidates,
  lockSessionContentShared,
  persistAttemptToolCatalog,
  persistModelContextSnapshot,
  withRlsContext,
} from "../src";
import { rawRows } from "../src/database";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-content-garbage");
  if (!shared) {
    if (requireRealDatabase) throw new Error("session content garbage PostgreSQL is unavailable");
    console.warn("[session-content-garbage] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

type Scope = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `garbage-account-${suffix}`,
    accountName: "Session content garbage test",
    workspaceExternalSource: "test",
    workspaceExternalId: `garbage-workspace-${suffix}`,
    workspaceName: "Session content garbage test",
    subjectId: `garbage-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

function snapshotFixture(requestIndex: number, body: string): ModelContextSnapshot {
  return {
    version: 1,
    capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, requestIndex)).toISOString(),
    source: "model_request",
    requestIndex,
    instructions: "You are a careful assistant. ".repeat(200),
    providerRequest: {
      provider: "openai",
      body,
      parts: [{ key: "input", estimatedTokens: 10, utf8Bytes: body.length }],
    },
    layers: [
      {
        id: "persona_and_core",
        title: "Core",
        content: "Core instructions. ".repeat(100),
        utf8Bytes: 1_900,
        estimatedTokens: 400,
      },
    ],
    tools: [],
    skills: [],
    tokens: { instructions: 400, tools: 0, prefix: 400 },
  };
}

/** A request body whose items change from `from` on, like a rewritten history. */
function conversation(items: number, from: number, tag: string): string {
  let text = "";
  for (let index = 0; index < items; index += 1) {
    const label = index >= from ? `${tag}-${index}` : `turn-${index}`;
    text += `{"type":"message","role":"user","content":"${label} ${"x".repeat(index % 53)}"},`;
  }
  return `{"input":[${text}]}`;
}

async function persistCatalog(scope: Scope) {
  const catalog = createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt: new Date("2026-10-08T12:00:00.000Z"),
    definitions: ["search", "fetch"].map((toolName) => ({
      identity: { serverId: "docs", toolName },
      modelName: `docs__${toolName}`,
      description: `Run ${toolName} `.repeat(50),
      inputSchema: { type: "object", additionalProperties: true },
      source: "docs" as const,
      approval: "none" as const,
      execute: async () => ({ content: [] }),
    })),
  }).catalog;
  await persistAttemptToolCatalog(client.db, catalog);
  return catalog;
}

/** A catalog of `count` tools, large enough that its entry list is stored out of line. */
async function persistLargeCatalog(scope: Scope, attemptId: string, tag: string, count = 300) {
  const catalog = createAttemptToolEnvironment({
    scope: { ...scope, attemptId },
    generation: 1,
    createdAt: new Date("2026-10-08T12:00:00.000Z"),
    definitions: Array.from({ length: count }, (_, index) => ({
      identity: { serverId: "docs", toolName: `${tag}_${index}` },
      modelName: `docs__${tag}_${index}`,
      description: `Run ${tag} ${index}`,
      inputSchema: { type: "object", additionalProperties: true },
      source: "docs" as const,
      approval: "none" as const,
      execute: async () => ({ content: [] }),
    })),
  }).catalog;
  await persistAttemptToolCatalog(client.db, catalog);
  return catalog;
}

/** Closed copies of the scope's attempt in the same turn, as a long session accumulates. */
async function copyAttempts(scope: Scope, count: number): Promise<string[]> {
  return await shared!.admin.begin(async (tx) => {
    // The copies are fixtures: skip the attempt lifecycle triggers.
    await tx`set local session_replication_role = replica`;
    const rows = await tx<{ id: string }[]>`
      insert into session_turn_attempts
      select (jsonb_populate_record(null::session_turn_attempts, to_jsonb(attempt)
        || jsonb_build_object('id', gen_random_uuid(), 'state', 'closed',
          'outcome', 'superseded', 'closed_at', now(),
          'temporal_activity_id', attempt.temporal_activity_id || '-copy-' || copy))).*
      from session_turn_attempts attempt, generate_series(1, ${count}) copy
      where attempt.id = ${scope.attemptId}
      returning id`;
    return rows.map((row) => row.id);
  });
}

/**
 * The collector's candidates for the session, and how many blocks of the tool
 * catalogs' TOAST table it read to find them (its entry lists are stored there).
 */
async function candidatesAndCatalogReads(scope: Scope, before: Date) {
  return await shared!.admin.begin(
    async (tx) => await candidatesAndCatalogReadsIn(tx, scope, before),
  );
}

async function candidatesAndCatalogReadsIn(
  tx: postgres.TransactionSql,
  scope: Scope,
  before: Date,
) {
  const blocks = async () =>
    Number(
      (
        await tx<{ blocks: string }[]>`
          select pg_stat_get_xact_blocks_fetched(reltoastrelid)::text as blocks
          from pg_class where oid = 'session_attempt_tool_catalogs'::regclass`
      )[0]!.blocks,
    );
  const start = await blocks();
  const [row] = await tx<{ candidates: string[] }[]>`
    select candidates from opengeni_private.session_content_garbage_since_v2(
      ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, ${before.toISOString()}::timestamptz, 10000,
      null, null, null)`;
  return { candidates: [...row!.candidates].sort(), blocks: (await blocks()) - start };
}

/**
 * Step one of a pass, as the collector runs it without the content lock: the
 * candidates, the row each was read from, and the rows of the session's
 * snapshots and catalogs it read (migration 2134).
 */
type Chosen = { candidates: string[]; rows: string; snapshotRows: string; catalogRows: string };

async function choose(db: postgres.Sql | postgres.TransactionSql, scope: Scope): Promise<Chosen> {
  const [row] = await db<Chosen[]>`
    select candidates, candidate_rows::text as rows, snapshot_rows::text as "snapshotRows",
      catalog_rows::text as "catalogRows"
    from opengeni_private.session_content_garbage_since_v2(
      ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid,
      now() - interval '10 minutes', 10000, null, null, null)`;
  return row!;
}

/** Step two, which the collector runs under the content lock. */
async function deleteChosen(
  db: postgres.Sql | postgres.TransactionSql,
  scope: Scope,
  chosen: Chosen,
): Promise<number> {
  const [row] = await db<{ deleted: number }[]>`
    select opengeni_private.delete_session_content_garbage_v3(
      ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, now() - interval '10 minutes',
      ${db.array(chosen.candidates)}::text[], ${chosen.rows}::text::tid[],
      ${chosen.snapshotRows}::text::text[], ${chosen.catalogRows}::text::text[]) as deleted`;
  return row!.deleted;
}

async function blobDigests(scope: Scope): Promise<string[]> {
  const rows = await shared!.admin<{ digest: string }[]>`
    select digest from session_content_blobs
    where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
    order by digest`;
  return rows.map((row) => row.digest);
}

/** The digests the session's stored rows name, read independently of the collector. */
async function referencedDigests(scope: Scope): Promise<string[]> {
  const rows = await shared!.admin<{ refs: unknown }[]>`
    select content_refs as refs from session_attempt_model_context_snapshots
    where session_id = ${scope.sessionId} and content_refs is not null
    union all
    select content_refs from session_attempt_tool_catalogs
    where session_id = ${scope.sessionId} and content_refs is not null`;
  const digests = new Set<string>();
  for (const { refs } of rows) {
    const value = refs as Record<string, unknown>;
    for (const item of Object.values(value)) {
      if (typeof item === "string" && /^[0-9a-f]{64}$/.test(item)) digests.add(item);
      if (Array.isArray(item)) for (const digest of item) digests.add(digest as string);
    }
  }
  return [...digests].sort();
}

async function age(scope: Scope, interval: string) {
  await shared!.admin.unsafe(
    `update session_content_blobs set created_at = created_at - interval '${interval}'
     where session_id = $1`,
    [scope.sessionId],
  );
}

async function forgetCollection(scope: Scope) {
  await shared!.admin`
    delete from opengeni_private.session_content_collections where session_id = ${scope.sessionId}`;
}

const farDeadline = () => Date.now() + 60_000;

const contentLockKey = (scope: Scope) => `session-content-blobs:${scope.sessionId}`;

/**
 * A session whose first request body was replaced by a second, so the chunks
 * only the first named are unreferenced, and a third request that names the
 * first half of the first body again.
 */
async function replacedThenPartlyReused(scope: Scope) {
  await persistModelContextSnapshot(client.db, {
    ...scope,
    snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
  });
  await persistModelContextSnapshot(client.db, {
    ...scope,
    snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
  });
  await age(scope, "1 hour");
  const referenced = await referencedDigests(scope);
  const stale = (await blobDigests(scope)).filter((digest) => !referenced.includes(digest));
  expect(stale.length).toBeGreaterThan(0);
  return { stale, reused: snapshotFixture(3, conversation(3_000, 1_500, "c")) };
}

async function until(check: () => Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the collector");
    await Bun.sleep(25);
  }
}

describe("session content garbage collection", () => {
  test("the migrated runtime role runs the collection pass without extra grants", async () => {
    if (!shared) return;
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
    });
    await age(scope, "1 hour");
    expect((await blobDigests(scope)).length).toBeGreaterThan(
      (await referencedDigests(scope)).length,
    );
    const pass = await collectSessionContentGarbagePass(client.db, { deadline: farDeadline() });
    expect(pass.available).toBe(true);
    expect(pass.failed).toBe(0);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });

  test("deletes exactly the blobs no row names, and every stored value still reads back", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const catalog = await persistCatalog(scope);
    const requests = [
      snapshotFixture(1, conversation(3_000, 3_000, "a")),
      snapshotFixture(2, conversation(3_000, 200, "b")),
      snapshotFixture(3, conversation(3_100, 1_500, "c")),
    ];
    for (const snapshot of requests) {
      await persistModelContextSnapshot(client.db, { ...scope, snapshot });
    }
    await age(scope, "1 hour");
    const stored = await blobDigests(scope);
    const referenced = await referencedDigests(scope);
    expect(stored.length).toBeGreaterThan(referenced.length);

    const pass = await collectSessionContentGarbagePass(client.db, {
      deadline: farDeadline(),
      blobsPerCall: 3,
    });
    expect(pass.available).toBe(true);
    expect(pass.failed).toBe(0);
    // The pass also collects the other sessions earlier tests left behind.
    expect(pass.deleted).toBeGreaterThanOrEqual(stored.length - referenced.length);
    expect(await blobDigests(scope)).toEqual(referenced);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(requests[2]!);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(catalog);

    // Collected: not listed again until a snapshot changes and ten minutes pass.
    const listed = await listSessionContentGarbageCandidates(client.db, 1_000);
    expect(listed.map((candidate) => candidate.sessionId)).not.toContain(scope.sessionId);
    expect(await collectSessionContentGarbage(client.db, scope, 100)).toBe(0);
  });

  test("expands one tool catalog per distinct entry list and finds the same candidates", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    // A long session: many attempts carry the same catalog, one another.
    const copies = await copyAttempts(scope, 40);
    const same = await persistLargeCatalog(scope, scope.attemptId, "same");
    for (const attemptId of copies.slice(0, 39)) {
      await persistLargeCatalog(scope, attemptId, "same");
    }
    const other = await persistLargeCatalog(scope, copies[39]!, "other");
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
    });
    await age(scope, "1 hour");

    // The trigger derives each row's key from its entry list, and a written
    // key is derived again.
    const keys = await shared.admin<
      { attempt_id: string; key: string | null; derived: string; stored_bytes: number }[]
    >`
      select attempt_id, encode(entry_set_digest, 'hex') as key,
        encode(sha256(convert_to((content_refs -> 'entries')::text, 'UTF8')), 'hex') as derived,
        pg_column_size(content_refs) as stored_bytes
      from session_attempt_tool_catalogs where session_id = ${scope.sessionId}`;
    expect(keys).toHaveLength(41);
    for (const row of keys) expect(row.key).toBe(row.derived);
    expect(new Set(keys.map((row) => row.key)).size).toBe(2);
    // Out of line, as production's hundreds of entries are.
    expect(Math.min(...keys.map((row) => row.stored_bytes))).toBeGreaterThan(2_000);
    await shared.admin`
      update session_attempt_tool_catalogs set entry_set_digest = '\\x00'::bytea
      where attempt_id = ${scope.attemptId}`;
    const [forged] = await shared.admin<{ key: string }[]>`
      select encode(entry_set_digest, 'hex') as key from session_attempt_tool_catalogs
      where attempt_id = ${scope.attemptId}`;
    expect(forged!.key).toBe(keys.find((row) => row.attempt_id === scope.attemptId)!.derived);

    // The same candidates as expanding every catalog (rows without a key are
    // expanded as before), from one entry list per key instead of 41.
    const cutoff = new Date(Date.now() - 10 * 60_000);
    const keyed = await candidatesAndCatalogReads(scope, cutoff);
    const unkeyed = await shared.admin
      .begin(async (tx) => {
        await tx`alter table session_attempt_tool_catalogs
          disable trigger session_attempt_tool_catalogs_entry_set_digest`;
        await tx`update session_attempt_tool_catalogs set entry_set_digest = null
          where session_id = ${scope.sessionId}`;
        throw { rollback: await candidatesAndCatalogReadsIn(tx, scope, cutoff) };
      })
      .catch((error: { rollback?: { candidates: string[]; blocks: number } }) => {
        if (!error.rollback) throw error;
        return error.rollback;
      });
    const referenced = await referencedDigests(scope);
    const stale = (await blobDigests(scope)).filter((digest) => !referenced.includes(digest));
    expect(stale.length).toBeGreaterThan(0);
    expect(keyed.candidates).toEqual(stale.sort());
    expect(unkeyed.candidates).toEqual(keyed.candidates);
    expect(unkeyed.blocks).toBeGreaterThan(0);
    expect(keyed.blocks * 10).toBeLessThan(unkeyed.blocks);

    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBe(stale.length);
    expect(await blobDigests(scope)).toEqual(referenced);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(same);
    expect(await getAttemptToolCatalog(client.db, { ...scope, attemptId: copies[39]! })).toEqual(
      other,
    );
  });

  test("keeps unreferenced blobs younger than ten minutes", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
    });
    await age(scope, "5 minutes");
    const before = await blobDigests(scope);
    expect(before.length).toBeGreaterThan((await referencedDigests(scope)).length);
    expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBe(0);
    expect(await blobDigests(scope)).toEqual(before);
  });

  test("never deletes while a writer or reader holds the session content lock", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
    });
    await age(scope, "1 hour");
    const before = await blobDigests(scope);

    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (tx) => {
        await lockSessionContentShared(tx, scope.sessionId);
        locked();
        await released;
      },
    );
    await holding;
    try {
      expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBe(0);
      expect(await blobDigests(scope)).toEqual(before);
    } finally {
      release();
      await holder;
    }
    expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBeGreaterThan(0);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });

  test("chooses candidates without the content lock; a writer meanwhile keeps its blobs", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const { stale, reused } = await replacedThenPartlyReused(scope);

    // Holding the catalog table stops the collector while it reads the
    // session's references, before it deletes anything.
    const blocker = postgres(shared.adminUrl, { max: 1 });
    let unblock!: () => void;
    const unblocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    let blocking!: () => void;
    const blocked = new Promise<void>((resolve) => {
      blocking = resolve;
    });
    const holder = blocker.begin(async (tx) => {
      await tx`lock table session_attempt_tool_catalogs in access exclusive mode`;
      blocking();
      await unblocked;
    });
    let collecting: Promise<number> | undefined;
    try {
      await blocked;
      collecting = collectSessionContentGarbage(client.db, scope, 10_000);
      await until(async () => {
        const [row] = await shared!.admin<{ waiting: number }[]>`
          select count(*)::int as waiting
          from pg_locks held
          join pg_class relation on relation.oid = held.relation
          where relation.relname = 'session_attempt_tool_catalogs'
            and held.database = (select oid from pg_database where datname = current_database())
            and not held.granted`;
        return (row?.waiting ?? 0) > 0;
      });
      // Writers and readers are not kept waiting while candidates are chosen.
      const free = await withRlsContext(
        client.db,
        { accountId: scope.accountId, workspaceId: scope.workspaceId },
        async (tx) =>
          (
            await rawRows<{ free: boolean }>(
              tx,
              sql`select pg_try_advisory_xact_lock_shared(hashtextextended(${contentLockKey(scope)}, 0)) as free`,
            )
          )[0]!.free,
      );
      expect(free).toBe(true);
      // A request names half of the stale chunks again and commits before the
      // collector deletes.
      await persistModelContextSnapshot(client.db, { ...scope, snapshot: reused });
    } finally {
      unblock();
      await holder;
      await blocker.end();
    }
    const deleted = await collecting!;

    const referenced = await referencedDigests(scope);
    const stored = await blobDigests(scope);
    expect(referenced.filter((digest) => !stored.includes(digest))).toEqual([]);
    expect(deleted).toBeGreaterThan(0);
    expect(deleted).toBeLessThan(stale.length);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(reused);
  });

  test("a candidate a writer refers to between selection and delete survives", async () => {
    if (!shared) return;
    const scope = await fixture();
    const { stale, reused } = await replacedThenPartlyReused(scope);

    // Step one, as the collector runs it without the content lock.
    const found = await choose(shared.admin, scope);
    expect([...found.candidates].sort()).toEqual(stale);

    // A later request refers to some of them again and commits.
    await persistModelContextSnapshot(client.db, { ...scope, snapshot: reused });
    const referenced = await referencedDigests(scope);
    const revived = stale.filter((digest) => referenced.includes(digest));
    expect(revived.length).toBeGreaterThan(0);
    expect(revived.length).toBeLessThan(stale.length);

    // Step two, under the content lock.
    const deleted = await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${contentLockKey(scope)}, 0))`;
      return await deleteChosen(tx, scope, found);
    });
    expect(deleted).toBe(stale.length - revived.length);
    const stored = await blobDigests(scope);
    expect(revived.filter((digest) => !stored.includes(digest))).toEqual([]);
    expect(stale.filter((digest) => stored.includes(digest)).sort()).toEqual(revived);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(reused);
  });

  test("a session with nothing to collect is recorded without taking the content lock", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await age(scope, "1 hour");
    await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (tx) => {
        // A writer holds the lock shared for its transaction.
        await lockSessionContentShared(tx, scope.sessionId);
        expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBe(0);
      },
    );
    const [recorded] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from opengeni_private.session_content_collections
      where session_id = ${scope.sessionId}`;
    expect(recorded!.count).toBe(1);
  });

  test("leaves archiving sessions and other workspaces' sessions alone", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const other = await fixture();
    for (const target of [scope, other]) {
      await persistModelContextSnapshot(client.db, {
        ...target,
        snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
      });
      await persistModelContextSnapshot(client.db, {
        ...target,
        snapshot: snapshotFixture(2, conversation(3_000, 100, "b")),
      });
      await age(target, "1 hour");
    }
    const otherBefore = await blobDigests(other);
    // The other session, named from this workspace's RLS context.
    expect(
      await collectSessionContentGarbage(
        client.db,
        { accountId: scope.accountId, workspaceId: scope.workspaceId, sessionId: other.sessionId },
        1_000,
      ),
    ).toBe(0);
    const [direct] = await withRlsContext(
      client.db,
      { accountId: scope.accountId, workspaceId: scope.workspaceId },
      async (tx) =>
        await rawRows<{ deleted: number }>(
          tx,
          sql`select opengeni_private.collect_session_content_garbage_v1(
            ${other.workspaceId}::uuid, ${other.sessionId}::uuid, 1000) as deleted`,
        ),
    );
    expect(direct!.deleted).toBe(0);
    expect(await blobDigests(other)).toEqual(otherBefore);

    const before = await blobDigests(scope);
    await shared.admin`
      update sessions set content_archive_state = 'archiving',
        content_archive_started_at = now(), content_archive = '{}'::jsonb
      where id = ${scope.sessionId}`;
    await forgetCollection(scope);
    const listed = await listSessionContentGarbageCandidates(client.db, 1_000);
    expect(listed.map((candidate) => candidate.sessionId)).not.toContain(scope.sessionId);
    expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBe(0);
    expect(await blobDigests(scope)).toEqual(before);
  });

  test("revisits a collected session once a later snapshot leaves new garbage", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: snapshotFixture(1, conversation(3_000, 3_000, "a")),
    });
    await age(scope, "1 hour");
    expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBe(0);
    const listed = async () =>
      (await listSessionContentGarbageCandidates(client.db, 1_000)).map((row) => row.sessionId);
    expect(await listed()).not.toContain(scope.sessionId);

    // A later request replaces the snapshot. Its capture is after the point the
    // session was collected to; once that point is old enough it is listed.
    const later = {
      ...snapshotFixture(2, conversation(3_000, 50, "b")),
      capturedAt: new Date().toISOString(),
    };
    await persistModelContextSnapshot(client.db, { ...scope, snapshot: later });
    expect(await listed()).not.toContain(scope.sessionId);
    await shared.admin`
      update opengeni_private.session_content_collections
      set collected_before = collected_before - interval '30 minutes'
      where session_id = ${scope.sessionId}`;
    await age(scope, "1 hour");
    expect(await listed()).toContain(scope.sessionId);
    expect(await collectSessionContentGarbage(client.db, scope, 1_000)).toBeGreaterThan(0);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(later);
  });

  test("a growing conversation writes and collects about its new content per request", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    // A Responses request body: each request appends to `input`, which is
    // followed by `include`, `tools` and the settings.
    const words = "the a session snapshot request model tool result output reads file line value \
chunk blob body item store write update build test check change error path type name".split(" ");
    let seed = 11;
    const prose = (length: number) => {
      let text = "";
      while (text.length < length) {
        seed = (seed * 1_103_515_245 + 12_345) >>> 0;
        text += `${words[seed % words.length]}${seed % 11 === 0 ? ".\n" : " "}`;
      }
      return text;
    };
    const tools = JSON.stringify(
      Array.from({ length: 30 }, (_, index) => ({
        type: "function",
        name: `tool_${index}`,
        description: prose(600),
      })),
    );
    const instructions = prose(20_000);
    const items: string[] = [];
    const stored = async () =>
      new Map(
        (
          await shared!.admin<{ digest: string; bytes: number }[]>`
            select digest, octet_length(value::text) as bytes from session_content_blobs
            where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`
        ).map((row) => [row.digest, Number(row.bytes)]),
      );
    let appended = 0;
    let written = 0;
    let collected = 0;
    let insertedRows = 0;
    let before = new Map<string, number>();
    const requests = 40;
    for (let request = 1; request <= requests; request += 1) {
      const item = JSON.stringify({
        type: "function_call_output",
        output: prose(1_000 + (request % 5) * 1_000),
      });
      items.push(item);
      const body = `{"model":"m","instructions":${JSON.stringify(instructions)},"input":[${items.join(
        ",",
      )}],"include":[],"tools":${tools},"stream":true}`;
      await persistModelContextSnapshot(client.db, {
        ...scope,
        snapshot: snapshotFixture(request, body),
      });
      const after = await stored();
      // The first request stores the whole body; count what each later one adds.
      if (request > 1) {
        appended += item.length + 1;
        for (const [digest, bytes] of after) {
          if (before.has(digest)) continue;
          written += bytes;
          insertedRows += 1;
        }
      }
      await age(scope, "1 hour");
      await collectSessionContentGarbage(client.db, scope, 1_000);
      before = await stored();
      for (const [digest, bytes] of after) if (!before.has(digest)) collected += bytes;
    }
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
    expect(
      (await getLatestSessionModelContext(client.db, scope)).snapshot?.providerRequest?.body,
    ).toBe(
      `{"model":"m","instructions":${JSON.stringify(instructions)},"input":[${items.join(
        ",",
      )}],"include":[],"tools":${tools},"stream":true}`,
    );
    // Chunking that ignored the body's structure replaced the chunk around the
    // end of `input` on every request: about ten times the new content
    // written, and nearly as much collected.
    expect(written / appended).toBeLessThan(3);
    expect(collected / appended).toBeLessThan(2);
    expect(insertedRows / (requests - 1)).toBeLessThan(4);
  });

  test("the documented operator block collects as the table owner", async () => {
    if (!shared) return;
    const scope = await fixture();
    const catalog = await persistCatalog(scope);
    const requests = [
      snapshotFixture(1, conversation(3_000, 3_000, "a")),
      snapshotFixture(2, conversation(3_000, 100, "b")),
    ];
    for (const snapshot of requests) {
      await persistModelContextSnapshot(client.db, { ...scope, snapshot });
    }
    await age(scope, "1 hour");
    const referenced = await referencedDigests(scope);
    expect((await blobDigests(scope)).length).toBeGreaterThan(referenced.length);

    // Runs exactly the block the storage lifecycle doc gives operators.
    const doc = await readFile(
      resolvePath(import.meta.dir, "../../../docs/session-storage-lifecycle.md"),
      "utf8",
    );
    const section = doc.slice(doc.indexOf("### Collecting unreferenced blobs"));
    const block = /```sql\n([\s\S]*?)```/.exec(section)?.[1];
    expect(block).toContain("collect_session_content_garbage_v1");
    await shared.admin.unsafe(block!);

    expect(await blobDigests(scope)).toEqual(referenced);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(requests[1]!);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(catalog);
  });
});

/**
 * Passes read only what was written since an earlier pass (migration 2117).
 * Time is moved by dating back what the session wrote since its last pass, and
 * the pass record itself. Rows an earlier pass judged stay untouched, so their
 * versions are as old as in production.
 */
describe("session content garbage since an earlier pass", () => {
  /** A request sent now. */
  const request = (requestIndex: number, body: string): ModelContextSnapshot => ({
    ...snapshotFixture(requestIndex, body),
    capturedAt: new Date().toISOString(),
  });

  /**
   * Session time goes on by `minutes`. No writer of the session ran during its
   * passes, so others' transactions on the test server are taken out of the
   * horizons: they only make later passes read further back.
   */
  async function later(scope: Scope, minutes: number) {
    const back = `${minutes} minutes`;
    await shared!.admin.begin(async (tx) => {
      const [last] = await tx<{ xmax: string }[]>`
        select coalesce(horizons->-1->>'xmax', '0') as xmax
        from opengeni_private.session_content_collections where session_id = ${scope.sessionId}`;
      for (const table of [
        "session_content_blobs",
        "session_attempt_model_context_snapshots",
        "session_attempt_tool_catalogs",
      ]) {
        await tx`
          update ${tx(table)} set created_at = created_at - ${back}::interval
          where session_id = ${scope.sessionId}
            -- A 32-bit xmin, as many ids behind the next one as it is old.
            and ((pg_snapshot_xmax(pg_current_snapshot())::text::bigint - xmin::text::bigint)
                & 4294967295)
              <= pg_snapshot_xmax(pg_current_snapshot())::text::bigint
                - ${last?.xmax ?? "0"}::bigint`;
      }
      await tx`
        update opengeni_private.session_content_collections collection
        set collected_before = collected_before - ${back}::interval,
          complete_at = complete_at - ${back}::interval,
          horizons = (select jsonb_agg(value || jsonb_build_object(
              'at', (value->>'at')::timestamptz - ${back}::interval,
              'xmin', value->'xmax') order by place)
            from jsonb_array_elements(horizons) with ordinality as horizon(value, place)),
          written_by = pg_current_xact_id()
        where session_id = ${scope.sessionId}`;
    });
  }

  /** What a pass that judges everything would still delete. */
  async function left(scope: Scope): Promise<string[]> {
    const [row] = await shared!.admin<{ candidates: string[] }[]>`
      select candidates from opengeni_private.session_content_garbage_since_v2(
        ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid,
        now() - interval '10 minutes', 10000, null, null, null)`;
    return row!.candidates;
  }

  async function missing(scope: Scope): Promise<string[]> {
    const stored = new Set(await blobDigests(scope));
    return (await referencedDigests(scope)).filter((digest) => !stored.has(digest));
  }

  /** One pass; how many blobs it deleted. */
  async function pass(scope: Scope): Promise<number> {
    const [row] = await shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
        set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
      return await tx<{ deleted: number }[]>`
        select opengeni_private.collect_session_content_garbage_v1(
          ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, 10000) as deleted`;
    });
    return row!.deleted;
  }

  /**
   * How many blocks of the session's blobs and stored reference lists choosing
   * candidates reads: all of them, or since the oldest horizon a pass kept. The
   * delete after it also reads rows as old as any transaction still running on
   * the server, which here is another test's.
   */
  async function blocksRead(scope: Scope, from: "everything" | "horizon"): Promise<number> {
    // The planner knows the table as it is now, not as an earlier test left it.
    await shared!.admin`analyze session_content_blobs`;
    // Its own connection, whose counters start at zero.
    const own = postgres(shared!.adminUrl, { max: 1 });
    try {
      return await own.begin(async (tx) => {
        await tx`
          select found.candidates
          from opengeni_private.session_content_collections known
          cross join lateral (select case when ${from === "horizon"}::boolean
            then known.horizons->0 end as horizon) chosen
          cross join lateral opengeni_private.session_content_garbage_since_v2(
            known.workspace_id, known.session_id, now() - interval '10 minutes', 10000,
            (chosen.horizon->>'at')::timestamptz, (chosen.horizon->>'xmin')::bigint,
            (chosen.horizon->>'xmax')::bigint) found
          where known.session_id = ${scope.sessionId}`;
        const [read] = await tx<{ blocks: string }[]>`
          select sum(pg_stat_get_xact_blocks_fetched(oid))::text as blocks from (
            select oid from pg_class where relname = 'session_content_blobs'
            union all
            select indexrelid from pg_index where indrelid = 'session_content_blobs'::regclass
            union all
            select reltoastrelid from pg_class where oid in (
              'session_attempt_model_context_snapshots'::regclass,
              'session_attempt_tool_catalogs'::regclass)
          ) relation`;
        return Number(read!.blocks);
      });
    } finally {
      await own.end();
    }
  }

  const completeAt = async (scope: Scope) =>
    (
      await shared!.admin<{ complete_at: Date }[]>`
        select complete_at from opengeni_private.session_content_collections
        where session_id = ${scope.sessionId}`
    )[0]!.complete_at.getTime();

  test("a later pass leaves nothing a complete pass would delete and reads a fraction", async () => {
    if (!shared) return;
    const scope = await fixture();
    const [current, ...ended] = (await copyAttempts(scope, 30)) as [string, ...string[]];
    // A long session: every ended attempt kept its last request, and there are
    // too few of them for the collector to delete the older ones.
    for (const [index, attemptId] of ended.entries()) {
      await persistModelContextSnapshot(client.db, {
        ...scope,
        attemptId,
        snapshot: request(1, conversation(3_000, 0, `e${index}`)),
      });
    }
    await later(scope, 600);
    await pass(scope);
    await later(scope, 30);
    await pass(scope);
    await later(scope, 5);

    // The next attempt sends requests, each replacing the one before.
    const now = { ...scope, attemptId: current };
    let incremental = 0;
    for (let index = 1; index <= 6; index += 1) {
      await persistModelContextSnapshot(client.db, {
        ...now,
        snapshot: request(index, conversation(3_000 + index * 40, 2_980, `r${index}`)),
      });
      await later(scope, 30);
      const before = await completeAt(scope);
      incremental = Math.max(incremental, await blocksRead(scope, "horizon"));
      const deleted = await pass(scope);
      if (index > 1) expect(deleted).toBeGreaterThan(0);
      expect(await completeAt(scope)).toBe(before);
      expect(await left(scope)).toEqual([]);
      expect(await missing(scope)).toEqual([]);
    }
    const complete = await blocksRead(scope, "everything");
    console.info(`[session-content-garbage] blocks: complete ${complete}, later ${incremental}`);
    expect(incremental * 5).toBeLessThan(complete);
  });

  test("random sessions never lose a named blob and end as a complete pass leaves them", async () => {
    if (!shared) return;
    let seed = 20_261_222;
    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * below);
    };
    let passes = 0;
    let incremental = 0;
    for (let session = 0; session < 4; session += 1) {
      const scope = await fixture();
      const attempts = [scope.attemptId, ...(await copyAttempts(scope, 24))];
      let attempt = 0;
      let sent = 0;
      let kept = 400;
      let since = 0;
      for (let step = 0; step < 40; step += 1) {
        const action = random(10);
        if (action < 5) {
          // The next request: the conversation grew, and its tail changed.
          kept += random(120);
          sent += 1;
          await persistModelContextSnapshot(client.db, {
            ...scope,
            attemptId: attempts[attempt]!,
            snapshot: request(sent, conversation(kept + 60, kept, `s${step}`)),
          });
        } else if (action === 5) {
          // Compaction rewrote the history.
          kept = 100 + random(200);
        } else if (action === 6 && attempt + 1 < attempts.length) {
          attempt += 1;
          sent = 0;
          await persistLargeCatalog(scope, attempts[attempt]!, `t${random(3)}`, 20);
        } else {
          const minutes = 11 + random(90);
          since += minutes;
          await later(scope, minutes);
          const before = passes ? await completeAt(scope).catch(() => 0) : 0;
          await pass(scope);
          passes += 1;
          if ((await completeAt(scope)) === before) incremental += 1;
          await later(scope, 2);
          expect(await missing(scope)).toEqual([]);
        }
      }
      expect(since).toBeLessThan(7 * 24 * 60);
      await later(scope, 30);
      await pass(scope);
      expect(await missing(scope)).toEqual([]);
      expect(await left(scope)).toEqual([]);
    }
    // Most passes had an earlier horizon to start from.
    expect(incremental * 2).toBeGreaterThan(passes);
  });

  test("a blob dropped and then named or written again between two passes stays", async () => {
    if (!shared) return;
    const scope = await fixture();
    const [second, third] = (await copyAttempts(scope, 2)) as [string, string];
    const old = conversation(3_000, 3_000, "old");
    const send = (attemptId: string, index: number, body: string) =>
      persistModelContextSnapshot(client.db, {
        ...scope,
        attemptId,
        snapshot: request(index, body),
      });
    const read = async () =>
      (await getLatestSessionModelContext(client.db, scope)).snapshot!.providerRequest!.body;

    await send(scope.attemptId, 1, old);
    await later(scope, 600);
    await pass(scope);
    await later(scope, 30);

    // Dropped, still there, and named again by a later request before the next pass.
    await send(scope.attemptId, 2, conversation(3_000, 0, "new"));
    await later(scope, 30);
    expect((await left(scope)).length).toBeGreaterThan(0);
    await send(scope.attemptId, 3, old);
    await pass(scope);
    expect(await missing(scope)).toEqual([]);
    expect(await read()).toBe(old);

    // Dropped, collected, and written again; then dropped and named by another attempt.
    await later(scope, 30);
    await send(scope.attemptId, 4, conversation(3_000, 0, "newer"));
    await later(scope, 30);
    expect(await pass(scope)).toBeGreaterThan(0);
    await send(second, 5, old);
    await later(scope, 30);
    await pass(scope);
    expect(await read()).toBe(old);
    await send(second, 6, conversation(3_000, 0, "newest"));
    await later(scope, 30);
    await send(third, 7, old);
    await pass(scope);
    await later(scope, 30);
    await pass(scope);
    expect(await missing(scope)).toEqual([]);
    expect(await read()).toBe(old);
    expect(await left(scope)).toEqual([]);
  });

  test("a slow transaction that names a newer blob keeps it", async () => {
    if (!shared) return;
    const scope = await fixture();
    const [slow] = (await copyAttempts(scope, 1)) as [string];
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: request(1, conversation(3_000, 3_000, "a")),
    });
    await later(scope, 600);
    await pass(scope);
    await later(scope, 30);

    const digest = "ab".repeat(32);
    const writer = postgres(shared.adminUrl, { max: 1 });
    try {
      await writer.begin(async (tx) => {
        // Its transaction id is older than both the pass and the blob.
        await tx`select pg_current_xact_id()`;
        await pass(scope);
        await shared!.admin`
          insert into session_content_blobs (account_id, workspace_id, session_id, digest, value)
          values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${digest}, '1')`;
        await tx`
          insert into session_attempt_model_context_snapshots
          select (jsonb_populate_record(null::session_attempt_model_context_snapshots,
            to_jsonb(named) || jsonb_build_object('attempt_id', ${slow}::uuid,
              'created_at', clock_timestamp(),
              'content_refs', named.content_refs || jsonb_build_object('body',
                jsonb_build_array(${digest}::text))))).*
          from session_attempt_model_context_snapshots named
          where named.attempt_id = ${scope.attemptId}`;
      });
    } finally {
      await writer.end();
    }
    // Only the clock moves: the row and the blob keep their transaction ids.
    await shared.admin.begin(async (tx) => {
      await tx`
        update opengeni_private.session_content_collections
        set collected_before = collected_before - interval '1 hour',
          horizons = (select jsonb_agg(value || jsonb_build_object(
              'at', (value->>'at')::timestamptz - interval '1 hour') order by place)
            from jsonb_array_elements(horizons) with ordinality as horizon(value, place)),
          written_by = pg_current_xact_id()
        where session_id = ${scope.sessionId}`;
    });
    const [chosen] = await shared.admin<{ candidates: string[] }[]>`
      select found.candidates
      from opengeni_private.session_content_collections known,
        opengeni_private.session_content_garbage_since_v2(
          known.workspace_id, known.session_id, clock_timestamp() + interval '1 minute', 10000,
          (known.horizons->-1->>'at')::timestamptz, (known.horizons->-1->>'xmin')::bigint,
          (known.horizons->-1->>'xmax')::bigint) found
      where known.session_id = ${scope.sessionId}`;
    expect(chosen!.candidates).toEqual([]);
    // It is judged at all: without the row that names it, it would go.
    await shared.admin`
      delete from session_attempt_model_context_snapshots where attempt_id = ${slow}`;
    const [unnamed] = await shared.admin<{ candidates: string[] }[]>`
      select found.candidates
      from opengeni_private.session_content_collections known,
        opengeni_private.session_content_garbage_since_v2(
          known.workspace_id, known.session_id, clock_timestamp() + interval '1 minute', 10000,
          (known.horizons->-1->>'at')::timestamptz, (known.horizons->-1->>'xmin')::bigint,
          (known.horizons->-1->>'xmax')::bigint) found
      where known.session_id = ${scope.sessionId}`;
    expect(unnamed!.candidates).toEqual([digest]);
  });

  test("a restored record, an old complete pass and a missing record judge everything", async () => {
    if (!shared) return;
    const scope = await fixture();
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: request(1, conversation(3_000, 3_000, "a")),
    });
    await later(scope, 600);
    await pass(scope);
    await later(scope, 30);
    await pass(scope);
    await later(scope, 30);
    const complete = await completeAt(scope);
    await pass(scope);
    expect(await completeAt(scope)).toBe(complete);

    // A dump writes the row again under another transaction.
    await later(scope, 30);
    await shared.admin`
      update opengeni_private.session_content_collections set updated_at = now()
      where session_id = ${scope.sessionId}`;
    await pass(scope);
    const afterRestore = await completeAt(scope);
    expect(afterRestore).toBeGreaterThan(complete);

    await later(scope, 30);
    await pass(scope);
    await later(scope, 8 * 24 * 60);
    const weekAgo = await completeAt(scope);
    await pass(scope);
    expect(await completeAt(scope)).toBeGreaterThan(weekAgo + 7 * 24 * 60 * 60_000);

    await forgetCollection(scope);
    await pass(scope);
    expect(Date.now() - (await completeAt(scope))).toBeLessThan(60_000);
  });

  /** A readable digest for a blob a test writes by hand. */
  const digestOf = (n: number) => n.toString(16).padStart(64, "0");
  type Writer = postgres.Sql | postgres.TransactionSql;

  const writeBlob = (tx: Writer, scope: Scope, digest: string, minutesAgo: number) => tx`
    insert into session_content_blobs (account_id, workspace_id, session_id, digest, value, created_at)
    values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${digest}, '1',
      now() - ${`${minutesAgo} minutes`}::interval)`;

  /** Another attempt's snapshot that also names the digest. */
  const nameBlob = (
    tx: Writer,
    scope: Scope,
    attemptId: string,
    digest: string,
    minutesAgo: number,
  ) => tx`
    insert into session_attempt_model_context_snapshots
    select (jsonb_populate_record(null::session_attempt_model_context_snapshots, to_jsonb(named)
      || jsonb_build_object('attempt_id', ${attemptId}::uuid,
        'created_at', now() - ${`${minutesAgo} minutes`}::interval,
        'content_refs', named.content_refs
          || jsonb_build_object('body', jsonb_build_array(${digest}::text))))).*
    from session_attempt_model_context_snapshots named
    where named.attempt_id = ${scope.attemptId}`;

  /**
   * Only the pass record gets older; every row keeps its transaction id. Without
   * an `xmin`, other tests' transactions on this server don't count as running
   * at the horizons.
   */
  const recordOlder = (scope: Scope, minutes: number, xmin: string | null = null) => shared!.admin`
    update opengeni_private.session_content_collections
    set collected_before = collected_before - ${`${minutes} minutes`}::interval,
      complete_at = complete_at - ${`${minutes} minutes`}::interval,
      horizons = (select jsonb_agg(value || jsonb_build_object(
          'at', (value->>'at')::timestamptz - ${`${minutes} minutes`}::interval,
          'xmin', case when ${xmin}::bigint is null then (value->>'xmax')::bigint
            else greatest((value->>'xmin')::bigint, ${xmin}::bigint) end) order by place)
        from jsonb_array_elements(horizons) with ordinality as horizon(value, place)),
      written_by = pg_current_xact_id()
    where session_id = ${scope.sessionId}`;

  /** A session old enough to collect, never collected, with two more attempts. */
  async function uncollected() {
    const scope = await fixture();
    const [second, third] = (await copyAttempts(scope, 2)) as [string, string];
    await persistModelContextSnapshot(client.db, {
      ...scope,
      snapshot: request(1, conversation(300, 300, "a")),
    });
    await later(scope, 600);
    await forgetCollection(scope);
    return { scope, second, third };
  }

  /** One pass that must start from a horizon, and must leave every named blob. */
  async function passFromHorizon(scope: Scope) {
    const complete = await completeAt(scope);
    await pass(scope);
    expect(await completeAt(scope)).toBe(complete);
    expect(await missing(scope)).toEqual([]);
  }

  test("a row whose transaction began before the horizon protects the newer blob it names", async () => {
    if (!shared) return;
    const { scope, second } = await uncollected();
    const writer = postgres(shared.adminUrl, { max: 1 });
    try {
      await writer.begin(async (tx) => {
        const [own] = await tx<{ xid: string }[]>`select pg_current_xact_id()::text as xid`;
        // A later transaction ends, so the horizons' xmax is past the writer's.
        await shared!.admin`select pg_current_xact_id()`;
        for (let earlier = 0; earlier < 2; earlier++) {
          await pass(scope);
          await recordOlder(scope, 30, own!.xid);
        }
        await writeBlob(shared!.admin, scope, digestOf(7), 20);
        await nameBlob(tx, scope, second, digestOf(7), 15);
      });
    } finally {
      await writer.end();
    }
    await passFromHorizon(scope);
  });

  test("a blob committed before the horizon is not judged, whatever its created_at says", async () => {
    if (!shared) return;
    const { scope, second } = await uncollected();
    const writer = postgres(shared.adminUrl, { max: 1 });
    const other = postgres(shared.adminUrl, { max: 1 });
    let oldest = "0";
    try {
      await other.begin(async (held) => {
        await writer.begin(async (tx) => {
          await tx`select pg_current_xact_id()`;
          const [own] = await held<{ xid: string }[]>`select pg_current_xact_id()::text as xid`;
          oldest = own!.xid;
          // Stamped by a clock that ran ahead of the one the horizons use.
          await writeBlob(shared!.admin, scope, digestOf(8), 20);
          await nameBlob(tx, scope, second, digestOf(8), 60);
        });
        for (let earlier = 0; earlier < 2; earlier++) {
          await pass(scope);
          await recordOlder(scope, 30, oldest);
        }
      });
    } finally {
      await Promise.all([writer.end(), other.end()]);
    }
    await passFromHorizon(scope);
  });

  for (const kind of ["snapshot", "tool catalog"] as const) {
    for (const within of ["its transaction", "a savepoint"] as const) {
      const title =
        within === "its transaction"
          ? `a ${kind} whose transaction began before the choice protects a candidate`
          : `a ${kind} written in a savepoint of a transaction that began before the choice protects a candidate`;
      test(title, async () => {
        if (!shared) return;
        const { scope, second } = await uncollected();
        const digest = digestOf(9);
        await writeBlob(shared.admin, scope, digest, 60);
        const writer = postgres(shared.adminUrl, { max: 1 });
        let found!: Chosen;
        const write = async (own: Writer) => {
          if (kind === "snapshot") {
            await nameBlob(own, scope, second, digest, 0);
            return;
          }
          const catalog = digestOf(1);
          await own`
            insert into session_attempt_tool_catalogs (attempt_id, account_id, workspace_id,
              session_id, turn_id, execution_generation, catalog_version, generation, digest,
              catalog, created_at, content_refs)
            values (${second}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
              ${scope.turnId}, ${scope.executionGeneration}, 1, 1, ${catalog},
              jsonb_build_object('version', 1, 'accountId', ${scope.accountId}::text,
                'workspaceId', ${scope.workspaceId}::text, 'sessionId', ${scope.sessionId}::text,
                'turnId', ${scope.turnId}::text, 'attemptId', ${second}::text,
                'executionGeneration', ${scope.executionGeneration}::int, 'generation', 1,
                'digest', ${catalog}::text, 'createdAt', '2026-10-08T12:00:00.000Z',
                'entries', '[]'::jsonb),
              now(), jsonb_build_object('v', 1, 'entries', jsonb_build_array(${digest}::text)))`;
        };
        try {
          await writer.begin(async (tx) => {
            await tx`select pg_current_xact_id()`;
            await shared!.admin`select pg_current_xact_id()`;
            found = await choose(shared!.admin, scope);
            // A row written in a savepoint carries the savepoint's own id.
            if (within === "a savepoint") await tx.savepoint(async (inner) => await write(inner));
            else await write(tx);
          });
        } finally {
          await writer.end();
        }
        expect(found.candidates).toContain(digest);
        expect(await deleteChosen(shared.admin, scope, found)).toBe(found.candidates.length - 1);
        expect(await blobDigests(scope)).toContain(digest);
      });
    }
  }

  test("a tool catalog written since the horizon keeps the entries it names", async () => {
    if (!shared) return;
    const { scope, second } = await uncollected();
    for (let earlier = 0; earlier < 2; earlier++) {
      await pass(scope);
      await later(scope, 30);
    }
    await persistLargeCatalog(scope, second, "brandnew", 5);
    await shared.admin`
      update session_attempt_tool_catalogs set created_at = now() where attempt_id = ${second}`;
    await later(scope, 30);
    await passFromHorizon(scope);
  });

  test("a pass that fills its batch records nothing", async () => {
    if (!shared) return;
    const { scope } = await uncollected();
    for (const n of [11, 12, 13]) await writeBlob(shared.admin, scope, digestOf(n), 60);
    await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
        set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
      await tx`
        select opengeni_private.collect_session_content_garbage_v1(
          ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, 2)`;
    });
    const recorded = await shared.admin`
      select 1 from opengeni_private.session_content_collections
      where session_id = ${scope.sessionId}`;
    expect(recorded).toHaveLength(0);
  });

  test("a rewritten blob table makes the next pass complete", async () => {
    if (!shared) return;
    const { scope, second } = await uncollected();
    const digest = digestOf(14);
    // Named and committed before the horizons, but stamped after them.
    await writeBlob(shared.admin, scope, digest, 20);
    await nameBlob(shared.admin, scope, second, digest, 60);
    for (let earlier = 0; earlier < 2; earlier++) {
      await pass(scope);
      await recordOlder(scope, 30);
    }
    const xids = () => shared!.admin<{ blob: string; file: string }[]>`
      select xmin::text as blob, pg_relation_filenode('session_content_blobs')::text as file
      from session_content_blobs where session_id = ${scope.sessionId} and digest = ${digest}`;
    const [before] = await xids();
    // Every row gets a new transaction id, as with pg_repack.
    await shared.admin`
      alter table session_content_blobs add column rewritten uuid default gen_random_uuid()`;
    await shared.admin`alter table session_content_blobs drop column rewritten`;
    const [after] = await xids();
    expect(after!.blob).not.toBe(before!.blob);
    expect(after!.file).not.toBe(before!.file);
    const complete = await completeAt(scope);
    await pass(scope);
    expect(await completeAt(scope)).toBeGreaterThan(complete);
    expect(await missing(scope)).toEqual([]);
    // The horizon it recorded belongs to the new file.
    await recordOlder(scope, 30);
    await pass(scope);
    await recordOlder(scope, 30);
    await passFromHorizon(scope);
  });

  test("a quiet session is listed once more, for its weekly complete pass", async () => {
    if (!shared) return;
    const { scope, second } = await uncollected();
    const digest = digestOf(10);
    const listed = async () => {
      const rows = await shared!.admin<{ session_id: string }[]>`
        select session_id from opengeni_private.session_content_garbage_candidates_v1(1000)`;
      return rows.some((row) => row.session_id === scope.sessionId);
    };
    /** Time passes without a row changing: only the record and the captures get older. */
    const quiet = async (minutes: number) => {
      await recordOlder(scope, minutes);
      await shared!.admin`
        update session_attempt_model_context_snapshots
        set captured_at = captured_at - ${`${minutes} minutes`}::interval
        where session_id = ${scope.sessionId}`;
    };
    // An earlier attempt's blob, named only by a later attempt.
    await writeBlob(shared.admin, scope, digest, 300);
    await nameBlob(shared.admin, scope, second, digest, 60);
    await shared.admin`
      update session_attempt_model_context_snapshots set captured_at = now() - interval '15 minutes'
      where session_id = ${scope.sessionId}`;
    for (let earlier = 0; earlier < 2; earlier++) {
      await pass(scope);
      await recordOlder(scope, 45);
    }
    // That attempt drops it: the next pass looks back only to the attempt's start.
    await shared.admin`
      update session_attempt_model_context_snapshots
      set content_refs = content_refs || '{"body": []}'
      where attempt_id = ${second}`;
    expect(await listed()).toBe(true);
    await passFromHorizon(scope);
    expect(await blobDigests(scope)).toContain(digest);
    await quiet(60);
    expect(await listed()).toBe(false);

    await quiet(8 * 24 * 60);
    expect(await listed()).toBe(true);
    await pass(scope);
    expect(await blobDigests(scope)).not.toContain(digest);
    expect(await listed()).toBe(false);
    await quiet(8 * 24 * 60);
    expect(await listed()).toBe(false);
  });
});

/**
 * Under the content lock a pass reads the rows written since it chose its
 * candidates and the candidates' own rows, and deletes a candidate only from
 * the row it was chosen from (migration 2134). Neither the planner's
 * statistics nor a transaction left open elsewhere multiplies that work.
 */
describe("snapshots no reader can choose", () => {
  /** One snapshot per attempt, captured a second apart, each with its own body. */
  async function persistOnePerAttempt(
    scope: Scope,
    attempts: string[],
    second = (index: number) => index,
  ) {
    for (const [index, attemptId] of attempts.entries()) {
      await persistModelContextSnapshot(client.db, {
        ...scope,
        attemptId,
        snapshot: {
          ...snapshotFixture(1, conversation(400, 0, `attempt-${index}`)),
          capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, second(index))).toISOString(),
        },
      });
    }
  }

  async function snapshotAttempts(scope: Scope): Promise<string[]> {
    const rows = await shared!.admin<{ attempt_id: string }[]>`
      select attempt_id from session_attempt_model_context_snapshots
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
      order by captured_at, attempt_id`;
    return rows.map((row) => row.attempt_id);
  }

  const due = async (scope: Scope) =>
    (await listSessionContentGarbageCandidates(client.db, 1_000)).some(
      (candidate) => candidate.sessionId === scope.sessionId,
    );

  test("at 32 the ones before the 16 latest go, with the blobs only they named", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const attempts = [scope.attemptId, ...(await copyAttempts(scope, 31))];
    // The 16th latest was captured at the same time as the one before it.
    await persistOnePerAttempt(scope, attempts.slice(0, 31), (index) =>
      index === 16 ? 15 : index,
    );
    await age(scope, "1 hour");
    const blobs = await blobDigests(scope);
    // 31 are too few. The pass records that the session is collected.
    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBe(0);
    expect(await snapshotAttempts(scope)).toHaveLength(31);
    expect(await blobDigests(scope)).toEqual(blobs);

    // The next run is the 32nd.
    await persistModelContextSnapshot(client.db, {
      ...scope,
      attemptId: attempts[31]!,
      snapshot: {
        ...snapshotFixture(1, conversation(400, 0, "attempt-31")),
        capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, 31)).toISOString(),
      },
    });
    const latest = await getLatestSessionModelContext(client.db, scope);
    expect(latest.attemptId).toBe(attempts[31]!);
    const deleted = await collectSessionContentGarbage(client.db, scope, 10_000);

    // Second 16 has no snapshot, so the 16th latest is one of the two of
    // second 15, and both stay.
    expect((await snapshotAttempts(scope)).sort()).toEqual(attempts.slice(15).sort());
    expect(await getLatestSessionModelContext(client.db, scope)).toEqual(latest);
    // Every blob the deleted ones named is from before the last pass.
    expect(deleted).toBeGreaterThan(0);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });

  test("only a long session's older snapshots and the blobs they alone named go; every other row stays", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    /** Every row of every table, except what the collector may touch. */
    const otherTables = async () => {
      const tables = await shared!.admin<{ name: string }[]>`
        select format('%I.%I', schemaname, tablename) as name from pg_tables
        where schemaname not in ('pg_catalog', 'information_schema')
          and tablename not in ('session_attempt_model_context_snapshots',
            'session_content_blobs', 'session_content_collections')
        order by 1`;
      expect(tables.length).toBeGreaterThan(100);
      const contents: Record<string, string> = {};
      for (const { name } of tables) {
        const [row] = await shared!.admin.unsafe(
          `select count(*) || ':' || coalesce(md5(string_agg(value, '' order by value)), '') as value
           from (select t::text as value from ${name} t) rows`,
        );
        contents[name] = row!.value;
      }
      return contents;
    };
    const rows = async (table: string, scope?: Scope) =>
      (
        await shared!.admin.unsafe(
          `select t::text as value from ${table} t
           where ($1::uuid is null or session_id = $1::uuid) order by 1`,
          [scope?.sessionId ?? null],
        )
      ).map((row) => row.value as string);
    const snapshots = "session_attempt_model_context_snapshots";
    const blobs = "session_content_blobs";

    // One session just below the limit, which a pass must leave as it is.
    const short = await fixture();
    await persistOnePerAttempt(short, [short.attemptId, ...(await copyAttempts(short, 30))]);
    await age(short, "1 hour");
    for (const count of [32, 33, 47, 64]) {
      const scope = await fixture();
      await persistCatalog(scope);
      const attempts = [scope.attemptId, ...(await copyAttempts(scope, count - 1))];
      // Captured in another order than the attempts were made.
      const second = (index: number) => (index * 7) % count;
      await persistOnePerAttempt(scope, attempts, second);
      await age(scope, "1 hour");
      const latest = attempts
        .map((id, index) => ({ id, second: second(index) }))
        .sort((left, right) => left.second - right.second)
        .slice(-16)
        .map(({ id }) => id);
      const before = {
        other: await otherTables(),
        snapshots: await rows(snapshots),
        ownSnapshots: await rows(snapshots, scope),
        blobs: await rows(blobs),
        ownBlobs: await rows(blobs, scope),
        latest: await getLatestSessionModelContext(client.db, scope),
      };
      expect(before.ownSnapshots).toHaveLength(count);

      const deleted = await collectSessionContentGarbage(client.db, scope, 10_000);
      expect(deleted).toBeGreaterThan(0);
      expect(await collectSessionContentGarbage(client.db, short, 10_000)).toBe(0);

      expect(await snapshotAttempts(scope)).toEqual(latest);
      expect(await getLatestSessionModelContext(client.db, scope)).toEqual(before.latest);
      expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
      // What is left is unchanged, and what went belonged to this session.
      const gone = (from: string[], left: string[]) => {
        const kept = new Set(left);
        expect(left.filter((row) => !from.includes(row))).toEqual([]);
        return from.filter((row) => !kept.has(row));
      };
      const goneSnapshots = gone(before.snapshots, await rows(snapshots));
      expect(goneSnapshots).toHaveLength(count - 16);
      expect(goneSnapshots.filter((row) => !before.ownSnapshots.includes(row))).toEqual([]);
      const goneBlobs = gone(before.blobs, await rows(blobs));
      expect(goneBlobs).toHaveLength(deleted);
      expect(goneBlobs.filter((row) => !before.ownBlobs.includes(row))).toEqual([]);
      expect(await otherTables()).toEqual(before.other);
    }
  });

  test("a pass that can't take the content lock leaves the session due, and a later one finds the blobs", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const attempts = [scope.attemptId, ...(await copyAttempts(scope, 31))];
    await persistOnePerAttempt(scope, attempts.slice(0, 31));
    await age(scope, "1 hour");
    await collectSessionContentGarbage(client.db, scope, 10_000);
    expect(await due(scope)).toBe(false);
    await persistOnePerAttempt(scope, attempts);
    await age(scope, "1 hour");
    const blobs = await blobDigests(scope);

    const reader = postgres(shared.adminUrl, { max: 1 });
    try {
      await reader.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock_shared(hashtextextended(${contentLockKey(scope)}, 0))`;
        expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBe(0);
      });
    } finally {
      await reader.end();
    }
    expect(await snapshotAttempts(scope)).toEqual(attempts.slice(16));
    expect(await blobDigests(scope)).toEqual(blobs);
    expect(await due(scope)).toBe(true);

    // A full batch doesn't record the session as collected either.
    expect(await collectSessionContentGarbage(client.db, scope, 1)).toBe(1);
    expect(await due(scope)).toBe(true);
    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBeGreaterThan(0);
    expect(await due(scope)).toBe(false);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });

  test("a writer whose snapshot was deleted stores it again with everything it names", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const attempts = [scope.attemptId, ...(await copyAttempts(scope, 32))];
    await persistOnePerAttempt(scope, attempts);
    await age(scope, "1 hour");
    await collectSessionContentGarbage(client.db, scope, 10_000);
    expect(await snapshotAttempts(scope)).not.toContain(attempts[0]!);

    const again: ModelContextSnapshot = {
      ...snapshotFixture(2, conversation(400, 0, "attempt-0")),
      capturedAt: new Date(Date.UTC(2026, 9, 8, 13)).toISOString(),
    };
    await persistModelContextSnapshot(client.db, {
      ...scope,
      attemptId: attempts[0]!,
      snapshot: again,
    });
    await age(scope, "1 hour");
    await collectSessionContentGarbage(client.db, scope, 10_000);
    expect((await getLatestSessionModelContext(client.db, scope)).snapshot).toEqual(again);
  });

  test("a collected session that holds 32 is due, one that holds 31 is not", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    for (const count of [31, 32]) {
      const scope = await fixture();
      await persistOnePerAttempt(scope, [
        scope.attemptId,
        ...(await copyAttempts(scope, count - 1)),
      ]);
      await shared.admin`
        insert into opengeni_private.session_content_collections
          (data_schema, session_id, workspace_id, collected_before, complete_at)
        values (current_schema(), ${scope.sessionId}, ${scope.workspaceId}, now(), now())`;
      expect(await due(scope)).toBe(count === 32);
      await collectSessionContentGarbage(client.db, scope, 10_000);
      expect(await due(scope)).toBe(false);
    }
  });
});

describe("session content garbage under the content lock", () => {
  /** One collector pass as the table owner; how many blocks of `relations` it read. */
  async function passReading(scope: Scope, relations: string) {
    // Its own connection, whose counters start at zero.
    const own = postgres(shared!.adminUrl, { max: 1 });
    try {
      return await own.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
          set_config('opengeni.workspace_id', ${scope.workspaceId}, true)`;
        const [row] = await tx<{ deleted: number }[]>`
          select opengeni_private.collect_session_content_garbage_v1(
            ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, 10000) as deleted`;
        const [read] = await tx<{ blocks: string }[]>`
          select coalesce(sum(pg_stat_get_xact_blocks_fetched(oid)), 0)::text as blocks
          from (${tx.unsafe(relations)}) relation`;
        return { deleted: row!.deleted, blocks: Number(read!.blocks) };
      });
    } finally {
      await own.end();
    }
  }

  const blobRelations = `
    select 'session_content_blobs'::regclass::oid as oid
    union all
    select indexrelid from pg_index where indrelid = 'session_content_blobs'::regclass`;
  const referenceRelations = `
    select reltoastrelid as oid from pg_class where oid in (
      'session_attempt_model_context_snapshots'::regclass,
      'session_attempt_tool_catalogs'::regclass)`;

  test("statistics from before a session grew don't make the pass read its blobs per candidate", async () => {
    if (!shared) return;
    const blobs = 2_500;
    const unnamed = 660;
    await shared.admin`alter table session_content_blobs set (autovacuum_enabled = false)`;
    try {
      // A large table looks like this to ANALYZE's sample: sessions of about
      // one blob each. The planner then expects one blob in any session.
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`
          insert into session_content_blobs (account_id, workspace_id, session_id, digest, value, created_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
            encode(sha256(convert_to('statistics-' || i, 'UTF8')), 'hex'), '"statistics"', now()
          from generate_series(1, 30000) i`;
      });
      await shared.admin`analyze session_content_blobs`;
      // Then one session grows to thousands of blobs, a quarter no row names.
      const scope = await fixture();
      await persistModelContextSnapshot(client.db, {
        ...scope,
        snapshot: snapshotFixture(1, conversation(10, 10, "grown")),
      });
      const digest = (i: number) =>
        new Bun.CryptoHasher("sha256").update(`${scope.sessionId}:${i}`).digest("hex");
      await shared.admin`
        insert into session_content_blobs (account_id, workspace_id, session_id, digest, value, created_at)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, d, to_jsonb(repeat('x', 200)),
          now() - interval '1 hour'
        from unnest(${shared.admin.array(Array.from({ length: blobs }, (_, i) => digest(i)))}::text[]) d`;
      await shared.admin`
        update session_attempt_model_context_snapshots
        set content_refs = content_refs || jsonb_build_object('body',
          (content_refs->'body')
            || ${JSON.stringify(Array.from({ length: blobs - unnamed }, (_, i) => digest(unnamed + i)))}::text::jsonb)
        where attempt_id = ${scope.attemptId}`;
      const referenced = await referencedDigests(scope);

      const { deleted, blocks } = await passReading(scope, blobRelations);
      expect(deleted).toBe(unnamed);
      expect(await blobDigests(scope)).toEqual(referenced);
      // Choosing reads the session's blobs once; deleting, the candidates'
      // rows. A lookup per candidate through
      // session_content_blobs_session_created_idx read about 300,000.
      expect(blocks).toBeLessThan(4 * blobs);
    } finally {
      await shared.admin`delete from session_content_blobs where value = '"statistics"'`;
      await shared.admin`alter table session_content_blobs reset (autovacuum_enabled)`;
      await shared.admin`analyze session_content_blobs`;
    }
  });

  test("deleting a few candidates of a large session reads them, or its blobs once, whatever the statistics say", async () => {
    if (!shared) return;
    const { admin, adminUrl } = shared;
    const blobs = 20_000;
    const unnamed = 100;
    await shared.admin`alter table session_content_blobs set (autovacuum_enabled = false)`;
    try {
      const scope = await fixture();
      await persistModelContextSnapshot(client.db, {
        ...scope,
        snapshot: snapshotFixture(1, conversation(10, 10, "large")),
      });
      const digest = (i: number) =>
        new Bun.CryptoHasher("sha256").update(`${scope.sessionId}:${i}`).digest("hex");
      await shared.admin`
        insert into session_content_blobs (account_id, workspace_id, session_id, digest, value, created_at)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, d, to_jsonb(repeat('x', 200)),
          now() - interval '1 hour'
        from unnest(${shared.admin.array(Array.from({ length: blobs }, (_, i) => digest(i)))}::text[]) d`;
      await shared.admin`
        update session_attempt_model_context_snapshots
        set content_refs = content_refs || jsonb_build_object('body',
          (content_refs->'body')
            || ${JSON.stringify(Array.from({ length: blobs - unnamed }, (_, i) => digest(unnamed + i)))}::text::jsonb)
        where attempt_id = ${scope.attemptId}`;
      const referenced = await referencedDigests(scope);
      await shared.admin`analyze session_content_blobs`;
      const found = await choose(shared.admin, scope);
      expect(found.candidates).toHaveLength(unnamed);

      // As on a table never analyzed.
      await shared.admin`
        delete from pg_statistic where starelid = 'session_content_blobs'::regclass`;
      await shared.admin`
        update pg_class set reltuples = -1, relpages = 0
        where oid = 'session_content_blobs'::regclass`;
      // As a role held to the tables' row security, whose policy names the
      // workspace, then as one that isn't.
      await shared.admin.unsafe(`
        create role content_garbage_restricted nologin nobypassrls;
        grant usage on schema public, opengeni_private to content_garbage_restricted;
        grant execute on all functions in schema public, opengeni_private to content_garbage_restricted;
        grant select on all tables in schema public to content_garbage_restricted;
        grant delete on session_content_blobs to content_garbage_restricted`);
      const reads = async (restricted: boolean) => {
        let blocks = Number.NaN;
        // Its own connection, whose counters start at zero.
        const own = postgres(adminUrl, { max: 1 });
        const undone = new Error("undone");
        try {
          await own.begin(async (tx) => {
            if (restricted) {
              await tx`select set_config('opengeni.account_id', ${scope.accountId}, true),
                set_config('opengeni.workspace_id', ${scope.workspaceId}, true),
                set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
              await tx`set local role content_garbage_restricted`;
            }
            const deleted = await deleteChosen(tx, scope, found);
            const [read] = await tx<{ blocks: string }[]>`
              select coalesce(sum(pg_stat_get_xact_blocks_fetched(oid)), 0)::text as blocks
              from (${tx.unsafe(blobRelations)}) relation`;
            expect(deleted).toBe(unnamed);
            blocks = Number(read!.blocks);
            throw undone;
          });
        } catch (error) {
          if (error !== undone) throw error;
        } finally {
          await own.end();
        }
        return blocks;
      };
      // A few blocks per candidate. Reading the session's blobs through an
      // index reads more than one block for each of them. PostgreSQL 16 counts
      // each key as its own index scan, so without statistics it estimates one
      // read of the session's blobs to cost less.
      const [server] = await admin<{ version: number }[]>`
        select current_setting('server_version_num')::int as version`;
      const limit = server!.version >= 170000 ? 10 * unnamed : 2 * blobs;
      for (const restricted of [true, false]) {
        expect(await reads(restricted)).toBeLessThan(limit);
      }
      // As if every session had one blob when the table was last analyzed.
      await shared.admin`analyze session_content_blobs`;
      await shared.admin`
        update pg_statistic set stadistinct = -1, stakind1 = 0, stakind2 = 0, stakind3 = 0
        where starelid = 'session_content_blobs'::regclass and staattnum in (
          select attnum from pg_attribute where attrelid = 'session_content_blobs'::regclass
            and attname in ('workspace_id', 'session_id'))`;
      for (const restricted of [true, false]) {
        expect(await reads(restricted)).toBeLessThan(2 * blobs);
      }
      expect(await deleteChosen(shared.admin, scope, found)).toBe(unnamed);
      expect(await blobDigests(scope)).toEqual(referenced);
    } finally {
      await shared.admin.unsafe(`
        do $$ begin
          if exists (select 1 from pg_roles where rolname = 'content_garbage_restricted') then
            drop owned by content_garbage_restricted;
            drop role content_garbage_restricted;
          end if;
        end $$`);
      await shared.admin`alter table session_content_blobs reset (autovacuum_enabled)`;
      await shared.admin`analyze session_content_blobs`;
    }
  });

  test("the delete is planned for each call's lists, not once for the connection", async () => {
    if (!shared) return;
    // A plan kept after five calls doesn't know the lists, so it compares each
    // row with them entry by entry. That costs time, not blocks.
    const [row] = await shared.admin<{ settings: string[] }[]>`
      select proconfig as settings from pg_proc
      where oid = 'opengeni_private.delete_session_content_garbage_v3(uuid,uuid,timestamptz,text[],tid[],text[],text[])'::regprocedure`;
    expect(row!.settings).toContain("plan_cache_mode=force_custom_plan");
  });

  test("a write transaction left open elsewhere adds nothing to the pass", async () => {
    if (!shared) return;
    /** A session whose 30 attempts each stored a catalog of 300 tools, with stale chunks. */
    async function session() {
      const scope = await fixture();
      for (const attemptId of await copyAttempts(scope, 30)) {
        await persistLargeCatalog(scope, attemptId, "open");
      }
      await replacedThenPartlyReused(scope);
      return scope;
    }
    const quiet = await session();
    const alone = await passReading(quiet, referenceRelations);

    const writer = postgres(shared.adminUrl, { max: 1 });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let begun!: () => void;
    const hasBegun = new Promise<void>((resolve) => {
      begun = resolve;
    });
    const holder = writer.begin(async (tx) => {
      await tx`select pg_current_xact_id()`;
      begun();
      await released;
    });
    try {
      await hasBegun;
      // Every row of this session is written while that transaction is open.
      const busy = await session();
      const open = await passReading(busy, referenceRelations);
      expect(open.deleted).toBe(alone.deleted);
      expect(alone.deleted).toBeGreaterThan(0);
      // The pass reads each catalog's stored entry list the same way: 2117
      // read every row written since that transaction began a second time.
      expect(open.blocks).toBeLessThanOrEqual(alone.blocks + 2);
      expect(await missingFrom(busy)).toEqual([]);
    } finally {
      release();
      await holder;
      await writer.end();
    }
  });

  async function missingFrom(scope: Scope): Promise<string[]> {
    const stored = new Set(await blobDigests(scope));
    return (await referencedDigests(scope)).filter((digest) => !stored.has(digest));
  }

  test("a candidate is deleted only from the row it was chosen from, while that row holds it", async () => {
    if (!shared) return;
    const scope = await fixture();
    const { stale } = await replacedThenPartlyReused(scope);
    expect(stale.length).toBeGreaterThan(1);
    const found = await choose(shared.admin, scope);
    expect([...found.candidates].sort()).toEqual(stale);
    const rows = found.rows.slice(1, -1).split(/,(?=")/);
    expect(rows).toHaveLength(found.candidates.length);
    const [named] = await shared.admin<{ row: string }[]>`
      select ctid::text as row from session_content_blobs
      where session_id = ${scope.sessionId} and digest = ${(await referencedDigests(scope))[0]!}`;

    // Each candidate given another blob's row, or a row that isn't there.
    const swapped = [...rows.slice(1), rows[0]!];
    const elsewhere = rows.map(() => JSON.stringify(named!.row));
    for (const wrong of [swapped, elsewhere, rows.map(() => '"(4294967295,1)"')]) {
      expect(
        await deleteChosen(shared.admin, scope, {
          ...found,
          rows: `{${wrong.join(",")}}`,
        }),
      ).toBe(0);
    }
    expect(
      [...(await blobDigests(scope))].filter((digest) => stale.includes(digest)).sort(),
    ).toEqual(stale);
    expect(await missingFrom(scope)).toEqual([]);

    // A list whose rows don't match its candidates is refused.
    await expect(
      deleteChosen(shared.admin, scope, {
        ...found,
        rows: `{${rows.slice(1).join(",")}}`,
      }),
    ).rejects.toThrow(/each candidate needs its row/);
    // So is a choice that doesn't say which rows it read.
    for (const unknown of [{ snapshotRows: null }, { catalogRows: null }]) {
      await expect(
        deleteChosen(shared.admin, scope, { ...found, ...unknown } as unknown as Chosen),
      ).rejects.toThrow(/the rows the choice read are needed/);
    }

    // Their own rows delete exactly them.
    expect(await deleteChosen(shared.admin, scope, found)).toBe(stale.length);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });

  /** More of the session's snapshot rows, whose places `churnThenName` churns. */
  async function moreSnapshotRows(scope: Scope): Promise<void> {
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into session_attempt_model_context_snapshots
        select (jsonb_populate_record(null::session_attempt_model_context_snapshots, to_jsonb(named)
          || jsonb_build_object('attempt_id', gen_random_uuid()))).*
        from session_attempt_model_context_snapshots named, generate_series(1, 40)
        where named.attempt_id = ${scope.attemptId}`;
    });
  }

  /**
   * Replaces and vacuums every snapshot row of the session several times, then
   * makes all of them name one unreferenced blob, whose digest it returns.
   */
  async function churnThenName(scope: Scope): Promise<string> {
    const [candidate] = await shared!.admin<{ digest: string }[]>`
      select blob.digest from session_content_blobs blob
      where blob.session_id = ${scope.sessionId}
        and blob.digest <> all(${shared!.admin.array(await referencedDigests(scope))}::text[])
      order by blob.digest limit 1`;
    for (let round = 0; round < 4; round += 1) {
      await shared!.admin`
        update session_attempt_model_context_snapshots
        set content_refs = content_refs || jsonb_build_object('round', ${round}::int)
        where session_id = ${scope.sessionId}`;
      await shared!.admin`vacuum session_attempt_model_context_snapshots`;
    }
    await shared!.admin`
      update session_attempt_model_context_snapshots
      set content_refs = content_refs || jsonb_build_object('body',
        (content_refs->'body') || jsonb_build_array(${candidate!.digest}::text))
      where session_id = ${scope.sessionId}`;
    return candidate!.digest;
  }

  /** How many of the session's snapshot rows now stand where the choice read one. */
  async function placesReused(scope: Scope, rows: string): Promise<number> {
    const [row] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from session_attempt_model_context_snapshots
      where session_id = ${scope.sessionId}
        and ctid::text in (select split_part(seen, '/', 1) from unnest(${rows}::text::text[]) seen)`;
    return row!.count;
  }

  test("a later row stored where the choice read another still protects what it names", async () => {
    if (!shared) return;
    const scope = await fixture();
    await replacedThenPartlyReused(scope);
    await moreSnapshotRows(scope);
    // No free place but the ones the replaced rows leave.
    await shared.admin`vacuum full session_attempt_model_context_snapshots`;
    // Outside one statement nothing keeps the replaced rows, as on PostgreSQL 16
    // once a pass outlasts old_snapshot_threshold.
    const found = await choose(shared.admin, scope);
    const candidate = await churnThenName(scope);
    // The rows alternate between the places they leave and others.
    for (let i = 0; i < 10 && (await placesReused(scope, found.snapshotRows)) === 0; i += 1) {
      await shared.admin`vacuum session_attempt_model_context_snapshots`;
      await shared.admin`
        update session_attempt_model_context_snapshots
        set content_refs = content_refs || jsonb_build_object('round', ${i}::int)
        where session_id = ${scope.sessionId}`;
    }
    // All of the session's rows but those in reused places are gone, so only
    // the reused places name the candidate.
    await shared.admin`
      delete from session_attempt_model_context_snapshots
      where session_id = ${scope.sessionId} and ctid::text not in (
        select split_part(seen, '/', 1) from unnest(${found.snapshotRows}::text::text[]) seen)`;
    expect(await placesReused(scope, found.snapshotRows)).toBeGreaterThan(0);
    expect(found.candidates).toContain(candidate);
    expect(await deleteChosen(shared.admin, scope, found)).toBeGreaterThan(0);
    expect(await blobDigests(scope)).toContain(candidate);
    expect(await missingFrom(scope)).toEqual([]);
  });

  test("rows replaced and vacuumed during a pass don't give their places to later rows", async () => {
    if (!shared) return;
    const scope = await fixture();
    await replacedThenPartlyReused(scope);
    await moreSnapshotRows(scope);
    // The collector's two steps in one statement, as in a pass, with a wait
    // between them.
    await shared.admin.unsafe(`
      create function opengeni_private.test_pass_with_wait(
        p_workspace_id uuid, p_session_id uuid, OUT chosen text[], OUT snapshot_rows text[], OUT deleted integer)
      language plpgsql volatile as $body$
      declare v_found record;
      begin
        select * into v_found from opengeni_private.session_content_garbage_since_v2(
          p_workspace_id, p_session_id, now() - interval '10 minutes', 10000, null, null, null);
        perform pg_advisory_xact_lock(hashtextextended('test-pass-wait', 0));
        chosen := v_found.candidates;
        snapshot_rows := v_found.snapshot_rows;
        deleted := opengeni_private.delete_session_content_garbage_v3(
          p_workspace_id, p_session_id, now() - interval '10 minutes', v_found.candidates,
          v_found.candidate_rows, v_found.snapshot_rows, v_found.catalog_rows);
      end $body$`);
    const holder = postgres(shared.adminUrl, { max: 1 });
    const pass = postgres(shared.adminUrl, { max: 1 });
    try {
      await holder`select pg_advisory_lock(hashtextextended('test-pass-wait', 0))`;
      const running = pass<{ chosen: string[]; snapshot_rows: string; deleted: number }[]>`
        select chosen, snapshot_rows::text as snapshot_rows, deleted from opengeni_private.test_pass_with_wait(
          ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid)`.execute();
      await until(async () => {
        const [waiting] = await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from pg_locks where locktype = 'advisory' and not granted
            and database = (select oid from pg_database where datname = current_database())`;
        return waiting!.count > 0;
      });
      const candidate = await churnThenName(scope);
      await holder`select pg_advisory_unlock(hashtextextended('test-pass-wait', 0))`;
      const [result] = await running;
      expect(result!.chosen).toContain(candidate);
      expect(await placesReused(scope, result!.snapshot_rows)).toBe(0);
      expect(result!.deleted).toBe(result!.chosen.length - 1);
      expect(await blobDigests(scope)).toContain(candidate);
      expect(await missingFrom(scope)).toEqual([]);
    } finally {
      await holder.end();
      await pass.end();
      await shared.admin`drop function opengeni_private.test_pass_with_wait(uuid, uuid)`;
    }
  });

  test("the collector of 2117 can be restored, and 2134 applied again", async () => {
    if (!shared) return;
    const read = async (file: string) =>
      await readFile(resolvePath(import.meta.dir, `../drizzle/${file}`), "utf8");
    const source = await read("2117_session_content_collection_since_last_pass.sql");
    const start = source.indexOf(
      "  EXECUTE pg_catalog.format($definition$\n    CREATE OR REPLACE FUNCTION opengeni_private.collect_session_content_garbage_v1(",
    );
    const end =
      source.indexOf("$definition$, data_schema);", start) + "$definition$, data_schema);".length;
    expect(start).toBeGreaterThan(0);
    // The rollback: 2117's collector exactly, which calls the 2117 helpers.
    const rollback = `DO $rollback$\nDECLARE\n  data_schema text := current_schema();\nBEGIN\n${source.slice(start, end)}\nEND\n$rollback$;`;
    const collector = async () =>
      (
        await shared!.admin<{ body: string }[]>`
          select prosrc as body from pg_proc
          where oid = 'opengeni_private.collect_session_content_garbage_v1(uuid, uuid, integer)'::regprocedure`
      )[0]!.body;
    const access = async () =>
      await shared!.admin`
        select pg_get_userbyid(proowner) as owner, prosecdef, proacl::text as acl from pg_proc
        where oid = 'opengeni_private.collect_session_content_garbage_v1(uuid, uuid, integer)'::regprocedure`;
    const before = await access();
    try {
      await shared.admin.unsafe(rollback);
      expect(await collector()).toContain("delete_session_content_garbage_v2(");
      expect(await access()).toEqual(before);
      const scope = await fixture();
      await replacedThenPartlyReused(scope);
      expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBeGreaterThan(0);
      expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
    } finally {
      for (const file of [
        "2134_session_content_collection_bounded_delete.sql",
        "2146_keep_recent_model_context_snapshots.sql",
      ]) {
        await shared.admin.unsafe(await read(file)).simple();
      }
    }
    expect(await collector()).toContain("delete_session_content_garbage_v3(");
    expect(await collector()).toContain("DELETE FROM session_attempt_model_context_snapshots");
    expect(await access()).toEqual(before);
    const scope = await fixture();
    await replacedThenPartlyReused(scope);
    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBeGreaterThan(0);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
  });
});
