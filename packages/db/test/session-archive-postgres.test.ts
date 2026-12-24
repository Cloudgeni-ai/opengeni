import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql as drizzleSql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { rawRows } from "../src/database";
import { LOSSLESS_CONTENT_CODEC_VERSION, toPostgresLosslessJson } from "../src/lossless-json";
import * as schema from "../src/schema";
import {
  SESSION_ARCHIVE_EXPORT_TABLES,
  SESSION_ARCHIVE_PURGED_EVENT_TYPES,
  SESSION_ARCHIVE_PURGE_TABLES,
  SessionArchivedError,
  abandonSessionArchive,
  abandonSessionArchiveAttempt,
  applySessionTurnSettlement,
  beginSessionArchive,
  bootstrapWorkspace,
  claimSessionArchiveObjectDeletions,
  claimSessionWorkForAttempt,
  completeSessionArchive,
  completeSessionArchiveObjectDeletion,
  countSessionsIdleFor,
  createDb,
  createScheduledTask,
  createSession,
  deleteSessionTreeIfQuiescent,
  getSession,
  listSessionArchiveCandidates,
  persistModelContextSnapshot,
  purgeArchivedSessionContent,
  readSessionArchiveTablePages,
  readSessionArchiveTranscriptEvents,
  readSessionEventStorageGapEnd,
  requestSessionArchive,
  SESSION_ARCHIVE_STORE_AFTER_SECONDS,
  SessionArchiveBlockedError,
  sessionArchiveExportSql,
  sessionArchiveTranscriptEvent,
  setSessionKeepLive,
  submitHumanPromptInTransaction,
  unarchiveSession,
  undoSessionArchive,
  updateWorkspaceSettings,
  withRlsContext,
  withWorkspaceSessionActivityRls,
  type Database,
  type SessionArchiveExportTable,
  type SessionArchiveIdlePolicy,
  type SessionArchiveManifest,
  type SessionArchiveScope,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const IDLE_SECONDS = 30 * 24 * 60 * 60;
/** A deployment that archives after thirty days and lets no workspace wait longer. */
const IDLE = { idleSeconds: IDLE_SECONDS, maxIdleSeconds: IDLE_SECONDS };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-archive");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function send(scope: SessionArchiveScope, subjectId: string, text: string) {
  return withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        ...scope,
        subjectId,
        actor: { type: "human", subjectId },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text,
        resources: [],
        source: "user",
        reasoningEffortFallback: "medium",
      }),
    ),
  );
}

/** A session with one settled turn, purgeable content, and timestamps backdated past the idle period. */
async function idleSession(options: { backdateDays?: number } = {}) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Session archive",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Session archive",
    subjectId: `subject-${suffix}`,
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
    sandboxBackend: "none" as const,
  });
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
  };
  await send(scope, grant.subjectId, "Summarize the plan");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  await persistModelContextSnapshot(client.db, {
    ...scope,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    snapshot: {
      version: 1,
      capturedAt: new Date().toISOString(),
      source: "model_request",
      requestIndex: 1,
      instructions: "Be helpful.",
      providerRequest: { provider: "openai", body: '{"input":[]}', parts: [] },
      layers: [],
      tools: [],
      skills: [],
      tokens: { instructions: 3, tools: 0, prefix: 3 },
    },
  });
  await applySessionTurnSettlement(client.db, scope.workspaceId, {
    sessionId: session.id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [
      { type: "agent.message.delta", payload: { delta: "The plan" } },
      { type: "agent.model.request", payload: { model: "scripted-model", phase: "response" } },
      { type: "agent.message.completed", payload: { text: "The plan is ready." } },
      { type: "turn.completed", payload: { output: "The plan is ready." } },
    ],
  });
  await shared.admin`insert into session_history_items
    (id, account_id, workspace_id, session_id, turn_id, position, item, created_at, active)
    values (${crypto.randomUUID()}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
      ${claimed.turn.id}, 1, ${shared.admin.json({ type: "message", role: "assistant" })}, now(), true)`;
  const days = options.backdateDays ?? 45;
  // Simulate elapsed time only: bypass activity triggers for this fixture write.
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update session_turns set created_at = created_at - make_interval(days => ${days}),
        updated_at = updated_at - make_interval(days => ${days})
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    await sql`update sessions set created_at = created_at - make_interval(days => ${days}),
        updated_at = updated_at - make_interval(days => ${days})
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;
    // Its workflow got every wake long ago.
    await sql`update session_workflow_wake_outbox set delivered_revision = wake_revision
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
  });
  return { scope, subjectId: grant.subjectId };
}

async function countRows(table: string, scope: SessionArchiveScope): Promise<number> {
  const [row] = await shared.admin.unsafe(
    `select count(*)::int as count from ${table} where workspace_id = $1 and session_id = $2`,
    [scope.workspaceId, scope.sessionId],
  );
  return (row as unknown as { count: number }).count;
}

async function exportAll(
  db: Database,
  scope: SessionArchiveScope,
  spec: SessionArchiveExportTable,
  pageRows: number,
): Promise<string[][]> {
  const pages: string[][] = [];
  for await (const rows of readSessionArchiveTablePages(db, scope, spec, { pageRows })) {
    pages.push(rows);
  }
  return pages;
}

function exportSpec(table: string): SessionArchiveExportTable {
  return SESSION_ARCHIVE_EXPORT_TABLES.find((spec) => spec.table === table)!;
}

type PlanNode = {
  "Node Type": string;
  "Index Cond"?: string;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
};

/**
 * EXPLAIN ANALYZE as the application role under the session's RLS context,
 * with the planner's own choices: the point is whether the page's bound is an
 * index condition or a filter applied after the policy.
 */
async function explainUnderRls(db: Database, scope: SessionArchiveScope, query: SQL) {
  const [row] = await withRlsContext(db, scope, async (scoped) =>
    rawRows<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
      scoped,
      drizzleSql`explain (analyze, format json) ${query}`,
    ),
  );
  const nodes: PlanNode[] = [];
  const walk = (node: PlanNode) => {
    nodes.push(node);
    node.Plans?.forEach(walk);
  };
  walk(row!["QUERY PLAN"][0].Plan);
  return {
    indexConds: nodes.flatMap((node) => (node["Index Cond"] ? [node["Index Cond"]] : [])),
    rowsRemoved: nodes.reduce((sum, node) => sum + (node["Rows Removed by Filter"] ?? 0), 0),
  };
}

function manifest(keys: string[]): SessionArchiveManifest {
  return {
    format: "opengeni.session-archive",
    version: 1,
    objectKeys: keys,
    bundle: { key: keys[0]!, bytes: 10, sha256: "a".repeat(64) },
    transcript: { key: keys[1]!, bytes: 5, sha256: "b".repeat(64), events: 3 },
    sha256: "a".repeat(64),
    rowCounts: {},
    createdAt: new Date().toISOString(),
  };
}

describe("idle-session archive lifecycle", () => {
  test("archives an idle session, refuses new work, purges bulky content and keeps the readable timeline", async () => {
    const { scope, subjectId } = await idleSession();
    const candidates = await listSessionArchiveCandidates(client.db, {
      ...IDLE,
      limit: 100,
    });
    expect(candidates.map((candidate) => candidate.sessionId)).toContain(scope.sessionId);

    const keys = [`archive/${scope.sessionId}/bundle`, `archive/${scope.sessionId}/transcript`];
    expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(true);
    expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(false);
    await expect(send(scope, subjectId, "one more thing")).rejects.toBeInstanceOf(
      SessionArchivedError,
    );

    // Every export table is readable for the bundle while archiving.
    // A fresh pool: no connection carries a human subject from earlier calls,
    // like the archive worker's own pool.
    const exporter = createDb(shared.appUrl);
    const exported: Record<string, number> = {};
    for (const spec of SESSION_ARCHIVE_EXPORT_TABLES) {
      const rows = (await exportAll(exporter.db, scope, spec, 1000)).flat();
      exported[spec.table] = rows.length;
      for (const row of rows) expect(typeof JSON.parse(row)).toBe("object");
      // The rendering carries exactly the values jsonb would, column for column.
      const order = spec.keys.map((key) => `t."${key.column}"`).join(", ");
      const reference = await shared.admin.unsafe(
        `select to_jsonb(t)::text as row from "${spec.table}" t
          where t.workspace_id = $1 and t.session_id = $2 order by ${order} limit 1000`,
        [scope.workspaceId, scope.sessionId],
      );
      expect(rows.map((row) => JSON.parse(row))).toEqual(
        reference.map((row) => JSON.parse((row as unknown as { row: string }).row)),
      );
      // Paging one row at a time yields the same rows: the keyset is unique
      // and each cursor resumes exactly after the last row.
      expect((await exportAll(exporter.db, scope, spec, 1)).flat()).toEqual(rows);
    }
    expect(exported.session_events).toBeGreaterThan(3);
    expect(exported.session_history_items).toBeGreaterThanOrEqual(1);
    expect(exported.session_attempt_model_context_snapshots).toBe(1);
    expect(exported.session_turns).toBeGreaterThanOrEqual(1);
    // Visible only to the initiating human under RLS, yet part of the bundle.
    expect(exported.preference_registry_snapshots).toBe(1);
    await exporter.close();

    const transcript = await readSessionArchiveTranscriptEvents(client.db, scope, {
      afterSequence: 0,
      limit: 1000,
    });
    expect(transcript.some((event) => event.type === "agent.message.completed")).toBe(true);
    expect(transcript.some((event) => event.type === "agent.message.delta")).toBe(false);

    // Purge refuses until the archive is verified and recorded.
    await expect(
      purgeArchivedSessionContent(client.db, scope, { batchSize: 100 }),
    ).rejects.toThrow();
    expect(await completeSessionArchive(client.db, scope, manifest(keys))).toBe(true);
    let step = await purgeArchivedSessionContent(client.db, scope, { batchSize: 1 });
    while (!step.complete)
      step = await purgeArchivedSessionContent(client.db, scope, { batchSize: 1 });

    for (const table of SESSION_ARCHIVE_PURGE_TABLES.filter((name) => name !== "session_events")) {
      expect(await countRows(table, scope)).toBe(0);
    }
    const remaining = await shared.admin`select type from session_events
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    const types = remaining.map((row) => row.type as string);
    expect(types).toContain("agent.message.completed");
    expect(types).toContain("turn.completed");
    expect(types).not.toContain("agent.message.delta");
    expect(types).not.toContain("agent.model.request");
    expect(await countRows("session_turns", scope)).toBeGreaterThanOrEqual(1);

    // Readers learn which missing sequences storage omits on purpose.
    const kept = (
      await shared.admin`select sequence from session_events
        where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
        order by sequence`
    ).map((row) => Number(row.sequence));
    const [lastSequence] = await shared.admin`select last_sequence from session_event_cursors
      where session_id = ${scope.sessionId}`;
    for (const [index, sequence] of kept.entries()) {
      const next = kept[index + 1];
      expect(
        await readSessionEventStorageGapEnd(
          client.db,
          scope.workspaceId,
          scope.sessionId,
          sequence,
        ),
      ).toBe(next === undefined ? Number(lastSequence!.last_sequence) : next - 1);
    }

    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
    expect(session?.retention?.archive?.archivedAt).toBeString();

    // The setting cannot change once archived, and work is still refused.
    expect((await setSessionKeepLive(client.db, { ...scope, keepLive: true })).status).toBe(
      "archived",
    );
    await expect(send(scope, subjectId, "still there?")).rejects.toBeInstanceOf(
      SessionArchivedError,
    );

    // A recorded archive is permanent, even for a direct writer.
    // postgres.js queries are lazy thenables; run it inside a real promise.
    const reopen = async () => {
      await shared.admin`update sessions set content_archive_state = null,
          content_archive_started_at = null, content_archived_at = null, content_archive = null,
          content_archive_purged_at = null
        where id = ${scope.sessionId}`;
    };
    await expect(reopen()).rejects.toThrow(/SESSION_ARCHIVED_READ_ONLY/);

    // Deleting the session queues its archive objects for deletion.
    expect(
      (
        await deleteSessionTreeIfQuiescent(client.db, {
          workspaceId: scope.workspaceId,
          subjectId,
          sessionId: scope.sessionId,
        })
      ).status,
    ).toBe("deleted");
    const claims = await claimSessionArchiveObjectDeletions(client.db, {
      claimTimeoutSeconds: 600,
      limit: 1000,
    });
    expect(
      claims
        .filter((claim) => claim.sessionId === scope.sessionId)
        .map((c) => c.objectKey)
        .sort(),
    ).toEqual([...keys].sort());
    for (const key of keys)
      expect(await completeSessionArchiveObjectDeletion(client.db, key)).toBe(true);
  }, 120_000);

  test("keep-live, recent activity and pending human input keep a session live", async () => {
    const kept = await idleSession();
    expect((await setSessionKeepLive(client.db, { ...kept.scope, keepLive: true })).status).toBe(
      "updated",
    );
    const recent = await idleSession({ backdateDays: 3 });
    const waiting = await idleSession();
    await shared.admin`insert into session_human_input_requests
      (id, account_id, workspace_id, session_id, turn_id, turn_generation, creation_attempt_id,
       tool_call_id, status, questions, allow_skip, created_at, updated_at)
      select ${crypto.randomUUID()}, t.account_id, t.workspace_id, t.session_id, t.id, t.execution_generation,
        t.active_attempt_id, 'call-1', 'pending', '[]'::jsonb, true, now(), now()
      from session_turns t where t.workspace_id = ${waiting.scope.workspaceId}
        and t.session_id = ${waiting.scope.sessionId} limit 1`.catch(() => undefined);
    const eligible = await idleSession();
    // Bulk maintenance can touch updated_at on every row; that is not activity.
    const touched = await idleSession();
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set updated_at = now() where id = ${touched.scope.sessionId}`;
    });
    // Bookkeeping events appended to an idle session are not activity either;
    // a new or advanced turn is.
    const noted = await idleSession();
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update session_events set created_at = now()
        where session_id = ${noted.scope.sessionId}
          and sequence = (select last_sequence from session_event_cursors
            where session_id = ${noted.scope.sessionId})`;
    });
    const spoke = await idleSession();
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update session_turns set updated_at = now() where session_id = ${spoke.scope.sessionId}`;
    });

    const ids = (await listSessionArchiveCandidates(client.db, { ...IDLE, limit: 100 })).map(
      (candidate) => candidate.sessionId,
    );
    expect(ids).toContain(eligible.scope.sessionId);
    expect(ids).toContain(touched.scope.sessionId);
    expect(ids).toContain(noted.scope.sessionId);
    expect(ids).not.toContain(spoke.scope.sessionId);
    expect(ids).not.toContain(kept.scope.sessionId);
    expect(ids).not.toContain(recent.scope.sessionId);
    const [pending] =
      await shared.admin`select count(*)::int as count from session_human_input_requests
      where session_id = ${waiting.scope.sessionId} and status = 'pending'`;
    if ((pending as { count: number }).count > 0)
      expect(ids).not.toContain(waiting.scope.sessionId);
  }, 120_000);

  test("each workspace's own idle time decides, up to the deployment's current maximum", async () => {
    const day = 24 * 60 * 60;
    const policy = { idleSeconds: IDLE_SECONDS, maxIdleSeconds: 90 * day };
    // Idle for 45 days, 45 days, 45 days and 10 days, in four workspaces.
    const [standard, longer, shorter, shorterActive] = [
      await idleSession(),
      await idleSession(),
      await idleSession({ backdateDays: 10 }),
      await idleSession({ backdateDays: 10 }),
    ];
    const setDays = async (scope: SessionArchiveScope, sessionArchiveIdleDays: unknown) =>
      await updateWorkspaceSettings(client.db, scope.workspaceId, { sessionArchiveIdleDays });
    const mine = new Set(
      [standard, longer, shorter, shorterActive].map((chat) => chat.scope.sessionId),
    );
    const listed = async (idle: SessionArchiveIdlePolicy) =>
      new Set(
        (await listSessionArchiveCandidates(client.db, { ...idle, limit: 100 }))
          .map((row) => row.sessionId)
          .filter((id) => mine.has(id)),
      );
    await setDays(longer.scope, 60);
    await setDays(shorter.scope, 7);
    await setDays(shorterActive.scope, 14);
    expect(await listed(policy)).toEqual(
      new Set([standard.scope.sessionId, shorter.scope.sessionId]),
    );

    // The recheck under the chat's lock uses the same value.
    const begin = async (scope: SessionArchiveScope, idle: SessionArchiveIdlePolicy) =>
      await beginSessionArchive(client.db, scope, {
        ...idle,
        objectKeys: [`archive/${scope.sessionId}/a`, `archive/${scope.sessionId}/b`],
      });
    expect(await begin(longer.scope, policy)).toBe(false);
    expect(await begin(shorterActive.scope, policy)).toBe(false);
    expect(await begin(shorter.scope, policy)).toBe(true);

    // The previous release's worker sends no maximum: it follows the longer time too.
    const previous = await rawRows<{ session_id: string }>(
      client.db,
      drizzleSql`select session_id from opengeni_private.session_archive_candidates(
        ${IDLE_SECONDS}, 1, ${longer.scope.sessionId}::uuid)`,
    );
    expect(previous).toEqual([]);

    // Lowering the maximum takes effect without touching the stored value.
    const lowered = { idleSeconds: IDLE_SECONDS, maxIdleSeconds: 40 * day };
    expect(await listed(lowered)).toEqual(
      new Set([standard.scope.sessionId, longer.scope.sessionId]),
    );
    expect(await begin(longer.scope, lowered)).toBe(true);

    // A workspace without its own time follows the standard when that changes.
    expect(await listed({ idleSeconds: 60 * day, maxIdleSeconds: 90 * day })).toEqual(new Set());
    await setDays(shorterActive.scope, null);
    expect(await listed({ idleSeconds: 9 * day, maxIdleSeconds: 9 * day })).toEqual(
      new Set([standard.scope.sessionId, shorterActive.scope.sessionId]),
    );
    // A stored value the setting never accepts counts as unset.
    for (const invalid of [0, -5, 2.5, 1e6, "soon", { days: 1 }]) {
      await setDays(shorterActive.scope, invalid);
      expect(await listed(policy)).toEqual(new Set([standard.scope.sessionId]));
    }
  });

  test("the preview counts the chats a shorter time would archive, private ones included", async () => {
    const { scope } = await idleSession({ backdateDays: 10 });
    const count = async (days: number) =>
      await countSessionsIdleFor(client.db, scope, days * 24 * 60 * 60);
    expect(await count(7)).toEqual({ chats: 1, more: false });
    expect(await count(14)).toEqual({ chats: 0, more: false });
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set visibility = 'user_private', owner_organization_membership_id = ${crypto.randomUUID()}, owner_subject_id = 'someone' where id = ${scope.sessionId}`;
    });
    expect(await count(7)).toEqual({ chats: 1, more: false });
    await setSessionKeepLive(client.db, { ...scope, keepLive: true });
    expect(await count(7)).toEqual({ chats: 0, more: false });
  });

  test("the preview leaves out sub-chats and chats used since", async () => {
    const { scope } = await idleSession({ backdateDays: 10 });
    const child = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "part of it",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      parentSessionId: scope.sessionId,
    });
    await backdoor(
      (sql) => sql`update sessions set status = 'idle', created_at = now() - interval '10 days'
        where id = ${child.id}`,
    );
    const count = async () => await countSessionsIdleFor(client.db, scope, 7 * 24 * 60 * 60);
    expect(await count()).toEqual({ chats: 1, more: false });
    await backdoor(
      (sql) => sql`update session_turns set updated_at = now() - interval '6 days'
        where session_id = ${scope.sessionId}`,
    );
    expect(await count()).toEqual({ chats: 0, more: false });
  });

  /** Listed for storing now, and still so in the recheck under its lock. */
  const taken = async (scope: SessionArchiveScope, idle: SessionArchiveIdlePolicy = IDLE) => {
    const rows = await listSessionArchiveCandidates(client.db, { ...idle, limit: 100 });
    const listed = rows.some((row) => row.sessionId === scope.sessionId);
    const [rechecked] = await rawRows<{ session_id: string }>(
      client.db,
      drizzleSql`select session_id from opengeni_private.session_archive_candidates(
        ${idle.idleSeconds}, 1, ${scope.sessionId}::uuid)`,
    );
    return { listed, rechecked: rechecked !== undefined };
  };

  test("an old chat a person just archived is stored only once Undo has ended", async () => {
    const { scope, subjectId } = await idleSession();
    const archivedAgo = async (seconds: number) =>
      await requestSessionArchive(
        client.db,
        { ...scope, subjectId },
        new Date(Date.now() - seconds * 1_000),
      );
    await archivedAgo(2);
    expect(await taken(scope)).toEqual({ listed: false, rechecked: false });
    expect(await unarchiveSession(client.db, scope)).toMatchObject({ outcome: "undone" });
    await archivedAgo(20);
    expect(await taken(scope)).toEqual({ listed: true, rechecked: true });
  });

  test("storing never starts while Undo is still accepted", async () => {
    const { scope, subjectId } = await idleSession();
    // Within the last second Undo accepts. Asked again when a slow database
    // let that second pass before it answered.
    const undoLeftMs = 900;
    let archivedAt: Date;
    let answer: Awaited<ReturnType<typeof taken>>;
    do {
      const now = new Date();
      archivedAt = new Date(
        now.getTime() - SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000 + undoLeftMs,
      );
      await backdoor(
        (sql) => sql`update sessions set archived_at = null where id = ${scope.sessionId}`,
      );
      await requestSessionArchive(client.db, { ...scope, subjectId }, archivedAt);
      answer = await taken(scope);
    } while (Date.now() - archivedAt.getTime() >= SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000);
    expect(answer).toEqual({ listed: false, rechecked: false });
    const lastMoment = new Date(archivedAt.getTime() + SESSION_ARCHIVE_STORE_AFTER_SECONDS * 1_000);
    expect(await undoSessionArchive(client.db, scope, lastMoment)).toBe(true);
  });

  test("an old chat brought back by Undo or Restore stays live for a whole idle period", async () => {
    for (const [archivedAgoMs, outcome] of [
      [2_000, "undone"],
      [60_000, "restored"],
    ] as const) {
      const { scope, subjectId } = await idleSession();
      expect(await taken(scope)).toEqual({ listed: true, rechecked: true });
      await requestSessionArchive(
        client.db,
        { ...scope, subjectId },
        new Date(Date.now() - archivedAgoMs),
      );
      expect(await unarchiveSession(client.db, scope)).toMatchObject({ outcome });
      expect(await taken(scope)).toEqual({ listed: false, rechecked: false });
      // Left alone for another idle period, it is archived as any other chat.
      await backdoor(
        (sql) => sql`update sessions
          set content_restore_requested_at = content_restore_requested_at - interval '45 days'
          where id = ${scope.sessionId}`,
      );
      expect(await taken(scope)).toEqual({ listed: true, rechecked: true });
    }
  });

  test("the refusal names an untitled chat by its first message, also one with unusual characters", async () => {
    const { scope, subjectId } = await idleSession();
    // PostgreSQL text holds no NUL, so each is stored as a longer escape: the
    // first words lie past the part that is read of an ordinary message.
    const message = `${"\0".repeat(1_000)}Plan the spring newsletter\n${"Details. ".repeat(2_000)}`;
    const child = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: message,
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      parentSessionId: scope.sessionId,
    });
    await setSessionKeepLive(client.db, { ...scope, sessionId: child.id, keepLive: true });
    const refusal = await requestSessionArchive(client.db, { ...scope, subjectId }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(SessionArchiveBlockedError);
    expect((refusal as SessionArchiveBlockedError).blockers).toContainEqual({
      kind: "keep_live",
      sessionId: child.id,
      title: "Plan the spring newsletter",
    });
  });

  test("chats people archived are listed before idle ones, however old those are", async () => {
    const older = await idleSession({ backdateDays: 400 });
    const archived = await idleSession({ backdateDays: 1 });
    await requestSessionArchive(
      client.db,
      { ...archived.scope, subjectId: archived.subjectId },
      new Date(Date.now() - 60_000),
    );
    const ids = (await listSessionArchiveCandidates(client.db, { ...IDLE, limit: 100 })).map(
      (row) => row.sessionId,
    );
    expect(ids).toContain(older.scope.sessionId);
    expect(ids).toContain(archived.scope.sessionId);
    expect(ids.indexOf(archived.scope.sessionId)).toBeLessThan(ids.indexOf(older.scope.sessionId));
  });

  test("no setting archives a chat used within the last hour", async () => {
    const minute = { idleSeconds: 60, maxIdleSeconds: 60 };
    const usedAgo = async (minutes: number) => {
      const { scope } = await idleSession({ backdateDays: 0 });
      await backdoor(async (sql) => {
        const at = sql`now() - make_interval(mins => ${minutes})`;
        await sql`update session_turns set created_at = ${at}, updated_at = ${at}
          where session_id = ${scope.sessionId}`;
        await sql`update sessions set created_at = ${at} where id = ${scope.sessionId}`;
      });
      return scope;
    };
    expect(await taken(await usedAgo(30), minute)).toEqual({ listed: false, rechecked: false });
    expect(await taken(await usedAgo(90), minute)).toEqual({ listed: true, rechecked: true });
  });

  test("a maximum below the standard counts as the standard", async () => {
    const lower = { idleSeconds: IDLE_SECONDS, maxIdleSeconds: 20 * 24 * 60 * 60 };
    const begin = async (scope: SessionArchiveScope) =>
      await beginSessionArchive(client.db, scope, {
        ...lower,
        objectKeys: [`archive/${scope.sessionId}/a`],
      });
    // Idle for longer than the maximum, not yet for the standard.
    const standard = await idleSession({ backdateDays: 25 });
    expect((await taken(standard.scope, lower)).listed).toBe(false);
    expect(await begin(standard.scope)).toBe(false);
    // A longer time of the workspace's own is held to the standard.
    const longer = await idleSession({ backdateDays: 45 });
    await updateWorkspaceSettings(client.db, longer.scope.workspaceId, {
      sessionArchiveIdleDays: 60,
    });
    expect((await taken(longer.scope, lower)).listed).toBe(true);
    expect(await begin(longer.scope)).toBe(true);
  });

  test("a person archives a kept chat by confirming it, and it stays kept until turned off", async () => {
    const { scope, subjectId } = await idleSession();
    const chat = async () => (await getSession(client.db, scope.workspaceId, scope.sessionId))!;
    await setSessionKeepLive(client.db, { ...scope, keepLive: true });
    const refusal = await requestSessionArchive(client.db, { ...scope, subjectId }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(SessionArchiveBlockedError);
    // Untitled: named as the chat list names it, by its first message.
    expect((refusal as SessionArchiveBlockedError).blockers).toEqual([
      { kind: "keep_live", sessionId: scope.sessionId, title: "initial" },
    ]);
    // Confirming another chat does not cover this one.
    await expect(
      requestSessionArchive(client.db, {
        ...scope,
        subjectId,
        confirmKeepLive: [crypto.randomUUID()],
      }),
    ).rejects.toBeInstanceOf(SessionArchiveBlockedError);

    const archive = async (at?: Date) =>
      await requestSessionArchive(
        client.db,
        { ...scope, subjectId, confirmKeepLive: [scope.sessionId] },
        at,
      );
    const keptAndNotTaken = async () => {
      expect(await chat()).toMatchObject({ archived: false, retention: { keepLive: true } });
      expect(await taken(scope)).toEqual({ listed: false, rechecked: false });
    };
    await archive();
    expect(await unarchiveSession(client.db, scope)).toMatchObject({ outcome: "undone" });
    await keptAndNotTaken();

    // Past Undo but not stored yet.
    const earlier = new Date(Date.now() - 60_000);
    await archive(earlier);
    expect(await unarchiveSession(client.db, scope)).toMatchObject({ outcome: "restored" });
    await keptAndNotTaken();

    // Stored although it is kept: a person archived it. The mark stays.
    await archive(earlier);
    expect(await taken(scope)).toEqual({ listed: true, rechecked: true });
    expect(
      await beginSessionArchive(client.db, scope, {
        ...IDLE,
        objectKeys: [`archive/${scope.sessionId}/a`, `archive/${scope.sessionId}/b`],
      }),
    ).toBe(true);
    expect((await chat()).retention).toMatchObject({
      keepLive: true,
      archive: { state: "archiving" },
    });
  });

  test("Archive refuses a chat a repeating automation runs in, and retires one-time ones", async () => {
    const day = { type: "interval", everySeconds: 86_400 } as const;
    const once = { type: "once", runAt: "2099-01-01T09:00:00Z", timeZone: "UTC" } as const;
    const manual = { type: "manual" } as const;
    const cases: Array<{
      name: string;
      schedule: typeof day | typeof once | typeof manual;
      runMode?: "existing_session" | "reusable_session" | "new_session_per_run";
      /** An event automation's own "once"; absent for a plain schedule. */
      event?: { once: boolean };
      refused: boolean;
    }> = [
      { name: "a repeating schedule", schedule: day, refused: true },
      { name: "a one-time schedule", schedule: once, refused: false },
      { name: "a repeating event", schedule: manual, event: { once: false }, refused: true },
      { name: "a one-time event", schedule: manual, event: { once: true }, refused: false },
      { name: "a manual run", schedule: manual, refused: true },
      { name: "its own chat", schedule: day, runMode: "reusable_session", refused: true },
      { name: "its own chat once", schedule: once, runMode: "reusable_session", refused: true },
      { name: "new chats", schedule: day, runMode: "new_session_per_run", refused: false },
    ];
    const answers: Record<string, boolean> = {};
    for (const { name, schedule, runMode = "existing_session", event } of cases) {
      const { scope, subjectId } = await idleSession({ backdateDays: 1 });
      const task = await createScheduledTask(client.db, {
        accountId: scope.accountId,
        workspaceId: scope.workspaceId,
        name,
        status: "active",
        schedule,
        temporalScheduleId: crypto.randomUUID(),
        runMode,
        overlapPolicy: "skip",
        ...(runMode === "existing_session" ? { targetSessionId: scope.sessionId } : {}),
        agentConfig: { prompt: "Review", resources: [], tools: [], metadata: {} },
        createdBy: { kind: "service", subjectId: "scheduler" },
        metadata: {},
      });
      if (runMode === "reusable_session")
        await backdoor(
          (sql) => sql`update scheduled_tasks set reusable_session_id = ${scope.sessionId}
            where id = ${task.id}`,
        );
      if (event)
        await backdoor(
          (sql) => sql`insert into scheduled_task_event_settings
            (task_id, account_id, workspace_id, once)
            values (${task.id}, ${scope.accountId}, ${scope.workspaceId}, ${event.once})`,
        );
      answers[name] = await requestSessionArchive(client.db, { ...scope, subjectId }).then(
        () => false,
        (error: unknown) =>
          error instanceof SessionArchiveBlockedError &&
          error.blockers.some((blocker) => blocker.kind === "scheduled_task"),
      );
    }
    expect(answers).toEqual(Object.fromEntries(cases.map((each) => [each.name, each.refused])));
  });

  test("an abandoned archive returns the session to live and queues its planned objects", async () => {
    const { scope, subjectId } = await idleSession();
    const keys = [`archive/${scope.sessionId}/partial`];
    expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(true);
    expect(await abandonSessionArchive(client.db, scope)).toBe(true);
    expect(await abandonSessionArchive(client.db, scope)).toBe(false);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive).toBeNull();
    await send(scope, subjectId, "back to work");
    const claims = await claimSessionArchiveObjectDeletions(client.db, {
      claimTimeoutSeconds: 600,
      limit: 1000,
    });
    expect(claims.map((claim) => claim.objectKey)).toContain(keys[0]!);
  }, 120_000);

  test("an archive attempt that was replaced can neither complete nor abandon the newer one", async () => {
    const { scope } = await idleSession();
    const keys = (attempt: string) => [
      `archive/${scope.sessionId}/${attempt}/bundle`,
      `archive/${scope.sessionId}/${attempt}/transcript`,
    ];
    const begin = async (attempt: string) =>
      await beginSessionArchive(client.db, scope, {
        ...IDLE,
        objectKeys: keys(attempt),
      });
    expect(await begin("stalled")).toBe(true);
    // Recovery gives up on the stalled attempt and a second one starts.
    expect(await abandonSessionArchive(client.db, scope)).toBe(true);
    expect(await begin("current")).toBe(true);

    expect(await completeSessionArchive(client.db, scope, manifest(keys("stalled")))).toBe(false);
    expect(await abandonSessionArchiveAttempt(client.db, scope, keys("stalled"))).toBe(false);
    const queued = (
      await claimSessionArchiveObjectDeletions(client.db, { claimTimeoutSeconds: 600, limit: 1000 })
    ).map((claim) => claim.objectKey);
    expect(queued).toEqual(expect.arrayContaining(keys("stalled")));
    for (const key of keys("current")) expect(queued).not.toContain(key);

    expect(await completeSessionArchive(client.db, scope, manifest(keys("current")))).toBe(true);
    // Finished: not even its own attempt can abandon it any more.
    expect(await abandonSessionArchiveAttempt(client.db, scope, keys("current"))).toBe(false);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
  }, 120_000);

  test("an archive attempt abandons its own unfinished work", async () => {
    const { scope } = await idleSession();
    const keys = [`archive/${scope.sessionId}/own`];
    expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(true);
    expect(await abandonSessionArchiveAttempt(client.db, scope, keys)).toBe(true);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive).toBeNull();
  }, 120_000);

  test("purge completes around retained evidence and settles leftover pending tool output", async () => {
    const { scope } = await idleSession();
    const [turn] = await shared.admin`select id, execution_generation from session_turns
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId} limit 1`;
    const evidenceItem = crypto.randomUUID();
    const deliveredItem = crypto.randomUUID();
    const evidenceUpdate = crypto.randomUUID();
    const json = shared.admin.json;
    // Fixture only: a scheduled run's delivered occurrence (immutable evidence),
    // an ordinary delivered update, and a pending call that kept its event output.
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      for (const [id, position] of [
        [evidenceItem, 10],
        [deliveredItem, 11],
      ] as const)
        await sql`insert into session_history_items
          (id, account_id, workspace_id, session_id, turn_id, position, item, created_at, active)
          values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${turn!.id},
            ${position}, ${json({ type: "message", role: "user" })}, now(), true)`;
      for (const [id, kind, runId, itemId] of [
        [evidenceUpdate, "scheduled_occurrence", crypto.randomUUID(), evidenceItem],
        [crypto.randomUUID(), "agent_message", null, deliveredItem],
      ] as const)
        await sql`insert into session_system_updates
          (id, account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload,
            state, delivered_history_item_id, scheduled_task_run_id)
          values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${kind},
            ${id}, ${id}, 'update', ${json({ type: kind })}, 'delivered', ${itemId}, ${runId})`;
      await sql`insert into session_pending_tool_calls
        (account_id, workspace_id, session_id, turn_id, execution_generation, attempt_id, call_id,
          call_type, call_item, event_output, event_output_codec_version)
        values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${turn!.id},
          ${turn!.execution_generation}, ${crypto.randomUUID()}, 'call-1', 'function_call',
          ${json({ type: "function_call" })}, ${json({ value: "exact output" })}, 1)`;
    });

    const keys = [`archive/${scope.sessionId}/bundle`, `archive/${scope.sessionId}/transcript`];
    expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(true);
    expect(await completeSessionArchive(client.db, scope, manifest(keys))).toBe(true);
    let step = await purgeArchivedSessionContent(client.db, scope, { batchSize: 1 });
    while (!step.complete)
      step = await purgeArchivedSessionContent(client.db, scope, { batchSize: 1 });

    const [purged] = await shared.admin`select content_archive_purged_at from sessions
      where id = ${scope.sessionId}`;
    expect(purged!.content_archive_purged_at).not.toBeNull();
    const updates = await shared.admin`select id from session_system_updates
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    expect(updates.map((row) => row.id)).toEqual([evidenceUpdate]);
    const items = await shared.admin`select id from session_history_items
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    expect(items.map((row) => row.id)).toEqual([evidenceItem]);
    expect(await countRows("session_pending_tool_calls", scope)).toBe(0);
  }, 120_000);

  test("purge resumes at the table in progress and leaves exactly what restarting from the first table leaves", async () => {
    const restarted = await archivedSessionWithBulkContent();
    const resumed = await archivedSessionWithBulkContent();
    const before = await purgeTableCounts(resumed);
    let calls = 0;
    const wire = postgres(shared.appUrl, {
      max: 1,
      debug: (_connection, query) => {
        if (query.includes("purge_archived_session_content")) calls += 1;
      },
    });
    const observed = drizzle(wire, { schema }) as unknown as Database;
    try {
      // Every step starting again at the first table.
      let step = await purgeArchivedSessionContent(observed, restarted, { batchSize: 2 });
      while (!step.complete)
        step = await purgeArchivedSessionContent(observed, restarted, { batchSize: 2 });
      const restartCalls = calls;
      calls = 0;
      // Every step resuming at the table the previous step left unfinished.
      step = await purgeArchivedSessionContent(observed, resumed, { batchSize: 2 });
      while (!step.complete)
        step = await purgeArchivedSessionContent(observed, resumed, {
          batchSize: 2,
          fromTable: step.nextTable,
        });
      const resumeCalls = calls;

      expect(await remainingContent(resumed)).toEqual(await remainingContent(restarted));
      const after = await purgeTableCounts(resumed);
      // One call per full batch and one that finds the table short, for each
      // table once, then one confirming pass over every table.
      const expected =
        SESSION_ARCHIVE_PURGE_TABLES.reduce(
          (sum, table) => sum + Math.floor((before[table]! - after[table]!) / 2) + 1,
          0,
        ) + SESSION_ARCHIVE_PURGE_TABLES.length;
      expect(resumeCalls).toBe(expected);
      expect(restartCalls).toBeGreaterThan(resumeCalls);
      for (const scope of [restarted, resumed]) {
        const [row] = await shared.admin`select content_archive_purged_at from sessions
          where id = ${scope.sessionId}`;
        expect(row!.content_archive_purged_at).not.toBeNull();
      }
    } finally {
      await wire.end();
    }
  }, 120_000);

  test("a purge given an invalid fromTable starts at the first table and is not recorded complete", async () => {
    const scope = await archivedSessionWithBulkContent();
    let calls = 0;
    const wire = postgres(shared.appUrl, {
      max: 1,
      debug: (_connection, query) => {
        if (query.includes("purge_archived_session_content")) calls += 1;
      },
    });
    const observed = drizzle(wire, { schema }) as unknown as Database;
    try {
      for (const fromTable of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        -1,
        1.5,
        SESSION_ARCHIVE_PURGE_TABLES.length,
      ]) {
        calls = 0;
        const step = await purgeArchivedSessionContent(observed, scope, {
          batchSize: 1,
          fromTable,
        });
        // A call from the first table visits every table up to the one whose
        // full batch stopped it.
        expect({ fromTable, deleted: step.deleted, complete: step.complete, calls }).toEqual({
          fromTable,
          deleted: 1,
          complete: false,
          calls: step.nextTable + 1,
        });
        const [row] = await shared.admin`select content_archive_purged_at from sessions
          where id = ${scope.sessionId}`;
        expect(row!.content_archive_purged_at).toBeNull();
      }
    } finally {
      await wire.end();
    }
  }, 120_000);

  test("a purge that skipped the first table is not recorded complete even when nothing is left", async () => {
    const scope = await archivedSessionWithBulkContent();
    expect(await countRows(SESSION_ARCHIVE_PURGE_TABLES[0], scope)).toBe(0);
    // Empty every table after the first without ever starting at the first.
    let step = await purgeArchivedSessionContent(client.db, scope, {
      batchSize: 100,
      fromTable: 1,
    });
    while (step.deleted > 0)
      step = await purgeArchivedSessionContent(client.db, scope, { batchSize: 100, fromTable: 1 });
    expect(step).toEqual({ deleted: 0, complete: false, nextTable: 0 });
    const [skipped] = await shared.admin`select content_archive_purged_at from sessions
      where id = ${scope.sessionId}`;
    expect(skipped!.content_archive_purged_at).toBeNull();

    // Only a pass from the first table records the purge complete.
    expect(await purgeArchivedSessionContent(client.db, scope, { batchSize: 100 })).toEqual({
      deleted: 0,
      complete: true,
      nextTable: 0,
    });
    const [purged] = await shared.admin`select content_archive_purged_at from sessions
      where id = ${scope.sessionId}`;
    expect(purged!.content_archive_purged_at).not.toBeNull();
  }, 120_000);
});

/**
 * An archived session with several purge batches in most tables, plus rows
 * the purge keeps: a scheduled run's evidence update and the item it delivered.
 */
async function archivedSessionWithBulkContent(): Promise<SessionArchiveScope> {
  const { scope } = await idleSession();
  const [turn] = await shared.admin`select id from session_turns
    where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId} limit 1`;
  const json = shared.admin.json;
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    const items: string[] = [];
    for (let position = 20; position < 33; position += 1) {
      const id = crypto.randomUUID();
      items.push(id);
      await sql`insert into session_history_items
        (id, account_id, workspace_id, session_id, turn_id, position, item, created_at, active)
        values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${turn!.id},
          ${position}, ${json({ type: "message", role: "user", position })}, now(), true)`;
    }
    // Five ordinary delivered updates, then the scheduled run's evidence.
    for (const [index, itemId] of items.slice(0, 6).entries()) {
      const id = crypto.randomUUID();
      const evidence = index === 5;
      await sql`insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload,
          state, delivered_history_item_id, scheduled_task_run_id)
        values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
          ${evidence ? "scheduled_occurrence" : "agent_message"}, ${id}, ${`update-${index}`},
          'update', ${json({ index })}, 'delivered', ${itemId},
          ${evidence ? crypto.randomUUID() : null})`;
    }
    for (let index = 0; index < 9; index += 1) {
      const digest = new Bun.CryptoHasher("sha256").update(`blob-${index}`).digest("hex");
      await sql`insert into session_content_blobs (account_id, workspace_id, session_id, digest, value)
        values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${digest},
          ${json({ text: `blob ${index}` })})`;
    }
    await sql`insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
        case when n % 4 = 0 then 'agent.message.completed' else 'agent.message.delta' end,
        jsonb_build_object('n', n)
      from (select max(sequence) as last from session_events
        where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
        generate_series(1, 15) n`;
  });
  const keys = [`archive/${scope.sessionId}/bundle`, `archive/${scope.sessionId}/transcript`];
  expect(await beginSessionArchive(client.db, scope, { ...IDLE, objectKeys: keys })).toBe(true);
  expect(await completeSessionArchive(client.db, scope, manifest(keys))).toBe(true);
  return scope;
}

async function purgeTableCounts(scope: SessionArchiveScope): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const table of SESSION_ARCHIVE_PURGE_TABLES) counts[table] = await countRows(table, scope);
  return counts;
}

/** Every purge table's remaining rows, by the columns two identical fixtures share. */
async function remainingContent(scope: SessionArchiveScope) {
  const where = { workspace: scope.workspaceId, session: scope.sessionId };
  return {
    counts: await purgeTableCounts(scope),
    events: await shared.admin`select sequence, type from session_events
      where workspace_id = ${where.workspace} and session_id = ${where.session} order by sequence`,
    items: await shared.admin`select position, item from session_history_items
      where workspace_id = ${where.workspace} and session_id = ${where.session} order by position`,
    updates: await shared.admin`select kind, dedupe_key, payload from session_system_updates
      where workspace_id = ${where.workspace} and session_id = ${where.session} order by dedupe_key`,
    blobs: await shared.admin`select digest from session_content_blobs
      where workspace_id = ${where.workspace} and session_id = ${where.session} order by digest`,
  };
}

/** Whether the idle archive would store this chat now (its locked recheck asks the same). */
async function qualifies(scope: SessionArchiveScope): Promise<boolean> {
  const rows = await rawRows<{ session_id: string }>(
    client.db,
    drizzleSql`select session_id from opengeni_private.session_archive_candidates(
      ${IDLE_SECONDS}, 1, ${scope.sessionId}::uuid)`,
  );
  return rows.length === 1;
}

/** Fixture state written directly, as earlier releases or settlements left it. */
async function backdoor(write: (sql: postgres.TransactionSql) => Promise<unknown>) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await write(sql);
  });
}

async function withGoal(scope: SessionArchiveScope, status: "active" | "paused" | "completed") {
  await backdoor(
    (sql) => sql`insert into session_goals (account_id, workspace_id, session_id, status, text)
      values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${status}, 'Ship it')`,
  );
}

async function withPendingUpdate(scope: SessionArchiveScope, kind: string) {
  const id = crypto.randomUUID();
  await backdoor(
    (sql) => sql`insert into session_system_updates
      (id, account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload, state)
      values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${kind}, ${id},
        ${`${kind}:${id}`}, 'update', ${sql.json({ type: kind })}, 'pending')`,
  );
}

async function withStatus(scope: SessionArchiveScope, status: "failed" | "idle") {
  await backdoor(
    (sql) => sql`update sessions set status = ${status}
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`,
  );
}

describe("what keeps an idle chat live", () => {
  test("an active goal keeps a chat live only while the chat can continue it", async () => {
    const pursuing = await idleSession();
    await withGoal(pursuing.scope, "active");
    // A failed turn stopped this chat; its goal row stays active so the next
    // message continues it, and every read shows it paused until then.
    const stopped = await idleSession();
    await withGoal(stopped.scope, "active");
    await withStatus(stopped.scope, "failed");
    const paused = await idleSession();
    await withGoal(paused.scope, "paused");

    expect(await qualifies(pursuing.scope)).toBe(false);
    expect(await qualifies(stopped.scope)).toBe(true);
    expect(await qualifies(paused.scope)).toBe(true);
    // The locked recheck admits it too, and the goal row is kept as it was.
    expect(
      await beginSessionArchive(client.db, stopped.scope, {
        ...IDLE,
        objectKeys: [`archive/${stopped.scope.sessionId}/bundle`],
      }),
    ).toBe(true);
    const [goal] = await shared.admin`select status from session_goals
      where session_id = ${stopped.scope.sessionId}`;
    expect((goal as { status: string }).status).toBe("active");
  }, 120_000);

  test("a child's notice keeps a chat live only when it would wake the chat", async () => {
    const chat = async (
      kind: string,
      parent: { goal?: "active" | "completed"; status?: "failed" } = {},
    ) => {
      const { scope } = await idleSession();
      if (parent.goal) await withGoal(scope, parent.goal);
      if (parent.status) await withStatus(scope, parent.status);
      await withPendingUpdate(scope, kind);
      return scope;
    };
    // Woken by it: the result or question a goal-less chat is waiting for,
    // a question to a chat whose goal is done, any notice the chat's active
    // goal is waiting for, and every input that is not a child's notice.
    const waking = [
      await chat("child_terminal_result"),
      await chat("child_requires_action"),
      await chat("child_requires_action", { goal: "completed" }),
      await chat("child_waiting_capacity", { goal: "active" }),
      await chat("agent_message", { goal: "completed" }),
      await chat("agent_message", { status: "failed" }),
    ];
    // Held for the next turn: a late result after the chat's goal completed,
    // notices only an active goal hears, deferred notices, and anything a
    // failed chat receives from its children.
    const held = [
      await chat("child_terminal_result", { goal: "completed" }),
      await chat("child_waiting_capacity", { goal: "completed" }),
      await chat("child_waiting_capacity"),
      await chat("child_progress"),
      await chat("child_paused"),
      await chat("child_requires_action_resolved"),
      await chat("child_terminal_result", { status: "failed" }),
      await chat("child_requires_action", { status: "failed" }),
    ];
    for (const scope of waking) expect(await qualifies(scope)).toBe(false);
    for (const scope of held) expect(await qualifies(scope)).toBe(true);
  }, 120_000);

  test("a chat a person archived still waits until its stop step settles every input", async () => {
    const archived = async (pending: boolean) => {
      const { scope } = await idleSession();
      await withGoal(scope, "completed");
      if (pending) await withPendingUpdate(scope, "child_terminal_result");
      await backdoor(
        (sql) => sql`update sessions set archived_at = now() - interval '1 minute'
          where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`,
      );
      return scope;
    };
    expect(await qualifies(await archived(true))).toBe(false);
    expect(await qualifies(await archived(false))).toBe(true);
  }, 120_000);

  test("a paused chat's parked turn keeps it live: Resume continues it", async () => {
    const { scope } = await idleSession();
    // Pause parks an interrupted turn `recovering` with the chat `idle`
    // (paused_recovery_settled); age alone is no intent to cancel it.
    await backdoor(async (sql) => {
      const [turn] = await sql`select id from session_turns
        where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
        order by position desc limit 1`;
      await sql`update session_turns set status = 'recovering', finished_at = null
        where id = ${(turn as { id: string }).id}`;
      await sql`update sessions set status = 'idle', active_turn_id = ${(turn as { id: string }).id},
          direct_control_state = 'paused', direct_pause_revision = control_version
        where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;
    });
    expect(await qualifies(scope)).toBe(false);
  }, 120_000);
});

describe("idle-session archive export reads", () => {
  test("every foreign key into a purged table is checked by an index seek", async () => {
    // Each purged row fires its referencing tables' foreign-key checks (a
    // deferred NO ACTION check, a cascade or a SET NULL). Each check filters by
    // the key columns alone, so it seeks only an index that leads with them;
    // otherwise every deleted row scans the referencing table's index or heap
    // across all workspaces.
    const references = await shared.admin<
      { constraint: string; referencing: string; columns: string[]; seekable: boolean }[]
    >`select c.conname::text as constraint, c.conrelid::regclass::text as referencing,
        array(select a.attname::text from unnest(c.conkey) k(attnum)
          join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum) as columns,
        exists (
          select 1 from pg_index i join pg_class ic on ic.oid = i.indexrelid
          join pg_am am on am.oid = ic.relam
          where i.indrelid = c.conrelid and i.indisvalid and am.amname = 'btree'
            -- The leading key column is a key column of the reference and is
            -- not only the tenant: the check binds it, so the index seeks.
            and i.indkey[0] = any(c.conkey)
            and (select a.attname from pg_attribute a
              where a.attrelid = c.conrelid and a.attnum = i.indkey[0])
              not in ('account_id', 'workspace_id')
            -- A partial index serves the check only when it keeps every
            -- non-null key, which the check's equality implies.
            and (i.indpred is null or pg_get_expr(i.indpred, i.indrelid) = any(array(
              select format('(%I IS NOT NULL)', a.attname) from unnest(c.conkey) k(attnum)
              join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum)))
        ) or exists (
          -- Or a tenant-led index whose next key column is a key column too.
          select 1 from pg_index i join pg_class ic on ic.oid = i.indexrelid
          join pg_am am on am.oid = ic.relam
          where i.indrelid = c.conrelid and i.indisvalid and am.amname = 'btree'
            and i.indpred is null and i.indnkeyatts >= 2
            and i.indkey[0] = any(c.conkey) and i.indkey[1] = any(c.conkey)
        ) as seekable
      from pg_constraint c
      where c.contype = 'f'
        and c.confrelid = any(${SESSION_ARCHIVE_PURGE_TABLES.map((table) => table as string)}::regclass[])
      order by 1`;
    expect(references.length).toBeGreaterThan(5);
    expect(references.filter((reference) => !reference.seekable)).toEqual([]);

    // The planner uses it: the deferred check of a purged history item binds
    // only delivered_history_item_id.
    const plan = await shared.admin.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return await tx<{ "QUERY PLAN": string }[]>`explain (costs off)
        select 1 from only session_system_updates x
        where ${crypto.randomUUID()}::uuid = delivered_history_item_id for key share of x`;
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "session_system_updates_delivered_history_item_idx",
    );
  });

  test("every export table pages by a unique id or seeks a single leakproof key", async () => {
    // Unique, non-partial btree indexes on a table, as ordered key column names.
    const uniqueIndexes = async (table: string) =>
      (
        await shared.admin<{ columns: string[] }[]>`select array(
            select a.attname::text from unnest(i.indkey) with ordinality k(attnum, ord)
            join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
            where k.ord <= i.indnkeyatts order by k.ord) as columns
          from pg_index i
          where i.indrelid = ${table}::regclass and i.indisunique and i.indpred is null`
      ).map((row) => row.columns.join(","));
    for (const spec of SESSION_ARCHIVE_EXPORT_TABLES) {
      // Read through its own archive-only definer.
      if (spec.table === "preference_registry_snapshots") continue;
      if (spec.idColumn) {
        // Each id page is a seek on the id's own unique index.
        const [column] = await shared.admin<
          { type: string }[]
        >`select format_type(atttypid, atttypmod) as type
          from pg_attribute where attrelid = ${spec.table}::regclass and attname = ${spec.idColumn}`;
        expect({ table: spec.table, type: column?.type }).toEqual({
          table: spec.table,
          type: "uuid",
        });
        expect({ table: spec.table, unique: await uniqueIndexes(spec.table) }).toEqual({
          table: spec.table,
          unique: expect.arrayContaining([spec.idColumn]),
        });
        continue;
      }
      // A keyset cursor only seeks on one leakproof column, so a keyset table has
      // exactly one key, unique within the session.
      expect({ table: spec.table, keys: spec.keys.length }).toEqual({ table: spec.table, keys: 1 });
      const key = spec.keys[0]!;
      expect({ table: spec.table, unique: await uniqueIndexes(spec.table) }).toEqual({
        table: spec.table,
        unique: expect.arrayContaining([`workspace_id,session_id,${key.column}`]),
      });
      const operators = await shared.admin`select o.oprname, p.proleakproof
          from pg_operator o join pg_proc p on p.oid = o.oprcode
          where o.oprname in ('=', '>', '>=')
            and o.oprleft = ${key.cast}::regtype and o.oprright = ${key.cast}::regtype`;
      expect({ table: spec.table, key: key.column, operators: operators.length }).toEqual({
        table: spec.table,
        key: key.column,
        operators: 3,
      });
      for (const operator of operators) {
        expect({ table: spec.table, key: key.column, leakproof: operator.proleakproof }).toEqual({
          table: spec.table,
          key: key.column,
          leakproof: true,
        });
      }
    }
  });

  test("a long session exports completely and in order, with every page an indexed read under RLS", async () => {
    const { scope } = await idleSession();
    const [turn] = await shared.admin<{ id: string }[]>`select id::text as id from session_turns
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId} limit 1`;
    const rows = 1_500;
    await shared.admin.begin(async (tx) => {
      // Fixture volume only: bypass activity triggers for these writes.
      await tx`set local session_replication_role = replica`;
      // Half the positions are fractional, as when items are inserted between others.
      await tx`insert into session_history_items
          (account_id, workspace_id, session_id, turn_id, position, item, active)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${turn!.id},
          1 + n / 2.0, jsonb_build_object('type', 'message', 'n', n), true
        from generate_series(1, ${rows}) n`;
      await tx`insert into session_events
          (account_id, workspace_id, session_id, turn_id, turn_association, sequence, type, payload, occurred_at)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${turn!.id}, 'current',
          b.base + n, 'agent.message.completed', jsonb_build_object('text', 'event ' || n), now()
        from generate_series(1, ${rows}) n,
          (select max(sequence) as base from session_events
            where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) b`;
      // Copies of the session's turn at later positions, so turns (ordered by
      // two keys) also need many pages.
      const turnColumns = (
        await tx<{ name: string }[]>`select column_name as name from information_schema.columns
          where table_schema = current_schema() and table_name = 'session_turns'
            and column_name not in ('id', 'position') and is_generated = 'NEVER'
          order by ordinal_position`
      ).map((row) => tx(row.name));
      const columnList = turnColumns.reduce(
        (list, column) => tx`${list}, ${column}`,
        tx`id, position`,
      );
      const copyList = turnColumns.reduce(
        (list, column) => tx`${list}, ${column}`,
        tx`gen_random_uuid(), position + n`,
      );
      await tx`insert into session_turns (${columnList})
        select ${copyList} from session_turns, generate_series(1, ${rows}) n
        where id = ${turn!.id}::uuid`;
    });
    await shared.admin`analyze session_history_items`;
    await shared.admin`analyze session_events`;
    await shared.admin`analyze session_turns`;
    const exporter = createDb(shared.appUrl);
    try {
      const history = exportSpec("session_history_items");
      const pages = await exportAll(exporter.db, scope, history, 100);
      expect(pages.every((page) => page.length > 0 && page.length <= 100)).toBe(true);
      const reference = await shared.admin<{ id: string }[]>`select id::text as id
        from session_history_items
        where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
        order by position, id`;
      expect(reference.length).toBeGreaterThan(rows);
      expect(pages.flat().map((row) => (JSON.parse(row) as { id: string }).id)).toEqual(
        reference.map((row) => row.id),
      );

      // Under the policy a numeric cursor is a filter after it: a late page
      // would re-read every earlier row. That is why history pages by id.
      const lastPosition = (JSON.parse(pages.at(-2)!.at(-1)!) as { position: number }).position;
      const numericCursor = await explainUnderRls(
        exporter.db,
        scope,
        sessionArchiveExportSql.keysetPage(scope, history, {
          after: [String(lastPosition), (JSON.parse(pages.at(-2)!.at(-1)!) as { id: string }).id],
          limit: 100,
        }),
      );
      expect(numericCursor.rowsRemoved).toBeGreaterThan(rows - 200);
      // The id page is a primary-key seek and filters nothing.
      const lastIds = reference.slice(-100).map((row) => row.id);
      const idPage = await explainUnderRls(
        exporter.db,
        scope,
        sessionArchiveExportSql.idPage(scope, history, lastIds),
      );
      expect(idPage.indexConds.some((cond) => cond.includes("id = ANY"))).toBe(true);
      expect(idPage.rowsRemoved).toBe(0);

      // Turns are ordered by (position, id): a two-key cursor would only bound
      // its first key, so they also page by id, in order, each page a seek.
      const turns = exportSpec("session_turns");
      const turnPages = await exportAll(exporter.db, scope, turns, 100);
      const turnReference = await shared.admin<{ id: string }[]>`select id::text as id
        from session_turns
        where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}
        order by position, id`;
      expect(turnReference.length).toBeGreaterThan(rows);
      expect(turnPages.flat().map((row) => (JSON.parse(row) as { id: string }).id)).toEqual(
        turnReference.map((row) => row.id),
      );
      const turnPage = await explainUnderRls(
        exporter.db,
        scope,
        sessionArchiveExportSql.idPage(
          scope,
          turns,
          turnReference.slice(-100).map((row) => row.id),
        ),
      );
      expect(turnPage.indexConds.some((cond) => cond.includes("id = ANY"))).toBe(true);
      expect(turnPage.rowsRemoved).toBe(0);

      // An integer keyset cursor is an index condition under the policy.
      const events = exportSpec("session_events");
      const [late] = await shared.admin<
        { sequence: number }[]
      >`select max(sequence) - 100 as sequence
        from session_events where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
      const eventPage = await explainUnderRls(
        exporter.db,
        scope,
        sessionArchiveExportSql.keysetPage(scope, events, {
          after: [String(late!.sequence)],
          limit: 100,
        }),
      );
      expect(eventPage.indexConds.some((cond) => cond.includes("sequence >"))).toBe(true);
      expect(eventPage.rowsRemoved).toBeLessThan(100);
      // And the whole table still exports completely through it.
      const eventRows = (await exportAll(exporter.db, scope, events, 200)).flat();
      expect(eventRows.length).toBe(await countRows("session_events", scope));

      // A row that disappears between the id list and its page fails the export.
      const iterator = readSessionArchiveTablePages(exporter.db, scope, history, { pageRows: 100 });
      expect((await iterator.next()).done).toBe(false);
      await shared.admin`delete from session_history_items where id = ${reference.at(-1)!.id}::uuid`;
      let failure: unknown;
      try {
        for (;;) if ((await iterator.next()).done) break;
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).toContain("the session changed while archiving");
    } finally {
      await exporter.close();
    }
  }, 120_000);

  test("transcript events made from exported event rows equal the transcript read in every time zone", async () => {
    const { scope } = await idleSession();
    const [turn] = await shared.admin`select id, execution_generation from session_turns
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId} limit 1`;
    const kept = [
      "agent.message.completed",
      "turn.completed",
      "user.message",
      "agent.toolCall.created",
    ];
    const types = [...SESSION_ARCHIVE_PURGED_EVENT_TYPES, ...kept];
    // Stored the way the lossless codec stores what PostgreSQL text cannot hold.
    const encoded = toPostgresLosslessJson({
      text: "nul \u0000, lone \ud800 and \u2028 survive",
      nested: { big: 2 ** 64, list: [1.5, -0, "x"], __proto__x: true },
    });
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      // 3,000 events across the bundle's 200-row pages and the old transcript's
      // 500-event pages, with times across a daylight-saving change, whole
      // seconds, and microseconds the millisecond Date truncates.
      await sql`insert into session_events (account_id, workspace_id, session_id, sequence, type,
          payload, payload_codec_version, occurred_at, client_event_id, turn_id, turn_generation,
          turn_association)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
          (${types}::text[])[1 + n % ${types.length}],
          case when n % 7 = 0 then ${sql.json(encoded as never)}::jsonb
            else jsonb_build_object('text', 'event ' || n, 'n', n, 'quote', '"\\', 'emoji', '🧪') end,
          case when n % 7 = 0 then ${LOSSLESS_CONTENT_CODEC_VERSION}::int end,
          case when n % 50 = 0
            then date_trunc('second', timestamptz '2025-10-26 00:20:00+00' + n * interval '2.3456789 seconds')
            when n % 50 = 1 then timestamptz '2025-10-26 00:59:59.999999+00'
            else timestamptz '2025-10-26 00:20:00+00' + n * interval '2.3456789 seconds' end,
          case when n % 3 = 0 then 'client-' || n end,
          case when n % 2 = 0 then ${turn!.id}::uuid end,
          case when n % 2 = 0 then ${turn!.execution_generation}::int end,
          case when n % 2 = 0 then 'current' end
        from (select max(sequence) as last from session_events
          where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
          generate_series(1, 3000) n`;
    });

    for (const timeZone of [
      "UTC",
      "Europe/Oslo",
      "Asia/Kolkata",
      "America/St_Johns",
      "Pacific/Chatham",
    ]) {
      const wire = postgres(shared.appUrl, { max: 1, connection: { TimeZone: timeZone } });
      const db = drizzle(wire, { schema }) as unknown as Database;
      try {
        const [setting] = await wire`select current_setting('TimeZone') as zone`;
        expect(setting!.zone).toBe(timeZone);
        const read: string[] = [];
        for (let afterSequence = 0; ;) {
          const page = await readSessionArchiveTranscriptEvents(db, scope, {
            afterSequence,
            limit: 500,
          });
          for (const event of page) read.push(JSON.stringify({ event }));
          if (page.length < 500) break;
          afterSequence = page.at(-1)!.sequence;
        }
        const derived: string[] = [];
        for (const rows of await exportAll(db, scope, exportSpec("session_events"), 200)) {
          for (const row of rows) {
            const event = sessionArchiveTranscriptEvent(row);
            if (event) derived.push(JSON.stringify({ event }));
          }
        }
        expect(read.length).toBeGreaterThan(500);
        expect(derived).toEqual(read);
      } finally {
        await wire.end();
      }
    }
  }, 120_000);
});
