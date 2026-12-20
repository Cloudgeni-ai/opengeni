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
    select candidates from opengeni_private.session_content_garbage_of_v1(
      ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, ${before.toISOString()}::timestamptz, 10000)`;
  return { candidates: [...row!.candidates].sort(), blocks: (await blocks()) - start };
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
    const [found] = await shared.admin<
      { candidates: string[]; seen_snapshots: unknown; seen_catalogs: unknown }[]
    >`
      select candidates, seen_snapshots, seen_catalogs
      from opengeni_private.session_content_garbage_of_v1(
        ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid,
        now() - interval '10 minutes', 10000)`;
    expect([...found!.candidates].sort()).toEqual(stale);

    // A later request refers to some of them again and commits.
    await persistModelContextSnapshot(client.db, { ...scope, snapshot: reused });
    const referenced = await referencedDigests(scope);
    const revived = stale.filter((digest) => referenced.includes(digest));
    expect(revived.length).toBeGreaterThan(0);
    expect(revived.length).toBeLessThan(stale.length);

    // Step two, under the content lock.
    const deleted = await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${contentLockKey(scope)}, 0))`;
      const [row] = await tx<{ deleted: number }[]>`
        select opengeni_private.delete_session_content_garbage_v1(
          ${scope.workspaceId}::uuid, ${scope.sessionId}::uuid, now() - interval '10 minutes',
          ${tx.array(found!.candidates)}::text[],
          ${JSON.stringify(found!.seen_snapshots)}::jsonb,
          ${JSON.stringify(found!.seen_catalogs)}::jsonb) as deleted`;
      return row!.deleted;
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

  test("deletes the snapshots no reader can choose and the blobs only they named (2073)", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const attempts = await moreAttempts(scope, 21);
    // One snapshot per attempt, captured one second apart, each with its own
    // body; the 6th and 7th oldest share a capture time with each other.
    const all = [scope.attemptId, ...attempts];
    const captured = all.map((_, index) => (index === 6 ? 5 : index));
    for (const [index, attemptId] of all.entries()) {
      await persistModelContextSnapshot(client.db, {
        ...scope,
        attemptId,
        snapshot: {
          ...snapshotFixture(index + 1, conversation(400, 0, `attempt-${index}`)),
          capturedAt: new Date(Date.UTC(2026, 9, 8, 12, 0, captured[index]!)).toISOString(),
        },
      });
    }
    await age(scope, "1 hour");
    const latestBefore = await getLatestSessionModelContext(client.db, scope);
    expect(latestBefore.attemptId).toBe(all.at(-1)!);
    const blobsBefore = await blobDigests(scope);

    const deleted = await collectSessionContentGarbage(client.db, scope, 10_000);

    // The 16 most recently captured stay. The 16th newest shares its capture
    // time with the next older one (indexes 5 and 6), so both stay.
    const kept = await snapshotAttempts(scope);
    expect(kept).toEqual([...all.slice(5)].sort());
    expect(await getLatestSessionModelContext(client.db, scope)).toEqual(latestBefore);
    expect(await blobDigests(scope)).toEqual(await referencedDigests(scope));
    expect(deleted).toBe(blobsBefore.length - (await blobDigests(scope)).length);
    expect(deleted).toBeGreaterThan(0);
    // A later call finds nothing more to delete.
    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBe(0);
    expect(await snapshotAttempts(scope)).toEqual(kept);
  });

  test("keeps every snapshot of a session with 16 or fewer (2073)", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const scope = await fixture();
    const all = [scope.attemptId, ...(await moreAttempts(scope, 15))];
    for (const [index, attemptId] of all.entries()) {
      await persistModelContextSnapshot(client.db, {
        ...scope,
        attemptId,
        snapshot: snapshotFixture(index + 1, conversation(200, 0, `attempt-${index}`)),
      });
    }
    await age(scope, "1 hour");
    const blobsBefore = await blobDigests(scope);
    expect(await collectSessionContentGarbage(client.db, scope, 10_000)).toBe(0);
    expect(await snapshotAttempts(scope)).toEqual([...all].sort());
    expect(await blobDigests(scope)).toEqual(blobsBefore);
  });

  test("migration 2073 makes collected sessions holding more than 16 snapshots due again", async () => {
    if (!shared) return;
    await grantDeferredRuntimeAccess(shared.admin);
    const many = await fixture();
    const few = await fixture();
    for (const [scope, count] of [
      [many, 17],
      [few, 16],
    ] as const) {
      const all = [scope.attemptId, ...(await moreAttempts(scope, count - 1))];
      for (const [index, attemptId] of all.entries()) {
        await persistModelContextSnapshot(client.db, {
          ...scope,
          attemptId,
          snapshot: snapshotFixture(index + 1, conversation(50, 0, `attempt-${index}`)),
        });
      }
    }
    // Both were collected before the change (a mark newer than every snapshot).
    for (const scope of [many, few]) {
      await shared.admin`
        insert into opengeni_private.session_content_collections
          (data_schema, session_id, workspace_id, collected_before)
        values (current_schema(), ${scope.sessionId}, ${scope.workspaceId}, now())
        on conflict (data_schema, session_id) do update set collected_before = now()`;
    }
    const listed = async () =>
      (await listSessionContentGarbageCandidates(client.db, 1_000)).map(
        (candidate) => candidate.sessionId,
      );
    expect(await listed()).not.toContain(many.sessionId);

    const source = await readFile(
      resolvePath(import.meta.dir, "../drizzle/2073_keep_recent_model_context_snapshots.sql"),
      "utf8",
    );
    expect(source).toStartWith("-- deployment-mode: rolling");
    await shared.admin.begin((tx) => tx.unsafe(source));

    const due = await listed();
    expect(due).toContain(many.sessionId);
    expect(due).not.toContain(few.sessionId);
    await collectSessionContentGarbage(client.db, many, 10_000);
    expect((await snapshotAttempts(many)).length).toBe(16);
    expect(await listed()).not.toContain(many.sessionId);
  });
});

/** Closed attempts of the fixture's turn, so one session holds many snapshots. */
async function moreAttempts(scope: Scope, count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, () => crypto.randomUUID());
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies, authority_epoch, authority_visibility,
        state, outcome, closed_at, quiesced_at
      ) select attempt_id, ${scope.accountId}::uuid, ${scope.workspaceId}::uuid,
        ${scope.sessionId}::uuid, ${scope.turnId}::uuid, ${scope.executionGeneration},
        ${`session-${scope.sessionId}`}, attempt_id::text, 'attempt', 0,
        '[]'::jsonb, 1, 'workspace_shared', 'closed', 'completed', now(), null
      from unnest(${ids}::uuid[]) as attempt_id`;
  });
  return ids;
}

async function snapshotAttempts(scope: Scope): Promise<string[]> {
  const rows = await shared!.admin<{ attempt_id: string }[]>`
    select attempt_id from session_attempt_model_context_snapshots
    where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
    order by attempt_id`;
  return rows.map((row) => row.attempt_id);
}
