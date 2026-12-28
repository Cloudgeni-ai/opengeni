import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import {
  DocumentReadStoppedError,
  type DocumentServices,
  LiteParseDocumentParser,
} from "@opengeni/documents";
import {
  createOrchestratorPgBoss,
  openPostgresJobsRuntime,
  ORCHESTRATOR_JOB_QUEUES,
  OrchestratorJobs,
  type PostgresJobsRuntime,
} from "@opengeni/orchestrator/jobs";
import {
  createOrchestratorActivityExecution,
  orchestratorJobsSchema,
  runInOrchestratorActivityContext,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDocumentActivities } from "../src/activities/documents";
import type {
  ControlActivityServices,
  IndexDocumentInput,
  StartDocumentIndexRound,
} from "../src/activities/types";
import {
  DOCUMENT_INDEX_LAST_ROUND,
  documentIndexRoundWorkflowId,
  type DocumentIndexWait,
  FIRST_DOCUMENT_INDEX_WAIT,
} from "../src/document-index-contract";
import { jobStepDefinition } from "../src/orchestrator/jobs/definitions";

// A document whose worker dies while reading it, on real PostgreSQL and the
// restricted runtime role, with the policy both engines run it under.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let opened: PostgresJobsRuntime | null = null;

type Round = Parameters<StartDocumentIndexRound>[0];
/** The rounds started so far; an id that is already there starts nothing. */
let rounds: Round[] = [];
let failingStarts = 0;
const startDocumentIndexRound: StartDocumentIndexRound = async (round) => {
  if (failingStarts > 0) {
    failingStarts -= 1;
    throw new Error("the engine is not available");
  }
  if (rounds.some(({ workflowId }) => workflowId === round.workflowId)) return "already_running";
  rounds.push(round);
  return "started";
};
const roundsOf = (input: IndexDocumentInput) =>
  rounds.filter((round) => round.input.documentId === input.documentId);
const nextRound = (input: IndexDocumentInput) => {
  const round = roundsOf(input).at(-1);
  if (!round) throw new Error("the document did not go back in line");
  return round;
};

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("document-index-recovery", "og_docs");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterEach(async () => {
  rounds = [];
  failingStarts = 0;
  await opened?.close();
  opened = null;
}, 60_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

const bytes = new TextEncoder().encode("Renewal: 1 December.");

async function queuedDocument(filename = "Acme.txt", contentType = "text/plain") {
  const admin = shared!.admin;
  await admin.unsafe(`set search_path to "${shared!.schema}", public`);
  const [accountId, workspaceId, fileId, baseId, documentId] = Array.from({ length: 5 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string, string];
  await admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Documents')`;
  await admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Sources')`;
  await admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready',${filename},${filename},${contentType},${bytes.length},'test',${fileId})`;
  await admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId},${accountId},${workspaceId},'Contracts')`;
  await admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,curation_status,
    authority_kind,authority_workspace_id) VALUES(${documentId},${accountId},${workspaceId},${workspaceId},${baseId},${fileId},
    'queued','Acme contract','pending','workspace',${workspaceId})`;
  const status = async () => {
    const [row] = await admin`SELECT status, error FROM documents WHERE id=${documentId}`;
    return row as unknown as { status: string; error: string | null };
  };
  return { input: { accountId, workspaceId, documentId }, fileId, status };
}

function documentActivities(
  whileReading?: (read: number, signal: AbortSignal | undefined) => Promise<void>,
) {
  const reads = { count: 0 };
  const activities = createDocumentActivities(
    async () =>
      ({
        db: client!.db,
        objectStorage: { getObjectBytes: async () => ({ bytes }) },
        startDocumentIndexRound,
      }) as unknown as ControlActivityServices,
    async () =>
      ({
        parser: {
          name: "test-parser",
          parse: async (input: Uint8Array, _file: unknown, options?: { signal?: AbortSignal }) => {
            reads.count += 1;
            await whileReading?.(reads.count, options?.signal);
            return { text: new TextDecoder().decode(input), metadata: {} };
          },
        },
      }) as unknown as DocumentServices,
    undefined,
    [],
  );
  return { activities, reads };
}

/** Run one attempt the way either engine does. */
async function attempt(
  activities: ReturnType<typeof documentActivities>["activities"],
  input: IndexDocumentInput,
  number: number,
  request = "first",
  started?: (execution: ReturnType<typeof createOrchestratorActivityExecution>) => void,
) {
  let heartbeats = 0;
  const workflowId = `document-index-${input.documentId}-${request}`;
  const round = input.wait?.round ?? 0;
  const execution = createOrchestratorActivityExecution(
    {
      activityId: "index",
      activityType: "indexDocument",
      taskQueue: "test",
      workflowId: round > 0 ? documentIndexRoundWorkflowId(workflowId, round) : workflowId,
      workflowRunId: `pg:${request}:${round}`,
      workflowType: "documentIndexWorkflow",
      attempt: number,
    },
    { heartbeat: () => void (heartbeats += 1) },
  );
  started?.(execution);
  const document = await runInOrchestratorActivityContext(execution, () =>
    activities.indexDocument(input),
  );
  return { document, heartbeats };
}

const skip = () => !shared;
const couldNotBeRead = { status: "failed", error: "The file could not be read. Try again." };

/** What a person's "Try again" does to the row. */
async function requestAgain(documentId: string) {
  await shared!.admin`UPDATE documents SET status='queued', error=NULL WHERE id=${documentId}`;
}

test("a document whose worker died is read again by another worker", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  const jobsSchema = orchestratorJobsSchema(shared!.schema);
  const workflowId = `document-index-${input.documentId}`;
  // This worker takes the job and dies: pg-boss records the lost heartbeat.
  const dead = createOrchestratorPgBoss({
    db: client!.db,
    dbSchema: shared!.schema,
    role: "api",
  });
  await dead.start();
  await new OrchestratorJobs(dead, client!.db, {
    dbSchema: shared!.schema,
    workflows: ORCHESTRATOR_WORKFLOWS,
  }).startWorkflow({ workflowType: "documentIndexWorkflow", workflowId, input });
  const [claimed] = (await dead.fetch(ORCHESTRATOR_JOB_QUEUES.control, {
    batchSize: 1,
    includeMetadata: true,
  })) as unknown as Array<{ id: string; heartbeatSeconds: number | null }>;
  expect(claimed!.heartbeatSeconds).toBe(120);
  await dead.fail(ORCHESTRATOR_JOB_QUEUES.control, claimed as never, {
    message: "job heartbeat timeout",
  });
  await dead.stop({ graceful: false, close: false } as never);
  // Skip the retry's delay.
  await shared!.admin.unsafe(`update ${jobsSchema}.job set start_after = now() where id = $1`, [
    claimed!.id,
  ]);

  const { activities, reads } = documentActivities();
  opened = await openPostgresJobsRuntime({
    workflows: ORCHESTRATOR_WORKFLOWS,
    definitions: jobStepDefinition,
    settings: { dbSchema: shared!.schema },
    db: client!.db,
    role: "control",
    log: { info: () => undefined, warn: () => undefined },
    idlePollMs: 100,
    shutdownGraceMs: 2_000,
  });
  opened.runLanes(activities);
  const deadline = Date.now() + 30_000;
  while ((await status()).status !== "ready" && Date.now() < deadline) await Bun.sleep(100);
  expect(await status()).toEqual({ status: "ready", error: null });
  expect(reads.count).toBe(1);
}, 60_000);

test("a document that lost every read ends as failed, so it can be retried", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  const { activities, reads } = documentActivities();
  const { document } = await attempt(activities, input, 4);
  expect(document.status).toBe("failed");
  expect(reads.count).toBe(0);
  expect(await status()).toEqual(couldNotBeRead);
});

test("a read stopped by a worker shutting down is made again by the next attempt", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  let shutDown!: () => void;
  const { activities, reads } = documentActivities(async (read, signal) => {
    if (read > 1) return;
    shutDown();
    signal?.throwIfAborted();
    throw new Error("the read was not told to stop");
  });
  const stopped = attempt(activities, input, 1, "first", (execution) => {
    shutDown = () => execution.cancel("WORKER_SHUTDOWN");
  });
  await expect(stopped).rejects.toThrow("WORKER_SHUTDOWN");
  expect(await status()).toEqual({ status: "indexing", error: null });
  expect((await attempt(activities, input, 2)).document.status).toBe("ready");
  expect(reads.count).toBe(2);
});

test("a read that outlives its request's last attempt leaves the failure as it is", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  const { activities, reads } = documentActivities(async () => {
    // Its worker was declared lost, and the attempts ran out meanwhile.
    expect((await attempt(activities, input, 4)).document.status).toBe("failed");
  });
  await attempt(activities, input, 3);
  expect(reads.count).toBe(1);
  expect(await status()).toEqual(couldNotBeRead);
  // A new request reads it.
  const retry = documentActivities();
  await requestAgain(input.documentId);
  await attempt(retry.activities, input, 1, "second");
  expect(await status()).toEqual({ status: "ready", error: null });
});

test("a request's last attempt leaves a newer request alone", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  // The first request failed the document, but the engine never heard of it.
  const failing = documentActivities(async () => {
    throw new Error("unreadable");
  });
  await attempt(failing.activities, input, 3);
  expect(await status()).toEqual({ status: "failed", error: "unreadable" });
  await requestAgain(input.documentId);
  await attempt(failing.activities, input, 4);
  expect(await status()).toEqual({ status: "queued", error: null });
  // The same while the newer request is reading.
  const { activities } = documentActivities(async () => {
    await attempt(failing.activities, input, 4);
    expect(await status()).toEqual({ status: "indexing", error: null });
  });
  await attempt(activities, input, 1, "second");
  expect(await status()).toEqual({ status: "ready", error: null });
});

test("a read left by a worker on the previous release can be ended too", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  await shared!.admin`UPDATE documents SET status='indexing', indexing_run_id=${crypto.randomUUID()}
    WHERE id=${input.documentId}`;
  await attempt(documentActivities().activities, input, 4);
  expect(await status()).toEqual(couldNotBeRead);
});

test("a document that was finished is not read again when only the answer was lost", async () => {
  if (skip()) return;
  const { input } = await queuedDocument();
  const { activities, reads } = documentActivities();
  const first = await attempt(activities, input, 1);
  expect(first.document.status).toBe("ready");
  expect(first.heartbeats).toBeGreaterThan(0);
  for (const number of [2, 4]) {
    expect((await attempt(activities, input, number)).document.status).toBe("ready");
  }
  expect(reads.count).toBe(1);
});

/** The real parser's turns, with a reading that ends when the test says so. */
function slowParser() {
  const started: string[] = [];
  const larges: Array<boolean | undefined> = [];
  const gates = new Map<string, PromiseWithResolvers<void>>();
  const gate = (fileId: string) => {
    if (!gates.has(fileId)) gates.set(fileId, Promise.withResolvers<void>());
    return gates.get(fileId)!;
  };
  class SlowParser extends LiteParseDocumentParser {
    override async parse(
      input: Uint8Array,
      file: { id: string },
      options: { large?: boolean | undefined } = {},
    ) {
      started.push(file.id);
      larges.push(options.large);
      await gate(file.id).promise;
      return { text: new TextDecoder().decode(input), metadata: {} };
    }
  }
  return {
    parser: new SlowParser(),
    started,
    larges,
    finishFile: (id: string) => gate(id).resolve(),
  };
}

function waitingActivities(
  parser: DocumentServices["parser"],
  wait = { milliseconds: 200, inLine: 16, inLinePerWorkspace: 12 },
) {
  return createDocumentActivities(
    async () =>
      ({
        db: client!.db,
        objectStorage: { getObjectBytes: async () => ({ bytes }) },
        startDocumentIndexRound,
      }) as unknown as ControlActivityServices,
    async () => ({ parser }) as unknown as DocumentServices,
    wait,
    [],
  );
}

const pdf = () => queuedDocument("Acme.pdf", "application/pdf");
const queued = { status: "queued", error: null };
const inLine = (input: IndexDocumentInput, wait: Partial<DocumentIndexWait> = {}) => ({
  ...input,
  wait: { ...FIRST_DOCUMENT_INDEX_WAIT, ...wait },
});

/** Two slow files from two workspaces hold both places until `finish`. */
async function bothPlacesTaken() {
  const slow = slowParser();
  const activities = waitingActivities(slow.parser);
  const holders = [await pdf(), await pdf()];
  const reading = holders.map((each) => attempt(activities, inLine(each.input), 1));
  const deadline = Date.now() + 10_000;
  while (slow.started.length < 2 && Date.now() < deadline) await Bun.sleep(20);
  expect(slow.started).toHaveLength(2);
  const holding = [...slow.started];
  return {
    ...slow,
    activities,
    finish: async () => {
      for (const id of holding) slow.finishFile(id);
      for (const { document } of await Promise.all(reading)) expect(document.status).toBe("ready");
    },
  };
}

test("a document that waits for two slow files goes back in line and is read later", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, fileId, status } = await pdf();
  let next: IndexDocumentInput = input;
  // More rounds than a document has reading attempts: waiting never uses those.
  for (const round of [1, 2, 3, 4]) {
    await attempt(taken.activities, next, 1);
    const started = nextRound(input);
    expect(started).toMatchObject({
      workspaceId: input.workspaceId,
      workflowId: `document-index-${input.documentId}-first:round-${round}`,
      input: { ...input, wait: { round, reads: 0, large: false } },
    });
    expect(started.delayMs).toBeGreaterThan(0);
    expect(await status()).toEqual(queued);
    next = started.input;
  }
  expect(taken.started).not.toContain(fileId);
  await taken.finish();
  taken.finishFile(fileId);
  expect((await attempt(taken.activities, next, 1)).document.status).toBe("ready");
  expect(await status()).toEqual({ status: "ready", error: null });
}, 60_000);

test("reads lost before a wait still count after it", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, fileId, status } = await pdf();
  // Two reads of this document were lost; its third attempt has to wait.
  const losing = documentActivities(async () => {
    throw new DocumentReadStoppedError();
  });
  for (const number of [1, 2])
    await expect(attempt(losing.activities, input, number)).rejects.toThrow();
  await attempt(taken.activities, input, 3);
  expect(nextRound(input).input.wait).toEqual({ round: 1, reads: 2, large: false });
  await taken.finish();
  const lost = inLine(input, { round: 1, reads: 2 });
  // Its last read starts, and that worker is lost too.
  const lastRead = attempt(taken.activities, lost, 1);
  const deadline = Date.now() + 10_000;
  while (!taken.started.includes(fileId) && Date.now() < deadline) await Bun.sleep(20);
  await attempt(taken.activities, lost, 2);
  expect(taken.started.filter((id) => id === fileId)).toHaveLength(1);
  expect(await status()).toEqual(couldNotBeRead);
  taken.finishFile(fileId);
  await lastRead;
  expect(await status()).toEqual(couldNotBeRead);
}, 60_000);

test("a worker shutting down leaves a waiting document in line, at no cost", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, status } = await pdf();
  const patient = waitingActivities(taken.parser, {
    milliseconds: 30_000,
    inLine: 16,
    inLinePerWorkspace: 12,
  });
  await attempt(patient, inLine(input), 1, "first", (execution) => {
    setTimeout(() => execution.cancel("WORKER_SHUTDOWN"), 500);
  });
  expect(nextRound(input).input.wait).toMatchObject({ round: 1, reads: 0 });
  expect(await status()).toEqual(queued);
  await taken.finish();
}, 60_000);

test("a full line sends a document back at once, and the last round says to try again", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, status } = await pdf();
  const full = waitingActivities(taken.parser, {
    milliseconds: 30_000,
    inLine: 0,
    inLinePerWorkspace: 0,
  });
  const started = performance.now();
  await attempt(full, inLine(input), 1);
  expect(roundsOf(input)).toHaveLength(1);
  expect(performance.now() - started).toBeLessThan(10_000);
  await expect(
    attempt(full, inLine(input, { round: DOCUMENT_INDEX_LAST_ROUND }), 1),
  ).resolves.toMatchObject({ document: { status: "failed" } });
  expect(await status()).toEqual({
    status: "failed",
    error: "Other files are being read right now. Try again in a moment.",
  });
  await taken.finish();
}, 60_000);

test("a round is started once, however often its attempt is repeated", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, fileId, status } = await pdf();
  await attempt(taken.activities, input, 1);
  // Its answer was lost: the document is not read or put in line a second time.
  for (const number of [2, 4]) await attempt(taken.activities, input, number);
  expect(roundsOf(input)).toHaveLength(1);
  expect(await status()).toEqual(queued);
  await taken.finish();
  // The next round is reading when the repeated attempt arrives.
  const reading = attempt(taken.activities, nextRound(input).input, 1);
  const deadline = Date.now() + 10_000;
  while (!taken.started.includes(fileId) && Date.now() < deadline) await Bun.sleep(20);
  await attempt(taken.activities, input, 2);
  taken.finishFile(fileId);
  await reading;
  expect(taken.started.filter((id) => id === fileId)).toHaveLength(1);
  expect(await status()).toEqual({ status: "ready", error: null });
}, 60_000);

test("a round that could not be started is started by the next attempt", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, status } = await pdf();
  failingStarts = 1;
  await expect(attempt(taken.activities, input, 3)).rejects.toThrow("not available");
  expect(await status()).toEqual(queued);
  await attempt(taken.activities, input, 4);
  expect(nextRound(input).input.wait).toEqual({ round: 1, reads: 2, large: false });

  // An engine that stays away ends the document instead of leaving it queued.
  const lost = await pdf();
  failingStarts = Number.POSITIVE_INFINITY;
  for (const number of [1, 2, 3])
    await expect(attempt(taken.activities, lost.input, number)).rejects.toThrow("not available");
  await attempt(taken.activities, lost.input, 4);
  expect(await lost.status()).toEqual(couldNotBeRead);
  await taken.finish();
}, 60_000);

test("a repeated attempt leaves a document that a later round put in line", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, fileId, status } = await pdf();
  const runId = async () =>
    (
      await shared!.admin`SELECT indexing_run_id AS id FROM documents WHERE id=${input.documentId}`
    )[0]!.id as string;
  await attempt(taken.activities, input, 1);
  await attempt(taken.activities, nextRound(input).input, 1);
  const secondRound = await runId();
  for (const number of [2, 4]) {
    await attempt(taken.activities, input, number);
    expect(await runId()).toBe(secondRound);
  }
  expect(roundsOf(input)).toHaveLength(2);
  await taken.finish();
  taken.finishFile(fileId);
  await attempt(taken.activities, nextRound(input).input, 1);
  expect(taken.started.filter((id) => id === fileId)).toHaveLength(1);
  expect(await status()).toEqual({ status: "ready", error: null });
}, 60_000);

test("a last attempt ends its own waiting document, never another request's", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const other = await pdf();
  await attempt(taken.activities, other.input, 1, "second");
  await attempt(taken.activities, other.input, 4);
  expect(await other.status()).toEqual(queued);

  // The next round was lost every time before it took the document.
  const own = await pdf();
  await attempt(taken.activities, own.input, 1);
  await attempt(taken.activities, nextRound(own.input).input, 4);
  expect(await own.status()).toEqual(couldNotBeRead);
  await taken.finish();
}, 60_000);

test("a random run id from before a new request is never taken for a place in line", async () => {
  if (skip()) return;
  // Random ids are version 4 and have a "b" here a quarter of the time.
  const random = "3f2a6c10-5d4e-4a7b-b123-0c9d8e7f6a5b";
  for (const { number, expected } of [
    { number: 2, expected: { status: "ready", error: null } },
    { number: 4, expected: couldNotBeRead },
  ]) {
    const { input, status } = await queuedDocument();
    await shared!
      .admin`UPDATE documents SET indexing_run_id=${random} WHERE id=${input.documentId}`;
    await attempt(documentActivities().activities, input, number);
    expect(await status()).toEqual(expected);
  }
});

test("a host that can't start another run lets the document wait for its turn", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const { input, fileId, status } = await pdf();
  const plain = createDocumentActivities(
    async () =>
      ({
        db: client!.db,
        objectStorage: { getObjectBytes: async () => ({ bytes }) },
      }) as unknown as ControlActivityServices,
    async () => ({ parser: taken.parser }) as unknown as DocumentServices,
    { milliseconds: 50, inLine: 0, inLinePerWorkspace: 0 },
  );
  const reading = attempt(plain, input, 1);
  await Bun.sleep(500);
  expect(taken.started).not.toContain(fileId);
  taken.finishFile(fileId);
  await taken.finish();
  await reading;
  expect(await status()).toEqual({ status: "ready", error: null });
}, 60_000);

/** What is left of the document's right to store its text, in milliseconds. */
async function leaseLeft(documentId: string): Promise<number | null> {
  const [row] = await shared!.admin`SELECT extract(epoch FROM
    (document_preparation->>'leaseUntil')::timestamptz - clock_timestamp()) * 1000 AS left
    FROM knowledge_entries WHERE legacy_document_id=${documentId}`;
  return row ? Number(row.left) : null;
}

test("the right to store the text starts with the reading and outlasts the longest one", async () => {
  if (skip()) return;
  const taken = await bothPlacesTaken();
  const waiting = await pdf();
  await attempt(taken.activities, inLine(waiting.input), 1);
  expect(await leaseLeft(waiting.input.documentId)).toBeNull();
  await taken.finish();

  const { input } = await queuedDocument();
  let left: number | null = null;
  const { activities } = documentActivities(async () => {
    left = await leaseLeft(input.documentId);
  });
  await attempt(activities, inLine(input), 1);
  expect(left).toBeGreaterThan(WORKFLOW_ACTIVITY_OPTIONS.indexDocument.startToCloseTimeout);
}, 60_000);

test("a reading that took too long to store says so in plain words", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  const { activities } = documentActivities(async () => {
    await shared!.admin`UPDATE knowledge_entries SET document_preparation = document_preparation
      || jsonb_build_object('leaseUntil', clock_timestamp() - interval '1 minute')
      WHERE legacy_document_id=${input.documentId}`;
  });
  await attempt(activities, inLine(input), 1);
  expect(await status()).toEqual({
    status: "failed",
    error: "Reading this file took too long. Try again.",
  });
});

test("a file whose reading process was ended is read again, and the last time says so", async () => {
  if (skip()) return;
  const { input, status } = await queuedDocument();
  const once = documentActivities(async (read) => {
    if (read === 1) throw new DocumentReadStoppedError();
  });
  await expect(attempt(once.activities, inLine(input), 1)).rejects.toThrow("stopped unexpectedly");
  expect(await status()).toEqual({ status: "indexing", error: null });
  await attempt(once.activities, inLine(input), 2);
  expect(await status()).toEqual({ status: "ready", error: null });

  const always = await queuedDocument();
  const stopping = documentActivities(async () => {
    throw new DocumentReadStoppedError();
  });
  for (const number of [1, 2])
    await expect(attempt(stopping.activities, inLine(always.input), number)).rejects.toThrow();
  await attempt(stopping.activities, inLine(always.input), 3);
  expect(await always.status()).toEqual({
    status: "failed",
    error: "Reading this file stopped unexpectedly. Try again.",
  });
});

/** The id the previous release gives an attempt's read; both releases must keep to it. */
function previousReleaseRunId(documentId: string, round: number, number: number): string {
  const first = `document-index-${documentId}-first`;
  const workflowId = round > 0 ? documentIndexRoundWorkflowId(first, round) : first;
  const hex = createHash("sha256")
    .update(JSON.stringify([workflowId, `pg:first:${round}`, number]))
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

test("a read the previous release lost is recognized in every round", async () => {
  if (skip()) return;
  for (const round of [0, 1, 2]) {
    const readByPrevious = async (number: number) => {
      const document = await queuedDocument();
      await shared!.admin`UPDATE documents SET status='indexing',
        indexing_run_id=${previousReleaseRunId(document.input.documentId, round, number)}
        WHERE id=${document.input.documentId}`;
      return document;
    };
    const { activities, reads } = documentActivities();
    const lostOnce = await readByPrevious(1);
    await attempt(activities, inLine(lostOnce.input, { round }), 2);
    expect(await lostOnce.status()).toEqual({ status: "ready", error: null });
    expect(reads.count).toBe(1);

    const lostEvery = await readByPrevious(3);
    await attempt(activities, inLine(lostEvery.input, { round }), 4);
    expect(await lostEvery.status()).toEqual(couldNotBeRead);
    expect(reads.count).toBe(1);
  }
});

test("the previous release can tell which reads of a later round were this one's", async () => {
  if (skip()) return;
  const { input } = await queuedDocument();
  let runId: string | null = null;
  const { activities } = documentActivities(async () => {
    const [row] = await shared!
      .admin`SELECT indexing_run_id AS id FROM documents WHERE id=${input.documentId}`;
    runId = row!.id as string;
  });
  await attempt(activities, inLine(input, { round: 1 }), 1);
  expect(runId).toBe(previousReleaseRunId(input.documentId, 1, 1));
});

test("a document whose original goes away while it is read says so in plain words", async () => {
  if (skip()) return;
  const { input, fileId, status } = await queuedDocument();
  const { activities } = documentActivities(async () => {
    await shared!.admin`UPDATE files SET status='failed' WHERE id=${fileId}`;
  });
  await attempt(activities, input, 1);
  expect(await status()).toEqual({
    status: "failed",
    error: "The original file is no longer available, or access to it was removed.",
  });
});
