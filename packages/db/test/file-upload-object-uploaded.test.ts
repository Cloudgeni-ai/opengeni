import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  completeFileUpload,
  createDb,
  createFileUpload,
  getFileUpload,
  recordFileUploadObjectPlan,
  recordFileUploadObjectUploaded,
  withSessionRlsActorContext,
} from "../src";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const database = await acquireSharedTestDatabase("file-upload-object-uploaded");
  if (!database) throw new Error("File upload object plan tests require PostgreSQL");
  shared = database;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

async function pendingUpload() {
  const id = crypto.randomUUID();
  const subjectId = `user:${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Upload plan",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const uploaded = await withSessionRlsActorContext(
    { subjectId, privateFileOwnerSubjectId: null },
    () =>
      createFileUpload(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        fileId: id,
        filename: "large.bin",
        safeFilename: "large.bin",
        contentType: "application/octet-stream",
        sizeBytes: 100,
        bucket: "test",
        objectKey: `uploads/${id}`,
        expiresAt: new Date(Date.now() + 3_600_000),
        objectUpload: { kind: "parts", partUploadId: "p1" },
      }),
  );
  return { workspaceId: grant.workspaceId, uploadId: uploaded.uploadId };
}

test("marks only the exact pending plan as uploaded, and a new plan starts unmarked", async () => {
  const { workspaceId, uploadId } = await pendingUpload();
  const p1 = { kind: "parts", partUploadId: "p1" } as const;
  const p2 = { kind: "parts", partUploadId: "p2" } as const;

  expect(await getFileUpload(client.db, workspaceId, uploadId)).toMatchObject({
    objectUpload: p1,
    objectUploadedAt: null,
  });
  // Another plan, a single PUT and a legacy (unrecorded) plan never mark it.
  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: p2 }),
  ).toBe(false);
  expect(
    await recordFileUploadObjectUploaded(client.db, {
      workspaceId,
      uploadId,
      objectUpload: { kind: "single" },
    }),
  ).toBe(false);
  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: null }),
  ).toBe(false);
  expect((await getFileUpload(client.db, workspaceId, uploadId))?.objectUploadedAt).toBeNull();

  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: p1 }),
  ).toBe(true);
  const marked = (await getFileUpload(client.db, workspaceId, uploadId))?.objectUploadedAt;
  expect(marked).toBeInstanceOf(Date);
  // Marking again keeps the first time.
  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: p1 }),
  ).toBe(true);
  expect((await getFileUpload(client.db, workspaceId, uploadId))?.objectUploadedAt).toEqual(
    marked!,
  );

  // Planning again resets the mark, and the older plan can no longer set it.
  expect(
    await recordFileUploadObjectPlan(client.db, { workspaceId, uploadId, objectUpload: p2 }),
  ).toBe(true);
  expect(await getFileUpload(client.db, workspaceId, uploadId)).toMatchObject({
    objectUpload: p2,
    objectUploadedAt: null,
  });
  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: p1 }),
  ).toBe(false);
  expect((await getFileUpload(client.db, workspaceId, uploadId))?.objectUploadedAt).toBeNull();
});

test("an upload that is no longer pending is never marked or planned again", async () => {
  const { workspaceId, uploadId } = await pendingUpload();
  const p1 = { kind: "parts", partUploadId: "p1" } as const;
  await completeFileUpload(client.db, workspaceId, uploadId);
  expect(
    await recordFileUploadObjectUploaded(client.db, { workspaceId, uploadId, objectUpload: p1 }),
  ).toBe(false);
  expect(
    await recordFileUploadObjectPlan(client.db, {
      workspaceId,
      uploadId,
      objectUpload: { kind: "single" },
    }),
  ).toBe(false);
  expect(await getFileUpload(client.db, workspaceId, uploadId)).toMatchObject({
    status: "completed",
    objectUploadedAt: null,
  });
});
