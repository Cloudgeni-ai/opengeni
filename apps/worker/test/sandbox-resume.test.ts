// P1.2 — the stateless resume-by-id turn slice, driven through the REAL
// resumeBoxForTurn + the P1.1 lease fns against a THROWAWAY postgres, on the
// creds-free `local` (unix_local) backend. This is the DB-backed companion to
// packages/runtime/test/ownership-inversion.test.ts (which proves the SDK
// non-owned keystone with no DB). Here we prove:
//
//   (1) FLAG-ON slice: resumeBoxForTurn acquires the group lease (spawner wins
//       cold->warming), establishes the box by id/cold-restore, commits warm
//       (lease_epoch++), and returns a LIVE session; release() drops the holder
//       and CASes warm->draining at refcount 0. NEVER stops the box.
//   (2) a second concurrent turn ATTACHES to the same warm box (refcount fans in,
//       still ONE box) — the stateless many-turns-one-box invariant.
//   (3) epoch fence on the HEARTBEAT path under a forced re-establish: after a
//       re-establish bumps lease_epoch, the OLD holder's heartbeat (stale epoch)
//       is rejected (self-evicts) — the dead-URL/dead-handle fence.
//   (4) FLAG-OFF: with sandboxOwnershipEnabled=false the turn-path gate is never
//       entered, so NO lease row is ever materialized (byte-for-byte today).
//
// pgvector/pgvector:pg16 (the migration baseline does CREATE EXTENSION vector). The package
// fns connect as opengeni_app (non-superuser, so FORCE RLS applies). Container
// torn down in afterAll regardless of outcome.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { workspaceArchiveObjectKey } from "@opengeni/contracts";
import {
  acquireLease,
  advanceWorkspaceGeneration,
  beginSandboxRematerialization,
  claimSessionWorkForAttempt,
  claimWorkspaceArchiveCapture,
  releaseWorkspaceArchiveCapture,
  commitWarmingToWarm,
  createSession,
  createDb,
  heartbeatLeaseHolderStatus,
  initializeSessionStartAtomically,
  markSandboxRestoreVerifying,
  markWarmLeaseInstanceLost,
  readLease,
  reapStaleLeaseHolders,
  authorizeAutomaticSandboxCheckpointRecovery,
  getSandboxRecoveryDiscontinuity,
  SandboxImageConflictError,
  SandboxLeaseRecoveryBlockedError,
  SandboxLeaseTransitionError,
  upsertSandboxSessionEnvelope,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  captureVerifiedWorkspaceArchive,
  establishSandboxSessionFromEnvelope,
  SandboxExecReadinessError,
  SandboxResumeStateUnavailableError,
  type EstablishedSandboxSession,
} from "@opengeni/runtime";
import { WorkspaceArchiveIntegrityError } from "@opengeni/runtime/sandbox";
import type { ObjectStorage } from "@opengeni/storage";
import { resolveSandboxRoute } from "../src/activities/agent-turn/sandbox-establish";
import {
  createFreshSandboxReadinessReplacementBudget,
  SandboxExecReadinessTimeoutError,
  SandboxLeaseInstanceLostError,
} from "../src/sandbox-resume/readiness";
import { resumeBoxForTurn } from "../src/sandbox-resume/resume";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";
import { admitSandboxCreate } from "@opengeni/config";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

// local backend (unix_local) — creds-free. sandboxOwnershipEnabled defaults
// false in testSettings; flag-ON tests override per-test.
function settingsFor(ownershipEnabled: boolean) {
  return testSettings({
    sandboxBackend: "local",
    webSearchEnabled: false,
    sandboxOwnershipEnabled: ownershipEnabled,
    // tight TTLs keep the test fast but still > the work it does.
    sandboxLeaseTtlMs: 60_000,
    sandboxLeaseWarmingTtlMs: 60_000,
    sandboxIdleGraceMs: 5_000,
  });
}

async function freshWorkspace(): Promise<{
  accountId: string;
  workspaceId: string;
  groupId: string;
}> {
  const [a] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [w] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${a!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${w!.id}, ${a!.id})`;
  return { accountId: a!.id, workspaceId: w!.id, groupId: crypto.randomUUID() };
}

async function readRow(workspaceId: string, groupId: string) {
  const [r] = await admin`
    select liveness, refcount, turn_holders, viewer_holders, lease_epoch, instance_id, resume_backend_id, image
    from sandbox_leases
    where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
  return r as
    | {
        liveness: string;
        refcount: number;
        turn_holders: number;
        viewer_holders: number;
        lease_epoch: number;
        instance_id: string | null;
        resume_backend_id: string | null;
        image: string | null;
      }
    | undefined;
}

async function holderCount(
  workspaceId: string,
  groupId: string,
  holderId: string,
): Promise<number> {
  const [r] = await admin<{ n: number }[]>`
    select count(*)::int as n from sandbox_lease_holders h
    join sandbox_leases l on l.id = h.lease_id
    where l.workspace_id = ${workspaceId}
      and l.sandbox_group_id = ${groupId}
      and h.holder_id = ${holderId}`;
  return r!.n;
}

async function dropSession(established: { session: unknown }): Promise<void> {
  const s = established.session as { closed?: boolean; close?: () => Promise<void> };
  if (s && typeof s.close === "function" && !s.closed) {
    await s.close().catch(() => undefined);
  }
}

function testArchiveDescriptor(archiveBase64: string, capturedAtMs: number) {
  const bytes = Buffer.from(archiveBase64, "base64");
  const archiveSha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return {
    version: 1 as const,
    revision: `wa1:${capturedAtMs}:${archiveSha256}`,
    archiveSha256,
    archiveBytes: bytes.length,
    capturedAt: new Date(capturedAtMs).toISOString(),
    workspace: {
      algorithm: "sha256" as const,
      sha256: "a".repeat(64),
      entryCount: 1,
      fileCount: 1,
      totalFileBytes: 17,
    },
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-sandbox-resume");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[worker-sandbox-resume] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

/** Whether the beat extended the lease: false for a stale epoch, a rotation or a lost holder. */
async function heartbeatLeaseHolder(
  ...input: Parameters<typeof heartbeatLeaseHolderStatus>
): Promise<boolean> {
  return (await heartbeatLeaseHolderStatus(...input)).leaseExtended;
}

describe("P1.2 resumeBoxForTurn — stateless resume-by-id (local backend, real lease + RLS)", () => {
  test("(1) FLAG-ON slice: spawner wins cold->warming, establishes (box manifest carries the threaded env), commits warm, returns a LIVE session; release -> draining", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    // The SAME env object the agent will declare for this run. Threaded into
    // resumeBoxForTurn so the box manifest matches the agent manifest (no
    // provided-session env delta — the ownership regression turn-killer fix).
    const sandboxEnvironment = {
      GIT_AUTHOR_NAME: "Opengeni Bot",
      HOME: "/workspace",
      MY_VAR: "value-xyz",
    };

    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
        os: "linux",
        environment: sandboxEnvironment,
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-1"),
    );
    try {
      // The box is live (unix_local session) and the lease is WARM with epoch>=1.
      expect(resumed.established.backendId).toBe("unix_local");
      expect(resumed.established.session).toBeDefined();
      expect(resumed.leaseEpoch).toBeGreaterThanOrEqual(1);

      // The box was created with the threaded environment on its manifest, so the
      // SDK's provided-session manifest apply finds an empty environment delta.
      const boxManifestEnv = (
        resumed.established.session as {
          state: { manifest: { environment: Record<string, { value?: string }> } };
        }
      ).state.manifest.environment;
      for (const [key, value] of Object.entries(sandboxEnvironment)) {
        expect(boxManifestEnv[key]?.value).toBe(value);
      }

      const warm = await readRow(workspaceId, groupId);
      expect(warm?.liveness).toBe("warm");
      expect(warm?.turn_holders).toBe(1);
      expect(warm?.refcount).toBe(1);
      expect(warm?.resume_backend_id).toBe("unix_local");
      expect(warm?.lease_epoch).toBe(resumed.leaseEpoch);
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }

    // release dropped the only turn holder -> warm->draining (NEVER stopped).
    const drained = await readRow(workspaceId, groupId);
    expect(drained?.liveness).toBe("draining");
    expect(drained?.refcount).toBe(0);
  }, 60_000);

  test("(1r) a fresh box that misses command readiness is terminated, rolled back, and replaced exactly once", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const holderId = sandboxLeaseHolderIdForAttempt("activity-readiness-replace");
    const probed: EstablishedSandboxSession[] = [];
    const epochsAtProbe: Array<{ liveness: string; epoch: number; instanceId: string | null }> = [];
    const warnings: string[] = [];
    const replacements: Array<{ backend: string; outcome: string }> = [];

    const resumed = await resumeBoxForTurn(
      {
        db,
        settings,
        sandboxMetrics: {
          onSandboxReadinessReplacement: (input) => replacements.push(input),
        },
        observability: {
          info: () => undefined,
          warn: (message: string) => {
            warnings.push(message);
          },
        },
        freshSandboxReadinessReplacementDelayMs: () => 0,
        verifySpawnedSandboxReadiness: async (established, identity) => {
          probed.push(established);
          const row = await readRow(workspaceId, groupId);
          epochsAtProbe.push({
            liveness: row!.liveness,
            epoch: row!.lease_epoch,
            instanceId: row!.instance_id,
          });
          if (probed.length === 1) {
            throw new SandboxExecReadinessTimeoutError(established.backendId, 60_000, {
              sandboxGroupId: identity.sandboxGroupId,
              instanceId: established.instanceId,
            });
          }
        },
      },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
      },
      "turn",
      holderId,
    );
    try {
      expect(probed).toHaveLength(2);
      expect(probed[0]!.origin).toBe("created");
      expect(probed[1]!.origin).toBe("created");
      expect(probed[1]!.instanceId).not.toBe(probed[0]!.instanceId);
      expect(resumed.established.instanceId).toBe(probed[1]!.instanceId);
      // Each probe ran on a warming lease that already recorded its own exact
      // provider instance, and the replacement ran under a newer epoch: the
      // failed warming epoch was rolled back to cold (epoch++) before the second
      // admission won cold->warming again.
      expect(epochsAtProbe[0]).toMatchObject({
        liveness: "warming",
        instanceId: probed[0]!.instanceId,
      });
      expect(epochsAtProbe[1]).toMatchObject({
        liveness: "warming",
        instanceId: probed[1]!.instanceId,
      });
      expect(epochsAtProbe[1]!.epoch).toBeGreaterThan(epochsAtProbe[0]!.epoch);
      const warm = await readRow(workspaceId, groupId);
      expect(warm).toMatchObject({
        liveness: "warm",
        refcount: 1,
        turn_holders: 1,
        instance_id: probed[1]!.instanceId,
        lease_epoch: resumed.leaseEpoch,
      });
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
      expect(warnings).toEqual([
        "sandbox command-readiness timed out on a fresh box; replacing it once after jitter",
      ]);
      expect(replacements).toEqual([{ backend: "unix_local", outcome: "replaced" }]);
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  test("(1s) a replacement that also misses readiness fails the turn with no warm lease or holder", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const holderId = sandboxLeaseHolderIdForAttempt("activity-readiness-twice");
    const probed: string[] = [];
    const replacements: string[] = [];

    const error = await resumeBoxForTurn(
      {
        db,
        settings,
        sandboxMetrics: {
          onSandboxReadinessReplacement: ({ outcome }) => replacements.push(outcome),
        },
        freshSandboxReadinessReplacementDelayMs: () => 0,
        verifySpawnedSandboxReadiness: async (established, identity) => {
          probed.push(established.instanceId);
          throw new SandboxExecReadinessTimeoutError(established.backendId, 60_000, {
            sandboxGroupId: identity.sandboxGroupId,
            instanceId: established.instanceId,
          });
        },
      },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
      },
      "turn",
      holderId,
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(SandboxExecReadinessTimeoutError);
    expect((error as SandboxExecReadinessTimeoutError).instanceId).toBe(probed[1]!);
    expect(probed).toHaveLength(2);
    expect(replacements).toEqual(["failed_again"]);
    expect(new Set(probed).size).toBe(2);
    expect(await readRow(workspaceId, groupId)).toMatchObject({
      liveness: "cold",
      refcount: 0,
      turn_holders: 0,
      instance_id: null,
    });
    expect(await holderCount(workspaceId, groupId, holderId)).toBe(0);
  }, 60_000);

  test("(1t) other readiness failures and a cancelled replacement pause never create a second box", async () => {
    if (!available) return;
    const settings = settingsFor(true);

    // A definitive (non-timeout) probe failure is not a slow cold start.
    {
      const { accountId, workspaceId, groupId } = await freshWorkspace();
      let probes = 0;
      const error = await resumeBoxForTurn(
        {
          db,
          settings,
          freshSandboxReadinessReplacementDelayMs: () => 0,
          verifySpawnedSandboxReadiness: async (established) => {
            probes += 1;
            throw new SandboxExecReadinessError(
              established.backendId,
              "exec_probe_failed",
              60_000,
              1,
              established.instanceId,
            );
          },
        },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-readiness-failed"),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SandboxExecReadinessError);
      expect(probes).toBe(1);
      expect((await readRow(workspaceId, groupId))?.liveness).toBe("cold");
    }

    // Cancellation during the jittered pause owns the turn boundary.
    {
      const { accountId, workspaceId, groupId } = await freshWorkspace();
      const holderId = sandboxLeaseHolderIdForAttempt("activity-readiness-cancelled");
      const controller = new AbortController();
      let probes = 0;
      const replacements: string[] = [];
      const error = await resumeBoxForTurn(
        {
          db,
          settings,
          sandboxMetrics: {
            onSandboxReadinessReplacement: ({ outcome }) => replacements.push(outcome),
          },
          cancellationSignal: controller.signal,
          observability: {
            info: () => undefined,
            warn: () => controller.abort(new Error("STEER")),
          },
          freshSandboxReadinessReplacementDelayMs: () => 60_000,
          verifySpawnedSandboxReadiness: async (established, identity) => {
            probes += 1;
            throw new SandboxExecReadinessTimeoutError(established.backendId, 60_000, {
              sandboxGroupId: identity.sandboxGroupId,
              instanceId: established.instanceId,
            });
          },
        },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
        },
        "turn",
        holderId,
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SandboxExecReadinessTimeoutError);
      expect(probes).toBe(1);
      expect(replacements).toEqual(["cancelled"]);
      expect(await readRow(workspaceId, groupId)).toMatchObject({
        liveness: "cold",
        turn_holders: 0,
        instance_id: null,
      });
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(0);
    }

    // The replacement budget belongs to the turn attempt, not to one call: a
    // provisioner retry after the attempt spent it never creates a third box.
    {
      const { accountId, workspaceId, groupId } = await freshWorkspace();
      const holderId = sandboxLeaseHolderIdForAttempt("activity-readiness-budget");
      const budget = createFreshSandboxReadinessReplacementBudget();
      const replacements: string[] = [];
      const probedInstances: string[] = [];
      const call = () =>
        resumeBoxForTurn(
          {
            db,
            settings,
            sandboxMetrics: {
              onSandboxReadinessReplacement: ({ outcome }) => replacements.push(outcome),
            },
            freshSandboxReadinessReplacementBudget: budget,
            freshSandboxReadinessReplacementDelayMs: () => 0,
            verifySpawnedSandboxReadiness: async (established, identity) => {
              probedInstances.push(established.instanceId);
              throw new SandboxExecReadinessTimeoutError(established.backendId, 60_000, {
                sandboxGroupId: identity.sandboxGroupId,
                instanceId: established.instanceId,
              });
            },
          },
          {
            accountId,
            workspaceId,
            sandboxGroupId: groupId,
            sessionId: groupId,
            backend: "local",
          },
          "turn",
          holderId,
        ).catch((caught: unknown) => caught);
      expect(await call()).toBeInstanceOf(SandboxExecReadinessTimeoutError);
      expect(probedInstances).toHaveLength(2);
      expect(budget.remaining).toBe(0);
      expect(await call()).toBeInstanceOf(SandboxExecReadinessTimeoutError);
      expect(probedInstances).toHaveLength(3);
      expect(replacements).toEqual(["failed_again", "budget_spent"]);
      expect(await readRow(workspaceId, groupId)).toMatchObject({
        liveness: "cold",
        turn_holders: 0,
        instance_id: null,
      });
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(0);
    }
  }, 60_000);

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("(1u) an archive-restored fresh box that misses readiness is replaced by re-rematerializing the same revision", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    const seed = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: groupId,
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    });
    let verifiedArchive: Awaited<ReturnType<typeof captureVerifiedWorkspaceArchive>>;
    try {
      const write = await (
        seed.session as {
          exec: (args: { cmd: string }) => Promise<{ exitCode: number }>;
        }
      ).exec({ cmd: "printf 'restored-before-replacement' > /workspace/replaced.txt" });
      expect(write.exitCode).toBe(0);
      verifiedArchive = await captureVerifiedWorkspaceArchive(seed.session);
    } finally {
      await dropSession(seed);
    }
    const revision = verifiedArchive.descriptor.revision;
    await admin.unsafe(
      `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 5, 0, 0, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
      [
        accountId,
        workspaceId,
        groupId,
        JSON.stringify({
          backendId: "unix_local",
          sessionState: {
            workspaceArchive: verifiedArchive.base64,
            workspaceArchiveMeta: verifiedArchive.descriptor,
          },
        }),
      ],
    );

    const holderId = sandboxLeaseHolderIdForAttempt("activity-restored-readiness-replace");
    const probes: Array<{
      origin: string;
      instanceId: string;
      restoredRevision: string | null;
      leaseEpoch: number;
      rematerializationId: string | null;
      selectedRevision: string | null;
      restoreStatus: string;
    }> = [];
    let between: Awaited<ReturnType<typeof readLease>> = null;
    const replacements: string[] = [];
    const resumed = await resumeBoxForTurn(
      {
        db,
        settings,
        sandboxMetrics: {
          onSandboxReadinessReplacement: ({ outcome }) => replacements.push(outcome),
        },
        freshSandboxReadinessReplacementDelayMs: async () => {
          between = await readLease(db, workspaceId, groupId);
          return 0;
        },
        verifySpawnedSandboxReadiness: async (established, identity) => {
          const lease = await readLease(db, workspaceId, groupId);
          probes.push({
            origin: established.origin,
            instanceId: established.instanceId,
            restoredRevision: established.restoredArchive?.revision ?? null,
            leaseEpoch: lease!.leaseEpoch,
            rematerializationId: lease!.recovery.restore.rematerializationId,
            selectedRevision: lease!.recovery.restore.selectedRevision,
            restoreStatus: lease!.recovery.restore.status,
          });
          if (probes.length === 1) {
            throw new SandboxExecReadinessTimeoutError(established.backendId, 60_000, {
              sandboxGroupId: identity.sandboxGroupId,
              instanceId: established.instanceId,
            });
          }
        },
      },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
        os: "linux",
      },
      "turn",
      holderId,
    );
    try {
      expect(probes).toHaveLength(2);
      for (const probe of probes) {
        expect(probe.origin).toBe("restored");
        expect(probe.restoredRevision).toBe(revision);
        expect(probe.selectedRevision).toBe(revision);
      }
      expect(probes[1]!.instanceId).not.toBe(probes[0]!.instanceId);
      expect(probes[1]!.leaseEpoch).toBeGreaterThan(probes[0]!.leaseEpoch);
      expect(probes[1]!.rematerializationId).not.toBe(probes[0]!.rematerializationId);
      // In between, the failed rematerialization is a retryable degradation of
      // the same durable revision, which is exactly what re-admits a spawner.
      expect(between).toMatchObject({
        liveness: "cold",
        instanceId: null,
        turnHolders: 0,
        recovery: {
          archive: { status: "available", current: { revision } },
          restore: {
            status: "degraded",
            retryable: true,
            rematerializationId: probes[0]!.rematerializationId,
            selectedRevision: revision,
          },
        },
      });
      expect(replacements).toEqual(["replaced"]);
      const read = await (
        resumed.established.session as {
          exec: (args: { cmd: string }) => Promise<{ stdout: string; exitCode: number }>;
        }
      ).exec({ cmd: "cat /workspace/replaced.txt" });
      expect(read).toMatchObject({ exitCode: 0, stdout: "restored-before-replacement" });
      const warm = await readLease(db, workspaceId, groupId);
      expect(warm).toMatchObject({
        liveness: "warm",
        instanceId: probes[1]!.instanceId,
        leaseEpoch: resumed.leaseEpoch,
        recovery: {
          restore: { status: "ready", selectedRevision: revision },
          workspace: { status: "ready", verifiedRevision: revision },
        },
      });
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  test("(1a) an eager cancellation release can be followed by the exact writer-drained settlement", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "exercise staged turn release",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await initializeSessionStartAtomically(db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `staged-release-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") {
      throw new Error(`Staged release fixture did not claim its turn: ${claim.reason}`);
    }
    const holderId = sandboxLeaseHolderIdForAttempt(attemptId);
    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        sessionId: session.id,
        backend: "local",
        os: "linux",
      },
      "turn",
      holderId,
    );
    try {
      const admission = await advanceWorkspaceGeneration(db, {
        accountId,
        workspaceId,
        sessionId: session.id,
        turnId: claim.turn.id,
        executionGeneration: claim.turn.executionGeneration,
        attemptId,
        holderId,
        sandboxGroupId: session.sandboxGroupId,
        expectedEpoch: resumed.leaseEpoch,
        expectedInstanceId: resumed.established.instanceId,
        operation: "stagedReleaseFixture",
      });

      await resumed.release();
      const [fenced] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
        select provider_outcome, settled_at
        from sandbox_workspace_mutation_admissions
        where id = ${admission.id}`;
      expect(fenced).toEqual({ provider_outcome: null, settled_at: null });

      // The same release closure must not treat the eager call as terminal. Its
      // proof-bearing stage retries the idempotent holder release and settles
      // the exact admission after physical writer quiescence.
      await resumed.release({ workspaceWritersQuiesced: true });
      const [settled] = await admin<{ provider_outcome: string | null; settled_at: Date | null }[]>`
        select provider_outcome, settled_at
        from sandbox_workspace_mutation_admissions
        where id = ${admission.id}`;
      expect(settled?.provider_outcome).toBe("rejected");
      expect(settled?.settled_at).not.toBeNull();
    } finally {
      await resumed.release({ workspaceWritersQuiesced: true }).catch(() => undefined);
      await dropSession(resumed.established);
    }
  }, 60_000);

  test("(2) a second turn ATTACHES to the same warm box (refcount fans in, ONE box)", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    const first = await resumeBoxForTurn(
      { db, settings },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "local" },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-A"),
    );
    const second = await resumeBoxForTurn(
      { db, settings },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "local" },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-B"),
    );
    try {
      // Both resolved against the SAME warm lease; the second attached (same
      // epoch — no re-spawn). refcount fanned in to 2 turn holders.
      expect(first.leaseEpoch).toBe(second.leaseEpoch);
      const row = await readRow(workspaceId, groupId);
      expect(row?.liveness).toBe("warm");
      expect(row?.turn_holders).toBe(2);
      expect(row?.refcount).toBe(2);
    } finally {
      await first.release();
      await second.release();
      await dropSession(first.established);
      await dropSession(second.established);
    }
    // both released -> draining.
    const row = await readRow(workspaceId, groupId);
    expect(row?.liveness).toBe("draining");
  }, 60_000);

  test("(2a) an attached Modal lease whose command router is terminal retires the exact warm epoch before agent execution", async () => {
    if (!available) return;
    const settings = testSettings({
      ...settingsFor(true),
      sandboxBackend: "modal",
    });
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const instanceId = "sb-terminal";
    const leaseEpoch = 7;
    const resumeState = {
      backendId: "modal",
      sessionState: {
        providerState: { sandboxId: instanceId },
      },
    };
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, instance_id, backend, lease_epoch,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${groupId}, 'warm', 0,
        0, 0, ${instanceId}, 'modal', ${leaseEpoch},
        'modal', ${JSON.stringify(resumeState)}::jsonb, now() + interval '60 seconds'
      )`;

    const lost: Array<{ instanceId: string; leaseEpoch: number }> = [];
    await expect(
      resumeBoxForTurn(
        {
          db,
          settings,
          establishAttachedSandbox: async () => ({
            client: {},
            session: {},
            sessionState: resumeState.sessionState,
            instanceId,
            backendId: "modal",
            origin: "resumed",
          }),
          verifyAttachedSandboxReadiness: async () => {
            throw new Error(`Modal sandbox ${instanceId} is no longer running.`);
          },
          onSandboxLost: async (event) => {
            lost.push({
              instanceId: event.instanceId,
              leaseEpoch: event.leaseEpoch,
            });
          },
        },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "modal",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-terminal"),
      ),
    ).rejects.toBeInstanceOf(SandboxLeaseInstanceLostError);

    expect(lost).toEqual([{ instanceId, leaseEpoch: leaseEpoch + 1 }]);
    expect(await readRow(workspaceId, groupId)).toMatchObject({
      liveness: "cold",
      refcount: 0,
      turn_holders: 0,
      lease_epoch: leaseEpoch + 1,
      instance_id: null,
      resume_backend_id: "modal",
    });
    expect(
      await holderCount(workspaceId, groupId, sandboxLeaseHolderIdForAttempt("activity-terminal")),
    ).toBe(0);
  }, 60_000);

  test("(2aa) logical attempt cancellation releases a holder while provider attach is still unresolved", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const keeper = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("cancellation-keeper"),
    );
    const cancelledHolderId = sandboxLeaseHolderIdForAttempt("cancelled-provider-attach");
    const cancellation = new AbortController();
    let resolveAttach: ((value: typeof keeper.established) => void) | undefined;
    const attach = new Promise<typeof keeper.established>((resolve) => {
      resolveAttach = resolve;
    });
    const pending = resumeBoxForTurn(
      {
        db,
        settings,
        cancellationSignal: cancellation.signal,
        establishAttachedSandbox: async () => await attach,
        verifyAttachedSandboxReadiness: async () => undefined,
      },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
      },
      "turn",
      cancelledHolderId,
    );

    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await holderCount(workspaceId, groupId, cancelledHolderId)) === 1) break;
        await Bun.sleep(10);
      }
      expect(await holderCount(workspaceId, groupId, cancelledHolderId)).toBe(1);

      cancellation.abort(new Error("TURN_ATTEMPT_FINALIZED"));
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await holderCount(workspaceId, groupId, cancelledHolderId)) === 0) break;
        await Bun.sleep(10);
      }
      expect(await holderCount(workspaceId, groupId, cancelledHolderId)).toBe(0);

      resolveAttach?.(keeper.established);
      await expect(pending).rejects.toThrow("TURN_ATTEMPT_FINALIZED");
      expect(await holderCount(workspaceId, groupId, cancelledHolderId)).toBe(0);
    } finally {
      resolveAttach?.(keeper.established);
      await pending.catch(() => undefined);
      await keeper.release();
      await dropSession(keeper.established);
    }
  }, 60_000);

  // Production 2026-10-05: a rolling worker shutdown cancelled spawners mid
  // establish. Once a box is published warm it is the group's workspace; the
  // dying attempt must only drop its holder so the replacement attempt resumes
  // the same provider box by exact id.
  test("(2ac) cancellation after warm publication keeps the box for the replacement attempt", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const dyingHolderId = sandboxLeaseHolderIdForAttempt("shutdown-after-publish");
    const cancellation = new AbortController();
    const lifecycleCalls: string[] = [];
    let created: EstablishedSandboxSession | null = null;
    const ids = {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      sessionId: groupId,
      backend: "local" as const,
    };
    const dying = resumeBoxForTurn(
      {
        db,
        settings,
        cancellationSignal: cancellation.signal,
        verifySpawnedSandboxReadiness: async (established) => {
          created = established;
          const session = established.session as Record<string, unknown>;
          for (const method of ["stop", "shutdown", "delete", "preStop"]) {
            const original = session[method];
            if (typeof original !== "function") continue;
            session[method] = async (...args: unknown[]) => {
              lifecycleCalls.push(method);
              return await (original as (...a: unknown[]) => Promise<unknown>).apply(session, args);
            };
          }
        },
        onSpawnedSandboxPublished: () => {
          cancellation.abort(new Error("WORKER_SHUTDOWN"));
        },
      },
      ids,
      "turn",
      dyingHolderId,
    );
    await expect(dying).rejects.toThrow("WORKER_SHUTDOWN");
    expect(created).not.toBeNull();
    const createdInstanceId = created!.instanceId;
    // The published box was neither terminated nor rolled back.
    expect(lifecycleCalls).toEqual([]);
    const afterShutdown = await readRow(workspaceId, groupId);
    expect(["warm", "draining"]).toContain(afterShutdown!.liveness);
    expect(afterShutdown!.instance_id).toBe(createdInstanceId);
    expect(await holderCount(workspaceId, groupId, dyingHolderId)).toBe(0);

    const replacementHolderId = sandboxLeaseHolderIdForAttempt("shutdown-replacement");
    const replacement = await resumeBoxForTurn(
      { db, settings, verifyAttachedSandboxReadiness: async () => undefined },
      ids,
      "turn",
      replacementHolderId,
    );
    try {
      expect(replacement.established.instanceId).toBe(createdInstanceId);
      expect(replacement.leaseEpoch).toBe(afterShutdown!.lease_epoch);
      const recovery = (await readLease(db, workspaceId, groupId))!.recovery;
      expect(recovery.restore.status).not.toBe("unrecoverable");
    } finally {
      await replacement.release();
      await dropSession(replacement.established);
      if (created) await dropSession(created);
    }
  }, 60_000);

  test("(2ad) a cancelled warming waiter stops polling instead of waiting out the warming budget", async () => {
    if (!available) return;
    const settings = testSettings({
      ...settingsFor(true),
      sandboxWarmingTimeoutMs: 600_000,
    });
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const ids = {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      sessionId: groupId,
      backend: "local" as const,
    };
    let releaseSpawner: (() => void) | undefined;
    const spawnerGate = new Promise<void>((resolve) => {
      releaseSpawner = resolve;
    });
    let spawnerReachedReadiness: (() => void) | undefined;
    const spawnerAtReadiness = new Promise<void>((resolve) => {
      spawnerReachedReadiness = resolve;
    });
    const spawner = resumeBoxForTurn(
      {
        db,
        settings,
        verifySpawnedSandboxReadiness: async () => {
          spawnerReachedReadiness?.();
          await spawnerGate;
        },
      },
      ids,
      "turn",
      sandboxLeaseHolderIdForAttempt("slow-spawner"),
    );
    await spawnerAtReadiness;
    const cancellation = new AbortController();
    const waiterHolderId = sandboxLeaseHolderIdForAttempt("cancelled-waiter");
    const waiter = resumeBoxForTurn(
      { db, settings, cancellationSignal: cancellation.signal },
      ids,
      "turn",
      waiterHolderId,
    );
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await holderCount(workspaceId, groupId, waiterHolderId)) === 1) break;
        await Bun.sleep(10);
      }
      const abortedAt = performance.now();
      cancellation.abort(new Error("WORKER_SHUTDOWN"));
      await expect(waiter).rejects.toThrow("WORKER_SHUTDOWN");
      expect(performance.now() - abortedAt).toBeLessThan(5_000);
      expect(await holderCount(workspaceId, groupId, waiterHolderId)).toBe(0);
    } finally {
      releaseSpawner?.();
      const resumed = await spawner;
      await resumed.release();
      await dropSession(resumed.established);
      await waiter.catch(() => undefined);
    }
  }, 60_000);

  test("(2ab) owning attempt cancellation aborts native Modal readiness before returning a warm session", async () => {
    if (!available) return;
    const settings = testSettings({ ...settingsFor(true), sandboxBackend: "modal" });
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const instanceId = "sb-readiness-cancellation";
    const leaseEpoch = 7;
    const holderId = sandboxLeaseHolderIdForAttempt("cancelled-modal-readiness");
    const resumeState = {
      backendId: "modal",
      sessionState: { providerState: { sandboxId: instanceId } },
    };
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, instance_id, backend, lease_epoch,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${groupId}, 'warm', 0,
        0, 0, ${instanceId}, 'modal', ${leaseEpoch},
        'modal', ${JSON.stringify(resumeState)}::jsonb, now() + interval '60 seconds'
      )`;
    const cancellation = new AbortController();
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let probeAborted = false;
    const pending = resumeBoxForTurn(
      {
        db,
        settings,
        cancellationSignal: cancellation.signal,
        establishAttachedSandbox: async () => ({
          client: {},
          instanceId,
          backendId: "modal",
          sessionState: resumeState.sessionState,
          session: {
            verifyExecReadiness: (signal: AbortSignal) =>
              new Promise<number>((_resolve, reject) => {
                const abort = () => {
                  probeAborted = true;
                  reject(signal.reason);
                };
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
                enter();
              }),
            execCommand: async () => {
              throw new Error("SDK readiness must not execute");
            },
          },
        }),
      },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "modal" },
      "turn",
      holderId,
    );
    const result = pending.catch((caught) => caught);
    try {
      await entered;
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
      cancellation.abort(new Error("TURN_ATTEMPT_FINALIZED_DURING_READINESS"));
      expect((await result).message).toContain("TURN_ATTEMPT_FINALIZED_DURING_READINESS");
      expect(probeAborted).toBe(true);
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(0);
      expect(await readRow(workspaceId, groupId)).toMatchObject({
        liveness: "draining",
        lease_epoch: leaseEpoch,
        instance_id: instanceId,
      });
    } finally {
      cancellation.abort();
      await result;
    }
  }, 60_000);

  test("(2b) concurrent observers of one missing warm instance elect exactly one replacement owner", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const oldInstanceId = "box-dead";
    const oldEpoch = 7;
    const archive = Buffer.from("durable-workspace").toString("base64");
    const archiveDescriptor = testArchiveDescriptor(archive, 1_900_000_000_003);
    const resumeState = JSON.stringify({
      backendId: "unix_local",
      sessionState: {
        providerState: { instanceId: oldInstanceId },
        workspaceArchive: archive,
        workspaceArchiveMeta: archiveDescriptor,
      },
    });
    const [lease] = await admin<{ id: string }[]>`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, instance_id, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${groupId}, 'warm', 10,
        10, 0, ${oldInstanceId}, 'local', ${oldEpoch},
        0, 0,
        'unix_local', ${resumeState}::text::jsonb, now() + interval '60 seconds'
      ) returning id`;
    for (let index = 0; index < 10; index += 1) {
      await admin`
        insert into sandbox_lease_holders (
          account_id, workspace_id, lease_id, kind, holder_id, last_heartbeat_at
        ) values (
          ${accountId}, ${workspaceId}, ${lease!.id}, 'turn',
          ${sandboxLeaseHolderIdForAttempt(`observer-${index}`)}, now()
        )`;
    }

    const marks = await Promise.all(
      Array.from({ length: 10 }, () =>
        markWarmLeaseInstanceLost(db, {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          expectedEpoch: oldEpoch,
          expectedInstanceId: oldInstanceId,
        }),
      ),
    );
    expect(marks.filter((result) => result.status === "marked")).toHaveLength(1);
    expect(marks.filter((result) => result.status === "stale")).toHaveLength(9);

    const [retired] = await admin<
      {
        liveness: string;
        lease_epoch: number;
        instance_id: string | null;
        refcount: number;
        archive: string | null;
        dead_id: string | null;
      }[]
    >`
      select liveness, lease_epoch, instance_id, refcount,
             resume_state #>> '{sessionState,workspaceArchive}' as archive,
             resume_state #>> '{sessionState,providerState,instanceId}' as dead_id
      from sandbox_leases
      where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
    expect(retired).toMatchObject({
      liveness: "cold",
      lease_epoch: oldEpoch + 1,
      instance_id: null,
      refcount: 10,
      archive,
      dead_id: null,
    });

    const admissions = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        acquireLease(db, {
          computePolicy: "unbounded_test_fixture",
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          kind: "turn",
          holderId: sandboxLeaseHolderIdForAttempt(`replacement-${index}`),
          backend: "local",
          leaseTtlMs: settings.sandboxLeaseTtlMs,
          warmingLeaseTtlMs: settings.sandboxWarmingTimeoutMs,
        }),
      ),
    );
    expect(admissions.filter((result) => result.role === "spawner")).toHaveLength(1);
    expect(admissions.filter((result) => result.role === "attached")).toHaveLength(9);
    const winner = admissions.find((result) => result.role === "spawner")!;
    const rematerializationId = crypto.randomUUID();
    const begun = await beginSandboxRematerialization(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: winner.lease.leaseEpoch,
      rematerializationId,
    });
    expect(begun.status).toBe("started");
    const verifying = await markSandboxRestoreVerifying(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: winner.lease.leaseEpoch,
      rematerializationId,
    });
    expect(verifying.wrote).toBe(true);
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: winner.lease.leaseEpoch,
      instanceId: "box-replacement",
      resumeBackendId: "unix_local",
      resumeState: {
        backendId: "unix_local",
        sessionState: { providerState: { instanceId: "box-replacement" } },
      },
      rematerialization: {
        id: rematerializationId,
        verifiedRevision: archiveDescriptor.revision,
      },
      leaseTtlMs: settings.sandboxLeaseTtlMs,
    });
    expect(committed.committed).toBe(true);
    expect(committed.lease?.instanceId).toBe("box-replacement");
  }, 60_000);

  test("attached warm row with an instance but no resume_state fails closed and preserves the keeper", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const keeperId = sandboxLeaseHolderIdForAttempt("keeper-null-resume");
    const acquired = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "turn",
      holderId: keeperId,
      subjectId: groupId,
      backend: "local",
      leaseTtlMs: settings.sandboxLeaseTtlMs,
    });
    expect(acquired.role).toBe("spawner");
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: acquired.lease.leaseEpoch,
      instanceId: "box-null-resume",
      resumeBackendId: "unix_local",
      resumeState: null,
      leaseTtlMs: settings.sandboxLeaseTtlMs,
    });
    expect(committed.committed).toBe(true);

    let caught: unknown;
    try {
      await resumeBoxForTurn(
        { db, settings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("attached-null-resume"),
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SandboxResumeStateUnavailableError);
    const after = await readRow(workspaceId, groupId);
    expect(after).toMatchObject({
      liveness: "warm",
      refcount: 1,
      turn_holders: 1,
      viewer_holders: 0,
      lease_epoch: committed.lease!.leaseEpoch,
      instance_id: "box-null-resume",
    });
    expect(await holderCount(workspaceId, groupId, keeperId)).toBe(1);
  }, 60_000);

  test("(3) epoch fence on the HEARTBEAT path: a re-establish bumps lease_epoch -> the stale holder's heartbeat is rejected (self-evicts)", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    // Stand up a warm lease via a turn holder (the legit holder).
    const resumed = await resumeBoxForTurn(
      { db, settings },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "local" },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-live"),
    );
    const liveEpoch = resumed.leaseEpoch;

    // The legit holder's heartbeat at the LIVE epoch succeeds.
    const okBefore = await heartbeatLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "turn",
      holderId: sandboxLeaseHolderIdForAttempt("activity-live"),
      leaseTtlMs: settings.sandboxLeaseTtlMs,
      expectedEpoch: liveEpoch,
    });
    expect(okBefore).toBe(true);

    // Force a re-establish: drive the lease cold->warming->warm again to bump the
    // epoch (simulating a rollover/re-establish on a NEW box). We acquire as a
    // viewer to push warming, then commit warm with the observed epoch -> epoch++.
    await admin`update sandbox_leases set liveness='cold', refcount=0, turn_holders=0, viewer_holders=0
                where workspace_id=${workspaceId} and sandbox_group_id=${groupId}`;
    await admin`delete from sandbox_lease_holders
                where lease_id = (select id from sandbox_leases where workspace_id=${workspaceId} and sandbox_group_id=${groupId})`;
    const reacquire = await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "turn",
      holderId: sandboxLeaseHolderIdForAttempt("activity-new"),
      backend: "local",
      leaseTtlMs: settings.sandboxLeaseTtlMs,
    });
    expect(reacquire.role).toBe("spawner");
    const commit = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: reacquire.lease.leaseEpoch,
      instanceId: "box-new",
      resumeBackendId: "unix_local",
      leaseTtlMs: settings.sandboxLeaseTtlMs,
    });
    expect(commit.committed).toBe(true);
    const newEpoch = commit.lease!.leaseEpoch;
    expect(newEpoch).toBeGreaterThan(liveEpoch);

    // The OLD holder's heartbeat at the STALE epoch is now FENCED (false) — the
    // re-established epoch fenced the dead handle/URL. (The holder row may still
    // exist, but the lease-epoch CAS rejects the TTL refresh.)
    const okAfter = await heartbeatLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "turn",
      holderId: sandboxLeaseHolderIdForAttempt("activity-new"),
      leaseTtlMs: settings.sandboxLeaseTtlMs,
      expectedEpoch: liveEpoch,
    });
    expect(okAfter).toBe(false);

    // A heartbeat at the CURRENT epoch still works (liveness proof).
    const okCurrent = await heartbeatLeaseHolder(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "turn",
      holderId: sandboxLeaseHolderIdForAttempt("activity-new"),
      leaseTtlMs: settings.sandboxLeaseTtlMs,
      expectedEpoch: newEpoch,
    });
    expect(okCurrent).toBe(true);

    await dropSession(resumed.established);
  }, 60_000);

  test("slow shared creator yields a recoverable wait and later attaches to the same box", async () => {
    if (!available) return;
    const settings = testSettings({ ...settingsFor(true), sandboxWarmingTimeoutMs: 25 });
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const ids = {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      sessionId: groupId,
      backend: "local" as const,
    };
    let unblock!: () => void;
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const reached = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const creator = resumeBoxForTurn(
      {
        db,
        settings,
        verifySpawnedSandboxReadiness: async () => {
          ready();
          await gate;
        },
      },
      ids,
      "turn",
      sandboxLeaseHolderIdForAttempt("slow-owner"),
    );
    await reached;
    let attached: Awaited<ReturnType<typeof resumeBoxForTurn>> | undefined;
    try {
      const waiter = sandboxLeaseHolderIdForAttempt("slow-sibling");
      await expect(resumeBoxForTurn({ db, settings }, ids, "turn", waiter)).rejects.toMatchObject({
        name: "SandboxLeaseTransitionError",
        reason: "provider_recovery_in_progress",
        liveness: "warming",
      });
      expect(await holderCount(workspaceId, groupId, waiter)).toBe(0);
      expect((await readRow(workspaceId, groupId))?.liveness).toBe("warming");
      unblock();
      const owner = await creator;
      attached = await resumeBoxForTurn({ db, settings }, ids, "turn", waiter);
      expect(attached.established.instanceId).toBe(owner.established.instanceId);
      expect(attached.leaseEpoch).toBe(owner.leaseEpoch);
    } finally {
      unblock();
      await attached?.release();
      const owner = await creator;
      await owner.release();
      await dropSession(owner.established);
    }
  }, 60_000);

  test("(3b) bounded warming wait releases its holder and cannot keep an abandoned owner alive", async () => {
    if (!available) return;
    const settings = testSettings({
      ...settingsFor(true),
      sandboxWarmingTimeoutMs: 25,
      sandboxLeaseWarmingTtlMs: 60_000,
    });
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${groupId}, 'warming', 0, 0, 0,
        'local', 3, now() + interval '60 seconds'
      )`;

    await expect(
      resumeBoxForTurn(
        { db, settings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-timeout"),
      ),
    ).rejects.toThrow(SandboxLeaseTransitionError);

    await expect(
      resumeBoxForTurn(
        { db, settings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-timeout-message"),
      ),
    ).rejects.toThrow(
      /Sandbox lifecycle transition still in progress.*provider_recovery_in_progress/,
    );

    expect(
      await holderCount(workspaceId, groupId, sandboxLeaseHolderIdForAttempt("activity-timeout")),
    ).toBe(0);
    expect(
      await holderCount(
        workspaceId,
        groupId,
        sandboxLeaseHolderIdForAttempt("activity-timeout-message"),
      ),
    ).toBe(0);
    const row = await readRow(workspaceId, groupId);
    expect(row?.liveness).toBe("warming");
    // A waiter has no authority to refresh a dead creator's warming expiry.
    await admin`update sandbox_leases set expires_at = now() - interval '1 second'
      where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
    const reaped = await reapStaleLeaseHolders(db, {
      workspaceId,
      viewerHolderTtlMs: 60_000,
      turnHolderTtlMs: 60_000,
      idleGraceMs: 0,
    });
    expect(reaped.warmingReset).toBe(1);
    expect((await readRow(workspaceId, groupId))?.liveness).toBe("cold");
    const successor = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("after-owner-loss"),
    );
    try {
      expect(successor.leaseEpoch).toBeGreaterThan(3);
      expect((await readRow(workspaceId, groupId))?.liveness).toBe("warm");
    } finally {
      await successor.release();
      await dropSession(successor.established);
    }
  }, 60_000);

  // FINDING 3: turn spawner must prefer the lease's resume_state archive.
  // Before the fix the worker TURN spawner always passed the session _sandbox
  // `envelope` to establishSandboxSessionFromEnvelope, ignoring the LEASE's
  // resume_state. After a drain->cold, the archive lives on the LEASE
  // (confirmDrainCold preserves a minimal archive-only envelope). A turn-first
  // re-warm would therefore spawn an EMPTY box instead of hydrating /workspace.
  // The fix: use `acquired.lease.resumeState ?? envelope` (mirrors channel-a.ts).
  //
  // Legacy archive bytes without revision/hash/tree metadata are not a durable
  // selected revision. The lease must remain cold+degraded and no clean provider
  // replacement may be exposed.
  test("(F3) an unverified lease archive is typed degraded with no clean fallback", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    // Pre-insert a cold lease whose resume_state carries an archive-only envelope
    // (the shape confirmDrainCold produces). The lease is cold with epoch 5.
    // The session envelope (getSandboxSessionEnvelope) returns null for a bare
    // groupId with no sessions row — so the spawner's `envelope` is null, and
    // the only source of the archive is the lease's resume_state.
    const ARCHIVE_B64 = Buffer.from("WORKSPACE_ARCHIVE_TURN_RESUME_TEST").toString("base64");
    const archiveOnlyEnvelope = {
      backendId: "unix_local",
      sessionState: { workspaceArchive: ARCHIVE_B64 },
    };
    // Use the same text->jsonb cast pattern as insertLease (the postgres.js driver
    // sends the interpolated value as a text parameter; ::text::jsonb casts it
    // server-side so postgres parses it as a jsonb object, not a scalar string).
    const archiveEnvelopeJson = JSON.stringify(archiveOnlyEnvelope);
    await admin.unsafe(
      `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 5, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
      [accountId, workspaceId, groupId, archiveEnvelopeJson],
    );

    let recoveryError: unknown;
    try {
      await resumeBoxForTurn(
        { db, settings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-f3"),
      );
    } catch (error) {
      recoveryError = error;
    }
    expect(recoveryError).toBeInstanceOf(SandboxLeaseRecoveryBlockedError);
    expect(recoveryError).toMatchObject({ code: "restore_degraded", leaseEpoch: 5 });

    const [archiveRow] = await admin<
      { liveness: string; instance_id: string | null; archive: string | null }[]
    >`
      select liveness, instance_id,
             resume_state #>> '{sessionState,workspaceArchive}' as archive
      from sandbox_leases where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
    expect(archiveRow).toEqual({
      liveness: "cold",
      instance_id: null,
      archive: ARCHIVE_B64,
    });
  }, 60_000);

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("(F3-b) a successfully hydrated archive remains on the committed live lease", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();

    const seed = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: groupId,
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    });
    let verifiedArchive: Awaited<ReturnType<typeof captureVerifiedWorkspaceArchive>>;
    try {
      verifiedArchive = await captureVerifiedWorkspaceArchive(seed.session);
    } finally {
      await dropSession(seed);
    }

    const currentArchive = verifiedArchive.base64;
    const previousArchive = Buffer.from("previous-valid-archive-pointer").toString("base64");
    const archiveAt = "2030-03-04T05:06:07.000Z";
    const archiveEnvelopeJson = JSON.stringify({
      backendId: "unix_local",
      sessionState: {
        workspaceArchive: currentArchive,
        workspaceArchiveMeta: verifiedArchive.descriptor,
        workspaceArchivePrev: previousArchive,
        workspaceArchiveAt: archiveAt,
      },
    });
    await admin.unsafe(
      `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 8, 0, 0, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
      [accountId, workspaceId, groupId, archiveEnvelopeJson],
    );

    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
        os: "linux",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-f3-valid-archive"),
    );
    try {
      expect(resumed.established.origin).toBe("restored");
      const [archiveRow] = await admin<
        {
          current_archive: string | null;
          previous_archive: string | null;
          archive_at: string | null;
        }[]
      >`
        select resume_state #>> '{sessionState,workspaceArchive}' as current_archive,
               resume_state #>> '{sessionState,workspaceArchivePrev}' as previous_archive,
               resume_state #>> '{sessionState,workspaceArchiveAt}' as archive_at
        from sandbox_leases
        where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
      expect(archiveRow).toEqual({
        current_archive: currentArchive,
        previous_archive: previousArchive,
        archive_at: archiveAt,
      });
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("(F3-d) a lost group with no usable checkpoint rematerializes an EMPTY box for the next turn, never a legacy fallback", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId } = await freshWorkspace();
    const createManaged = (sandboxGroupId?: string) =>
      createSession(db, {
        accountId,
        workspaceId,
        initialMessage: "continue after the sandbox was lost",
        resources: [],
        metadata: {},
        model: "gpt-test",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "modal",
        ...(sandboxGroupId ? { sandboxGroupId } : {}),
      });
    const parent = await createManaged();
    const children = [
      await createManaged(parent.sandboxGroupId),
      await createManaged(parent.sandboxGroupId),
    ];

    // A verified per-session legacy archive exists. The empty-workspace
    // decision must not silently restore it under a warning that says empty.
    const seed = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: parent.id,
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    });
    let legacy: Awaited<ReturnType<typeof captureVerifiedWorkspaceArchive>>;
    try {
      const write = await (
        seed.session as {
          exec: (args: { cmd: string }) => Promise<{ exitCode: number }>;
        }
      ).exec({ cmd: "printf 'pre-loss-legacy-file' > /workspace/pre-loss.txt" });
      expect(write.exitCode).toBe(0);
      legacy = await captureVerifiedWorkspaceArchive(seed.session);
    } finally {
      await dropSession(seed);
    }
    await upsertSandboxSessionEnvelope(db, {
      accountId,
      workspaceId,
      sessionId: parent.id,
      envelope: {
        backendId: "unix_local",
        sessionState: {
          providerState: { sandboxId: "lost-provider-must-not-resume" },
          workspaceArchive: legacy.base64,
          workspaceArchiveMeta: legacy.descriptor,
        },
      },
    });
    // Exactly what confirmDrainCold commits after a box vanished before any
    // capture: provider missing, no archive, unrecoverable.
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch, workspace_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${parent.sandboxGroupId}, 'cold', 0, 0, 0,
        'modal', 11, 12, 'modal',
        ${JSON.stringify({
          backendId: "modal",
          opengeniRecovery: {
            provider: {
              status: "missing",
              instanceId: "lost-provider-must-not-resume",
              observedAt: "2026-09-25T09:10:11.000Z",
              diagnostic: "provider_not_found_before_workspace_capture",
            },
            archive: { status: "none", current: null, previous: null },
            restore: {
              status: "unrecoverable",
              rematerializationId: null,
              selectedRevision: null,
              startedAt: null,
              completedAt: "2026-09-25T09:10:11.000Z",
              failureCode: "archive_unavailable",
              retryable: false,
            },
            workspace: { status: "unrecoverable", verifiedRevision: null, verifiedAt: null },
          },
        })}::text::jsonb,
        now() + interval '60s'
      )`;

    await initializeSessionStartAtomically(db, {
      accountId,
      workspaceId,
      sessionId: parent.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: parent.id,
      workflowId: `session-${parent.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: `fresh-workspace-${crypto.randomUUID()}`,
      trigger: { kind: "next" },
      filesystemDiscontinuityProtocol: 3,
    });
    expect(claim).toMatchObject({ action: "claimed" });
    const decision = await authorizeAutomaticSandboxCheckpointRecovery(db, {
      accountId,
      workspaceId,
      sessionId: parent.id,
      attemptId,
    });
    expect(decision).toMatchObject({
      status: "authorized",
      lane: "fresh_workspace",
      reason: "archive_unavailable",
      lostAt: "2026-09-25T09:10:11.000Z",
      groupSessionCount: 3,
    });

    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: parent.sandboxGroupId,
        sessionId: parent.id,
        backend: "local",
        os: "linux",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt(attemptId),
    );
    try {
      expect(resumed.established.origin).toBe("created");
      expect(resumed.established.restoredArchive ?? null).toBeNull();
      const exec = (cmd: string) =>
        (
          resumed.established.session as {
            exec: (args: { cmd: string }) => Promise<{ stdout: string; exitCode: number }>;
          }
        ).exec({ cmd });
      expect((await exec("test -e /workspace/pre-loss.txt")).exitCode).not.toBe(0);
      expect(await exec("printf 'after-loss' > /workspace/new.txt && cat /workspace/new.txt"))
        .toMatchObject({ exitCode: 0, stdout: "after-loss" });

      const lease = await readLease(db, workspaceId, parent.sandboxGroupId);
      expect(lease).toMatchObject({
        liveness: "warm",
        leaseEpoch: resumed.leaseEpoch,
        instanceId: resumed.established.instanceId,
        recovery: {
          provider: { status: "exists" },
          archive: { status: "none" },
          restore: { status: "not_required" },
          workspace: { status: "ready" },
        },
      });
      expect(lease?.resumeState?.opengeniFreshWorkspaceRecovery).toMatchObject({
        status: "verified",
      });
      expect(JSON.stringify(lease?.resumeState)).not.toContain("lost-provider-must-not-resume");
      for (const sessionId of [parent.id, ...children.map((child) => child.id)]) {
        expect(await getSandboxRecoveryDiscontinuity(db, workspaceId, sessionId)).toContain(
          "new empty workspace",
        );
      }
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("(F3-c) a verified session fallback outranks an archive-less lease without importing its stale provider", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId } = await freshWorkspace();
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "fallback restore",
      resources: [],
      metadata: {},
      model: "gpt-test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "local",
    });

    const seed = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: session.id,
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    });
    let verifiedArchive: Awaited<ReturnType<typeof captureVerifiedWorkspaceArchive>>;
    try {
      const write = await (
        seed.session as {
          exec: (args: { cmd: string }) => Promise<{ exitCode: number; stderr?: string }>;
        }
      ).exec({
        cmd: "printf 'byte-complete-session-fallback' > /workspace/fallback-only.txt",
      });
      expect(write.exitCode).toBe(0);
      verifiedArchive = await captureVerifiedWorkspaceArchive(seed.session);
    } finally {
      await dropSession(seed);
    }

    await upsertSandboxSessionEnvelope(db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      envelope: {
        backendId: "unix_local",
        sessionState: {
          providerState: { sandboxId: "dead-provider-pointer-must-not-resume-or-import" },
          workspaceArchive: verifiedArchive.base64,
          workspaceArchiveMeta: verifiedArchive.descriptor,
        },
      },
    });
    // A non-null archive-less lease envelope previously won the `??` selection
    // and hid the session fallback, exposing a new empty workspace.
    await admin`
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        resume_backend_id, resume_state, expires_at
      ) values (
        ${accountId}, ${workspaceId}, ${session.sandboxGroupId}, 'cold', 0, 0, 0,
        'local', 11, 'unix_local',
        ${JSON.stringify({
          backendId: "unix_local",
          sessionState: { archiveLessLeaseMarker: true },
        })}::text::jsonb,
        now() + interval '60s'
      )`;

    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        sessionId: session.id,
        backend: "local",
        os: "linux",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-f3-session-fallback"),
    );
    try {
      expect(resumed.established.origin).toBe("restored");
      expect(resumed.established.restoredArchive?.revision).toBe(
        verifiedArchive.descriptor.revision,
      );
      const read = await (
        resumed.established.session as {
          exec: (args: { cmd: string }) => Promise<{ stdout: string; exitCode: number }>;
        }
      ).exec({ cmd: "cat /workspace/fallback-only.txt" });
      expect(read).toMatchObject({
        exitCode: 0,
        stdout: "byte-complete-session-fallback",
      });

      const lease = await readLease(db, workspaceId, session.sandboxGroupId);
      expect(lease?.recovery).toMatchObject({
        provider: { status: "exists" },
        archive: {
          status: "available",
          current: { revision: verifiedArchive.descriptor.revision },
        },
        restore: {
          status: "ready",
          selectedRevision: verifiedArchive.descriptor.revision,
        },
        workspace: {
          status: "ready",
          verifiedRevision: verifiedArchive.descriptor.revision,
        },
      });
      expect(lease?.archiveComplete).toBe(true);
      expect(lease?.archiveGeneration).toBe(lease?.workspaceGeneration);
      expect(JSON.stringify(lease?.resumeState)).not.toContain(
        "dead-provider-pointer-must-not-resume-or-import",
      );
      expect(lease?.resumeState).toHaveProperty(
        "sessionState.workspaceArchiveMeta.revision",
        verifiedArchive.descriptor.revision,
      );
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  test("object-storage archive refs fail closed when storage is not configured", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const capturedAtMs = 1_900_000_000_000;
    const capturedAt = new Date(capturedAtMs).toISOString();
    const sha256 = "a".repeat(64);
    const revision = `wa1:${String(capturedAtMs).padStart(13, "0")}:${sha256}`;
    const ref = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        revision,
      }),
      sha256,
      bytes: 12,
      backend: "s3-compatible",
    };
    const archiveEnvelopeJson = JSON.stringify({
      backendId: "unix_local",
      sessionState: {
        workspaceArchiveRef: ref,
        workspaceArchiveMeta: {
          version: 1,
          revision,
          archiveSha256: sha256,
          archiveBytes: 12,
          capturedAt,
          workspace: {
            algorithm: "sha256",
            sha256,
            entryCount: 1,
            fileCount: 1,
            totalFileBytes: 12,
          },
        },
      },
    });
    await admin.unsafe(
      `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 3, 0, 0, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
      [accountId, workspaceId, groupId, archiveEnvelopeJson],
    );

    let recoveryError: unknown;
    try {
      await resumeBoxForTurn(
        { db, settings },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-object-ref-no-storage"),
      );
    } catch (error) {
      recoveryError = error;
    }
    expect(recoveryError).toBeInstanceOf(WorkspaceArchiveIntegrityError);
    expect(recoveryError).toMatchObject({
      message: "workspace archive object storage is not configured",
    });
  }, 60_000);

  test("object-storage archive refs fail closed when the object is missing", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const capturedAtMs = 1_900_000_000_001;
    const capturedAt = new Date(capturedAtMs).toISOString();
    const sha256 = "b".repeat(64);
    const revision = `wa1:${String(capturedAtMs).padStart(13, "0")}:${sha256}`;
    const ref = {
      schema: "sandbox_archive_object_v1" as const,
      key: workspaceArchiveObjectKey({
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        revision,
      }),
      sha256,
      bytes: 12,
      backend: "s3-compatible",
    };
    const archiveEnvelopeJson = JSON.stringify({
      backendId: "unix_local",
      sessionState: {
        workspaceArchiveRef: ref,
        workspaceArchiveMeta: {
          version: 1,
          revision,
          archiveSha256: sha256,
          archiveBytes: 12,
          capturedAt,
          workspace: {
            algorithm: "sha256",
            sha256,
            entryCount: 1,
            fileCount: 1,
            totalFileBytes: 12,
          },
        },
      },
    });
    await admin.unsafe(
      `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 4, 0, 0, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
      [accountId, workspaceId, groupId, archiveEnvelopeJson],
    );
    const objectStorage = {
      backend: "s3-compatible",
      async putObject() {
        return;
      },
      async getObjectBytes() {
        return null;
      },
      async headObject() {
        return null;
      },
      async getObjectRange() {
        return null;
      },
      async deleteObject() {
        return;
      },
    } as unknown as ObjectStorage;

    let recoveryError: unknown;
    try {
      await resumeBoxForTurn(
        { db, settings, objectStorage },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-object-ref-missing"),
      );
    } catch (error) {
      recoveryError = error;
    }
    expect(recoveryError).toBeInstanceOf(WorkspaceArchiveIntegrityError);
    expect(String(recoveryError)).toContain("is missing");
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "object-storage archive refs rematerialize without inline base64",
    async () => {
      if (!available) return;
      const settings = settingsFor(true);
      const { accountId, workspaceId, groupId } = await freshWorkspace();

      const seed = await establishSandboxSessionFromEnvelope(settings, null, {
        sessionId: groupId,
        recovery: "create-or-restore",
        admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
        backendOverride: "local",
      });
      let verifiedArchive: Awaited<ReturnType<typeof captureVerifiedWorkspaceArchive>>;
      try {
        const write = await (
          seed.session as {
            exec: (args: { cmd: string }) => Promise<{ exitCode: number }>;
          }
        ).exec({
          cmd: "printf 'object-storage-rematerialize-ok' > /workspace/object-ref-proof.txt",
        });
        expect(write.exitCode).toBe(0);
        verifiedArchive = await captureVerifiedWorkspaceArchive(seed.session);
      } finally {
        await dropSession(seed);
      }

      const ref = {
        schema: "sandbox_archive_object_v1" as const,
        key: workspaceArchiveObjectKey({
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          revision: verifiedArchive.descriptor.revision,
        }),
        sha256: verifiedArchive.descriptor.archiveSha256,
        bytes: verifiedArchive.descriptor.archiveBytes,
        backend: "s3-compatible",
      };
      const objects = new Map<string, Uint8Array>([[ref.key, verifiedArchive.bytes]]);
      const objectStorage = {
        backend: "s3-compatible",
        async putObject() {
          return;
        },
        async getObjectBytes(key: string) {
          if (process.platform === "linux") throw new Error("whole-object restore forbidden");
          const bytes = objects.get(key);
          return bytes ? { bytes } : null;
        },
        async headObject(key: string) {
          const bytes = objects.get(key);
          return bytes ? { ContentLength: bytes.length, VersionToken: "fixture-v1" } : null;
        },
        async getObjectRange(input: {
          key: string;
          start: number;
          endInclusive: number;
          expectedVersionToken: string;
        }) {
          expect(input.expectedVersionToken).toBe("fixture-v1");
          const bytes = objects.get(input.key);
          return bytes
            ? {
                bytes: bytes.subarray(input.start, input.endInclusive + 1),
                versionToken: "fixture-v1",
              }
            : null;
        },
        async deleteObject() {
          return;
        },
      } as unknown as ObjectStorage;
      const archiveEnvelopeJson = JSON.stringify({
        backendId: "unix_local",
        sessionState: {
          workspaceArchiveRef: ref,
          workspaceArchiveMeta: verifiedArchive.descriptor,
        },
      });
      await admin.unsafe(
        `
      insert into sandbox_leases (
        account_id, workspace_id, sandbox_group_id, liveness, refcount,
        turn_holders, viewer_holders, backend, lease_epoch,
        workspace_generation, archive_generation,
        resume_backend_id, resume_state, expires_at
      ) values (
        $1, $2, $3, 'cold', 0, 0, 0,
        'local', 9, 0, 0, 'unix_local',
        $4::text::jsonb,
        now() + interval '60s'
      )`,
        [accountId, workspaceId, groupId, archiveEnvelopeJson],
      );

      const resumed = await resumeBoxForTurn(
        { db, settings, objectStorage },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: "local",
          os: "linux",
        },
        "turn",
        sandboxLeaseHolderIdForAttempt("activity-object-ref-restore"),
      );
      try {
        expect(resumed.established.origin).toBe("restored");
        const read = await (
          resumed.established.session as {
            exec: (args: { cmd: string }) => Promise<{ stdout: string; exitCode: number }>;
          }
        ).exec({ cmd: "cat /workspace/object-ref-proof.txt" });
        expect(read).toMatchObject({
          exitCode: 0,
          stdout: "object-storage-rematerialize-ok",
        });
        expect(JSON.stringify(resumed.established)).not.toContain(verifiedArchive.base64);
        const lease = await readLease(db, workspaceId, groupId);
        const sessionState =
          lease?.resumeState &&
          typeof lease.resumeState === "object" &&
          lease.resumeState !== null &&
          "sessionState" in lease.resumeState
            ? (lease.resumeState as { sessionState?: Record<string, unknown> }).sessionState
            : undefined;
        expect(sessionState?.workspaceArchive).toBeUndefined();
        expect(sessionState?.workspaceArchiveRef).toEqual(ref);
        expect(JSON.stringify(lease?.resumeState ?? {})).not.toContain(verifiedArchive.base64);
      } finally {
        await resumed.release();
        await dropSession(resumed.established);
      }
    },
    60_000,
  );

  test("(4) FLAG-OFF: the gate condition is false -> resumeBoxForTurn is NEVER invoked, so NO lease row is materialized", async () => {
    if (!available) return;
    const offSettings = settingsFor(false);
    const onSettings = settingsFor(true);
    const { workspaceId, groupId } = await freshWorkspace();

    // This is the exact gate the agent-turn activity uses. With the flag off it
    // is false, so the activity never calls resumeBoxForTurn and never touches
    // the lease — byte-for-byte today's build-and-discard.
    const gateOff = offSettings.sandboxOwnershipEnabled && "local" !== "none";
    const gateOn = onSettings.sandboxOwnershipEnabled && "local" !== "none";
    expect(gateOff).toBe(false);
    expect(gateOn).toBe(true);

    // Independent proof: nothing materialized a lease for this fresh group.
    const lease = await readLease(db, workspaceId, groupId);
    expect(lease).toBeNull();
  }, 60_000);

  // IMAGE IS SHARED STATE (B3): resumeBoxForTurn threads `image` into acquireLease.
  test("(B3-a) resumeBoxForTurn stamps the resolved image on the box it spawns", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const resumed = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
        os: "linux",
        environment: { HOME: "/workspace" },
        image: "img-A",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("activity-1"),
    );
    try {
      const warm = await readRow(workspaceId, groupId);
      expect(warm?.liveness).toBe("warm");
      expect(warm?.image).toBe("img-A");
    } finally {
      await resumed.release();
      await dropSession(resumed.established);
    }
  }, 60_000);

  test("between-turn deployment repin resumes the warm Modal group on its recorded image", async () => {
    if (!available) return;
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const pin = (byte: string) => `registry.example.com/desktop@sha256:${byte.repeat(64)}`;
    const routeForPin = async (image: string) => {
      const settings = testSettings({
        ...settingsFor(true),
        sandboxBackend: "modal",
        modalImageRef: image,
      });
      const route = await resolveSandboxRoute({
        turn: { id: "turn-1", executionGeneration: 1 } as never,
        input: { accountId, workspaceId, sessionId: groupId } as never,
        settings,
        db,
        eventing: { modelRunSettings: settings } as never,
        sandboxState: {} as never,
        media: {} as never,
        fileAuthoritySubjectId: null,
        runSettings: settings,
        logicalSandboxSettings: settings,
      });
      return { settings, route };
    };
    const before = await routeForPin(pin("a"));
    const instanceId = "sb-before-repin";
    const resumeState = {
      backendId: "modal",
      sessionState: { providerState: { sandboxId: instanceId } },
    };
    await acquireLease(db, {
      computePolicy: "unbounded_test_fixture",
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      kind: "viewer",
      holderId: "between-turn-keeper",
      backend: "modal",
      image: before.route.groupBoxImage,
      imagePolicy: before.route.groupBoxImagePolicy,
      leaseTtlMs: 60_000,
    });
    const committed = await commitWarmingToWarm(db, {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      expectedEpoch: 0,
      instanceId,
      resumeBackendId: "modal",
      resumeState,
      leaseTtlMs: 60_000,
    });
    expect(committed.committed).toBe(true);
    const resumedInstances: string[] = [];
    const resumeTurn = async (selected: typeof before, attemptId: string) =>
      await resumeBoxForTurn(
        {
          db,
          settings: selected.settings,
          establishAttachedSandbox: async (_settings, envelope, options) => {
            expect(options?.recovery).toBe("resume-only");
            expect(envelope).toMatchObject(resumeState);
            resumedInstances.push(instanceId);
            return {
              client: {},
              session: {},
              sessionState: resumeState.sessionState,
              instanceId,
              backendId: "modal",
              origin: "resumed",
            };
          },
          verifyAttachedSandboxReadiness: async () => undefined,
        },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: groupId,
          backend: selected.route.groupBoxBackend,
          image: selected.route.groupBoxImage!,
          imagePolicy: selected.route.groupBoxImagePolicy,
        },
        "turn",
        sandboxLeaseHolderIdForAttempt(attemptId),
      );
    const firstTurn = await resumeTurn(before, "turn-before-repin");
    await firstTurn.release();
    const after = await routeForPin(pin("b"));
    expect(after.route.groupBoxImage).toBe(pin("b"));
    const secondTurn = await resumeTurn(after, "turn-after-repin");
    try {
      expect(secondTurn.established.origin).toBe("resumed");
      expect(secondTurn.established.instanceId).toBe(firstTurn.established.instanceId);
      expect(secondTurn.leaseEpoch).toBe(firstTurn.leaseEpoch);
      expect(resumedInstances).toEqual([instanceId, instanceId]);
      expect(await readLease(db, workspaceId, groupId)).toMatchObject({
        liveness: "warm",
        image: pin("a"),
        instanceId,
        leaseEpoch: firstTurn.leaseEpoch,
        rotationRequestedAt: null,
        turnHolders: 1,
        viewerHolders: 1,
      });
    } finally {
      await secondTurn.release();
    }
  }, 60_000);

  test("(B3-b) resumeBoxForTurn PROPAGATES SandboxImageConflictError when another holder runs a different image", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    // A first turn warms the box on img-A and STAYS holding it (do not release).
    const keeper = await resumeBoxForTurn(
      { db, settings },
      {
        accountId,
        workspaceId,
        sandboxGroupId: groupId,
        sessionId: groupId,
        backend: "local",
        os: "linux",
        environment: { HOME: "/workspace" },
        image: "img-A",
      },
      "turn",
      sandboxLeaseHolderIdForAttempt("keeper"),
    );
    try {
      // A second holder resolving a DIFFERENT image while keeper holds -> conflict
      // propagates out of resumeBoxForTurn (the turn activity surfaces it as an
      // actionable error).
      await expect(
        resumeBoxForTurn(
          { db, settings },
          {
            accountId,
            workspaceId,
            sandboxGroupId: groupId,
            sessionId: groupId,
            backend: "local",
            os: "linux",
            environment: { HOME: "/workspace" },
            image: "img-B",
          },
          "turn",
          sandboxLeaseHolderIdForAttempt("newcomer"),
        ),
      ).rejects.toThrow(SandboxImageConflictError);
      // The box is untouched — keeper's session keeps running.
      const warm = await readRow(workspaceId, groupId);
      expect(warm?.liveness).toBe("warm");
      expect(warm?.image).toBe("img-A");
    } finally {
      await keeper.release();
      await dropSession(keeper.established);
    }
  }, 60_000);

  // The holder-liveness loop (private to resumeBoxForTurn) keeps the durable
  // holder alive from registration until release. Its only license to release
  // is holder death; a rotation-fenced lease heartbeat must NOT make it drop a
  // live holder (the staging ~61-minute box-age failure: release -> draining ->
  // reaper terminates the box under the running turn).
  async function holderHeartbeatAt(
    workspaceId: string,
    groupId: string,
    holderId: string,
  ): Promise<number | null> {
    const [r] = await admin<{ t: Date }[]>`
      select h.last_heartbeat_at as t from sandbox_lease_holders h
      join sandbox_leases l on l.id = h.lease_id
      where l.workspace_id = ${workspaceId}
        and l.sandbox_group_id = ${groupId}
        and h.holder_id = ${holderId}`;
    return r ? new Date(r.t).getTime() : null;
  }

  async function expectLoopKeepsRotationFencedHolder(
    handles: Array<{ release: () => Promise<void>; established: unknown }>,
    ids: { workspaceId: string; groupId: string },
    holderId: string,
  ): Promise<void> {
    const { workspaceId, groupId } = ids;
    // Rotation requested on the warm lease: every lease heartbeat now reports
    // holderAlive=true / leaseExtended=false. Age the holder to prove the loop
    // keeps touching it.
    await admin`
      update sandbox_leases set rotation_requested_at = now(), rotation_reason = 'provider_deadline'
      where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
    await admin`
      update sandbox_lease_holders h set last_heartbeat_at = now() - interval '1 hour'
      from sandbox_leases l
      where l.id = h.lease_id and l.workspace_id = ${workspaceId}
        and l.sandbox_group_id = ${groupId} and h.holder_id = ${holderId}`;
    const aged = await holderHeartbeatAt(workspaceId, groupId, holderId);
    expect(aged).not.toBeNull();
    // Allow a loaded CI runner to schedule the 50 ms liveness loop, while
    // retaining a bounded fail-closed proof that the heartbeat advances.
    let touched = aged;
    for (let attempt = 0; attempt < 100 && touched === aged; attempt += 1) {
      await Bun.sleep(50);
      touched = await holderHeartbeatAt(workspaceId, groupId, holderId);
    }
    expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
    expect(touched).not.toBeNull();
    expect(touched).toBeGreaterThan(aged!);
    const row = await readRow(workspaceId, groupId);
    expect(row?.liveness).toBe("warm");
    expect(row?.turn_holders).toBeGreaterThanOrEqual(1);

    // Holder death is still honored: once the holder row is gone the loop
    // releases (idempotently), recomputes the counts, and flips the lease.
    for (const other of handles.slice(1)) await other.release();
    await admin`
      delete from sandbox_lease_holders h using sandbox_leases l
      where l.id = h.lease_id and l.workspace_id = ${workspaceId}
        and l.sandbox_group_id = ${groupId} and h.holder_id = ${holderId}`;
    let drained: string | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      drained = (await readRow(workspaceId, groupId))?.liveness;
      if (drained === "draining") break;
      await Bun.sleep(20);
    }
    expect(drained).toBe("draining");
  }

  test("(2e) attached turn: a rotation-fenced heartbeat keeps the live holder; only holder death releases", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const ids = {
      accountId,
      workspaceId,
      sandboxGroupId: groupId,
      sessionId: groupId,
      backend: "local" as const,
    };
    const spawner = await resumeBoxForTurn(
      { db, settings, holderLivenessIntervalMs: 50 },
      ids,
      "turn",
      sandboxLeaseHolderIdForAttempt("rotation-spawner"),
    );
    const attachedHolderId = sandboxLeaseHolderIdForAttempt("rotation-attached");
    const attached = await resumeBoxForTurn(
      { db, settings, holderLivenessIntervalMs: 50 },
      ids,
      "turn",
      attachedHolderId,
    );
    try {
      expect(attached.leaseEpoch).toBe(spawner.leaseEpoch);
      await expectLoopKeepsRotationFencedHolder(
        [attached, spawner],
        { workspaceId, groupId },
        attachedHolderId,
      );
    } finally {
      await attached.release();
      await spawner.release();
      await dropSession(spawner.established);
      await dropSession(attached.established);
    }
  }, 60_000);

  test("(2f) spawner after warm commit: a rotation-fenced heartbeat keeps the live holder; only holder death releases", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const holderId = sandboxLeaseHolderIdForAttempt("rotation-solo-spawner");
    const spawner = await resumeBoxForTurn(
      { db, settings, holderLivenessIntervalMs: 50 },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "local" },
      "turn",
      holderId,
    );
    try {
      expect((await readRow(workspaceId, groupId))?.liveness).toBe("warm");
      await expectLoopKeepsRotationFencedHolder([spawner], { workspaceId, groupId }, holderId);
    } finally {
      await spawner.release();
      await dropSession(spawner.established);
    }
  }, 60_000);

  async function waitForHolderGone(
    workspaceId: string,
    groupId: string,
    holderId: string,
  ): Promise<number> {
    let count = -1;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      count = await holderCount(workspaceId, groupId, holderId);
      if (count === 0) break;
      await Bun.sleep(20);
    }
    return count;
  }

  test("(2g) an epoch fence (box definitively superseded) still releases the stale holder promptly", async () => {
    if (!available) return;
    const settings = settingsFor(true);
    const { accountId, workspaceId, groupId } = await freshWorkspace();
    const holderId = sandboxLeaseHolderIdForAttempt("epoch-fenced-holder");
    const spawner = await resumeBoxForTurn(
      { db, settings, holderLivenessIntervalMs: 50 },
      { accountId, workspaceId, sandboxGroupId: groupId, sessionId: groupId, backend: "local" },
      "turn",
      holderId,
    );
    try {
      expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
      // The lease epoch never regresses: a bumped epoch means the instance
      // this holder registered against was replaced (lost/re-established).
      await admin`
        update sandbox_leases set lease_epoch = lease_epoch + 1
        where workspace_id = ${workspaceId} and sandbox_group_id = ${groupId}`;
      expect(await waitForHolderGone(workspaceId, groupId, holderId)).toBe(0);
    } finally {
      await spawner.release();
      await dropSession(spawner.established);
    }
  }, 60_000);

  test.each([false, true])(
    "(2h) closed canonical holder waits only for its bounded capture: %s",
    async (capturePending) => {
      if (!available) return;
      const settings = settingsFor(true);
      const { accountId, workspaceId } = await freshWorkspace();
      const session = await createSession(db, {
        accountId,
        workspaceId,
        initialMessage: "exercise canonical holder release",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      await initializeSessionStartAtomically(db, {
        accountId,
        workspaceId,
        sessionId: session.id,
        reasoningEffortFallback: "low",
        createdEventPayload: {},
      });
      const attemptId = crypto.randomUUID();
      const claim = await claimSessionWorkForAttempt(db, workspaceId, {
        sessionId: session.id,
        workflowId: `session-${session.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: `canonical-release-${crypto.randomUUID()}`,
        trigger: { kind: "next" },
      });
      if (claim.action !== "claimed") {
        throw new Error(`Canonical release fixture did not claim its turn: ${claim.reason}`);
      }
      const holderId = sandboxLeaseHolderIdForAttempt(attemptId);
      const groupId = session.sandboxGroupId;
      const resumed = await resumeBoxForTurn(
        { db, settings, holderLivenessIntervalMs: 50 },
        {
          accountId,
          workspaceId,
          sandboxGroupId: groupId,
          sessionId: session.id,
          backend: "local",
          os: "linux",
        },
        "turn",
        holderId,
      );
      try {
        expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
        // Still the live active writer: several ticks keep the holder.
        await Bun.sleep(200);
        expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
        const source = await readLease(db, workspaceId, groupId);
        const captureId = crypto.randomUUID();
        if (capturePending) {
          const capture = await claimWorkspaceArchiveCapture(db, {
            accountId,
            workspaceId,
            sandboxGroupId: groupId,
            captureId,
            expectedEpoch: resumed.leaseEpoch,
            expectedInstanceId: source!.instanceId!,
            liveness: "warm",
            captureTimeoutMs: 60_000,
            minIntervalMs: 0,
            warmAttempt: { sessionId: session.id, turnId: claim.turn.id, attemptId, holderId },
          });
          expect(capture.status).toBe("claimed");
        }
        // The attempt closes and the turn no longer points at it (recovering
        // toward a successor attempt): the canonical holder predicate fails,
        // heartbeat reports holder_gone. Physical capture settlement, when
        // pending, must precede release of the now execution-fenced holder.
        await admin.begin(async (tx) => {
          // Drain a heartbeat admitted while the attempt was still live before
          // closing it. Otherwise its statement snapshot may legitimately commit
          // one final touch after the timestamp baseline below was read.
          await tx`select id from sandbox_leases where id = ${source!.id} for update`;

          await tx`
          update session_turn_attempts set
            state = 'closed', outcome = 'interrupted_recoverable',
            closed_at = now(), quiesced_at = now(), updated_at = now()
          where id = ${attemptId}`;
          await tx`
          update session_turns set status = 'recovering', active_attempt_id = null, updated_at = now()
          where workspace_id = ${workspaceId} and id = ${claim.turn.id}`;
        });
        if (capturePending) {
          // Cross several heartbeat ticks after closure. The loop must not defeat
          // the reaper's bounded holder protection, nor renew a closed attempt.
          const [before] = await admin`select last_heartbeat_at from sandbox_lease_holders
          where lease_id = ${source!.id} and holder_id = ${holderId}`;
          await Bun.sleep(250);
          expect(await holderCount(workspaceId, groupId, holderId)).toBe(1);
          const [after] = await admin`select last_heartbeat_at from sandbox_lease_holders
          where lease_id = ${source!.id} and holder_id = ${holderId}`;
          expect(after!.last_heartbeat_at).toEqual(before!.last_heartbeat_at);
          expect((await readRow(workspaceId, groupId))?.liveness).toBe("warm");
          expect(
            await releaseWorkspaceArchiveCapture(db, {
              accountId,
              workspaceId,
              sandboxGroupId: groupId,
              captureId,
              expectedEpoch: resumed.leaseEpoch,
              expectedInstanceId: source!.instanceId!,
            }),
          ).toBe(true);
        }
        expect(await waitForHolderGone(workspaceId, groupId, holderId)).toBe(0);
        expect((await readRow(workspaceId, groupId))?.liveness).toBe("draining");
      } finally {
        await resumed.release();
        await dropSession(resumed.established);
      }
    },
    60_000,
  );
});
