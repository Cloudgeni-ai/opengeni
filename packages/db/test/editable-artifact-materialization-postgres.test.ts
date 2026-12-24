import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";

import { createDb, type DbClient } from "../src/database";
import { PostgresEditableArtifactDurableExportStore } from "../src/editable-artifact-durable-export";
import {
  PostgresEditableArtifactMaterializationRepository,
  type ClaimedEditableArtifactMaterializationJob,
} from "../src/editable-artifact-materialization";
import { PostgresEditableArtifactStore } from "../src/editable-artifacts";
import { provisionRoles } from "../src/provision-roles";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const materializerRole = "opengeni_artifact_materializer";
const materializerPassword = "artifact-materializer-test-password";

let shared: SharedTestDatabase | null = null;
let appClient: DbClient | null = null;
let materializerClient: DbClient | null = null;
let available = true;
let appStore: PostgresEditableArtifactStore;
let durableExports: PostgresEditableArtifactDurableExportStore;
let materializer: PostgresEditableArtifactMaterializationRepository;
let forbiddenAppMaterializer: PostgresEditableArtifactMaterializationRepository;
let idCounter = 1n;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("editable-artifact-materialization-postgres");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("[artifact-materializer] real PostgreSQL harness is unavailable");
    }
    available = false;
    return;
  }
  await provisionRoles(shared.adminUrl, {
    rlsStrategy: "scoped",
    artifactMaterializerRole: materializerRole,
    artifactMaterializerPassword: materializerPassword,
  });
  await provisionRoles(shared.adminUrl, {
    rlsStrategy: "scoped",
    artifactMaterializerRole: materializerRole,
    artifactMaterializerPassword: materializerPassword,
  });
  const materializerUrl = new URL(shared.adminUrl);
  materializerUrl.username = materializerRole;
  materializerUrl.password = materializerPassword;
  appClient = createDb(shared.appUrl, { max: 4 });
  materializerClient = createDb(materializerUrl.toString(), { max: 4 });
  appStore = new PostgresEditableArtifactStore(appClient.db);
  durableExports = new PostgresEditableArtifactDurableExportStore(appClient.db);
  materializer = new PostgresEditableArtifactMaterializationRepository(materializerClient.db);
  forbiddenAppMaterializer = new PostgresEditableArtifactMaterializationRepository(appClient.db);
}, 180_000);

afterAll(async () => {
  await appClient?.close();
  await materializerClient?.close();
  await shared?.release();
}, 180_000);

describe("dedicated editable artifact materializer", () => {
  test("pins an exact version and idempotently enqueues its authoritative XLSX job", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("public durable export workbook");
    const actor = {
      kind: "human" as const,
      subjectId: "materializer-test-user",
      replicaId: "9999999999999999",
    };
    const authorityKey = JSON.stringify(["human", actor.subjectId]);
    const versionRequest = {
      scope: { accountId: fixture.accountId, workspaceId: fixture.workspaceId },
      artifactId: fixture.artifactId,
      actor,
      expectedAuthorizationRevision: 1,
      authorityKey,
      receiptId: nextId(),
      versionId: nextId(),
      idempotencyKey: `pin:${fixture.artifactId}`,
      requestHash: hash("1"),
      name: "Verified workbook v1",
      snapshot: {
        modality: "spreadsheet" as const,
        snapshotId: fixture.snapshotId,
        coveredHeadSequence: 0,
        stateHash: fixture.stateHash,
        coveredCausalFrontier: [],
        nativeRevision: null,
      },
    };
    const pinned = await durableExports.pinVersion(versionRequest);
    expect(pinned).toMatchObject({
      kind: "result",
      value: {
        replayed: false,
        version: { id: versionRequest.versionId, snapshotId: fixture.snapshotId },
      },
    });
    expect(await durableExports.pinVersion(versionRequest)).toMatchObject({
      kind: "result",
      value: { replayed: true, version: { id: versionRequest.versionId } },
    });
    await expect(
      durableExports.pinVersion({ ...versionRequest, requestHash: hash("2") }),
    ).rejects.toMatchObject({ code: "idempotency_conflict" });

    const enqueueRequest = {
      scope: versionRequest.scope,
      artifactId: fixture.artifactId,
      actor,
      expectedAuthorizationRevision: 1,
      authorityKey,
      receiptId: nextId(),
      jobId: nextId(),
      idempotencyKey: `xlsx:${fixture.artifactId}`,
      requestHash: hash("3"),
      versionId: versionRequest.versionId,
      profile: {
        modality: "spreadsheet" as const,
        format: "xlsx" as const,
        codecId: "opengeni.xlsx",
        codecVersion: "test-codec-1",
        kernelVersion: "test-kernel-1",
        fontRegistryHash: hash("4"),
        policyHash: hash("5"),
        normalizedOptions: "{}",
      },
    };
    const enqueued = await durableExports.enqueueMaterialization(enqueueRequest);
    expect(enqueued).toMatchObject({
      kind: "result",
      value: {
        replayed: false,
        job: {
          id: enqueueRequest.jobId,
          versionId: versionRequest.versionId,
          inputSnapshotId: fixture.snapshotId,
          state: "pending",
        },
      },
    });
    expect(await durableExports.enqueueMaterialization(enqueueRequest)).toMatchObject({
      kind: "result",
      value: { replayed: true, job: { id: enqueueRequest.jobId } },
    });
    const [cleanupClaim] = await materializer.claim({
      owner: "durable-export-test-cleanup",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(cleanupClaim?.jobId).toBe(enqueueRequest.jobId);
    await materializer.fail({
      ...leaseFrom(cleanupClaim!),
      errorCode: "test.completed",
    });
  }, 30_000);

  test("claims a document job, whose source snapshot carries no CRDT versions", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("public durable export document", "document");
    const actor = {
      kind: "human" as const,
      subjectId: "materializer-test-user",
      replicaId: "9999999999999999",
    };
    const authorityKey = JSON.stringify(["human", actor.subjectId]);
    const scope = { accountId: fixture.accountId, workspaceId: fixture.workspaceId };
    const versionId = nextId();
    const pinned = await durableExports.pinVersion({
      scope,
      artifactId: fixture.artifactId,
      actor,
      expectedAuthorizationRevision: 1,
      authorityKey,
      receiptId: nextId(),
      versionId,
      idempotencyKey: `pin:${fixture.artifactId}`,
      requestHash: hash("1"),
      name: "Verified document v1",
      snapshot: {
        modality: "document" as const,
        snapshotId: fixture.snapshotId,
        coveredHeadSequence: 0,
        stateHash: fixture.stateHash,
        coveredCausalFrontier: null,
        nativeRevision: 0,
      },
    });
    expect(pinned).toMatchObject({ kind: "result" });
    const jobId = nextId();
    const enqueued = await durableExports.enqueueMaterialization({
      scope,
      artifactId: fixture.artifactId,
      actor,
      expectedAuthorizationRevision: 1,
      authorityKey,
      receiptId: nextId(),
      jobId,
      idempotencyKey: `docx:${fixture.artifactId}`,
      requestHash: hash("3"),
      versionId,
      profile: {
        modality: "document" as const,
        format: "docx" as const,
        codecId: "opengeni.docx",
        codecVersion: "test-codec-1",
        kernelVersion: "test-kernel-1",
        fontRegistryHash: hash("4"),
        policyHash: hash("5"),
        normalizedOptions: "{}",
      },
    });
    expect(enqueued).toMatchObject({ kind: "result", value: { job: { id: jobId } } });

    const [claim] = await materializer.claim({
      owner: "durable-export-document-test",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(claim).toMatchObject({
      jobId,
      modality: "document",
      format: "docx",
      codecId: "opengeni.docx",
      modelSchemaVersion: 1,
      operationProtocolVersion: null,
      snapshotProtocolVersion: null,
    });
    await materializer.fail({ ...leaseFrom(claim!), errorCode: "test.completed" });
  }, 30_000);

  test("grants only its six functions and denies generic-app/function and direct-table access", async () => {
    if (!available || !shared || !materializerClient) return;
    const expectedFunctions = [
      "claim_editable_artifact_conversions(text, integer, integer, name)",
      "claim_editable_artifact_materializations(text, integer, integer, name)",
      "fail_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, name)",
      "renew_editable_artifact_materialization(uuid, uuid, text, text, text, integer, integer, name)",
      "succeed_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, text, text, bigint, text, text, timestamp with time zone, name)",
    ];
    const functionAcls = await shared.admin<
      Array<{
        signature: string;
        appExecute: boolean;
        materializerExecute: boolean;
        publicExecute: boolean;
      }>
    >`
      select
        procedure.proname || '(' || pg_catalog.oidvectortypes(procedure.proargtypes) || ')'
          as signature,
        has_function_privilege('opengeni_app', procedure.oid, 'EXECUTE') as "appExecute",
        has_function_privilege(${materializerRole}, procedure.oid, 'EXECUTE')
          as "materializerExecute",
        exists (
          select 1 from aclexplode(
            coalesce(procedure.proacl, acldefault('f', procedure.proowner))
          ) acl
          where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
        ) as "publicExecute"
      from pg_proc procedure
      join pg_namespace namespace on namespace.oid = procedure.pronamespace
      where namespace.nspname = 'opengeni_private' and procedure.prokind = 'f'
      order by signature`;
    expect(
      functionAcls.filter((entry) => entry.materializerExecute).map((entry) => entry.signature),
    ).toEqual(expectedFunctions);
    for (const signature of expectedFunctions) {
      expect(functionAcls.find((entry) => entry.signature === signature)).toEqual({
        signature,
        appExecute: false,
        materializerExecute: true,
        publicExecute: false,
      });
    }
    const [directPrivileges] = await shared.admin<
      Array<{
        tablePrivileges: number;
        sequencePrivileges: number;
      }>
    >`
      select
        (select count(*)::int
          from pg_class relation
          join pg_namespace namespace on namespace.oid = relation.relnamespace
          cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
            ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) privilege(name)
          where namespace.nspname = current_schema()
            and relation.relkind in ('r', 'p', 'v', 'm', 'f')
            and has_table_privilege(${materializerRole}, relation.oid, privilege.name)
        ) as "tablePrivileges",
        (select count(*)::int
          from pg_class relation
          join pg_namespace namespace on namespace.oid = relation.relnamespace
          cross join (values ('USAGE'), ('SELECT'), ('UPDATE')) privilege(name)
          where namespace.nspname = current_schema() and relation.relkind = 'S'
            and has_sequence_privilege(${materializerRole}, relation.oid, privilege.name)
        ) as "sequencePrivileges"`;
    expect(directPrivileges).toEqual({ tablePrivileges: 0, sequencePrivileges: 0 });

    await expectPermissionDenied(
      () =>
        forbiddenAppMaterializer.claim({
          owner: "forbidden-app",
          leaseDurationMs: 1_000,
          limit: 1,
        }),
      "claim_editable_artifact_materializations",
    );
    await expectPermissionDenied(
      () =>
        forbiddenAppMaterializer.claimConversions({
          owner: "forbidden-app",
          leaseDurationMs: 1_000,
          limit: 1,
        }),
      "claim_editable_artifact_conversions",
    );
    await expectPermissionDenied(() => {
      const client = materializerClient;
      if (!client) throw new Error("missing materializer client");
      return client.db.execute(sql`select id from editable_artifact_materialization_jobs limit 1`);
    }, "editable_artifact_materialization_jobs");
  }, 30_000);

  test("claims, renews, succeeds, replays, and reuses an exact immutable blob", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("materializer success workbook");
    const firstJobId = await createJob(fixture, "1");
    const [claim] = await materializer.claim({
      owner: "renderer-a",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(claim?.jobId).toBe(firstJobId);
    const renewedAt = await materializer.renew({ ...leaseFrom(claim!), leaseDurationMs: 60_000 });
    expect(Date.parse(renewedAt)).toBeGreaterThan(Date.parse(claim!.leaseExpiresAt));
    await expect(
      materializer.renew({
        ...leaseFrom(claim!),
        attemptCount: claim!.attemptCount + 1,
        leaseDurationMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: "lease_fenced" });

    const resultFacts = materializationResultFacts(fixture.artifactId, firstJobId, "a");
    const committed = await materializer.succeed({ ...leaseFrom(claim!), ...resultFacts });
    expect(committed.replayed).toBe(false);
    expect((await materializer.succeed({ ...leaseFrom(claim!), ...resultFacts })).replayed).toBe(
      true,
    );
    await expect(
      materializer.succeed({
        ...leaseFrom(claim!),
        ...resultFacts,
        contentHash: hash("9"),
      }),
    ).rejects.toMatchObject({ code: "lease_fenced" });

    const secondJobId = await createJob(fixture, "2");
    const [secondClaim] = await materializer.claim({
      owner: "renderer-b",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(secondClaim?.jobId).toBe(secondJobId);
    const reused = await materializer.succeed({
      ...leaseFrom(secondClaim!),
      ...resultFacts,
      resultId: nextId(),
    });
    expect(reused.blobRefId).toBe(resultFacts.blobRefId);
    const [blobCount] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from editable_artifact_blob_refs
      where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
        and artifact_id = ${fixture.artifactId} and kind = 'materialization'`;
    expect(blobCount?.count).toBe(1);
  }, 30_000);

  test("reclaims an expired lease, fences the stale owner, and replays exact failure", async () => {
    if (!available) return;
    const fixture = await createArtifact("materializer failure workbook");
    const jobId = await createJob(fixture, "3");
    const [stale] = await materializer.claim({
      owner: "stale-renderer",
      leaseDurationMs: 1,
      limit: 1,
    });
    expect(stale?.jobId).toBe(jobId);
    const reclaimed = await waitForReclaim("replacement-renderer");
    expect(reclaimed.jobId).toBe(jobId);
    expect(reclaimed.attemptCount).toBe(stale!.attemptCount + 1);
    await expect(
      materializer.succeed({
        ...leaseFrom(stale!),
        ...materializationResultFacts(fixture.artifactId, jobId, "b"),
      }),
    ).rejects.toMatchObject({ code: "lease_fenced" });

    const failure = { ...leaseFrom(reclaimed), errorCode: "codec.invalid_archive" };
    expect(await materializer.fail(failure)).toEqual({ replayed: false });
    expect(await materializer.fail(failure)).toEqual({ replayed: true });
    await expect(
      materializer.fail({ ...failure, errorCode: "codec.render_failed" }),
    ).rejects.toMatchObject({ code: "lease_fenced" });
  }, 30_000);

  test("uses SKIP LOCKED across claimers and serializes competing terminal settlements", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("materializer concurrency workbook");
    const firstJobId = await createJob(fixture, "4");
    const secondJobId = await createJob(fixture, "5");
    const [[first], [second]] = await Promise.all([
      materializer.claim({ owner: "parallel-a", leaseDurationMs: 30_000, limit: 1 }),
      materializer.claim({ owner: "parallel-b", leaseDurationMs: 30_000, limit: 1 }),
    ]);
    expect(new Set([first?.jobId, second?.jobId])).toEqual(new Set([firstJobId, secondJobId]));

    const raceJob = first!;
    const race = await Promise.allSettled([
      materializer.succeed({
        ...leaseFrom(raceJob),
        ...materializationResultFacts(fixture.artifactId, raceJob.jobId, "c"),
      }),
      materializer.fail({ ...leaseFrom(raceJob), errorCode: "codec.render_failed" }),
    ]);
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(race.filter((result) => result.status === "rejected")).toHaveLength(1);
    if (race[0]?.status === "rejected")
      expect(race[0].reason).toMatchObject({ code: "lease_fenced" });
    if (race[1]?.status === "rejected")
      expect(race[1].reason).toMatchObject({ code: "lease_fenced" });

    await materializer.fail({ ...leaseFrom(second!), errorCode: "codec.cancelled" });
    const [terminal] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from editable_artifact_materialization_jobs
      where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
        and artifact_id = ${fixture.artifactId} and state in ('succeeded', 'failed')`;
    expect(terminal?.count).toBe(2);
  }, 30_000);

  test("terminally fails an exhausted lease without starving a healthy job", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("materializer exhausted workbook");
    const exhaustedJobId = await createJob(fixture, "6");
    const [exhausted] = await materializer.claim({
      owner: "exhausted-renderer",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(exhausted?.jobId).toBe(exhaustedJobId);
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update editable_artifact_materialization_jobs
        set attempt_count = 1000,
            started_at = now() - interval '2 seconds',
            lease_expires_at = now() - interval '1 second'
        where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
          and artifact_id = ${fixture.artifactId} and id = ${exhaustedJobId}`;
    });

    const healthyJobId = await createJob(fixture, "7");
    const [healthy] = await materializer.claim({
      owner: "healthy-renderer",
      leaseDurationMs: 30_000,
      limit: 1,
    });
    expect(healthy?.jobId).toBe(healthyJobId);
    const [terminal] = await shared.admin<
      Array<{
        state: string;
        errorCode: string;
        attemptCount: number;
      }>
    >`
      select state, error_code as "errorCode", attempt_count::int as "attemptCount"
      from editable_artifact_materialization_jobs
      where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
        and artifact_id = ${fixture.artifactId} and id = ${exhaustedJobId}`;
    expect(terminal).toEqual({
      state: "failed",
      errorCode: "attempts_exhausted",
      attemptCount: 1000,
    });
  }, 30_000);
});

describe("PDF conversion jobs", () => {
  test("enqueues a PDF as its DOCX job plus a conversion job the materializer never claims", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("pdf export document", "document");
    const context = await pinDocument(fixture);
    const pdfJobId = nextId();
    const sourceJobId = nextId();
    const pdfRequest = {
      ...context,
      receiptId: nextId(),
      jobId: pdfJobId,
      sourceJobId,
      idempotencyKey: `pdf:${fixture.artifactId}`,
      requestHash: hash("6"),
      profile: pdfProfile(),
    };
    const enqueued = await durableExports.enqueueMaterialization(pdfRequest);
    expect(enqueued).toMatchObject({
      kind: "result",
      value: { replayed: false, job: { id: pdfJobId } },
    });
    // The same request again replays it and adds no jobs.
    expect(
      await durableExports.enqueueMaterialization({
        ...pdfRequest,
        receiptId: nextId(),
        jobId: nextId(),
        sourceJobId: nextId(),
      }),
    ).toMatchObject({ kind: "result", value: { replayed: true, job: { id: pdfJobId } } });
    const rows = await jobRows(fixture);
    expect([...rows]).toEqual(
      [
        { id: sourceJobId, format: "docx", sourceJobId: null, state: "pending" },
        { id: pdfJobId, format: "pdf", sourceJobId, state: "pending" },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );

    // The conversion waits for its source; the materializer only sees the DOCX.
    expect(await claimConversion(fixture, "converter-early")).toBeUndefined();
    const office = await claimMaterialization(fixture, "materializer-docx");
    expect(office).toMatchObject({ jobId: sourceJobId, format: "docx" });
    expect(await claimMaterialization(fixture, "materializer-again")).toBeUndefined();
    expect(await claimConversion(fixture, "converter-running")).toBeUndefined();

    const docx = {
      ...materializationResultFacts(fixture.artifactId, sourceJobId, "a"),
      objectReference: `editable-artifacts/materializations/v1/sha256/${"a".repeat(64)}`,
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" as const,
    };
    await materializer.succeed({ ...leaseFrom(office!), ...docx });

    const conversion = await claimConversion(fixture, "converter");
    expect(conversion).toMatchObject({
      jobId: pdfJobId,
      format: "pdf",
      modality: "document",
      codecId: "opengeni.office-pdf",
      sourceJobId,
      attemptCount: 1,
      source: {
        format: "docx",
        state: "succeeded",
        errorCode: null,
        inputSnapshotId: fixture.snapshotId,
        stateHash: fixture.stateHash,
        codecId: "opengeni.docx",
        optionsHash: sha256Text("{}"),
        result: {
          objectReference: docx.objectReference,
          byteSize: docx.byteSize,
          contentHash: docx.contentHash,
          mimeType: docx.mimeType,
        },
      },
    });
    expect(conversion!.normalizedOptions).toBe(pdfProfile().normalizedOptions);
    const pdf = await materializer.succeed({
      scope: conversion!.scope,
      artifactId: conversion!.artifactId,
      jobId: conversion!.jobId,
      owner: conversion!.leaseOwner,
      attemptCount: conversion!.attemptCount,
      ...materializationResultFacts(fixture.artifactId, pdfJobId, "b"),
      objectReference: `editable-artifacts/materializations/v1/sha256/${"b".repeat(64)}`,
      mimeType: "application/pdf",
    });
    expect(pdf.replayed).toBe(false);

    // A second PDF request reuses both cached jobs; the DOCX export reuses its job too.
    const again = await durableExports.enqueueMaterialization({
      ...context,
      receiptId: nextId(),
      jobId: nextId(),
      sourceJobId: nextId(),
      idempotencyKey: `pdf-again:${fixture.artifactId}`,
      requestHash: hash("7"),
      profile: pdfProfile(),
    });
    expect(again).toMatchObject({
      kind: "result",
      value: { job: { id: pdfJobId, state: "succeeded" } },
    });
    const docxAgain = await durableExports.enqueueMaterialization({
      ...context,
      receiptId: nextId(),
      jobId: nextId(),
      idempotencyKey: `docx-again:${fixture.artifactId}`,
      requestHash: hash("8"),
      profile: docxProfile(),
    });
    expect(docxAgain).toMatchObject({ kind: "result", value: { job: { id: sourceJobId } } });
    expect(await jobRows(fixture)).toHaveLength(2);

    // The source is fixed at insert, and only a PDF job may name one.
    await expect(
      shared.admin`update editable_artifact_materialization_jobs
        set source_job_id = ${nextId()}
        where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
          and artifact_id = ${fixture.artifactId} and id = ${pdfJobId}`,
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      shared.admin`update editable_artifact_materialization_jobs
        set source_job_id = ${pdfJobId}
        where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
          and artifact_id = ${fixture.artifactId} and id = ${sourceJobId}`,
    ).rejects.toMatchObject({ code: "23514" });
  }, 60_000);

  test("hands a failed source to the conversion so it fails at once", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("pdf export failed source", "document");
    const context = await pinDocument(fixture);
    const pdfJobId = nextId();
    const sourceJobId = nextId();
    await durableExports.enqueueMaterialization({
      ...context,
      receiptId: nextId(),
      jobId: pdfJobId,
      sourceJobId,
      idempotencyKey: `pdf:${fixture.artifactId}`,
      requestHash: hash("6"),
      profile: pdfProfile(),
    });
    const office = await claimMaterialization(fixture, "materializer-failing");
    expect(office?.jobId).toBe(sourceJobId);
    await materializer.fail({ ...leaseFrom(office!), errorCode: "codec.render_failed" });
    const conversion = await claimConversion(fixture, "converter-failed-source");
    expect(conversion).toMatchObject({
      jobId: pdfJobId,
      source: { state: "failed", errorCode: "codec.render_failed", result: null },
    });
  }, 60_000);

  test("terminally fails a conversion job whose claims are exhausted", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("pdf export exhausted", "document");
    const context = await pinDocument(fixture);
    const pdfJobId = nextId();
    const sourceJobId = nextId();
    await durableExports.enqueueMaterialization({
      ...context,
      receiptId: nextId(),
      jobId: pdfJobId,
      sourceJobId,
      idempotencyKey: `pdf:${fixture.artifactId}`,
      requestHash: hash("6"),
      profile: pdfProfile(),
    });
    const office = await claimMaterialization(fixture, "materializer-failing");
    await materializer.fail({ ...leaseFrom(office!), errorCode: "codec.render_failed" });
    expect((await claimConversion(fixture, "converter-crashing"))?.jobId).toBe(pdfJobId);
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update editable_artifact_materialization_jobs
        set attempt_count = 1000,
            started_at = now() - interval '2 seconds',
            lease_expires_at = now() - interval '1 second'
        where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
          and artifact_id = ${fixture.artifactId} and id = ${pdfJobId}`;
    });
    expect(await claimConversion(fixture, "converter-next")).toBeUndefined();
    const [terminal] = await shared.admin<
      Array<{ state: string; errorCode: string; attemptCount: number }>
    >`
      select state, error_code as "errorCode", attempt_count::int as "attemptCount"
      from editable_artifact_materialization_jobs
      where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
        and artifact_id = ${fixture.artifactId} and id = ${pdfJobId}`;
    expect(terminal).toEqual({
      state: "failed",
      errorCode: "attempts_exhausted",
      attemptCount: 1000,
    });
  }, 60_000);
});

describe("requesting a failed export again", () => {
  const retryable = [
    "kernel_incompatible",
    "invalid_job_manifest",
    "retry_exhausted",
    "attempts_exhausted",
  ];

  type Context = Awaited<ReturnType<typeof pinDocument>>;
  let requests = 0;

  function request(
    context: Context,
    profile: ReturnType<typeof docxProfile> | ReturnType<typeof pdfProfile> = docxProfile(),
    idempotencyKey = `export-${(requests += 1)}:${context.artifactId}`,
  ) {
    return durableExports.enqueueMaterialization({
      ...context,
      receiptId: nextId(),
      jobId: nextId(),
      ...(profile.format === "pdf" ? { sourceJobId: nextId() } : {}),
      idempotencyKey,
      requestHash: hash("6"),
      profile,
    });
  }

  async function facts(fixture: ArtifactFixture) {
    return await shared!.admin`
      select format, state, attempt_count::int as "attemptCount", error_code as "errorCode",
        lease_owner as "leaseOwner", settled_by_owner as "settledBy", started_at as "startedAt",
        completed_at as "completedAt"
      from editable_artifact_materialization_jobs
      where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
        and artifact_id = ${fixture.artifactId}
      order by format`;
  }

  const unstarted = {
    state: "pending",
    attemptCount: 0,
    errorCode: null,
    leaseOwner: null,
    settledBy: null,
    startedAt: null,
    completedAt: null,
  };

  test("starts a job over when no worker could run it", async () => {
    if (!available || !shared) return;
    for (const errorCode of retryable) {
      const fixture = await createArtifact(`export again ${errorCode}`, "document");
      const context = await pinDocument(fixture);
      const first = await request(context, docxProfile(), "first");
      const failing = await claimMaterialization(fixture, "materializer-old-engine");
      await materializer.fail({ ...leaseFrom(failing!), errorCode });

      // Repeating the same request reports what happened to it.
      expect(await request(context, docxProfile(), "first")).toMatchObject({
        value: { replayed: true, job: { state: "failed", errorCode } },
      });
      const again = await request(context);
      expect(again).toMatchObject({
        value: { replayed: false, job: { state: "pending", errorCode: null } },
      });
      expect(again.kind === "result" && again.value.job.id).toBe(
        first.kind === "result" && first.value.job.id,
      );
      expect(await facts(fixture)).toMatchObject([unstarted]);

      const retried = await claimMaterialization(fixture, "materializer-new-engine");
      expect(retried).toMatchObject({ jobId: failing!.jobId, attemptCount: 1 });
      // The worker that failed it holds no claim on the new run.
      await expect(
        materializer.fail({ ...leaseFrom(failing!), errorCode: "codec.render_failed" }),
      ).rejects.toThrow();
      await materializer.fail({ ...leaseFrom(retried!), errorCode: "codec.render_failed" });
    }
  }, 120_000);

  test("keeps a failure caused by the content, and a finished or running job", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("export content failure", "document");
    const context = await pinDocument(fixture);
    await request(context);
    const claimed = await claimMaterialization(fixture, "materializer-running");
    expect(await request(context)).toMatchObject({ value: { job: { state: "running" } } });
    expect(await facts(fixture)).toMatchObject([{ state: "running", attemptCount: 1 }]);
    await materializer.fail({ ...leaseFrom(claimed!), errorCode: "codec.render_failed" });
    expect(await request(context)).toMatchObject({
      value: { job: { state: "failed", errorCode: "codec.render_failed" } },
    });
    expect(await claimMaterialization(fixture, "materializer-next")).toBeUndefined();
  }, 60_000);

  test("starts a PDF over together with the Office export it is made from", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("pdf export again", "document");
    const context = await pinDocument(fixture);
    await request(context, pdfProfile());
    const office = await claimMaterialization(fixture, "materializer-old-engine");
    await materializer.fail({ ...leaseFrom(office!), errorCode: "kernel_incompatible" });
    const conversion = await claimConversion(fixture, "converter");
    await materializer.fail({ ...leaseFrom(conversion!), errorCode: "source_failed" });

    expect(await request(context, pdfProfile())).toMatchObject({
      value: { job: { state: "pending" } },
    });
    expect(await facts(fixture)).toMatchObject([
      { format: "docx", ...unstarted },
      { format: "pdf", ...unstarted },
    ]);

    // A source that failed on its content fails the PDF again, so neither moves.
    const retriedOffice = await claimMaterialization(fixture, "materializer-new-engine");
    await materializer.fail({ ...leaseFrom(retriedOffice!), errorCode: "codec.render_failed" });
    const retried = await claimConversion(fixture, "converter");
    await materializer.fail({ ...leaseFrom(retried!), errorCode: "source_failed" });
    expect(await request(context, pdfProfile())).toMatchObject({
      value: { job: { state: "failed", errorCode: "source_failed" } },
    });
    expect(await facts(fixture)).toMatchObject([
      { state: "failed", errorCode: "codec.render_failed" },
      { state: "failed", errorCode: "source_failed" },
    ]);
  }, 60_000);

  test("lets only a request start a job over", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("export reopen authority", "document");
    const context = await pinDocument(fixture);
    await request(context);
    const claimed = await claimMaterialization(fixture, "materializer-old-engine");
    await materializer.fail({ ...leaseFrom(claimed!), errorCode: "kernel_incompatible" });
    const where = shared.admin`account_id = ${fixture.accountId}
      and workspace_id = ${fixture.workspaceId} and artifact_id = ${fixture.artifactId}`;
    // Any role but the table owner is refused, even one that skips row security.
    // Roles are cluster-wide: name this one after the run.
    const probe = `export_reopen_probe_${crypto.randomUUID().slice(0, 8)}`;
    await shared.admin.unsafe(`create role ${probe} bypassrls`);
    try {
      await expect(
        shared.admin.begin(async (tx) => {
          await tx.unsafe(`grant usage on schema public, opengeni_private to ${probe};
            grant execute on all functions in schema opengeni_private to ${probe};
            grant select, update on editable_artifact_materialization_jobs to ${probe};
            set local role ${probe}`);
          await tx`update editable_artifact_materialization_jobs
            set state = 'pending', attempt_count = 0, settled_by_owner = null,
              error_code = null, started_at = null, completed_at = null
            where ${where}`;
        }),
      ).rejects.toThrow("requires its owner capability");
    } finally {
      await shared.admin.unsafe(`drop role ${probe}`);
    }
    // Not even the owner may keep parts of the failed run.
    await expect(
      shared.admin`update editable_artifact_materialization_jobs
        set state = 'pending', settled_by_owner = null, error_code = null, completed_at = null
        where ${where}`,
    ).rejects.toMatchObject({ code: "23514" });
    expect(await facts(fixture)).toMatchObject([{ state: "failed" }]);
  }, 60_000);

  test("starts a job over once when requests and claims arrive together", async () => {
    if (!available || !shared) return;
    const fixture = await createArtifact("export again at once", "document");
    const context = await pinDocument(fixture);
    await request(context);
    const failing = await claimMaterialization(fixture, "materializer-old-engine");
    await materializer.fail({ ...leaseFrom(failing!), errorCode: "kernel_incompatible" });

    const settled = await Promise.allSettled([
      request(context),
      request(context),
      claimMaterialization(fixture, "materializer-a"),
      claimMaterialization(fixture, "materializer-b"),
      request(context),
    ]);
    // Requests are serializable, so one may be told to try again, as before.
    const results = settled.filter((outcome) => outcome.status === "fulfilled");
    expect(results.length).toBeGreaterThanOrEqual(3);
    await request(context);
    const [job] = await facts(fixture);
    expect(["pending", "running"]).toContain(job!.state);
    const claims = [settled[2]!, settled[3]!].filter(
      (outcome) => outcome.status === "fulfilled" && outcome.value !== undefined,
    );
    expect(claims.length).toBeLessThanOrEqual(1);
    expect(job!.attemptCount).toBe(claims.length);
    if (claims.length === 0) {
      expect(await claimMaterialization(fixture, "materializer-c")).toMatchObject({
        attemptCount: 1,
      });
    }
  }, 60_000);
});

async function pinDocument(fixture: ArtifactFixture) {
  const actor = {
    kind: "human" as const,
    subjectId: "materializer-test-user",
    replicaId: "9999999999999999",
  };
  const authorityKey = JSON.stringify(["human", actor.subjectId]);
  const scope = { accountId: fixture.accountId, workspaceId: fixture.workspaceId };
  const versionId = nextId();
  const pinned = await durableExports.pinVersion({
    scope,
    artifactId: fixture.artifactId,
    actor,
    expectedAuthorizationRevision: 1,
    authorityKey,
    receiptId: nextId(),
    versionId,
    idempotencyKey: `pin:${fixture.artifactId}`,
    requestHash: hash("1"),
    name: "Verified document v1",
    snapshot: {
      modality: "document" as const,
      snapshotId: fixture.snapshotId,
      coveredHeadSequence: 0,
      stateHash: fixture.stateHash,
      coveredCausalFrontier: null,
      nativeRevision: 0,
    },
  });
  expect(pinned).toMatchObject({ kind: "result" });
  return {
    scope,
    artifactId: fixture.artifactId,
    actor,
    expectedAuthorizationRevision: 1,
    authorityKey,
    versionId,
  };
}

function docxProfile() {
  return {
    modality: "document" as const,
    format: "docx" as const,
    codecId: "opengeni.docx",
    codecVersion: "test-codec-1",
    kernelVersion: "test-kernel-1",
    fontRegistryHash: hash("4"),
    policyHash: hash("5"),
    normalizedOptions: "{}",
  };
}

function pdfProfile() {
  const source = docxProfile();
  return {
    ...source,
    format: "pdf" as const,
    codecId: "opengeni.office-pdf",
    codecVersion: "1",
    normalizedOptions: JSON.stringify({
      source: {
        codecId: source.codecId,
        codecVersion: source.codecVersion,
        format: source.format,
        optionsHash: sha256Text(source.normalizedOptions),
      },
    }),
    source,
  };
}

async function jobRows(fixture: ArtifactFixture) {
  if (!shared) throw new Error("missing PostgreSQL harness");
  return await shared.admin<
    Array<{ id: string; format: string; sourceJobId: string | null; state: string }>
  >`
    select id, format, source_job_id as "sourceJobId", state
    from editable_artifact_materialization_jobs
    where account_id = ${fixture.accountId} and workspace_id = ${fixture.workspaceId}
      and artifact_id = ${fixture.artifactId}
    order by id`;
}

/** Claims this fixture's due materializer job; other tests' jobs are left to expire. */
async function claimMaterialization(fixture: ArtifactFixture, owner: string) {
  const claimed = await materializer.claim({ owner, leaseDurationMs: 30_000, limit: 8 });
  return claimed.find((job) => job.artifactId === fixture.artifactId);
}

async function claimConversion(fixture: ArtifactFixture, owner: string) {
  const claimed = await materializer.claimConversions({
    owner,
    leaseDurationMs: 30_000,
    limit: 8,
  });
  return claimed.find((job) => job.artifactId === fixture.artifactId);
}

function sha256Text(value: string): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
}

async function expectPermissionDenied(
  action: () => Promise<unknown>,
  resource: string,
): Promise<void> {
  let error: unknown;
  try {
    await action();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  const errors: unknown[] = [];
  let current = error;
  while (current instanceof Error && !errors.includes(current)) {
    errors.push(current);
    current = current.cause;
  }
  const messages = errors.map((candidate) => String(candidate)).join("\n");
  expect(messages).toContain("permission denied");
  expect(messages).toContain(resource);
  expect(errors.some((candidate) => getErrorCode(candidate) === "42501")).toBe(true);
}

function getErrorCode(value: unknown): unknown {
  return value !== null && typeof value === "object" && "code" in value ? value.code : undefined;
}

type ArtifactFixture = Readonly<{
  accountId: string;
  workspaceId: string;
  artifactId: string;
  snapshotId: string;
  stateHash: string;
}>;

async function createArtifact(
  title: string,
  modality: "spreadsheet" | "document" = "spreadsheet",
): Promise<ArtifactFixture> {
  if (!shared) throw new Error("missing PostgreSQL harness");
  const [account] = await shared.admin<Array<{ id: string }>>`
    insert into managed_accounts (name) values (${`${title} account`}) returning id`;
  const [workspace] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name)
    values (${account!.id}, ${`${title} workspace`}) returning id`;
  const artifactId = nextId();
  const snapshotId = nextId();
  const stateHash = hash("0");
  const publishedAt = new Date().toISOString();
  const scope = { accountId: account!.id, workspaceId: workspace!.id };
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, permissions
    ) values (
      ${scope.accountId}, ${scope.workspaceId}, 'materializer-test-user',
      '["artifacts:read","artifacts:publish"]'::jsonb
    )`;
  const created = await appStore.createArtifact({
    scope,
    artifactId,
    authorizationActor: {
      kind: "human",
      subjectId: "materializer-test-user",
      replicaId: "9999999999999999",
    },
    receiptId: nextId(),
    authorityKey: JSON.stringify(["human", "materializer-test-user"]),
    idempotencyKey: `create:${artifactId}`,
    requestHash: hash("f"),
    operationKind: "create",
    modality,
    title,
    expectedScopeAuthorizationRevision: 1,
    initialArtifactAuthorizationRevision: 1,
    createdBySubjectId: "materializer-test-user",
    genesisSnapshot: {
      scope,
      artifactId,
      snapshotId,
      blobReference: `editable-artifacts/${artifactId}/${snapshotId}`,
      byteSize: 256,
      contentHash: hash("e"),
      mimeType: "application/vnd.opengeni.editable-artifact-snapshot",
      coveredHeadSequence: 0,
      stateHash,
      kernelVersion: "test-kernel-1",
      verifiedAt: publishedAt,
      publishedAt,
      ...(modality === "spreadsheet"
        ? {
            modality,
            coveredCausalFrontier: [],
            modelSchemaVersion: 2,
            operationProtocolVersion: 2,
            crdtStateVersion: 2,
          }
        : { modality, modelSchemaVersion: 1, nativeRevision: 0 }),
    },
    outbox: {
      outboxId: nextId(),
      event: {
        kind: "snapshot_published",
        schemaVersion: 1,
        scope,
        artifactId,
        snapshotId,
        coveredHeadSequence: 0,
        stateHash,
        publishedAt,
        ...(modality === "spreadsheet" ? { modality, operationProtocolVersion: 2 } : { modality }),
      },
      state: "pending",
      attemptCount: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: publishedAt,
      lastErrorCode: null,
      publishedAt: null,
      deadLetteredAt: null,
      createdAt: publishedAt,
    },
  });
  if (created.kind !== "result") throw new Error("artifact creation authorization became stale");
  return { ...scope, artifactId, snapshotId, stateHash };
}

async function createJob(fixture: ArtifactFixture, cacheNibble: string): Promise<string> {
  if (!shared) throw new Error("missing PostgreSQL harness");
  const jobId = nextId();
  const receiptId = nextId();
  await shared.admin.begin(async (tx) => {
    await tx`
      insert into editable_artifact_idempotency_receipts (
        account_id, workspace_id, id, artifact_id, operation_kind,
        authority_key, idempotency_key, request_hash, resource_type,
        resource_id, server_transaction_id, result
      ) values (
        ${fixture.accountId}, ${fixture.workspaceId}, ${receiptId}, ${fixture.artifactId},
        'materialize', ${JSON.stringify(["human", "materializer-test-user"])},
        ${`materialize:${jobId}`}, ${hash(cacheNibble)}, 'materialization_job',
        ${jobId}, null, ${tx.json({ schemaVersion: 1, jobId })}
      )`;
    await tx`
      insert into editable_artifact_materialization_jobs (
        account_id, workspace_id, artifact_id, id, version_id,
        input_snapshot_id, target_head_sequence, state_hash, format,
        normalized_options, codec_id, codec_version,
        kernel_version, font_registry_hash, policy_hash
      ) values (
        ${fixture.accountId}, ${fixture.workspaceId}, ${fixture.artifactId}, ${jobId}, null,
        ${fixture.snapshotId}, 0, ${fixture.stateHash}, 'xlsx',
        ${JSON.stringify({ cache: cacheNibble })}, 'test-office-codec', 'test-codec-1',
        'test-kernel-1', ${hash("d")}, ${hash("c")}
      )`;
  });
  return jobId;
}

function leaseFrom(
  claim: Pick<
    ClaimedEditableArtifactMaterializationJob,
    "scope" | "artifactId" | "jobId" | "leaseOwner" | "attemptCount"
  >,
) {
  return {
    scope: claim.scope,
    artifactId: claim.artifactId,
    jobId: claim.jobId,
    owner: claim.leaseOwner,
    attemptCount: claim.attemptCount,
  } as const;
}

function materializationResultFacts(artifactId: string, jobId: string, hashNibble: string) {
  const contentHash = hash(hashNibble);
  return {
    resultId: stableDerivedId("result", jobId),
    blobRefId: stableDerivedId("blob", `${artifactId}:${contentHash}`),
    objectReference: `editable-artifacts/${artifactId}/materializations/${contentHash}`,
    byteSize: 4_096,
    contentHash,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" as const,
    verifiedAt: new Date().toISOString(),
  };
}

async function waitForReclaim(owner: string): Promise<ClaimedEditableArtifactMaterializationJob> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const [claim] = await materializer.claim({ owner, leaseDurationMs: 30_000, limit: 1 });
    if (claim) return claim;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("expired materialization lease was not reclaimable");
}

function stableDerivedId(kind: string, value: string): string {
  return new Bun.CryptoHasher("sha256").update(`${kind}\0${value}`).digest("hex").slice(0, 32);
}

function nextId(): string {
  const value = `fedcba9876543210${idCounter.toString(16).padStart(16, "0")}`;
  idCounter += 1n;
  return value;
}

function hash(nibble: string): string {
  return `sha256:${nibble.repeat(64)}`;
}
