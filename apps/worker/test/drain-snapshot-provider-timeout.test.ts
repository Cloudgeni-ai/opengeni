// Regression (DC-G2): a zero-holder drain used one value both as its own wait
// and as the provider's hard snapshot timeout. Production waited 60 s and
// Modal's snapshot deadline was the same 60 s, so a workspace whose snapshot
// needed longer was cut off by the provider on every attempt. The box retried
// about every 1.5 minutes, with no backoff and no limit, and stayed draining
// until Modal's 24 h kill; the next turn then restored an older snapshot.
//
// These tests run the real drain activity and the real provider teardown
// against PostgreSQL. Only the Modal client is a fake, and it behaves like
// Modal: a snapshot that needs longer than the provider deadline it was given
// fails at that deadline.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { Context } from "@temporalio/activity";
import { workspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  acquireLease,
  replaceWorkspaceArchiveCaptureAfterProof,
  updateModalTarReader,
  createDb,
  persistDrainSnapshot,
  readLease,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { sandboxDeadlineMandatoryCaptureLeadMs } from "@opengeni/config";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createSandboxLeaseActivities } from "../src/activities/sandbox-lease";
import type { ActivityServices } from "../src/activities/types";

const TEST_WORKSPACE_FINGERPRINT =
  "OPENGENI_WORKSPACE_FINGERPRINT_V1 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 3 2 17\n";

/** The drain's own wait, frozen into its durable child input. */
const WAIT_MS = 50;
/** How long this workspace's snapshot really takes: longer than the wait. */
const SNAPSHOT_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient | undefined;
let db: Database;
let available = true;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-drain-snapshot-provider-timeout");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[worker-drain-snapshot-provider-timeout] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

let currentAttempt = 1;
const context = spyOn(Context, "current").mockImplementation(
  () => ({ info: { attempt: currentAttempt }, heartbeat() {} }) as never,
);
afterAll(() => context.mockRestore());
afterEach(() => {
  currentAttempt = 1;
});

const SETTINGS = testSettings({
  sandboxBackend: "modal",
  webSearchEnabled: false,
  sandboxOwnershipEnabled: true,
  sandboxSnapshotTimeoutMs: WAIT_MS,
  sandboxDrainProviderSnapshotTimeoutMs: 600_000,
});

function services(): () => Promise<ActivityServices> {
  return async () => ({
    settings: SETTINGS,
    db,
    bus: null as never,
    runtime: null as never,
    objectStorage: null,
    documentServices: null as never,
    observability: createObservability(SETTINGS, { component: "worker-test" }),
    wakeSessionWorkflow: null,
  });
}

function modalResumeState(instanceId: string) {
  return { backendId: "modal", sessionState: { providerState: { sandboxId: instanceId } } };
}

async function drainingModalLease(epoch: number, instanceId: string) {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id, groupId: crypto.randomUUID() };
  await admin`
    insert into sandbox_leases (
      account_id, workspace_id, sandbox_group_id, liveness, refcount,
      turn_holders, viewer_holders, instance_id, backend, lease_epoch,
      resume_backend_id, resume_state, expires_at
    ) values (
      ${ids.accountId}, ${ids.workspaceId}, ${ids.groupId}, 'draining', 0, 0, 0,
      ${instanceId}, 'modal', ${epoch}, 'modal',
      ${JSON.stringify(modalResumeState(instanceId))}::text::jsonb,
      now() - interval '1 second'
    )`;
  return ids;
}

/** A Modal client whose snapshot behaves like Modal's: the session was built
 * with the drain's wait as its snapshot timeout (exactly what the drain used
 * to configure), and a per-capture provider timeout replaces it. */
function modalLikeClient(snapshot: (deadlineMs: number) => Promise<Uint8Array>) {
  const calls: Array<{ requestId: string; providerTimeoutMs: number | undefined }> = [];
  let deletes = 0;
  const resume = async (state: { sandboxId?: unknown }) => ({
    state: { sandboxId: state.sandboxId, snapshotFilesystemTimeoutMs: WAIT_MS },
    exec: async () => ({ stdout: TEST_WORKSPACE_FINGERPRINT }),
    persistWorkspace: async (options?: { requestId: string; providerTimeoutMs?: number }) => {
      calls.push({
        requestId: options?.requestId ?? "",
        providerTimeoutMs: options?.providerTimeoutMs,
      });
      return await snapshot(options?.providerTimeoutMs ?? WAIT_MS);
    },
    kill: async () => {},
    closed: false,
    modal: { images: { delete: async () => {} } },
  });
  return {
    calls,
    get deletes() {
      return deletes;
    },
    client: {
      backendId: "modal",
      async deserializeSessionState(state: Record<string, unknown>) {
        return { ...state };
      },
      resume,
      resumeExact: resume,
      async delete() {
        deletes += 1;
      },
    },
  };
}

function drainInput(
  ids: { workspaceId: string; groupId: string },
  epoch: number,
  instanceId: string,
) {
  return {
    target: {
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      instanceId,
      leaseEpoch: epoch,
    },
    timeoutClass: "fast" as const,
    snapshotTimeoutMs: WAIT_MS,
    captureTimeoutMs: WAIT_MS + 10_000,
    operationId: crypto.randomUUID(),
  };
}

async function slowSnapshot(deadlineMs: number): Promise<Uint8Array> {
  if (deadlineMs < SNAPSHOT_MS) {
    await sleep(deadlineMs);
    throw new Error("Modal snapshot_directory persistence timed out.");
  }
  await sleep(SNAPSHOT_MS);
  return new TextEncoder().encode("workspace tar bytes");
}

describe("drain snapshot provider timeout", () => {
  // Regression: a drain (or each retry of one) of a box whose workspace had
  // not changed since its last published archive downloaded that whole
  // archive again only to re-verify it; for a large workspace that is
  // gigabytes read from object storage per drain attempt. The object is now
  // proved by its recorded verified version: one HEAD, no range read, no
  // upload. A ref from before versions were recorded is read once and then
  // records its version.
  for (const recordedVersion of [true, false] as const)
    test(`an unchanged box drains without re-reading its stored archive (version recorded: ${recordedVersion})`, async () => {
      if (!available) return;
      const epoch = 4;
      const instanceId = `sb-unchanged-${crypto.randomUUID()}`;
      const ids = await drainingModalLease(epoch, instanceId);
      const tar = Buffer.alloc(1024, 7);
      const archiveSha256 = createHash("sha256").update(tar).digest("hex");
      const capturedAt = new Date(Date.now() - 3_600_000);
      const revision = `wa1:${String(capturedAt.getTime()).padStart(13, "0")}:${archiveSha256}`;
      const descriptor = {
        version: 1,
        revision,
        archiveSha256,
        archiveBytes: tar.length,
        capturedAt: capturedAt.toISOString(),
        // What the fake box's fingerprint probe reports (TEST_WORKSPACE_FINGERPRINT).
        workspace: {
          algorithm: "sha256",
          sha256: "a".repeat(64),
          entryCount: 3,
          fileCount: 2,
          totalFileBytes: 17,
        },
      };
      const versionTokenSha256 = createHash("sha256").update("v1").digest("hex");
      const ref = {
        schema: "sandbox_archive_object_v1",
        key: workspaceArchiveObjectKey({
          accountId: ids.accountId,
          workspaceId: ids.workspaceId,
          sandboxGroupId: ids.groupId,
          revision,
          uploadId: crypto.randomUUID(),
        }),
        sha256: archiveSha256,
        bytes: tar.length,
        backend: "s3-compatible",
        ...(recordedVersion ? { versionTokenSha256 } : {}),
      };
      const admin = shared!.admin;
      await admin`update sandbox_leases set resume_state = jsonb_set(jsonb_set(jsonb_set(jsonb_set(
          resume_state,
          '{sessionState,providerState,workspacePersistence}', '"tar"'::jsonb),
          '{sessionState,workspaceArchiveMeta}', ${JSON.stringify(descriptor)}::text::jsonb),
          '{sessionState,workspaceArchiveRef}', ${JSON.stringify(ref)}::text::jsonb),
          '{sessionState,workspaceArchiveAt}', ${JSON.stringify(capturedAt.toISOString())}::text::jsonb)
        where sandbox_group_id = ${ids.groupId}`;
      let rangeReads = 0;
      let uploads = 0;
      let boxReads = 0;
      const storage = {
        backend: "s3-compatible",
        async putObjectStream() {
          uploads++;
        },
        async headObject(key: string) {
          return key === ref.key ? { ContentLength: tar.length, VersionToken: "v1" } : null;
        },
        async getObjectRange(input: { key: string; start: number; endInclusive: number }) {
          rangeReads++;
          if (input.key !== ref.key) return null;
          return { bytes: tar.subarray(input.start, input.endInclusive + 1), versionToken: "v1" };
        },
        async deleteObject() {
          throw new Error("an unchanged drain deletes nothing");
        },
      };
      const provider = modalLikeClient(slowSnapshot);
      const resume = provider.client.resume;
      const unchangedBox = async (state: { sandboxId?: unknown }) => {
        const session = await resume(state);
        return {
          ...session,
          state: { ...session.state, workspacePersistence: "tar" },
          hydrateWorkspaceTarStream: async () => {},
          // The box hashes its tar in place: nothing leaves it.
          workspaceTarDigest: async () => archiveSha256,
          async persistWorkspaceTarStream(sink: (chunk: Uint8Array) => Promise<void>) {
            boxReads++;
            await sink(tar);
          },
        };
      };
      const { drainSandboxLease } = createSandboxLeaseActivities(
        async () => ({ ...(await services()()), objectStorage: storage as never }),
        {
          createClientForBackend: (() => ({
            ...provider.client,
            resume: unchangedBox,
            resumeExact: unchangedBox,
          })) as never,
          probeDrainableProvider: async () => "ready",
        },
      );
      expect(await drainSandboxLease(drainInput(ids, epoch, instanceId))).toEqual({
        status: "terminated",
      });
      expect({ boxReads, uploads }).toEqual({ boxReads: 0, uploads: 0 });
      // Zero bytes read with a recorded version; one full verification
      // (a single 1 KiB range here) for an older ref.
      expect(rangeReads).toBe(recordedVersion ? 0 : 1);
      const lease = await readLease(db, ids.workspaceId, ids.groupId);
      expect(lease?.liveness).toBe("cold");
      expect(lease?.recovery.archive.status).toBe("available");
      const [row] = await admin<{ ref: Record<string, unknown>; prev: unknown }[]>`
        select resume_state #> '{sessionState,workspaceArchiveRef}' as ref,
               resume_state #> '{sessionState,workspaceArchivePrevRef}' as prev
        from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
      // Same object, now with the version it was proved at; no slot rotation.
      expect(row!.ref).toEqual({ ...ref, versionTokenSha256 });
      expect(row!.prev).toBeNull();
    }, 60_000);

  for (const outcome of ["rearmed", "replaced", "published", "rotation"] as const)
    test(`other workers respect a streaming drain through late settlement: ${outcome}`, async () => {
      if (!available) return;
      const epoch = 7;
      const instanceId = `sb-stream-${crypto.randomUUID()}`;
      const ids = await drainingModalLease(epoch, instanceId);
      const scope = {
        accountId: ids.accountId,
        workspaceId: ids.workspaceId,
        sandboxGroupId: ids.groupId,
      };
      const admin = shared!.admin;
      await admin`update sandbox_leases set resume_state=jsonb_set(resume_state,'{sessionState,providerState,workspacePersistence}','"tar"'::jsonb) where sandbox_group_id=${ids.groupId}`;
      const provider = modalLikeClient(slowSnapshot);
      const resume = provider.client.resume;
      const started = Promise.withResolvers<void>();
      const unblock = Promise.withResolvers<void>();
      let uploads = 0;
      let stored = Buffer.alloc(0);
      const storage = {
        backend: "s3-compatible",
        async putObjectStream(input: { chunks: AsyncIterable<Uint8Array> }) {
          uploads++;
          const parts: Uint8Array[] = [];
          for await (const chunk of input.chunks) parts.push(Buffer.from(chunk));
          stored = Buffer.concat(parts);
        },
        async headObject() {
          return { ContentLength: stored.length, VersionToken: "v1" };
        },
        async getObjectRange(input: { start: number; endInclusive: number }) {
          return {
            bytes: stored.subarray(input.start, input.endInclusive + 1),
            versionToken: "v1",
          };
        },
      };
      const stream = async (state: { sandboxId?: unknown }) => {
        const session = await resume(state);
        return {
          ...session,
          state: { ...session.state, workspacePersistence: "tar" },
          hydrateWorkspaceTarStream: async () => {},
          async persistWorkspaceTarStream(sink: (chunk: Uint8Array) => Promise<void>) {
            started.resolve();
            await unblock.promise;
            await sink(new Uint8Array(1024));
          },
        };
      };
      const { drainSandboxLease } = createSandboxLeaseActivities(
        async () => ({ ...(await services()()), objectStorage: storage as never }),
        {
          createClientForBackend: (() => ({
            ...provider.client,
            resume: stream,
            resumeExact: stream,
          })) as never,
          probeDrainableProvider: async () => "ready",
        },
      );
      const input = drainInput(ids, epoch, instanceId);
      try {
        if (outcome === "rotation")
          await admin`update sandbox_leases set rotation_reason='provider_deadline',rotation_requested_at=now() where sandbox_group_id=${ids.groupId}`;
        await expect(drainSandboxLease(input)).rejects.toMatchObject({
          name: "SandboxProviderCaptureTimeoutError",
        });
        await Promise.race([
          started.promise,
          sleep(1000).then(() => {
            throw new Error("no streaming capture started");
          }),
        ]);
        const lease = await readLease(db, ids.workspaceId, ids.groupId);
        const captureId = lease!.archiveCapture!.id;
        const replace = () =>
          replaceWorkspaceArchiveCaptureAfterProof(db, {
            ...scope,
            expectedEpoch: epoch,
            expectedInstanceId: instanceId,
            priorCaptureId: captureId,
            captureId: crypto.randomUUID(),
            operationId: input.operationId,
            attempt: 2,
            captureTimeoutMs: 60000,
          });
        expect(await replace()).toBeNull();
        currentAttempt = 2;
        await expect(drainSandboxLease(input)).rejects.toThrow(/changed during takeover/);
        expect((await readLease(db, ids.workspaceId, ids.groupId))!.archiveCapture?.id).toBe(
          captureId,
        );
        const incoming = {
          ...scope,
          kind: "viewer" as const,
          holderId: `viewer-${crypto.randomUUID()}`,
          backend: "modal" as const,
          leaseTtlMs: 90000,
          computePolicy: "unbounded_test_fixture" as const,
        };
        expect((await acquireLease(db, incoming)).role).toBe("fenced");
        if (outcome === "replaced") {
          await admin`update sandbox_leases set archive_tar_reader_until=now()-interval '1 minute' where id=${lease!.id}`;
          expect(
            await updateModalTarReader(db, {
              ...scope,
              leaseId: lease!.id,
              epoch,
              captureId,
              action: "renew",
            }),
          ).toBe(false);
          const next = await replace();
          expect(next).not.toBeNull();
          expect(
            await updateModalTarReader(db, {
              ...scope,
              leaseId: lease!.id,
              epoch,
              captureId: next!.id,
              action: "start",
            }),
          ).toBe(true);
          expect(
            await updateModalTarReader(db, {
              ...scope,
              leaseId: lease!.id,
              epoch,
              captureId,
              action: "finish",
            }),
          ).toBe(false);
        } else if (outcome === "rearmed") {
          expect((await acquireLease(db, { ...incoming, captureWaitMs: 500 })).role).toBe(
            "rearmed",
          );
        } else if (outcome === "rotation") {
          const cancelled = new AbortController();
          cancelled.abort(new Error("stop waiting on rotation"));
          await expect(
            acquireLease(db, { ...incoming, captureWaitMs: 40, waitSignal: cancelled.signal }),
          ).rejects.toThrow();
          expect((await readLease(db, ids.workspaceId, ids.groupId))!.archiveCapture?.id).toBe(
            captureId,
          );
        }
      } finally {
        unblock.resolve();
      }
      for (let n = 0; n < 200; n++) {
        const [row] =
          await admin`select archive_tar_reader_id,archive_capture_published_at from sandbox_leases where sandbox_group_id=${ids.groupId}`;
        if (
          outcome === "replaced" ? row!.archive_capture_published_at : !row!.archive_tar_reader_id
        )
          break;
        await sleep(10);
      }
      const [settled] =
        await admin`select archive_tar_reader_id,archive_capture_id,archive_capture_published_at from sandbox_leases where sandbox_group_id=${ids.groupId}`;
      expect(provider.deletes).toBe(0);
      if (outcome !== "replaced") expect(settled!.archive_tar_reader_id).toBeNull();
      if (outcome === "rearmed") {
        expect(uploads).toBe(0);
        expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
          liveness: "warm",
          archiveCapture: null,
        });
      } else {
        expect(uploads).toBe(1);
        expect(settled!.archive_capture_published_at).not.toBeNull();
        if (outcome === "replaced")
          expect(settled!.archive_tar_reader_id).toBe(settled!.archive_capture_id);
        currentAttempt = 3;
        expect(await drainSandboxLease(input)).toEqual({ status: "terminated" });
        expect(uploads).toBe(1);
        expect(await readLease(db, ids.workspaceId, ids.groupId)).toMatchObject({
          liveness: "cold",
          recovery: { archive: { status: "available" } },
        });
      }
    }, 60_000);

  test("a snapshot slower than the drain wait still finishes, publishes and drains the box", async () => {
    if (!available) return;
    const epoch = 3;
    const instanceId = "sb-slow-snapshot";
    const ids = await drainingModalLease(epoch, instanceId);
    const provider = modalLikeClient(slowSnapshot);
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "ready",
    });
    const input = drainInput(ids, epoch, instanceId);
    const outcomes: string[] = [];
    let result: unknown = null;
    // Temporal's retries, compressed: every attempt waits only WAIT_MS.
    for (let attempt = 1; attempt <= 20 && result === null; attempt++) {
      currentAttempt = attempt;
      try {
        result = await drainSandboxLease(input);
        outcomes.push("returned");
      } catch (error) {
        outcomes.push((error as { name?: string }).name ?? "Error");
        await sleep(100);
      }
    }
    expect(result).toEqual({ status: "terminated" });
    // One physical snapshot, given the drain's own provider budget rather
    // than the wait, published late under its claim.
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.providerTimeoutMs).toBe(600_000);
    expect(outcomes[0]).toBe("SandboxProviderCaptureTimeoutError");
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.liveness).toBe("cold");
    expect(lease?.recovery.archive.status).toBe("available");
    expect(lease?.drainCaptureFailures?.count ?? 0).toBe(0);
  }, 60_000);

  test("repeated settled snapshot failures back off exponentially up to a cap", async () => {
    if (!available) return;
    const epoch = 5;
    const instanceId = "sb-failing-snapshot";
    const ids = await drainingModalLease(epoch, instanceId);
    const provider = modalLikeClient(async () => {
      throw new Error("provider capture failed");
    });
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "ready",
    });
    const input = drainInput(ids, epoch, instanceId);
    const delays: number[] = [];
    for (let failure = 1; failure <= 7; failure++) {
      currentAttempt += 1;
      const error = await drainSandboxLease(input).then(
        () => null,
        (caught: unknown) => caught as { nextRetryDelay?: unknown; message?: string },
      );
      expect(error?.message).toContain("provider capture failed");
      expect(provider.calls).toHaveLength(failure);
      const lease = await readLease(db, ids.workspaceId, ids.groupId);
      expect(lease?.liveness).toBe("draining");
      expect(lease?.archiveCapture).toBeNull();
      expect(lease?.drainCaptureFailures?.count).toBe(failure);
      delays.push(Number(error?.nextRetryDelay));

      // A retry inside the backoff starts no new snapshot.
      currentAttempt += 1;
      const deferred = await drainSandboxLease(input).then(
        () => null,
        (caught: unknown) => caught as { type?: string; nextRetryDelay?: unknown },
      );
      expect(deferred?.type).toBe("SandboxDrainCaptureBackoffError");
      expect(Number(deferred?.nextRetryDelay)).toBeGreaterThan(0);
      expect(provider.calls).toHaveLength(failure);

      // Let the backoff elapse.
      await shared!.admin`
        update sandbox_leases
        set drain_capture_last_failed_at = now() - interval '1 hour'
        where sandbox_group_id = ${ids.groupId}`;
    }
    const rounded = delays.map((ms) => Math.round(ms / 1_000));
    expect(rounded.slice(0, 5)).toEqual([30, 60, 120, 240, 480]);
    expect(rounded.slice(5)).toEqual([600, 600]);

    // Inside the mandatory pre-deadline save window there is no backoff:
    // waiting would only let the provider end the box uncaptured.
    await shared!.admin`
      update sandbox_leases
      set drain_capture_last_failed_at = now(),
          provider_created_at = now() - interval '23 hours',
          provider_deadline_at = now() + interval '1 minute'
      where sandbox_group_id = ${ids.groupId}`;
    currentAttempt += 1;
    await expect(drainSandboxLease(input)).rejects.toThrow("provider capture failed");
    expect(provider.calls).toHaveLength(8);
  }, 60_000);

  test("a backoff never runs past the start of the pre-deadline save window", async () => {
    if (!available) return;
    const epoch = 6;
    const instanceId = "sb-backoff-window";
    const ids = await drainingModalLease(epoch, instanceId);
    const provider = modalLikeClient(async () => {
      throw new Error("provider capture failed");
    });
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "ready",
    });
    // Five failures earn a 480 s backoff, but the save window opens in 60 s.
    const leadMs = sandboxDeadlineMandatoryCaptureLeadMs(SETTINGS);
    await shared!.admin`
      update sandbox_leases
      set drain_capture_failures = 5,
          drain_capture_failure_epoch = ${epoch},
          drain_capture_first_failed_at = now() - interval '1 hour',
          drain_capture_last_failed_at = now(),
          provider_created_at = now() - interval '23 hours',
          provider_deadline_at = now() + ${`${leadMs + 60_000} milliseconds`}::interval
      where sandbox_group_id = ${ids.groupId}`;
    currentAttempt += 1;
    const deferred = await drainSandboxLease(drainInput(ids, epoch, instanceId)).then(
      () => null,
      (caught: unknown) => caught as { type?: string; nextRetryDelay?: unknown },
    );
    expect(deferred?.type).toBe("SandboxDrainCaptureBackoffError");
    const delayMs = Number(deferred?.nextRetryDelay);
    expect(delayMs).toBeGreaterThan(50_000);
    expect(delayMs).toBeLessThanOrEqual(60_000);
    expect(provider.calls).toHaveLength(0);
  }, 60_000);

  test("a successful save ends the run of failures", async () => {
    if (!available) return;
    const epoch = 7;
    const instanceId = "sb-failures-then-save";
    const ids = await drainingModalLease(epoch, instanceId);
    await shared!.admin`
      update sandbox_leases
      set drain_capture_failures = 3,
          drain_capture_failure_epoch = ${epoch},
          drain_capture_first_failed_at = now() - interval '2 hours',
          drain_capture_last_failed_at = now() - interval '1 hour'
      where sandbox_group_id = ${ids.groupId}`;
    const provider = modalLikeClient(async () => new TextEncoder().encode("workspace tar bytes"));
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "ready",
    });
    currentAttempt += 1;
    expect(await drainSandboxLease(drainInput(ids, epoch, instanceId))).toEqual({
      status: "terminated",
    });
    const [row] = await shared!.admin<
      { drain_capture_failures: number; drain_capture_last_failed_at: Date | null }[]
    >`select drain_capture_failures, drain_capture_last_failed_at
      from sandbox_leases where sandbox_group_id = ${ids.groupId}`;
    expect(row).toEqual({ drain_capture_failures: 0, drain_capture_last_failed_at: null });
  }, 60_000);

  test("a new lease epoch starts counting from zero", async () => {
    if (!available) return;
    const ids = await drainingModalLease(9, "sb-epoch-reset");
    await shared!.admin`
      update sandbox_leases
      set drain_capture_failures = 6,
          drain_capture_failure_epoch = 8,
          drain_capture_last_failed_at = now()
      where sandbox_group_id = ${ids.groupId}`;
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.drainCaptureFailures).toEqual({
      count: 0,
      firstFailedAt: null,
      lastFailedAt: null,
    });
  }, 60_000);

  // Regression (2 Dec): inside the pre-deadline save window, drain attempts on
  // different workers each took over the same capture lineage. The newest
  // attempt's capture died with the box at the provider deadline, and its
  // failure released the claim. The older attempts' complete captures then
  // arrived and were refused as fenced, so the workspace was lost.
  test("a capture that fails on a gone box keeps the lineage a sibling capture publishes under", async () => {
    if (!available) return;
    const epoch = 11;
    const instanceId = "sb-gone-at-deadline";
    const ids = await drainingModalLease(epoch, instanceId);
    const provider = modalLikeClient(async () => {
      throw new Error("tar exited 137");
    });
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "missing",
    });
    currentAttempt += 1;
    await expect(drainSandboxLease(drainInput(ids, epoch, instanceId))).rejects.toThrow(
      "tar exited 137",
    );
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.liveness).toBe("draining");
    const claim = lease?.archiveCapture;
    expect(claim).not.toBeNull();
    expect(claim?.publishedAt).toBeNull();
    // A gone box is not a failure to back off from: the next sweep commits it.
    expect(lease?.drainCaptureFailures?.count ?? 0).toBe(0);

    // A sibling capture of the same box (an earlier attempt on another worker,
    // same provider request lineage) now finishes and publishes.
    const archive = Buffer.from("complete workspace tar").toString("base64");
    const bytes = Buffer.from(archive, "base64");
    const archiveSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const capturedAtMs = Date.now();
    const published = await persistDrainSnapshot(db, {
      accountId: ids.accountId,
      workspaceId: ids.workspaceId,
      sandboxGroupId: ids.groupId,
      expectedLeaseId: lease!.id,
      expectedEpoch: epoch,
      expectedInstanceId: instanceId,
      expectedWorkspaceGeneration: claim!.workspaceGeneration,
      captureId: crypto.randomUUID(),
      providerRequestId: claim!.providerRequestId,
      workspaceArchive: archive,
      workspaceArchiveMeta: {
        version: 1 as const,
        revision: `wa1:${capturedAtMs}:${archiveSha256}`,
        archiveSha256,
        archiveBytes: bytes.length,
        capturedAt: new Date(capturedAtMs).toISOString(),
        workspace: {
          algorithm: "sha256" as const,
          sha256: archiveSha256,
          entryCount: 1,
          fileCount: 1,
          totalFileBytes: bytes.length,
        },
      } as never,
    });
    expect(published.wrote).toBe(true);
    const after = await readLease(db, ids.workspaceId, ids.groupId);
    expect(after?.archiveCapture?.publishedAt).toBeInstanceOf(Date);
  }, 60_000);

  test("a capture that fails on a live box still releases its claim for a re-arm", async () => {
    if (!available) return;
    const epoch = 12;
    const instanceId = "sb-live-after-failure";
    const ids = await drainingModalLease(epoch, instanceId);
    const provider = modalLikeClient(async () => {
      throw new Error("provider capture failed");
    });
    const { drainSandboxLease } = createSandboxLeaseActivities(services(), {
      createClientForBackend: (() => provider.client) as never,
      probeDrainableProvider: async () => "ready",
    });
    currentAttempt += 1;
    await expect(drainSandboxLease(drainInput(ids, epoch, instanceId))).rejects.toThrow(
      "provider capture failed",
    );
    const lease = await readLease(db, ids.workspaceId, ids.groupId);
    expect(lease?.archiveCapture).toBeNull();
    expect(lease?.drainCaptureFailures?.count).toBe(1);
  }, 60_000);

  test("the pre-deadline save window covers the drain's full provider snapshot budget", () => {
    // A drain attempt waits only sandboxSnapshotTimeoutMs, but its snapshot
    // may keep running up to the provider budget and publish late. The
    // mandatory save must start early enough for that whole budget.
    const leadMs = sandboxDeadlineMandatoryCaptureLeadMs({
      ...SETTINGS,
      sandboxSnapshotTimeoutMs: 60_000,
      sandboxDrainProviderSnapshotTimeoutMs: 600_000,
      sandboxRotationLeadMs: 3_600_000,
    });
    expect(leadMs).toBeGreaterThanOrEqual(600_000 + 120_000);
  });
});
