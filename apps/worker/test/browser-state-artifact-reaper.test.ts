import { describe, expect, mock, test } from "bun:test";
import type {
  BrowserStateArtifactCleanupClaim,
  BrowserStateUploadCleanupClaim,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import { createBrowserStateArtifactMaintenanceActivities } from "../src/activities/browser-state-artifact-reaper";
import type { ActivityServices } from "../src/activities/types";

const first: BrowserStateArtifactCleanupClaim = {
  claimId: "11111111-1111-4111-8111-111111111111",
  artifactId: "22222222-2222-4222-8222-222222222222",
  accountId: "33333333-3333-4333-8333-333333333333",
  workspaceId: "44444444-4444-4444-8444-444444444444",
  objectKey: "workspaces/44444444-4444-4444-8444-444444444444/browser-state/checkpoints/a.ogbp",
};

const second: BrowserStateArtifactCleanupClaim = {
  ...first,
  claimId: "55555555-5555-4555-8555-555555555555",
  artifactId: "66666666-6666-4666-8666-666666666666",
  objectKey: "workspaces/44444444-4444-4444-8444-444444444444/browser-state/checkpoints/b.ogbp",
};

const upload: BrowserStateUploadCleanupClaim = {
  claimId: "77777777-7777-4777-8777-777777777777",
  uploadId: "88888888-8888-4888-8888-888888888888",
  accountId: first.accountId,
  workspaceId: first.workspaceId,
  objectKey: "workspaces/44444444-4444-4444-8444-444444444444/browser-state/uploads/c.ogbp",
};

function services(
  warn = mock(() => undefined),
  input: { settings?: Record<string, unknown>; objectStorage?: null } = {},
): () => Promise<ActivityServices> {
  return async () =>
    ({
      db: {} as never,
      objectStorage: input.objectStorage === null ? null : ({} as ObjectStorage),
      settings: input.settings ?? { browserCleanupEnabled: false },
      observability: { info: mock(() => undefined), warn } as never,
    }) as ActivityServices;
}

describe("browser state artifact maintenance", () => {
  test("deletes and settles every exact durable claim", async () => {
    const deleted: string[] = [];
    const completed: BrowserStateArtifactCleanupClaim[] = [];
    const activity = createBrowserStateArtifactMaintenanceActivities(services(), {
      claimTimeoutMs: 123,
      batchSize: 2,
      claimArtifacts: async (_db, input) => {
        expect(input).toEqual({ claimTimeoutMs: 123, limit: 2 });
        return [first, second];
      },
      claimUploads: async () => [upload],
      deleteObject: async (_storage, key) => {
        deleted.push(key);
      },
      completeArtifact: async (_db, claim) => {
        completed.push(claim);
        return true;
      },
      completeUpload: async (_db, claim) => {
        expect(claim).toEqual(upload);
        return true;
      },
    });

    expect(await activity.maintainBrowserStateArtifacts()).toEqual({
      claimed: 3,
      deleted: 3,
      retryable: 0,
    });
    expect(deleted).toEqual([first.objectKey, second.objectKey, upload.objectKey]);
    expect(completed).toEqual([first, second]);
  });

  test("isolates failures, redacts provider details, and leaves claims reclaimable", async () => {
    const warn = mock(() => undefined);
    const complete = mock(async () => true);
    const activity = createBrowserStateArtifactMaintenanceActivities(services(warn), {
      claimArtifacts: async () => [first, second],
      claimUploads: async () => [],
      deleteObject: async (_storage, key) => {
        if (key === first.objectKey) {
          throw Object.assign(new Error(`private ${key}`), {
            code: "provider-private-value",
          });
        }
      },
      completeArtifact: complete,
      completeUpload: async () => true,
    });

    expect(await activity.maintainBrowserStateArtifacts()).toEqual({
      claimed: 2,
      deleted: 1,
      retryable: 1,
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(expect.anything(), second);
    const attributes = warn.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(attributes).toEqual({
      workspaceId: first.workspaceId,
      artifactId: first.artifactId,
      errorCategory: "unknown",
    });
    expect(JSON.stringify(attributes)).not.toContain(first.objectKey);
  });

  test("treats lost DB settlement as retryable after provider deletion", async () => {
    const warn = mock(() => undefined);
    const activity = createBrowserStateArtifactMaintenanceActivities(services(warn), {
      claimArtifacts: async () => [first],
      claimUploads: async () => [],
      deleteObject: async () => undefined,
      completeArtifact: async () => false,
      completeUpload: async () => true,
    });
    expect(await activity.maintainBrowserStateArtifacts()).toEqual({
      claimed: 1,
      deleted: 0,
      retryable: 1,
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("unused browser cleanup", () => {
  const browser = (id: string) => ({
    accountId: first.accountId,
    workspaceId: first.workspaceId,
    browserSessionId: id,
  });
  const on = { settings: { browserCleanupEnabled: true, browserCleanupIdleDays: 30 } };
  const idleSeconds = 30 * 24 * 60 * 60;

  test("does nothing, not even a read, unless it is turned on", async () => {
    const touched = mock(async () => {
      throw new Error("the cleanup is off");
    });
    const activity = createBrowserStateArtifactMaintenanceActivities(services(), {
      claimArtifacts: async () => [],
      claimUploads: async () => [],
      unusedBrowsersAvailable: touched,
      listUnusedBrowsers: touched,
      endUnusedBrowser: touched,
    });
    await activity.maintainBrowserStateArtifacts();
    expect(touched).not.toHaveBeenCalled();
  });

  test("waits for the grant a later release brings", async () => {
    const list = mock(async () => []);
    const activity = createBrowserStateArtifactMaintenanceActivities(services(undefined, on), {
      claimArtifacts: async () => [],
      claimUploads: async () => [],
      unusedBrowsersAvailable: async () => false,
      listUnusedBrowsers: list,
    });
    await activity.maintainBrowserStateArtifacts();
    expect(list).not.toHaveBeenCalled();
  });

  test("ends a bounded batch with the configured idle time, also without object storage", async () => {
    const ended: string[] = [];
    const activity = createBrowserStateArtifactMaintenanceActivities(
      services(undefined, { ...on, objectStorage: null }),
      {
        unusedBrowsersAvailable: async () => true,
        listUnusedBrowsers: async (_db, input) => {
          expect(input).toEqual({ idleSeconds, limit: 50 });
          return [browser("a"), browser("b")];
        },
        endUnusedBrowser: async (_db, candidate, input) => {
          expect(input).toEqual({ idleSeconds });
          ended.push(candidate.browserSessionId);
          return true;
        },
      },
    );
    await activity.maintainBrowserStateArtifacts();
    expect(ended).toEqual(["a", "b"]);
  });

  test("one failure stops neither the other browsers nor the artifact cleanup", async () => {
    const warn = mock(() => undefined);
    const ended: string[] = [];
    const cleanup = (listFails: boolean) =>
      createBrowserStateArtifactMaintenanceActivities(services(warn, on), {
        claimArtifacts: async () => [first],
        claimUploads: async () => [],
        deleteObject: async () => undefined,
        completeArtifact: async () => true,
        unusedBrowsersAvailable: async () => true,
        listUnusedBrowsers: async () => {
          if (listFails) throw new Error("private detail");
          return [browser("a"), browser("b")];
        },
        endUnusedBrowser: async (_db, candidate) => {
          if (candidate.browserSessionId === "a") throw new Error("private detail");
          ended.push(candidate.browserSessionId);
          return true;
        },
      }).maintainBrowserStateArtifacts();
    const swept = { claimed: 1, deleted: 1, retryable: 0 };
    expect(await cleanup(false)).toEqual(swept);
    expect(ended).toEqual(["b"]);
    expect(await cleanup(true)).toEqual(swept);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private detail");
  });
});
