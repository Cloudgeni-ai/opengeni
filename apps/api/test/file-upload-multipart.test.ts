// A file larger than one PUT to storage uploads in signed parts: the create
// route plans them for an uploader that can send parts, and completion joins
// them before the object is verified.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken, type FileAsset } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { bootstrapWorkspace, createDb, type DbClient } from "@opengeni/db";
import {
  ObjectUploadIncompleteError,
  S3_MAX_OBJECT_BYTES,
  type ObjectStorage,
  type SignedObjectUpload,
} from "@opengeni/storage";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { registerFileRoutes } from "../src/routes/files";

const SECRET = "file-upload-multipart-test-secret";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("file-upload-multipart");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

function routeApp(objectStorage: ObjectStorage): Hono {
  const app = new Hono();
  registerFileRoutes(app, {
    settings: testSettings({ productAccessMode: "managed", delegationSecret: SECRET }),
    db: client.db,
    objectStorage,
    managedAuth: null,
  } as unknown as ApiRouteDeps);
  return app;
}

async function workspaceFixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `multipart-account-${suffix}`,
    accountName: "Multipart account",
    workspaceExternalSource: "test",
    workspaceExternalId: `multipart-workspace-${suffix}`,
    workspaceName: "Multipart workspace",
    subjectId: `user:multipart-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    workspaceId: grant.workspaceId,
    authorization: `Bearer ${await signDelegatedAccessToken(SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      permissions: ["files:upload", "files:read"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`,
  };
}

const SINGLE_PUT_BYTES = 5 * 1024 ** 3;
const PART_BYTES = 64 * 1024 ** 2;

/** Storage that plans parts above one PUT and joins them when all arrived. */
function partsStorage(sizeBytes: number) {
  const state = {
    partsArrived: false,
    completed: 0,
    aborted: 0,
    deleted: 0,
    planned: [] as boolean[],
    completions: [] as (string | null)[],
  };
  const storage = {
    bucket: "multipart-test-bucket",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: SINGLE_PUT_BYTES,
    maxObjectSizeBytes: S3_MAX_OBJECT_BYTES,
    async createPutUrl() {
      throw new Error("uploads are planned through createUpload");
    },
    async createUpload(args: {
      sizeBytes: number;
      allowMultipart?: boolean;
    }): Promise<SignedObjectUpload> {
      state.planned.push(args.allowMultipart === true);
      const expiresAt = new Date(Date.now() + 3_600_000);
      if (args.sizeBytes <= SINGLE_PUT_BYTES) {
        return {
          kind: "single",
          url: "https://storage.example.test/put",
          requiredHeaders: {},
          expiresAt,
        };
      }
      if (!args.allowMultipart) {
        const { ObjectTooLargeError } = await import("@opengeni/storage");
        throw new ObjectTooLargeError(args.sizeBytes, SINGLE_PUT_BYTES, "single_put_limit");
      }
      const count = Math.ceil(args.sizeBytes / PART_BYTES);
      return {
        kind: "multipart",
        partUploadId: "part-upload-1",
        partSizeBytes: PART_BYTES,
        expiresAt,
        parts: Array.from({ length: count }, (_, index) => ({
          partNumber: index + 1,
          offset: index * PART_BYTES,
          sizeBytes: Math.min(PART_BYTES, args.sizeBytes - index * PART_BYTES),
          url: `https://storage.example.test/put?partNumber=${index + 1}`,
          requiredHeaders: {},
        })),
      };
    },
    async completeUpload(args: { partUploadId: string | null }) {
      state.completions.push(args.partUploadId);
      if (!state.partsArrived) {
        throw new ObjectUploadIncompleteError("key", "3 of 81 parts were uploaded");
      }
      state.completed += 1;
    },
    async abortUpload() {
      state.aborted += 1;
    },
    fileExists: async () => state.completed > 0,
    headFile: async () => ({
      ContentLength: sizeBytes,
      ContentType: "application/octet-stream",
      Metadata: { sha256: "c".repeat(64) },
    }),
    deleteObject: async () => {
      state.deleted += 1;
    },
  } as unknown as ObjectStorage;
  return { storage, state };
}

async function create(
  app: Hono,
  workspace: Awaited<ReturnType<typeof workspaceFixture>>,
  body: Record<string, unknown>,
) {
  return await app.request(`http://x/v1/workspaces/${workspace.workspaceId}/files/uploads`, {
    method: "POST",
    headers: { authorization: workspace.authorization, "content-type": "application/json" },
    body: JSON.stringify({ filename: "big.bin", contentType: "application/octet-stream", ...body }),
  });
}

describe("uploads in parts", () => {
  const sizeBytes = 5 * 1024 ** 3 + 123;

  test("a file above one PUT gets signed parts and completes once they all arrived", async () => {
    if (!available) return;
    const { storage, state } = partsStorage(sizeBytes);
    const app = routeApp(storage);
    const workspace = await workspaceFixture();
    const created = await create(app, workspace, {
      sizeBytes,
      sha256: "c".repeat(64),
      multipart: true,
    });
    expect(created.status).toBe(201);
    const response = (await created.json()) as {
      uploadId: string;
      putUrl: string;
      maxSizeBytes: number;
      parts: { partNumber: number; offset: number; sizeBytes: number }[];
    };
    expect(response.maxSizeBytes).toBe(S3_MAX_OBJECT_BYTES);
    expect(response.parts).toHaveLength(81);
    expect(response.putUrl).toBe("https://storage.example.test/put?partNumber=1");
    const covered = response.parts.reduce((sum, part) => sum + part.sizeBytes, 0);
    expect(covered).toBe(sizeBytes);

    const complete = () =>
      app.request(
        `http://x/v1/workspaces/${workspace.workspaceId}/files/uploads/${response.uploadId}/complete`,
        { method: "POST", headers: { authorization: workspace.authorization } },
      );
    // Missing parts: nothing is joined or deleted, and the uploader can finish.
    const early = await complete();
    expect(early.status).toBe(409);
    expect(await early.text()).toContain(
      "the file upload is incomplete: 3 of 81 parts were uploaded",
    );
    expect(state.deleted).toBe(0);

    state.partsArrived = true;
    const done = await complete();
    expect(done.status).toBe(200);
    const { file } = (await done.json()) as { file: FileAsset };
    expect(file.status).toBe("ready");
    expect(file.sizeBytes).toBe(sizeBytes);
    expect(state.completed).toBe(1);
    // The row's recorded part upload is joined; nothing lists the bucket.
    expect(state.completions).toEqual(["part-upload-1", "part-upload-1"]);
  });

  test("an uploader that cannot send parts is told to send them", async () => {
    if (!available) return;
    const { storage, state } = partsStorage(sizeBytes);
    const created = await create(routeApp(storage), await workspaceFixture(), { sizeBytes });
    expect(created.status).toBe(413);
    expect(await created.text()).toContain("upload it in parts by setting multipart: true");
    expect(state.planned).toEqual([false]);
  });

  test("a small file stays one PUT even when parts are allowed", async () => {
    if (!available) return;
    const { storage, state } = partsStorage(1024);
    const app = routeApp(storage);
    const workspace = await workspaceFixture();
    const created = await create(app, workspace, {
      sizeBytes: 1024,
      sha256: "c".repeat(64),
      multipart: true,
    });
    expect(created.status).toBe(201);
    const response = (await created.json()) as {
      uploadId: string;
      putUrl: string;
      parts?: unknown;
    };
    expect(response.putUrl).toBe("https://storage.example.test/put");
    expect(response.parts).toBeUndefined();
    state.completed = 1; // the PUT arrived
    const done = await app.request(
      `http://x/v1/workspaces/${workspace.workspaceId}/files/uploads/${response.uploadId}/complete`,
      { method: "POST", headers: { authorization: workspace.authorization } },
    );
    expect(done.status).toBe(200);
    // One PUT needs no join: completion makes no part call to the backend.
    expect(state.completions).toEqual([]);
  });
});
