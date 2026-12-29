import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { runSessionSecretRedaction, secretRedactionMatcherForValue } from "@opengeni/core";
import {
  applySessionTurnSettlement,
  beginCodemodeAnswerFile,
  bootstrapWorkspace,
  claimCodemodeOperation,
  claimSessionWorkForAttempt,
  CodemodeAnswerMismatchError,
  createDb,
  createSession,
  deleteSessionTreeIfQuiescent,
  initializeSessionStartAtomically,
  linkCodemodeAnswerFile,
  listCodemodeAnswersToStore,
  markCodemodeOperationExecutionStarted,
  moveCodemodeAnswerFile,
  persistAttemptToolCatalog,
  readCodemodeAnswersToStore,
  settleCodemodeOperationWithOutput,
  submitCodemodeOperation,
  unarchiveSession,
  type CodemodeAnswer,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { sql as statement } from "drizzle-orm";
import { createCodeCallAnswerActivities } from "../src/activities/code-call-answers";
import { createSessionArchiveActivities } from "../src/activities/session-archive";
import type { ActivityServices } from "../src/activities/types";

// docs/session-storage-lifecycle.md, "Answers of finished code calls".

const GRANT =
  "grant execute on function opengeni_private.list_codemode_answer_work_v1(timestamptz, boolean, uuid[], integer) to opengeni_app";
const TOKEN = "ghp_Fk3Q9zLm2Xv8Rt5Wy1Pn7Bc4Hd6Js0KaQe";
/** Text a parse and a new serialization would change, or a line reader would split. */
const EXACT = 'a\u2028b "quoted" \\ 1.50 \u0000 \ud83d\ude00';

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("worker-code-call-answers");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  await grantDeferredRuntimeAccess(shared.admin);
  await shared.admin.unsafe(GRANT);
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

// Every pass takes every chat, so each test starts without the last one's.
beforeEach(async () => {
  await shared.admin`delete from workspaces`;
  await shared.admin`delete from opengeni_private.session_archive_object_deletions`;
});

type Chat = { accountId: string; workspaceId: string; subjectId: string; sessionId: string };

/** A chat whose one turn made a code call for each text, all `agedHours` ago. */
async function chatWithAnswers(texts: string[], agedHours = 48) {
  const suffix = crypto.randomUUID();
  const grant = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: suffix,
      accountName: "Code call answers",
      workspaceExternalSource: "test",
      workspaceExternalId: suffix,
      workspaceName: "Code call answers",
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
  const chat: Chat = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
    sessionId: session.id,
  };
  await initializeSessionStartAtomically(client.db, {
    accountId: chat.accountId,
    workspaceId: chat.workspaceId,
    sessionId: chat.sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, chat.workspaceId, {
    sessionId: chat.sessionId,
    workflowId: `session-${chat.sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  const scope = {
    accountId: chat.accountId,
    workspaceId: chat.workspaceId,
    sessionId: chat.sessionId,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
  const { catalog } = createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt: new Date(),
    definitions: [
      {
        identity: { serverId: "docs", toolName: "search" },
        modelName: "docs__search",
        description: "Run search",
        inputSchema: { type: "object", additionalProperties: true },
        source: "docs",
        approval: "none",
        execute: async () => ({ content: [] }),
      },
    ],
  });
  await persistAttemptToolCatalog(client.db, catalog);
  for (const text of texts) {
    const operationId = crypto.randomUUID();
    const claimId = crypto.randomUUID();
    await submitCodemodeOperation(client.db, {
      ...scope,
      call: {
        operationId,
        catalogDigest: catalog.digest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "hello" },
        caller: { kind: "codemode" as const, subjectId: "agent:test" },
      },
    });
    const claim = await claimCodemodeOperation(client.db, {
      ...scope,
      catalogDigest: catalog.digest,
      operationId,
      claimId,
    });
    expect(claim.status).toBe("claimed");
    await markCodemodeOperationExecutionStarted(client.db, { ...scope, operationId, claimId });
    await settleCodemodeOperationWithOutput(client.db, {
      ...scope,
      operationId,
      claimId,
      producerId: "agent:test",
      settlement: { state: "completed", result: { content: [{ type: "text", text }] } },
    });
  }
  await applySessionTurnSettlement(client.db, chat.workspaceId, {
    sessionId: chat.sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { output: "Done." } }],
  });
  await direct(async (sql) => {
    const age = `${agedHours} hours`;
    await sql`update session_turns set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval, finished_at = finished_at - ${age}::interval
      where session_id = ${chat.sessionId}`;
    await sql`update sessions set created_at = created_at - ${age}::interval,
        updated_at = updated_at - ${age}::interval where id = ${chat.sessionId}`;
    await sql`update session_attempt_codemode_calls set completed_at = completed_at - ${age}::interval
      where session_id = ${chat.sessionId}`;
    await sql`update session_workflow_wake_outbox set delivered_revision = wake_revision
      where session_id = ${chat.sessionId}`;
  });
  return chat;
}

/** Change rows as they would be after time has passed, without their triggers. */
async function direct(
  body: (sql: Parameters<Parameters<typeof shared.admin.begin>[1]>[0]) => Promise<void>,
) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await body(sql);
  });
}

type Row = {
  id: string;
  result: string | null;
  codec: number | null;
  file: string | null;
  expired: Date | null;
};

async function rowsOf(chat: Chat) {
  return [
    ...(await shared.admin<Row[]>`
      select operation_id::text as id, result::text as result, outcome_codec_version as codec,
        result_file_id::text as file, result_expired_at as expired
      from session_attempt_codemode_calls where session_id = ${chat.sessionId} order by operation_id`),
  ];
}

async function filesOf(chat: Chat) {
  return [
    ...(await shared.admin<
      { id: string; key: string; compared: boolean; moved: boolean; answers: number }[]
    >`select id::text as id, object_key as key, compared_at is not null as compared,
        moved_at is not null as moved, answers
      from session_codemode_answer_files where session_id = ${chat.sessionId}
      order by created_at, id`),
  ];
}

async function queuedObjects() {
  const rows = await shared.admin<{ key: string; due: boolean }[]>`
    select object_key as key, delete_after <= clock_timestamp() as due
    from opengeni_private.session_archive_object_deletions`;
  return new Map(rows.map((row) => [row.key, row.due]));
}

function memoryStorage() {
  const objects = new Map<string, Uint8Array>();
  const versionOf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const storage = {
    backend: "s3-compatible" as const,
    async putObjectStream(input: { key: string; chunks: AsyncIterable<Uint8Array> }) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.chunks) chunks.push(chunk);
      objects.set(input.key, Buffer.concat(chunks));
    },
    async headObject(key: string) {
      const bytes = objects.get(key);
      return bytes ? { ContentLength: bytes.length, VersionToken: versionOf(bytes) } : null;
    },
    async getObjectRange(input: { key: string; start: number; endInclusive: number }) {
      const bytes = objects.get(input.key);
      if (!bytes) return null;
      return {
        bytes: bytes.subarray(input.start, input.endInclusive + 1),
        versionToken: versionOf(bytes),
      };
    },
    async deleteObject(key: string) {
      objects.delete(key);
    },
  };
  return { objects, storage };
}

function worker(input: {
  mode: "off" | "compare" | "move";
  storage?: object;
  answersPerFile?: number;
  charsPerFile?: number;
  now?: () => number;
}) {
  const warnings: unknown[] = [];
  const services = async () =>
    ({
      db: client.db,
      bus: { publish: async () => undefined },
      objectStorage: input.storage,
      observability: {
        info: () => undefined,
        warn: (message: string, details?: object) => void warnings.push({ message, ...details }),
      },
      settings: testSettings({
        codeCallAnswerStorage: input.mode,
        sessionArchiveEnabled: true,
        sessionArchiveIdleDays: 30,
      }),
    }) as unknown as ActivityServices;
  return {
    warnings,
    answers: createCodeCallAnswerActivities(services, {
      ...(input.answersPerFile ? { answersPerFile: input.answersPerFile } : {}),
      ...(input.charsPerFile ? { charsPerFile: input.charsPerFile } : {}),
      ...(input.now ? { now: input.now } : {}),
    }).storeCodeCallAnswers,
    archive: createSessionArchiveActivities(services),
  };
}

describe("answers of finished code calls", () => {
  test("compare writes and checks the files, and every row keeps its answer", async () => {
    const chat = await chatWithAnswers(["one", EXACT, "three"]);
    const before = await rowsOf(chat);
    const { objects, storage } = memoryStorage();
    const { answers } = worker({ mode: "compare", storage, answersPerFile: 2 });
    expect(await answers()).toMatchObject({
      storage: "compare",
      comparedFiles: 2,
      comparedAnswers: 3,
      differentAnswers: 0,
      movedAnswers: 0,
      failedChats: 0,
    });
    const rows = await rowsOf(chat);
    expect(rows.map(({ id, result, codec }) => ({ id, result, codec }))).toEqual(
      before.map(({ id, result, codec }) => ({ id, result, codec })),
    );
    expect(rows.every((row) => row.file !== null)).toBe(true);
    const files = await filesOf(chat);
    expect(files.map((file) => file.key).sort()).toEqual([...objects.keys()].sort());
    // A second pass finds nothing left to do.
    expect(await answers()).toMatchObject({ comparedFiles: 0, failedChats: 0 });
  }, 120_000);

  test("move empties the rows and keeps the rest of them", async () => {
    const chat = await chatWithAnswers(["one", EXACT]);
    const { storage } = memoryStorage();
    const { answers } = worker({ mode: "move", storage });
    expect(await answers()).toMatchObject({ comparedAnswers: 2, movedFiles: 1, movedAnswers: 2 });
    const rows = await rowsOf(chat);
    expect(rows.map((row) => row.result)).toEqual([null, null]);
    expect(rows.every((row) => row.file !== null && row.expired === null)).toBe(true);
    expect(await filesOf(chat)).toMatchObject([{ compared: true, moved: true, answers: 2 }]);
  }, 120_000);

  describe("in a chat with thousands of waiting answers", () => {
    /** The chat and its `count` oldest waiting answers. */
    async function longChat(count: number) {
      const chat = await chatWithAnswers(["one"]);
      await direct(async (sql) => {
        await sql`insert into session_attempt_codemode_calls
          select (jsonb_populate_record(c, jsonb_build_object('operation_id', gen_random_uuid(),
            'result', jsonb_build_object('text', repeat(md5(n::text), 20))))).*
          from session_attempt_codemode_calls c, generate_series(1, 4000) n
          where c.session_id = ${chat.sessionId}`;
        // Many small chats, so an average chat looks cheap to read whole.
        await sql`insert into session_attempt_codemode_calls
          select (jsonb_populate_record(c, jsonb_build_object('operation_id', gen_random_uuid(),
            'session_id', gen_random_uuid()))).*
          from session_attempt_codemode_calls c where c.session_id = ${chat.sessionId}`;
      });
      await shared.admin`analyze session_attempt_codemode_calls`;
      const due = await listCodemodeAnswersToStore(client.db, chat, {
        endedBefore: new Date(),
        limit: count,
        storedBytes: 10_000_000,
      });
      const answers: CodemodeAnswer[] = [];
      for await (const answer of readCodemodeAnswersToStore(client.db, chat, due, {
        textChars: 10_000_000,
      })) {
        answers.push(answer);
      }
      expect(answers.map(({ id }) => id)).toEqual(due.map(({ id }) => id));
      expect(answers).toHaveLength(count);
      return { chat, answers };
    }

    const link = async (db: typeof client.db, chat: Chat, answers: CodemodeAnswer[]) => {
      const id = crypto.randomUUID();
      const { objectKey } = await beginCodemodeAnswerFile(client.db, chat, {
        id,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      await linkCodemodeAnswerFile(
        db,
        chat,
        { id, bytes: 1, sha256: "0".repeat(64) },
        page(answers),
      );
      return { id, objectKey };
    };

    async function* page(answers: CodemodeAnswer[]) {
      yield answers;
    }

    const linkedTo = async (id: string) =>
      (
        await shared.admin<{ id: string }[]>`select operation_id::text as id
          from session_attempt_codemode_calls where result_file_id = ${id}`
      ).map((row) => row.id);

    const linkedRows = async () =>
      (
        await shared.admin`select 1 from session_attempt_codemode_calls
        where result_file_id is not null`
      ).length;

    test("comparing and moving a file reads its own rows, whatever its connection did before", async () => {
      const { chat, answers: waiting } = await longChat(40);
      const small = await chatWithAnswers(["one"]);
      const [only] = await shared.admin<CodemodeAnswer[]>`
        select operation_id::text as id, outcome_codec_version as codec, result::text as answer
        from session_attempt_codemode_calls where session_id = ${small.sessionId}`;
      for (const [before, first] of [
        [chat, waiting[0]!],
        [small, only!],
      ] as const) {
        const answers = waiting.splice(0, 20);
        const connection = createDb(shared.appUrl, { max: 1 });
        /** Rows of the table that PostgreSQL read for `work`. */
        const rowsRead = async (work: (db: typeof client.db) => Promise<unknown>) =>
          await connection.db.transaction(async (tx) => {
            await work(tx as unknown as typeof client.db);
            const [stats] = (await tx.execute(statement`
              select (seq_tup_read + idx_tup_fetch)::integer as rows from pg_stat_xact_user_tables
              where relname = 'session_attempt_codemode_calls'`)) as unknown as { rows: number }[];
            return stats!.rows;
          });
        try {
          // Enough runs that PostgreSQL may keep a plan. None of them links anything.
          for (let run = 0; run < 7; run += 1) {
            const other = { ...first, answer: `${first.answer} ` };
            await expect(link(connection.db, before, [other])).rejects.toThrow("differ");
          }
          let file!: { id: string; objectKey: string };
          const compared = await rowsRead(
            async (db) => void (file = await link(db, chat, answers)),
          );
          const moved = await rowsRead(
            async (db) =>
              void (await moveCodemodeAnswerFile(
                db,
                chat,
                { ...file, answers: 20 },
                page(answers),
              )),
          );
          expect({ compared: compared < 200, moved: moved < 200 }, `${compared}, ${moved}`).toEqual(
            {
              compared: true,
              moved: true,
            },
          );
        } finally {
          await connection.close();
        }
      }
    }, 120_000);

    test("exactly the rows that equal the file are linked", async () => {
      const { chat, answers } = await longChat(20);
      const [elsewhere] = await shared.admin<CodemodeAnswer[]>`
        select operation_id::text as id, outcome_codec_version as codec, result::text as answer
        from session_attempt_codemode_calls where session_id <> ${chat.sessionId} limit 1`;
      const first = answers[0]!;
      const different: Record<string, CodemodeAnswer> = {
        text: { ...first, answer: `${first.answer} ` },
        "codec version": { ...first, codec: first.codec === null ? 1 : null },
        "another answer's text": { ...first, answer: answers[1]!.answer },
        "unknown ID": { ...first, id: crypto.randomUUID() },
        "another chat": elsewhere!,
      };
      for (const [kind, answer] of Object.entries(different)) {
        const outcome = await link(client.db, chat, [answer, ...answers.slice(1)]).catch(
          (error: unknown) => error,
        );
        expect(outcome, kind).toBeInstanceOf(CodemodeAnswerMismatchError);
        expect((outcome as CodemodeAnswerMismatchError).answers, kind).toBe(1);
        expect(await linkedRows(), kind).toBe(0);
      }
      const { id } = await link(client.db, chat, answers);
      expect((await linkedTo(id)).sort()).toEqual(answers.map((answer) => answer.id).sort());
      expect(await linkedRows()).toBe(20);
    }, 120_000);

    test("two workers on the same chat never link an answer twice", async () => {
      const { chat, answers } = await longChat(1_000);
      const same = await Promise.allSettled(
        [0, 1].map(async () => await link(client.db, chat, answers)),
      );
      const linked = same.filter((result) => result.status === "fulfilled");
      const refused = same.filter((result) => result.status === "rejected");
      expect(linked).toHaveLength(1);
      expect(refused.map((result) => result.reason)).toEqual([
        expect.any(CodemodeAnswerMismatchError),
      ]);
      expect((await linkedTo(linked[0]!.value.id)).sort()).toEqual(
        answers.map((answer) => answer.id).sort(),
      );
      expect(await linkedRows()).toBe(1_000);

      // The next answers, half each: neither waits for or loses anything to the other.
      const due = await listCodemodeAnswersToStore(client.db, chat, {
        endedBefore: new Date(),
        limit: 1_000,
        storedBytes: 10_000_000,
      });
      const next: CodemodeAnswer[] = [];
      for await (const answer of readCodemodeAnswersToStore(client.db, chat, due, {
        textChars: 10_000_000,
      })) {
        next.push(answer);
      }
      const halves = [next.slice(0, 500), next.slice(500)];
      const files = await Promise.all(
        halves.map(async (half) => await link(client.db, chat, half)),
      );
      for (const [index, file] of files.entries()) {
        expect((await linkedTo(file.id)).sort()).toEqual(
          halves[index]!.map((answer) => answer.id).sort(),
        );
      }
      expect(await linkedRows()).toBe(2_000);
    }, 120_000);
  });

  test("off, a recent turn and one that still waits leave everything alone", async () => {
    const { objects, storage } = memoryStorage();
    const old = await chatWithAnswers(["old"]);
    expect(await worker({ mode: "off", storage }).answers()).toMatchObject({ comparedFiles: 0 });
    expect(await filesOf(old)).toEqual([]);
    await direct(async (sql) => void (await sql`delete from sessions where id = ${old.sessionId}`));

    const recent = await chatWithAnswers(["recent"], 23);
    const waiting: Chat[] = [];
    for (const status of ["requires_action", "recovering", "waiting_capacity"]) {
      const chat = await chatWithAnswers([status]);
      await direct(async (sql) => {
        await sql`update session_turns set status = ${status}, finished_at = null
          where session_id = ${chat.sessionId}`;
      });
      waiting.push(chat);
    }
    expect(await worker({ mode: "move", storage }).answers()).toMatchObject({ comparedFiles: 0 });
    for (const chat of [recent, ...waiting]) {
      expect((await rowsOf(chat)).every((row) => row.result !== null && row.file === null)).toBe(
        true,
      );
    }
    expect(objects.size).toBe(0);
  }, 180_000);

  test("one row that changed since it was compared keeps the whole file from moving", async () => {
    const chat = await chatWithAnswers(["one", "two"]);
    const { objects, storage } = memoryStorage();
    await worker({ mode: "compare", storage }).answers();
    const [first] = await filesOf(chat);
    const [changed] = await rowsOf(chat);
    await direct(async (sql) => {
      await sql`update session_attempt_codemode_calls
        set result = ${sql.json({ content: [{ type: "text", text: "changed" }] })}
        where operation_id = ${changed!.id}`;
    });
    const { answers } = worker({ mode: "move", storage });
    expect(await answers()).toMatchObject({ differentAnswers: 1, movedAnswers: 0 });
    const kept = await rowsOf(chat);
    expect(kept.every((row) => row.result !== null && row.file === null)).toBe(true);
    expect(await filesOf(chat)).toEqual([]);
    expect((await queuedObjects()).get(first!.key)).toBe(true);
    // The next pass writes what the rows say now.
    expect(await answers()).toMatchObject({ comparedAnswers: 2, movedAnswers: 2 });
    expect(objects.size).toBe(2);
  }, 120_000);

  test("storage that is missing, down or gives back something else changes no row", async () => {
    const chat = await chatWithAnswers(["one"]);
    const { storage } = memoryStorage();
    const before = await rowsOf(chat);
    const without = worker({ mode: "move" });
    expect(await without.answers()).toMatchObject({ comparedFiles: 0, failedChats: 0 });
    expect(without.warnings).toHaveLength(1);
    const down = {
      ...storage,
      putObjectStream: async () => {
        throw new Error("down");
      },
    };
    expect(await worker({ mode: "move", storage: down }).answers()).toMatchObject({
      failedChats: 1,
      movedAnswers: 0,
    });
    expect(await rowsOf(chat)).toEqual(before);
    expect(await filesOf(chat)).toEqual([]);

    // Lost after it was compared: the rows still hold their answers.
    const lost = memoryStorage();
    await worker({ mode: "compare", storage: lost.storage }).answers();
    lost.objects.clear();
    expect(await worker({ mode: "move", storage: lost.storage }).answers()).toMatchObject({
      failedChats: 1,
      movedAnswers: 0,
    });
    expect((await rowsOf(chat)).map((row) => row.result)).toEqual(before.map((row) => row.result));
  }, 120_000);

  test("a chat that fails does not hold up the others, however many answers it has", async () => {
    const failing = await chatWithAnswers(["one"], 72);
    const other = await chatWithAnswers(["two"]);
    await direct(async (sql) => {
      await sql`insert into session_attempt_codemode_calls
        select (jsonb_populate_record(c, jsonb_build_object('operation_id', gen_random_uuid()))).*
        from session_attempt_codemode_calls c, generate_series(1, 20000)
        where c.session_id = ${failing.sessionId}`;
    });
    const { storage } = memoryStorage();
    const down = {
      ...storage,
      putObjectStream: async (input: Parameters<typeof storage.putObjectStream>[0]) => {
        if (input.key.includes(failing.sessionId)) throw new Error("down");
        await storage.putObjectStream(input);
      },
    };
    expect(await worker({ mode: "compare", storage: down }).answers()).toMatchObject({
      comparedAnswers: 1,
      failedChats: 1,
    });
    expect((await rowsOf(other)).every((row) => row.file !== null)).toBe(true);
  }, 180_000);

  test("a file stops at a limit of text, however small its answers are stored", async () => {
    const chat = await chatWithAnswers([" ".repeat(400_000), " ".repeat(400_001), "three"]);
    const { storage } = memoryStorage();
    const { answers } = worker({ mode: "move", storage, charsPerFile: 300_000 });
    expect(await answers()).toMatchObject({ comparedFiles: 3, movedAnswers: 3, failedChats: 0 });
    expect((await filesOf(chat)).map((file) => file.answers)).toEqual([1, 1, 1]);
  }, 120_000);

  test("a chat deleted during the upload leaves no object and is no difference", async () => {
    const chat = await chatWithAnswers(["one"]);
    const { objects, storage } = memoryStorage();
    const deleting = {
      ...storage,
      putObjectStream: async (input: Parameters<typeof storage.putObjectStream>[0]) => {
        expect((await deleteSessionTreeIfQuiescent(client.db, chat)).status).toBe("deleted");
        // The queued deletion runs before the object exists.
        await shared.admin`delete from opengeni_private.session_archive_object_deletions`;
        await storage.putObjectStream(input);
      },
    };
    const { answers, warnings } = worker({ mode: "move", storage: deleting });
    expect(await answers()).toMatchObject({ differentAnswers: 0, failedChats: 0 });
    expect(warnings).toEqual([]);
    expect(objects.size).toBe(0);
  }, 120_000);

  test("nothing runs until the list is granted", async () => {
    const chat = await chatWithAnswers(["one"]);
    await shared.admin.unsafe(GRANT.replace("grant", "revoke").replace(" to ", " from "));
    try {
      const refused = worker({ mode: "move", storage: memoryStorage().storage });
      expect(await refused.answers()).toMatchObject({ comparedFiles: 0 });
      expect(refused.warnings).toHaveLength(1);
      expect(await filesOf(chat)).toEqual([]);
    } finally {
      await shared.admin.unsafe(GRANT);
    }
  }, 120_000);

  test("a file past its time goes, and its rows say so, also when the setting is off", async () => {
    const moved = await chatWithAnswers(["moved"]);
    const { objects, storage } = memoryStorage();
    await worker({ mode: "move", storage }).answers();
    const compared = await chatWithAnswers(["compared"]);
    await worker({ mode: "compare", storage }).answers();
    const unfinished = crypto.randomUUID();
    await shared.admin`update session_codemode_answer_files set expires_at = now()`;
    await shared.admin`insert into session_codemode_answer_files
      (id, account_id, workspace_id, session_id, object_key, created_at, expires_at)
      values (${unfinished}, ${moved.accountId}, ${moved.workspaceId}, ${moved.sessionId},
        'unfinished', now() - interval '3 hours', now() + interval '60 days')`;
    const off = worker({ mode: "off", storage });
    expect(await off.answers()).toMatchObject({ expiredFiles: 2, unfinishedFiles: 1 });
    expect(await rowsOf(moved)).toMatchObject([{ result: null, file: null }]);
    expect((await rowsOf(moved))[0]!.expired).toBeInstanceOf(Date);
    // An answer still in its row was not lost with the copy.
    expect(await rowsOf(compared)).toMatchObject([{ file: null, expired: null }]);
    expect((await rowsOf(compared))[0]!.result).toContain("compared");
    expect(await queuedObjects()).toHaveProperty("size", 3);
    await off.archive.archiveIdleSessions();
    expect(objects.size).toBe(0);
  }, 120_000);

  test("the archive holds moved answers by itself, and a restore puts them back", async () => {
    const chat = await chatWithAnswers(["one", EXACT, "three"], 40 * 24);
    const before = await rowsOf(chat);
    const { objects, storage } = memoryStorage();
    const { answers, archive } = worker({ mode: "move", storage, answersPerFile: 2 });
    expect(await answers()).toMatchObject({ movedFiles: 2, movedAnswers: 3 });
    const keys = (await filesOf(chat)).map((file) => file.key);
    expect(await archive.archiveIdleSessions()).toMatchObject({ archived: 1, failed: 0 });
    expect(await rowsOf(chat)).toEqual([]);
    expect(await filesOf(chat)).toEqual([]);
    // Kept for a while: a database restored to before the archive names them.
    const queued = await queuedObjects();
    for (const key of keys) expect(queued.get(key)).toBe(false);
    // The bundle needs none of them.
    for (const key of keys) objects.delete(key);
    expect((await unarchiveSession(client.db, chat))?.outcome).toBe("restoring");
    expect(await archive.restoreArchivedSessions(chat)).toEqual({ restored: 1 });
    expect(await rowsOf(chat)).toEqual(before);
  }, 180_000);

  test("deleting a chat or its workspace deletes the stored answers", async () => {
    const { objects, storage } = memoryStorage();
    const { answers, archive } = worker({ mode: "move", storage });
    const [chat, inWorkspace] = [await chatWithAnswers(["one"]), await chatWithAnswers(["two"])];
    await answers();
    expect(objects.size).toBe(2);
    expect((await deleteSessionTreeIfQuiescent(client.db, chat)).status).toBe("deleted");
    await shared.admin`delete from workspaces where id = ${inWorkspace.workspaceId}`;
    expect([...(await queuedObjects()).values()]).toEqual([true, true]);
    await archive.archiveIdleSessions();
    expect(objects.size).toBe(0);
  }, 120_000);

  test("a secret scrub reaches moved and compared answers", async () => {
    const { objects, storage } = memoryStorage();
    const moved = await chatWithAnswers([`token ${TOKEN}`, "clean"]);
    await worker({ mode: "move", storage }).answers();
    const [old] = await filesOf(moved);
    const scrub = (chat: Chat, dryRun: boolean) =>
      runSessionSecretRedaction(
        client.db,
        { accountId: chat.accountId, workspaceId: chat.workspaceId },
        {
          sessionIds: [chat.sessionId],
          matchers: [secretRedactionMatcherForValue(TOKEN, "secret:test/token")!],
          dryRun,
          storage: storage as unknown as ObjectStorage,
        },
      );
    const counted = await scrub(moved, true);
    expect(counted.failures).toEqual([]);
    expect(counted.tables.code_call_answer_files).toEqual({
      rowsMatched: 1,
      rowsChanged: 0,
      matches: 1,
    });
    expect(await filesOf(moved)).toEqual([old!]);
    const applied = await scrub(moved, false);
    expect(applied.failures).toEqual([]);
    expect(applied.tables.code_call_answer_files).toMatchObject({ rowsChanged: 1 });
    const [next] = await filesOf(moved);
    expect(next!.key).not.toBe(old!.key);
    expect((await queuedObjects()).get(old!.key)).toBe(true);
    expect((await scrub(moved, true)).tables.code_call_answer_files!.rowsMatched).toBe(0);
    expect(objects.has(next!.key)).toBe(true);

    // Still in the rows as well: both are scrubbed, and stay equal.
    const compared = await chatWithAnswers([`token ${TOKEN}`]);
    await worker({ mode: "compare", storage }).answers();
    expect((await scrub(compared, false)).failures).toEqual([]);
    expect((await rowsOf(compared))[0]!.result).not.toContain(TOKEN);
    expect(await worker({ mode: "move", storage }).answers()).toMatchObject({
      differentAnswers: 0,
      movedAnswers: 1,
    });
  }, 180_000);
});
