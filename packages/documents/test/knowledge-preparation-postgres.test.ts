import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  getKnowledgeEntry,
  withCreditDebitAttribution,
  type KnowledgeContext,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import { addDocumentToBase, indexDocumentNow, type DocumentServices } from "../src";
let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("document-canonical-preparation");
  if (!acquired) throw new Error("Document preparation verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);
test("the document adapter retains exact parsed source without hidden findings or a second embedding write", async () => {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID(),
    fileId = crypto.randomUUID(),
    baseId = crypto.randomUUID(),
    documentId = crypto.randomUUID();
  const bytes = new TextEncoder().encode("Contract source bytes");
  const exact = "Acme agreement  🚀\u0000\n\nRenewal: 1 December.  ";
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Preparation test')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Sources')`;
  await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready','Acme.pdf','Acme.pdf','application/pdf',${bytes.length},'test',${fileId})`;
  await shared.admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId},${accountId},${workspaceId},'Customer contracts')`;
  await shared.admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,curation_status,
    authority_kind,authority_workspace_id) VALUES(${documentId},${accountId},${workspaceId},${workspaceId},${baseId},${fileId},
    'queued','Acme contract','pending','workspace',${workspaceId})`;
  let parsed = 0;
  const services = {
    parser: {
      name: "test-parser",
      parse: async (input: Uint8Array) => {
        expect(input).toEqual(bytes);
        parsed++;
        return { text: exact };
      },
    },
    chunker: {
      chunk: () => {
        throw new Error("Old chunk storage must not be used");
      },
    },
    embedder: {
      embedMany: () => {
        throw new Error("Embeddings belong to the canonical projection worker");
      },
    },
    curator: {
      curate: () => {
        throw new Error("Mechanical preparation must not create findings");
      },
    },
  } as unknown as DocumentServices;
  const storage = { getObjectBytes: async () => ({ bytes }) } as unknown as ObjectStorage;
  const document = await indexDocumentNow(client.db, storage, workspaceId, documentId, services);
  expect(document.status).toBe("ready");
  expect(document.curationStatus).toBe("none");
  expect(parsed).toBe(1);
  const [row] =
    await shared.admin`SELECT id,version FROM knowledge_entries WHERE legacy_document_id=${documentId}`;
  expect(row?.version).toBe(1);
  const context: KnowledgeContext = {
    accountId,
    workspaceId,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: "user:reader",
      writeScopes: [],
      settingsScopes: [],
      review: false,
    },
  };
  const entry = await getKnowledgeEntry(client.db, context, row!.id);
  expect(entry?.revision.entry.content).toBe(exact);
  expect(entry?.revision.entry.kind).toBe("source");
  expect(entry?.revision.entry.evidence).toEqual([]);
  const retry = await indexDocumentNow(client.db, storage, workspaceId, documentId, services);
  expect(retry.status).toBe("ready");
  const [counts] =
    await shared.admin`SELECT (SELECT count(*)::int FROM knowledge_entry_revisions WHERE entry_id=${row!.id}) AS revisions,
    (SELECT count(*)::int FROM document_chunks WHERE document_id=${documentId}) AS chunks`;
  expect(counts).toEqual({ revisions: 1, chunks: 0 });
  const [legacyJob] = await shared.admin`
    SELECT billing_attribution FROM knowledge_index_jobs WHERE entry_id=${row!.id}`;
  expect(legacyJob?.billing_attribution).toEqual({ kind: "unknown" });
});

test("new direct uploads freeze verified human before async source preparation", async () => {
  const accountId = crypto.randomUUID();
  const workspaceId = crypto.randomUUID();
  const fileId = crypto.randomUUID();
  const baseId = crypto.randomUUID();
  const subjectId = "human:upload-initiator";
  const bytes = new TextEncoder().encode("Upload source");
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Upload attribution')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Upload workspace')`;
  await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready','Upload.txt','Upload.txt','text/plain',${bytes.length},'test',${fileId})`;
  await shared.admin`INSERT INTO document_bases(id,account_id,workspace_id,name)
    VALUES(${baseId},${accountId},${workspaceId},'Uploads')`;
  const document = await withCreditDebitAttribution(
    { kind: "human", initiatingHumanSubjectId: subjectId },
    () =>
      addDocumentToBase(client.db, {
        accountId,
        workspaceId,
        baseId,
        fileId,
        authorityKind: "workspace",
        createdBy: subjectId,
        initiatingSubjectId: subjectId,
        access: { viewerSubjectId: subjectId },
      }),
  );
  const services = {
    parser: { name: "test", parse: async () => ({ text: "Upload source" }) },
  } as unknown as DocumentServices;
  const storage = { getObjectBytes: async () => ({ bytes }) } as unknown as ObjectStorage;
  // No initiating actor is ambient when the asynchronous worker runs.
  await indexDocumentNow(client.db, storage, workspaceId, document.id, services);
  const [job] = await shared.admin`
    SELECT j.billing_attribution FROM knowledge_index_jobs j
    JOIN knowledge_entries e ON e.id=j.entry_id AND e.account_id=j.account_id
    WHERE e.legacy_document_id=${document.id}`;
  expect(job?.billing_attribution).toEqual({
    kind: "human",
    initiatingHumanSubjectId: subjectId,
  });
  await expect(
    shared.admin`UPDATE documents SET billing_attribution='{"kind":"service"}'::jsonb
      WHERE id=${document.id}`.then((rows) => rows),
  ).rejects.toMatchObject({ code: "23514" });
});

async function queuedDocument() {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID(),
    fileId = crypto.randomUUID(),
    baseId = crypto.randomUUID(),
    documentId = crypto.randomUUID();
  const bytes = new TextEncoder().encode("Source");
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Overlap')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Overlap')`;
  await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready','a.txt','a.txt','text/plain',${bytes.length},'test',${fileId})`;
  await shared.admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId},${accountId},${workspaceId},'Overlap')`;
  await shared.admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,
    authority_kind,authority_workspace_id) VALUES(${documentId},${accountId},${workspaceId},${workspaceId},${baseId},${fileId},
    'queued','Overlap','workspace',${workspaceId})`;
  const storage = { getObjectBytes: async () => ({ bytes }) } as unknown as ObjectStorage;
  return { accountId, workspaceId, documentId, storage };
}

for (const newer of ["is still parsing", "has finished"] as const) {
  test(`an older run that fails for its own reason leaves a newer run alone: it ${newer}`, async () => {
    const { workspaceId, documentId, storage } = await queuedDocument();
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((resolve) => (open = resolve)), open: () => open() };
    };
    const [older, olderAtWork, parse, newerParsing] = [gate(), gate(), gate(), gate()];
    const broken = {
      getObjectBytes: async () => {
        olderAtWork.open();
        await older.opened;
        throw new Error("socket hang up");
      },
    } as unknown as ObjectStorage;
    const services = {
      parser: {
        name: "test",
        parse: async () => {
          newerParsing.open();
          await parse.opened;
          return { text: "Newer text" };
        },
      },
    } as unknown as DocumentServices;
    const first = indexDocumentNow(client.db, broken, workspaceId, documentId, services);
    await olderAtWork.opened;
    const second = indexDocumentNow(client.db, storage, workspaceId, documentId, services);
    await newerParsing.opened;
    if (newer === "has finished") {
      parse.open();
      expect((await second).status).toBe("ready");
      older.open();
      expect((await first).status).toBe("ready");
    } else {
      older.open();
      expect((await first).status).toBe("indexing");
      parse.open();
      expect(await second).toMatchObject({ status: "ready", chunkCount: 1 });
    }
    const [row] =
      await shared.admin`SELECT status, error, chunk_count FROM documents WHERE id=${documentId}`;
    expect(row).toMatchObject({ status: "ready", error: null, chunk_count: 1 });
    const [revisions] = await shared.admin`SELECT count(*)::int AS count
      FROM knowledge_entry_revisions r JOIN knowledge_entries e ON e.id=r.entry_id
      WHERE e.legacy_document_id=${documentId}`;
    expect(revisions!.count).toBe(1);
  });
}

test("a run that fails alone marks the document failed, and a retry recovers it", async () => {
  const { workspaceId, documentId, storage } = await queuedDocument();
  const services = {
    parser: { name: "test", parse: async () => ({ text: "Text" }) },
  } as unknown as DocumentServices;
  const broken = {
    getObjectBytes: async () => Promise.reject(new Error("socket hang up")),
  } as unknown as ObjectStorage;
  const failed = await indexDocumentNow(client.db, broken, workspaceId, documentId, services);
  expect(failed).toMatchObject({ status: "failed", error: "socket hang up" });
  // Now the original can't be claimed at all: that is told too.
  await shared.admin`UPDATE documents SET status='queued', error=NULL WHERE id=${documentId}`;
  await shared.admin`UPDATE files SET status='failed' WHERE id=(SELECT file_id FROM documents WHERE id=${documentId})`;
  const refused = await indexDocumentNow(client.db, storage, workspaceId, documentId, services);
  expect(refused.status).toBe("failed");
  await shared.admin`UPDATE files SET status='ready' WHERE id=(SELECT file_id FROM documents WHERE id=${documentId})`;
  const retried = await indexDocumentNow(client.db, storage, workspaceId, documentId, services);
  expect(retried).toMatchObject({ status: "ready", error: null });
});

test("a run overtaken by a newer run of the same document leaves its result alone", async () => {
  const { workspaceId, documentId, storage } = await queuedDocument();
  let finishFirst!: () => void;
  const newerDone = new Promise<void>((resolve) => (finishFirst = resolve));
  let parsing!: () => void;
  const firstParsing = new Promise<void>((resolve) => (parsing = resolve));
  const run = (parse: () => Promise<{ text: string }>) =>
    indexDocumentNow(client.db, storage, workspaceId, documentId, {
      parser: { name: "test", parse },
    } as unknown as DocumentServices);
  const first = run(async () => {
    parsing();
    await newerDone;
    return { text: "Older text" };
  });
  await firstParsing;
  const second = await run(async () => ({ text: "Newer text" }));
  expect(second.status).toBe("ready");
  finishFirst();
  expect((await first).status).toBe("ready");
  const revisions = await shared.admin`SELECT r.body->>'content' AS content
    FROM knowledge_entry_revisions r JOIN knowledge_entries e ON e.id=r.entry_id
    WHERE e.legacy_document_id=${documentId}`;
  expect(revisions.map((row) => row.content)).toEqual(["Newer text"]);
});

test("a run that is stopped leaves the document for the next run", async () => {
  const { workspaceId, documentId, storage } = await queuedDocument();
  const stop = new AbortController();
  const stopped = new Error("the worker is stopping");
  const run = (parse: DocumentServices["parser"]["parse"], signal?: AbortSignal) =>
    indexDocumentNow(
      client.db,
      storage,
      workspaceId,
      documentId,
      { parser: { name: "test", parse } } as unknown as DocumentServices,
      undefined,
      crypto.randomUUID(),
      { signal },
    );
  const first = run(async (_bytes, _file, options) => {
    stop.abort(stopped);
    options?.signal?.throwIfAborted();
    throw new Error("the read was not told to stop");
  }, stop.signal);
  await expect(first).rejects.toBe(stopped);
  const [row] = await shared.admin`SELECT status, error FROM documents WHERE id=${documentId}`;
  expect(row).toMatchObject({ status: "indexing", error: null });
  const second = await run(async () => ({ text: "Text", metadata: {} }));
  expect(second).toMatchObject({ status: "ready", error: null });
});
