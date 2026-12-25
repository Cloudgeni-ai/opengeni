import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AppBadgesResponse,
  SiteOpenedResponse,
  SiteProjectResponse,
  SiteSidebarStateResponse,
  WorkspaceArtifactContentResponse,
  WorkspaceArtifactCurrentResponse,
  WorkspaceArtifactDetailResponse,
  WorkspaceArtifactListResponse,
  WorkspaceArtifactMutationResponse,
  normalizeWorkspaceArtifactSlug,
  signDelegatedAccessToken,
  type AttemptToolCatalog,
  type FirstPartyMcpToolName,
  type Permission,
} from "@opengeni/contracts";
import { digestAttemptToolCatalog } from "@opengeni/codemode";
import {
  withSiteSessionOrigin,
  type ApiRouteDeps,
  type ObjectStorageDependency,
} from "@opengeni/core";
import {
  bootstrapWorkspace,
  createChannel,
  createConnection,
  createDb,
  createPostgresSiteDataStore,
  createSession,
  createWorkspaceArtifact,
  deleteWorkspace,
  persistAttemptToolCatalog,
  publishWorkspaceArtifactVersion,
  type DbClient,
  type SiteDataLimits,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import postgres from "postgres";

import { registerWorkspaceArtifactRoutes } from "../src/routes/workspace-artifacts";
import { registerArtifactCatalogRoutes } from "../src/routes/artifact-catalog";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

const SITE_DATA_TEST_LIMITS: SiteDataLimits = {
  recordBytesPerSite: 1_000_000,
  maxRecordBytes: 10_000,
  maxCollectionsPerSite: 5,
  fileBytesPerSite: 1_000_000,
  maxFileBytes: 100_000,
  workspaceBytes: 10_000_000,
  maxRecordsPerCollection: 1_000,
  viewerWritesPerMinute: 1_000,
  siteWritesPerMinute: 1_000,
  viewerReadsPerMinute: 1_000,
  managerWritesPerMinute: 1_000,
  siteValidationMsPerMinute: 5_000,
  workspaceValidationMsPerMinute: 20_000,
};

const SIGNING_SECRET = "workspace-artifacts-test-signing-secret";
const externalAdminUrl = process.env.OPENGENI_ARTIFACT_AUTHORITY_POSTGRES_ADMIN_URL?.trim();
const externalAppUrl = process.env.OPENGENI_ARTIFACT_AUTHORITY_POSTGRES_APP_URL?.trim();
type Grant = Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];

let shared: SharedTestDatabase;
let client: DbClient;
let app: Hono;
let grant: Grant;
let otherGrant: Grant;
let objectStorage: ObjectStorageDependency;
const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
let objectPutCount = 0;
const PUBLISHED_HTML =
  '<!doctype html><main>Published through MCP</main><script>const top = document.querySelector("main");</script>';

async function acquireWorkspaceArtifactsTestDatabase(): Promise<SharedTestDatabase | null> {
  if (Boolean(externalAdminUrl) !== Boolean(externalAppUrl)) {
    throw new Error(
      "OPENGENI_ARTIFACT_AUTHORITY_POSTGRES_ADMIN_URL and OPENGENI_ARTIFACT_AUTHORITY_POSTGRES_APP_URL must be set together",
    );
  }
  if (externalAdminUrl && externalAppUrl) {
    const admin = postgres(externalAdminUrl, { max: 4 });
    return {
      admin,
      adminUrl: externalAdminUrl,
      appUrl: externalAppUrl,
      release: async () => await admin.end(),
    };
  }
  return await acquireSharedTestDatabase("workspace-artifacts");
}

beforeAll(async () => {
  const acquired = await acquireWorkspaceArtifactsTestDatabase();
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "opengeni:local",
    accountExternalId: "default",
    accountName: "Local",
    workspaceExternalSource: "opengeni:local",
    workspaceExternalId: "default",
    workspaceName: "Local",
    subjectId: "dev",
  });
  grant = access.workspaceGrants[0]!;
  const other = await bootstrapWorkspace(client.db, {
    accountExternalSource: "artifact-test",
    accountExternalId: `other-account-${suffix}`,
    accountName: "Other artifact test",
    workspaceExternalSource: "artifact-test",
    workspaceExternalId: `other-workspace-${suffix}`,
    workspaceName: "Other artifact test",
    subjectId: `other-subject-${suffix}`,
  });
  otherGrant = other.workspaceGrants[0]!;
  objectStorage = {
    maxSinglePutSizeBytes: 5_000_000_000,
    createPutUrl: async ({ key, contentType }: { key: string; contentType: string }) => ({
      url: `https://storage.example.test/${key}`,
      expiresAt: new Date(Date.now() + 60000),
      requiredHeaders: { "Content-Type": contentType },
    }),
    headObject: async (key: string) => {
      const object = objects.get(key);
      return object ? { ContentLength: object.bytes.length, VersionToken: "test-version" } : null;
    },
    getObjectRange: async ({
      key,
      start,
      endInclusive,
    }: {
      key: string;
      start: number;
      endInclusive: number;
    }) => {
      const object = objects.get(key);
      return object
        ? { bytes: object.bytes.slice(start, endInclusive + 1), versionToken: "test-version" }
        : null;
    },
    putObjectStreamIfAbsent: async ({
      key,
      chunks,
      contentType,
    }: {
      key: string;
      chunks: AsyncIterable<Uint8Array>;
      contentType: string;
    }) => {
      if (objects.has(key)) return false;
      const parts = [];
      for await (const part of chunks) parts.push(part);
      objects.set(key, { bytes: Buffer.concat(parts), contentType });
      return true;
    },
    createGetUrl: async ({
      key,
      responseContentDisposition,
    }: {
      key: string;
      responseContentDisposition?: string;
    }) => ({
      url: `https://storage.example.test/${key}${
        responseContentDisposition
          ? `?response-content-disposition=${encodeURIComponent(responseContentDisposition)}`
          : ""
      }`,
      expiresAt: new Date(Date.now() + 60000),
    }),
    putObject: async ({
      key,
      body,
      contentType,
    }: {
      key: string;
      body: Uint8Array;
      contentType: string;
    }) => {
      objectPutCount += 1;
      objects.set(key, { bytes: body.slice(), contentType });
    },
    getObjectBytes: async (key: string) => objects.get(key) ?? null,
    deleteObject: async (key: string) => {
      objects.delete(key);
    },
  } as unknown as ObjectStorageDependency;
  app = new Hono();
  registerArtifactCatalogRoutes(app, {
    settings: testSettings({ productAccessMode: "local", delegationSecret: SIGNING_SECRET }),
    db: client.db,
  } as ApiRouteDeps);
  registerWorkspaceArtifactRoutes(app, {
    settings: testSettings({
      productAccessMode: "local",
      delegationSecret: SIGNING_SECRET,
      mcpServers: [{ id: "docs", url: "https://docs.example.test/mcp", cacheToolsList: true }],
    }),
    db: client.db,
    objectStorage,
    getDocumentServices: () => ({}) as never,
  } as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  if (client && grant) await deleteWorkspace(client.db, grant.workspaceId);
  if (client && otherGrant) await deleteWorkspace(client.db, otherGrant.workspaceId);
  await client?.close();
  await shared?.release();
}, 60_000);

async function request(
  targetGrant: Grant,
  permissions: Permission[],
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const bearer = await signDelegatedAccessToken(SIGNING_SECRET, {
    accountId: targetGrant.accountId,
    workspaceId: targetGrant.workspaceId,
    subjectId: targetGrant.subjectId,
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  });
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${bearer}`);
  if (init.body) headers.set("content-type", "application/json");
  return await app.request(`http://x${path}`, { ...init, headers });
}

test("UUID link lookup uses real visibility and file precedence across artifact domains", async () => {
  const base = `/v1/workspaces/${grant.workspaceId}`;
  const created = await request(grant, ["artifacts:publish"], `${base}/published-artifacts`, {
    method: "POST",
    body: JSON.stringify({
      title: "Link resolution",
      html: "<!doctype html><h1>app</h1>",
      idempotencyKey: crypto.randomUUID(),
    }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  const { artifact } = WorkspaceArtifactMutationResponse.parse(await created.json());
  const path = `${base}/artifact-catalog/${artifact.id}/resolve`;
  const read = () => request(grant, ["artifacts:read", "files:read"], path);
  expect(await (await read()).json()).toEqual({ artifactId: artifact.id, kind: "site" });
  await shared.admin`INSERT INTO files(id,account_id,workspace_id,status,filename,safe_filename,content_type,size_bytes,sha256,bucket,object_key)
    VALUES(${artifact.id},${grant.accountId},${grant.workspaceId},'ready','link.txt','link.txt','text/plain',10,${"a".repeat(64)},'fixture',${artifact.id})`;
  expect(await (await read()).json()).toEqual({ artifactId: artifact.id, kind: "file" });
  // Another workspace cannot discover either half of the collision.
  const foreign = await request(
    otherGrant,
    ["artifacts:read", "files:read"],
    `/v1/workspaces/${otherGrant.workspaceId}/artifact-catalog/${artifact.id}/resolve`,
  );
  expect(foreign.status).toBe(404);
  const missing = await request(
    grant,
    ["artifacts:read", "files:read"],
    `${base}/artifact-catalog/${crypto.randomUUID()}/resolve`,
  );
  expect(missing.status).toBe(404);
});

test("direct uploads publish large HTML with optional downloadable source and immutable retries", async () => {
  const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
  for (const withSource of [false, true]) {
    const prepared = await requestAsCanonicalLocalHuman(`${base}/uploads`, {
      method: "POST",
      body: "{}",
    });
    expect(prepared.status).toBe(200);
    const upload = await prepared.json();
    const html = "<!doctype html><h1>Large upload</h1><!--" + "x".repeat(5_000_000) + "-->";
    const htmlKey = new URL(upload.html.putUrl).pathname.slice(1);
    objects.set(htmlKey, { bytes: new TextEncoder().encode(html), contentType: "text/html" });
    const source = {
      entrypoint: "index.tsx",
      files: [{ path: "index.tsx", content: "export default () => <h1>Large upload</h1>" }],
    };
    if (withSource)
      objects.set(new URL(upload.source.putUrl).pathname.slice(1), {
        bytes: new TextEncoder().encode(JSON.stringify(source)),
        contentType: "application/json",
      });
    const body = {
      title: "Upload test",
      uploadId: upload.uploadId,
      idempotencyKey: crypto.randomUUID(),
    };
    const response = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(201);
    const result = WorkspaceArtifactMutationResponse.parse(await response.json());
    expect(result.version.sizeBytes).toBe(html.length);
    expect(result.version.contentSha256).toBeNull();
    const downloads = await (
      await requestAsCanonicalLocalHuman(`${base}/${result.artifact.id}/downloads`)
    ).json();
    expect(downloads.source === null).toBe(!withSource);
    // Signed Site HTML downloads from storage instead of rendering there.
    expect(new URL(downloads.html.url).searchParams.get("response-content-disposition")).toBe(
      'attachment; filename="site.html"',
    );
    if (withSource)
      expect(
        new URL(downloads.source.url).searchParams.get("response-content-disposition"),
      ).toBeNull();
    if (withSource)
      expect(
        JSON.parse(
          new TextDecoder().decode(
            objects.get(new URL(downloads.source.url).pathname.slice(1))!.bytes,
          ),
        ),
      ).toEqual(source);
    objects.set(htmlKey, {
      bytes: new TextEncoder().encode("changed staging"),
      contentType: "text/html",
    });
    const replay = await (
      await requestAsCanonicalLocalHuman(base, { method: "POST", body: JSON.stringify(body) })
    ).json();
    expect(replay.replayed).toBe(true);
    expect(replay.version.id).toBe(result.version.id);
    const mismatchedReplay = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify({ ...body, title: "A different publication" }),
    });
    expect(mismatchedReplay.status).toBe(409);
    const runtime = await requestAsCanonicalLocalHuman(`${base}/${result.artifact.id}/html`);
    expect(runtime.headers.get("content-security-policy")).toBe("sandbox allow-scripts");
    expect(runtime.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(runtime.headers.get("x-content-type-options")).toBe("nosniff");
    // Clients fetch this HTML; a raw-URL navigation downloads it.
    expect(runtime.headers.get("content-disposition")).toBe('attachment; filename="site.html"');
    expect(await runtime.text()).toBe(html);
    for (const endpoint of ["html", "downloads", "content"]) {
      for (const versionId of ["not-a-uuid", ""]) {
        const invalid = await requestAsCanonicalLocalHuman(
          `${base}/${result.artifact.id}/${endpoint}?versionId=${versionId}`,
        );
        expect(invalid.status).toBe(422);
      }
    }
  }
});

async function requestAsCanonicalLocalHuman(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body) headers.set("content-type", "application/json");
  return await app.request(`http://x${path}`, { ...init, headers });
}

function rejectFirstCommittedTransaction(db: DbClient["db"]): DbClient["db"] {
  const transaction = db.transaction.bind(db);
  let reject = true;
  return new Proxy(db, {
    get(targetDb, property, receiver) {
      if (property === "transaction") {
        return async (...args: Parameters<typeof transaction>) => {
          const result = await transaction(...args);
          if (reject) {
            reject = false;
            throw new Error("simulated lost transaction commit response");
          }
          return result;
        };
      }
      const value = Reflect.get(targetDb, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(targetDb) : value;
    },
  });
}

describe("workspace artifact API and PostgreSQL authority", () => {
  test("reconciles ambiguously committed create and publish before deleting content", async () => {
    const suffix = crypto.randomUUID();
    const retainedObjects = new Set<string>();
    const discardedObjects: string[] = [];
    const createContentKey = `workspace-artifacts/${grant.workspaceId}/${suffix}/create.html`;
    const createSourceKey = `workspace-artifacts/${grant.workspaceId}/${suffix}/create-source.json`;
    const persistCreateContent = async () => {
      retainedObjects.add(createContentKey);
      retainedObjects.add(createSourceKey);
    };
    const discardCreateContent = async () => {
      discardedObjects.push(createContentKey, createSourceKey);
      retainedObjects.delete(createContentKey);
      retainedObjects.delete(createSourceKey);
    };

    const created = await createWorkspaceArtifact(rejectFirstCommittedTransaction(client.db), {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      artifactId: crypto.randomUUID(),
      slug: `ambiguous-create-${suffix}`,
      title: "Ambiguously committed app",
      description: null,
      visibility: "workspace_shared",
      ownerSubjectId: null,
      contentKey: createContentKey,
      contentSha256: "1".repeat(64),
      sizeBytes: 128,
      sourceKey: createSourceKey,
      sourceSha256: "2".repeat(64),
      sourceSizeBytes: 64,
      requestedTools: [],
      operationKey: `ambiguous-create-${suffix}`,
      actorSubjectId: grant.subjectId,
      sourceSessionId: null,
      sourceTurnId: null,
      sourceAttemptId: null,
      sourceExecutionGeneration: null,
      sourceToolName: null,
      persistContent: persistCreateContent,
      discardContent: discardCreateContent,
    });

    expect(created.replayed).toBe(true);
    expect(created.version.revision).toBe(1);
    expect(created.artifact.currentVersion?.id).toBe(created.version.id);
    expect(retainedObjects).toEqual(new Set([createContentKey, createSourceKey]));
    expect(discardedObjects).toEqual([]);

    const publishContentKey = `workspace-artifacts/${grant.workspaceId}/${suffix}/publish.html`;
    const publishSourceKey = `workspace-artifacts/${grant.workspaceId}/${suffix}/publish-source.json`;
    const persistPublishContent = async () => {
      retainedObjects.add(publishContentKey);
      retainedObjects.add(publishSourceKey);
    };
    const discardPublishContent = async () => {
      discardedObjects.push(publishContentKey, publishSourceKey);
      retainedObjects.delete(publishContentKey);
      retainedObjects.delete(publishSourceKey);
    };

    const published = await publishWorkspaceArtifactVersion(
      rejectFirstCommittedTransaction(client.db),
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        artifactId: created.artifact.id,
        viewer: { privateSubject: null },
        expectedCurrentVersionId: created.version.id,
        contentKey: publishContentKey,
        contentSha256: "3".repeat(64),
        sizeBytes: 256,
        sourceKey: publishSourceKey,
        sourceSha256: "4".repeat(64),
        sourceSizeBytes: 96,
        requestedTools: [],
        operationKey: `ambiguous-publish-${suffix}`,
        actorSubjectId: grant.subjectId,
        sourceSessionId: null,
        sourceTurnId: null,
        sourceAttemptId: null,
        sourceExecutionGeneration: null,
        sourceToolName: null,
        persistContent: persistPublishContent,
        discardContent: discardPublishContent,
      },
    );

    expect(published.replayed).toBe(true);
    expect(published.version.revision).toBe(2);
    expect(published.artifact.currentVersion?.id).toBe(published.version.id);
    expect(retainedObjects).toEqual(
      new Set([createContentKey, createSourceKey, publishContentKey, publishSourceKey]),
    );
    expect(discardedObjects).toEqual([]);
  }, 60_000);

  test("publishes, versions concurrently, rolls back, replays, and isolates content", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const publishPermissions: Permission[] = ["artifacts:publish", "documents:search"];
    expect((await request(grant, ["workspace:read"], base)).status).toBe(403);

    const createBody = {
      title: "Status board",
      description: "A generic live board",
      html: "<!doctype html><h1>Version one</h1>",
      source: {
        entrypoint: "src/index.tsx",
        files: [{ path: "src/index.tsx", content: "export const version = 1;" }],
      },
      requestedTools: [{ serverId: "docs", toolName: "search_documents" }],
      idempotencyKey: "create-status-board",
    };
    const createdResponse = await request(grant, publishPermissions, base, {
      method: "POST",
      body: JSON.stringify(createBody),
    });
    expect(createdResponse.status).toBe(201);
    const created = WorkspaceArtifactMutationResponse.parse(await createdResponse.json());
    expect(created.replayed).toBe(false);
    expect(created.artifact).not.toHaveProperty("kind");
    expect(created.artifact.currentVersion?.revision).toBe(1);
    expect(created.version.requestedTools).toEqual(createBody.requestedTools);
    expect(created.version.sourceSha256).toBeNull();
    const putsAfterCreate = objectPutCount;

    const replayResponse = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify(createBody),
    });
    const replay = WorkspaceArtifactMutationResponse.parse(await replayResponse.json());
    expect(replay.replayed).toBe(true);
    expect(replay.artifact.id).toBe(created.artifact.id);
    expect(objectPutCount).toBe(putsAfterCreate);

    const changedCreateMetadata = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify({ ...createBody, title: "Changed status board" }),
    });
    expect(changedCreateMetadata.status).toBe(409);

    const createWithoutRequestedTools = { ...createBody, requestedTools: undefined };
    const createAuthorityConflict = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify(createWithoutRequestedTools),
    });
    expect(createAuthorityConflict.status).toBe(409);

    const authoritySeedResponse = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify({
        ...createBody,
        slug: "requested-tools-replay-authority",
        idempotencyKey: "requested-tools-replay-authority-create",
      }),
    });
    expect(authoritySeedResponse.status).toBe(201);
    const authoritySeed = WorkspaceArtifactMutationResponse.parse(
      await authoritySeedResponse.json(),
    );
    const authorityVersionPath = `${base}/${authoritySeed.artifact.id}/versions`;
    const authorityPublishBody = {
      html: "<!doctype html><h1>Explicit authority</h1>",
      expectedCurrentVersionId: authoritySeed.version.id,
      requestedTools: [{ serverId: "docs", toolName: "knowledge_search" }],
      idempotencyKey: "requested-tools-replay-authority-publish",
    };
    const authorityPublishResponse = await requestAsCanonicalLocalHuman(authorityVersionPath, {
      method: "POST",
      body: JSON.stringify(authorityPublishBody),
    });
    expect(authorityPublishResponse.status).toBe(200);
    const changedPublishMetadata = await requestAsCanonicalLocalHuman(authorityVersionPath, {
      method: "POST",
      body: JSON.stringify({ ...authorityPublishBody, title: "Changed publication title" }),
    });
    expect(changedPublishMetadata.status).toBe(409);
    const publishWithoutRequestedTools = {
      ...authorityPublishBody,
      requestedTools: undefined,
    };
    const publishAuthorityConflict = await requestAsCanonicalLocalHuman(authorityVersionPath, {
      method: "POST",
      body: JSON.stringify(publishWithoutRequestedTools),
    });
    expect(publishAuthorityConflict.status).toBe(409);

    const conflictSeed = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify({
        ...createBody,
        slug: "publication-cleanup",
        idempotencyKey: "publication-cleanup-seed",
      }),
    });
    expect(conflictSeed.status).toBe(201);
    const keysBeforeConflict = [...objects.keys()].sort();
    const conflict = await requestAsCanonicalLocalHuman(base, {
      method: "POST",
      body: JSON.stringify({
        ...createBody,
        slug: "publication-cleanup",
        html: "<!doctype html><h1>Should be discarded</h1>",
        idempotencyKey: "publication-cleanup-conflict",
      }),
    });
    expect(conflict.status).toBe(409);
    expect([...objects.keys()].sort()).toEqual(keysBeforeConflict);

    const concurrentCreate = await Promise.all([
      requestAsCanonicalLocalHuman(base, {
        method: "POST",
        body: JSON.stringify({
          ...createBody,
          idempotencyKey: "concurrent-create",
        }),
      }),
      requestAsCanonicalLocalHuman(base, {
        method: "POST",
        body: JSON.stringify({
          ...createBody,
          idempotencyKey: "concurrent-create",
        }),
      }),
    ]);
    expect(concurrentCreate.map((response) => response.status)).toEqual([201, 201]);
    const concurrentCreates = await Promise.all(
      concurrentCreate.map(async (response) =>
        WorkspaceArtifactMutationResponse.parse(await response.json()),
      ),
    );
    expect(new Set(concurrentCreates.map((result) => result.artifact.id)).size).toBe(1);
    expect(concurrentCreates.filter((result) => result.replayed)).toHaveLength(1);

    const listed = WorkspaceArtifactListResponse.parse(
      await (await request(grant, ["artifacts:read"], base)).json(),
    );
    expect(listed.artifacts.map((artifact) => artifact.id)).toContain(created.artifact.id);
    expect(listed.truncated).toBe(false);
    expect(listed.nextCursor).toBeNull();

    const firstPage = WorkspaceArtifactListResponse.parse(
      await (await request(grant, ["artifacts:read"], `${base}?limit=1`)).json(),
    );
    expect(firstPage.artifacts).toHaveLength(1);
    expect(firstPage.truncated).toBe(true);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = WorkspaceArtifactListResponse.parse(
      await (
        await request(
          grant,
          ["artifacts:read"],
          `${base}?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
        )
      ).json(),
    );
    expect(secondPage.artifacts).toHaveLength(1);
    expect(secondPage.artifacts[0]!.id).not.toBe(firstPage.artifacts[0]!.id);
    expect((await request(grant, ["artifacts:read"], `${base}?cursor=invalid`)).status).toBe(422);

    const contentPath = `${base}/${created.artifact.id}/content`;
    const firstContent = WorkspaceArtifactContentResponse.parse(
      await (await request(grant, ["artifacts:read"], contentPath)).json(),
    );
    expect(firstContent.html).toBe(createBody.html);
    expect(firstContent.source).toEqual(createBody.source);
    expect(firstContent.requestedTools).toEqual(createBody.requestedTools);

    const versionPath = `${base}/${created.artifact.id}/versions`;
    const publish = (html: string, key: string) =>
      requestAsCanonicalLocalHuman(versionPath, {
        method: "POST",
        body: JSON.stringify({
          html,
          expectedCurrentVersionId: created.version.id,
          idempotencyKey: key,
        }),
      });
    const concurrent = await Promise.all([
      publish("<!doctype html><h1>Version two A</h1>", "publish-a"),
      publish("<!doctype html><h1>Version two B</h1>", "publish-b"),
    ]);
    expect(concurrent.map((response) => response.status).sort()).toEqual([200, 409]);
    const winnerResponse = concurrent.find((response) => response.status === 200)!;
    const winner = WorkspaceArtifactMutationResponse.parse(await winnerResponse.json());
    expect(winner.version.revision).toBe(2);
    expect(winner.version.requestedTools).toEqual(createBody.requestedTools);

    const putsBeforeStalePublish = objectPutCount;
    const stalePublish = await publish(
      "<!doctype html><h1>Must not be stored</h1>",
      "stale-publish",
    );
    expect(stalePublish.status).toBe(409);
    expect(objectPutCount).toBe(putsBeforeStalePublish);

    const reusedPublishKey = await requestAsCanonicalLocalHuman(versionPath, {
      method: "POST",
      body: JSON.stringify({
        html: createBody.html,
        expectedCurrentVersionId: created.version.id,
        idempotencyKey: "create-status-board",
      }),
    });
    expect(reusedPublishKey.status).toBe(409);

    const rollbackResponse = await requestAsCanonicalLocalHuman(
      `${base}/${created.artifact.id}/rollback`,
      {
        method: "POST",
        body: JSON.stringify({
          versionId: created.version.id,
          expectedCurrentVersionId: winner.version.id,
          reason: "Verify immutable restoration",
          idempotencyKey: "rollback-one",
        }),
      },
    );
    expect(rollbackResponse.status).toBe(200);
    const rolledBack = WorkspaceArtifactMutationResponse.parse(await rollbackResponse.json());
    expect(rolledBack.artifact.currentVersion?.id).toBe(created.version.id);

    const archivedResponse = await requestAsCanonicalLocalHuman(
      `${base}/${created.artifact.id}/status`,
      {
        method: "PATCH",
        body: JSON.stringify({
          status: "archived",
          expectedCurrentVersionId: created.version.id,
          reason: "Temporarily unpublish the app",
          idempotencyKey: "archive-site",
        }),
      },
    );
    expect(archivedResponse.status).toBe(200);
    const archived = WorkspaceArtifactMutationResponse.parse(await archivedResponse.json());
    expect(archived.artifact.status).toBe("archived");
    expect(archived.event.type).toBe("archived");
    expect(archived.replayed).toBe(false);
    const archiveReplay = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(`${base}/${created.artifact.id}/status`, {
          method: "PATCH",
          body: JSON.stringify({
            status: "archived",
            expectedCurrentVersionId: created.version.id,
            reason: "Temporarily unpublish the app",
            idempotencyKey: "archive-site",
          }),
        })
      ).json(),
    );
    expect(archiveReplay.replayed).toBe(true);
    const putsBeforeArchivedPublish = objectPutCount;
    const archivedPublish = await requestAsCanonicalLocalHuman(versionPath, {
      method: "POST",
      body: JSON.stringify({
        html: "<!doctype html><h1>Archived write</h1>",
        expectedCurrentVersionId: created.version.id,
        idempotencyKey: "archived-publish",
      }),
    });
    expect(archivedPublish.status).toBe(422);
    expect(objectPutCount).toBe(putsBeforeArchivedPublish);
    const restoredResponse = await requestAsCanonicalLocalHuman(
      `${base}/${created.artifact.id}/status`,
      {
        method: "PATCH",
        body: JSON.stringify({
          status: "active",
          expectedCurrentVersionId: created.version.id,
          reason: "Restore the app",
          idempotencyKey: "restore-site",
        }),
      },
    );
    expect(restoredResponse.status).toBe(200);
    const restored = WorkspaceArtifactMutationResponse.parse(await restoredResponse.json());
    expect(restored.artifact.status).toBe("active");
    expect(restored.event.type).toBe("restored");

    const detail = WorkspaceArtifactDetailResponse.parse(
      await (await request(grant, ["artifacts:read"], `${base}/${created.artifact.id}`)).json(),
    );
    expect(detail.versions).toHaveLength(2);
    expect(detail.events).toHaveLength(5);
    expect(detail.versionsTruncated).toBe(false);
    expect(detail.eventsTruncated).toBe(false);

    const isolated = await request(
      otherGrant,
      ["artifacts:read"],
      `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${created.artifact.id}`,
    );
    expect(isolated.status).toBe(404);

    let immutableError: unknown;
    try {
      await shared.admin`UPDATE workspace_artifact_versions SET revision = 99 WHERE id = ${created.version.id}`;
    } catch (error) {
      immutableError = error;
    }
    expect(immutableError).toBeInstanceOf(Error);
    expect(String(immutableError)).toContain("workspace artifact history is immutable");
  }, 60_000);

  test("duplicates an app's current version into a new app, idempotently", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const publishPermissions: Permission[] = ["artifacts:publish", "documents:search"];
    const original = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Duplicable board",
            description: "Copied with its source",
            html: "<!doctype html><h1>Original</h1>",
            source: {
              entrypoint: "src/index.tsx",
              files: [{ path: "src/index.tsx", content: "export const original = true;" }],
            },
            requestedTools: [{ serverId: "docs", toolName: "search_documents" }],
            idempotencyKey: "duplicate-original",
          }),
        })
      ).json(),
    );
    const path = `${base}/${original.artifact.id}/duplicate`;
    const body = JSON.stringify({ idempotencyKey: "duplicate-once" });

    expect((await request(grant, ["artifacts:read"], path, { method: "POST", body })).status).toBe(
      403,
    );
    expect(
      (
        await request(
          otherGrant,
          publishPermissions,
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${original.artifact.id}/duplicate`,
          {
            method: "POST",
            body,
          },
        )
      ).status,
    ).toBe(404);

    const response = await requestAsCanonicalLocalHuman(path, { method: "POST", body });
    expect(response.status).toBe(201);
    const copy = WorkspaceArtifactMutationResponse.parse(await response.json());
    expect(copy.artifact.id).not.toBe(original.artifact.id);
    expect(copy.artifact.title).toBe("Duplicable board (copy)");
    expect(copy.artifact.description).toBe("Copied with its source");
    expect(copy.artifact.visibility).toBe(original.artifact.visibility);
    expect(copy.artifact.currentVersion?.revision).toBe(1);
    expect(copy.version.requestedTools).toEqual(original.version.requestedTools);

    const copied = WorkspaceArtifactContentResponse.parse(
      await (await requestAsCanonicalLocalHuman(`${base}/${copy.artifact.id}/content`)).json(),
    );
    expect(copied.html).toBe("<!doctype html><h1>Original</h1>");
    expect(copied.source.files).toEqual([
      { path: "src/index.tsx", content: "export const original = true;" },
    ]);

    const replay = WorkspaceArtifactMutationResponse.parse(
      await (await requestAsCanonicalLocalHuman(path, { method: "POST", body })).json(),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.artifact.id).toBe(copy.artifact.id);

    const titled = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(path, {
          method: "POST",
          body: JSON.stringify({ title: "Second board", idempotencyKey: "duplicate-titled" }),
        })
      ).json(),
    );
    expect(titled.artifact.title).toBe("Second board");

    // The key belongs to this Site's copy: another Site with the same metadata
    // and key gets its own copy instead of replaying this one.
    const twin = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Duplicable board",
            description: "Copied with its source",
            html: "<!doctype html><h1>Twin</h1>",
            idempotencyKey: "duplicate-twin",
          }),
        })
      ).json(),
    );
    const twinCopyResponse = await requestAsCanonicalLocalHuman(
      `${base}/${twin.artifact.id}/duplicate`,
      { method: "POST", body },
    );
    expect(twinCopyResponse.status).toBe(201);
    const twinCopy = WorkspaceArtifactMutationResponse.parse(await twinCopyResponse.json());
    expect(twinCopy.replayed).toBe(false);
    expect(twinCopy.artifact.id).not.toBe(copy.artifact.id);
    // An HTML-only Site's copy stays HTML-only and shares the stored content.
    expect(twinCopy.version.sourceSha256).toBe(twin.version.sourceSha256);
    expect(twinCopy.version.sizeBytes).toBe(twin.version.sizeBytes);

    // A committed copy replays even after the original changes.
    const renamed = await requestAsCanonicalLocalHuman(`${base}/${original.artifact.id}/versions`, {
      method: "POST",
      body: JSON.stringify({
        title: "Renamed board",
        html: "<!doctype html><h1>Changed</h1>",
        expectedCurrentVersionId: original.version.id,
        idempotencyKey: "duplicate-original-rename",
      }),
    });
    expect(renamed.status).toBe(200);
    const afterRename = await requestAsCanonicalLocalHuman(path, { method: "POST", body });
    expect(afterRename.status).toBe(201);
    const replayAfterRename = WorkspaceArtifactMutationResponse.parse(await afterRename.json());
    expect(replayAfterRename.replayed).toBe(true);
    expect(replayAfterRename.artifact.id).toBe(copy.artifact.id);
    expect(replayAfterRename.artifact.title).toBe("Duplicable board (copy)");

    // The same key with a different request is a conflict, not a silent replay.
    expect(
      (
        await requestAsCanonicalLocalHuman(path, {
          method: "POST",
          body: JSON.stringify({ title: "Other title", idempotencyKey: "duplicate-once" }),
        })
      ).status,
    ).toBe(409);
  }, 60_000);

  test("an app's icon: set at creation, by a version or on its own, and copied with the app", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const post = async (path: string, body: unknown) => {
      const response = await requestAsCanonicalLocalHuman(path, {
        method: "POST",
        body: JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, json: text.startsWith("{") ? JSON.parse(text) : null };
    };
    const emoji = { kind: "emoji", emoji: "📊", hue: 210 };
    const letters = { kind: "letters", letters: "RB", hue: 20 };
    const icon = { kind: "icon", icon: "rocket", hue: 300 };
    const create = {
      title: "Icon board",
      html: "<!doctype html><h1>Icons</h1>",
      avatar: emoji,
      idempotencyKey: "icon-board",
    };
    const created = await post(base, create);
    expect(created.status).toBe(201);
    expect(created.json.artifact.avatar).toEqual(emoji);
    // A retry is the same request; another icon under the same key is not.
    expect((await post(base, create)).json.replayed).toBe(true);
    expect((await post(base, { ...create, avatar: letters })).status).toBe(409);
    const id = created.json.artifact.id as string;
    const read = async () =>
      (await (await requestAsCanonicalLocalHuman(`${base}/${id}`)).json()) as any;

    // A version keeps the icon unless it names one.
    const publish = (key: string, expectedCurrentVersionId: string, rest: object = {}) =>
      post(`${base}/${id}/versions`, {
        html: `<!doctype html><h1>${key}</h1>`,
        expectedCurrentVersionId,
        idempotencyKey: key,
        ...rest,
      });
    const second = await publish("icon-second", created.json.version.id);
    expect(second.json.artifact.avatar).toEqual(emoji);
    const third = await publish("icon-third", second.json.version.id, { avatar: letters });
    expect(third.json.artifact.avatar).toEqual(letters);

    // On its own it makes no version and is no update of the app.
    const path = `${base}/${id}/avatar`;
    const put = (body: unknown) =>
      requestAsCanonicalLocalHuman(path, { method: "PUT", body: JSON.stringify(body) });
    const before = await read();
    const set = await put({ avatar: icon });
    expect(set.status).toBe(200);
    expect(((await set.json()) as any).artifact.avatar).toEqual(icon);
    const after = await read();
    expect(after).toEqual({ ...before, artifact: { ...before.artifact, avatar: icon } });

    // The library and a copy have it too.
    const catalog = (await (
      await requestAsCanonicalLocalHuman(
        `/v1/workspaces/${grant.workspaceId}/artifact-catalog?kind=site&q=Icon%20board`,
      )
    ).json()) as any;
    expect(catalog.items.find((item: any) => item.id === id)?.avatar).toEqual(icon);
    const copy = await post(`${base}/${id}/duplicate`, { idempotencyKey: "icon-copy" });
    expect(copy.json.artifact.avatar).toEqual(icon);

    // An image stays in its workspace, so an app can't have one.
    const image = { kind: "image", artifactId: crypto.randomUUID() };
    expect((await put({ avatar: image })).status).toBe(422);
    expect((await put({ avatar: { ...emoji, emoji: "abc" } })).status).toBe(422);
    expect((await put({})).status).toBe(422);
    expect((await post(base, { ...create, avatar: image, idempotencyKey: "x" })).status).toBe(422);

    // Reading isn't enough, and another workspace has no such app.
    const body = JSON.stringify({ avatar: null });
    expect((await request(grant, ["artifacts:read"], path, { method: "PUT", body })).status).toBe(
      403,
    );
    expect(
      (
        await request(
          otherGrant,
          ["artifacts:publish"],
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${id}/avatar`,
          { method: "PUT", body },
        )
      ).status,
    ).toBe(404);
    // Nor has anyone but its owner, when it is their Only me app.
    await shared.admin`update workspace_artifacts set visibility = 'user_private', owner_subject_id = 'user:someone-else' where id = ${id}::uuid`;
    expect((await put({ avatar: null })).status).toBe(404);
    await shared.admin`update workspace_artifacts set visibility = 'workspace_shared' where id = ${id}::uuid`;
    expect((await read()).artifact.avatar).toEqual(icon);

    // Removed, it is absent.
    expect(((await (await put({ avatar: null })).json()) as any).artifact).not.toHaveProperty(
      "avatar",
    );
    expect((await read()).artifact).not.toHaveProperty("avatar");
  }, 60_000);

  test("records a person opening an app, which orders its sidebar row", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const site = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Opened board",
            html: "<!doctype html><h1>Opened</h1>",
            idempotencyKey: "opened-board",
          }),
        })
      ).json(),
    );
    const path = `${base}/${site.artifact.id}/opened`;
    const first = await requestAsCanonicalLocalHuman(path, { method: "POST" });
    expect(first.status).toBe(200);
    const opened = SiteOpenedResponse.parse(await first.json());
    const again = SiteOpenedResponse.parse(
      await (await requestAsCanonicalLocalHuman(path, { method: "POST" })).json(),
    );
    expect(Date.parse(again.openedAt)).toBeGreaterThanOrEqual(Date.parse(opened.openedAt));

    // A Site page (a request inside a Site origin) cannot record an open.
    const fromSite = await withSiteSessionOrigin(
      { siteId: site.artifact.id, title: "Opened board" },
      () => requestAsCanonicalLocalHuman(path, { method: "POST" }),
    );
    expect(fromSite.status).toBe(403);

    // Reading is enough; without it, or from another workspace, nothing is recorded.
    expect((await request(grant, ["sessions:read"], path, { method: "POST" })).status).toBe(403);
    expect(
      (
        await request(
          otherGrant,
          ["artifacts:read"],
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${site.artifact.id}/opened`,
          { method: "POST" },
        )
      ).status,
    ).toBe(404);
    expect(
      (await request(grant, ["artifacts:read"], `${base}/not-a-site/opened`, { method: "POST" }))
        .status,
    ).toBe(422);
  }, 60_000);

  test("pins and archives an app row in this person's sidebar without changing the app", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const site = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Sidebar board",
            html: "<!doctype html><h1>Sidebar</h1>",
            idempotencyKey: "sidebar-board",
          }),
        })
      ).json(),
    );
    const path = `${base}/${site.artifact.id}/sidebar`;
    const put = (body: unknown) =>
      requestAsCanonicalLocalHuman(path, { method: "PUT", body: JSON.stringify(body) });
    const pinned = SiteSidebarStateResponse.parse(await (await put({ pinned: true })).json());
    expect(pinned).toMatchObject({ siteId: site.artifact.id, pinned: true, archived: false });
    const archived = SiteSidebarStateResponse.parse(await (await put({ archived: true })).json());
    expect(archived).toMatchObject({ pinned: true, archived: true });
    // Archive only hides the row: the Site stays published.
    const detail = WorkspaceArtifactDetailResponse.parse(
      await (await requestAsCanonicalLocalHuman(`${base}/${site.artifact.id}`)).json(),
    );
    expect(detail.artifact.status).toBe("active");
    // Opening the Site again restores the row.
    expect(
      (await requestAsCanonicalLocalHuman(`${base}/${site.artifact.id}/opened`, { method: "POST" }))
        .status,
    ).toBe(200);
    expect(
      SiteSidebarStateResponse.parse(await (await put({ pinned: false })).json()),
    ).toMatchObject({ pinned: false, archived: false });

    expect((await put({})).status).toBe(422);
    expect((await put({ pinned: "yes" })).status).toBe(422);
    const fromSite = await withSiteSessionOrigin(
      { siteId: site.artifact.id, title: "Sidebar board" },
      () => put({ pinned: true }),
    );
    expect(fromSite.status).toBe(403);
    const body = JSON.stringify({ pinned: true });
    expect((await request(grant, ["sessions:read"], path, { method: "PUT", body })).status).toBe(
      403,
    );
    expect(
      (
        await request(
          otherGrant,
          ["artifacts:read"],
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${site.artifact.id}/sidebar`,
          { method: "PUT", body },
        )
      ).status,
    ).toBe(404);
  }, 60_000);

  test("lists the person's app badges from the app's badge rules and mutes them per person", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const badgesPath = `/v1/workspaces/${grant.workspaceId}/app-badges`;
    const site = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Badge board",
            html: "<!doctype html><h1>Badges</h1>",
            idempotencyKey: "badge-board",
          }),
        })
      ).json(),
    );
    const appBase = `${base}/${site.artifact.id}`;
    const badgeOf = async () => {
      const response = await requestAsCanonicalLocalHuman(badgesPath);
      expect(response.status).toBe(200);
      return AppBadgesResponse.parse(await response.json()).badges.find(
        (badge) => badge.appId === site.artifact.id,
      );
    };
    // No rule: no badge.
    expect(await badgeOf()).toBeUndefined();
    // The app's data, as an agent working for someone else writes it.
    const store = createPostgresSiteDataStore(client.db);
    const agent = {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      siteId: site.artifact.id,
      role: "manager" as const,
      principal: "user:someone-else",
      actor: "agent:session:badges",
      framed: false,
    };
    const defined = await store.defineCollection(
      agent,
      {
        name: "decisions",
        accessMode: "shared",
        badge: { count: { where: [{ field: "status", op: "eq", value: "open" }] }, dot: true },
      },
      SITE_DATA_TEST_LIMITS,
    );
    expect(defined.collection.badge).toEqual({
      count: { where: [{ field: "status", op: "eq", value: "open" }] },
      dot: true,
    });
    await store.write(
      agent,
      [
        { op: "insert", collection: "decisions", data: { status: "open" } },
        { op: "insert", collection: "decisions", data: { status: "done" } },
      ],
      { limits: SITE_DATA_TEST_LIMITS },
    );
    expect(await badgeOf()).toEqual({ appId: site.artifact.id, count: 1, dot: true, muted: false });
    // Opening the app clears the dot; the count stays until the person acts.
    expect(
      (await requestAsCanonicalLocalHuman(`${appBase}/opened`, { method: "POST" })).status,
    ).toBe(200);
    expect(await badgeOf()).toEqual({
      appId: site.artifact.id,
      count: 1,
      dot: false,
      muted: false,
    });

    const muted = await requestAsCanonicalLocalHuman(`${appBase}/sidebar`, {
      method: "PUT",
      body: JSON.stringify({ badgeMuted: true }),
    });
    expect(SiteSidebarStateResponse.parse(await muted.json())).toMatchObject({
      badgeMuted: true,
      pinned: false,
    });
    expect(await badgeOf()).toMatchObject({ count: 1, muted: true });

    // A Site page cannot read anyone's badges; reading needs artifacts:read.
    const fromSite = await withSiteSessionOrigin(
      { siteId: site.artifact.id, title: "Badge board" },
      () => requestAsCanonicalLocalHuman(badgesPath),
    );
    expect(fromSite.status).toBe(403);
    expect((await request(grant, ["sessions:read"], badgesPath)).status).toBe(403);
    // Another workspace's grant cannot read this workspace's badges.
    expect(
      (
        await request(
          otherGrant,
          ["artifacts:read"],
          `/v1/workspaces/${grant.workspaceId}/app-badges`,
        )
      ).status,
    ).toBe(403);
  }, 60_000);

  test("moves an app row to another project like a chat, without changing the app", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const site = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Project board",
            html: "<!doctype html><h1>Project</h1>",
            idempotencyKey: "project-board",
          }),
        })
      ).json(),
    );
    const project = await createChannel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      name: `Research ${crypto.randomUUID().slice(0, 8)}`,
    });
    const path = `${base}/${site.artifact.id}/channel`;
    const put = (body: unknown) =>
      requestAsCanonicalLocalHuman(path, { method: "PUT", body: JSON.stringify(body) });
    // Made outside a chat, the Site sits in Default; its row is the Site itself.
    const moved = await put({ fromChannelId: null, channelId: project.id });
    expect(moved.status).toBe(200);
    expect(SiteProjectResponse.parse(await moved.json())).toEqual({
      siteId: site.artifact.id,
      channelId: project.id,
      siteMoved: true,
      movedSessionIds: [],
    });
    // Back to Default: removed from the project, still published.
    expect(
      SiteProjectResponse.parse(
        await (await put({ fromChannelId: project.id, channelId: null })).json(),
      ),
    ).toMatchObject({ channelId: null, siteMoved: true });
    const detail = WorkspaceArtifactDetailResponse.parse(
      await (await requestAsCanonicalLocalHuman(`${base}/${site.artifact.id}`)).json(),
    );
    expect(detail.artifact.status).toBe("active");

    expect((await put({ channelId: project.id })).status).toBe(422);
    expect((await put({ fromChannelId: null, channelId: crypto.randomUUID() })).status).toBe(422);
    const fromSite = await withSiteSessionOrigin(
      { siteId: site.artifact.id, title: "Project board" },
      () => put({ fromChannelId: null, channelId: project.id }),
    );
    expect(fromSite.status).toBe(403);
    // Projects are shared: moving needs sessions:control, as for a chat.
    const body = JSON.stringify({ fromChannelId: null, channelId: project.id });
    expect(
      (await request(grant, ["artifacts:read", "sessions:read"], path, { method: "PUT", body }))
        .status,
    ).toBe(403);
    expect(
      (
        await request(
          otherGrant,
          ["sessions:control"],
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${site.artifact.id}/channel`,
          { method: "PUT", body },
        )
      ).status,
    ).toBe(404);
  }, 60_000);

  test("reads an app's current version alone, for an open app view's checks", async () => {
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const site = WorkspaceArtifactMutationResponse.parse(
      await (
        await requestAsCanonicalLocalHuman(base, {
          method: "POST",
          body: JSON.stringify({
            title: "Watched board",
            html: "<!doctype html><h1>One</h1>",
            idempotencyKey: "watched-board",
          }),
        })
      ).json(),
    );
    const path = `${base}/${site.artifact.id}/current`;
    const read = async () => {
      const response = await request(grant, ["artifacts:read"], path);
      expect(response.status).toBe(200);
      return WorkspaceArtifactCurrentResponse.parse(await response.json());
    };
    const first = await read();
    expect(first).not.toHaveProperty("versions");
    expect(first.artifact.currentVersion?.id).toBe(site.version.id);
    expect(first.artifact.currentVersion?.revision).toBe(1);

    // A new version is what the next check sees.
    const published = await requestAsCanonicalLocalHuman(`${base}/${site.artifact.id}/versions`, {
      method: "POST",
      body: JSON.stringify({
        title: "Watched board",
        html: "<!doctype html><h1>Two</h1>",
        expectedCurrentVersionId: site.version.id,
        idempotencyKey: "watched-board-2",
      }),
    });
    expect(published.status).toBe(200);
    const second = await read();
    expect(second.artifact.currentVersion?.revision).toBe(2);
    expect(second.artifact.currentVersion?.id).not.toBe(site.version.id);
    // As in lists, who made the version is left out, so a check reads no sessions.
    expect(second.artifact.currentVersion).toMatchObject({
      sourceSessionId: null,
      sourceTurnId: null,
      sourceAttemptId: null,
      sourceExecutionGeneration: null,
    });
    // It agrees with the full read.
    const detail = WorkspaceArtifactDetailResponse.parse(
      await (await request(grant, ["artifacts:read"], `${base}/${site.artifact.id}`)).json(),
    );
    expect(second.artifact.currentVersion?.id).toBe(detail.artifact.currentVersion?.id);
    expect(second.artifact.updatedAt).toBe(detail.artifact.updatedAt);

    // Both say whether the workspace pinned the app, the pin Apps shows; the
    // person's pin on its chats is another matter.
    expect([second.artifact.pinned, detail.artifact.pinned]).toEqual([false, false]);
    await requestAsCanonicalLocalHuman(`${base}/${site.artifact.id}/sidebar`, {
      method: "PUT",
      body: JSON.stringify({ pinned: true }),
    });
    expect((await read()).artifact.pinned).toBe(false);
    const pin = async (pinned: boolean) =>
      expect(
        (
          await requestAsCanonicalLocalHuman(
            `/v1/workspaces/${grant.workspaceId}/artifact-catalog/site/${site.artifact.id}/pin`,
            { method: "PUT", body: JSON.stringify({ pinned }) },
          )
        ).status,
      ).toBe(200);
    await pin(true);
    expect((await read()).artifact.pinned).toBe(true);
    expect(
      WorkspaceArtifactDetailResponse.parse(
        await (await request(grant, ["artifacts:read"], `${base}/${site.artifact.id}`)).json(),
      ).artifact.pinned,
    ).toBe(true);
    await pin(false);
    expect((await read()).artifact.pinned).toBe(false);

    // Reading permission, the workspace and a real id are required.
    expect((await request(grant, ["sessions:read"], path)).status).toBe(403);
    expect(
      (
        await request(
          otherGrant,
          ["artifacts:read"],
          `/v1/workspaces/${otherGrant.workspaceId}/published-artifacts/${site.artifact.id}/current`,
        )
      ).status,
    ).toBe(404);
    expect((await request(grant, ["artifacts:read"], `${base}/not-a-site/current`)).status).toBe(
      422,
    );
  }, 60_000);

  test("carries exact attempt provenance through create, publish, rollback, and replay", async () => {
    const attempt = await seedAttempt(grant);
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings(),
        db: client.db,
        objectStorage,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["artifacts:read", "artifacts:publish"],
        principalKind: "agent_attempt",
        metadata: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          firstPartyMcpTools: [
            "artifacts_prepare_upload",
            "artifacts_create",
            "artifacts_get_source",
            "artifacts_publish",
            "artifacts_rollback",
            "artifacts_archive",
            "artifacts_restore",
          ],
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "workspace-artifact-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    try {
      expect((await mcp.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
        "artifacts_archive",
        "artifacts_create",
        "artifacts_get_source",
        "artifacts_prepare_upload",
        "artifacts_publish",
        "artifacts_restore",
        "artifacts_rollback",
      ]);
      const preparedResult = await mcp.callTool({
        name: "artifacts_prepare_upload",
        arguments: {},
      });
      expect(preparedResult.isError).not.toBe(true);
      const preparedText = preparedResult.content.find((item) => item.type === "text");
      if (!preparedText || preparedText.type !== "text") throw new Error("Missing upload result");
      const upload = JSON.parse(preparedText.text);
      objects.set(new URL(upload.html.putUrl).pathname.slice(1), {
        // A heavy page (media embedded in the HTML): published, with a warning.
        bytes: new TextEncoder().encode(
          `<!doctype html><main>Created through MCP</main><!--${"x".repeat(6 * 1024 * 1024)}-->`,
        ),
        contentType: "text/html",
      });
      const createdResult = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Agent-created map",
          uploadId: upload.uploadId,
          idempotencyKey: "agent-create-map",
        },
      });
      const createdText = createdResult.content.find((item) => item.type === "text");
      if (!createdText || createdText.type !== "text") throw new Error("missing MCP text result");
      if (createdResult.isError) throw new Error(createdText.text);
      const created = WorkspaceArtifactMutationResponse.parse(JSON.parse(createdText.text));
      expect(JSON.parse(createdText.text).artifactReference).toBe(
        `[Open app](artifact:${created.artifact.id})`,
      );
      expect(
        JSON.parse(createdText.text).warnings.map((warning: { code: string }) => warning.code),
      ).toEqual(["page_heavy"]);
      expect(created.version.sourceSessionId).toBe(attempt.sessionId);
      expect(created.version.sourceTurnId).toBe(attempt.turnId);
      expect(created.version.sourceAttemptId).toBe(attempt.attemptId);
      expect(created.version.sourceExecutionGeneration).toBe(attempt.executionGeneration);
      const sessionList = await request(
        grant,
        ["artifacts:read", "sessions:read"],
        `/v1/workspaces/${grant.workspaceId}/published-artifacts?sourceSessionId=${attempt.sessionId}`,
      );
      expect(sessionList.status).toBe(200);
      const sessionSites = WorkspaceArtifactListResponse.parse(await sessionList.json());
      expect(sessionSites.artifacts.map((site) => site.id)).toContain(created.artifact.id);
      const unrelated = await seedAttempt(grant);
      const unrelatedList = await request(
        grant,
        ["artifacts:read", "sessions:read"],
        `/v1/workspaces/${grant.workspaceId}/published-artifacts?sourceSessionId=${unrelated.sessionId}`,
      );
      expect(WorkspaceArtifactListResponse.parse(await unrelatedList.json()).artifacts).toEqual([]);
      const inaccessible = await seedAttempt(otherGrant);
      const deniedList = await request(
        grant,
        ["artifacts:read"],
        `/v1/workspaces/${grant.workspaceId}/published-artifacts?sourceSessionId=${inaccessible.sessionId}`,
      );
      // A session outside this workspace is invisible, so the provenance
      // filter refuses it exactly like a missing session.
      expect(deniedList.status).toBe(404);
      const invalidList = await request(
        grant,
        ["artifacts:read"],
        `/v1/workspaces/${grant.workspaceId}/published-artifacts?sourceSessionId=invalid`,
      );
      expect(invalidList.status).toBe(422);

      const putsAfterCreate = objectPutCount;
      const replayResult = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Agent-created map",
          uploadId: upload.uploadId,
          idempotencyKey: "agent-create-map",
        },
      });
      const replayText = replayResult.content.find((item) => item.type === "text");
      if (!replayText || replayText.type !== "text") throw new Error("missing MCP replay result");
      const replayed = WorkspaceArtifactMutationResponse.parse(JSON.parse(replayText.text));
      expect(replayed.replayed).toBe(true);
      expect(
        JSON.parse(replayText.text).warnings.map((warning: { code: string }) => warning.code),
      ).toEqual(["page_heavy"]);
      expect(replayed.artifact.id).toBe(created.artifact.id);
      expect(objectPutCount).toBe(putsAfterCreate);

      const sourceResult = await mcp.callTool({
        name: "artifacts_get_source",
        arguments: { artifactId: created.artifact.id },
      });
      const sourceText = sourceResult.content.find((item) => item.type === "text");
      if (!sourceText || sourceText.type !== "text") throw new Error("missing MCP source result");
      expect(JSON.parse(sourceText.text).downloads.html.url).toStartWith(
        "https://storage.example.test/",
      );
      // Too large to return inline: only the signed URL.
      expect(JSON.parse(sourceText.text).downloads.html).not.toHaveProperty("content");
      expect(JSON.parse(sourceText.text).downloads.source).toBeNull();
      expect(JSON.parse(sourceText.text)).not.toHaveProperty("html");
      expect(JSON.parse(sourceText.text).artifactReference).toBe(
        `[Open app](artifact:${created.artifact.id})`,
      );

      const publishedResult = await mcp.callTool({
        name: "artifacts_publish",
        arguments: {
          artifactId: created.artifact.id,
          expectedCurrentVersionId: created.version.id,
          html: PUBLISHED_HTML,
          idempotencyKey: "agent-publish-map",
        },
      });
      const publishedText = publishedResult.content.find((item) => item.type === "text");
      if (!publishedText || publishedText.type !== "text")
        throw new Error("missing MCP publish result");
      const published = WorkspaceArtifactMutationResponse.parse(JSON.parse(publishedText.text));
      expect(JSON.parse(publishedText.text).artifactReference).toBe(
        `[Open app](artifact:${published.artifact.id})`,
      );
      // The page's script stops on `const top` in a browser and draws
      // nothing: published, with a warning that says why.
      const publishedWarnings = JSON.parse(publishedText.text).warnings;
      expect(publishedWarnings.map((warning: { code: string }) => warning.code)).toEqual([
        "script_error",
      ]);
      expect(publishedWarnings[0].message).toContain("`top`");
      expect(published.version.sourceAttemptId).toBe(attempt.attemptId);
      expect(published.version.sourceExecutionGeneration).toBe(attempt.executionGeneration);

      // A small app's source comes back inline, so the agent reads it in one call.
      const smallSourceResult = await mcp.callTool({
        name: "artifacts_get_source",
        arguments: { artifactId: created.artifact.id },
      });
      const smallSourceText = smallSourceResult.content.find((item) => item.type === "text");
      if (!smallSourceText || smallSourceText.type !== "text")
        throw new Error("missing MCP small source result");
      const smallSource = JSON.parse(smallSourceText.text);
      expect(smallSource.downloads.html.content).toBe(PUBLISHED_HTML);
      expect(smallSource.downloads.html.url).toStartWith("https://storage.example.test/");

      const rollbackResult = await mcp.callTool({
        name: "artifacts_rollback",
        arguments: {
          artifactId: created.artifact.id,
          versionId: created.version.id,
          expectedCurrentVersionId: published.version.id,
          reason: "Exact attempt rollback",
          idempotencyKey: "agent-rollback-map",
        },
      });
      const rollbackText = rollbackResult.content.find((item) => item.type === "text");
      if (!rollbackText || rollbackText.type !== "text")
        throw new Error("missing MCP rollback result");
      const rolledBack = WorkspaceArtifactMutationResponse.parse(JSON.parse(rollbackText.text));
      expect(rolledBack.event.sourceAttemptId).toBe(attempt.attemptId);
      expect(rolledBack.event.sourceExecutionGeneration).toBe(attempt.executionGeneration);

      const archiveResult = await mcp.callTool({
        name: "artifacts_archive",
        arguments: {
          artifactId: created.artifact.id,
          expectedCurrentVersionId: created.version.id,
          reason: "Exact attempt archive",
          idempotencyKey: "agent-archive-map",
        },
      });
      const archiveText = archiveResult.content.find((item) => item.type === "text");
      if (!archiveText || archiveText.type !== "text")
        throw new Error("missing MCP archive result");
      const archived = WorkspaceArtifactMutationResponse.parse(JSON.parse(archiveText.text));
      expect(archived.artifact.status).toBe("archived");
      expect(archived.event.sourceAttemptId).toBe(attempt.attemptId);

      const restoreResult = await mcp.callTool({
        name: "artifacts_restore",
        arguments: {
          artifactId: created.artifact.id,
          expectedCurrentVersionId: created.version.id,
          reason: "Exact attempt restore",
          idempotencyKey: "agent-restore-map",
        },
      });
      const restoreText = restoreResult.content.find((item) => item.type === "text");
      if (!restoreText || restoreText.type !== "text")
        throw new Error("missing MCP restore result");
      const restored = WorkspaceArtifactMutationResponse.parse(JSON.parse(restoreText.text));
      expect(restored.artifact.status).toBe("active");
      expect(restored.event.sourceExecutionGeneration).toBe(attempt.executionGeneration);
      // A later publisher must not erase the original session's association.
      const later = await seedAttempt(grant);
      await publishWorkspaceArtifactVersion(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        artifactId: created.artifact.id,
        viewer: { privateSubject: null },
        expectedCurrentVersionId: created.version.id,
        contentKey: `workspace-artifacts/${grant.workspaceId}/later.html`,
        contentSha256: "1".repeat(64),
        sizeBytes: 100,
        requestedTools: [],
        operationKey: crypto.randomUUID(),
        actorSubjectId: grant.subjectId,
        sourceSessionId: later.sessionId,
        sourceTurnId: later.turnId,
        sourceAttemptId: later.attemptId,
        sourceExecutionGeneration: later.executionGeneration,
        sourceToolName: "artifacts_publish",
        persistContent: async () => undefined,
        discardContent: async () => undefined,
      });
      for (const sessionId of [attempt.sessionId, later.sessionId]) {
        const listed = await request(
          grant,
          ["artifacts:read", "sessions:read"],
          `/v1/workspaces/${grant.workspaceId}/published-artifacts?sourceSessionId=${sessionId}&limit=1`,
        );
        const page = WorkspaceArtifactListResponse.parse(await listed.json());
        expect(page.artifacts.map((site) => site.id)).toEqual([created.artifact.id]);
        expect(page.truncated).toBe(false);
      }

      const replacement = await supersedeAttempt(attempt);
      const putsBeforeStaleAttempt = objectPutCount;
      const staleResult = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Stale attempt",
          html: "<!doctype html><main>Must not be stored</main>",
          idempotencyKey: "stale-attempt-create",
        },
      });
      expect(staleResult.isError).toBe(true);
      expect(objectPutCount).toBe(putsBeforeStaleAttempt);

      const replacementServer = buildOpenGeniMcpServer(
        {
          settings: testSettings(),
          db: client.db,
          objectStorage,
          bus: new MemoryEventBus(),
        } as ApiRouteDeps,
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["artifacts:read", "artifacts:publish"],
          principalKind: "agent_attempt",
          metadata: {
            sessionId: replacement.sessionId,
            turnId: replacement.turnId,
            attemptId: replacement.attemptId,
            executionGeneration: replacement.executionGeneration,
            firstPartyMcpTools: ["artifacts_create"],
          },
        },
      );
      const [replacementClientTransport, replacementServerTransport] =
        InMemoryTransport.createLinkedPair();
      const replacementMcp = new Client({ name: "workspace-artifact-replacement", version: "1" });
      await replacementServer.connect(replacementServerTransport);
      await replacementMcp.connect(replacementClientTransport);
      try {
        const replayAfterReplacement = await replacementMcp.callTool({
          name: "artifacts_create",
          arguments: {
            title: "Agent-created map",
            uploadId: upload.uploadId,
            idempotencyKey: "agent-create-map",
          },
        });
        const replayAfterReplacementText = replayAfterReplacement.content.find(
          (item) => item.type === "text",
        );
        if (!replayAfterReplacementText || replayAfterReplacementText.type !== "text") {
          throw new Error("missing replacement replay result");
        }
        const replacementReplay = WorkspaceArtifactMutationResponse.parse(
          JSON.parse(replayAfterReplacementText.text),
        );
        expect(replacementReplay.replayed).toBe(true);
        expect(replacementReplay.artifact.id).toBe(created.artifact.id);
        expect(objectPutCount).toBe(putsBeforeStaleAttempt);
      } finally {
        await Promise.all([replacementMcp.close(), replacementServer.close()]);
      }
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("an agent's app on its own account route also declares that connector, and a retry replays", async () => {
    // An agent sees only its own account routes; the turn's frozen binding
    // names the connector behind the route (a workspace account here; a
    // personal one pairs the same way once its sender delegation is frozen).
    const connection = await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      providerDomain: "crm.example",
      kind: "oauth2",
      credentialEncrypted: "unused-test-credential",
      metadata: {},
    });
    const connectionId = connection.id;
    const route = `account-${crypto.randomUUID().replaceAll("-", "")}`;
    const connectionRef = {
      providerDomain: "crm.example",
      kind: "oauth2" as const,
      subjectScope: "workspace" as const,
      connectionId,
    };
    const attempt = await seedAttempt(grant, {
      permissions: ["artifacts:publish"],
      tools: ["artifacts_create"],
      mcpAccountBindings: [
        {
          serverId: route,
          canonicalServerId: "crm",
          connectionId,
          originWorkspaceId: grant.workspaceId,
          subjectScope: "workspace",
          ownerSubjectId: null,
          connectionAuthorityGeneration: 1, // a new connection's first generation
          accountLabel: "ada@example.com",
          providerDomain: "crm.example",
          kind: "oauth2",
          connectionRef,
        },
      ],
    });
    await persistArtifactAttemptCatalog(grant, attempt, [{ serverId: route, toolName: "query" }]);
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings(),
        db: client.db,
        objectStorage,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["artifacts:publish"],
        principalKind: "agent_attempt",
        metadata: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          firstPartyMcpTools: ["artifacts_create"],
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "workspace-artifact-paired-tools-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    const suffix = crypto.randomUUID();
    const create = async (requestedTools: Array<{ serverId: string; toolName: string }>) => {
      const result = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Paired app tools",
          html: "<!doctype html><main>CRM</main>",
          requestedTools,
          idempotencyKey: `paired-${suffix}-${requestedTools.map((tool) => tool.serverId).join("-")}`,
        },
      });
      const text = result.content.find((item) => item.type === "text");
      if (!text || text.type !== "text") throw new Error("missing create result");
      return { isError: result.isError === true, text: text.text };
    };
    try {
      const declared = [{ serverId: route, toolName: "query" }];
      const first = await create(declared);
      if (first.isError) throw new Error(first.text);
      const created = WorkspaceArtifactMutationResponse.parse(JSON.parse(first.text));
      expect(created.version.requestedTools).toEqual([
        { serverId: route, toolName: "query" },
        { serverId: "crm", toolName: "query" },
      ]);
      // A retry with the list as declared is the same publication.
      const retry = await create(declared);
      if (retry.isError) throw new Error(retry.text);
      const replayed = WorkspaceArtifactMutationResponse.parse(JSON.parse(retry.text));
      expect(replayed.replayed).toBe(true);
      expect(replayed.version.id).toBe(created.version.id);
      // Declaring the connector itself next to the publisher's own route is
      // the same declaration, stored once.
      const explicit = await create([
        { serverId: route, toolName: "query" },
        { serverId: "crm", toolName: "query" },
      ]);
      if (explicit.isError) throw new Error(explicit.text);
      expect(
        WorkspaceArtifactMutationResponse.parse(JSON.parse(explicit.text)).version.requestedTools,
      ).toEqual([
        { serverId: route, toolName: "query" },
        { serverId: "crm", toolName: "query" },
      ]);
      // A connector none of the attempt's routes belongs to is still refused.
      const foreign = await create([{ serverId: "billing", toolName: "query" }]);
      expect(foreign.isError).toBe(true);
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("prevents attempts from retaining app tools outside their immutable catalog", async () => {
    const attempt = await seedAttempt(grant, {
      permissions: ["artifacts:publish"],
      tools: ["artifacts_create", "artifacts_publish", "artifacts_rollback", "artifacts_restore"],
    });
    await persistArtifactAttemptCatalog(grant, attempt, [
      { serverId: "docs", toolName: "search" },
      { serverId: "inventory", toolName: "charge_card", approval: "human" },
      { serverId: "crm", toolName: "sync_contacts", approval: "policy" },
    ]);
    const server = buildOpenGeniMcpServer(
      {
        settings: testSettings(),
        db: client.db,
        objectStorage,
        bus: new MemoryEventBus(),
      } as ApiRouteDeps,
      {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        subjectId: "worker:first-party-mcp",
        permissions: ["artifacts:publish"],
        principalKind: "agent_attempt",
        metadata: {
          sessionId: attempt.sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          firstPartyMcpTools: [
            "artifacts_create",
            "artifacts_publish",
            "artifacts_rollback",
            "artifacts_restore",
          ],
        },
      },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: "workspace-artifact-tool-authority-test", version: "1" });
    await server.connect(serverTransport);
    await mcp.connect(clientTransport);
    const base = `/v1/workspaces/${grant.workspaceId}/published-artifacts`;
    const suffix = crypto.randomUUID();
    const seedStoredArtifact = async (
      title: string,
      requestedTools: Array<{ serverId: string; toolName: string }>,
      operationKey: string,
    ) => {
      const artifactId = crypto.randomUUID();
      return await createWorkspaceArtifact(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        artifactId,
        slug: `${normalizeWorkspaceArtifactSlug(title)}-${artifactId.slice(0, 8)}`,
        title,
        description: null,
        visibility: "workspace_shared",
        ownerSubjectId: null,
        contentKey: `workspace-artifacts/${grant.workspaceId}/${artifactId}/index.html`,
        contentSha256: "d".repeat(64),
        sizeBytes: 64,
        sourceKey: null,
        sourceSha256: null,
        sourceSizeBytes: null,
        requestedTools,
        operationKey,
        actorSubjectId: grant.subjectId,
        sourceSessionId: null,
        sourceTurnId: null,
        sourceAttemptId: null,
        sourceExecutionGeneration: null,
        sourceToolName: null,
        persistContent: async () => undefined,
        discardContent: async () => undefined,
      });
    };
    try {
      const putsBeforeDeniedCreate = objectPutCount;
      const deniedCreate = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Unauthorized app tool",
          html: "<!doctype html><main>Denied</main>",
          requestedTools: [{ serverId: "inventory", toolName: "delete_item" }],
          idempotencyKey: `denied-create-${suffix}`,
        },
      });
      expect(deniedCreate.isError).toBe(true);
      expect(objectPutCount).toBe(putsBeforeDeniedCreate);

      const humanClassCreate = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Human-classified tool allowlist",
          html: "<!doctype html><main>Allowed</main>",
          requestedTools: [{ serverId: "inventory", toolName: "charge_card" }],
          idempotencyKey: `human-class-create-${suffix}`,
        },
      });
      expect(humanClassCreate.isError).not.toBe(true);

      const policyClassCreate = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Policy-classified tool allowlist",
          html: "<!doctype html><main>Allowed</main>",
          requestedTools: [{ serverId: "crm", toolName: "sync_contacts" }],
          idempotencyKey: `policy-class-create-${suffix}`,
        },
      });
      expect(policyClassCreate.isError).not.toBe(true);

      const allowedCreate = await mcp.callTool({
        name: "artifacts_create",
        arguments: {
          title: "Authorized app tool",
          html: "<!doctype html><main>Allowed</main>",
          requestedTools: [{ serverId: "docs", toolName: "search" }],
          idempotencyKey: `allowed-create-${suffix}`,
        },
      });
      const allowedCreateText = allowedCreate.content.find((item) => item.type === "text");
      if (!allowedCreateText || allowedCreateText.type !== "text") {
        throw new Error("missing allowed create result");
      }
      if (allowedCreate.isError) throw new Error(allowedCreateText.text);
      const allowed = WorkspaceArtifactMutationResponse.parse(JSON.parse(allowedCreateText.text));
      expect(allowed.version.requestedTools).toEqual([{ serverId: "docs", toolName: "search" }]);

      const putsBeforeDeniedPublish = objectPutCount;
      const deniedPublish = await mcp.callTool({
        name: "artifacts_publish",
        arguments: {
          artifactId: allowed.artifact.id,
          expectedCurrentVersionId: allowed.version.id,
          html: "<!doctype html><main>Denied publish</main>",
          requestedTools: [{ serverId: "inventory", toolName: "delete_item" }],
          idempotencyKey: `denied-publish-${suffix}`,
        },
      });
      expect(deniedPublish.isError).toBe(true);
      expect(objectPutCount).toBe(putsBeforeDeniedPublish);

      const rollbackSeed = await seedStoredArtifact(
        "Rollback authority seed",
        [{ serverId: "inventory", toolName: "delete_item" }],
        `rollback-seed-${suffix}`,
      );
      const putsBeforeInheritedPublish = objectPutCount;
      const deniedInheritedPublish = await mcp.callTool({
        name: "artifacts_publish",
        arguments: {
          artifactId: rollbackSeed.artifact.id,
          expectedCurrentVersionId: rollbackSeed.version.id,
          html: "<!doctype html><main>Inherited unsafe authority</main>",
          idempotencyKey: `denied-inherited-publish-${suffix}`,
        },
      });
      expect(deniedInheritedPublish.isError).toBe(true);
      expect(objectPutCount).toBe(putsBeforeInheritedPublish);
      const rollbackCurrentResponse = await requestAsCanonicalLocalHuman(
        `${base}/${rollbackSeed.artifact.id}/versions`,
        {
          method: "POST",
          body: JSON.stringify({
            html: "<!doctype html><main>Safe current version</main>",
            expectedCurrentVersionId: rollbackSeed.version.id,
            requestedTools: [{ serverId: "docs", toolName: "search_documents" }],
            idempotencyKey: `rollback-current-${suffix}`,
          }),
        },
      );
      expect(rollbackCurrentResponse.status).toBe(200);
      const rollbackCurrent = WorkspaceArtifactMutationResponse.parse(
        await rollbackCurrentResponse.json(),
      );
      const deniedRollback = await mcp.callTool({
        name: "artifacts_rollback",
        arguments: {
          artifactId: rollbackSeed.artifact.id,
          versionId: rollbackSeed.version.id,
          expectedCurrentVersionId: rollbackCurrent.version.id,
          reason: "Attempt to reactivate unauthorized tools",
          idempotencyKey: `denied-rollback-${suffix}`,
        },
      });
      expect(deniedRollback.isError).toBe(true);
      const rollbackDetail = WorkspaceArtifactDetailResponse.parse(
        await (
          await request(grant, ["artifacts:read"], `${base}/${rollbackSeed.artifact.id}`)
        ).json(),
      );
      expect(rollbackDetail.artifact.currentVersion?.id).toBe(rollbackCurrent.version.id);

      const restoreSeed = await seedStoredArtifact(
        "Restore authority seed",
        [{ serverId: "inventory", toolName: "delete_item" }],
        `restore-seed-${suffix}`,
      );
      const archiveResponse = await request(
        grant,
        ["artifacts:publish"],
        `${base}/${restoreSeed.artifact.id}/status`,
        {
          method: "PATCH",
          body: JSON.stringify({
            status: "archived",
            expectedCurrentVersionId: restoreSeed.version.id,
            reason: "Prepare unauthorized restore",
            idempotencyKey: `restore-archive-${suffix}`,
          }),
        },
      );
      expect(archiveResponse.status).toBe(200);
      const deniedRestore = await mcp.callTool({
        name: "artifacts_restore",
        arguments: {
          artifactId: restoreSeed.artifact.id,
          expectedCurrentVersionId: restoreSeed.version.id,
          reason: "Attempt to restore unauthorized tools",
          idempotencyKey: `denied-restore-${suffix}`,
        },
      });
      expect(deniedRestore.isError).toBe(true);
      const restoreDetail = WorkspaceArtifactDetailResponse.parse(
        await (
          await request(grant, ["artifacts:read"], `${base}/${restoreSeed.artifact.id}`)
        ).json(),
      );
      expect(restoreDetail.artifact.status).toBe("archived");
    } finally {
      await Promise.all([mcp.close(), server.close()]);
    }
  }, 60_000);

  test("rejects signed attempt claims that lack durable tool or permission authority", async () => {
    const cases: Array<{
      name: string;
      permissions: Permission[] | null;
      tools: FirstPartyMcpToolName[];
      generationDelta?: number;
      wrongTurn?: boolean;
    }> = [
      { name: "empty permissions", permissions: [], tools: ["artifacts_create"] },
      {
        name: "narrow permissions",
        permissions: ["artifacts:read"],
        tools: ["artifacts_create"],
      },
      { name: "empty tools", permissions: ["artifacts:publish"], tools: [] },
      {
        name: "replacement generation",
        permissions: ["artifacts:publish"],
        tools: ["artifacts_create"],
        generationDelta: 1,
      },
      {
        name: "session turn association mismatch",
        permissions: ["artifacts:publish"],
        tools: ["artifacts_create"],
        wrongTurn: true,
      },
    ];
    for (const fixture of cases) {
      const attempt = await seedAttempt(grant, {
        permissions: fixture.permissions,
        tools: fixture.tools,
      });
      const server = buildOpenGeniMcpServer(
        {
          settings: testSettings(),
          db: client.db,
          objectStorage,
          bus: new MemoryEventBus(),
        } as ApiRouteDeps,
        {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: ["artifacts:publish"],
          principalKind: "agent_attempt",
          metadata: {
            sessionId: attempt.sessionId,
            turnId: fixture.wrongTurn ? crypto.randomUUID() : attempt.turnId,
            attemptId: attempt.attemptId,
            executionGeneration: attempt.executionGeneration + (fixture.generationDelta ?? 0),
            firstPartyMcpTools: ["artifacts_create"],
          },
        },
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: `workspace-artifact-${fixture.name}`, version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      const putsBefore = objectPutCount;
      try {
        const result = await mcp.callTool({
          name: "artifacts_create",
          arguments: {
            title: fixture.name,
            html: "<!doctype html><main>Must not persist</main>",
            idempotencyKey: `denied-${fixture.name}`,
          },
        });
        expect(result.isError).toBe(true);
        expect(objectPutCount).toBe(putsBefore);
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    }
  }, 60_000);
});

type Attempt = {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

async function seedAttempt(
  targetGrant: Grant,
  options: {
    permissions?: Permission[] | null;
    tools?: FirstPartyMcpToolName[];
    /** The turn's accepted MCP account bindings, frozen when it is accepted. */
    mcpAccountBindings?: unknown[];
  } = {},
): Promise<Attempt> {
  const session = await createSession(client.db, {
    accountId: targetGrant.accountId,
    workspaceId: targetGrant.workspaceId,
    initialMessage: "Artifact attempt test",
    resources: [],
    tools: [],
    metadata: {},
    model: "gpt-5.6-sol",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(options.permissions === undefined ? {} : { firstPartyMcpPermissions: options.permissions }),
    ...(options.tools === undefined ? {} : { firstPartyMcpTools: options.tools }),
  });
  const executionGeneration = 3;
  // The binding fence reads each bound connection in the turn's own scope.
  const [turn] = await shared.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${targetGrant.accountId}, true),
      set_config('opengeni.workspace_id', ${targetGrant.workspaceId}, true)`;
    return await tx<{ id: string }[]>`
    INSERT INTO session_turns (
      account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
      status, position, prompt, model, reasoning_effort, sandbox_backend,
      execution_generation, initiator_kind, initiator_subject_id, initiator_context,
      mcp_account_bindings
    ) VALUES (
      ${targetGrant.accountId}, ${targetGrant.workspaceId}, ${session.id}, gen_random_uuid(),
      ${`artifact-wf-${crypto.randomUUID()}`}, 'running', 0, 'Publish artifact',
      'gpt-5.6-sol', 'medium', 'none', ${executionGeneration}, 'subject',
      ${targetGrant.subjectId}, '{"accepted":true}'::jsonb,
      ${options.mcpAccountBindings ? tx.json(options.mcpAccountBindings as never) : null}::jsonb
    ) RETURNING id`;
  });
  const attemptId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`
      UPDATE sessions SET active_turn_id = ${turn!.id} WHERE id = ${session.id}`;
    await tx`
      UPDATE session_turns SET active_attempt_id = ${attemptId} WHERE id = ${turn!.id}`;
    await tx`
      INSERT INTO session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies
      ) VALUES (
        ${attemptId}, ${targetGrant.accountId}, ${targetGrant.workspaceId}, ${session.id},
        ${turn!.id}, ${executionGeneration}, 'running', 'artifact-wf', ${`run-${attemptId}`},
        ${`activity-${attemptId}`}, 0, '{}'::jsonb
      )`;
  });
  return { sessionId: session.id, turnId: turn!.id, attemptId, executionGeneration };
}

async function persistArtifactAttemptCatalog(
  targetGrant: Grant,
  attempt: Attempt,
  identities: Array<{
    serverId: string;
    toolName: string;
    approval?: "none" | "human" | "policy";
  }>,
): Promise<void> {
  const unsigned: Omit<AttemptToolCatalog, "digest"> = {
    version: 1,
    accountId: targetGrant.accountId,
    workspaceId: targetGrant.workspaceId,
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    executionGeneration: attempt.executionGeneration,
    generation: 1,
    createdAt: new Date().toISOString(),
    entries: identities.map(({ approval = "none", ...identity }) => ({
      identity,
      modelName: `${identity.serverId}__${identity.toolName}`,
      codemodePath: [identity.serverId.replace(/[^A-Za-z0-9_$]/gu, "_"), identity.toolName],
      inputSchema: { type: "object" },
      source: identity.serverId === "docs" ? "docs" : "mcp",
      approval,
    })),
  };
  await persistAttemptToolCatalog(client.db, {
    ...unsigned,
    digest: digestAttemptToolCatalog(unsigned),
  });
}

async function supersedeAttempt(attempt: Attempt): Promise<Attempt> {
  const replacementId = crypto.randomUUID();
  const replacementGeneration = attempt.executionGeneration + 1;
  await shared.admin.begin(async (tx) => {
    await tx`
      UPDATE session_turn_attempts
      SET state = 'closed', outcome = 'superseded', closed_at = now(), updated_at = now()
      WHERE id = ${attempt.attemptId}`;
    await tx`
      UPDATE session_turns
      SET execution_generation = ${replacementGeneration}, active_attempt_id = ${replacementId}
      WHERE id = ${attempt.turnId}`;
    await tx`
      INSERT INTO session_turn_attempts (
        id, account_id, workspace_id, session_id, turn_id, execution_generation,
        state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
        verified_control_revision, mcp_approval_policies
      )
      SELECT
        ${replacementId}, account_id, workspace_id, session_id, turn_id,
        ${replacementGeneration}, 'running', temporal_workflow_id,
        ${`replacement-run-${replacementId}`}, ${`replacement-activity-${replacementId}`},
        verified_control_revision, mcp_approval_policies
      FROM session_turn_attempts WHERE id = ${attempt.attemptId}`;
  });
  return {
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: replacementId,
    executionGeneration: replacementGeneration,
  };
}
