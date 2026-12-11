/**
 * Migration 1991: a session content blob row whose value is NULL is a
 * reference to the workspace's shared value with the same digest. Readers
 * return exactly the value that was written from either form, a session
 * archive carries the resolved value, and the workspace content collector
 * deletes a shared value only when no session of the workspace names it, it is
 * older than ten minutes, and no writer holds the workspace's content lock.
 * Since 1996 tool catalog entries are written this way, once per workspace.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  collectSessionContentGarbagePass,
  collectWorkspaceContentGarbage,
  createDb,
  createSession,
  getAttemptToolCatalog,
  initializeSessionStartAtomically,
  persistAttemptToolCatalog,
  readSessionArchiveRows,
  SESSION_ARCHIVE_EXPORT_TABLES,
  SessionContentBlobMissingError,
} from "../src";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-content-blobs");
  if (!shared) {
    if (requireRealDatabase) throw new Error("workspace content blobs PostgreSQL is unavailable");
    console.warn("[workspace-content-blobs] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

type Workspace = { accountId: string; workspaceId: string };
type Scope = Workspace & {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

async function workspace(): Promise<Workspace> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `shared-content-account-${suffix}`,
    accountName: "Workspace content blobs test",
    workspaceExternalSource: "test",
    workspaceExternalId: `shared-content-workspace-${suffix}`,
    workspaceName: "Workspace content blobs test",
    subjectId: `shared-content-subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId! };
}

async function session(owner: Workspace): Promise<Scope> {
  const created = await createSession(client.db, {
    ...owner,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  const started = await initializeSessionStartAtomically(client.db, {
    ...owner,
    sessionId: created.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, owner.workspaceId, {
    sessionId: created.id,
    workflowId: `session-${created.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  return {
    ...owner,
    sessionId: created.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

async function persistCatalog(scope: Scope) {
  const catalog = createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt: new Date("2026-10-08T12:00:00.000Z"),
    definitions: ["search", "fetch", "summarize"].map((toolName) => ({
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

async function sharedDigests(owner: Workspace): Promise<string[]> {
  const rows = await shared!.admin<{ digest: string }[]>`
    select digest from workspace_content_blobs where workspace_id = ${owner.workspaceId}
    order by digest`;
  return rows.map((row) => row.digest);
}

async function sessionRows(scope: Scope): Promise<{ references: number; inline: number }> {
  const [counts] = await shared!.admin<{ references: number; inline: number }[]>`
    select count(*) filter (where value is null)::int as references,
      count(*) filter (where value is not null)::int as inline
    from session_content_blobs where session_id = ${scope.sessionId}`;
  return { ...counts! };
}

async function ageShared(owner: Workspace) {
  await shared!.admin`
    update workspace_content_blobs set created_at = created_at - interval '1 hour'
    where workspace_id = ${owner.workspaceId}`;
}

describe("workspace content blobs", () => {
  test("a catalog's entries are stored as references and read back exactly as written", async () => {
    if (!shared) return;
    const owner = await workspace();
    const scope = await session(owner);
    const catalog = await persistCatalog(scope);
    expect(await sessionRows(scope)).toEqual({ references: 3, inline: 0 });
    expect(await sharedDigests(owner)).toHaveLength(3);
    expect(await getAttemptToolCatalog(client.db, scope)).toEqual(catalog);
    // A replay of the same attempt's catalog writes nothing new.
    await persistAttemptToolCatalog(client.db, catalog);
    expect(await sessionRows(scope)).toEqual({ references: 3, inline: 0 });
  });

  test("a second session with the same catalog stores no new values", async () => {
    if (!shared) return;
    const owner = await workspace();
    const first = await session(owner);
    const second = await session(owner);
    await persistCatalog(first);
    const [before] = await shared.admin<{ values: number }[]>`
      select (select count(*) from workspace_content_blobs
          where workspace_id = ${owner.workspaceId})
        + (select count(*) from session_content_blobs
          where workspace_id = ${owner.workspaceId} and value is not null) as values`;
    const catalog = await persistCatalog(second);
    const [after] = await shared.admin<{ values: number }[]>`
      select (select count(*) from workspace_content_blobs
          where workspace_id = ${owner.workspaceId})
        + (select count(*) from session_content_blobs
          where workspace_id = ${owner.workspaceId} and value is not null) as values`;
    expect(Number(after!.values)).toBe(Number(before!.values));
    expect(await sessionRows(second)).toEqual({ references: 3, inline: 0 });
    expect(await getAttemptToolCatalog(client.db, second)).toEqual(catalog);
  });

  test("a value a session left behind stays when a new session refers to it", async () => {
    if (!shared) return;
    const owner = await workspace();
    const first = await session(owner);
    await persistCatalog(first);
    // The first session is gone (archived), leaving old values nothing names.
    await shared.admin`delete from session_content_blobs where session_id = ${first.sessionId}`;
    await ageShared(owner);
    const second = await session(owner);
    const catalog = await persistCatalog(second);
    expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(0);
    expect(await sharedDigests(owner)).toHaveLength(3);
    expect(await getAttemptToolCatalog(client.db, second)).toEqual(catalog);
  });

  test("a reference whose shared value is missing is corruption, not an empty entry", async () => {
    if (!shared) return;
    const owner = await workspace();
    const scope = await session(owner);
    await persistCatalog(scope);
    await shared.admin`delete from workspace_content_blobs where workspace_id = ${owner.workspaceId}`;
    await expect(getAttemptToolCatalog(client.db, scope)).rejects.toBeInstanceOf(
      SessionContentBlobMissingError,
    );
  });

  test("a session archive carries the shared values its references name", async () => {
    if (!shared) return;
    const owner = await workspace();
    const scope = await session(owner);
    await persistCatalog(scope);
    expect(await sessionRows(scope)).toEqual({ references: 3, inline: 0 });
    const values = await shared.admin<{ digest: string; value: string }[]>`
      select digest, value::text as value from workspace_content_blobs
      where workspace_id = ${owner.workspaceId} order by digest`;
    const spec = SESSION_ARCHIVE_EXPORT_TABLES.find(
      (table) => table.table === "session_content_blobs",
    )!;
    const page = await readSessionArchiveRows(client.db, scope, spec, { after: null, limit: 100 });
    const exported = page.rows.map((row) => JSON.parse(row) as Record<string, unknown>);
    expect(exported.map((row) => [row.digest, JSON.stringify(row.value)])).toEqual(
      values.map((row) => [row.digest, JSON.stringify(JSON.parse(row.value))]),
    );
    // Same columns, in the table's order, as every other exported table.
    expect(Object.keys(exported[0]!)).toEqual([
      "account_id",
      "workspace_id",
      "session_id",
      "digest",
      "value",
      "created_at",
    ]);
  });

  test("the collector deletes only old shared values no session of the workspace names", async () => {
    if (!shared) return;
    const owner = await workspace();
    const first = await session(owner);
    const second = await session(owner);
    await persistCatalog(first);
    const catalog = await persistCatalog(second);
    const named = await sharedDigests(owner);
    expect(named).toHaveLength(3);
    const orphan = "e".repeat(64);
    await shared.admin`
      insert into workspace_content_blobs (account_id, workspace_id, digest, value)
      values (${owner.accountId}, ${owner.workspaceId}, ${orphan}, '{"left":"behind"}'::jsonb)`;

    // Too young: nothing goes.
    expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(0);
    await ageShared(owner);
    // Only the value no session names goes, and it is recorded as collected.
    expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(1);
    expect(await sharedDigests(owner)).toEqual(named);
    const [recorded] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from opengeni_private.workspace_content_collections
      where workspace_id = ${owner.workspaceId}`;
    expect(recorded!.n).toBe(1);

    // Once the first session no longer names them, the second still does.
    await shared.admin`delete from session_content_blobs where session_id = ${first.sessionId}`;
    expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(0);
    expect(await getAttemptToolCatalog(client.db, second)).toEqual(catalog);

    // A session whose own row holds the value inline does not keep it shared.
    await shared.admin`
      update session_content_blobs blob set value = shared.value
      from workspace_content_blobs shared
      where blob.session_id = ${second.sessionId}
        and shared.workspace_id = blob.workspace_id and shared.digest = blob.digest`;
    expect(await collectWorkspaceContentGarbage(client.db, owner, 2)).toBe(2);
    expect(await collectWorkspaceContentGarbage(client.db, owner, 2)).toBe(1);
    expect(await sharedDigests(owner)).toEqual([]);
  });

  test("a candidate a writer refers to between selection and delete survives", async () => {
    if (!shared) return;
    const owner = await workspace();
    const writerSession = await session(owner);
    const kept = "a".repeat(64);
    const doomed = "b".repeat(64);
    await shared.admin`
      insert into workspace_content_blobs (account_id, workspace_id, digest, value, created_at)
      values (${owner.accountId}, ${owner.workspaceId}, ${kept}, '"kept"'::jsonb,
          now() - interval '1 hour'),
        (${owner.accountId}, ${owner.workspaceId}, ${doomed}, '"doomed"'::jsonb,
          now() - interval '1 hour')`;

    // Step one, as the collector runs it without the content lock.
    const [found] = await shared.admin<{ candidates: string[] }[]>`
      select opengeni_private.workspace_content_garbage_of_v1(
        ${owner.workspaceId}::uuid, ${owner.accountId}::uuid,
        now() - interval '10 minutes', 10000) as candidates`;
    expect([...found!.candidates].sort()).toEqual([kept, doomed]);

    // A writer refers to one of them and commits.
    await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock_shared(
        hashtextextended(${`workspace-content-blobs:${owner.workspaceId}`}, 0))`;
      await tx`
        insert into session_content_blobs (account_id, workspace_id, session_id, digest, value)
        values (${owner.accountId}, ${owner.workspaceId}, ${writerSession.sessionId}, ${kept}, null)`;
    });

    // Step two, under the content lock.
    const deleted = await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(
        hashtextextended(${`workspace-content-blobs:${owner.workspaceId}`}, 0))`;
      const [row] = await tx<{ deleted: number }[]>`
        select opengeni_private.delete_workspace_content_garbage_v1(
          ${owner.workspaceId}::uuid, now() - interval '10 minutes',
          ${tx.array(found!.candidates)}::text[]) as deleted`;
      return row!.deleted;
    });
    expect(deleted).toBe(1);
    expect(await sharedDigests(owner)).toEqual([kept]);
  });

  test("a workspace with nothing to collect is recorded without taking the content lock", async () => {
    if (!shared) return;
    const owner = await workspace();
    const scope = await session(owner);
    await persistCatalog(scope);
    await ageShared(owner);
    const writer = postgres(shared.adminUrl, { max: 1 });
    try {
      await writer.begin(async (tx) => {
        // A writer holds the lock shared: an exclusive request would fail.
        await tx`select pg_advisory_xact_lock_shared(
          hashtextextended(${`workspace-content-blobs:${owner.workspaceId}`}, 0))`;
        expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(0);
      });
    } finally {
      await writer.end();
    }
    const [recorded] = await shared.admin<{ n: number }[]>`
      select count(*)::int as n from opengeni_private.workspace_content_collections
      where workspace_id = ${owner.workspaceId}`;
    expect(recorded!.n).toBe(1);
    expect(await sharedDigests(owner)).toHaveLength(3);
  });

  test("the collector waits for writers holding the workspace's content lock", async () => {
    if (!shared) return;
    const owner = await workspace();
    const orphan = "d".repeat(64);
    await shared.admin`
      insert into workspace_content_blobs (account_id, workspace_id, digest, value, created_at)
      values (${owner.accountId}, ${owner.workspaceId}, ${orphan}, '1'::jsonb, now() - interval '1 hour')`;
    const writer = postgres(shared.adminUrl, { max: 1 });
    try {
      await writer.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock_shared(
          hashtextextended(${`workspace-content-blobs:${owner.workspaceId}`}, 0))`;
        expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(0);
      });
    } finally {
      await writer.end();
    }
    expect(await collectWorkspaceContentGarbage(client.db, owner, 100)).toBe(1);
  });

  test("the collector sees every session's rows and runs in the storage pass as the runtime", async () => {
    if (!shared) return;
    // A definer owned by the tables' owner, so the caller's row security
    // (which hides other people's private sessions) never hides a reference.
    const routines = await shared.admin<{ name: string; definer: boolean; owner: string }[]>`
      select p.proname as name, p.prosecdef as definer, pg_get_userbyid(p.proowner) as owner
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'opengeni_private'
        and p.proname in ('workspace_content_garbage_candidates_v1',
          'collect_workspace_content_garbage_v1')
      order by p.proname`;
    const [table] = await shared.admin<{ owner: string }[]>`
      select pg_get_userbyid(relowner) as owner from pg_class
      where oid = 'session_content_blobs'::regclass`;
    expect([...routines]).toEqual([
      { name: "collect_workspace_content_garbage_v1", definer: true, owner: table!.owner },
      { name: "workspace_content_garbage_candidates_v1", definer: true, owner: table!.owner },
    ]);

    const owner = await workspace();
    await shared.admin`
      insert into workspace_content_blobs (account_id, workspace_id, digest, value, created_at)
      values (${owner.accountId}, ${owner.workspaceId}, ${"c".repeat(64)}, '2'::jsonb,
        now() - interval '1 hour')`;
    const pass = await collectSessionContentGarbagePass(client.db, {
      deadline: Date.now() + 60_000,
    });
    expect(pass.shared.available).toBe(true);
    expect(pass.shared.failed).toBe(0);
    expect(pass.shared.deleted).toBeGreaterThanOrEqual(1);
    expect(await sharedDigests(owner)).toEqual([]);
  });
});
