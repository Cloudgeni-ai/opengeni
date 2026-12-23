import { afterAll, beforeAll, expect, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { startPgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEventsForTurnAttempt,
  bindCodemodePreparation,
  bootstrapWorkspace,
  claimCodemodeOperation,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  markCodemodeOperationExecutionStarted,
  persistAttemptToolCatalog,
  settleCodemodeOperationWithOutput,
  submitCodemodeOperation,
} from "../src";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";

let shared: SharedTestDatabase;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("codemode-call-waits");
  if (!acquired) throw new Error("Real PostgreSQL required");
  shared = acquired;
}, 180_000);
afterAll(async () => {
  await shared?.release();
});

test("one Code Mode call waits for PostgreSQL a fixed number of times", async () => {
  const proxy = await startPgWireProxy(shared.appUrl, { trace: true });
  const client = createDb(proxy.url, { max: 1 });
  try {
    const id = crypto.randomUUID();
    const grant = (
      await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: id,
        accountName: "Code Mode waits",
        workspaceExternalSource: "test",
        workspaceExternalId: id,
        workspaceName: "Code Mode waits",
        subjectId: id,
      })
    ).workspaceGrants[0]!;
    const { accountId, workspaceId } = grant;
    const session = await createSession(client.db, {
      accountId,
      workspaceId,
      initialMessage: "waits",
      metadata: {},
      resources: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await submitTestHumanPrompt(client.db, {
      ...grant,
      sessionId: session.id,
      text: "probe",
      resources: [],
      tools: [],
      reasoningEffortFallback: "medium",
    });
    const attemptId = crypto.randomUUID();
    const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      attemptId,
      workflowId: id,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claim.action !== "claimed") throw new Error("No attempt");
    const scope = {
      accountId,
      workspaceId,
      sessionId: session.id,
      turnId: claim.turn.id,
      attemptId,
      executionGeneration: claim.turn.executionGeneration,
    };
    const { catalog } = createAttemptToolEnvironment({
      scope,
      generation: 1,
      createdAt: new Date("2026-12-10T00:00:00.000Z"),
      definitions: [
        {
          identity: { serverId: "docs", toolName: "search" },
          modelName: "docs__search",
          description: "Run search",
          inputSchema: { type: "object", additionalProperties: true },
          source: "docs",
          approval: "none",
          execute: async () => ({ content: [] }),
        },
      ],
    });
    await persistAttemptToolCatalog(client.db, catalog);
    const measure = async () => {
      const operationId = crypto.randomUUID();
      const claimId = crypto.randomUUID();
      const operation = { accountId, workspaceId, attemptId, operationId, claimId };
      const waits: Record<string, number> = {};
      const step = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
        proxy.reset();
        const result = await run();
        waits[name] = proxy.flights();
        return result;
      };
      await step("submit", () =>
        submitCodemodeOperation(client.db, {
          ...scope,
          call: {
            operationId,
            catalogDigest: catalog.digest,
            identity: { serverId: "docs", toolName: "search" },
            arguments: { query: "hello" },
            caller: { kind: "codemode", subjectId: "agent:test" },
          },
        }),
      );
      await step("claim", () =>
        claimCodemodeOperation(client.db, {
          ...scope,
          catalogDigest: catalog.digest,
          operationId,
          claimId,
        }),
      );
      await step("created event", () =>
        appendSessionEventsForTurnAttempt(
          client.db,
          workspaceId,
          session.id,
          scope.turnId,
          scope.executionGeneration,
          attemptId,
          [{ type: "agent.toolCall.created", payload: { id: operationId, name: "docs__search" } }],
        ),
      );
      await step("effect", () =>
        bindCodemodePreparation(client.db, {
          ...scope,
          operationId,
          claimId,
          effectDigest: "a".repeat(64),
        }),
      );
      await step("start", () => markCodemodeOperationExecutionStarted(client.db, operation));
      const settled = await step("settle", () =>
        settleCodemodeOperationWithOutput(client.db, {
          ...scope,
          operationId,
          claimId,
          producerId: "agent:test",
          settlement: { state: "completed", result: { content: [] } },
        }),
      );
      expect(settled.committed).toBe(true);
      return waits;
    };
    // The first call also prepares its statements and loads the catalog.
    await measure();
    // Parallel calls of one turn share its session, turn and budget locks, so
    // each wait here is time the others stand still. Lower these, never raise.
    expect(await measure()).toEqual({
      submit: 6,
      claim: 4,
      "created event": 2,
      effect: 4,
      start: 5,
      settle: 4,
    });
  } finally {
    await client.close();
    await proxy.close();
  }
}, 120_000);
