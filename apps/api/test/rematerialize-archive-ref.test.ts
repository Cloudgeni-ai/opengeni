import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { parseWorkspaceArchiveObjectRef, workspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  acquireLease,
  authorizeAutomaticSandboxCheckpointRecovery,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  failWarmingToCold,
  initializeSessionStartAtomically,
  readLease,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  captureVerifiedWorkspaceArchive,
  establishSandboxSessionFromEnvelope,
  type EstablishedSandboxSession,
} from "@opengeni/runtime";
import type { ObjectStorage } from "@opengeni/storage";
import { establishApiSandboxSpawner } from "../src/sandbox/rematerialize";
import { attachViewer, detachViewer } from "../src/sandbox/viewer";
import { admitSandboxCreate } from "@opengeni/config";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql | undefined;
let client: DbClient | undefined;
let db: Database | undefined;
const seeded: EstablishedSandboxSession[] = [];

const backend = process.platform === "linux" ? ("local" as const) : ("docker" as const);
const settings = testSettings({
  sandboxBackend: backend,
  ...(backend === "docker" ? { dockerImage: "opengeni-sandbox:local" } : {}),
  sandboxOwnershipEnabled: true,
  sandboxLeaseTtlMs: 60_000,
  sandboxLeaseWarmingTtlMs: 60_000,
});

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
  groupId: string;
}> {
  const [account] = await admin!<{ id: string }[]>`
    insert into managed_accounts (name) values ('api-rematerialize-ref') returning id`;
  const [workspace] = await admin!<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'api-rematerialize-ref') returning id`;
  await admin!`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id, groupId: crypto.randomUUID() };
}

async function closeSandbox(value: EstablishedSandboxSession | null): Promise<void> {
  if (!value) return;
  await value.session.close().catch(() => undefined);
}

async function closeLeaseProvider(
  fixture: ArchiveFixture,
  lease: Awaited<ReturnType<typeof readLease>>,
): Promise<void> {
  if (!lease?.resumeState) return;
  let resumed: EstablishedSandboxSession | null = null;
  try {
    resumed = await establishSandboxSessionFromEnvelope(settings, lease.resumeState, {
      sessionId: fixture.groupId,
      recovery: "resume-only",
      backendOverride: backend,
    });
  } catch {
    return;
  }
  await closeSandbox(resumed);
}

type ArchiveFixture = Awaited<ReturnType<typeof setupColdArchiveLease>>;

function objectStorageFor(
  ref: ArchiveFixture["ref"],
  reply: Uint8Array | null,
): { objectStorage: ObjectStorage; reads: () => number } {
  let readCount = 0;
  return {
    reads: () => readCount,
    objectStorage: {
      bucket: "test",
      backend: "s3-compatible" as const,
      maxSinglePutSizeBytes: 5_000_000_000,
      createPutUrl: async () => {
        throw new Error("not used");
      },
      createGetUrl: async () => {
        throw new Error("not used");
      },
      headFile: async () => {
        throw new Error("not used");
      },
      fileExists: async () => false,
      getFileBytes: async () => {
        throw new Error("not used");
      },
      getFileRange: async () => null,
      async getObjectBytes(key: string) {
        if (process.platform === "linux") throw new Error("whole-object restore forbidden");
        readCount += 1;
        expect(key).toBe(ref.key);
        return reply === null ? null : { bytes: reply };
      },
      async headObject(key: string) {
        expect(key).toBe(ref.key);
        // Count the initial object observation, not the final version check.
        if (readCount === 0) readCount += 1;
        return reply === null ? null : { ContentLength: reply.length, VersionToken: "fixture-v1" };
      },
      async getObjectRange(input) {
        expect(input.key).toBe(ref.key);
        expect(input.expectedVersionToken).toBe("fixture-v1");
        return reply === null
          ? null
          : {
              bytes: reply.subarray(input.start, input.endInclusive + 1),
              versionToken: "fixture-v1",
            };
      },
      putObject: async () => undefined,
      deleteObject: async () => undefined,
    },
  };
}

async function setupColdArchiveLease(oldFailure?: "unrecoverable" | "degraded") {
  const { accountId, workspaceId, groupId } = await freshWorkspace();
  const seed = await establishSandboxSessionFromEnvelope(settings, null, {
    sessionId: groupId,
    recovery: "create-or-restore",
    admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
    backendOverride: backend,
  });
  const backendId = seed.backendId;
  seeded.push(seed);
  let archive;
  try {
    const write = await seed.session.exec({
      cmd: "printf 'api-object-ref-proof' > /workspace/api-object-ref-proof.txt",
    });
    expect(write.exitCode).toBe(0);
    archive = await captureVerifiedWorkspaceArchive(seed.session);
  } finally {
    await closeSandbox(seed);
    const index = seeded.indexOf(seed);
    if (index >= 0) seeded.splice(index, 1);
  }

  const ref = {
    schema: "sandbox_archive_object_v1" as const,
    key: workspaceArchiveObjectKey({
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      revision: archive.descriptor.revision,
    }),
    sha256: archive.descriptor.archiveSha256,
    bytes: archive.descriptor.archiveBytes,
    backend: "s3-compatible" as const,
  };
  const envelope = {
    backendId,
    ...(oldFailure
      ? {
          opengeniRecovery: {
            provider: { status: "not_created", instanceId: null, diagnostic: "replacement_failed" },
            restore: {
              status: oldFailure,
              failureCode: "archive_metadata_invalid",
              retryable: false,
            },
            workspace: { status: oldFailure },
          },
        }
      : {}),
    sessionState: {
      workspaceArchiveRef: ref,
      workspaceArchiveMeta: archive.descriptor,
    },
  };
  await admin!.unsafe(
    `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        $5, 1, 0, 0, $6, $4::text::jsonb, now() + interval '60s'
      )`,
    [accountId, workspaceId, groupId, JSON.stringify(envelope), backend, backendId],
  );
  const acquired = await acquireLease(db!, {
    computePolicy: "unbounded_test_fixture",
    accountId,
    workspaceId,
    sandboxGroupId: groupId,
    kind: "turn",
    holderId: `api-ref-${groupId}`,
    subjectId: groupId,
    backend,
    leaseTtlMs: settings.sandboxLeaseTtlMs,
    warmingLeaseTtlMs: settings.sandboxLeaseWarmingTtlMs,
  });
  expect(acquired.role).toBe("spawner");
  if (acquired.role !== "spawner") throw new Error(`expected spawner, got ${acquired.role}`);
  if (!acquired.lease.archiveComplete) {
    throw new Error(
      `archive fixture was not complete: ${JSON.stringify({
        archive: acquired.lease.recovery.archive,
        workspaceGeneration: acquired.lease.workspaceGeneration,
        archiveGeneration: acquired.lease.archiveGeneration,
        descriptor: archive.descriptor,
        ref,
      })}`,
    );
  }
  return { accountId, workspaceId, groupId, archive, ref, acquired };
}

async function establishArchiveFixture(
  fixture: ArchiveFixture,
  objectStorage: ObjectStorage | null,
) {
  return await establishApiSandboxSpawner({
    db: db!,
    settings,
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.groupId,
    sessionId: fixture.groupId,
    backend,
    environment: {},
    expectedEpoch: fixture.acquired.lease.leaseEpoch,
    acquiredLease: fixture.acquired.lease,
    createAdmission: fixture.acquired.createAdmission,
    fallbackEnvelope: null,
    dataPlaneUrl: null,
    objectStorage,
  });
}

function expectFailedArchiveRestore(
  lease: Awaited<ReturnType<typeof readLease>>,
  failureCode: string,
): void {
  expect(lease).not.toBeNull();
  expect(lease?.liveness).toBe("cold");
  expect(lease?.instanceId).toBeNull();
  // A failed replacement never masquerades as provider loss evidence.
  expect(lease?.recovery.provider).toMatchObject({
    status: "not_created",
    instanceId: null,
    diagnostic: "replacement_failed",
  });
  expect(lease?.recovery.restore).toMatchObject({
    status: "unrecoverable",
    failureCode,
    retryable: false,
  });
  expect(lease?.recovery.workspace.status).toBe("unrecoverable");
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-rematerialize-archive-ref");
  if (!shared) throw new Error("shared test database unavailable");
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  for (const session of seeded.splice(0)) await closeSandbox(session);
  await client?.close();
  await shared?.release();
}, 180_000);

test("API cold spawner restores a valid object-storage archive ref", async () => {
  const fixture = await setupColdArchiveLease();
  const { archive, ref } = fixture;
  const storage = objectStorageFor(ref, archive.bytes);
  const result = await establishArchiveFixture(fixture, storage.objectStorage);
  seeded.push(result.established);
  const proof = await result.established.session.exec({
    cmd: "cat /workspace/api-object-ref-proof.txt",
  });
  expect(proof.exitCode).toBe(0);
  expect(proof.stdout).toContain("api-object-ref-proof");
  expect(storage.reads()).toBe(1);
  expect(result.established.restoredArchive?.revision).toBe(archive.descriptor.revision);
  const persistedState =
    result.lease.resumeState && typeof result.lease.resumeState === "object"
      ? result.lease.resumeState.sessionState
      : null;
  expect(persistedState && typeof persistedState === "object" ? persistedState : null).toBeTruthy();
  if (!persistedState || typeof persistedState !== "object")
    throw new Error("missing persisted state");
  expect(parseWorkspaceArchiveObjectRef(persistedState.workspaceArchiveRef)).not.toBeNull();
  expect(persistedState.workspaceArchive).toBeUndefined();
}, 120_000);

for (const oldFailure of ["unrecoverable", "degraded"] as const) {
  test(`API restores retained files from a migrated store after an old ${oldFailure} verdict`, async () => {
    const fixture = await setupColdArchiveLease(oldFailure);
    const storage = objectStorageFor(fixture.ref, fixture.archive.bytes);
    // The reference records provenance, not today's storage routing. Objects
    // copied under their exact keys remain subject to SHA/size/tree checks.
    storage.objectStorage.backend = "azure-blob";
    expect(fixture.ref.backend).toBe("s3-compatible");
    const result = await establishArchiveFixture(fixture, storage.objectStorage);
    seeded.push(result.established);
    const proof = await result.established.session.exec({
      cmd: "cat /workspace/api-object-ref-proof.txt",
    });
    expect(proof.exitCode).toBe(0);
    expect(proof.stdout.trim()).toBe("api-object-ref-proof");
    expect(result.lease.recovery.restore.status).toBe("ready");
    expect(result.lease.recovery.workspace.status).toBe("ready");
    expect(result.established.restoredArchive?.revision).toBe(fixture.archive.descriptor.revision);
  }, 120_000);
}

test("revalidating an old failed archive never publishes corrupt migrated bytes", async () => {
  const fixture = await setupColdArchiveLease("unrecoverable");
  const damaged = fixture.archive.bytes.slice();
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  const storage = objectStorageFor(fixture.ref, damaged);
  storage.objectStorage.backend = "azure-blob";
  await expect(establishArchiveFixture(fixture, storage.objectStorage)).rejects.toThrow();
  expectFailedArchiveRestore(
    await readLease(db!, fixture.workspaceId, fixture.groupId),
    "archive_hash_mismatch",
  );
}, 120_000);

test("viewer attach forwards object storage and restores a cold archive ref", async () => {
  const fixture = await setupColdArchiveLease();
  const session = await createSession(db!, {
    requestedSessionId: fixture.groupId,
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    initialMessage: "viewer archive ref",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: backend,
  });
  await failWarmingToCold(db!, {
    accountId: fixture.accountId,
    workspaceId: fixture.workspaceId,
    sandboxGroupId: fixture.groupId,
    expectedEpoch: fixture.acquired.lease.leaseEpoch,
  });
  const storage = objectStorageFor(fixture.ref, fixture.archive.bytes);
  const attached = await attachViewer(
    { db: db!, settings, objectStorage: storage.objectStorage },
    { accountId: fixture.accountId, workspaceId: fixture.workspaceId, session },
  );
  try {
    expect(attached.liveness).toBe("warm");
    expect(storage.reads()).toBe(1);
    expect((await readLease(db!, fixture.workspaceId, fixture.groupId))?.archiveComplete).toBe(
      true,
    );
  } finally {
    const leaseBeforeDetach = await readLease(db!, fixture.workspaceId, fixture.groupId);
    await detachViewer(
      { db: db!, settings },
      {
        accountId: fixture.accountId,
        workspaceId: fixture.workspaceId,
        sandboxGroupId: fixture.groupId,
        viewerId: attached.viewerId,
      },
    );
    await closeLeaseProvider(fixture, leaseBeforeDetach);
  }
}, 120_000);

test("API cold spawner records a missing object archive restore failure", async () => {
  const fixture = await setupColdArchiveLease();
  const storage = objectStorageFor(fixture.ref, null);
  // A missing object is not proof that the checkpoint content is corrupt.
  await expect(establishArchiveFixture(fixture, storage.objectStorage)).rejects.toMatchObject({
    code: "archive_object_missing",
  });
  expect(storage.reads()).toBe(1);
  expectFailedArchiveRestore(
    await readLease(db!, fixture.workspaceId, fixture.groupId),
    "archive_object_missing",
  );
}, 120_000);

test("API cold spawner without object storage records a retryable configuration failure", async () => {
  const fixture = await setupColdArchiveLease();
  await expect(establishArchiveFixture(fixture, null)).rejects.toMatchObject({
    code: "archive_storage_unavailable",
    retryable: true,
  });
  const lease = await readLease(db!, fixture.workspaceId, fixture.groupId);
  expect(lease?.liveness).toBe("cold");
  expect(lease?.recovery.provider).toMatchObject({
    status: "not_created",
    diagnostic: "replacement_failed",
  });
  expect(lease?.recovery.restore).toMatchObject({
    failureCode: "archive_storage_unavailable",
    retryable: true,
  });
}, 120_000);

test("API cold spawner records a corrupt object archive restore failure", async () => {
  const fixture = await setupColdArchiveLease();
  const storage = objectStorageFor(fixture.ref, new Uint8Array([7]));
  await expect(establishArchiveFixture(fixture, storage.objectStorage)).rejects.toMatchObject({
    code: "archive_hash_mismatch",
  });
  expect(storage.reads()).toBe(1);
  expectFailedArchiveRestore(
    await readLease(db!, fixture.workspaceId, fixture.groupId),
    "archive_hash_mismatch",
  );
}, 120_000);

test("API cold spawner refuses a malformed durable archive locator", async () => {
  const fixture = await setupColdArchiveLease();
  await admin!`update sandbox_leases set resume_state = jsonb_set(
    resume_state, '{sessionState,workspaceArchiveRef,key}', '"malformed-key"'::jsonb
  ) where sandbox_group_id = ${fixture.groupId}`;
  fixture.acquired.lease = (await readLease(db!, fixture.workspaceId, fixture.groupId))!;
  const storage = objectStorageFor(fixture.ref, fixture.archive.bytes);
  let failure: unknown;
  try {
    const result = await establishArchiveFixture(fixture, storage.objectStorage);
    seeded.push(result.established);
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({
    name: "WorkspaceArchiveIntegrityError",
    code: "archive_metadata_invalid",
  });
  expect(storage.reads()).toBe(0);
  const after = await readLease(db!, fixture.workspaceId, fixture.groupId);
  expect(after?.liveness).toBe("cold");
  expect(after?.instanceId).toBeNull();
});

test("API cold spawner fulfils an audited empty-workspace decision without restoring any fallback", async () => {
  const { accountId, workspaceId } = await freshWorkspace();
  const session = await createSession(db!, {
    accountId,
    workspaceId,
    initialMessage: "continue after the managed sandbox was lost",
    resources: [],
    metadata: {},
    model: "m",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "modal",
  });
  // A verified legacy per-session archive is offered as the fallback envelope.
  const seed = await establishSandboxSessionFromEnvelope(settings, null, {
    sessionId: session.id,
    recovery: "create-or-restore",
    admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
    backendOverride: backend,
  });
  seeded.push(seed);
  const legacyBackendId = seed.backendId;
  const write = await seed.session.exec({
    cmd: "printf 'pre-loss' > /workspace/pre-loss-proof.txt",
  });
  expect(write.exitCode).toBe(0);
  const legacy = await captureVerifiedWorkspaceArchive(seed.session);
  await closeSandbox(seed);
  seeded.splice(seeded.indexOf(seed), 1);
  await admin!.unsafe(
    `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch, workspace_generation,
        resume_backend_id, resume_state, expires_at
      ) values ($1, $2, $3, 'cold', 0, 0, 0, 'modal', 4, 9, 'modal', $4::text::jsonb,
        now() + interval '60s')`,
    [
      accountId,
      workspaceId,
      session.sandboxGroupId,
      JSON.stringify({
        backendId: "modal",
        opengeniRecovery: {
          provider: {
            status: "missing",
            instanceId: "lost-box",
            observedAt: "2026-09-26T01:02:03.000Z",
            diagnostic: "provider_not_found_before_workspace_capture",
          },
          archive: { status: "none", current: null, previous: null },
          restore: {
            status: "unrecoverable",
            rematerializationId: null,
            selectedRevision: null,
            startedAt: null,
            completedAt: "2026-09-26T01:02:03.000Z",
            failureCode: "archive_unavailable",
            retryable: false,
          },
          workspace: { status: "unrecoverable", verifiedRevision: null, verifiedAt: null },
        },
      }),
    ],
  );
  await initializeSessionStartAtomically(db!, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  expect(
    await claimSessionWorkForAttempt(db!, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `api-fresh-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
      filesystemDiscontinuityProtocol: 3,
    }),
  ).toMatchObject({ action: "claimed" });
  const decision = await authorizeAutomaticSandboxCheckpointRecovery(db!, {
    accountId,
    workspaceId,
    sessionId: session.id,
    attemptId,
  });
  expect(decision).toMatchObject({ status: "authorized", lane: "fresh_workspace" });

  const acquired = await acquireLease(db!, {
    computePolicy: "unbounded_test_fixture",
    accountId,
    workspaceId,
    sandboxGroupId: session.sandboxGroupId,
    kind: "viewer",
    holderId: `api-fresh-viewer-${session.id}`,
    backend,
    leaseTtlMs: settings.sandboxLeaseTtlMs,
    warmingLeaseTtlMs: settings.sandboxLeaseWarmingTtlMs,
  });
  if (acquired.role !== "spawner") throw new Error(`expected spawner, got ${acquired.role}`);
  expect(acquired.lease.freshWorkspaceRecoveryId).toBeTruthy();
  const result = await establishApiSandboxSpawner({
    db: db!,
    settings,
    accountId,
    workspaceId,
    sandboxGroupId: session.sandboxGroupId,
    sessionId: session.id,
    backend,
    environment: {},
    expectedEpoch: acquired.lease.leaseEpoch,
    acquiredLease: acquired.lease,
    createAdmission: acquired.createAdmission,
    fallbackEnvelope: {
      backendId: legacyBackendId,
      sessionState: {
        providerState: { sandboxId: "lost-box" },
        workspaceArchive: legacy.base64,
        workspaceArchiveMeta: legacy.descriptor,
      },
    },
    dataPlaneUrl: null,
  });
  seeded.push(result.established);
  expect(result.established.restoredArchive ?? null).toBeNull();
  const probe = await result.established.session.exec({
    cmd: "test -e /workspace/pre-loss-proof.txt",
  });
  expect(probe.exitCode).not.toBe(0);
  expect(result.lease).toMatchObject({
    liveness: "warm",
    recovery: { restore: { status: "not_required" }, workspace: { status: "ready" } },
  });
  expect(result.lease.resumeState?.opengeniFreshWorkspaceRecovery).toMatchObject({
    status: "verified",
  });
}, 120_000);
