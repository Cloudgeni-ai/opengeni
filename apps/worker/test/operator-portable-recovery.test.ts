import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, randomUUID as uuid } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceArchiveObjectKey, type TarWorkspaceArchiveDescriptor } from "@opengeni/contracts";
import {
  acquireLease,
  authorizeAutomaticSandboxCheckpointRecovery,
  authorizeHistoricalSandboxCheckpointRecovery,
  beginSandboxRematerialization,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  decidePortableWorkspaceRecovery,
  previewPortableWorkspaceRecovery,
  recoverSandboxWorkspaceAsOperator,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import * as runtime from "@opengeni/runtime/sandbox";
import type { ObjectStorage } from "@opengeni/storage";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { hostShellSession } from "../../../packages/runtime/test/isolated-git-home-fixture";
import { localModalTarSession } from "../../../packages/runtime/test/local-modal-tar-fixture";
import { resumeBoxForTurn } from "../src/sandbox-resume/resume";
import { sandboxLeaseHolderIdForAttempt } from "../src/sandbox-resume/services";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const token = "test-object-version";
const size = 64 * 1024 * 1024 + 137;
let shared: SharedTestDatabase | null;
let client: DbClient;
let root: string;
let descriptor: TarWorkspaceArchiveDescriptor, old: TarWorkspaceArchiveDescriptor;
let archive: Awaited<ReturnType<typeof runtime.captureWorkspaceArchiveForStorage>>;

const sessionAt = (path: string) =>
  Object.assign(
    localModalTarSession(path),
    hostShellSession(join(root, "home"), {
      rewriteCommand: (cmd) => cmd.replaceAll("/workspace", path),
    }),
  );

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("operator-portable-recovery");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl);
  root = await mkdtemp(join(tmpdir(), "portable-recovery-"));
  const source = join(root, "source");
  await mkdir(source);
  await mkdir(join(root, "home"));
  await writeFile(join(source, "note"), "managed");
  const capture = (offset: number) =>
    runtime.captureWorkspaceArchiveForStorage(
      sessionAt(source),
      Date.now() - offset,
      { strategy: "portable_tar" },
      true,
    );
  const prior = await capture(30_000);
  old = prior.descriptor as TarWorkspaceArchiveDescriptor;
  await runtime.disposeWorkspaceArchive(prior);
  await writeFile(join(source, "note"), "retained");
  await symlink("note", join(source, "link"));
  await mkdir(join(source, "empty"));
  await writeFile(join(source, "tool"), "executable");
  await truncate(join(source, "tool"), size);
  await chmod(join(source, "tool"), 0o755);
  archive = await capture(5_000);
  if (archive.kind !== "host_spool") throw new Error("Expected streaming capture");
  descriptor = archive.descriptor as TarWorkspaceArchiveDescriptor;
  expect(descriptor.archiveBytes).toBeGreaterThan(size);
}, 180_000);
afterAll(async () => {
  if (archive) await runtime.disposeWorkspaceArchive(archive);
  if (root) await rm(root, { recursive: true, force: true });
  await client?.close();
  await shared?.release();
}, 180_000);

async function fixture(options: { providerDeadlineAgoMs?: number } = {}) {
  const admin = shared!.admin;
  const id = uuid();
  const grant = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: id,
      accountName: "test",
      workspaceExternalSource: "test",
      workspaceExternalId: id,
      workspaceName: "test",
      subjectId: `user:${id}`,
    })
  ).workspaceGrants[0]!;
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
  const create = (group?: string) =>
    createSession(client.db, {
      ...scope,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "modal",
      ...(group ? { sandboxGroupId: group } : {}),
    });
  const session = await create();
  const group = {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sandboxGroupId: session.sandboxGroupId,
  };
  const ref = (d: TarWorkspaceArchiveDescriptor) => ({
    schema: "sandbox_archive_object_v1",
    backend: "azure-blob",
    key: workspaceArchiveObjectKey({ ...group, revision: d.revision, uploadId: uuid() }),
    sha256: d.archiveSha256,
    bytes: d.archiveBytes,
  });
  const loss = {
    version: 1,
    source: "drain_probe",
    leaseId: uuid(),
    lostEpoch: 3,
    workspaceGeneration: 19,
    instanceId: `lost-${id}`,
    observedAt: new Date().toISOString(),
    providerDeadlineAt: new Date(
      Date.now() - (options.providerDeadlineAgoMs ?? 1000),
    ).toISOString(),
  };
  const managed = {
    workspaceArchiveMeta: old,
    workspaceArchiveRef: ref(old),
    workspaceArchivePrevMeta: old,
    workspaceArchivePrevRef: ref(old),
  };
  const resume = {
    backendId: "modal",
    sessionState: managed,
    opengeniProviderLoss: loss,
    opengeniRecovery: {
      provider: {
        status: "missing",
        instanceId: loss.instanceId,
        observedAt: loss.observedAt,
        diagnostic: "provider_not_found_before_workspace_capture",
      },
      restore: { status: "degraded", retryable: false, failureCode: "archive_generation_mismatch" },
      workspace: { status: "degraded" },
    },
  };
  await admin`insert into sandbox_leases (id,account_id,workspace_id,sandbox_group_id,backend,liveness,lease_epoch,workspace_generation,archive_generation,resume_backend_id,resume_state,expires_at) values (${loss.leaseId},${group.accountId},${group.workspaceId},${group.sandboxGroupId},'modal','cold',4,19,7,'modal',${admin.json(resume)},now())`;
  const input = { ...scope, sessionId: session.id };
  const preview = async () => (await previewPortableWorkspaceRecovery(client.db, input))!;
  const { target, members } = await preview();
  const selection = {
    ...input,
    target,
    members,
    action: "select",
    operationId: uuid(),
    reason: "Recover independent copy",
    acceptConcurrentGap: true,
    verifiedReadback: true,
    compatibleReaders: true,
    source: {
      leaseId: loss.leaseId,
      leaseEpoch: loss.lostEpoch,
      workspaceGeneration: loss.workspaceGeneration,
      instanceId: loss.instanceId,
    },
    descriptor,
    ref: ref(descriptor),
    versionTokenSha256: sha(token),
  };
  const decide = (overrides: Record<string, unknown> = {}) =>
    decidePortableWorkspaceRecovery(client.db, { ...selection, ...overrides });
  const inspect = async () =>
    (
      await admin`select liveness,lease_epoch,instance_id,resume_state,workspace_generation,archive_generation,provider_create_attempt,(select count(*)::int from audit_events where target_id=${group.sandboxGroupId} and action='sandbox.portable_copy.verified') as verified from sandbox_leases where id=${loss.leaseId}`
    )[0]!;
  const claim = (kind: "turn" | "viewer" = "turn", holderId = uuid()) =>
    acquireLease(client.db, {
      ...group,
      computePolicy: "unbounded_test_fixture",
      kind,
      subjectId: session.id,
      holderId,
      backend: "modal",
      leaseTtlMs: 60_000,
    });
  return {
    admin,
    input,
    group,
    managed,
    loss,
    selection,
    preview,
    decide,
    inspect,
    claim,
    addMember: () => create(session.sandboxGroupId),
  };
}

// Exercise the real turn/attempt chain, including the creator heartbeat on
// slow restores. A made-up attempt ID would lose its holder at the first tick.
async function claimTurn(f: Awaited<ReturnType<typeof fixture>>) {
  const { sessionId, workspaceId, subjectId } = f.input;
  await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, subjectId, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...f.input,
      actor: { type: "human", subjectId },
      operationKey: uuid(),
      delivery: "send",
      text: "Read the recovered workspace",
      resources: [],
      reasoningEffortFallback: "medium",
      source: "user",
    }),
  );
  const attemptId = uuid();
  const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: uuid(),
    attemptId,
    dispatchId: uuid(),
    trigger: { kind: "next" },
    filesystemDiscontinuityProtocol: 4,
  });
  if (claim.action !== "claimed") throw new Error(`Turn not claimed: ${claim.reason}`);
  return {
    attemptId,
    holderId: sandboxLeaseHolderIdForAttempt(attemptId),
    async fail() {
      await f.admin.begin(async (tx) => {
        await tx`update session_turn_attempts set state='closed',outcome='failed',closed_at=now(),quiesced_at=now() where id=${attemptId}`;
        await tx`update session_turns set status='failed',active_attempt_id=null where id=${claim.turn.id}`;
        await tx`update sessions set status='failed',active_turn_id=null where id=${sessionId}`;
      });
    },
  };
}

async function startTurn(f: Awaited<ReturnType<typeof fixture>>) {
  const turn = await claimTurn(f);
  expect(
    await authorizeAutomaticSandboxCheckpointRecovery(client.db, {
      ...f.input,
      attemptId: turn.attemptId,
    }),
  ).toMatchObject({ status: "not_eligible" });
  return turn;
}

// The real system decision after a definitive loss with no restorable
// checkpoint: a pending new EMPTY workspace, receipts for every member and no
// box yet. The deciding turn then fails, as in production.
async function decideAutomaticEmptyWorkspace(f: Awaited<ReturnType<typeof fixture>>) {
  const turn = await claimTurn(f);
  const decision = await authorizeAutomaticSandboxCheckpointRecovery(client.db, {
    ...f.input,
    attemptId: turn.attemptId,
  });
  await turn.fail();
  expect(decision).toMatchObject({
    status: "authorized",
    lane: "fresh_workspace",
    reason: "checkpoint_unrestorable",
  });
  if (decision.status !== "authorized" || decision.lane !== "fresh_workspace")
    throw new Error("Expected an automatic empty-workspace decision");
  return decision.operationId;
}

// Replace only the provider transport. Keep the turn creator, pin checks,
// provider intent, streaming tar, tree verification and warm commit real.
async function restore(
  f: Awaited<ReturnType<typeof fixture>>,
  options: { version?: string; beforeCommit?: () => Promise<void> } = {},
) {
  if (archive.kind !== "host_spool") throw new Error("Missing spool");
  const turn = await startTurn(f);
  const file = Bun.file(archive.spool.path);
  let reads = 0,
    heads = 0;
  const store = {
    backend: "azure-blob",
    headObject: async (key: string) => {
      expect(key).toBe(f.selection.ref.key);
      heads++;
      return { ContentLength: file.size, VersionToken: options.version ?? token };
    },
    getObjectRange: async (q: {
      key: string;
      start: number;
      endInclusive: number;
      expectedVersionToken: string;
    }) => {
      expect(q.expectedVersionToken).toBe(token);
      expect(q.endInclusive - q.start).toBeLessThan(1024 * 1024);
      reads++;
      return {
        bytes: new Uint8Array(await file.slice(q.start, q.endInclusive + 1).arrayBuffer()),
        versionToken: token,
      };
    },
  } as unknown as ObjectStorage;
  const location = await mkdtemp(join(root, "destination-"));
  const box = `sb-${uuid()}`;
  const original = runtime.establishSandboxSessionFromEnvelope;
  const tag = spyOn(runtime, "tagModalSandbox").mockResolvedValue(true);
  const spawn = spyOn(runtime, "establishSandboxSessionFromEnvelope").mockImplementation(
    async (settings, envelope, opts) => {
      expect(envelope).toEqual({
        backendId: "modal",
        sessionState: {
          workspaceArchiveRef: f.selection.ref,
          workspaceArchiveMeta: f.selection.descriptor,
        },
      });
      return original(settings, envelope, {
        ...opts,
        clientFactory: () => ({
          backendId: "modal",
          async create() {
            throw new Error("Missing lifecycle");
          },
          async createWithLifecycle(
            _: unknown,
            hooks: {
              beforeDispatch: (intent: unknown, context: unknown) => Promise<void>;
              onCreated: (session: unknown) => Promise<void>;
            },
          ) {
            expect(heads).toBe(2);
            expect(reads).toBeGreaterThan(64);
            expect(await readdir(location)).toEqual([]);
            const modal = {
              cpClient: { workspaceNameLookup: async () => ({ workspaceName: "fixture" }) },
              profile: { serverUrl: "https://modal.test" },
              environmentName: () => "test",
            };
            const operationId = uuid();
            await hooks.beforeDispatch(
              {
                operationId,
                appId: "app",
                name: `opengeni-create-${operationId}`,
                imageId: null,
                requestSha256: sha(operationId),
              },
              { modal },
            );
            const session = Object.assign(sessionAt(location), { modal, kill: async () => {} });
            Object.assign(Reflect.get(session, "state"), {
              sandboxId: box,
              workspacePersistence: "tar",
            });
            await hooks.onCreated(session);
            expect((await f.inspect()).instance_id).toBe(box);
            return session;
          },
          async serializeSessionState() {
            return { sandboxId: box, workspacePersistence: "tar" };
          },
          async delete() {},
        }),
      });
    },
  );
  try {
    const resumed = await resumeBoxForTurn(
      {
        db: client.db,
        settings: testSettings({
          sandboxBackend: "modal",
          modalAppName: "fixture",
          modalWorkspacePersistence: "tar",
          sandboxOwnershipEnabled: true,
        }),
        objectStorage: store,
        verifySpawnedSandboxReadiness: async () => {
          const row = await f.inspect();
          expect(row.liveness).toBe("warming");
          expect(row.resume_state.sessionState).toMatchObject(f.managed);
          expect(row.resume_state.opengeniRecovery.restore.status).toBe("verifying");
          await options.beforeCommit?.();
        },
      },
      { ...f.group, sessionId: f.input.sessionId, backend: "modal", environment: {} },
      "turn",
      turn.holderId,
    );
    try {
      const row = await f.inspect();
      expect(row.liveness).toBe("warm");
      expect(row.verified).toBe(1);
      expect(row.resume_state.sessionState).toMatchObject(f.managed);
      expect(row.resume_state.sessionState.providerState.sandboxId).toBe(box);
      expect(row.resume_state.opengeniHistoricalArchiveRecoveryId).toBeUndefined();
      expect(Number(row.workspace_generation)).toBe(20);
      expect(Number(row.archive_generation)).toBe(7);
      expect(await readFile(join(location, "note"), "utf8")).toBe("retained");
      expect(await readlink(join(location, "link"))).toBe("note");
      expect(await readdir(join(location, "empty"))).toEqual([]);
      const tool = await stat(join(location, "tool"));
      expect(tool.size).toBe(size);
      expect(tool.mode & 0o777).toBe(0o755);
    } finally {
      await resumed.release();
    }
  } catch (error) {
    await turn.fail();
    throw error;
  } finally {
    spawn.mockRestore();
    tag.mockRestore();
  }
}

test("verified streaming restore publishes a new dirty generation, not a managed checkpoint", async () => {
  if (!shared) return;
  const f = await fixture();
  expect((await f.preview()).pendingFreshWorkspace).toBeNull();
  await expect(f.decide({ supersedesFreshWorkspaceOperationId: uuid() })).rejects.toThrow();
  expect((await f.decide()).outcome).toBe("selected");
  expect((await f.claim("viewer")).role).toBe("blocked");
  await restore(f);
  expect((await f.decide()).outcome).toBe("replayed");
  await expect(f.decide({ operationId: uuid() })).rejects.toThrow();
}, 60_000);

test("selecting the copy replaces a pending automatic empty workspace before any box exists", async () => {
  if (!shared) return;
  const f = await fixture({ providerDeadlineAgoMs: 2 * 60 * 60_000 });
  // Before the decision the empty lane is the only automatic option.
  const empty = await decideAutomaticEmptyWorkspace(f);
  const before = await f.inspect();
  expect(before.resume_state.opengeniFreshWorkspaceRecovery).toMatchObject({
    operationId: empty,
    status: "accepted",
  });
  expect((await f.preview()).pendingFreshWorkspace).toEqual({
    operationId: empty,
    source: "automatic",
  });
  // It must be named exactly: a selection prepared without it, or for another
  // decision, never replaces it.
  await expect(f.decide()).rejects.toThrow();
  await expect(f.decide({ supersedesFreshWorkspaceOperationId: uuid() })).rejects.toThrow();
  Object.assign(f.selection, { supersedesFreshWorkspaceOperationId: empty });
  expect((await f.decide()).outcome).toBe("selected");
  expect((await f.decide()).outcome).toBe("replayed");
  const selected = await f.inspect();
  expect(selected.resume_state.opengeniFreshWorkspaceRecovery).toBeUndefined();
  expect(selected.resume_state.opengeniProviderLoss).toEqual(f.loss);
  expect(selected.liveness).toBe("cold");
  expect(selected.provider_create_attempt).toBeNull();
  const [audit] =
    await f.admin`select metadata from audit_events where id=${f.selection.operationId}`;
  expect(audit!.metadata.supersededFreshWorkspaceRecovery).toMatchObject({
    operationId: empty,
    status: "accepted",
  });
  const preview = await f.preview();
  expect(preview.pendingFreshWorkspace).toBeNull();
  expect(preview.selectedOperationId).toBe(f.selection.operationId);
  // The next turn restores the copy (startTurn also proves the automatic lane
  // does not decide again while the selection is pending).
  await restore(f);
  const restored = await f.inspect();
  expect(restored.resume_state.opengeniFreshWorkspaceRecovery).toBeUndefined();
  expect(restored.resume_state.opengeniProviderLoss).toBeUndefined();
  expect((await f.decide()).outcome).toBe("replayed");
}, 90_000);

test("never replaces an explicit empty-workspace decision; withdrawal does not restore a replaced one", async () => {
  if (!shared) return;
  const explicit = await fixture({ providerDeadlineAgoMs: 2 * 60 * 60_000 });
  const chosen = uuid();
  await recoverSandboxWorkspaceAsOperator(client.db, {
    ...explicit.input,
    request: {
      action: "continue_fresh",
      target: explicit.selection.target,
      operationId: chosen,
      acceptEmptyWorkspace: true,
    },
  });
  expect((await explicit.preview()).pendingFreshWorkspace).toEqual({
    operationId: chosen,
    source: "explicit",
  });
  const target = (await explicit.preview()).target;
  await expect(
    explicit.decide({ target, supersedesFreshWorkspaceOperationId: chosen }),
  ).rejects.toThrow();
  await expect(explicit.decide({ target })).rejects.toThrow();
  expect((await explicit.inspect()).resume_state.opengeniFreshWorkspaceRecovery).toMatchObject({
    operationId: chosen,
    source: "explicit",
    status: "accepted",
  });

  const f = await fixture({ providerDeadlineAgoMs: 2 * 60 * 60_000 });
  const empty = await decideAutomaticEmptyWorkspace(f);
  expect((await f.decide({ supersedesFreshWorkspaceOperationId: empty })).outcome).toBe("selected");
  const { target: current, members, selectedOperationId } = await f.preview();
  const withdraw = {
    ...f.input,
    action: "withdraw",
    operationId: uuid(),
    target: current,
    members,
    selectedOperationId,
    reason: "copy not usable",
    acceptResumeNormalRecovery: true,
  };
  expect((await decidePortableWorkspaceRecovery(client.db, withdraw)).outcome).toBe("withdrawn");
  const row = await f.inspect();
  expect(row.resume_state.opengeniFreshWorkspaceRecovery).toBeUndefined();
  expect(row.resume_state.opengeniHistoricalArchiveRecoveryId).toBeUndefined();
  // Ordinary recovery may decide again, as a new decision with new receipts.
  const again = await decideAutomaticEmptyWorkspace(f);
  expect(again).not.toBe(empty);
}, 60_000);

test("private operator CLI previews and selects without provisioning or exposing rejected input", async () => {
  if (!shared) return;
  const f = await fixture();
  const path = join(root, "operator.json");
  async function cli(mode: string, input: unknown) {
    await writeFile(path, JSON.stringify(input), { mode: 0o600 });
    const processResult = await Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../../scripts/operator/sandbox-recovery.ts"),
        mode,
        path,
      ],
      {
        env: { ...process.env, OPENGENI_DATABASE_URL: shared!.appUrl },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(processResult.stdout).text(),
      new Response(processResult.stderr).text(),
      processResult.exited,
    ]);
    return { stdout, stderr, code };
  }
  const preview = await cli("preview-copy", f.input);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({
    target: f.selection.target,
    members: f.selection.members,
    selectedOperationId: null,
  });
  const rejected = await cli("decide-copy", {
    ...f.selection,
    reason: "private fixture value",
    acceptConcurrentGap: false,
  });
  expect(rejected.code).toBe(1);
  expect(rejected.stderr).toContain("Portable recovery refused");
  expect(rejected.stderr).not.toContain("private fixture value");
  const accepted = await cli("decide-copy", f.selection);
  expect(accepted.code).toBe(0);
  expect(JSON.parse(accepted.stdout)).toEqual({
    operationId: f.selection.operationId,
    outcome: "selected",
  });
  expect(await f.inspect()).toMatchObject({ liveness: "cold", instance_id: null, verified: 0 });
}, 60_000);

test("a live holder, changed loss evidence or different sharing group stops recovery before creation", async () => {
  if (!shared) return;
  const f = await fixture();
  const { admin, group, loss } = f;
  await admin`insert into sandbox_lease_holders (account_id,workspace_id,lease_id,kind,holder_id) values (${group.accountId},${group.workspaceId},${loss.leaseId},'turn',${uuid()})`;
  await expect(f.decide()).rejects.toThrow();
  await admin`delete from sandbox_lease_holders where lease_id=${loss.leaseId}`;
  await f.decide();
  const changed = { ...loss, observedAt: new Date(Date.now() + 1000).toISOString() };
  await admin`update sandbox_leases set resume_state=jsonb_set(resume_state,'{opengeniProviderLoss}',${admin.json(changed)}) where id=${loss.leaseId}`;
  expect((await f.claim()).role).toBe("blocked");
  const other = await fixture();
  await other.decide();
  await other.addMember();
  expect((await other.claim()).role).toBe("blocked");
}, 30_000);

test("refuses stale targets, wrong group, non-portable descriptors and conflicting decisions", async () => {
  if (!shared) return;
  const f = await fixture(),
    r = f.selection;
  for (const change of [
    { acceptConcurrentGap: false },
    { verifiedReadback: false },
    { compatibleReaders: false },
    { reason: "" },
    { source: { ...r.source, instanceId: "other" } },
    { target: { ...r.target, workspaceGeneration: 21 } },
    { target: { ...r.target, authorityEpoch: 17 } },
    { members: [] },
    { ref: { ...r.ref, key: r.ref.key.replace(f.group.sandboxGroupId, uuid()) } },
    { ref: { ...r.ref, bytes: 1 } },
    { descriptor: { ...descriptor, omittedPaths: [] } },
    {
      descriptor: {
        ...descriptor,
        workspace: { ...descriptor.workspace, projection: "sdk_local_archive_v1" },
      },
    },
  ])
    await expect(f.decide(change)).rejects.toThrow();
  const results = await Promise.allSettled([f.decide(), f.decide({ operationId: uuid() })]);
  expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  await expect(f.decide({ reason: "different" })).rejects.toThrow();
  expect(
    await authorizeHistoricalSandboxCheckpointRecovery(client.db, {
      ...f.group,
      subjectId: f.input.subjectId,
      operationId: uuid(),
      reason: "different",
      acceptHistoricalCheckpoint: true,
      expectedEpoch: 4,
      expectedArchiveGeneration: 7,
      expectedWorkspaceGeneration: 19,
      selectedRevision: old.revision,
    }),
  ).toEqual({ authorized: false });
  await expect(
    recoverSandboxWorkspaceAsOperator(client.db, {
      ...f.input,
      request: {
        action: "continue_fresh",
        target: r.target,
        operationId: uuid(),
        acceptEmptyWorkspace: true,
      },
    }),
  ).rejects.toThrow();
  const turn = await startTurn(f);
  expect((await f.claim("turn", turn.holderId)).role).toBe("spawner");
  expect((await f.claim()).role).toBe("blocked");
  const attempt = { ...f.group, expectedEpoch: 4, rematerializationId: uuid() };
  const begin = () => beginSandboxRematerialization(client.db, attempt);
  expect(await begin()).toMatchObject({ status: "started", portableCopy: { descriptor } });
  expect(await begin()).toMatchObject({ status: "started", portableCopy: { descriptor } });
  expect(
    (await beginSandboxRematerialization(client.db, { ...attempt, rematerializationId: uuid() }))
      .status,
  ).toBe("blocked");
}, 30_000);

test("version changed before download: no creation, no automatic fallback, explicit withdrawal only", async () => {
  if (!shared) return;
  const f = await fixture();
  await f.decide();
  await expect(restore(f, { version: "different" })).rejects.toThrow("approved version");
  const row = await f.inspect();
  expect(row.provider_create_attempt).toBeNull();
  expect(row.liveness).toBe("cold");
  expect(row.verified).toBe(0);
  expect((await f.claim()).role).toBe("blocked");
  const { target, members, selectedOperationId } = await f.preview();
  expect(selectedOperationId).toBe(f.selection.operationId);
  const withdraw = {
    ...f.input,
    action: "withdraw",
    operationId: uuid(),
    target,
    members,
    selectedOperationId,
    reason: "reconcile storage",
    acceptResumeNormalRecovery: true,
  };
  await expect(
    decidePortableWorkspaceRecovery(client.db, { ...withdraw, target: f.selection.target }),
  ).rejects.toThrow();
  expect((await decidePortableWorkspaceRecovery(client.db, withdraw)).outcome).toBe("withdrawn");
  expect((await decidePortableWorkspaceRecovery(client.db, withdraw)).outcome).toBe("replayed");
  expect((await f.preview()).selectedOperationId).toBeNull();
  expect((await f.decide({ operationId: uuid(), target })).outcome).toBe("selected");
}, 30_000);

test("cannot publish after the sharing group changes during verification", async () => {
  if (!shared) return;
  const f = await fixture();
  await f.decide();
  await expect(
    restore(f, {
      beforeCommit: async () => {
        await f.addMember();
      },
    }),
  ).rejects.toThrow();
  const row = await f.inspect();
  expect(row.verified).toBe(0);
  expect(row.liveness).toBe("cold");
  expect(row.resume_state.sessionState).toMatchObject(f.managed);
  expect((await f.preview()).members).toHaveLength(2);
}, 60_000);

test("rejects a populated lease, unresolved creation and mismatched or unsettled late publications", async () => {
  if (!shared) return;
  const f = await fixture(),
    { admin, loss } = f;
  await admin`update sandbox_leases set liveness='warm',instance_id='successor' where id=${loss.leaseId}`;
  await expect(f.decide()).rejects.toThrow();
  expect((await f.inspect()).instance_id).toBe("successor");
  const op = uuid();
  const prior = {
    version: 1,
    operationId: op,
    leaseEpoch: 2,
    providerName: `opengeni-create-${op}`,
    appId: "fixture",
    providerBindingKey: "local",
    imageId: null,
    imageRef: null,
    requestSha256: sha(op),
    startedAt: new Date().toISOString(),
    instanceId: null,
  };
  const unknown = await fixture();
  await admin`update sandbox_leases set provider_create_attempt=${admin.json(prior)} where id=${unknown.loss.leaseId}`;
  await expect(unknown.decide()).rejects.toThrow();
  await admin`update sandbox_leases set liveness='cold',instance_id=null,provider_create_attempt=${admin.json({ ...prior, instanceId: loss.instanceId })} where id=${loss.leaseId}`;
  const late = {
    version: 1,
    captureId: uuid(),
    providerRequestId: uuid(),
    sourceLeaseId: loss.leaseId,
    sourceLeaseEpoch: 3,
    sourceWorkspaceGeneration: 19,
    sourceInstanceId: loss.instanceId,
  };
  const setLate = async (minutes: number, instanceId = loss.instanceId) => {
    const receipt = {
      ...late,
      sourceInstanceId: instanceId,
      recordedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    };
    await admin`update sandbox_leases set resume_state=jsonb_set(resume_state,'{opengeniRecovery,lateArchiveCapture}',${admin.json(receipt)}) where id=${loss.leaseId}`;
  };
  await setLate(63);
  await expect(f.decide()).rejects.toThrow();
  await setLate(70, "other");
  await expect(f.decide()).rejects.toThrow();
  await setLate(70);
  expect((await f.decide()).outcome).toBe("selected");
  const [audit] =
    await admin`select metadata from audit_events where id=${f.selection.operationId}`;
  expect(audit!.metadata.retiredLate.captureId).toBe(late.captureId);
}, 30_000);

test("a changed generation at publication keeps the newer generation and the original archive", async () => {
  if (!shared) return;
  const f = await fixture();
  await f.decide();
  await expect(
    restore(f, {
      beforeCommit: async () => {
        await f.admin`update sandbox_leases set workspace_generation=20 where id=${f.loss.leaseId}`;
      },
    }),
  ).rejects.toThrow();
  const row = await f.inspect();
  expect(row.verified).toBe(0);
  expect(row.liveness).toBe("cold");
  expect(Number(row.workspace_generation)).toBe(20);
  expect(row.resume_state.sessionState).toMatchObject(f.managed);
  expect((await f.claim()).role).toBe("blocked");
}, 60_000);

test("a valid tar with a different content tree never publishes the destination", async () => {
  if (!shared) return;
  const f = await fixture();
  f.selection.descriptor = {
    ...descriptor,
    workspace: { ...descriptor.workspace, sha256: sha("another tree") },
  };
  await f.decide();
  await expect(restore(f)).rejects.toThrow();
  const row = await f.inspect();
  expect(row.liveness).toBe("cold");
  expect(row.verified).toBe(0);
  expect(row.resume_state.opengeniRecovery.restore.failureCode).toBe(
    "workspace_fingerprint_mismatch",
  );
  expect(row.resume_state.sessionState).toMatchObject(f.managed);
  expect((await f.claim()).role).toBe("blocked");
  const { target, members, selectedOperationId } = await f.preview();
  await decidePortableWorkspaceRecovery(client.db, {
    ...f.input,
    action: "withdraw",
    operationId: uuid(),
    target,
    members,
    selectedOperationId,
    reason: "checked terminated destination",
    acceptResumeNormalRecovery: true,
  });
  f.selection.descriptor = descriptor;
  expect((await f.decide({ operationId: uuid(), target })).outcome).toBe("selected");
  await restore(f);
}, 60_000);
