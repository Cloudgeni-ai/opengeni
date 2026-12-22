import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  browserDeadlineCheckpoint,
  createDb,
  createSession,
  getBrowserPrivateCheckpointAuthority,
  listRetainedBrowserDownloads,
  migrate,
  reapStaleLeaseHoldersGlobal,
} from "@opengeni/db";
import { BROWSER_PROFILE_ARTIFACT_FORMAT } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  BrowserControlRequestError,
  type BrowserControlClient,
  type CapturePlacementBrowserStateInput,
  type PlacementBrowserStateCaptureReceipt,
} from "@opengeni/runtime";
import type { RetainedDownloadSource } from "@opengeni/core";
import type { ObjectStorage } from "@opengeni/storage";
import { seedBrowserDeadlineCheckpoint } from "../../../test/fixtures/browser-deadline-checkpoint";
import {
  createBrowserDeadlineCheckpointActivities,
  downloadRetentionDeadline,
} from "../src/activities/browser-deadline-checkpoint";
import type { ControlActivityServices } from "../src/activities/types";

let owned: OwnerMigratedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const database = await acquireOwnerMigratedTestDatabase("browser-deadline-worker");
  if (!database) throw new Error("real database required for browser checkpoint recovery");
  owned = database;
  await migrate(owned.ownerUrl);
  client = createDb(owned.ownerUrl, { max: 3 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await owned?.release();
}, 120_000);

function receipt(input: CapturePlacementBrowserStateInput): PlacementBrowserStateCaptureReceipt {
  return {
    browserSessionId: input.browserSessionId,
    controllerGeneration: input.controllerGeneration,
    operationId: input.operationId,
    objectKey: input.objectKey,
    format: BROWSER_PROFILE_ARTIFACT_FORMAT,
    artifactDigest: "a".repeat(64),
    contentDigest: "b".repeat(64),
    sizeBytes: 4096,
    fileCount: 1,
    profileBytes: 2048,
    manifest: {
      schemaVersion: 1,
      browserSessionId: input.browserSessionId,
      controllerGeneration: input.controllerGeneration,
      capturedAt: new Date().toISOString(),
      engine: "chromium",
      engineVersion: "151.0.7922.108",
      driverId: "opengeni.cdp.v1",
      driverSchemaVersion: 1,
      profileCrypto: "chromium_basic",
      platform: "linux",
      architecture: "x64",
      tabs: [{ url: "https://example.test/", selected: true }],
    },
  };
}

function activities(
  controller: Pick<BrowserControlClient, "captureState" | "endSession"> & {
    downloads?: (tokens: { controlToken: string; viewToken: string }) => RetainedDownloadSource;
  },
  objects: Map<string, { size: number; sha256: string }> = new Map(),
) {
  const settings = testSettings({
    sandboxOwnershipEnabled: true,
    environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  });
  const storage = {
    bucket: "test-files",
    maxSinglePutSizeBytes: 5 * 1024 ** 3,
    createPutUrl: async ({ key }: { key: string }) => ({
      url: `https://storage.example.test/${key}`,
      requiredHeaders: {},
      expiresAt: new Date(Date.now() + 60_000),
    }),
    fileExists: async (file: { objectKey: string }) => objects.has(file.objectKey),
    headFile: async (file: { objectKey: string }) => {
      const object = objects.get(file.objectKey)!;
      return {
        ContentLength: object.size,
        ContentType: "application/octet-stream",
        Metadata: { sha256: object.sha256 },
      };
    },
  } as unknown as ObjectStorage;
  return createBrowserDeadlineCheckpointActivities(
    async () => ({ settings, db: client.db, objectStorage: storage }) as ControlActivityServices,
    async ({ target, lease }) => {
      expect(lease.instanceId).toBe(target.instanceId);
      expect(lease.leaseEpoch).toBe(target.leaseEpoch);
      return controller;
    },
  );
}

test("cleanup failure reuses the committed encrypted artifact without capturing twice", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  let captures = 0;
  let cleanups = 0;
  let key: Uint8Array | undefined;
  const worker = activities({
    captureState: async (input) => {
      captures++;
      key = input.dataKey;
      expect(input.afterCapture).toBe("stop");
      expect(key.byteLength).toBe(32);
      expect(key.some((byte) => byte !== 0)).toBe(true);
      return receipt(input);
    },
    endSession: async () => {
      cleanups++;
      if (cleanups === 1) throw new Error("synthetic cleanup transport failure");
    },
  });
  await expect(worker.checkpointBrowserBeforeDeadline(target)).rejects.toThrow("synthetic cleanup");
  expect(key?.every((byte) => byte === 0)).toBe(true);
  expect((await browserDeadlineCheckpoint(client.db, target))?.state).toBe("completed");
  const saved = await getBrowserPrivateCheckpointAuthority(client.db, target);
  expect(saved).not.toBeNull();
  expect(await worker.checkpointBrowserBeforeDeadline(target)).toEqual({ status: "suspended" });
  expect(captures).toBe(1);
  expect(cleanups).toBe(2);
  expect(await getBrowserPrivateCheckpointAuthority(client.db, target)).toEqual(saved);
  const [state] =
    await owned.admin`select lifecycle, controller_id from browser_sessions where id = ${target.browserSessionId}`;
  expect(state).toEqual({ lifecycle: "suspended", controller_id: null });
  const [holders] =
    await owned.admin`select count(*)::int as count from sandbox_lease_holders where lease_id = ${target.leaseId}`;
  expect(holders?.count).toBe(0);
});

test("transport retry retains one capture operation and encryption authority", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  const operations: Array<{ id: string; key: string; dataKey: string }> = [];
  const worker = activities({
    captureState: async (input) => {
      operations.push({
        id: input.operationId,
        key: input.objectKey,
        dataKey: Buffer.from(input.dataKey).toString("hex"),
      });
      if (operations.length === 1) throw new Error("synthetic capture transport failure");
      return receipt(input);
    },
    endSession: async () => undefined,
  });
  await expect(worker.checkpointBrowserBeforeDeadline(target)).rejects.toThrow("synthetic capture");
  expect(await worker.checkpointBrowserBeforeDeadline(target)).toEqual({ status: "suspended" });
  expect(operations).toHaveLength(2);
  expect(operations[1]).toEqual(operations[0]);
});

test("unknown controller outcome is terminal and cannot recapture on activity retry", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  let captures = 0;
  let cleanups = 0;
  const worker = activities({
    captureState: async () => {
      captures++;
      throw new BrowserControlRequestError(409, {
        code: "outcome_unknown",
        message: "synthetic unknown capture",
        retryable: false,
      });
    },
    endSession: async () => {
      cleanups++;
    },
  });
  await expect(worker.checkpointBrowserBeforeDeadline(target)).rejects.toThrow("synthetic unknown");
  expect(await worker.checkpointBrowserBeforeDeadline(target)).toEqual({ status: "skipped" });
  expect(captures).toBe(1);
  expect(cleanups).toBe(0);
  expect(await getBrowserPrivateCheckpointAuthority(client.db, target)).toBeNull();
});

test("lease replacement during capture cannot publish or remove the only source profile", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  let cleanups = 0;
  const worker = activities({
    captureState: async (input) => {
      await owned.admin`update sandbox_leases set lease_epoch = 2 where id = ${target.leaseId}`;
      return receipt(input);
    },
    endSession: async () => {
      cleanups++;
    },
  });
  await expect(worker.checkpointBrowserBeforeDeadline(target)).rejects.toThrow("authority changed");
  expect(await getBrowserPrivateCheckpointAuthority(client.db, target)).toBeNull();
  expect(cleanups).toBe(0);
});

async function seedDownloadRetention(
  target: Awaited<ReturnType<typeof seedBrowserDeadlineCheckpoint>>,
) {
  // Every real browser was created by a session; retention reads that record.
  const source = await createSession(client.db, {
    accountId: target.accountId,
    workspaceId: target.workspaceId,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await owned.admin`insert into browser_session_associations (
    account_id, workspace_id, browser_session_id, session_id, relationship, actor_subject_id
  ) values (${target.accountId}, ${target.workspaceId}, ${target.browserSessionId},
    ${source.id}, 'created', 'fixture-human')`;
  const objects = new Map<string, { size: number; sha256: string }>();
  const order: string[] = [];
  const exports: { operationId: string }[] = [];
  const download = {
    id: crypto.randomUUID(),
    browserSessionId: target.browserSessionId,
    controllerGeneration: target.controllerGeneration,
    targetId: "target-1",
    filename: "report.pdf",
    status: "completed" as const,
    receivedBytes: 42,
    totalBytes: 42,
    sha256: "c".repeat(64),
    version: 2,
    startedAt: "2026-10-17T10:00:00.000Z",
    settledAt: "2026-10-17T10:00:01.000Z",
    failureCode: null,
  };
  const worker = (exportFails = false, exportGate?: Promise<void>) =>
    activities(
      {
        captureState: async (input) => {
          order.push(`capture:${input.afterCapture}`);
          return receipt(input);
        },
        endSession: async () => {
          order.push("end");
        },
        downloads: (tokens) => {
          expect(tokens.controlToken.length).toBeGreaterThan(0);
          return {
            listDownloads: async () => ({
              browserSessionId: target.browserSessionId,
              controllerGeneration: target.controllerGeneration,
              downloads: [download, { ...download, id: crypto.randomUUID(), status: "failed" }],
            }),
            exportDownload: async (downloadId, request, options) => {
              expect(downloadId).toBe(download.id);
              expect(options?.deadlineAt).toBeNumber();
              order.push("export");
              exports.push({ operationId: request.operationId });
              if (exportFails) throw new Error("synthetic export transport failure");
              if (exportGate) await exportGate;
              const key = new URL(request.upload.url).pathname.slice(1);
              objects.set(key, { size: download.receivedBytes, sha256: download.sha256 });
              return { sizeBytes: download.receivedBytes, sha256: download.sha256 };
            },
          };
        },
      },
      objects,
    );
  return { download, order, exports, worker };
}

test("a completed download is kept as a workspace file after the state is saved, before the browser stops", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  const { download, order, worker } = await seedDownloadRetention(target);
  expect(await worker().checkpointBrowserBeforeDeadline(target)).toEqual({ status: "suspended" });
  // The mandatory save comes first and leaves the browser running; the
  // download is kept from it, and only then the browser stops.
  expect(order).toEqual(["capture:restart", "export", "end"]);
  const kept = await listRetainedBrowserDownloads(client.db, target);
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({ download: { id: download.id }, safeFilename: "report.pdf" });
});

test("a failed export is reported and never blocks the stop", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  const { order, worker } = await seedDownloadRetention(target);
  expect(await worker(true).checkpointBrowserBeforeDeadline(target)).toEqual({
    status: "suspended",
  });
  expect(order).toEqual(["capture:restart", "export", "end"]);
  expect(await listRetainedBrowserDownloads(client.db, target)).toHaveLength(0);
});

test("an activity retry during a long export joins the same export operation", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  const { download, order, exports, worker } = await seedDownloadRetention(target);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The first attempt saves the state, then its export outlives it (as when
  // the activity times out); the retry finds the save done and keeps the
  // download under the same operation, which the controller joins.
  const first = worker(false, gate).checkpointBrowserBeforeDeadline(target);
  while (exports.length === 0) await Bun.sleep(10);
  const retry = worker(false, gate).checkpointBrowserBeforeDeadline(target);
  while (exports.length < 2) await Bun.sleep(10);
  release();
  // One attempt finishes the stop; the other finds its cleanup already done.
  const results = await Promise.allSettled([first, retry]);
  expect(results).toContainEqual({ status: "fulfilled", value: { status: "suspended" } });
  expect(exports[1]!.operationId).toBe(exports[0]!.operationId);
  expect(order.filter((step) => step.startsWith("capture"))).toEqual(["capture:restart"]);
  const kept = await listRetainedBrowserDownloads(client.db, target);
  expect(kept.map((entry) => entry.download.id)).toEqual([download.id]);
});

test("downloads that cannot be kept before the provider deadline fail and never delay the save", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  // Two minutes left: less than the time kept for stopping the browser.
  await owned.admin`update sandbox_leases
    set provider_deadline_at = now() + interval '2 minutes' where id = ${target.leaseId}`;
  const { order, worker } = await seedDownloadRetention(target);
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args);
  try {
    expect(await worker().checkpointBrowserBeforeDeadline(target)).toEqual({
      status: "suspended",
    });
  } finally {
    console.warn = warn;
  }
  expect(order).toEqual(["capture:restart", "end"]);
  expect(await listRetainedBrowserDownloads(client.db, target)).toHaveLength(0);
  expect(warnings).toContainEqual([
    "browser.download_retention_failed",
    expect.objectContaining({
      error: "the browser had to stop before this download could be kept",
    }),
  ]);
});

test("the retention deadline leaves time to stop before the activity and provider limits", () => {
  const started = Date.parse("2026-12-20T00:00:00.000Z");
  expect(downloadRetentionDeadline({ activityStartedAt: started, providerDeadlineAt: null })).toBe(
    started + 22 * 60_000,
  );
  expect(
    downloadRetentionDeadline({
      activityStartedAt: started,
      providerDeadlineAt: new Date(started + 10 * 60_000),
    }),
  ).toBe(started + 7 * 60_000);
});

async function browserAndHolders(
  target: Awaited<ReturnType<typeof seedBrowserDeadlineCheckpoint>>,
) {
  const [browser] = await owned.admin<
    { lifecycle: string; failure_code: string | null; controller_id: string | null }[]
  >`select lifecycle, failure_code, controller_id from browser_sessions where id = ${target.browserSessionId}`;
  const [holders] = await owned.admin<{ count: number }[]>`
    select count(*)::int as count from sandbox_lease_holders where lease_id = ${target.leaseId}`;
  return { browser, holders: holders!.count };
}

async function reapBeforeDeadline() {
  // The deadline is still an hour away: only a terminal browser loses its holder.
  await reapStaleLeaseHoldersGlobal(client.db, {
    viewerHolderTtlMs: 60_000,
    interactionHolderTtlMs: 60_000,
    idleGraceMs: 60_000,
  });
}

test("a controller that no longer has the browser ends it as lost and frees the box before the deadline", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  let captures = 0;
  let cleanups = 0;
  const worker = activities({
    captureState: async () => {
      captures++;
      // What a controller that restarted or dropped the browser answers.
      throw new BrowserControlRequestError(404, {
        code: "resource_not_found",
        message: "browser session is not active",
        retryable: false,
      });
    },
    endSession: async () => {
      cleanups++;
    },
  });
  expect(await worker.checkpointBrowserBeforeDeadline(target)).toEqual({ status: "lost" });
  expect(captures).toBe(1);
  expect(cleanups).toBe(0);
  expect((await browserAndHolders(target)).browser).toEqual({
    lifecycle: "lost",
    failure_code: "controller_resource_missing",
    controller_id: null,
  });
  // Before, the browser went back to active and its holder pinned the box
  // (blocking the mandatory deadline save) until the provider deadline passed.
  await reapBeforeDeadline();
  expect((await browserAndHolders(target)).holders).toBe(0);
  // An activity retry neither captures again nor revives the browser.
  expect(await worker.checkpointBrowserBeforeDeadline(target)).toEqual({ status: "skipped" });
  expect(captures).toBe(1);
});

test("a definite controller failure that is not a missing browser keeps the browser and its holder", async () => {
  const target = await seedBrowserDeadlineCheckpoint(owned);
  const worker = activities({
    captureState: async () => {
      throw new BrowserControlRequestError(404, {
        code: "resource_not_found",
        message: "browser tab not found",
        retryable: false,
      });
    },
    endSession: async () => undefined,
  });
  await expect(worker.checkpointBrowserBeforeDeadline(target)).rejects.toThrow("tab not found");
  await reapBeforeDeadline();
  const state = await browserAndHolders(target);
  expect(state.browser?.lifecycle).toBe("active");
  expect(state.holders).toBe(1);
});
