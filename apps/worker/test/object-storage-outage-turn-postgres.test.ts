import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  acceptSessionFileAttachments,
  bootstrapWorkspace,
  completeFileUpload,
  createDb,
  createFileUpload,
  createSession,
  getSession,
  getSessionTurn,
  initializeSessionStartAtomically,
  listSessionEvents,
  withSessionRlsActorContext,
} from "@opengeni/db";
import type { ObjectStorage } from "@opengeni/storage";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { ScriptedModel } from "@opengeni/testing/scripted-model";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createActivityTestHarness } from "../src/activities";
import { MAX_AUTOMATIC_PROVIDER_RECOVERIES } from "../src/activities/agent-turn/errors/provider-recovery";

// End to end through the production worker and real PostgreSQL: a turn whose
// history needs a stored file (here a pasted text) while Opengeni's own object
// storage can't be reached (a store restarting after a host reboot) keeps
// waiting for it, long past the five quick retries other upstream errors get,
// and completes with the file in its history once storage answers. A store
// that answers and refuses the read fails the turn at once instead, while
// credentials the SDK is still renewing get the usual bounded retries.

const PASTED = Array.from({ length: 12 }, (_, i) => `build log line ${i + 1}`).join("\n");

type StorageState = { mode: "down" | "up" | "refusing" | "renewing"; reads: number };

function storage(bytes: Uint8Array, state: StorageState): ObjectStorage {
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected object-storage operation");
  };
  return {
    bucket: "object-storage-outage",
    backend: "s3-compatible",
    maxSinglePutSizeBytes: 5_000_000_000,
    createPutUrl: unexpected,
    createGetUrl: unexpected,
    headFile: unexpected,
    fileExists: unexpected,
    getFileBytes: unexpected,
    getFileRange: unexpected,
    async getObjectBytes() {
      state.reads += 1;
      if (state.mode === "down") {
        // What the S3 client throws while the store's host is still booting.
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9000"), {
          code: "ECONNREFUSED",
          errno: -111,
          syscall: "connect",
        });
      }
      if (state.mode === "refusing") {
        throw Object.assign(new Error("Access Denied"), {
          name: "AccessDenied",
          $fault: "client",
          $metadata: { httpStatusCode: 403 },
        });
      }
      if (state.mode === "renewing") {
        // What the S3 client throws when the SDK's web identity (IRSA)
        // renewal gets STS's passing "identity provider unreachable" answer.
        throw Object.assign(new Error("synthetic"), {
          name: "IDPCommunicationErrorException",
          $fault: "client",
          $metadata: { httpStatusCode: 400 },
        });
      }
      return { bytes: Uint8Array.from(bytes), contentType: "text/plain" };
    },
    putObject: unexpected,
    deleteObject: unexpected,
  } as ObjectStorage;
}

describe("an object storage outage during a turn (production worker, PostgreSQL)", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("object-storage-outage-turn");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  async function sessionWithPastedText(mode: StorageState["mode"]) {
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "object-storage-outage",
      accountExternalId: suffix,
      accountName: "Object storage outage",
      workspaceExternalSource: "object-storage-outage",
      workspaceExternalId: suffix,
      workspaceName: "Object storage outage",
      subjectId: `user:${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const workspaceId = grant.workspaceId!;
    const scope = { accountId: grant.accountId, workspaceId };
    const bytes = new TextEncoder().encode(PASTED);
    const owner = { subjectId: grant.subjectId, privateFileOwnerSubjectId: grant.subjectId };
    const file = await withSessionRlsActorContext(owner, async () => {
      const uploaded = await createFileUpload(client.db, {
        ...scope,
        fileId: crypto.randomUUID(),
        privateOwnerSubjectId: grant.subjectId,
        filename: "pasted.txt",
        safeFilename: "pasted.txt",
        contentType: "text/plain",
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bucket: "object-storage-outage",
        objectKey: `uploads/${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
        pastedTextLines: 12,
      });
      return completeFileUpload(client.db, workspaceId, uploaded.uploadId);
    });
    const session = await createSession(client.db, {
      ...scope,
      initialMessage: "Why did the build fail?",
      resources: [{ kind: "file", fileId: file.id }],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId },
    });
    const start = await initializeSessionStartAtomically(client.db, {
      ...scope,
      sessionId: session.id,
      clientEventId: `initial:${suffix}`,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
      goal: null,
    });
    if (!start.turn) throw new Error("Expected the initial turn");
    await withSessionRlsActorContext(owner, () =>
      acceptSessionFileAttachments(client.db, {
        ...scope,
        sessionId: session.id,
        turnId: start.turn!.id,
        subjectId: grant.subjectId,
        resources: [{ kind: "file", fileId: file.id }],
      }),
    );
    const state: StorageState = { mode, reads: 0 };
    const model = new ScriptedModel("The build failed on line 12.");
    const settings = testSettings({
      databaseUrl: shared.appUrl,
      openaiModel: "scripted-model",
      sandboxBackend: "none",
    });
    const activities = createActivityTestHarness({
      settings,
      db: client.db,
      bus: new MemoryEventBus(),
      objectStorage: storage(bytes, state),
      runtime: { ...createProductionAgentRuntime({ model }), generateSessionTitle: undefined },
    });
    const runAttempt = async () => {
      const quiet = { error: console.error, warn: console.warn, log: console.log };
      console.error = () => {};
      console.warn = () => {};
      console.log = () => {};
      try {
        return await activities.runAgentTurn({
          ...scope,
          sessionId: session.id,
          workflowId: `session-${session.id}`,
          workflowRunId: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
      } finally {
        Object.assign(console, quiet);
      }
    };
    const events = async () => await listSessionEvents(client.db, workspaceId, session.id);
    return { scope, session, turnId: start.turn.id, state, model, runAttempt, events };
  }

  test("a turn waits out an outage longer than the old retry budget and completes with its history intact", async () => {
    const fixture = await sessionWithPastedText("down");
    // Twice the old budget: before this change the sixth failure failed the chat.
    const outageAttempts = MAX_AUTOMATIC_PROVIDER_RECOVERIES * 2;
    for (let attempt = 1; attempt <= outageAttempts; attempt += 1) {
      const result = await fixture.runAttempt();
      expect({ attempt, status: result.status }).toEqual({ attempt, status: "recovering" });
      const session = await getSession(client.db, fixture.scope.workspaceId, fixture.session.id);
      expect(session?.status).not.toBe("failed");
    }
    // Nothing reached the model while the file couldn't be read.
    expect(fixture.model.calls).toBe(0);
    expect(fixture.state.reads).toBeGreaterThanOrEqual(outageAttempts);
    const waiting = await fixture.events();
    expect(waiting.some((event) => event.type === "turn.failed")).toBe(false);
    const recoveries = waiting
      .filter((event) => event.type === "turn.recovery.requested")
      .map((event) => event.payload as Record<string, unknown>);
    expect(recoveries).toHaveLength(outageAttempts);
    for (const recovery of recoveries) {
      expect(recovery.code).toBe("object_storage_unavailable");
      // A dependency wait: no retry budget, so no attempt counter to show.
      expect(recovery.maxProviderRecoveryCount).toBeUndefined();
      expect(String(recovery.error)).toContain("continue automatically");
    }

    fixture.state.mode = "up";
    const resumed = await fixture.runAttempt();
    expect(resumed.status).toBe("idle");
    if (resumed.status === "unclaimed") throw new Error("Expected the waiting turn to run");
    expect(resumed.turnId).toBe(fixture.turnId);
    const turn = await getSessionTurn(client.db, fixture.scope.workspaceId, fixture.turnId);
    expect(turn?.status).toBe("completed");
    // One model request, carrying the pasted text in full, exactly once.
    expect(fixture.model.calls).toBe(1);
    const request = JSON.stringify(fixture.model.requests[0]?.input);
    expect(request.split("build log line 12").length - 1).toBe(1);
    expect(request).toContain("Why did the build fail?");
    const done = await fixture.events();
    expect(done.some((event) => event.type === "turn.failed")).toBe(false);
    expect(done.some((event) => event.type === "turn.completed")).toBe(true);
    const session = await getSession(client.db, fixture.scope.workspaceId, fixture.session.id);
    expect(session?.status).not.toBe("failed");
  }, 180_000);

  test("a store that refuses the read fails the turn at once, without waiting", async () => {
    const fixture = await sessionWithPastedText("refusing");
    const result = await fixture.runAttempt();
    expect(result.status).not.toBe("recovering");
    expect(fixture.model.calls).toBe(0);
    const events = await fixture.events();
    expect(events.some((event) => event.type === "turn.recovery.requested")).toBe(false);
    const failed = events.find((event) => event.type === "turn.failed")?.payload as
      | Record<string, unknown>
      | undefined;
    expect(failed).toMatchObject({ code: "retained_attachment_unreadable", retryable: false });
    expect(String(failed?.error)).toContain("Retrying won't fix this");
    expect(String(failed?.error)).toContain(
      "ask whoever runs this deployment to check its file storage",
    );
    expect(String(failed?.error)).not.toContain("Opengeni");
    const turn = await getSessionTurn(client.db, fixture.scope.workspaceId, fixture.turnId);
    expect(turn?.status).toBe("failed");
  }, 180_000);

  test("credentials that are still being renewed retry the turn, which completes once they are", async () => {
    const fixture = await sessionWithPastedText("renewing");
    const failed = await fixture.runAttempt();
    expect(failed.status).toBe("recovering");
    expect(fixture.model.calls).toBe(0);
    const recoveries = (await fixture.events())
      .filter((event) => event.type === "turn.recovery.requested")
      .map((event) => event.payload as Record<string, unknown>);
    expect(recoveries).toHaveLength(1);
    expect(recoveries[0]).toMatchObject({
      code: "retained_attachment_unavailable",
      maxProviderRecoveryCount: MAX_AUTOMATIC_PROVIDER_RECOVERIES,
    });

    fixture.state.mode = "up";
    const resumed = await fixture.runAttempt();
    expect(resumed.status).toBe("idle");
    const turn = await getSessionTurn(client.db, fixture.scope.workspaceId, fixture.turnId);
    expect(turn?.status).toBe("completed");
    expect(fixture.model.calls).toBe(1);
    const events = await fixture.events();
    expect(events.some((event) => event.type === "turn.failed")).toBe(false);
  }, 180_000);
});
