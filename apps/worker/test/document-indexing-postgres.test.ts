import { afterAll, beforeAll, expect, test } from "bun:test";
import { createDb, withWorkspaceUsageLock } from "@opengeni/db";
import type { DocumentServices } from "@opengeni/documents";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createDocumentActivities } from "../src/activities/documents";
import type { ControlActivityServices } from "../src/activities/types";

let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("document-indexing-worker");
  // One connection: a run that keeps it while parsing could not use it again.
  if (shared) client = createDb(shared.appUrl, { max: 1 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

test("a document is parsed with no connection or usage lock held", async () => {
  if (!shared) return;
  const [accountId, workspaceId, fileId, baseId, documentId] = Array.from({ length: 5 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string, string];
  const bytes = new TextEncoder().encode("Source");
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Parse')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Parse')`;
  await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,bucket,object_key)
    VALUES(${fileId},${accountId},${workspaceId},'ready','a.txt','a.txt','text/plain',${bytes.length},'test',${fileId})`;
  await shared.admin`INSERT INTO document_bases(id,account_id,workspace_id,name) VALUES(${baseId},${accountId},${workspaceId},'Parse')`;
  await shared.admin`INSERT INTO documents(id,account_id,workspace_id,origin_workspace_id,base_id,file_id,status,title,
    authority_kind,authority_workspace_id) VALUES(${documentId},${accountId},${workspaceId},${workspaceId},${baseId},${fileId},
    'queued','Parse','workspace',${workspaceId})`;
  let lockFree = false;
  const activities = createDocumentActivities(
    async () =>
      ({
        db: client.db,
        objectStorage: { getObjectBytes: async () => ({ bytes }) },
      }) as unknown as ControlActivityServices,
    async () =>
      ({
        parser: {
          name: "test",
          parse: async () => {
            // Needs the pool's only connection and the workspace's usage lock.
            await Promise.race([
              withWorkspaceUsageLock(client.db, workspaceId, async () => {
                lockFree = true;
              }),
              Bun.sleep(5_000),
            ]);
            return { text: "Source" };
          },
        },
      }) as unknown as DocumentServices,
  );
  const document = await activities.indexDocument({
    accountId,
    workspaceId,
    documentId,
    authorityKind: "workspace",
    authorityWorkspaceId: workspaceId,
    authoritySubjectId: null,
  });
  expect(lockFree).toBe(true);
  expect(document.status).toBe("ready");
}, 60_000);
