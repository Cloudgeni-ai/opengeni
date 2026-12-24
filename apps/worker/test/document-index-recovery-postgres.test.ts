import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { ORCHESTRATOR_WORKFLOWS } from "@opengeni/core";
import { createDb, type DbClient } from "@opengeni/db";
import type { DocumentServices } from "@opengeni/documents";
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
import type { ControlActivityServices } from "../src/activities/types";
import { jobStepDefinition } from "../src/orchestrator/jobs/definitions";

// A document whose worker dies while reading it, on real PostgreSQL and the
// restricted runtime role, with the policy both engines run it under.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let opened: PostgresJobsRuntime | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("document-index-recovery", "og_docs");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterEach(async () => {
  await opened?.close();
  opened = null;
}, 60_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

const bytes = new TextEncoder().encode("Renewal: 1 December.");

async function queuedDocument() {
  const admin = shared!.admin;
  await admin.unsafe(`set search_path to "${shared!.schema}", public`);
  const [accountId, workspaceId, fileId, baseId, documentId] = Array.from({ length: 5 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string, string];
  await admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Documents')`;
  await admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Sources')`;
  await admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready','Acme.txt','Acme.txt','text/plain',${bytes.length},'test',${fileId})`;
  await admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId},${accountId},${workspaceId},'Contracts')`;
  await admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,curation_status,
    authority_kind,authority_workspace_id) VALUES(${documentId},${accountId},${workspaceId},${workspaceId},${baseId},${fileId},
    'queued','Acme contract','pending','workspace',${workspaceId})`;
  const status = async () => {
    const [row] = await admin`SELECT status, error FROM documents WHERE id=${documentId}`;
    return row as unknown as { status: string; error: string | null };
  };
  return { input: { accountId, workspaceId, documentId }, status };
}

function documentActivities(whileReading?: (read: number) => Promise<void>) {
  const reads = { count: 0 };
  const activities = createDocumentActivities(
    async () =>
      ({
        db: client!.db,
        objectStorage: { getObjectBytes: async () => ({ bytes }) },
      }) as unknown as ControlActivityServices,
    async () =>
      ({
        parser: {
          name: "test-parser",
          parse: async (input: Uint8Array) => {
            reads.count += 1;
            await whileReading?.(reads.count);
            return { text: new TextDecoder().decode(input), metadata: {} };
          },
        },
      }) as unknown as DocumentServices,
  );
  return { activities, reads };
}

/** Run one attempt the way either engine does. */
async function attempt(
  activities: ReturnType<typeof documentActivities>["activities"],
  input: Parameters<ReturnType<typeof documentActivities>["activities"]["indexDocument"]>[0],
  number: number,
  request = "first",
) {
  let heartbeats = 0;
  const execution = createOrchestratorActivityExecution(
    {
      activityId: "index",
      activityType: "indexDocument",
      taskQueue: "test",
      workflowId: `document-index-${input.documentId}-${request}`,
      workflowRunId: `pg:${request}`,
      workflowType: "documentIndexWorkflow",
      attempt: number,
    },
    { heartbeat: () => void (heartbeats += 1) },
  );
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
