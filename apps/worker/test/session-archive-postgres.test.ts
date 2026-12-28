import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { DecisionCardDraft } from "@opengeni/contracts";
import { secretRedactionMatcherForValue } from "@opengeni/core";
import {
  SESSION_ARCHIVE_FORMAT_VERSION,
  SESSION_ARCHIVE_PURGE_TABLES,
  SESSION_ARCHIVE_RESTORE_TABLES,
  SESSION_ARCHIVE_TRANSCRIPT_FORMAT,
  abandonSessionArchive,
  applySessionTurnSettlement,
  beginSessionArchive,
  bootstrapWorkspace,
  claimSessionArchiveObjectDeletions,
  claimSessionWorkForAttempt,
  completeSessionArchiveObjectDeletion,
  createDb,
  createScheduledTask,
  createSession,
  deleteScheduledTask,
  deleteSessionTreeIfQuiescent,
  getSession,
  listSessionArchiveCandidates,
  listScheduledTaskRuns,
  peekSessionWork,
  postDecisionCardInTransaction,
  persistModelContextSnapshot,
  readSessionArchiveTranscriptEvents,
  requestSessionArchive,
  scrubSessionSecretHistory,
  settleDecisionCardInTransaction,
  submitHumanPromptInTransaction,
  toPostgresLosslessJson,
  unarchiveSession,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
} from "@opengeni/db";
import { writeCompressedJsonLines } from "@opengeni/storage";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import {
  SESSION_ARCHIVE_PURGE_BATCH_ROWS,
  createSessionArchiveActivities,
  type ArchiveIdleSessionsResult,
} from "../src/activities/session-archive";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-session-archive");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function idleSession(into?: { accountId: string; workspaceId: string; subjectId: string }) {
  const suffix = crypto.randomUUID();
  const grant =
    into ??
    (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: suffix,
        accountName: "Worker archive",
        workspaceExternalSource: "test",
        workspaceExternalId: suffix,
        workspaceName: "Worker archive",
        subjectId: `subject-${suffix}`,
      })
    ).workspaceGrants[0]!;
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
    subjectId: grant.subjectId,
    sessionId: session.id,
  };
  await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
    db.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof db, {
        ...scope,
        subjectId: grant.subjectId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "Write the report",
        resources: [],
        source: "user",
        reasoningEffortFallback: "medium",
      }),
    ),
  );
  const turnId = await completeNextTurn(scope);
  await shared.admin`insert into session_history_items
    (id, account_id, workspace_id, session_id, turn_id, position, item_ordered, created_at, active)
    values (${crypto.randomUUID()}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
      ${turnId}, 1, ${shared.admin.json({ type: "message", role: "assistant", content: "Report written." })}, now(), true)`;
  await ageSession(scope);
  return scope;
}

async function setCards(scopes: { workspaceId: string }[], decisionCardsEnabled: boolean) {
  await shared.admin`
    update workspaces set settings = settings || ${shared.admin.json({ decisionCardsEnabled })}
    where id = any(${scopes.map((scope) => scope.workspaceId)}::uuid[])`;
}

/** A decision the chat's agent asks its person for. */
async function postCard(scope: Awaited<ReturnType<typeof idleSession>>) {
  const cardId = crypto.randomUUID();
  await withWorkspaceSubjectRls(client.db, scope.workspaceId, scope.subjectId, (tx) =>
    postDecisionCardInTransaction(tx, {
      ...scope,
      cardId,
      key: "ship",
      draft: DecisionCardDraft.parse({
        kind: "decision",
        title: "Ship it?",
        body: "",
        suggestion: { pick: "Yes" },
        ifYouWait: "Nothing ships",
      }),
      deciders: [scope.subjectId],
      replaces: null,
      eventSequence: 1,
    }),
  );
  return { cardId };
}

/**
 * Claim the session's next turn, record a model request for it and complete
 * it, as a worker would. Returns the completed turn's id.
 */
async function completeNextTurn(scope: {
  accountId: string;
  workspaceId: string;
  sessionId: string;
}): Promise<string> {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: scope.sessionId,
    workflowId: `session-${scope.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  await persistModelContextSnapshot(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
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
    sessionId: scope.sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [
      { type: "agent.message.delta", payload: { delta: "Report" } },
      { type: "agent.message.completed", payload: { text: "Report written." } },
      { type: "turn.completed", payload: { output: "Report written." } },
    ],
  });
  return claimed.turn.id;
}

/** Everything the session did happened long ago, so the idle archive takes it. */
async function ageSession(scope: { workspaceId: string; sessionId: string }) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update session_turns set created_at = created_at - interval '40 days',
        updated_at = updated_at - interval '40 days'
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    await sql`update sessions set created_at = created_at - interval '40 days',
        updated_at = updated_at - interval '40 days'
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;
    // Its workflow got every wake long ago.
    await sql`update session_workflow_wake_outbox set delivered_revision = wake_revision
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
  });
}

/**
 * A schedule posts one occurrence into the session (a reusable chat, or an
 * existing chat it targets), its turn runs to completion, and the schedule is
 * then deleted, which leaves the chat free to be archived. Returns the run.
 */
async function completeScheduledTurn(
  scope: { accountId: string; workspaceId: string; subjectId: string; sessionId: string },
  runMode: "reusable_session" | "existing_session",
): Promise<string> {
  // The schedule's creator is an organization member, as every creator is.
  const [member] = await shared.admin<{ id: string }[]>`
    select id from organization_memberships
    where account_id = ${scope.accountId} and subject_id = ${scope.subjectId}`;
  if (!member) {
    const [personal] = await shared.admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${scope.accountId}, 'Personal schedule fixture') returning id`;
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, status, personal_workspace_id)
      values (${scope.accountId}, ${scope.subjectId}, 'active', ${personal!.id})`;
  }
  const task = await createScheduledTask(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    createdBy: { kind: "subject", subjectId: scope.subjectId },
    name: `Archived ${runMode} schedule`,
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `session-archive-${crypto.randomUUID()}`,
    runMode,
    targetSessionId: scope.sessionId,
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Post the daily summary", resources: [], tools: [], metadata: {} },
    metadata: {},
  });
  const dispatched = await createScheduledTaskActivities(
    async () =>
      ({
        settings: testSettings({ databaseUrl: shared.appUrl, sandboxBackend: "none" }),
        db: client.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: scope.workspaceId,
    taskId: task.id,
    triggerType: "scheduled",
    producerKey: `session-archive-${crypto.randomUUID()}`,
  });
  if (dispatched.action !== "start" && dispatched.action !== "signal") {
    throw new Error(`schedule was not dispatched: ${JSON.stringify(dispatched)}`);
  }
  expect(dispatched.sessionId).toBe(scope.sessionId);
  const turnId = await completeNextTurn(scope);
  const [run] = await listScheduledTaskRuns(client.db, scope.workspaceId, task.id, 10);
  expect(run?.status).toBe("succeeded");
  const [turn] = await shared.admin<{ scheduled_task_run_id: string | null }[]>`
    select scheduled_task_run_id from session_turns where id = ${turnId}`;
  expect(turn!.scheduled_task_run_id).toBe(run!.id);
  expect((await deleteScheduledTask(client.db, scope.workspaceId, task.id)).changed).toBe(true);
  return run!.id;
}

/** The session workflow received every wake registered so far. */
async function deliverWakes(scope: { workspaceId: string; sessionId: string }) {
  await shared.admin`update session_workflow_wake_outbox set delivered_revision = wake_revision
    where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
}

function lines(bytes: Uint8Array): Record<string, unknown>[] {
  return new TextDecoder()
    .decode(zstdDecompressSync(bytes))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Every row a restore puts back, per table, as JSON in a stable order. */
async function restorableRows(scope: { workspaceId: string; sessionId: string }) {
  const tables: Record<string, unknown[]> = {};
  for (const table of SESSION_ARCHIVE_RESTORE_TABLES) {
    const rows = await shared.admin.unsafe(
      `select to_jsonb(t) as row from ${table} t
        where workspace_id = $1 and session_id = $2 order by to_jsonb(t)::text`,
      [scope.workspaceId, scope.sessionId],
    );
    tables[table] = rows.map((row) => (row as unknown as { row: unknown }).row);
  }
  return tables;
}

/**
 * While `body` runs, any insert into a restored table that offers a row whose
 * primary key is still in the database fails, before any other trigger runs.
 */
async function refusingReofferedRows<T>(body: () => Promise<T>): Promise<T> {
  const probe = `restore_reoffer_probe_${crypto.randomUUID().replaceAll("-", "")}`;
  await shared.admin.unsafe(`create function public.${probe}() returns trigger
    language plpgsql as $probe$
    declare present boolean;
    begin
      execute format('select exists (select 1 from %I kept where %s)', TG_TABLE_NAME,
        (select string_agg(format('kept.%1$I = ($1).%1$I', key), ' and ')
          from unnest(string_to_array(TG_ARGV[0], ',')) key))
        into present using NEW;
      if present then
        raise exception 'restore offered a % row that is still in the database', TG_TABLE_NAME;
      end if;
      return NEW;
    end $probe$`);
  try {
    for (const table of SESSION_ARCHIVE_RESTORE_TABLES) {
      const [pk] = await shared.admin<{ key: string }[]>`
        select string_agg(a.attname, ',' order by a.attnum) as key
        from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
        where i.indrelid = to_regclass(${table}) and i.indisprimary`;
      // Named to run before every other BEFORE INSERT trigger on the table.
      await shared.admin.unsafe(
        `create trigger "0_${probe}" before insert on ${table}
          for each row execute function public.${probe}('${pk!.key}')`,
      );
    }
    return await body();
  } finally {
    for (const table of SESSION_ARCHIVE_RESTORE_TABLES) {
      await shared.admin.unsafe(`drop trigger if exists "0_${probe}" on ${table}`);
    }
    await shared.admin.unsafe(`drop function if exists public.${probe}()`);
  }
}

/** Archive activities whose object storage is an in-memory map. */
function inMemoryArchive(
  objects: Map<string, Uint8Array>,
  idleDays = 30,
  warnings: Record<string, unknown>[] = [],
  maxIdleDays?: number,
) {
  return createSessionArchiveActivities(
    async () =>
      ({
        db: client.db,
        bus: { publish: async () => undefined },
        objectStorage: { deleteObject: async (key: string) => void objects.delete(key) } as never,
        observability: {
          info: () => undefined,
          warn: (message: string, details: Record<string, unknown>) =>
            void warnings.push({ message, ...details }),
        } as never,
        settings: testSettings({
          sessionArchiveEnabled: true,
          sessionArchiveIdleDays: idleDays,
          sessionArchiveMaxIdleDays: maxIdleDays,
        }),
      }) as unknown as ActivityServices,
    {
      upload: async (_storage, key, spool) => {
        objects.set(key, new Uint8Array(await readFile(spool.path)));
      },
      download: async (_storage, object) => {
        const bytes = objects.get(object.key);
        if (!bytes) throw new Error(`missing object ${object.key}`);
        expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(object.sha256);
        const dir = await mkdtemp(join(tmpdir(), "session-archive-restore-"));
        const path = join(dir, "bundle.jsonl.zst");
        await writeFile(path, bytes);
        return { path, dispose: async () => await rm(dir, { recursive: true, force: true }) };
      },
    },
  );
}

async function contentState(sessionId: string) {
  const [row] = await shared.admin<
    {
      archived_at: Date | null;
      content_archive_state: string | null;
      content_archive: { objectKeys?: string[] } | null;
      content_restore_requested_at: Date | null;
    }[]
  >`select archived_at, content_archive_state, content_archive, content_restore_requested_at
    from sessions where id = ${sessionId}`;
  return row!;
}

describe("idle-session archive worker", () => {
  test("each workspace's own idle time decides, and a lowered maximum takes effect", async () => {
    // Every chat has been idle for 40 days.
    const [standard, shorter, longer] = [
      await idleSession(),
      await idleSession(),
      await idleSession(),
    ];
    const chooseDays = async (scope: { workspaceId: string }, days: number) =>
      await shared.admin`update workspaces
        set settings = settings || jsonb_build_object('sessionArchiveIdleDays', ${days}::int)
        where id = ${scope.workspaceId}`;
    await chooseDays(shorter, 20);
    await chooseDays(longer, 90);
    const states = async () =>
      await Promise.all(
        [standard, shorter, longer].map(
          async (scope) => (await contentState(scope.sessionId)).content_archive_state,
        ),
      );
    const objects = new Map<string, Uint8Array>();

    expect((await inMemoryArchive(objects, 50, [], 365).archiveIdleSessions()).failed).toBe(0);
    expect(await states()).toEqual([null, "archived", null]);

    // The standard shortens: only the workspace that follows it is affected.
    expect((await inMemoryArchive(objects, 30, [], 365).archiveIdleSessions()).failed).toBe(0);
    expect(await states()).toEqual(["archived", "archived", null]);

    // No maximum set: the standard is the most any workspace gets.
    expect((await inMemoryArchive(objects, 30).archiveIdleSessions()).failed).toBe(0);
    expect(await states()).toEqual(["archived", "archived", "archived"]);
  }, 120_000);

  /**
   * The transcript as the archive wrote it before making it from the bundle's
   * rows (a second read of every kept event, 500 at a time), decompressed.
   */
  async function rereadTranscript(scope: Awaited<ReturnType<typeof idleSession>>) {
    const directory = await mkdtemp(join(tmpdir(), "session-archive-transcript-"));
    try {
      let events = 0;
      const spool = await writeCompressedJsonLines(
        join(directory, "transcript.jsonl.zst"),
        async (write) => {
          await write(
            JSON.stringify({
              format: SESSION_ARCHIVE_TRANSCRIPT_FORMAT,
              version: SESSION_ARCHIVE_FORMAT_VERSION,
              workspaceId: scope.workspaceId,
              sessionId: scope.sessionId,
            }),
          );
          for (let afterSequence = 0; ;) {
            const page = await readSessionArchiveTranscriptEvents(client.db, scope, {
              afterSequence,
              limit: 500,
            });
            for (const event of page) await write(JSON.stringify({ event }));
            events += page.length;
            if (page.length < 500) break;
            afterSequence = page.at(-1)!.sequence;
          }
          await write(JSON.stringify({ end: true, events }));
        },
      );
      const text = new TextDecoder().decode(zstdDecompressSync(await readFile(spool.path)));
      return { text, events };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  /**
   * Archive the session and check its stored transcript against a second read
   * of its kept events: the same text, the same event count in the footer and
   * manifest, and a manifest size and digest that match the stored object.
   */
  async function archiveMatchesReread(scope: Awaited<ReturnType<typeof idleSession>>) {
    const expected = await rereadTranscript(scope);
    const objects = new Map<string, Uint8Array>();
    const result = await inMemoryArchive(objects).archiveIdleSessions();
    expect(result.failed).toBe(0);
    const [row] =
      await shared.admin`select content_archive from sessions where id = ${scope.sessionId}`;
    const manifest = row!.content_archive as {
      transcript: { key: string; bytes: number; sha256: string; events: number };
    };
    const stored = objects.get(manifest.transcript.key)!;
    const text = new TextDecoder().decode(zstdDecompressSync(stored));
    expect(text).toBe(expected.text);
    expect(JSON.parse(text.trimEnd().split("\n").at(-1)!)).toEqual({
      end: true,
      events: expected.events,
    });
    expect(manifest.transcript).toMatchObject({
      bytes: stored.length,
      sha256: new Bun.CryptoHasher("sha256").update(stored).digest("hex"),
      events: expected.events,
    });
    return expected;
  }

  test("does nothing but recovery while the deployment leaves archiving off", async () => {
    await idleSession();
    const upload = mock(async () => undefined);
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: false }),
        }) as unknown as ActivityServices,
      { upload },
    );
    const result = await activities.archiveIdleSessions();
    expect(result).toMatchObject({ enabled: false, archived: 0 });
    expect(upload).not.toHaveBeenCalled();
  }, 120_000);

  test("writes a verified full bundle and a readable transcript, then purges", async () => {
    const scope = await idleSession();
    const objects = new Map<string, Uint8Array>();
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          objectStorage: { deleteObject: async (key: string) => void objects.delete(key) } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      {
        upload: async (_storage, key, spool) => {
          objects.set(key, new Uint8Array(await readFile(spool.path)));
        },
      },
    );
    const result = await activities.archiveIdleSessions();
    expect(result.failed).toBe(0);
    expect(result.archived).toBeGreaterThanOrEqual(1);

    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
    const [row] = await shared.admin`select content_archive, content_archive_purged_at
      from sessions where id = ${scope.sessionId}`;
    const manifest = row!.content_archive as {
      bundle: { key: string; bytes: number; sha256: string };
      transcript: { key: string; events: number };
      rowCounts: Record<string, number>;
    };
    expect(row!.content_archive_purged_at).not.toBeNull();

    const bundleBytes = objects.get(manifest.bundle.key)!;
    expect(bundleBytes.byteLength).toBe(manifest.bundle.bytes);
    expect(new Bun.CryptoHasher("sha256").update(bundleBytes).digest("hex")).toBe(
      manifest.bundle.sha256,
    );
    const bundle = lines(bundleBytes);
    expect(bundle[0]).toMatchObject({ format: "opengeni.session-archive", version: 1 });
    expect((bundle[0]!.session as { id: string }).id).toBe(scope.sessionId);
    expect(bundle.at(-1)).toMatchObject({ end: true, rowCounts: manifest.rowCounts });
    const eventRows = bundle.filter((line) => line.table === "session_events");
    expect(eventRows.length).toBe(manifest.rowCounts.session_events);
    expect(
      eventRows.some((line) => (line.row as { type: string }).type === "agent.message.delta"),
    ).toBe(true);

    const transcript = lines(objects.get(manifest.transcript.key)!);
    expect(transcript[0]).toMatchObject({ format: "opengeni.session-transcript", version: 1 });
    const events = transcript.slice(1, -1).map((line) => line.event as { type: string });
    expect(events.length).toBe(manifest.transcript.events);
    expect(events.some((event) => event.type === "agent.message.completed")).toBe(true);
    expect(events.some((event) => event.type === "agent.message.delta")).toBe(false);

    const [deltas] = await shared.admin`select count(*)::int as count from session_events
      where session_id = ${scope.sessionId} and type = 'agent.message.delta'`;
    expect((deltas as { count: number }).count).toBe(0);
  }, 120_000);

  test("the stored transcript reads exactly like a second read of the kept events", async () => {
    const scope = await idleSession();
    const types = [
      "agent.message.delta",
      "agent.message.completed",
      "agent.model.request",
      "user.message",
      "system.update.pending",
      "turn.completed",
    ];
    const encoded = toPostgresLosslessJson({
      text: "nul \u0000, lone \ud800, \u2028 and \u2029 separators, \r return",
      big: 2 ** 60,
    });
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      // More events than one bundle page (200) or one old transcript page (500).
      await sql`insert into session_events (account_id, workspace_id, session_id, sequence, type,
          payload, payload_codec_version, occurred_at, client_event_id)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
          (${types}::text[])[1 + n % ${types.length}],
          case when n % 5 = 0 then ${sql.json(encoded as never)}::jsonb
            -- One kept event far larger than a file read chunk.
            when n = 9 then jsonb_build_object('text', repeat('long line ', 400000))
            else jsonb_build_object('text', 'event ' || n, 'n', n) end,
          case when n % 5 = 0 then 1 end,
          now() - interval '40 days' + n * interval '1.0004567 seconds',
          case when n % 3 = 0 then 'client-' || n end
        from (select max(sequence) as last from session_events
          where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
          generate_series(1, 2100) n`;
    });
    const expected = await archiveMatchesReread(scope);
    expect(expected.events).toBeGreaterThan(1000);
    expect(Math.max(...expected.text.split("\n").map((line) => line.length))).toBeGreaterThan(
      1 << 20,
    );
  }, 120_000);

  test("a transcript of exactly one or two full pages of kept events reads the same", async () => {
    for (const kept of [500, 1000]) {
      const scope = await idleSession();
      const already = (await rereadTranscript(scope)).events;
      await shared.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        // Every other event is one the transcript drops.
        await sql`insert into session_events (account_id, workspace_id, session_id, sequence, type,
            payload, occurred_at)
          select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
            case when n % 2 = 1 then 'agent.message.delta'
              when n % 4 = 0 then 'user.message' else 'agent.message.completed' end,
            jsonb_build_object('text', 'event ' || n),
            now() - interval '40 days' + n * interval '1 second'
          from (select max(sequence) as last from session_events
            where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
            generate_series(1, ${2 * (kept - already)}) n`;
      });
      expect((await archiveMatchesReread(scope)).events).toBe(kept);
    }
  }, 120_000);

  test("kept events appended after the bundle read its events are still in the transcript", async () => {
    const scope = await idleSession();
    const objects = new Map<string, Uint8Array>();
    const before = await rereadTranscript(scope);
    // Hold the export at session_history_items, the table after session_events,
    // and append events there, as a session can while it is being archived.
    const holder = postgres(shared.adminUrl, { max: 1, onnotice: () => undefined });
    let archiving: Promise<{ result?: ArchiveIdleSessionsResult; error?: unknown }> | undefined;
    try {
      await holder.begin(async (sql) => {
        await sql`lock table session_history_items in access exclusive mode`;
        archiving = inMemoryArchive(objects)
          .archiveIdleSessions()
          .then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          );
        for (let waited = 0; ; waited += 1) {
          const [blocked] = await shared.admin<{ count: number }[]>`
            select count(*)::int as count from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query like '%session_history_items%'`;
          if (blocked!.count > 0) break;
          if (waited > 2_000) throw new Error("the archive never reached session_history_items");
          await Bun.sleep(10);
        }
        // More than one page (500) of kept events, with purged ones between them.
        await shared.admin.begin(async (inject) => {
          await inject`set local session_replication_role = replica`;
          await inject`insert into session_events (account_id, workspace_id, session_id, sequence,
              type, payload, occurred_at)
            select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
              case when n % 3 = 0 then 'agent.message.delta' else 'user.message' end,
              jsonb_build_object('text', 'appended ' || n), now() + n * interval '1 millisecond'
            from (select max(sequence) as last from session_events
              where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
              generate_series(1, 900) n`;
        });
      });
    } finally {
      await holder.end();
    }
    const { result, error } = await archiving!;
    if (error) throw error;
    expect(result!.failed).toBe(0);
    const [row] =
      await shared.admin`select content_archive from sessions where id = ${scope.sessionId}`;
    const manifest = row!.content_archive as {
      bundle: { key: string };
      transcript: { key: string; events: number };
      rowCounts: Record<string, number>;
    };
    // The bundle read its events before the append: none of them are in it.
    const bundleEvents = lines(objects.get(manifest.bundle.key)!).filter(
      (line) => line.table === "session_events",
    );
    expect(bundleEvents.length).toBe(manifest.rowCounts.session_events!);
    expect(
      bundleEvents.filter((line) =>
        String((line.row as { payload: { text?: unknown } }).payload.text).startsWith("appended "),
      ),
    ).toEqual([]);
    // The transcript lists every kept event, appended ones included, exactly as
    // a read of the kept events (which stay live) does.
    const text = new TextDecoder().decode(
      zstdDecompressSync(objects.get(manifest.transcript.key)!),
    );
    const after = await rereadTranscript(scope);
    expect(after.events).toBe(before.events + 600);
    expect(text).toBe(after.text);
    expect(manifest.transcript.events).toBe(after.events);
  }, 120_000);

  test("one pass keeps taking batches until no idle session is left", async () => {
    const scopes = [await idleSession(), await idleSession(), await idleSession()];
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      { upload: async () => undefined, candidatesPerPass: 1 },
    );
    const result = await activities.archiveIdleSessions();
    expect(result.failed).toBe(0);
    for (const scope of scopes) {
      const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
      expect(session?.retention?.archive?.state).toBe("archived");
    }
  }, 120_000);

  test("a stalled archive that wakes up leaves the attempt that replaced it alone", async () => {
    const scope = await idleSession();
    const replacement = [`archive/${scope.sessionId}/b`, `archive/${scope.sessionId}/t`];
    let replaced = false;
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      {
        upload: async () => {
          if (replaced) return;
          replaced = true;
          // While this upload hung, recovery gave up on it and another worker began again.
          expect(await abandonSessionArchive(client.db, scope)).toBe(true);
          expect(
            await beginSessionArchive(client.db, scope, {
              idleSeconds: 60,
              maxIdleSeconds: 60,
              objectKeys: replacement,
            }),
          ).toBe(true);
        },
        candidatesPerPass: 1,
      },
    );
    const result = await activities.archiveIdleSessions();
    expect(replaced).toBe(true);
    expect(result.archived).toBe(0);
    expect(await contentState(scope.sessionId)).toMatchObject({
      content_archive_state: "archiving",
      content_archive: { objectKeys: replacement },
    });
    await abandonSessionArchive(client.db, scope);
    await shared.admin`update sessions set updated_at = now() where id = ${scope.sessionId}`;
    await shared.admin`update session_turns set updated_at = now()
      where session_id = ${scope.sessionId}`;
  }, 120_000);

  test("a pass keeps heartbeating through a slow upload, with its counts as details", async () => {
    const scope = await idleSession();
    const beats: Record<string, unknown>[] = [];
    const heartbeat = mock((details: Record<string, unknown>) => {
      beats.push(details);
    });
    let uploading = false;
    let beatsDuringUpload = 0;
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      {
        upload: async () => {
          uploading = true;
          const before = heartbeat.mock.calls.length;
          await Bun.sleep(60);
          beatsDuringUpload += heartbeat.mock.calls.length - before;
          uploading = false;
        },
        liveness: { context: { heartbeat } as never, intervalMs: 10 },
      },
    );
    const result = await activities.archiveIdleSessions();
    expect(uploading).toBe(false);
    expect(result.failed).toBe(0);
    expect(beatsDuringUpload).toBeGreaterThanOrEqual(4);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
    expect(beats.at(-1)).toMatchObject({ failed: 0, purgedRows: expect.any(Number) });
    expect(result.archived).toBeGreaterThanOrEqual(1);
  }, 120_000);

  test("the purge resumes at the table still in progress instead of starting over each batch", async () => {
    const scope = await idleSession();
    // Two full purge batches and a partial one of deltas in the last table.
    const deltas = 2 * SESSION_ARCHIVE_PURGE_BATCH_ROWS + 500;
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`insert into session_events
          (account_id, workspace_id, session_id, sequence, type, payload, occurred_at)
        select ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, m.last + n,
          'agent.message.delta', jsonb_build_object('delta', n), now() - interval '40 days'
        from (select max(sequence) as last from session_events
          where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}) m,
          generate_series(1, ${deltas}) n`;
    });
    // Count this session's purge calls on the wire.
    const counted = createDb(shared.appUrl);
    let calls = 0;
    (counted.db as unknown as { $client: { options: { debug: unknown } } }).$client.options.debug =
      (_id: number, query: string, parameters: unknown[]) => {
        if (
          query.includes("purge_archived_session_content") &&
          parameters.includes(scope.sessionId)
        )
          calls += 1;
      };
    try {
      const activities = createSessionArchiveActivities(
        async () =>
          ({
            db: counted.db,
            objectStorage: { deleteObject: async () => undefined } as never,
            observability: { info: () => undefined, warn: () => undefined } as never,
            settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
          }) as unknown as ActivityServices,
        { upload: async () => undefined },
      );
      expect((await activities.archiveIdleSessions()).failed).toBe(0);
    } finally {
      await counted.close();
    }

    const [row] = await shared.admin`select content_archive_purged_at from sessions
      where id = ${scope.sessionId}`;
    expect(row!.content_archive_purged_at).not.toBeNull();
    const [left] = await shared.admin`select count(*)::int as count from session_events
      where session_id = ${scope.sessionId} and type = 'agent.message.delta'`;
    expect((left as { count: number }).count).toBe(0);
    // Starting at the first table on every step would visit every table for
    // each of the three delta batches and again for the confirming pass.
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(4 * SESSION_ARCHIVE_PURGE_TABLES.length);
  }, 120_000);

  test("an archived chat whose goal is still active is stopped, then stored", async () => {
    const scope = await idleSession();
    // Archived (for example by the backfill of personally hidden chats) with
    // a goal no stop step paused: the pass pauses it, the next one stores it.
    await shared.admin`update sessions set archived_at = now() - interval '1 minute',
        archive_requested_by = 'subject-archiver'
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;
    await shared.admin`insert into session_goals (account_id, workspace_id, session_id, text, status)
      values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, 'keep going', 'active')`;
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          bus: { publish: async () => undefined },
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      { upload: async () => undefined },
    );
    const first = await activities.archiveIdleSessions();
    expect(first.failed).toBe(0);
    const [goal] = await shared.admin`select status from session_goals
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    expect(goal!.status).toBe("paused");
    expect(
      (await getSession(client.db, scope.workspaceId, scope.sessionId))?.retention?.archive,
    ).toBeNull();

    const second = await activities.archiveIdleSessions();
    expect(second.failed).toBe(0);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
  }, 120_000);

  test("stopping an archived chat skips its sub-chats that are already stored", async () => {
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          bus: { publish: async () => undefined },
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      { upload: async () => undefined },
    );
    // A sub-chat stored on its own earlier...
    const child = await idleSession();
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(
      (await getSession(client.db, child.workspaceId, child.sessionId))?.retention?.archive?.state,
    ).toBe("archived");
    // ...under a chat that was archived later while it still had work.
    const scope = await idleSession(child);
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set parent_session_id = ${scope.sessionId},
          root_session_id = ${scope.sessionId}
        where workspace_id = ${scope.workspaceId} and id = ${child.sessionId}`;
    });
    // It still had a queued message when it was archived, so the pass must
    // cancel its work.
    await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: scope.accountId,
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          subjectId: scope.subjectId,
          actor: { type: "human", subjectId: scope.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "One more thing",
          resources: [],
          source: "user",
          reasoningEffortFallback: "medium",
        }),
      ),
    );

    await shared.admin`update sessions set archived_at = now() - interval '1 minute',
        archive_requested_by = 'subject-archiver'
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;

    const first = await activities.archiveIdleSessions();
    expect(first.failed).toBe(0);

    // The cancel's wake has not reached the workflow yet: storing waits for
    // it, so the wake outbox never holds an undeliverable row.
    await activities.archiveIdleSessions();
    expect(
      (await getSession(client.db, scope.workspaceId, scope.sessionId))?.retention?.archive,
    ).toBeNull();
    await deliverWakes(scope);

    const third = await activities.archiveIdleSessions();
    expect(third.failed).toBe(0);
    const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
  }, 120_000);

  test.each(["agent_message", "background_command_result"])(
    "a manually archived chat with a pending %s is stopped, then stored",
    async (kind) => {
      const scope = await idleSession();
      // A failed chat with a notice it never got to read: it will never run
      // again, so the notice is cancelled with its work.
      await shared.admin`insert into session_system_updates (
        account_id, workspace_id, session_id, kind, source_id, dedupe_key, summary, payload
      ) values (${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
        ${kind}, ${crypto.randomUUID()}, ${`archive-${crypto.randomUUID()}`},
        'late notice', ${shared.admin.json({ type: kind })})`;
      await shared.admin`update sessions set status = 'failed',
        archived_at = now() - interval '1 minute', archive_requested_by = 'subject-archiver'
      where workspace_id = ${scope.workspaceId} and id = ${scope.sessionId}`;
      const activities = createSessionArchiveActivities(
        async () =>
          ({
            db: client.db,
            bus: { publish: async () => undefined },
            objectStorage: { deleteObject: async () => undefined } as never,
            observability: { info: () => undefined, warn: () => undefined } as never,
            settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
          }) as unknown as ActivityServices,
        { upload: async () => undefined },
      );
      expect((await activities.archiveIdleSessions()).failed).toBe(0);
      const [update] = await shared.admin`select state from session_system_updates
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
      expect(update!.state).toBe("cancelled");
      await deliverWakes(scope);
      expect((await activities.archiveIdleSessions()).failed).toBe(0);
      const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
      expect(session?.retention?.archive?.state).toBe("archived");
    },
    120_000,
  );

  test("an archived sub-chat still at work under a stored chat is stopped, then stored", async () => {
    const activities = createSessionArchiveActivities(
      async () =>
        ({
          db: client.db,
          bus: { publish: async () => undefined },
          objectStorage: { deleteObject: async () => undefined } as never,
          observability: { info: () => undefined, warn: () => undefined } as never,
          settings: testSettings({ sessionArchiveEnabled: true, sessionArchiveIdleDays: 30 }),
        }) as unknown as ActivityServices,
      { upload: async () => undefined },
    );
    const parent = await idleSession();
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    const child = await idleSession(parent);
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set parent_session_id = ${parent.sessionId},
          root_session_id = ${parent.sessionId}
        where workspace_id = ${child.workspaceId} and id = ${child.sessionId}`;
    });
    // It still had a queued message, so stopping it also cancels work.
    await withWorkspaceSessionActivityRls(client.db, child.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: child.accountId,
          workspaceId: child.workspaceId,
          sessionId: child.sessionId,
          subjectId: child.subjectId,
          actor: { type: "human", subjectId: child.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "One more thing",
          resources: [],
          source: "user",
          reasoningEffortFallback: "medium",
        }),
      ),
    );
    await shared.admin`update sessions set archived_at = now() - interval '1 minute',
        archive_requested_by = 'subject-archiver'
      where workspace_id = ${child.workspaceId} and id = ${child.sessionId}`;
    await shared.admin`insert into session_goals (account_id, workspace_id, session_id, text, status)
      values (${child.accountId}, ${child.workspaceId}, ${child.sessionId}, 'keep going', 'active')`;

    const first = await activities.archiveIdleSessions();
    expect(first.failed).toBe(0);
    const [goal] = await shared.admin`select status from session_goals
      where workspace_id = ${child.workspaceId} and session_id = ${child.sessionId}`;
    expect(goal!.status).toBe("paused");
    await deliverWakes(child);
    await activities.archiveIdleSessions();
    const session = await getSession(client.db, child.workspaceId, child.sessionId);
    expect(session?.retention?.archive?.state).toBe("archived");
  }, 120_000);
});

describe("restoring an archived chat from long-term storage", () => {
  test("ordinary restore preserves both objects for database recovery, then cleanup retries normally", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const scope = await idleSession();
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    const keys = (await contentState(scope.sessionId)).content_archive!.objectKeys!;
    expect(keys).toHaveLength(2);
    const digests = () =>
      keys.map((key) => new Bun.CryptoHasher("sha256").update(objects.get(key)!).digest("hex"));
    const saved = digests();
    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(digests()).toEqual(saved);

    const held =
      await shared.admin`select object_key from opengeni_private.session_archive_object_deletions
      where session_id = ${scope.sessionId} and claimed_at is null and attempts = 0
        and delete_after - enqueued_at = interval '840 hours'`;
    expect(held.map((row) => row.object_key).sort()).toEqual([...keys].sort());
    expect(await completeSessionArchiveObjectDeletion(client.db, keys[0]!)).toBe(false);
    // Even a stale claim cannot override the recovery window. Move the
    // deadlines rather than sleeping, then simulate a worker dying mid-batch.
    const claim = async () =>
      (
        await claimSessionArchiveObjectDeletions(client.db, {
          claimTimeoutSeconds: 600,
          limit: 1000,
        })
      )
        .filter((row) => row.sessionId === scope.sessionId)
        .map((row) => row.objectKey)
        .sort();
    await shared.admin`update opengeni_private.session_archive_object_deletions
      set claimed_at = now() - interval '1 hour' where object_key = ${keys[0]!}`;
    expect(await claim()).toEqual([]);
    await shared.admin`update opengeni_private.session_archive_object_deletions
      set delete_after = now() - interval '1 second' where session_id = ${scope.sessionId}`;
    expect(await claim()).toEqual([...keys].sort());
    expect(await claim()).toEqual([]);
    await shared.admin`update opengeni_private.session_archive_object_deletions
      set claimed_at = now() - interval '1 hour' where session_id = ${scope.sessionId}`;
    expect((await activities.archiveIdleSessions()).objectsDeleted).toBeGreaterThanOrEqual(2);
    for (const key of keys) expect(objects.has(key)).toBe(false);
  }, 180_000);

  test("a bundle stored while model history had its jsonb copy restores without it", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const scope = await idleSession();
    const before = (await restorableRows(scope)).session_history_items!;
    expect(before.length).toBeGreaterThan(0);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await restorableRows(scope)).session_history_items).toEqual([]);

    // Until 2291 every stored history row also had the column item.
    const [stored] = await shared.admin<
      { manifest: { bundle: { key: string; bytes: number; sha256: string }; sha256: string } }[]
    >`select content_archive as manifest from sessions where id = ${scope.sessionId}`;
    const manifest = stored!.manifest;
    let copies = 0;
    const older = lines(objects.get(manifest.bundle.key)!).map((line) => {
      if (line.table !== "session_history_items") return JSON.stringify(line);
      const row = line.row as Record<string, unknown>;
      expect(row).not.toHaveProperty("item");
      copies += 1;
      return JSON.stringify({ ...line, row: { ...row, item: row.item_ordered } });
    });
    expect(copies).toBe(before.length);
    const bytes = new Uint8Array(zstdCompressSync(`${older.join("\n")}\n`));
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    objects.set(manifest.bundle.key, bytes);
    await shared.admin.begin(async (sql) => {
      // The manifest of an archived chat is read-only.
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set content_archive = ${sql.json({
        ...manifest,
        sha256,
        bundle: { ...manifest.bundle, bytes: bytes.byteLength, sha256 },
      })} where id = ${scope.sessionId}`;
    });

    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    expect((await restorableRows(scope)).session_history_items).toEqual(before);
  }, 180_000);

  test("a stored chat's waiting card returns to the person's stack when it is restored", async () => {
    const scope = await idleSession();
    const { cardId } = await postCard(scope);
    const place = async () => {
      const [row] = await shared.admin<{ open: boolean }[]>`
        select open from decision_card_places where card_id = ${cardId}`;
      return row!.open;
    };
    expect(await place()).toBe(true);
    await requestSessionArchive(client.db, scope, new Date(Date.now() - 600_000));
    const activities = inMemoryArchive(new Map());
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");
    expect(await place()).toBe(false);
    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await place()).toBe(false);
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    expect(await place()).toBe(true);
  }, 180_000);

  test("a chat stays while a card in it waits, also where the workspace chose a shorter time", async () => {
    const asking = [await idleSession(), await idleSession()];
    const cards = [await postCard(asking[0]!), await postCard(asking[1]!)];
    await setCards(asking, true);
    // One workspace follows the deployment's thirty days, the other has its own.
    await shared.admin`update workspaces
      set settings = settings || '{"sessionArchiveIdleDays": 5}'::jsonb
      where id = ${asking[1]!.workspaceId}`;
    const activities = inMemoryArchive(new Map(), 30, [], 365);
    const states = async () =>
      await Promise.all(
        asking.map(async (scope) => (await contentState(scope.sessionId)).content_archive_state),
      );
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(await states()).toEqual([null, null]);
    const open = async () =>
      (
        await shared.admin<{ open: boolean }[]>`select open from decision_card_places
          where card_id = any(${cards.map((card) => card.cardId)}::uuid[])`
      ).map((row) => row.open);
    expect(await open()).toEqual([true, true]);
    for (const [index, { cardId }] of cards.entries()) {
      const scope = asking[index]!;
      await withWorkspaceSubjectRls(client.db, scope.workspaceId, scope.subjectId, (tx) =>
        settleDecisionCardInTransaction(tx, {
          ...scope,
          cardId,
          revision: 1,
          answerId: crypto.randomUUID(),
          answer: "yes",
          said: "Yes",
        }),
      );
    }
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(await states()).toEqual(["archived", "archived"]);
  }, 180_000);

  test("an FYI holds nothing back, nor does a decision where cards were turned off", async () => {
    const scope = await idleSession();
    const other = await idleSession();
    const news = await idleSession();
    await postCard(scope);
    const { cardId: fyi } = await postCard(news);
    await shared.admin`update decision_cards set kind = 'fyi' where id = ${fyi}`;
    await setCards([scope, other, news], true);
    const activities = inMemoryArchive(new Map(), 30, [], 365);
    const state = async (sessionId = scope.sessionId) =>
      (await contentState(sessionId)).content_archive_state;
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(await state()).toBeNull();
    expect(await state(news.sessionId)).toBe("archived");
    // Only its own workspace's setting counts.
    await setCards([scope], false);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect(await state()).toBe("archived");
  }, 180_000);

  test("a scrub clears earlier recovery copies without queuing the new archive", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const scope = await idleSession();
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    const previous = (await contentState(scope.sessionId)).content_archive!.objectKeys!;
    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    await requestSessionArchive(client.db, scope, new Date(Date.now() - 3_600_000));
    await deliverWakes(scope);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    const current = (await contentState(scope.sessionId)).content_archive!.objectKeys!;
    expect(new Set([...previous, ...current]).size).toBe(4);
    for (const key of [...previous, ...current]) expect(objects.has(key)).toBe(true);

    // A retry cannot infer the contents of old copies from a clean live row.
    const report = await scrubSessionSecretHistory(client.db, scope, {
      sessionIds: [scope.sessionId],
      dryRun: false,
      matchers: [
        secretRedactionMatcherForValue("absent from current chat", "secret:test/missing")!,
      ],
    });
    expect(report.failures).toEqual([]);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    for (const key of previous) expect(objects.has(key)).toBe(false);
    for (const key of current) expect(objects.has(key)).toBe(true);
    expect((await contentState(scope.sessionId)).content_archive!.objectKeys).toEqual(current);
  }, 180_000);

  test("deletion and an applied scrub supersede recovery for that chat only", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const erased = await idleSession();
    const scrubbed = await idleSession(erased);
    const other = await idleSession(erased);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    const restore = async (scope: typeof erased) => {
      const keys = (await contentState(scope.sessionId)).content_archive!.objectKeys!;
      expect(keys).toHaveLength(2);
      expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
      expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
      return keys;
    };
    const erasedKeys = await restore(erased);
    const scrubbedKeys = await restore(scrubbed);
    const otherKeys = await restore(other);
    const scrub = (dryRun: boolean) =>
      scrubSessionSecretHistory(
        client.db,
        {
          workspaceId: scrubbed.workspaceId,
          accountId: scrubbed.accountId,
        },
        {
          sessionIds: [scrubbed.sessionId],
          dryRun,
          matchers: [secretRedactionMatcherForValue("Report written", "secret:test/report")!],
        },
      );
    expect((await scrub(true)).failures).toEqual([]);
    expect((await deleteSessionTreeIfQuiescent(client.db, erased)).status).toBe("deleted");
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    for (const key of erasedKeys) expect(objects.has(key)).toBe(false);
    for (const key of [...scrubbedKeys, ...otherKeys]) expect(objects.has(key)).toBe(true);
    const applied = await scrub(false);
    expect(applied.failures).toEqual([]);
    expect(applied.tables.session_history_items!.rowsChanged).toBeGreaterThan(0);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    for (const key of scrubbedKeys) expect(objects.has(key)).toBe(false);
    for (const key of otherKeys) expect(objects.has(key)).toBe(true);
  }, 180_000);

  test("idle archive preserves a pending command result but leaves runnable input live", async () => {
    const activities = inMemoryArchive(new Map(), 14);
    const commandOnly = await idleSession();
    const messagePending = await idleSession();
    const updateId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    const commandPayload = {
      type: "background_command_result",
      commandId,
      state: "exited",
      exitCode: 0,
      reason: "exited",
      outputLocator: { eventType: "sandbox.command.output.delta", commandId },
    };
    // Seed inbox rows without changing the idle status or arming a wake. This
    // isolates the pending-update guard from the queued-turn/wake guards.
    for (const [id, scope, sourceId, payload] of [
      [updateId, commandOnly, commandId, commandPayload],
      [
        crypto.randomUUID(),
        messagePending,
        commandOnly.sessionId,
        { type: "agent_message", operationId, text: "Check in" },
      ],
    ] as const) {
      await shared.admin`insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key,
          summary, payload, state)
        values (${id}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId}, ${payload.type},
          'info', ${sourceId}, ${crypto.randomUUID()}, 'pending input',
          ${shared.admin.json(payload)}, 'pending')`;
    }

    const candidates = await listSessionArchiveCandidates(client.db, {
      idleSeconds: 14 * 24 * 60 * 60,
      maxIdleSeconds: 14 * 24 * 60 * 60,
      limit: 100,
    });
    expect(candidates.map(({ sessionId }) => sessionId)).toContain(commandOnly.sessionId);
    expect(candidates.map(({ sessionId }) => sessionId)).not.toContain(messagePending.sessionId);

    expect(
      await peekSessionWork(client.db, messagePending.workspaceId, messagePending.sessionId),
    ).toMatchObject({ kind: "runnable" });
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(commandOnly.sessionId)).content_archive_state).toBe("archived");
    expect((await contentState(messagePending.sessionId)).content_archive_state).toBeNull();
    expect((await restorableRows(commandOnly)).session_system_updates).toEqual([]);

    expect((await unarchiveSession(client.db, commandOnly))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(commandOnly)).toEqual({ restored: 1 });
    expect((await restorableRows(commandOnly)).session_system_updates).toMatchObject([
      { id: updateId, state: "pending", payload: commandPayload },
    ]);
    expect(
      await peekSessionWork(client.db, commandOnly.workspaceId, commandOnly.sessionId),
    ).toEqual({
      kind: "idle",
    });
  }, 180_000);

  test("a restored update that carries a turn's subscription authority gets its record back", async () => {
    const activities = inMemoryArchive(new Map(), 14);
    const scope = await idleSession();
    const [turn] = await shared.admin<{ id: string }[]>`select id::text as id from session_turns
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId}`;
    const updateId = crypto.randomUUID();
    const commandId = crypto.randomUUID();
    const payload = {
      type: "background_command_result",
      commandId,
      state: "exited",
      exitCode: 0,
      reason: "exited",
      outputLocator: { eventType: "sandbox.command.output.delta", commandId },
    };
    // The turn was accepted before the drained Claude cutover, so it holds a
    // legacy record, and an update caused by that turn copies the record.
    const legacy = { personal: [], shared_pool: "none", legacy_scope: "missing" };
    await shared.admin.begin(async (sql) => {
      await sql`insert into opengeni_private.subscription_authority_compat (
          account_id, workspace_id, provider, carrier_kind, turn_id, personal, shared_pool,
          legacy_scope)
        values (${scope.accountId}, ${scope.workspaceId}, 'claude', 'session_turn', ${turn!.id},
          ${sql.json(legacy.personal)}, ${legacy.shared_pool}, ${legacy.legacy_scope})`;
      await sql`insert into session_system_updates
        (id, account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key,
          summary, payload, state, lineage)
        values (${updateId}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
          ${payload.type}, 'info', ${commandId}, ${crypto.randomUUID()}, 'pending input',
          ${sql.json(payload)}, 'pending', ${sql.json({ causalTurnId: turn!.id })})`;
      await sql`insert into opengeni_private.subscription_authority_compat (
          account_id, workspace_id, provider, carrier_kind, system_update_id, personal,
          shared_pool, legacy_scope)
        values (${scope.accountId}, ${scope.workspaceId}, 'claude', 'session_system_update',
          ${updateId}, ${sql.json(legacy.personal)}, ${legacy.shared_pool}, ${legacy.legacy_scope})`;
    });
    const updateRecord = async () =>
      await shared.admin<{ personal: unknown; shared_pool: string; legacy_scope: string }[]>`
        select personal, shared_pool, legacy_scope from opengeni_private.subscription_authority_compat
        where workspace_id = ${scope.workspaceId} and system_update_id = ${updateId}`;
    expect(await updateRecord()).toHaveLength(1);

    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");
    // The purge took the update and, with it, its record.
    expect(await updateRecord()).toEqual([]);

    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    expect((await contentState(scope.sessionId)).content_archive_state).toBeNull();
    expect((await restorableRows(scope)).session_system_updates).toMatchObject([
      { id: updateId, state: "pending" },
    ]);
    expect(await updateRecord()).toEqual([legacy]);
  }, 180_000);

  test("a stored chat whose text holds Unicode line separators comes back unchanged", async () => {
    const activities = inMemoryArchive(new Map<string, Uint8Array>());
    const scope = await idleSession();
    await shared.admin`update session_history_items
      set item_ordered = ${shared.admin.json({ type: "message", role: "assistant", content: "One\u2028two\u2029three" })}
      where workspace_id = ${scope.workspaceId} and session_id = ${scope.sessionId} and position = 1`;
    const before = await restorableRows(scope);
    expect(JSON.stringify(before.session_history_items)).toContain("One\u2028two\u2029three");
    await activities.archiveIdleSessions();
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");

    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    expect(await activities.restoreArchivedSessions(scope)).toEqual({ restored: 1 });
    expect((await contentState(scope.sessionId)).content_archive_state).toBeNull();
    expect(await restorableRows(scope)).toEqual(before);
  }, 180_000);

  test("a stored chat and its sub-chat come back with every row they had, and stay live", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const parent = await idleSession();
    const child = await idleSession(parent);
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set parent_session_id = ${parent.sessionId},
          root_session_id = ${parent.sessionId}
        where workspace_id = ${child.workspaceId} and id = ${child.sessionId}`;
    });
    // How the history's images are sent is part of the row, too.
    await shared.admin`update session_history_items set image_note = 'older'
      where session_id = ${parent.sessionId}`;
    const before = {
      parent: await restorableRows(parent),
      child: await restorableRows(child),
    };
    expect(before.parent.session_history_items![0]).toMatchObject({ image_note: "older" });
    expect(before.parent.session_history_items!.length).toBeGreaterThan(0);
    expect(before.parent.session_attempt_model_context_snapshots!.length).toBeGreaterThan(0);
    // One person's Archive of the chat took the sub-chat with it.
    await shared.admin`update sessions set archived_at = now() - interval '1 hour',
        archive_requested_by = ${parent.subjectId}
      where workspace_id = ${parent.workspaceId}
        and id in (${parent.sessionId}, ${child.sessionId})`;
    for (let pass = 0; pass < 4; pass += 1) {
      expect((await activities.archiveIdleSessions()).failed).toBe(0);
      for (const scope of [parent, child]) {
        if ((await contentState(scope.sessionId)).content_archive_state === null) {
          await deliverWakes(scope);
        }
      }
    }
    for (const scope of [parent, child]) {
      const stored = await contentState(scope.sessionId);
      expect(stored.content_archive_state).toBe("archived");
      expect(await restorableRows(scope)).toMatchObject({ session_history_items: [] });
    }
    const storedKeys = (await contentState(parent.sessionId)).content_archive!.objectKeys!;
    expect(storedKeys.length).toBeGreaterThan(0);

    const unarchived = await unarchiveSession(client.db, parent);
    expect(unarchived?.outcome).toBe("restoring");
    expect([...unarchived!.restoringSessionIds].sort()).toEqual(
      [parent.sessionId, child.sessionId].sort(),
    );
    expect(
      (await getSession(client.db, parent.workspaceId, parent.sessionId))?.retention?.archive,
    ).toMatchObject({ state: "archived", restoring: true });

    expect(await activities.restoreArchivedSessions(parent)).toEqual({ restored: 2 });
    for (const [scope, rows] of [
      [parent, before.parent],
      [child, before.child],
    ] as const) {
      const state = await contentState(scope.sessionId);
      expect(state.content_archive_state).toBeNull();
      expect(state.archived_at).toBeNull();
      expect(await restorableRows(scope)).toEqual(rows);
      const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
      expect(session?.retention?.archive).toBeNull();
    }
    // Streamed fragments are not put back; the readable timeline never left.
    const [events] = await shared.admin<{ deltas: number; completed: number }[]>`
      select count(*) filter (where type = 'agent.message.delta')::int as deltas,
        count(*) filter (where type = 'agent.message.completed')::int as completed
      from session_events where session_id = ${parent.sessionId}`;
    expect(events).toEqual({ deltas: 0, completed: 1 });
    // The stored copies are queued, but older database snapshots still need them.
    const queued = await shared.admin<{ object_key: string }[]>`
      select object_key from opengeni_private.session_archive_object_deletions
      where session_id = ${parent.sessionId}`;
    expect(queued.map((row) => row.object_key).sort()).toEqual([...storedKeys].sort());

    // Restoring again does nothing, the next pass does not store it again,
    // and it takes new messages.
    expect(await activities.restoreArchivedSessions(parent)).toEqual({ restored: 0 });
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(parent.sessionId)).content_archive_state).toBeNull();
    for (const key of storedKeys) expect(objects.has(key)).toBe(true);
    await withWorkspaceSessionActivityRls(client.db, parent.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...parent,
          actor: { type: "human", subjectId: parent.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Carry on",
          resources: [],
          source: "user",
          reasoningEffortFallback: "medium",
        }),
      ),
    );
  }, 180_000);

  test("a chat that was busy when archived is stored, then restored ready for new messages", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const parent = await idleSession();
    const child = await idleSession(parent);
    await shared.admin.begin(async (sql) => {
      await sql`set local session_replication_role = replica`;
      await sql`update sessions set parent_session_id = ${parent.sessionId},
          root_session_id = ${parent.sessionId}
        where workspace_id = ${child.workspaceId} and id = ${child.sessionId}`;
    });
    const prompt = async (text: string) =>
      await withWorkspaceSessionActivityRls(client.db, parent.workspaceId, (db) =>
        db.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof db, {
            ...parent,
            actor: { type: "human", subjectId: parent.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text,
            resources: [],
            source: "user",
            reasoningEffortFallback: "medium",
          }),
        ),
      );
    // Busy with new work when someone archives it with its sub-chat.
    await prompt("Keep going");
    const [archived] = await shared.admin<{ archived_at: Date }[]>`
      update sessions set archived_at = now() - interval '1 hour',
        archive_requested_by = ${parent.subjectId}
      where workspace_id = ${parent.workspaceId}
        and id in (${parent.sessionId}, ${child.sessionId})
      returning archived_at`;
    // The undo window ends: the Archive stops that work like Cancel does.
    expect(
      await activities.stopArchivedSessionWork({
        ...parent,
        archivedAt: archived!.archived_at.toISOString(),
      }),
    ).toEqual({ pending: true });
    for (const scope of [parent, child]) {
      expect((await getSession(client.db, scope.workspaceId, scope.sessionId))?.status).toBe(
        "cancelled",
      );
    }
    for (let pass = 0; pass < 4; pass += 1) {
      expect((await activities.archiveIdleSessions()).failed).toBe(0);
      for (const scope of [parent, child]) {
        if ((await contentState(scope.sessionId)).content_archive_state === null) {
          await deliverWakes(scope);
        }
      }
    }
    for (const scope of [parent, child]) {
      expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");
    }

    expect((await unarchiveSession(client.db, parent))?.outcome).toBe("restoring");
    expect(
      await activities.restoreArchivedSessions({ ...parent, subjectId: parent.subjectId }),
    ).toEqual({ restored: 2 });
    for (const scope of [parent, child]) {
      const session = await getSession(client.db, scope.workspaceId, scope.sessionId);
      expect(session?.status).toBe("idle");
      expect(session?.retention?.archive).toBeNull();
    }
    const [resumed] = await shared.admin<{ direct_control_state: string }[]>`
      select direct_control_state from sessions where id = ${parent.sessionId}`;
    expect(resumed!.direct_control_state).toBe("active");
    // It takes a new message (a cancelled chat refuses it).
    await prompt("Carry on");
    const [queued] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_turns
      where session_id = ${parent.sessionId} and status = 'queued'`;
    expect(queued!.count).toBe(1);
  }, 180_000);

  test("the maintenance pass finishes a restore whose workflow never ran", async () => {
    const objects = new Map<string, Uint8Array>();
    const activities = inMemoryArchive(objects);
    const scope = await idleSession();
    const before = await restorableRows(scope);
    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");
    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    // Not yet: its own workflow gets the first few minutes.
    await activities.archiveIdleSessions();
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");

    await shared.admin`update sessions
      set content_restore_requested_at = content_restore_requested_at - interval '10 minutes'
      where id = ${scope.sessionId}`;
    const pass = await activities.archiveIdleSessions();
    expect(pass.failed).toBe(0);
    expect(pass.restored).toBeGreaterThanOrEqual(1);
    expect((await contentState(scope.sessionId)).content_archive_state).toBeNull();
    expect(await restorableRows(scope)).toEqual(before);
  }, 180_000);

  test("a chat that schedules and other chats posted into is restored with every row it had", async () => {
    const warnings: Record<string, unknown>[] = [];
    const activities = inMemoryArchive(new Map(), 30, warnings);
    const scope = await idleSession();
    // Every kind of turn a chat runs from its inbox: a reusable schedule's
    // occurrence, an occurrence of a schedule that targets this existing
    // chat, and a message another chat's agent sent it.
    const runs = [
      await completeScheduledTurn(scope, "reusable_session"),
      await completeScheduledTurn(scope, "existing_session"),
    ];
    const caller = await idleSession(scope);
    const [callerTurn] = await shared.admin<{ id: string; attempt_id: string }[]>`
      select turn.id::text as id, attempt.id::text as attempt_id
      from session_turns turn join session_turn_attempts attempt on attempt.turn_id = turn.id
      where turn.session_id = ${caller.sessionId} limit 1`;
    const messageId = crypto.randomUUID();
    const operationId = crypto.randomUUID();
    await shared.admin`insert into session_system_updates
      (id, account_id, workspace_id, session_id, kind, classification, source_id, dedupe_key,
        summary, payload, lineage, state)
      values (${messageId}, ${scope.accountId}, ${scope.workspaceId}, ${scope.sessionId},
        'agent_message', 'info', ${caller.sessionId}, ${`agent-message:${operationId}`},
        'Check the numbers',
        ${shared.admin.json({ type: "agent_message", text: "Check the numbers", operationId })},
        ${shared.admin.json({
          callerSessionId: caller.sessionId,
          callerTurnId: callerTurn!.id,
          callerAttemptId: callerTurn!.attempt_id,
          callerExecutionGeneration: 1,
        })}, 'pending')`;
    const messageTurnId = await completeNextTurn(scope);
    const [messageTurn] = await shared.admin<{ source: string; delivered: string | null }[]>`
      select turn.source, update_value.delivered_turn_id::text as delivered
      from session_turns turn
      join session_system_updates update_value on update_value.id = ${messageId}
      where turn.id = ${messageTurnId}`;
    expect(messageTurn).toEqual({ source: "system", delivered: messageTurnId });
    await ageSession(scope);
    const before = await restorableRows(scope);
    const occurrences = (before.session_system_updates as Record<string, unknown>[]).filter(
      (row) => row.kind === "scheduled_occurrence",
    );
    expect(occurrences.map((row) => row.scheduled_task_run_id).sort()).toEqual([...runs].sort());
    expect(occurrences.every((row) => row.state === "delivered")).toBe(true);

    expect((await activities.archiveIdleSessions()).failed).toBe(0);
    expect((await contentState(scope.sessionId)).content_archive_state).toBe("archived");
    // Scheduled-occurrence evidence and the history it delivered are never
    // purged, so they are in the database and in the bundle at once; the
    // agent's message and everything else was purged.
    const kept = await restorableRows(scope);
    expect(kept.session_system_updates).toEqual(occurrences);
    expect(kept.session_history_items!.length).toBe(runs.length);

    expect((await unarchiveSession(client.db, scope))?.outcome).toBe("restoring");
    // The restore offers only the rows the purge took: the kept ones never
    // reach an insert, where their acceptance fences would run again.
    const restored = await refusingReofferedRows(() =>
      activities.restoreArchivedSessions(scope).catch((error: unknown) => String(error)),
    );
    // A failed restore is logged (with its error code and SQL state) and retried.
    expect({ restored, warnings }).toEqual({ restored: { restored: 1 }, warnings: [] });
    expect((await contentState(scope.sessionId)).content_archive_state).toBeNull();
    // Every row is back as it was. The purged message was inserted again, so
    // its subscription authority was stamped and copied again like a newly
    // accepted update's; the kept occurrences were not touched at all.
    const after = await restorableRows(scope);
    const restamped = (rows: unknown[] | undefined) =>
      (rows as Record<string, unknown>[]).map((row) =>
        row.id === messageId ? { ...row, authority_inserted_at: "restamped" } : row,
      );
    expect({ ...after, session_system_updates: restamped(after.session_system_updates) }).toEqual({
      ...before,
      session_system_updates: restamped(before.session_system_updates),
    });
    expect(
      (after.session_system_updates as Record<string, unknown>[]).filter(
        (row) => row.kind === "scheduled_occurrence",
      ),
    ).toEqual(occurrences);

    // The fence still refuses live writes: an occurrence whose run is over
    // cannot be delivered again, neither as a copy nor as the same row.
    const occurrence = await shared.admin<Record<string, unknown>[]>`
      select * from session_system_updates where id = ${occurrences[0]!.id as string}`;
    for (const row of [
      { ...occurrence[0]!, id: crypto.randomUUID(), dedupe_key: crypto.randomUUID() },
      occurrence[0]!,
    ]) {
      const error = await shared.admin`insert into session_system_updates ${shared.admin(row)}
        on conflict do nothing`.catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        code: "P0002",
        where: expect.stringContaining("validate_scheduled_occurrence_accepted_execution"),
      });
    }
    // And the chat takes new messages.
    await withWorkspaceSessionActivityRls(client.db, scope.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...scope,
          actor: { type: "human", subjectId: scope.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Carry on",
          resources: [],
          source: "user",
          reasoningEffortFallback: "medium",
        }),
      ),
    );
  }, 180_000);
});
