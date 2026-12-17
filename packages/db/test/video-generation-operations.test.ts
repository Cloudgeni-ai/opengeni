import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import * as schema from "../src/schema";
import {
  admitVideoGenerationOperation,
  getGeneratedVideoArtifact,
  getVideoGenerationOperationSummary,
  markVideoGenerationAccepted,
  markVideoGenerationProviderStarted,
  markVideoGenerationRetaining,
  markVideoGenerationSubmissionIntent,
  mediaGenerationResultForReconciledOperation,
  mediaGenerationResultForStoredOperation,
  rescheduleVideoGenerationOperation,
  settleVideoGenerationFailure,
  settleVideoGenerationReady,
  updateWorkspaceVideoGenerationPolicy,
} from "../src/video-generation";
import {
  bootstrapWorkspace,
  ensureManagedAccessForUser,
  withRlsContext,
  withSessionRlsActorContext,
  getFile,
  applyCreditLedgerEntry,
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  createSession,
  getVideoGenerationOperation,
  getBillingBalance,
  initializeSessionStartAtomically,
  loadWorkspaceVercelAiGatewayCredentialLease,
  recordPendingSessionToolCallResult,
  registerPendingSessionToolCall,
  type DbClient,
} from "../src";
import {
  acquireSharedTestDatabase,
  foldUsageAllowances,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("video-generation-operations");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL is required for video operation tests");
    available = false;
    return;
  }
  client = createDb(shared.appUrl, { max: 2 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function baseFixture(options: { privateSession?: boolean } = {}) {
  const suffix = crypto.randomUUID();
  // An Only-me chat needs a managed human who owns it.
  const access = options.privateSession
    ? await ensureManagedAccessForUser(client.db, {
        userId: suffix,
        email: `${suffix}@example.test`,
        name: "Video test owner",
      })
    : await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `video-account-${suffix}`,
        accountName: "Video test account",
        workspaceExternalSource: "test",
        workspaceExternalId: `video-workspace-${suffix}`,
        workspaceName: "Video test workspace",
        subjectId: `video-subject-${suffix}`,
      });
  const grant = options.privateSession
    ? access.workspaceGrants.find(
        (item) =>
          item.workspaceId === (access as { defaultWorkspaceId?: string }).defaultWorkspaceId,
      )!
    : access.workspaceGrants[0]!;
  const create = () =>
    createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Generate a short video",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      ...(options.privateSession
        ? {
            visibility: "user_private" as const,
            subjectId: grant.subjectId,
            createdBy: { kind: "subject" as const, subjectId: grant.subjectId },
          }
        : {}),
    });
  const session = options.privateSession
    ? await withSessionRlsActorContext({ subjectId: grant.subjectId }, create)
    : await create();
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `video-test-${suffix}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`Could not claim video fixture: ${claim.reason}`);
  return { grant, session, claim, attemptId };
}

async function fixture(options: { privateSession?: boolean } = {}) {
  const base = await baseFixture(options);
  const { grant } = base;
  const connection = await createConnection(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: null,
    providerDomain: "ai-gateway.vercel.sh",
    kind: "api_key",
    credentialEncrypted: "test-encrypted-credential",
    metadata: { credentialRole: "vercel_ai_gateway" },
    createdBySubjectId: grant.subjectId,
  });
  const policy = await updateWorkspaceVideoGenerationPolicy(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    expectedRevision: 0,
    fundingSource: "workspace_gateway",
    enabledModelIds: ["bytedance/seedance-2.5"],
    defaultModelId: "bytedance/seedance-2.5",
  });
  return { ...base, connection, policy };
}

async function managedFixture(creditMicros: number) {
  const base = await baseFixture();
  const { grant } = base;
  if (creditMicros > 0) {
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      type: "test_credit",
      amountMicros: creditMicros,
      sourceType: "test",
      sourceId: grant.workspaceId,
      idempotencyKey: `test:video-credit:${grant.workspaceId}`,
    });
  }
  const policy = await updateWorkspaceVideoGenerationPolicy(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    expectedRevision: 0,
    fundingSource: "opengeni_credits",
    enabledModelIds: ["bytedance/seedance-2.5"],
    defaultModelId: "bytedance/seedance-2.5",
  });
  return { ...base, policy };
}

async function workspaceVideoAllowanceUsed(workspaceId: string): Promise<number> {
  await foldUsageAllowances(shared!.admin, workspaceId);
  const [row] = await shared!.admin`
    SELECT coalesce(sum(used),0)::bigint AS used FROM opengeni_private.workspace_allowance_counters
    WHERE workspace_id=${workspaceId} AND subject_id=''`;
  return Number(row?.used ?? 0);
}

describe("durable video generation operation", () => {
  test("persists a connected SuperGrok video policy", async () => {
    if (!available) return;
    const { grant } = await baseFixture();
    const policy = await updateWorkspaceVideoGenerationPolicy(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      expectedRevision: 0,
      fundingSource: "supergrok_subscription",
      enabledModelIds: ["xai/grok-imagine-video-1.5"],
      defaultModelId: "xai/grok-imagine-video-1.5",
    });
    expect(policy).toMatchObject({
      revision: 1,
      fundingSource: "supergrok_subscription",
      enabledModelIds: ["xai/grok-imagine-video-1.5"],
      defaultModelId: "xai/grok-imagine-video-1.5",
    });
  });

  test("does not require an encryption key when no workspace Gateway credential exists", async () => {
    if (!available) return;
    const { grant } = await baseFixture();
    const credential = await loadWorkspaceVercelAiGatewayCredentialLease(
      client.db,
      testSettings({ environmentsEncryptionKey: undefined }),
      grant.workspaceId,
    );
    expect(credential).toBeNull();
  });

  test("still fails closed when an existing workspace Gateway credential cannot be decrypted", async () => {
    if (!available) return;
    const { grant } = await baseFixture();
    await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: null,
      providerDomain: "ai-gateway.vercel.sh",
      kind: "api_key",
      credentialEncrypted: "test-encrypted-credential",
      metadata: { credentialRole: "vercel_ai_gateway" },
      createdBySubjectId: grant.subjectId,
    });
    await expect(
      loadWorkspaceVercelAiGatewayCredentialLease(
        client.db,
        testSettings({ environmentsEncryptionKey: undefined }),
        grant.workspaceId,
      ),
    ).rejects.toThrow("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY");
  });

  test.each([false, true])(
    "keeps one logical paid operation and settles its owned artifact/File (personal=%s)",
    async (personal) => {
      if (!available) return;
      // A personal video belongs to an Only-me chat.
      const { grant, session, claim, attemptId, connection, policy } = await fixture({
        privateSession: personal,
      });
      const operationId = crypto.randomUUID();
      const artifactId = crypto.randomUUID();
      const fileId = crypto.randomUUID();
      const requestDigest = "a".repeat(64);
      const admissionKey = "b".repeat(64);
      const common = {
        id: operationId,
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        turnId: claim.turn.id,
        attemptId,
        toolCallId: "call-video-1",
        admissionKey,
        requestDigest,
        promptDigest: "c".repeat(64),
        requestEncrypted: "encrypted-request",
        modelId: "bytedance/seedance-2.5",
        sourceMode: "text",
        capabilityRevision: "e".repeat(64),
        policyRevision: policy.revision,
        fundingSource: "workspace_gateway" as const,
        pricedCostMicros: 0,
        connectionId: connection.id,
        credentialVersion: connection.version,
        credentialEncrypted: "encrypted-credential-lease",
        providerIdempotencyKey: "provider-idempotency-1",
        expectedArtifactId: artifactId,
        expectedFileId: fileId,
        workspaceQuotaBytes: 1024 * 1024 * 1024,
        maxConcurrentPerWorkspace: 2,
        recoveryDeadlineAt: new Date(Date.now() + 60_000),
        references: [],
      };
      const withOwner = <T>(fn: () => Promise<T>) =>
        withSessionRlsActorContext(
          {
            subjectId: grant.subjectId,
            privateFileOwnerSubjectId: personal ? grant.subjectId : null,
          },
          fn,
        );
      const first = await withOwner(() => admitVideoGenerationOperation(client.db, common));
      const replay = await admitVideoGenerationOperation(client.db, {
        ...common,
        id: crypto.randomUUID(),
        expectedArtifactId: crypto.randomUUID(),
        expectedFileId: crypto.randomUUID(),
      });
      expect(first.created).toBe(true);
      expect(replay.created).toBe(false);
      expect(replay.operation.id).toBe(operationId);

      expect(
        await registerPendingSessionToolCall(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          turnId: claim.turn.id,
          executionGeneration: claim.turn.executionGeneration,
          attemptId,
          callId: common.toolCallId,
          callType: "function_call",
          callItem: {
            type: "function_call",
            callId: common.toolCallId,
            name: "generate_video",
            arguments: JSON.stringify({ prompt: "A quiet fjord at sunrise" }),
          },
        }),
      ).toEqual({ accepted: true, registered: true });
      expect(
        await recordPendingSessionToolCallResult(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: session.id,
          turnId: claim.turn.id,
          executionGeneration: claim.turn.executionGeneration,
          attemptId,
          callId: common.toolCallId,
          resultItem: {
            type: "function_call_result",
            callId: common.toolCallId,
            output: {
              type: "text",
              text: JSON.stringify({
                schemaVersion: 1,
                status: "accepted",
                operationId,
              }),
            },
          },
          videoGenerationAcceptance: { operationId, requestDigest },
        }),
      ).toEqual({ accepted: true, recorded: true });
      expect(
        (await getVideoGenerationOperation(client.db, grant.workspaceId, operationId))?.status,
      ).toBe("accepted");
      expect(
        (await getVideoGenerationOperation(client.db, grant.workspaceId, operationId))
          ?.admissionOutputState,
      ).toBe("recorded");
      await markVideoGenerationSubmissionIntent(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        operationId,
        requestDigest,
        encryptedProviderRequest: "encrypted-provider-request",
        providerRequestExpiresAt: new Date(Date.now() + 60_000),
        nextReconcileAt: new Date(),
      });
      await markVideoGenerationProviderStarted(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        operationId,
        requestDigest,
        providerJobId: "provider-job-1",
        nextReconcileAt: new Date(),
      });
      await markVideoGenerationRetaining(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        operationId,
        requestDigest,
      });
      await rescheduleVideoGenerationOperation(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        operationId,
        requestDigest,
        nextReconcileAt: new Date(),
        error: "transient retention error",
      });
      const settled = await settleVideoGenerationReady(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        operationId,
        requestDigest,
        fileId,
        bucket: "video-test-bucket",
        objectKey: `video-generation/objects/sha256/${fileId}/${"d".repeat(64)}.mp4`,
        sizeBytes: 2_000_000,
        sha256: "d".repeat(64),
        facts: {
          durationSeconds: 5,
          width: 1280,
          height: 720,
          fps: 24,
          hasAudio: true,
          videoCodec: "h264",
          audioCodec: "aac",
        },
      });
      expect(settled.artifact.id).toBe(artifactId);
      expect(settled.artifact.primaryFileId).toBe(fileId);
      expect(settled.artifact.id).not.toBe(fileId);
      expect(settled.operation.lastError).toBeNull();
      expect((await withOwner(() => getFile(client.db, grant.workspaceId, fileId)))?.scope).toBe(
        personal ? "personal" : "workspace",
      );
      if (personal) {
        expect(await getFile(client.db, grant.workspaceId, fileId)).toBeNull();
        expect(
          await getVideoGenerationOperationSummary(client.db, grant.workspaceId, operationId),
        ).toBeNull();
      }
      const retained = await withOwner(() =>
        getGeneratedVideoArtifact(client.db, grant.workspaceId, artifactId),
      );
      expect(retained?.file.id).toBe(fileId);
      const terminal = await withOwner(() =>
        mediaGenerationResultForStoredOperation(client.db, settled.operation),
      );
      expect(terminal.status).toBe("ready");
      if (terminal.status === "ready") {
        expect(terminal.receipt.artifact.artifactId).toBe(artifactId);
        expect(terminal.receipt.sandboxPath).toBe(
          `/workspace/generated-videos/generated-video-${artifactId}.mp4`,
        );
      }
      // The reconciliation service delivers the result to the chat even when
      // only the chat's owner can see it.
      const reconciled = await mediaGenerationResultForReconciledOperation(
        client.db,
        settled.operation,
        "service:video-generation-reconciliation",
      );
      expect(reconciled.status).toBe("ready");
      if (personal) {
        // Without the owner, a service actor still cannot see the Only-me chat's video.
        await expect(
          withSessionRlsActorContext(
            {
              subjectId: "service:video-generation-reconciliation",
              privateFileOwnerSubjectId: settled.operation.privateFileOwnerSubjectId ?? null,
            },
            () => mediaGenerationResultForStoredOperation(client.db, settled.operation),
          ),
        ).rejects.toThrow("Completed video generation lost its retained artifact");
      }
      expect(
        (
          await withOwner(() =>
            getVideoGenerationOperationSummary(client.db, grant.workspaceId, operationId),
          )
        )?.status,
      ).toBe("completed");
      expect(
        (await getVideoGenerationOperation(client.db, grant.workspaceId, operationId))?.status,
      ).toBe("completed");
    },
    60_000,
  );

  test("debits one exact managed-video price, refunds failure, and retains a successful debit", async () => {
    if (!available) return;
    const { grant, session, claim, attemptId, policy } = await managedFixture(2_000_000);
    const operationId = crypto.randomUUID();
    const requestDigest = "1".repeat(64);
    const common = {
      id: operationId,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      toolCallId: "call-managed-video",
      admissionKey: "2".repeat(64),
      requestDigest,
      promptDigest: "3".repeat(64),
      requestEncrypted: "encrypted-request",
      modelId: "bytedance/seedance-2.5",
      sourceMode: "text",
      capabilityRevision: "4".repeat(64),
      policyRevision: policy.revision,
      fundingSource: "opengeni_credits" as const,
      pricedCostMicros: 620_000,
      connectionId: null,
      credentialVersion: 1,
      credentialEncrypted: "encrypted-managed-credential",
      providerIdempotencyKey: "provider-managed-video",
      expectedArtifactId: crypto.randomUUID(),
      expectedFileId: crypto.randomUUID(),
      workspaceQuotaBytes: 1024 * 1024 * 1024,
      maxConcurrentPerWorkspace: 2,
      recoveryDeadlineAt: new Date(Date.now() + 60_000),
      references: [],
    };
    const admitted = await admitVideoGenerationOperation(client.db, common);
    expect(admitted.operation.creditState).toBe("debited");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(1_380_000);
    const [attributedDebit] = await withRlsContext(
      client.db,
      { accountId: grant.accountId, workspaceId: grant.workspaceId },
      (tx) =>
        tx
          .select({ metadata: schema.creditLedgerEntries.metadata })
          .from(schema.creditLedgerEntries)
          .where(
            eq(
              schema.creditLedgerEntries.idempotencyKey,
              `credit:video_generation_debit:${operationId}`,
            ),
          ),
    );
    expect(attributedDebit?.metadata).toMatchObject({ turnId: claim.turn.id });
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(620_000);

    const replay = await admitVideoGenerationOperation(client.db, {
      ...common,
      id: crypto.randomUUID(),
      expectedArtifactId: crypto.randomUUID(),
      expectedFileId: crypto.randomUUID(),
    });
    expect(replay.created).toBe(false);
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(1_380_000);
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(620_000);

    await markVideoGenerationAccepted(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId,
      requestDigest,
    });
    const failed = await settleVideoGenerationFailure(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId,
      requestDigest,
      status: "provider_failed",
      publicReason: "Provider rejected the request.",
    });
    expect(failed.creditState).toBe("refunded");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(2_000_000);
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(0);
    await settleVideoGenerationFailure(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId,
      requestDigest,
      status: "provider_failed",
      publicReason: "Provider rejected the request.",
    });
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(0);

    const successfulOperationId = crypto.randomUUID();
    const successfulRequestDigest = "d".repeat(64);
    const successful = await admitVideoGenerationOperation(client.db, {
      ...common,
      id: successfulOperationId,
      toolCallId: "call-managed-video-success",
      admissionKey: "e".repeat(64),
      requestDigest: successfulRequestDigest,
      promptDigest: "f".repeat(64),
      providerIdempotencyKey: "provider-managed-video-success",
      expectedArtifactId: crypto.randomUUID(),
      expectedFileId: crypto.randomUUID(),
    });
    expect(successful.operation.creditState).toBe("debited");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(1_380_000);
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(620_000);
    await markVideoGenerationAccepted(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId: successfulOperationId,
      requestDigest: successfulRequestDigest,
    });
    await markVideoGenerationSubmissionIntent(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId: successfulOperationId,
      requestDigest: successfulRequestDigest,
      encryptedProviderRequest: "encrypted-successful-provider-request",
      providerRequestExpiresAt: new Date(Date.now() + 60_000),
      nextReconcileAt: new Date(),
    });
    await markVideoGenerationProviderStarted(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId: successfulOperationId,
      requestDigest: successfulRequestDigest,
      providerJobId: "provider-managed-video-success-job",
      nextReconcileAt: new Date(),
    });
    await markVideoGenerationRetaining(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId: successfulOperationId,
      requestDigest: successfulRequestDigest,
    });
    const retained = await settleVideoGenerationReady(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      operationId: successfulOperationId,
      requestDigest: successfulRequestDigest,
      fileId: successful.operation.expectedFileId,
      bucket: "video-test-bucket",
      objectKey: `video-generation/objects/sha256/${"7".repeat(64)}.mp4`,
      sizeBytes: 2_000_000,
      sha256: "7".repeat(64),
      facts: {
        durationSeconds: 4,
        width: 854,
        height: 480,
        fps: 24,
        hasAudio: false,
        videoCodec: "h264",
        audioCodec: null,
      },
    });
    expect(retained.operation.creditState).toBe("debited");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(1_380_000);
  }, 60_000);

  test("refunds managed credits when preparation returns a tool error before acceptance", async () => {
    if (!available) return;
    const { grant, session, claim, attemptId, policy } = await managedFixture(1_000_000);
    const operationId = crypto.randomUUID();
    const requestDigest = "9".repeat(64);
    const toolCallId = "call-managed-video-preparation-error";
    await admitVideoGenerationOperation(client.db, {
      id: operationId,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      toolCallId,
      admissionKey: "a".repeat(64),
      requestDigest,
      promptDigest: "b".repeat(64),
      requestEncrypted: "encrypted-request",
      modelId: "bytedance/seedance-2.5",
      sourceMode: "first_frame",
      capabilityRevision: "c".repeat(64),
      policyRevision: policy.revision,
      fundingSource: "opengeni_credits",
      pricedCostMicros: 620_000,
      connectionId: null,
      credentialVersion: 1,
      credentialEncrypted: "encrypted-managed-credential",
      providerIdempotencyKey: "provider-managed-video-preparation-error",
      expectedArtifactId: crypto.randomUUID(),
      expectedFileId: crypto.randomUUID(),
      workspaceQuotaBytes: 1024 * 1024 * 1024,
      maxConcurrentPerWorkspace: 2,
      recoveryDeadlineAt: new Date(Date.now() + 60_000),
      references: [],
    });
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(380_000);
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(620_000);
    await registerPendingSessionToolCall(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      turnId: claim.turn.id,
      executionGeneration: claim.turn.executionGeneration,
      attemptId,
      callId: toolCallId,
      callType: "function_call",
      callItem: {
        type: "function_call",
        callId: toolCallId,
        name: "generate_video",
        arguments: JSON.stringify({ prompt: "Animate the frame" }),
      },
    });
    expect(
      await recordPendingSessionToolCallResult(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        turnId: claim.turn.id,
        executionGeneration: claim.turn.executionGeneration,
        attemptId,
        callId: toolCallId,
        resultItem: {
          type: "function_call_result",
          callId: toolCallId,
          output: {
            type: "text",
            text: "The reference image could not be prepared.",
          },
        },
      }),
    ).toEqual({ accepted: true, recorded: true });
    const cancelled = await getVideoGenerationOperation(client.db, grant.workspaceId, operationId);
    expect(cancelled?.status).toBe("cancelled_before_submit");
    expect(cancelled?.creditState).toBe("refunded");
    expect(cancelled?.admissionOutputState).toBe("pending");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(1_000_000);
    expect(await workspaceVideoAllowanceUsed(grant.workspaceId)).toBe(0);
  }, 60_000);

  test("rejects managed video before admission when the exact price is unavailable", async () => {
    if (!available) return;
    const { grant, session, claim, attemptId, policy } = await managedFixture(100_000);
    await expect(
      admitVideoGenerationOperation(client.db, {
        id: crypto.randomUUID(),
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        sessionId: session.id,
        turnId: claim.turn.id,
        attemptId,
        toolCallId: "call-insufficient-video",
        admissionKey: "5".repeat(64),
        requestDigest: "6".repeat(64),
        promptDigest: "7".repeat(64),
        requestEncrypted: "encrypted-request",
        modelId: "bytedance/seedance-2.5",
        sourceMode: "text",
        capabilityRevision: "8".repeat(64),
        policyRevision: policy.revision,
        fundingSource: "opengeni_credits",
        pricedCostMicros: 620_000,
        connectionId: null,
        credentialVersion: 1,
        credentialEncrypted: "encrypted-managed-credential",
        providerIdempotencyKey: "provider-insufficient-video",
        expectedArtifactId: crypto.randomUUID(),
        expectedFileId: crypto.randomUUID(),
        workspaceQuotaBytes: 1024 * 1024 * 1024,
        maxConcurrentPerWorkspace: 2,
        recoveryDeadlineAt: new Date(Date.now() + 60_000),
        references: [],
      }),
    ).rejects.toThrow("insufficient workspace credits");
    expect((await getBillingBalance(client.db, grant.accountId)).balanceMicros).toBe(100_000);
  }, 60_000);
});
